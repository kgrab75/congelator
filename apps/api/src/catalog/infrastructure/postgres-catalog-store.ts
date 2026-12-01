import type { Pool } from 'pg';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import type { CatalogStore, Product } from '../application/catalog.js';

export class PostgresCatalogStore implements CatalogStore {
  constructor(private readonly pool: Pool) {}
  list(actor: string, householdId: string, search: string) {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const { rows: [result] } = await client.query<{ products: Product[] }>(`
        SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name) ORDER BY name, id), '[]'::jsonb)
          FROM app.household_product WHERE household_id = $1 AND strpos(lower(name), lower($3)) > 0) AS products
        WHERE EXISTS (SELECT 1 FROM app.membership WHERE household_id = $1 AND user_id = $2)
      `, [householdId, actor, search]);
      return result?.products ?? null;
    });
  }
  create(actor: string, householdId: string, name: string) {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const { rows: [{ id }] } = await client.query<{ id: string | null }>(
        'SELECT app.create_household_product($1, $2) AS id', [householdId, name],
      );
      return id ? { id, name } : null;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  rename(actor: string, householdId: string, productId: string, name: string) {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const { rows: [{ success }] } = await client.query<{ success: boolean }>(
        'SELECT app.rename_household_product($1, $2, $3) AS success', [householdId, productId, name],
      );
      return success;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
}
