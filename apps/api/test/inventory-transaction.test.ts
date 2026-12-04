import { describe, expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';

const { PostgresInventoryStore } = await import(new URL('../dist/inventory/infrastructure/postgres-inventory-store.js', import.meta.url).href) as typeof import('../src/inventory/infrastructure/postgres-inventory-store.js');

describe('inventory transaction composition', () => {
  it('uses the existing actor-scoped transaction for an addition without committing it', async () => {
    const query = vi.fn(async (sql: string) => ({ rows: [{ result: { status: sql ? 'unavailable' : 'conflict' } }] }));
    const client = { query } as unknown as PoolClient;
    const connect = vi.fn();
    const store = new PostgresInventoryStore({ connect } as unknown as Pool).forClient(client, 'actor');
    await expect(store.add('actor', 'household', 'command', { type: 'StockAdded', lot: {
      productId: 'product', initialPosition: { freezerId: 'freezer', locationId: 'location', quantity: { kind: 'UNKNOWN' } },
    } })).resolves.toEqual({ status: 'unavailable' });
    expect(connect).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toContain('app.add_stock');
    expect(() => store.add('other', 'household', 'command', { type: 'StockAdded', lot: {
      productId: 'product', initialPosition: { freezerId: 'freezer', locationId: 'location', quantity: { kind: 'UNKNOWN' } },
    } })).toThrow('Transaction actor mismatch');
    expect(query).toHaveBeenCalledTimes(1);
  });
});

it('uses one actor-scoped client for catalog and freezer reads in a mutation snapshot', async () => {
  const { PostgresCatalogStore } = await import(new URL('../dist/catalog/infrastructure/postgres-catalog-store.js', import.meta.url).href) as typeof import('../src/catalog/infrastructure/postgres-catalog-store.js');
  const { PostgresFreezerStore } = await import(new URL('../dist/freezers/infrastructure/postgres-freezer-store.js', import.meta.url).href) as typeof import('../src/freezers/infrastructure/postgres-freezer-store.js');
  const query = vi.fn(async (sql: string) => sql.includes('list_household_products')
    ? { rows: [{ products: [] }] } : { rows: [{ freezers: [] }] });
  const client = { query } as unknown as PoolClient;
  const connect = vi.fn();
  const pool = { connect } as unknown as Pool;
  await expect(new PostgresCatalogStore(pool).forClient(client, 'actor').list('actor', 'household', '')).resolves.toEqual([]);
  await expect(new PostgresFreezerStore(pool).forClient(client, 'actor').list('actor', 'household')).resolves.toEqual([]);
  expect(connect).not.toHaveBeenCalled();
});
