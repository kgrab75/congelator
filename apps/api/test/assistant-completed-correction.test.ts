import { describe, expect, it } from 'vitest';
import type { ExplicitInventoryIntent } from '../src/assistant/application/explicit-intent.js';
import type { StockSnapshot } from '../src/assistant/application/plan-stock-action.js';
const { parseCompletedCorrection } = await import(new URL('../dist/assistant/application/completed-correction.js', import.meta.url).href) as typeof import('../src/assistant/application/completed-correction.js');
const { matchesStockReferences, planStockActions } = await import(new URL('../dist/assistant/application/plan-stock-action.js', import.meta.url).href) as typeof import('../src/assistant/application/plan-stock-action.js');

describe('conversational corrections', () => {
  it('recognizes an explicitly observed current quantity', () => {
    expect(parseCompletedCorrection("Corrige la quantité actuelle d'agneau à 300 g dans le tiroir du haut")).toEqual({
      kind: 'COMMANDS', intents: [{ operation: 'CORRECT', product: 'agneau', source: 'tiroir du haut', amount: { kind: 'EXACT', unit: 'g', value: '300' } }],
    });
  });
  it.each([
    ["Finalement, je n'avais pas 500 g d'agneau mais 300 g", 'RECORDED_QUANTITY'],
    ["En fait, je n’ai pas ajouté 500 grammes d’agneau mais 300 g", 'ADD'],
    ["Finalement, je n'avais pas consommé 500 g d'agneau mais 300 g", 'CONSUME'],
  ])('recognizes the historical effect in %s', (message, movementOperation) => {
    expect(parseCompletedCorrection(message)).toEqual({ kind: 'COMMANDS', intents: [{
      operation: 'HISTORICAL_CORRECTION', product: 'agneau', movementOperation,
      recorded: { kind: 'EXACT', unit: 'g', value: '500' }, replacement: { kind: 'EXACT', unit: 'g', value: '300' },
    }] });
  });
  it('recognizes undo by operation, product and location', () => {
    expect(parseCompletedCorrection("Annule le dernier ajout d’agneau dans le tiroir du haut")).toEqual({
      kind: 'COMMANDS', intents: [{ operation: 'UNDO', movementId: '', selection: {
        movementOperation: 'ADD', product: 'agneau', source: 'tiroir du haut', latest: true,
      } }],
    });
  });
  it('leaves independent completed actions after a negated purchase to the existing parser', () => {
    expect(parseCompletedCorrection("Je n'ai pas acheté de poisson ; j'ai rangé 2 portions de soupe dans le tiroir du bas.")).toBeNull();
  });
  it('recognizes the restrictive-negation form for correcting a previous consumption', () => {
    expect(parseCompletedCorrection("Finalement, je n’ai mangé qu’une glace.")).toEqual({ kind: 'COMMANDS', intents: [{
      operation: 'HISTORICAL_CORRECTION', movementOperation: 'CONSUME', product: 'glace', ownMovement: true,
      replacement: { kind: 'EXACT', unit: 'piece', value: '1' },
    }] });
  });
  it.each([
    "Il reste maintenant 300 g d’agneau dans le tiroir du haut.",
    'Rectifie la quantité actuelle d’agneau à 300 grammes dans le tiroir du haut',
  ])('recognizes a current observation in %s', (message) => {
    expect(parseCompletedCorrection(message)).toMatchObject({ kind: 'COMMANDS', intents: [{
      operation: 'CORRECT', product: 'agneau', source: 'tiroir du haut', amount: { kind: 'EXACT', unit: 'g', value: '300' },
    }] });
  });
  it.each([
    "Demain il restera 300 g d'agneau dans le tiroir du haut",
    "S'il reste 300 g d'agneau dans le tiroir du haut",
    "Il ne reste pas 300 g d'agneau dans le tiroir du haut",
    "Si finalement je n’avais pas 500 g d’agneau mais 300 g",
    "Demain, annule le dernier ajout d’agneau",
    "N’annule pas le dernier ajout d’agneau",
    "Finalement, je n'avais pas 500 g d’agneau mais 300 g puis ajoute 1 kg de poulet",
  ])('does not execute future, hypothetical or negated statements: %s', (message) => {
    expect(parseCompletedCorrection(message)?.kind).not.toBe('COMMANDS');
  });
});

describe('historical correction planning', () => {
  const grams = (value: string) => ({ kind: 'EXACT' as const, unit: 'g' as const, value });
  const state = (value: string) => ({ freezerId: 'freezer', locationId: 'location', quantity: grams(value) });
  const template = { lotId: 'lot', positionId: 'position', productId: 'product', actorId: 'actor', source: 'MANUAL',
    positionPresent: true, lotVersion: 3, reverseOf: null, reconciles: null, children: [], removedChildren: [] };
  const withdrawal = { ...template, id: '01900000-0000-7000-8000-000000000001', operation: 'CONSUME', occurredAt: '2026-01-01',
    before: state('1000'), after: state('500'), amount: { kind: 'MEASURED' as const, unit: 'g' as const, value: '500' } };
  const later = { ...withdrawal, id: '01900000-0000-7000-8000-000000000002', occurredAt: '2026-01-02',
    before: state('500'), after: state('400'), amount: { ...withdrawal.amount, value: '100' } };
  const snapshot: StockSnapshot = {
    products: [{ id: 'product', name: 'Agneau', aliases: [] }], freezers: [], history: [later, withdrawal],
    stock: [{ lotId: 'lot', positionId: 'position', productId: 'product', version: 3, individualContainer: false, ...state('400') }],
  };
  const intent: ExplicitInventoryIntent = { operation: 'HISTORICAL_CORRECTION', movementOperation: 'CONSUME', product: 'agneau',
    recorded: grams('500'), replacement: grams('300') };

  it('restores only the difference in an earlier withdrawal using compatible units', () => {
    const request = { ...intent, recorded: { ...grams('0.5'), unit: 'kg' as const } };
    expect(planStockActions([request], snapshot)).toMatchObject({ status: 'ready', requiresConfirmation: false,
      actions: [{ type: 'CORRECT', input: { positionId: 'position', expectedVersion: 3, quantity: grams('600') } }] });
  });

  it.each([
    ['a later correction', { ...later, operation: 'CORRECT' }],
    ['a relative withdrawal', { ...later, amount: { kind: 'FRACTION', basis: 'REMAINING', numerator: 1, denominator: 5 } }],
    ['an incomplete historical chain', { ...later, before: state('600') }],
    ['a transaction started before the selected movement and committed after it', { ...later, occurredAt: '2025-12-31' }],
  ] satisfies [string, StockSnapshot['history'][number]][])('rejects a historical correction after %s', (_, changedLater) => {
    expect(planStockActions([intent], { ...snapshot, history: [changedLater, withdrawal] })).toMatchObject({
      status: 'clarification', remaining: [{ issue: { field: 'historyConflict' } }],
    });
  });

  it('asks which movement is intended when the past amount or explicit movement contradicts the records', () => {
    for (const request of [{ ...intent, recorded: grams('1000') }, { ...intent, movementId: later.id }]) {
      expect(planStockActions([request], snapshot)).toMatchObject({
        status: 'clarification', remaining: [{ issue: { field: 'movementId' } }],
      });
    }
  });

  it('rejects a historical correction that would make intervening withdrawals exceed the stock', () => {
    expect(planStockActions([{ ...intent, replacement: grams('950') }], snapshot)).toMatchObject({
      status: 'clarification', remaining: [{ issue: { field: 'historyConflict' } }],
    });
  });

  it('cannot erase the position before a later recorded move', () => {
    const moved = { ...later, operation: 'MOVE', before: state('500'), after: { ...state('500'), locationId: 'other' } };
    expect(planStockActions([{ ...intent, replacement: grams('1000') }], {
      ...snapshot, history: [moved, withdrawal], stock: [{ ...snapshot.stock[0], ...moved.after }],
    })).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'historyConflict' } }] });
  });

  it('rejects an original fraction presented as a measured historical withdrawal', () => {
    const fraction = { ...withdrawal, amount: { kind: 'FRACTION' as const, basis: 'REMAINING' as const, numerator: 1, denominator: 2 } };
    expect(planStockActions([intent], { ...snapshot, history: [later, fraction] })).toMatchObject({
      status: 'clarification', remaining: [{ issue: { field: 'historyConflict' } }],
    });
  });

  it('only accepts a position still at its observed version when clarifying a current correction', () => {
    const positionId = '01900000-0000-7000-8000-000000000003';
    const first = { ...snapshot.stock[0], positionId };
    const second = { ...snapshot.stock[0], positionId: 'other-position', locationId: 'other', lotId: 'other-lot' };
    const observed: StockSnapshot = { ...snapshot, stock: [first, second], freezers: [{
      id: 'freezer', name: 'Cuisine', rootLocationId: 'root', template: 'custom', locations: ['location', 'other']
        .map((id, index) => ({ id, parentId: 'root', name: id, position: index + 1 })),
    }] };
    const correction = { operation: 'CORRECT' as const, product: 'agneau', amount: grams('600') };
    const plan = planStockActions([correction], observed);
    const references = plan.remaining[0]?.references;
    expect(references).toBeDefined();
    const select = { ...correction, source: { kind: 'ID' as const, value: positionId } };
    expect(matchesStockReferences(references!, select, { ...observed, stock: [first, { ...second, version: 4 }] })).toBe(true);
    expect(matchesStockReferences(references!, select, { ...observed, stock: [{ ...first, version: 4, quantity: grams('300') }, second] })).toBe(false);
  });

  it('offers plausible catalog products and binds their original position versions', () => {
    const observed: StockSnapshot = { ...snapshot, products: [{ id: 'product', name: 'Agneau haché', aliases: [] }],
      freezers: [{ id: 'freezer', name: 'Cuisine', rootLocationId: 'root', template: 'custom',
        locations: [{ id: 'location', parentId: 'root', name: 'Tiroir du haut', position: 1 }] }] };
    const correction = { operation: 'CORRECT' as const, product: 'agneau', amount: grams('600') };
    const plan = planStockActions([correction], observed);
    expect(plan).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'product', choices: ['Agneau haché (product)'] } }] });
    const references = plan.remaining[0]?.references;
    expect(references).toBeDefined();
    const clarified = { ...correction, product: { kind: 'ID' as const, value: 'product' } };
    expect(matchesStockReferences(references!, clarified, observed)).toBe(true);
    expect(matchesStockReferences(references!, clarified, { ...observed, stock: [{ ...observed.stock[0], version: 4 }] })).toBe(false);
  });

  it.each([undefined, grams('500')])('asks which withdrawal to rectify before ruling out an unsupported fractional movement (%j)', (recorded) => {
    const otherLot = { ...later, lotId: 'other-lot', positionId: 'other-position',
      before: state('1000'), after: state('500'), amount: { kind: 'FRACTION' as const, basis: 'REMAINING' as const, numerator: 1, denominator: 2 } };
    const history = [otherLot, withdrawal];
    const current: StockSnapshot = { ...snapshot, actor: 'actor', history,
      stock: [{ ...snapshot.stock[0], ...withdrawal.after }, { ...snapshot.stock[0], ...otherLot.after, lotId: otherLot.lotId, positionId: otherLot.positionId }] };
    const request = { ...intent, recorded, ownMovement: true as const };
    const plan = planStockActions([request], current);
    expect(plan).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'movementId', choices: [
      expect.stringContaining(otherLot.id), expect.stringContaining(withdrawal.id),
    ] } }] });
    expect(planStockActions([{ ...request, movementId: otherLot.id }], current)).toMatchObject({ status: 'clarification',
      remaining: [{ issue: { field: 'historyConflict' } }] });
    expect(planStockActions([{ ...request, movementId: withdrawal.id }], current)).toMatchObject({ status: 'ready',
      actions: [{ type: 'CORRECT', input: { positionId: withdrawal.positionId, quantity: grams('700') } }] });
  });

  it('does not silently select a known withdrawal when another has an unknown recorded effect', () => {
    const unknown = { ...later, lotId: 'unknown-lot', positionId: 'unknown-position',
      after: { ...later.after, quantity: { kind: 'UNKNOWN' as const } } };
    const current: StockSnapshot = { ...snapshot, history: [unknown, withdrawal], stock: [{ ...snapshot.stock[0], ...withdrawal.after }] };
    expect(planStockActions([intent], current)).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'movementId', choices: [
      expect.stringContaining(unknown.id), expect.stringContaining(withdrawal.id),
    ] } }] });
  });

  it.each([
    ['ADD', 'ADD', { ...grams('500'), kind: 'ESTIMATED' }],
    ['ADD', 'ADD', { kind: 'UNKNOWN' }],
    ['ADD', 'ADD', { kind: 'EXACT', unit: 'portion', value: '2' }],
    ['RECORDED_QUANTITY', 'CORRECT', { ...grams('500'), kind: 'ESTIMATED' }],
  ] as const)('clarifies %s when a competing %s has quantity %j', (movementOperation, operation, quantity) => {
    const addition = { ...withdrawal, operation: 'ADD', before: null, after: state('500') };
    const other = { ...later, operation, lotId: 'other-lot', positionId: 'other-position', after: { ...later.after, quantity } };
    const current: StockSnapshot = { ...snapshot, history: [other, addition], stock: [
      { ...snapshot.stock[0], ...addition.after },
      { ...snapshot.stock[0], ...other.after, lotId: other.lotId, positionId: other.positionId },
    ] };
    const request = { ...intent, movementOperation, replacement: grams('600') };
    expect(planStockActions([request], current)).toMatchObject({ status: 'clarification', remaining: [{ issue: {
      field: 'movementId', choices: [expect.stringContaining(other.id), expect.stringContaining(addition.id)],
    } }] });
    expect(planStockActions([{ ...request, movementId: other.id }], current)).toMatchObject({ status: 'clarification',
      remaining: [{ issue: { field: 'historyConflict' } }] });
    expect(planStockActions([{ ...request, movementId: addition.id }], current)).toMatchObject({ status: 'ready',
      actions: [{ type: 'CORRECT', input: { positionId: addition.positionId, quantity: grams('600') } }] });
  });

  it('distinguishes a provably different original quantity in compatible units', () => {
    const addition = { ...withdrawal, operation: 'ADD', before: null, after: state('500') };
    const other = { ...later, operation: 'ADD', lotId: 'other-lot', positionId: 'other-position', before: null,
      after: { ...later.after, quantity: { ...grams('0.4'), unit: 'kg' as const } } };
    const current: StockSnapshot = { ...snapshot, history: [other, addition], stock: [{ ...snapshot.stock[0], ...addition.after }] };
    expect(planStockActions([{ ...intent, movementOperation: 'ADD', replacement: grams('600') }], current)).toMatchObject({
      status: 'ready', actions: [{ type: 'CORRECT', input: { positionId: addition.positionId, quantity: grams('600') } }],
    });
  });
});
