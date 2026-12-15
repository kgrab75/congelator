import type { Pool, PoolClient } from 'pg';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import type { AddResult, ChangeResult, CorrectStock, EquivalenceScope, InventoryStore, RawHistoryEntry, ReconcileMissing, ScopedEquivalence, SplitStock, StockProjection } from '../application/inventory.js';
import type { Equivalence, PositionCommand, PositionQuantityContext, Quantity, StockAdded, StockPosition, StockPositionChanged, UndoSnapshot } from '../domain/stock.js';

export class PostgresInventoryStore implements InventoryStore {
  constructor(private readonly pool: Pool, private readonly transaction?: { client: PoolClient; actor: string }) {}

  // The caller supplies an already actor-scoped transaction and controls commit/rollback.
  forClient(client: PoolClient, actor: string) {
    return new PostgresInventoryStore(this.pool, { client, actor });
  }

  private run<T>(actor: string, work: (client: PoolClient) => Promise<T>, begin?: string): Promise<T> {
    if (!this.transaction) return withDatabaseActor(this.pool, actor, work, begin);
    if (this.transaction.actor !== actor) throw new Error('Transaction actor mismatch');
    return work(this.transaction.client);
  }
  reconcileMissing(actor: string, householdId: string, commandId: string, input: ReconcileMissing) {
    return this.run(actor, async (client) => {
      const { rows: [{ result }] } = await client.query<{ result: ChangeResult }>(
        'SELECT app.correct_missing_stock($1, $2, $3::jsonb) AS result', [householdId, commandId, JSON.stringify(input)],
      );
      return result;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  undo(actor: string, householdId: string, commandId: string, movementId: string,
    decide: (before: UndoSnapshot[], after: UndoSnapshot[], version: number, currentVersion: number) => UndoSnapshot[] | null) {
    return this.run(actor, async (client) => {
      const sql = 'SELECT app.undo_stock($1, $2, $3, $4::jsonb) AS result';
      const args = [householdId, commandId, movementId];
      const { rows: [{ result }] } = await client.query<{ result: ChangeResult | {
        status: 'ready'; before: UndoSnapshot[]; after: UndoSnapshot[]; version: number; currentVersion: number;
      } }>(sql, [...args, null]);
      if (result.status !== 'ready') return result;
      const proposed = decide(result.before, result.after, result.version, result.currentVersion);
      if (!proposed) return { status: 'conflict' as const };
      const { rows: [applied] } = await client.query<{ result: ChangeResult }>(sql, [...args, JSON.stringify(proposed)]);
      return applied.result;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  correct(actor: string, householdId: string, commandId: string, input: CorrectStock, decide: (source: StockPosition) => StockPosition | null) {
    return this.run(actor, async (client) => {
      const sql = 'SELECT app.correct_stock($1, $2, $3::jsonb, $4::jsonb) AS result';
      const args = [householdId, commandId, JSON.stringify(input)];
      const { rows: [{ result }] } = await client.query<{ result: ChangeResult | { status: 'ready'; before: StockPosition } }>(sql, [...args, null]);
      if (result.status !== 'ready') return result;
      const after = decide(result.before);
      const { rows: [applied] } = await client.query<{ result: ChangeResult }>(sql, [...args, JSON.stringify(after)]);
      return applied.result;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  history(actor: string, householdId: string) {
    return this.run(actor, async (client) => {
      const { rows: [{ result }] } = await client.query<{ result: RawHistoryEntry[] | null }>(
        'SELECT app.list_stock_history($1) AS result', [householdId],
      );
      return result;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  split(actor: string, householdId: string, commandId: string, input: SplitStock, decide: (source: Quantity) => string[] | null) {
    return this.run(actor, async (client) => {
      const sql = 'SELECT app.split_stock($1, $2, $3::jsonb, $4::jsonb) AS result';
      const args = [householdId, commandId, JSON.stringify(input)];
      const { rows: [{ result }] } = await client.query<{ result: ChangeResult | { status: 'ready'; quantity: Quantity } }>(sql, [...args, null]);
      if (result.status !== 'ready') return result;
      const values = decide(result.quantity);
      if (!values) return { status: 'conflict' as const };
      const { rows: [applied] } = await client.query<{ result: ChangeResult }>(sql, [...args, JSON.stringify(values)]);
      return applied.result;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  add(actor: string, householdId: string, commandId: string, { lot }: StockAdded) {
    const payload = { productId: lot.productId, ...lot.initialPosition };
    return this.run(actor, async (client) => {
      const { rows: [{ result }] } = await client.query<{ result: AddResult }>(
        'SELECT app.add_stock($1, $2, $3::jsonb) AS result', [householdId, commandId, JSON.stringify(payload)],
      );
      return result.status === 'created' ? { ...result, stock: { ...result.stock, individualContainer: false, version: 1 } } : result;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  change(actor: string, householdId: string, commandId: string, command: PositionCommand,
    decide: (before: StockPosition, context?: PositionQuantityContext) => StockPositionChanged | null,
  ): Promise<ChangeResult> {
    return this.run(actor, async (client) => {
      const sql = 'SELECT app.change_stock($1, $2, $3::jsonb, $4::jsonb) AS result';
      const params = [householdId, commandId, JSON.stringify(command)];
      const { rows: [{ result }] } = await client.query<{ result: ChangeResult | {
        status: 'ready'; before: StockPosition; context: PositionQuantityContext;
      } }>(
        sql, [...params, null],
      );
      if (result.status !== 'ready') return result;
      const event = decide(result.before, result.context);
      if (!event) return { status: 'conflict' };
      const { rows: [applied] } = await client.query<{ result: ChangeResult }>(sql, [...params, JSON.stringify(event.after)]);
      return applied.result;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }

  list(actor: string, householdId: string) {
    return this.run(actor, async (client) => {
      const { rows: [result] } = await client.query<{ stock: StockProjection[] }>(`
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
          'entry', jsonb_build_object(
          'lotId', lot.id, 'positionId', position.id, 'productId', lot.product_id, 'individualContainer', position.individual_container, 'version', lot.version,
          'freezerId', position.freezer_id, 'locationId', position.location_id, 'locationPath', location.path,
          'quantity', CASE WHEN position.quantity_kind = 'UNKNOWN' THEN jsonb_build_object('kind', 'UNKNOWN')
            ELSE jsonb_build_object('kind', position.quantity_kind, 'value', trim_scale(position.quantity_value)::text, 'unit', position.unit) END
          ) || jsonb_strip_nulls(jsonb_build_object('containerType', container.type)))
          || jsonb_strip_nulls(jsonb_build_object('equivalence', coalesce(position_rule.rule, product_rule.rule)))
          ORDER BY lot.id, position.id), '[]'::jsonb)
          FROM app.stock_lot lot JOIN app.stock_position position
            ON position.household_id = lot.household_id AND position.lot_id = lot.id
          JOIN location_paths location ON location.household_id = position.household_id
            AND location.freezer_id = position.freezer_id AND location.id = position.location_id
          LEFT JOIN app.stock_equivalence position_rule ON position_rule.household_id = position.household_id
            AND position_rule.position_id = position.id
          LEFT JOIN app.stock_equivalence product_rule ON product_rule.household_id = lot.household_id
            AND product_rule.product_id = lot.product_id
          LEFT JOIN app.stock_container_type container ON (container.household_id, container.lot_id, container.position_id)
            = (position.household_id, position.lot_id, position.id)
          WHERE lot.household_id = $1) AS stock
        WHERE EXISTS (SELECT 1 FROM app.membership WHERE household_id = $1 AND user_id = $2)
      `, [householdId, actor]);
      return result?.stock ?? null;
    });
  }

  listEquivalences(actor: string, householdId: string) {
    return this.run(actor, async (client) => {
      const { rows: [result] } = await client.query<{ rules: ScopedEquivalence[] }>(`
        SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object(
          'scope', CASE WHEN product_id IS NULL THEN 'POSITION' ELSE 'PRODUCT' END,
          'targetId', coalesce(product_id, position_id), 'rule', rule
        ) ORDER BY id), '[]'::jsonb) FROM app.stock_equivalence WHERE household_id = $1) AS rules
        WHERE EXISTS (SELECT 1 FROM app.membership WHERE household_id = $1 AND user_id = $2)
      `, [householdId, actor]);
      return result?.rules ?? null;
    });
  }

  setEquivalence(actor: string, householdId: string, scope: EquivalenceScope, targetId: string, rule: Equivalence | null) {
    return this.run(actor, async (client) => {
      const { rows: [{ success }] } = await client.query<{ success: boolean }>(
        'SELECT app.set_stock_equivalence($1, $2, $3, $4::jsonb) AS success', [householdId, scope, targetId, rule],
      );
      return success;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
}
