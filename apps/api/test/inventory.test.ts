import { describe, expect, it } from 'vitest';
const { quantity, InvalidStock } = await import(new URL('../dist/inventory/domain/stock.js', import.meta.url).href) as typeof import('../src/inventory/domain/stock.js');

describe('stock quantity', () => {
  it('keeps unknown stock distinct from zero', () => {
    expect(quantity({ kind: 'UNKNOWN' })).toEqual({ kind: 'UNKNOWN' });
    expect(quantity({ kind: 'EXACT', value: '1.500', unit: 'kg' }))
      .toEqual({ kind: 'EXACT', value: '1.5', unit: 'kg' });
    expect(quantity({ kind: 'ESTIMATED', value: '2', unit: 'portion' }))
      .toEqual({ kind: 'ESTIMATED', value: '2', unit: 'portion' });
  });
  it('rejects invalid quantities and fractional indivisible units', () => {
    for (const value of [
      { kind: 'UNKNOWN', value: '1' }, { kind: 'EXACT', value: '0', unit: 'kg' },
      { kind: 'EXACT', value: '-1', unit: 'kg' }, { kind: 'EXACT', value: '1e2', unit: 'kg' },
      { kind: 'EXACT', value: '0.5', unit: 'piece' }, { kind: 'EXACT', value: '1', unit: 'unknown' },
      { kind: 'EXACT', value: '1.0000001', unit: 'kg' },
    ]) expect(() => quantity(value)).toThrow(InvalidStock);
  });
});

const { Inventory } = await import(new URL('../dist/inventory/application/inventory.js', import.meta.url).href) as typeof import('../src/inventory/application/inventory.js');
it('normalizes the command and passes its domain event to the transactional port', async () => {
  const calls: unknown[] = [];
  const store = {
    add: async (...args: unknown[]) => {
      calls.push(args);
      return { status: 'unavailable' as const };
    },
    list: async () => [],
  };
  const inventory = new Inventory(store);
  expect(await inventory.add('actor', 'home', 'command', {
    productId: 'product', freezerId: 'freezer', locationId: 'location',
    quantity: { kind: 'EXACT', value: '1.500', unit: 'kg' },
  })).toEqual({ status: 'unavailable' });
  expect(calls).toEqual([['actor', 'home', 'command', {
    type: 'StockAdded', lot: {
      productId: 'product', initialPosition: {
        freezerId: 'freezer', locationId: 'location', quantity: { kind: 'EXACT', value: '1.5', unit: 'kg' },
      },
    },
  }]]);
});
