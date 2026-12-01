import type { Pool } from 'pg';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import type { AddResult, ChangeResult, InventoryStore, StockEntry } from '../application/inventory.js';
import type { PositionCommand, StockAdded, StockPosition, StockPositionChanged } from '../domain/stock.js';

export class PostgresInventoryStore implements InventoryStore {
  constructor(private readonly pool: Pool) {}
  add(actor: string, householdId: string, commandId: string, { lot }: StockAdded) {
    const payload = { productId: lot.productId, ...lot.initialPosition };
    return withDatabaseActor(this.pool, actor, async (client) => {
      const { rows: [{ result }] } = await client.query<{ result: AddResult }>(
        'SELECT app.add_stock($1, $2, $3::jsonb) AS result', [householdId, commandId, JSON.stringify(payload)],
      );
      return result;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  change(actor: string, householdId: string, commandId: string, command: PositionCommand,
    decide: (before: StockPosition) => StockPositionChanged | null,
  ): Promise<ChangeResult> {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const sql = 'SELECT app.change_stock($1, $2, $3::jsonb, $4::jsonb) AS result';
      const params = [householdId, commandId, JSON.stringify(command)];
      const { rows: [{ result }] } = await client.query<{ result: ChangeResult | { status: 'ready'; before: StockPosition } }>(
        sql, [...params, null],
      );
      if (result.status !== 'ready') return result;
      const event = decide(result.before);
      if (!event) return { status: 'conflict' };
      const { rows: [applied] } = await client.query<{ result: ChangeResult }>(sql, [...params, JSON.stringify(event.after)]);
      return applied.result;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }

  list(actor: string, householdId: string) {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const { rows: [result] } = await client.query<{ stock: StockEntry[] }>(`
        WITH RECURSIVE freezer_segments AS (
          SELECT household_id, id, jsonb_build_object('name', name, 'ordinal',
            CASE WHEN count(*) OVER same_name > 1 THEN row_number() OVER (PARTITION BY household_id, name ORDER BY id) END
          ) AS segment
          FROM app.freezer WHERE household_id = $1
          WINDOW same_name AS (PARTITION BY household_id, name)
        ), location_segments AS (
          SELECT household_id, freezer_id, id, parent_id, jsonb_build_object('name', name, 'ordinal',
            CASE WHEN count(*) OVER (PARTITION BY household_id, freezer_id, parent_id, name) > 1
              THEN position END
          ) AS segment
          FROM app.storage_location WHERE household_id = $1
        ), location_paths AS (
          SELECT household_id, id AS freezer_id, id, jsonb_build_array(segment) AS path FROM freezer_segments
          UNION ALL
          SELECT child.household_id, child.freezer_id, child.id, parent.path || jsonb_build_array(child.segment)
          FROM location_segments child JOIN location_paths parent
            ON child.household_id = parent.household_id AND child.freezer_id = parent.freezer_id AND child.parent_id = parent.id
        )
        SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object(
          'lotId', lot.id, 'positionId', position.id, 'productId', lot.product_id,
          'freezerId', position.freezer_id, 'locationId', position.location_id, 'locationPath', location.path,
          'quantity', CASE WHEN position.quantity_kind = 'UNKNOWN' THEN jsonb_build_object('kind', 'UNKNOWN')
            ELSE jsonb_build_object('kind', position.quantity_kind, 'value', trim_scale(position.quantity_value)::text, 'unit', position.unit) END
        ) ORDER BY lot.id, position.id), '[]'::jsonb)
          FROM app.stock_lot lot JOIN app.stock_position position
            ON position.household_id = lot.household_id AND position.lot_id = lot.id
          JOIN location_paths location ON location.household_id = position.household_id
            AND location.freezer_id = position.freezer_id AND location.id = position.location_id
          WHERE lot.household_id = $1) AS stock
        WHERE EXISTS (SELECT 1 FROM app.membership WHERE household_id = $1 AND user_id = $2)
      `, [householdId, actor]);
      return result?.stock ?? null;
    });
  }
}
