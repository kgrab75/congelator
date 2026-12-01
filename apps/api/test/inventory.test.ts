import type { InventoryStore } from '../src/inventory/application/inventory.js';
import { describe, expect, it, vi } from 'vitest';
const { quantity, InvalidStock, changePosition } = await import(new URL('../dist/inventory/domain/stock.js', import.meta.url).href) as typeof import('../src/inventory/domain/stock.js');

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
    change: async () => ({ status: 'unavailable' as const }),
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

const exact = { kind: 'EXACT', unit: 'kg', value: '1' } as const;
const source = { freezerId: 'freezer', locationId: 'location', quantity: exact };
const selection = { positionId: 'position', sourceFreezerId: 'freezer', sourceLocationId: 'location' };
const measured = { kind: 'MEASURED', unit: 'kg', value: '0.999999' } as const;

describe('stock position changes', () => {
  it('subtracts decimals exactly and preserves the estimate of the remainder', () => {
    const before = { ...source, quantity: { ...exact, kind: 'ESTIMATED' } as const };
    expect(changePosition(before, { ...selection, operation: 'THAW', amount: measured })).toEqual({
      operation: 'THAW', before, after: { ...before, quantity: { ...before.quantity, value: '0.000001' } },
    });
  });
  it('rejects overdraws, incompatible units and an unmeasured withdrawal from known stock', () => {
    for (const amount of [
      { ...measured, value: '1.000001' },
      { ...measured, unit: 'l' } as const,
      { kind: 'UNMEASURED' } as const,
    ]) expect(changePosition(source, { ...selection, operation: 'CONSUME', amount })).toBeNull();
  });
  it('exhausts stock only for an explicit full or equal measured withdrawal', () => {
    const unknown = { ...source, quantity: { kind: 'UNKNOWN' } as const };
    expect(changePosition(source, { ...selection, operation: 'DISCARD', amount: { ...measured, value: '1' } })?.after).toBeNull();
    expect(changePosition(unknown, { ...selection, operation: 'CONSUME', amount: measured })?.after).toEqual(unknown);
    expect(changePosition(unknown, { ...selection, operation: 'DISCARD', amount: { kind: 'UNMEASURED' } })?.after).toEqual(unknown);
    expect(changePosition(unknown, { ...selection, operation: 'THAW', amount: { kind: 'ALL' } })?.after).toBeNull();
  });
  it('moves a whole position without changing quantity and rejects a stale source or unchanged location', () => {
    const command = { ...selection, operation: 'MOVE', freezerId: 'other', locationId: 'destination' } as const;
    expect(changePosition(source, command)?.after).toEqual({ ...source, freezerId: 'other', locationId: 'destination' });
    expect(changePosition(source, { ...command, sourceLocationId: 'stale' })).toBeNull();
    expect(changePosition(source, { ...command, freezerId: 'freezer', locationId: 'location' })).toBeNull();
  });
});

it('normalizes withdrawals before opening the transaction and evaluates the position read inside it', async () => {
  const change = vi.fn<InventoryStore['change']>(async (_actor, _home, _id, _command, decide) => {
    expect(decide(source)?.after?.quantity).toEqual({ ...exact, value: '0.5' });
    return { status: 'applied' };
  });
  const inventory = new Inventory({ change, add: async () => ({ status: 'unavailable' }), list: async () => [] });
  const input = { ...selection, operation: 'THAW', amount: { ...measured, value: '0.5000' } } as const;
  expect(await inventory.change('actor', 'home', 'command', input)).toEqual({ status: 'applied' });
  expect(change).toHaveBeenCalledWith('actor', 'home', 'command', {
    ...input, amount: { ...measured, value: '0.5' },
  }, expect.any(Function));
  await expect(inventory.change('actor', 'home', 'invalid', { ...input, amount: { ...measured, value: '0' } }))
    .rejects.toThrow(InvalidStock);
  expect(change).toHaveBeenCalledTimes(1);
});
