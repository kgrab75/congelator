import type { InventoryStore } from '../src/inventory/application/inventory.js';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
const { quantity, InvalidStock, changePosition, containerQuantities, fractionOf, summarizeStock, withdrawalAmount } = await import(new URL('../dist/inventory/domain/stock.js', import.meta.url).href) as typeof import('../src/inventory/domain/stock.js');

describe('container distribution', () => {
  const total = { kind: 'ESTIMATED', value: '1', unit: 'kg' } as const;
  it('conserves a known amount across an explicitly equal or uneven distribution', () => {
    expect(containerQuantities(total, { kind: 'EQUAL', count: 2 })).toEqual(['0.5', '0.5']);
    expect(containerQuantities(total, { kind: 'EXPLICIT', amounts: [
      { kind: 'EXACT', value: '750', unit: 'g' }, { kind: 'EXACT', value: '0.25', unit: 'kg' },
    ] })).toEqual(['0.75', '0.25']);
  });
  it('requires a known total and representable allocations that fully account for it', () => {
    expect(containerQuantities({ kind: 'UNKNOWN' }, { kind: 'EQUAL', count: 2 })).toBeNull();
    expect(containerQuantities(total, { kind: 'EQUAL', count: 3 })).toBeNull();
    expect(containerQuantities({ kind: 'EXACT', value: '3', unit: 'piece' }, { kind: 'EQUAL', count: 2 })).toBeNull();
    expect(containerQuantities(total, { kind: 'EXPLICIT', amounts: [{ kind: 'EXACT', value: '800', unit: 'g' }] })).toBeNull();
  });
});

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

describe('compatible stock units', () => {
  it('converts a measured withdrawal to the position unit without losing its estimate', () => {
    const before = { freezerId: 'freezer', locationId: 'location', quantity: { kind: 'ESTIMATED', value: '1', unit: 'kg' } } as const;
    expect(changePosition(before, {
      positionId: 'position', sourceFreezerId: 'freezer', sourceLocationId: 'location', operation: 'CONSUME',
      amount: { kind: 'MEASURED', value: '250', unit: 'g' },
    })?.after?.quantity).toEqual({ kind: 'ESTIMATED', value: '0.75', unit: 'kg' });
  });
  it('converts volume units and rejects conversion between unrelated families', () => {
    const before = { freezerId: 'freezer', locationId: 'location', quantity: { kind: 'EXACT', value: '1', unit: 'l' } } as const;
    const command = {
      positionId: 'position', sourceFreezerId: 'freezer', sourceLocationId: 'location', operation: 'CONSUME',
      amount: { kind: 'MEASURED', value: '25', unit: 'cl' },
    } as const;
    expect(changePosition(before, command)?.after?.quantity).toEqual({ kind: 'EXACT', value: '0.75', unit: 'l' });
    expect(changePosition(before, { ...command, amount: { ...command.amount, unit: 'kg' } })).toBeNull();
  });
});

describe('fractions of known stock', () => {
  it('calculates the requested fraction from the supplied initial or remaining quantity', () => {
    expect(fractionOf({ kind: 'EXACT', value: '750', unit: 'g' }, 1, 2))
      .toEqual({ kind: 'EXACT', value: '375', unit: 'g' });
    expect(fractionOf({ kind: 'ESTIMATED', value: '1', unit: 'kg' }, 1, 2))
      .toEqual({ kind: 'ESTIMATED', value: '0.5', unit: 'kg' });
  });
  it('rejects unknown, indivisible, inexact and invalid fractions', () => {
    expect(fractionOf({ kind: 'UNKNOWN' }, 1, 2)).toBeNull();
    expect(fractionOf({ kind: 'EXACT', value: '3', unit: 'piece' }, 1, 2)).toBeNull();
    expect(fractionOf({ kind: 'EXACT', value: '1', unit: 'g' }, 1, 3)).toBeNull();
    expect(fractionOf({ kind: 'EXACT', value: '1', unit: 'g' }, 1, 0)).toBeNull();
    expect(fractionOf({ kind: 'EXACT', value: '1', unit: 'g' }, 2, 1)).toBeNull();
  });
  it('conserves quantities at six decimal places and refuses halves between two representable values', () => {
    function micrograms(value: bigint) {
      return (value / 1_000_000n) + '.' + (value % 1_000_000n).toString().padStart(6, '0');
    }
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: 499_999_999_999_999_999n }), (half) => {
      const amount = { kind: 'EXACT', unit: 'g' } as const;
      expect(fractionOf({ ...amount, value: micrograms(2n * half) }, 1, 2)?.value).toBe(
        micrograms(half).replace(/0+$/, '').replace(/\.$/, ''),
      );
      expect(fractionOf({ ...amount, value: micrograms(2n * half + 1n) }, 1, 2)).toBeNull();
    }));
  });
});

const { Inventory } = await import(new URL('../dist/inventory/application/inventory.js', import.meta.url).href) as typeof import('../src/inventory/application/inventory.js');
const unusedEquivalences = { listEquivalences: async () => [], setEquivalence: async () => false,
  split: async () => ({ status: 'unavailable' as const }), correct: async () => ({ status: 'unavailable' as const }),
  history: async () => [], undo: async () => ({ status: 'unavailable' as const }),
  reconcileMissing: async () => ({ status: 'unavailable' as const }) };
it('normalizes the command and passes its domain event to the transactional port', async () => {
  const calls: unknown[] = [];
  const store = {
    ...unusedEquivalences,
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

it('conserves the same remainder when measured in equivalent mass units', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 999_999_999 }), (grams) => {
    const before = { ...source, quantity: { ...exact, value: '1000000' } };
    const command = { ...selection, operation: 'CONSUME' } as const;
    const inKilograms = (grams / 1000).toFixed(3);
    const usingGrams = changePosition(before, { ...command, amount: { kind: 'MEASURED', unit: 'g', value: String(grams) } });
    expect(usingGrams?.after).toBeDefined();
    expect(changePosition(before, { ...command, amount: { kind: 'MEASURED', unit: 'kg', value: inKilograms } })).toEqual(usingGrams);
  }));
});

const packetSize = { fromUnit: 'packet', toUnit: 'g', value: '250' } as const;

it('uses a declared equivalence without allowing a fractional number of packets', () => {
  const before = { ...source, quantity: { kind: 'EXACT', unit: 'packet', value: '4' } } as const;
  const command = { ...selection, operation: 'CONSUME', amount: { kind: 'MEASURED', unit: 'kg', value: '0.25' } } as const;
  expect(changePosition(before, command)).toBeNull();
  expect(changePosition(before, command, { equivalence: packetSize })?.after?.quantity).toEqual({ ...before.quantity, value: '3' });
  expect(changePosition(before, { ...command, amount: { ...command.amount, value: '0.125' } }, { equivalence: packetSize })).toBeNull();
});

it('selects the initial or remaining basis explicitly and rejects an overdraw', () => {
  const before = { ...source, quantity: { ...exact, value: '0.75' } };
  const command = { ...selection, operation: 'CONSUME', amount: withdrawalAmount({
    kind: 'FRACTION', basis: 'REMAINING', numerator: 1, denominator: 2,
  }) } as const;
  expect(changePosition(before, command, { initialQuantity: exact })?.after?.quantity).toEqual({ ...exact, value: '0.375' });
  const initial = { ...command, amount: withdrawalAmount({ kind: 'FRACTION', basis: 'INITIAL', numerator: 2, denominator: 4 }) };
  expect(initial.amount).toEqual({ kind: 'FRACTION', basis: 'INITIAL', numerator: 1, denominator: 2 });
  expect(changePosition(before, initial, { initialQuantity: exact })?.after?.quantity).toEqual({ ...exact, value: '0.25' });
  expect(changePosition(before, initial, { initialQuantity: { ...exact, value: '2' } })).toBeNull();
});

it('groups compatible quantities by product and discloses estimates and unknown positions', () => {
  expect(summarizeStock([
    { productId: 'p', quantity: exact },
    { productId: 'p', quantity: { kind: 'ESTIMATED', unit: 'g', value: '50' } },
    { productId: 'p', quantity: { kind: 'EXACT', unit: 'packet', value: '2' }, equivalence: packetSize },
    { productId: 'p', quantity: { kind: 'EXACT', unit: 'ml', value: '300' } },
    { productId: 'p', quantity: { kind: 'UNKNOWN' } },
    { productId: 'q', quantity: { kind: 'UNKNOWN' } },
  ])).toEqual([
    { productId: 'p', hasUnknown: true, quantities: [
      { kind: 'ESTIMATED', unit: 'g', value: '1550' },
      { kind: 'EXACT', unit: 'ml', value: '300' },
    ] },
    { productId: 'q', hasUnknown: true, quantities: [] },
  ]);
});

it('applies whole-container divisibility after summing positions with the same conversion', () => {
  const equivalence = { fromUnit: 'kg', toUnit: 'packet', value: '1' } as const;
  const existing = { productId: 'p', quantity: { kind: 'EXACT', unit: 'packet', value: '1' } } as const;
  const half = { productId: 'p', quantity: { kind: 'EXACT', unit: 'g', value: '500' }, equivalence } as const;
  const full = { ...half, quantity: { ...half.quantity, unit: 'kg', value: '1' } } as const;
  expect(summarizeStock([half, half, existing])).toEqual(summarizeStock([full, existing]));
  expect(summarizeStock([half, existing])).toEqual([{
    productId: 'p', hasUnknown: false, quantities: [
      { kind: 'EXACT', unit: 'g', value: '500' }, { kind: 'EXACT', unit: 'packet', value: '1' },
    ],
  }]);
});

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
  const inventory = new Inventory({ ...unusedEquivalences, change, add: async () => ({ status: 'unavailable' }), list: async () => [] });
  const input = { ...selection, operation: 'THAW', amount: { ...measured, value: '0.5000' } } as const;
  expect(await inventory.change('actor', 'home', 'command', input)).toEqual({ status: 'applied' });
  expect(change).toHaveBeenCalledWith('actor', 'home', 'command', {
    ...input, amount: { ...measured, value: '0.5' },
  }, expect.any(Function));
  await expect(inventory.change('actor', 'home', 'invalid', { ...input, amount: { ...measured, value: '0' } }))
    .rejects.toThrow(InvalidStock);
  expect(change).toHaveBeenCalledTimes(1);
});

describe('splitting a stock position', () => {
  it('conserves a known estimated quantity and rejects unknown or inconsistent splits', async () => {
    const stock = await import(new URL('../dist/inventory/domain/stock.js', import.meta.url).href);
    expect(stock.splitPosition({ kind: 'ESTIMATED', value: '1', unit: 'kg' }, ['0.25', '0.750'])).toEqual([
      { kind: 'ESTIMATED', value: '0.25', unit: 'kg' }, { kind: 'ESTIMATED', value: '0.75', unit: 'kg' },
    ]);
    expect(stock.splitPosition({ kind: 'UNKNOWN' }, ['1', '1'])).toBeNull();
    expect(stock.splitPosition({ kind: 'EXACT', value: '2', unit: 'piece' }, ['1', '2'])).toBeNull();
    expect(stock.splitPosition({ kind: 'EXACT', value: '2', unit: 'piece' }, ['0.5', '1.5'])).toBeNull();
  });
});

describe('correcting observed stock', () => {
  it('records an explicit known or estimated observation and preserves location', async () => {
    const stock = await import(new URL('../dist/inventory/domain/stock.js', import.meta.url).href);
    const before = { freezerId: 'freezer', locationId: 'location', quantity: { kind: 'UNKNOWN' } };
    expect(stock.correctPosition(before, { kind: 'ESTIMATED', value: '1.500', unit: 'kg' })).toEqual({
      freezerId: 'freezer', locationId: 'location', quantity: { kind: 'ESTIMATED', value: '1.5', unit: 'kg' },
    });
    expect(stock.correctPosition(before, null)).toBeNull();
  });
  it('rejects invalid quantities and indivisible fractions', async () => {
    const stock = await import(new URL('../dist/inventory/domain/stock.js', import.meta.url).href);
    const before = { freezerId: 'freezer', locationId: 'location', quantity: { kind: 'UNKNOWN' } };
    expect(() => stock.correctPosition(before, { kind: 'EXACT', value: '0.5', unit: 'piece' })).toThrow();
    expect(() => stock.correctPosition(before, { kind: 'EXACT', value: '0', unit: 'kg' })).toThrow();
  });
});

it('normalizes a correction before sending it to the transactional port', async () => {
  const correct = vi.fn<InventoryStore['correct']>(async (_actor, _home, _id, command, decide) => {
    expect(command.quantity).toEqual({ kind: 'ESTIMATED', value: '1.5', unit: 'kg' });
    expect(decide({ freezerId: 'f', locationId: 'l', quantity: { kind: 'UNKNOWN' } })).toEqual({
      freezerId: 'f', locationId: 'l', quantity: command.quantity,
    });
    return { status: 'applied' };
  });
  const store = { ...unusedEquivalences, correct, add: async () => ({ status: 'unavailable' as const }),
    change: async () => ({ status: 'unavailable' as const }), list: async () => [] };
  expect(await new Inventory(store).correct('actor', 'home', 'command', {
    positionId: 'position', expectedVersion: 3, quantity: { kind: 'ESTIMATED', value: '1.500', unit: 'kg' },
  })).toEqual({ status: 'applied' });
  expect(correct).toHaveBeenCalledOnce();
});

describe('compensating a stock movement', () => {
  it('restores the recorded positions only when their current states and revision still match', async () => {
    const stock = await import(new URL('../dist/inventory/domain/stock.js', import.meta.url).href);
    const before = { freezerId: 'f', locationId: 'l', quantity: { kind: 'EXACT', value: '2', unit: 'piece' } };
    const after = { ...before, quantity: { ...before.quantity, value: '1' } };
    const changes = [{ positionId: 'p', before, after, current: after }];
    expect(stock.undoSnapshots(changes, 3, 3)).toEqual([{ positionId: 'p', after: before }]);
    expect(stock.undoSnapshots(changes, 3, 4)).toBeNull();
    expect(stock.undoSnapshots([{ ...changes[0], current: before }], 3, 3)).toBeNull();
  });
  it('handles added, removed and split positions together without duplicate IDs', async () => {
    const stock = await import(new URL('../dist/inventory/domain/stock.js', import.meta.url).href);
    const position = { freezerId: 'f', locationId: 'l', quantity: { kind: 'UNKNOWN' } };
    const changes = [{ positionId: 'original', before: position, after: null, current: null },
      { positionId: 'child', before: null, after: position, current: position }];
    expect(stock.undoSnapshots(changes, 2, 2)).toEqual([{ positionId: 'original', after: position }, { positionId: 'child', after: null }]);
    expect(stock.undoSnapshots([...changes, changes[0]], 2, 2)).toBeNull();
    expect(stock.undoSnapshots([{ positionId: 'unknown', before: position, after: position, current: position }], 2, 2))
      .toEqual([{ positionId: 'unknown', after: position }]);
  });
});

it('prepares compensation through the transactional port with the recorded revision', async () => {
  const snapshot = { positionId: 'p', freezerId: 'f', locationId: 'l', quantity: { kind: 'UNKNOWN' },
    initialQuantity: { kind: 'UNKNOWN' }, individualContainer: false } as const;
  const undo = vi.fn<InventoryStore['undo']>(async (_actor, _home, _id, _movement, decide) => {
    expect(decide([snapshot], [], 4, 4)).toEqual([snapshot]);
    expect(decide([snapshot], [], 4, 5)).toBeNull();
    return { status: 'applied' };
  });
  const store = { ...unusedEquivalences, undo, add: async () => ({ status: 'unavailable' as const }),
    change: async () => ({ status: 'unavailable' as const }), list: async () => [] };
  expect(await new Inventory(store).undo('actor', 'home', 'command', 'movement')).toEqual({ status: 'applied' });
  expect(undo).toHaveBeenCalledOnce();
});

describe('recording an observed position after historical stock is absent', () => {
  it('creates a new explicit observation, preserving unknown and normalizing known quantities', async () => {
    const stock = await import(new URL('../dist/inventory/domain/stock.js', import.meta.url).href);
    expect(stock.reconcileMissingPosition('f', 'l', { kind: 'ESTIMATED', value: '1.500', unit: 'kg' }))
      .toEqual({ freezerId: 'f', locationId: 'l', quantity: { kind: 'ESTIMATED', value: '1.5', unit: 'kg' } });
    expect(stock.reconcileMissingPosition('f', 'l', { kind: 'UNKNOWN' }))
      .toEqual({ freezerId: 'f', locationId: 'l', quantity: { kind: 'UNKNOWN' } });
    expect(() => stock.reconcileMissingPosition('f', 'l', { kind: 'EXACT', value: '0', unit: 'piece' })).toThrow();
  });
});
