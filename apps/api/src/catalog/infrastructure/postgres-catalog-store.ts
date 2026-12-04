import type { Pool, PoolClient } from 'pg';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import type { CatalogStore, GlobalLinkResult, GlobalProduct, Product } from '../application/catalog.js';

export class PostgresCatalogStore implements CatalogStore {
  constructor(private readonly pool: Pool, private readonly transaction?: { client: PoolClient; actor: string }) {}

  forClient(client: PoolClient, actor: string) {
    return new PostgresCatalogStore(this.pool, { client, actor });
  }

  private run<T>(actor: string, work: (client: PoolClient) => Promise<T>, begin?: string): Promise<T> {
    if (!this.transaction) return withDatabaseActor(this.pool, actor, work, begin);
    if (this.transaction.actor !== actor) throw new Error('Transaction actor mismatch');
    return work(this.transaction.client);
  }
  list(actor: string, householdId: string, search: string) {
    return this.run(actor, async (client) => {
      const { rows: [{ products }] } = await client.query<{ products: Product[] | null }>(
        'SELECT app.list_household_products($1, $2) AS products', [householdId, search],
      );
      return products;
    });
  }
  create(actor: string, householdId: string, name: string) {
    return this.run(actor, async (client) => {
      const { rows: [{ id }] } = await client.query<{ id: string | null }>(
        'SELECT app.create_household_product($1, $2) AS id', [householdId, name],
      );
      return id ? { id, name, aliases: [] } : null;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
  rename(actor: string, householdId: string, productId: string, name: string, aliases?: string[]) {
    return this.run(actor, async (client) => {
      const { rows: [{ success }] } = await client.query<{ success: boolean }>(
        'SELECT app.rename_household_product($1, $2, $3, $4) AS success', [householdId, productId, name, aliases],
      );
      return success;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }

  searchGlobal(actor: string, householdId: string, search: string) {
    return this.run(actor, async (client) => {
      const { rows: [{ products }] } = await client.query<{ products: GlobalProduct[] | null }>(
        'SELECT app.search_global_products($1, $2) AS products', [householdId, search],
      );
      return products;
    });
  }

  linkGlobal(actor: string, householdId: string, globalProductId: string, productId?: string) {
    return this.run(actor, async (client) => {
      const { rows: [{ result }] } = await client.query<{ result: GlobalLinkResult }>(
        'SELECT app.link_global_product($1, $2, $3) AS result', [householdId, globalProductId, productId],
      );
      return result;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
}
