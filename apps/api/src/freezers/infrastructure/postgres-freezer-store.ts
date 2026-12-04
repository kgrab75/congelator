import type { Pool, PoolClient } from 'pg';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import type {
  ChangeResult, FreezerDetail, FreezerStore, FreezerSummary, StructureChange,
} from '../application/freezers.js';
import type { FreezerTemplate } from '../domain/freezer.js';

const readFreezer = `
  SELECT freezer.id, freezer.name, freezer.template, freezer.root_location_id AS "rootLocationId",
    (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', location.id, 'parentId', location.parent_id,
        'name', coalesce(location.name, freezer.name), 'position', location.position
      ) ORDER BY location.parent_id NULLS FIRST, location.position, location.id), '[]'::jsonb)
      FROM app.storage_location AS location
      WHERE location.household_id = freezer.household_id AND location.freezer_id = freezer.id
    ) AS locations
  FROM app.freezer AS freezer WHERE freezer.household_id = $1 AND freezer.id = $2
`;

export class PostgresFreezerStore implements FreezerStore {
  constructor(private readonly pool: Pool, private readonly transaction?: { client: PoolClient; actor: string }) {}

  forClient(client: PoolClient, actor: string) {
    return new PostgresFreezerStore(this.pool, { client, actor });
  }

  private run<T>(actor: string, work: (client: PoolClient) => Promise<T>, begin?: string): Promise<T> {
    if (!this.transaction) return withDatabaseActor(this.pool, actor, work, begin);
    if (this.transaction.actor !== actor) throw new Error('Transaction actor mismatch');
    return work(this.transaction.client);
  }

  list(actor: string, householdId: string) {
    return this.run(actor, async (client) => {
      const { rows: [result] } = await client.query<{ freezers: FreezerSummary[] }>(`
        SELECT (
          SELECT coalesce(jsonb_agg(jsonb_build_object(
            'id', freezer.id, 'name', freezer.name, 'template', freezer.template, 'rootLocationId', freezer.root_location_id
          ) ORDER BY freezer.name, freezer.id), '[]'::jsonb)
          FROM app.freezer AS freezer WHERE freezer.household_id = $1
        ) AS freezers
        WHERE EXISTS (SELECT 1 FROM app.membership WHERE household_id = $1 AND user_id = $2)
      `, [householdId, actor]);
      return result?.freezers ?? null;
    });
  }

  find(actor: string, householdId: string, freezerId: string) {
    return this.run(actor, (client) => this.read(client, householdId, freezerId));
  }

  create(actor: string, householdId: string, name: string, template: FreezerTemplate) {
    return this.edit(actor, async (client) => {
      const { rows: [{ id }] } = await client.query<{ id: string | null }>(
        'SELECT app.create_freezer($1, $2, $3) AS id', [householdId, name, template],
      );
      if (id === null) return null;
      const freezer = await this.read(client, householdId, id);
      if (!freezer) throw new Error('Created freezer is unavailable');
      return freezer;
    });
  }

  change(actor: string, householdId: string, freezerId: string, command: StructureChange) {
    return this.edit(actor, async (client) => {
      const { rows: [{ result }] } = await client.query<{ result: ChangeResult }>(
        'SELECT app.change_freezer_structure($1, $2, $3, $4, $5, $6) AS result', [
          householdId, freezerId, command.kind, 'locationId' in command ? command.locationId : null,
          'parentId' in command ? command.parentId : null, 'name' in command ? command.name : null,
        ],
      );
      return result;
    }, (error): ChangeResult | undefined => {
      if (command.kind === 'removeLocation' && typeof error === 'object' && error !== null
        && 'code' in error && error.code === '23503'
        && 'constraint' in error && error.constraint === 'stock_position_location') {
        return { status: 'conflict' };
      }
    });
  }

  private async edit<T>(actor: string, work: (client: PoolClient) => Promise<T>, recover?: (error: unknown) => T | undefined) {
    try {
      return await this.run(actor, work, 'BEGIN ISOLATION LEVEL READ COMMITTED');
    } catch (error) {
      const recovered = recover?.(error);
      if (recovered !== undefined) return recovered;
      throw new Error('Freezer structure operation failed', { cause: error });
    }
  }

  private async read(client: PoolClient, householdId: string, freezerId: string) {
    const { rows: [freezer] } = await client.query<FreezerDetail>(readFreezer, [householdId, freezerId]);
    return freezer ?? null;
  }
}
