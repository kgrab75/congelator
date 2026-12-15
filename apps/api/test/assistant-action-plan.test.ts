import { describe, expect, it } from 'vitest';

const { acceptsClarification, matchesStockReferences, planStockActions } = await import(new URL('../dist/assistant/application/plan-stock-action.js', import.meta.url).href) as typeof import('../src/assistant/application/plan-stock-action.js');
const { parseExplicitInventoryIntent } = await import(new URL('../dist/assistant/application/explicit-intent.js', import.meta.url).href) as typeof import('../src/assistant/application/explicit-intent.js');

describe('planning explicit assistant stock actions', () => {
  const product = { id: 'product', name: 'Petits pois', aliases: ['pois'] };
  const freezer = { id: 'freezer', name: 'Cuisine', rootLocationId: 'root', template: 'custom' as const,
    locations: [{ id: 'top', parentId: 'root', name: 'Tiroir haut', position: 1 }] };
  const stock = { productId: 'product', freezerId: 'freezer', locationId: 'top', lotId: 'lot', positionId: 'position',
    version: 3, individualContainer: false, quantity: { kind: 'EXACT' as const, value: '4', unit: 'portion' as const } };
  const snapshot = { products: [product], freezers: [freezer], stock: [stock], history: [] };

  it('asks which freezer contains a named source even when only one has matching stock', () => {
    const second = { ...freezer, id: 'other-freezer', name: 'Garage', locations: [
      { ...freezer.locations[0], id: 'other-top' },
    ] };
    const result = planStockActions([{ operation: 'MOVE', product: 'pois', source: 'Tiroir haut', destination: 'Tiroir bas' }], {
      ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations,
        { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }, second],
    });
    expect(result).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'source', choices: [
      'Cuisine › Tiroir haut (top)', 'Garage › Tiroir haut (other-top)',
    ] } }] });
  });

  it('pins the selected lot before asking whether the whole position moved', () => {
    const move = { operation: 'MOVE' as const, product: 'pois', source: 'Tiroir haut', destination: 'Tiroir bas', requiresWholePosition: true as const };
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations,
      { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }] };
    const plan = planStockActions([move], accessible);
    expect(plan).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'scope' },
      references: { source: { positionId: 'position', lotId: 'lot', version: 3 }, destination: { locationId: 'bottom' } } }] });
    expect(acceptsClarification(move, 'scope', { ...move, requiresWholePosition: undefined })).toBe(true);
    expect(acceptsClarification(move, 'destination', { ...move, destination: 'Tiroir haut', requiresWholePosition: undefined })).toBe(false);
  });

  it('does not apply grouped moves and withdrawals of the same product using a stale snapshot', () => {
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations,
      { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }], stock: [stock,
      { ...stock, locationId: 'bottom', positionId: 'second', lotId: 'second-lot' }] };
    expect(planStockActions([
      { operation: 'MOVE', product: 'pois', source: 'Tiroir haut', destination: 'Tiroir bas' },
      { operation: 'CONSUME', product: 'pois', source: 'Tiroir bas', amount: { kind: 'EXACT', value: '1', unit: 'portion' } },
    ], accessible)).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'source' } }, { issue: { field: 'source' } }] });
  });

  it('plans independent moves of different lots of the same product', () => {
    const locations = ['one', 'two', 'three', 'four'].map((id) => ({ ...freezer.locations[0], id, name: id }));
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations }], stock: [
      { ...stock, locationId: 'one' }, { ...stock, locationId: 'three', positionId: 'second', lotId: 'second-lot' },
    ] };
    expect(planStockActions([
      { operation: 'MOVE', product: 'pois', source: 'one', destination: 'two' },
      { operation: 'MOVE', product: 'pois', source: 'three', destination: 'four' },
    ], accessible)).toMatchObject({ status: 'ready', actions: [
      { input: { positionId: 'position', locationId: 'two' } }, { input: { positionId: 'second', locationId: 'four' } },
    ] });
  });

  it('does not plan an addition and an all-stock move from the same location on one snapshot', () => {
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations,
      { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }] };
    expect(planStockActions([
      { operation: 'ADD', product: 'pois', destination: 'Tiroir haut', amount: { kind: 'EXACT', value: '1', unit: 'portion' } },
      { operation: 'MOVE', product: 'pois', source: 'Tiroir haut', destination: 'Tiroir bas' },
    ], accessible)).toMatchObject({ status: 'clarification', remaining: [{ slot: 1 }, { slot: 2, issue: { field: 'source' } }] });
  });

  it.each(['CONSUME', 'DISCARD'] as const)('clarifies %s when earlier packages add plausible positions', (operation) => {
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations,
      { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }] };
    const amount = { kind: 'EXACT' as const, value: '1', unit: 'portion' as const };
    const addition = { operation: 'ADD' as const, product: 'pois', destination: '',
      amount: { ...amount, value: '4' }, packaging: { type: 'box' as const, containers: [
        { value: '2', destination: 'Tiroir bas' }, { value: '2', destination: 'Tiroir haut' },
      ] } };
    const withdrawal = { operation, product: product.name, amount };
    for (const source of [undefined, 'Tiroir haut']) {
      expect(planStockActions([addition, { ...withdrawal, source }], accessible)).toMatchObject({ status: 'clarification',
        remaining: [{ slot: 1, binding: { action: { type: 'ADD' } } }, { slot: 2, issue: { field: 'packagingSource' } }],
      });
    }
    const explicit = { ...withdrawal, source: { kind: 'ID' as const, value: stock.positionId } };
    expect(planStockActions([addition, explicit], accessible)).toMatchObject({ status: 'ready',
      actions: [{ type: 'ADD' }, { input: { operation, positionId: stock.positionId } }] });
    expect(planStockActions([{ ...addition, destination: 'Tiroir bas', packaging: {
      ...addition.packaging, containers: [{ value: '2' }, { value: '2' }],
    } }, { ...withdrawal, source: 'Tiroir haut' }], accessible)).toMatchObject({ status: 'ready',
      actions: [{ type: 'ADD' }, { input: { operation, positionId: stock.positionId } }] });
    expect(planStockActions([{ ...withdrawal, source: 'Tiroir haut' }, addition], accessible)).toMatchObject({ status: 'ready',
      actions: [{ input: { operation, positionId: stock.positionId } }, { type: 'ADD' }] });
  });

  it('clarifies a correction when earlier packages create plausible positions', () => {
    const amount = { kind: 'EXACT' as const, value: '4', unit: 'portion' as const };
    const addition = { operation: 'ADD' as const, product: 'pois', destination: 'Tiroir haut', amount,
      packaging: { type: 'box' as const, containers: [{ value: '2' }, { value: '2' }] } };
    const correction = { operation: 'CORRECT' as const, product: 'pois', source: 'Tiroir haut',
      amount: { ...amount, value: '5' } };
    expect(planStockActions([addition, correction], snapshot)).toMatchObject({ status: 'clarification',
      remaining: [{ slot: 1 }, { slot: 2, issue: { field: 'packagingSource' } }] });
    expect(planStockActions([addition, { ...correction, source: { kind: 'ID', value: stock.positionId } }], snapshot))
      .toMatchObject({ remaining: [] });
  });

  it('does not plan an earlier undo and a move of the same product on one snapshot', () => {
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations,
      { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }], history: [{
      id: 'movement', lotId: 'other-lot', positionId: 'other-position', productId: 'product', actorId: 'actor',
      operation: 'MOVE', source: 'MANUAL', occurredAt: '2026-01-01', reverseOf: null, reconciles: null,
      lotVersion: 3, positionPresent: true, before: null, after: null, children: [], removedChildren: [],
    }] };
    expect(planStockActions([{ operation: 'UNDO', movementId: 'movement' },
      { operation: 'MOVE', product: 'pois', source: 'Tiroir haut', destination: 'Tiroir bas' }], accessible))
      .toMatchObject({ status: 'clarification', remaining: [{ slot: 1 }, { slot: 2, issue: { field: 'source' } }] });
  });

  it('permits an undo that does not affect the source of a later move', () => {
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations,
      { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }], history: [{
      id: 'movement', lotId: 'other-lot', positionId: 'other-position', productId: 'product', actorId: 'actor',
      operation: 'MOVE', source: 'MANUAL', occurredAt: '2026-01-01', reverseOf: null, reconciles: null,
      lotVersion: 3, positionPresent: true,
      before: { freezerId: 'freezer', locationId: 'elsewhere', quantity: stock.quantity },
      after: { freezerId: 'freezer', locationId: 'another', quantity: stock.quantity }, children: [], removedChildren: [],
    }] };
    expect(planStockActions([{ operation: 'UNDO', movementId: 'movement' },
      { operation: 'MOVE', product: 'pois', source: 'Tiroir haut', destination: 'Tiroir bas' }], accessible))
      .toMatchObject({ status: 'ready' });
  });

  it('accepts a specifically selected position when an earlier undo touches its location', () => {
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations,
      { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }], history: [{
      id: 'movement', lotId: 'other-lot', positionId: 'other-position', productId: 'product', actorId: 'actor',
      operation: 'MOVE', source: 'MANUAL', occurredAt: '2026-01-01', reverseOf: null, reconciles: null,
      lotVersion: 3, positionPresent: true, before: { freezerId: 'freezer', locationId: 'top', quantity: stock.quantity },
      after: { freezerId: 'freezer', locationId: 'bottom', quantity: stock.quantity }, children: [], removedChildren: [],
    }] };
    expect(planStockActions([{ operation: 'UNDO', movementId: 'movement' },
      { operation: 'MOVE', product: 'pois', source: { kind: 'ID', value: 'position' }, destination: 'Tiroir bas' }], accessible))
      .toMatchObject({ status: 'ready', actions: [{ type: 'UNDO' }, { input: { positionId: 'position' } }] });
  });

  it('plans a move before an addition to the source in the expressed order', () => {
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations,
      { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }] };
    expect(planStockActions([
      { operation: 'MOVE', product: 'pois', source: 'Tiroir haut', destination: 'Tiroir bas' },
      { operation: 'ADD', product: 'pois', destination: 'Tiroir haut', amount: { kind: 'EXACT', value: '1', unit: 'portion' } },
    ], accessible)).toMatchObject({ status: 'ready', actions: [
      { input: { operation: 'MOVE', positionId: 'position' } }, { type: 'ADD', input: { locationId: 'top' } },
    ] });
  });

  it('rejects an unsupported move amount while applying an independent action', () => {
    const accessible = { ...snapshot, products: [product, { id: 'rice', name: 'Riz', aliases: [] }],
      freezers: [{ ...freezer, locations: [...freezer.locations, { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }],
      stock: [stock, { ...stock, productId: 'rice', lotId: 'rice-lot', positionId: 'rice-position' }] };
    expect(planStockActions([
      { operation: 'MOVE', product: 'pois', source: 'Tiroir haut', destination: 'Tiroir bas', unverifiedAmount: '2 portions' },
      { operation: 'CONSUME', product: 'riz', amount: { kind: 'EXACT', value: '1', unit: 'portion' } },
    ], accessible)).toMatchObject({ status: 'ready', actions: [{ input: { operation: 'CONSUME', positionId: 'rice-position' } }],
      rejected: [{ slot: 1, intent: { unverifiedAmount: '2 portions' } }], remaining: [] });
  });

  it('moves a whole position only when its explicit amount exactly matches current stock', () => {
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations,
      { ...freezer.locations[0], id: 'bottom', name: 'Tiroir bas' }] }] };
    const move = { operation: 'MOVE' as const, product: 'pois', source: 'Tiroir haut', destination: 'Tiroir bas',
      wholeAmount: true as const, unverifiedAmount: '4 portions' };
    expect(planStockActions([move], accessible)).toMatchObject({ status: 'ready', actions: [{ input: { positionId: 'position' } }] });
    expect(planStockActions([{ ...move, unverifiedAmount: '2 portions' }], accessible)).toMatchObject({ status: 'clarification' });
    expect(planStockActions([move], { ...accessible, stock: [{ ...stock, quantity: { kind: 'UNKNOWN' as const } }] }))
      .toMatchObject({ status: 'clarification' });
  });

  it('does not count a rejected partial move toward the confirmation threshold', () => {
    const accessible = { ...snapshot, products: [product, { id: 'rice', name: 'Riz', aliases: [] },
      { id: 'bread', name: 'Pain', aliases: [] }], stock: [stock,
      { ...stock, productId: 'rice', lotId: 'rice-lot', positionId: 'rice-position' },
      { ...stock, productId: 'bread', lotId: 'bread-lot', positionId: 'bread-position' }] };
    const amount = { kind: 'EXACT' as const, value: '1', unit: 'portion' as const };
    expect(planStockActions([
      { operation: 'MOVE', product: 'pois', source: 'Tiroir haut', destination: 'Tiroir bas', unverifiedAmount: '2 portions' },
      { operation: 'CONSUME', product: 'riz', amount }, { operation: 'CONSUME', product: 'pain', amount },
    ], accessible)).toMatchObject({ status: 'ready', requiresConfirmation: false,
      rejected: [{ slot: 1 }], actions: [{ input: { positionId: 'rice-position' } }, { input: { positionId: 'bread-position' } }] });
  });

  const identifier = '00000000-0000-4000-8000-000000000001';
  const missingIdentifier = '00000000-0000-4000-8000-000000000002';

  it('passes fractions to the stock use case and requires a unique position', () => {
    const intent = { operation: 'CONSUME' as const, product: 'pois',
      amount: { kind: 'FRACTION' as const, basis: 'INITIAL' as const, numerator: 1, denominator: 2 } };
    expect(planStockActions([intent], snapshot)).toMatchObject({ status: 'ready', actions: [{ input: {
      positionId: 'position', amount: intent.amount,
    } }] });
    expect(planStockActions([intent], { ...snapshot, stock: [stock, { ...stock, positionId: 'second', lotId: 'second-lot' }] }))
      .toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'source' } }] });
    expect(acceptsClarification(intent, 'source', { ...intent, source: 'top' })).toBe(true);
    expect(acceptsClarification(intent, 'source', { ...intent, source: 'top', amount: { ...intent.amount, basis: 'REMAINING' } })).toBe(false);
  });

  it('binds the selected position before asking for the fraction basis', () => {
    const intent = { operation: 'CONSUME' as const, product: 'pois', source: 'tiroir haut',
      amount: { kind: 'MISSING_BASIS' as const, numerator: 1, denominator: 2 } };
    expect(planStockActions([intent], snapshot)).toMatchObject({ status: 'clarification', remaining: [{
      issue: { field: 'basis' }, references: { source: { positionId: 'position', lotId: 'lot', version: 3 } },
    }] });
  expect(planStockActions([{ ...intent, requiresIndividualContainer: true }], snapshot))
    .toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'source' } }] });
  expect(planStockActions([{ ...intent, requiresIndividualContainer: true }],
    { ...snapshot, stock: [{ ...stock, individualContainer: true }] })).toMatchObject({
    status: 'clarification', remaining: [{ issue: { field: 'basis' }, references: { source: { positionId: 'position' } } }],
  });
  });

  it('does not apply an action while another product might identify the same stock', () => {
    const amount = { kind: 'FRACTION' as const, basis: 'REMAINING' as const, numerator: 1, denominator: 2 };
    const result = planStockActions([
      { operation: 'CONSUME', product: 'pois', amount },
      { operation: 'CONSUME', product: 'petits pois fins', amount },
    ], snapshot);
    expect(result.status).toBe('clarification');
    expect(result.remaining).toHaveLength(2);
  });

  it('asks which lot is intended before filtering for an individually tracked package', () => {
    const intent = { operation: 'CONSUME' as const, product: 'pois', requiresIndividualContainer: true as const,
      amount: { kind: 'FRACTION' as const, basis: 'INITIAL' as const, numerator: 1, denominator: 2 } };
    const mixed = { ...snapshot, stock: [
      { ...stock, individualContainer: true },
      { ...stock, positionId: 'other', lotId: 'other-lot', individualContainer: false },
    ] };
    expect(planStockActions([intent], mixed)).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'source' } }] });
    expect(planStockActions([{ ...intent, source: { kind: 'ID', value: 'position' } }], mixed)).toMatchObject({
      status: 'ready', actions: [{ input: { positionId: 'position' } }],
    });
  });

  it('resolves a quoted UUID as a product name or alias and a bare UUID only as a product ID', () => {
    const catalogue = { ...snapshot, products: [
      { ...product, name: identifier, aliases: [missingIdentifier] },
      { id: identifier, name: 'Fraises', aliases: [] },
    ] };
    const plan = (reference: string) => planStockActions(
      parseExplicitInventoryIntent(`Ajoute 1 portion de ${reference} dans tiroir haut`)!, catalogue,
    );
    expect(plan(`« ${identifier} »`)).toMatchObject({ status: 'ready', actions: [{ input: { productId: product.id } }] });
    expect(plan(identifier)).toMatchObject({ status: 'ready', actions: [{ input: { productId: identifier } }] });
    expect(plan(`« ${missingIdentifier} »`)).toMatchObject({ status: 'ready', actions: [{ input: { productId: product.id } }] });
    expect(plan(missingIdentifier)).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'product' } }] });
  });

  it('resolves a source as a name, location ID or position ID according to its reference', () => {
    const positionId = '00000000-0000-4000-8000-000000000003';
    const locations = [
      { ...freezer.locations[0], name: positionId },
      { ...freezer.locations[0], id: identifier, name: 'Tiroir bas' },
      { ...freezer.locations[0], id: 'named', name: identifier },
      { ...freezer.locations[0], id: 'absent-id', name: missingIdentifier },
    ];
    const stockAt = (locationId: string, id: string) => ({ ...stock, locationId, positionId: id });
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations }], stock: [
      stock, stockAt(identifier, positionId), stockAt('named', 'third'), stockAt('absent-id', 'fourth'),
    ] };
    const plan = (reference: string) => planStockActions(
      parseExplicitInventoryIntent(`Consomme 1 portion de pois dans ${reference}`)!, accessible,
    );
    expect(plan(`« ${positionId} »`)).toMatchObject({ status: 'ready', actions: [{ input: { positionId: stock.positionId } }] });
    expect(plan(positionId)).toMatchObject({ status: 'ready', actions: [{ input: { positionId } }] });
    expect(plan(`« ${identifier} »`)).toMatchObject({ status: 'ready', actions: [{ input: { positionId: 'third' } }] });
    expect(plan(identifier)).toMatchObject({ status: 'ready', actions: [{ input: { positionId } }] });
    expect(plan(missingIdentifier)).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'source' } }] });
  });

  it.each([product.id, 'other-product'])('asks for a source when one ID designates both a position for %s and a different location', (positionProductId) => {
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [
      ...freezer.locations,
      { ...freezer.locations[0], id: identifier, name: 'Tiroir bas' },
    ] }], stock: [
      { ...stock, positionId: identifier, productId: positionProductId },
      { ...stock, locationId: identifier, positionId: missingIdentifier },
    ] };
    const intent = (productReference: string, source: string) => parseExplicitInventoryIntent(
      `Consomme 1 portion de ${productReference} dans ${source}`,
    )![0];

    const unknownProduct = planStockActions([intent('pain', identifier)], accessible);
    expect(unknownProduct).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'product' } }] });
    expect(unknownProduct.remaining[0]?.references?.source).toBeUndefined();
    expect(unknownProduct.remaining[0]?.references?.sourceLocation).toBeUndefined();

    const ambiguous = planStockActions([intent('pois', identifier)], accessible);
    expect(ambiguous).toMatchObject({ status: 'clarification', remaining: [{
      issue: { field: 'source' }, references: { productId: product.id },
    }] });
    expect(ambiguous.remaining[0]?.references?.source).toBeUndefined();
    expect(ambiguous.remaining[0]?.references?.sourceLocation).toBeUndefined();
    expect(matchesStockReferences(
      { sourceLocation: { freezerId: freezer.id, locationId: identifier } },
      intent('pois', identifier), accessible,
    )).toBe(false);
    expect(planStockActions([intent('pois', '« Tiroir bas »')], accessible)).toMatchObject({
      status: 'ready', actions: [{ input: { positionId: missingIdentifier } }],
    });
  });

  it('accepts a source ID when both interpretations resolve to the same position', () => {
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations: [
      { ...freezer.locations[0], id: identifier },
    ] }], stock: [{ ...stock, locationId: identifier, positionId: identifier }] };
    expect(planStockActions(parseExplicitInventoryIntent(`Consomme 1 portion de pois dans ${identifier}`)!, accessible))
      .toMatchObject({ status: 'ready', actions: [{ input: { positionId: identifier } }] });
  });

  it('resolves destinations by the chosen reference mode and never falls back from an absent ID', () => {
    const locations = [
      { ...freezer.locations[0], name: identifier },
      { ...freezer.locations[0], id: identifier, name: 'Tiroir bas' },
      { ...freezer.locations[0], id: 'named', name: missingIdentifier },
    ];
    const accessible = { ...snapshot, freezers: [{ ...freezer, locations }] };
    const plan = (reference: string) => planStockActions(
      parseExplicitInventoryIntent(`Ajoute 1 portion de pois dans ${reference}`)!, accessible,
    );
    expect(plan(`« ${identifier} »`)).toMatchObject({ status: 'ready', actions: [{ input: { locationId: stock.locationId } }] });
    expect(plan(identifier)).toMatchObject({ status: 'ready', actions: [{ input: { locationId: identifier } }] });
    expect(plan(missingIdentifier)).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'destination' } }] });
  });

  it('requires an unchanged reference mode when a clarification only supplies a unit', () => {
    const original = parseExplicitInventoryIntent(`Consomme 1 de « ${identifier} » dans tiroir haut`)![0];
    const answerWithName = parseExplicitInventoryIntent(`Consomme 1 portion de « ${identifier} » dans tiroir haut`)![0];
    const answerWithId = parseExplicitInventoryIntent(`Consomme 1 portion de ${identifier} dans tiroir haut`)![0];
    expect(acceptsClarification(original, 'unit', answerWithName)).toBe(true);
    expect(acceptsClarification(original, 'unit', answerWithId)).toBe(false);
  });

  it('resolves an explicit product and quantity against accessible stock', () => {
    const plan = planStockActions([{ operation: 'CONSUME', product: 'pois', amount: { kind: 'EXACT', value: '2', unit: 'portion' } }], snapshot);
    expect(plan).toMatchObject({ status: 'ready', actions: [{ type: 'CHANGE', input: {
      operation: 'CONSUME', positionId: 'position', sourceFreezerId: 'freezer', sourceLocationId: 'top',
      amount: { kind: 'MEASURED', value: '2', unit: 'portion' },
    } }], lots: ['lot'] });
  });

  it('does not select a position when multiple accessible positions match', () => {
    const plan = planStockActions([{ operation: 'CONSUME', product: 'pois', amount: { kind: 'EXACT', value: '2', unit: 'portion' } }],
      { ...snapshot, stock: [stock, { ...stock, positionId: 'another' }] });
    expect(plan.status).toBe('clarification');
  });

  it('requires confirmation for an explicit discard of an accessible position', () => {
    const plan = planStockActions([{ operation: 'DISCARD', product: 'pois', amount: { kind: 'EXACT', value: '2', unit: 'portion' } }], snapshot);
    expect(plan).toMatchObject({ status: 'ready', requiresConfirmation: true });
  });

  const amount = { kind: 'EXACT' as const, value: '1', unit: 'portion' as const };
  const add = { operation: 'ADD' as const, product: 'fraises', destination: 'Tiroir haut', amount };
  const consume = { operation: 'CONSUME' as const, product: 'pois', amount };
  const ambiguous = {
    ...snapshot,
    products: [product, { id: 'fruit', name: 'Fraises', aliases: [] }],
    stock: [stock, { ...stock, positionId: 'another', lotId: 'second-lot' }],
  };

  it('only plans the independent action when a position needs clarification', () => {
    expect(planStockActions([add, consume], ambiguous)).toMatchObject({
      status: 'partial',
      actions: [{ type: 'ADD', input: { productId: 'fruit' } }],
      ready: [{ slot: 1 }],
      remaining: [{ slot: 2, intent: consume, issue: { field: 'source' } }],
    });
  });

  it('holds independent actions when the combined request could affect three lots', () => {
    expect(planStockActions([add, add, consume], ambiguous)).toMatchObject({
      status: 'clarification',
      remaining: [{ slot: 1 }, { slot: 2 }, { slot: 3, issue: { field: 'source' } }],
    });
  });

  it('holds an action that can change the meaning of the ambiguous sibling', () => {
    expect(planStockActions([{ ...add, product: 'pois' }, consume], ambiguous)).toMatchObject({
      status: 'clarification',
      remaining: [{ slot: 1 }, { slot: 2, issue: { field: 'source' } }],
    });
  });

  it('pins the exact source position and revision while asking for a move destination', () => {
    const move = { operation: 'MOVE' as const, product: 'pois', source: 'Tiroir haut', destination: 'inconnu' };
    const initial = planStockActions([move], snapshot);
    expect(initial).toMatchObject({
      status: 'clarification',
      remaining: [{ issue: { field: 'destination' }, references: { productId: 'product', source: {
        positionId: 'position', freezerId: 'freezer', locationId: 'top', lotId: 'lot', version: 3,
      } } }],
    });
    const references = initial.remaining[0]?.references;
    expect(references).toBeDefined();
    const resolved = { ...move, destination: 'Tiroir haut' };
    expect(matchesStockReferences(references!, resolved, snapshot)).toBe(true);

    const replacement = { ...snapshot, stock: [{ ...stock, positionId: 'replacement-position', lotId: 'replacement-lot' }] };
    expect(planStockActions([resolved], replacement)).toMatchObject({
      status: 'ready',
      actions: [{ input: { positionId: 'replacement-position' } }],
    });
    expect(matchesStockReferences(references!, resolved, replacement)).toBe(false);
    expect(matchesStockReferences(references!, resolved, { ...snapshot, stock: [{ ...stock, version: 4 }] })).toBe(false);
  });

  it('preserves a resolved destination while asking which product to add', () => {
    const unresolved = { ...add, product: 'absent' };
    const initial = planStockActions([unresolved], snapshot);
    expect(initial).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'product' },
      references: { destination: { freezerId: 'freezer', locationId: 'top' } } }] });
    const answer = { ...unresolved, product: 'pois' };
    const references = initial.remaining[0]?.references;
    expect(references).toBeDefined();
    expect(matchesStockReferences(references!, answer, snapshot)).toBe(true);
    const replacement = { ...snapshot, freezers: [{ ...freezer,
      locations: [{ ...freezer.locations[0], id: 'replacement-location' }],
    }] };
    expect(matchesStockReferences(references!, answer, replacement)).toBe(false);
  });

  it('asks for a missing add destination even when there is only one possible location', () => {
    expect(planStockActions([{ ...add, product: 'pois', destination: '' }], snapshot)).toMatchObject({
      status: 'clarification',
      remaining: [{ issue: { field: 'destination', choices: ['Cuisine › Tiroir haut (top)'] }, references: { productId: 'product' } }],
    });
  });
  it('asks for the missing unit without changing the amount or source', () => {
    const incomplete = { operation: 'CORRECT' as const, product: 'pois', amount: { kind: 'MISSING_UNIT' as const, value: '2' } };
    const plan = planStockActions([incomplete], snapshot);
    expect(plan).toMatchObject({ status: 'clarification', remaining: [{ issue: { field: 'unit' },
      references: { productId: 'product', source: { lotId: 'lot', version: 3 } } }] });
    const completed = { ...incomplete, amount: { kind: 'EXACT' as const, value: '2', unit: 'portion' as const } };
    expect(acceptsClarification(incomplete, 'unit', completed)).toBe(true);
    expect(acceptsClarification(incomplete, 'unit', { ...completed, amount: { ...completed.amount, value: '3' } })).toBe(false);
  });

  it.each([
    ['ADD', add],
    ['CONSUME', { ...consume, source: 'Tiroir haut' }],
    ['DISCARD', { ...consume, operation: 'DISCARD' as const, source: 'Tiroir haut' }],
  ] as const)('asks for the unit of a missing measurement for %s and preserves its other fields', (operation, completed) => {
    const incomplete = { ...completed, amount: { kind: 'MISSING_UNIT' as const, value: '1' } };
    const reference = operation === 'ADD'
      ? { productId: 'fruit', destination: { freezerId: 'freezer', locationId: 'top' } }
      : { productId: 'product', source: { positionId: 'position', lotId: 'lot', version: 3 } };
    expect(planStockActions([incomplete], { ...ambiguous, stock: [stock] })).toMatchObject({
      status: 'clarification', remaining: [{ issue: { field: 'unit' }, references: reference }],
    });
    expect(acceptsClarification(incomplete, 'unit', completed)).toBe(true);
    expect(acceptsClarification(incomplete, 'unit', { ...completed, product: 'another' })).toBe(false);
    expect(acceptsClarification(incomplete, 'unit', { ...completed, amount: { ...amount, value: '2' } })).toBe(false);
    const changedLocation = { ...completed, ...('source' in completed ? { source: 'another' } : { destination: 'another' }) };
    expect(acceptsClarification(incomplete, 'unit', changedLocation)).toBe(false);
  });

  it('can ask which source to use after clarifying a unit for a named location without stock', () => {
    const empty = { ...freezer.locations[0], id: 'empty', name: 'Tiroir bas' };
    const withEmptyLocation = { ...snapshot, freezers: [{ ...freezer, locations: [...freezer.locations, empty] }] };
    const incomplete = {
      operation: 'CORRECT' as const, product: 'pois', source: 'tiroir bas', amount: { kind: 'MISSING_UNIT' as const, value: '1' },
    };
    const initial = planStockActions([incomplete], withEmptyLocation);
    expect(initial).toMatchObject({ status: 'clarification', remaining: [{
      issue: { field: 'unit' }, references: { sourceLocation: { freezerId: 'freezer', locationId: 'empty' } },
    }] });
    const completed = { ...incomplete, amount };
    expect(matchesStockReferences(initial.remaining[0]!.references!, completed, withEmptyLocation)).toBe(true);
    expect(planStockActions([completed], withEmptyLocation)).toMatchObject({
      status: 'clarification', remaining: [{ issue: { field: 'source' } }],
    });
  });

});
