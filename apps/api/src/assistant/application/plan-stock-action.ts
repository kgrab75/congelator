import type { Product } from '../../catalog/application/catalog.js';
import type { FreezerDetail } from '../../freezers/application/freezers.js';
import type { HistoryEntry, SplitPackaging, StockEntry, StockLocation } from '../../inventory/application/inventory.js';
import { equalExactStockQuantity } from '../../inventory/domain/stock.js';
import type { Quantity } from '../../inventory/domain/stock.js';
import { exactMoveAmount } from './completed-move.js';
import { historicalCorrectionBalance, matchesHistoricalCorrection, movementLocation } from './historical-correction.js';
import { classifyStockMutationGroup } from './autonomy-policy.js';
import type { ValidatedStockMutation } from './autonomy-policy.js';
import { isVerifiedProductName, possiblySameProduct, referenceKind, referenceValue } from './explicit-intent.js';
import type { ExplicitInventoryIntent, InventoryReference, ProductNameComparison, RelativeAmount } from './explicit-intent.js';

interface PlannedAddition extends StockLocation {
  quantity: Quantity;
  packaging?: SplitPackaging & { quantities: string[] };
}
export type PlannedStockAction =
  | { type: 'ADD'; input: PlannedAddition & { productId: string } }
  | { type: 'ADD_PRIVATE_PRODUCT'; input: PlannedAddition & { productName: string } }
  | { type: 'CHANGE'; input: { positionId: string; sourceFreezerId: string; sourceLocationId: string;
    operation: 'MOVE'; freezerId: string; locationId: string } }
  | { type: 'CHANGE'; input: { positionId: string; sourceFreezerId: string; sourceLocationId: string;
    operation: 'CONSUME' | 'DISCARD'; amount: { kind: 'MEASURED'; value: string; unit: string } | RelativeAmount } }
  | { type: 'CORRECT'; input: { positionId: string; expectedVersion: number; quantity: Quantity | null } }
  | { type: 'UNDO'; movementId: string };

export interface StockSnapshot { actor?: string; products: Product[]; freezers: FreezerDetail[]; stock: StockEntry[]; history: HistoryEntry[] }
export type ClarificationField = 'product' | 'source' | 'packagingSource' | 'destination' | 'containerDestination' | 'movementId' | 'unit' | 'basis' | 'scope' | 'moveAmount' | 'historyConflict';
interface Issue { field: ClarificationField; choices: readonly string[] }
const unitIssue: Issue = { field: 'unit', choices: [] };
export interface SlottedIntent { slot: number; intent: ExplicitInventoryIntent }
interface PositionReference extends StockLocation { positionId: string; lotId: string; version: number }
export interface StockReferences {
  productId?: string;
  absentProductName?: string;
  sourceLocation?: StockLocation;
  source?: PositionReference;
  correctionCandidates?: PositionReference[];
  destination?: StockLocation;
  containerDestinations?: (StockLocation | null)[];
}
interface RemainingIntent extends SlottedIntent { issue?: Issue; binding?: ResolvedIntent; references?: StockReferences }
export interface ResolvedIntent extends SlottedIntent {
  action: PlannedStockAction;
  policy: ValidatedStockMutation;
  productKey: string;
  revision?: { lotId: string; version: number };
  references?: StockReferences;
  movement?: HistoryEntry;
}
export interface ExecutableStockPlan {
  actions: PlannedStockAction[];
  lots: string[];
  versions: Record<string, number>;
}
export type PlannedStockResult =
  | (ExecutableStockPlan & { status: 'ready' | 'partial'; ready: ResolvedIntent[]; remaining: RemainingIntent[]; requiresConfirmation: boolean; rejected?: SlottedIntent[] })
  | { status: 'clarification'; remaining: RemainingIntent[]; rejected?: SlottedIntent[] };
type UnresolvedIntent = SlottedIntent & { issue: Issue; productKeys?: string[]; references?: StockReferences };
const isResolved = (candidate: ResolvedIntent | UnresolvedIntent): candidate is ResolvedIntent => 'action' in candidate;

function normalized(value: string) {
  return value.normalize('NFC').replaceAll('’', "'").trim().toLocaleLowerCase('fr');
}

function unique<T>(values: T[]): T | null { return values.length === 1 ? values[0] ?? null : null; }

function numeric(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(`${whole}${fraction.padEnd(6, '0')}`);
}

function effect(before: Quantity | null, after: Quantity | null): 'INCREASES_OR_UNCHANGED' | 'DECREASES' | 'UNKNOWN' {
  if (before === null) return after === null ? 'UNKNOWN' : 'INCREASES_OR_UNCHANGED';
  if (after === null) return 'DECREASES';
  if (before.kind === 'UNKNOWN' || after.kind === 'UNKNOWN' || before.unit !== after.unit) return 'UNKNOWN';
  return numeric(after.value) < numeric(before.value) ? 'DECREASES' : 'INCREASES_OR_UNCHANGED';
}

function candidatesFor<T extends { id: string }>(items: readonly T[], reference: InventoryReference, names: (item: T) => string[]) {
  const value = normalized(referenceValue(reference));
  if (referenceKind(reference) === 'ID') return items.filter(({ id }) => id === value);
  return items.filter((item) => names(item).some((name) => normalized(name) === value));
}

export function matchingProducts(products: readonly Product[], reference: InventoryReference) {
  return candidatesFor(products, reference, ({ name, aliases }) => [name, ...aliases]);
}

export function plausibleProducts(products: readonly Product[], reference: InventoryReference, comparison: ProductNameComparison = 'PREFIX') {
  if (referenceKind(reference) === 'ID') return [];
  return products.filter(({ name, aliases }) => [name, ...aliases]
    .some((value) => possiblySameProduct(reference, { kind: 'NAME', value }, comparison)));
}

export function contradictsCatalogProducts(intents: readonly ExplicitInventoryIntent[], negated: readonly InventoryReference[], products: readonly Product[]) {
  const possibleIds = (reference: InventoryReference) => [
    ...matchingProducts(products, reference), ...plausibleProducts(products, reference),
  ].map(({ id }) => id);
  const negatedIds = new Set(negated.flatMap(possibleIds));
  return intents.some((intent) => 'product' in intent && possibleIds(intent.product).some((id) => negatedIds.has(id)));
}

export function positionLabel(position: StockEntry) {
  return position.locationPath?.map(({ name, ordinal }) => ordinal === null ? name : `${name} (n° ${ordinal})`).join(' › ');
}

function locationReference(location: { id: string; freezer: { id: string } } | null): StockLocation | undefined {
  return location ? { freezerId: location.freezer.id, locationId: location.id } : undefined;
}

function sourceReference(position: StockEntry): PositionReference;
function sourceReference(position: StockEntry | undefined): PositionReference | undefined;
function sourceReference(position: StockEntry | undefined) {
  if (!position) return undefined;
  const { freezerId, locationId, positionId, lotId, version } = position;
  return { freezerId, locationId, positionId, lotId, version };
}

function sourceCandidates(snapshot: StockSnapshot, locations: ReturnType<typeof stockLocations>, reference?: InventoryReference) {
  const sourceId = reference && referenceKind(reference) === 'ID' ? normalized(referenceValue(reference)) : undefined;
  return {
    locations: reference ? candidatesFor(locations, reference, ({ name }) => [name]) : locations,
    position: sourceId ? snapshot.stock.find(({ positionId }) => positionId === sourceId) : undefined,
  };
}

function movementChoice({ id, productId, occurredAt }: HistoryEntry, snapshot: StockSnapshot) {
  const name = snapshot.products.find((product) => product.id === productId)?.name ?? 'Produit indisponible';
  return `${name} · ${occurredAt} (${id})`;
}

function resolveHistory(slot: SlottedIntent & { intent: Extract<ExplicitInventoryIntent, { operation: 'HISTORICAL_CORRECTION' | 'UNDO' }> },
  snapshot: StockSnapshot, locations: ReturnType<typeof stockLocations>): ResolvedIntent | UnresolvedIntent {
  const { intent } = slot;
  const selector = intent.operation === 'UNDO' ? intent.selection : intent;
  const products = selector ? matchingProducts(snapshot.products, selector.product) : [];
  const product = unique(products);
  if (selector && !product) {
    const suggestions = products.length ? products : plausibleProducts(snapshot.products, selector.product, 'FULL_NAME');
    return { ...slot, issue: { field: 'product', choices: suggestions.map(({ id, name }) => `${name} (${id})`) } };
  }
  const source = selector?.source;
  const sourceIsId = source && referenceKind(source) === 'ID';
  const sourceLocations = source && !sourceIsId ? candidatesFor(locations, source, ({ name }) => [name]) : [];
  const references = product ? { productId: product.id } : undefined;
  if (source && !sourceIsId && sourceLocations.length !== 1) {
    return { ...slot, references, issue: { field: 'source', choices: sourceLocations.map(({ id, name, freezer }) => `${freezer.name} › ${name} (${id})`) } };
  }
  const matching = snapshot.history.filter((entry) => {
    if (product && entry.productId !== product.id) return false;
    if (source && movementLocation(entry)?.locationId !== (sourceIsId ? normalized(referenceValue(source)) : sourceLocations[0].id)) return false;
    if (intent.operation === 'UNDO') return !intent.selection || entry.operation === intent.selection.movementOperation;
    return (!intent.ownMovement || entry.actorId === snapshot.actor) && matchesHistoricalCorrection(entry, intent);
  });
  const eligible = matching.filter(({ id }) => !intent.movementId || intent.movementId === id);
  const latest = intent.operation === 'UNDO' && intent.selection?.latest && !intent.movementId
    ? eligible.reduce<string | null>((date, { occurredAt }) => date === null || occurredAt > date ? occurredAt : date, null) : null;
  const movement = unique(latest ? eligible.filter(({ occurredAt }) => occurredAt === latest) : eligible);
  if (!movement || (!intent.movementId && !selector)) {
    return { ...slot, references, issue: { field: 'movementId', choices: matching.slice(0, 3).map((entry) => movementChoice(entry, snapshot)) } };
  }
  const { id, productId: productKey, lotId, lotVersion: version } = movement;
  const resolved = { ...slot, references, productKey, revision: { lotId, version }, movement };
  if (intent.operation === 'UNDO') {
    const undoEffect = movement.children.length || movement.removedChildren.length
      ? 'UNKNOWN' : effect(movement.after?.quantity ?? null, movement.before?.quantity ?? null);
    return { ...resolved, action: { type: 'UNDO', movementId: id }, policy: { operation: 'UNDO', lotIds: [lotId], stockEffect: undoEffect } };
  }
  const position = snapshot.stock.find(({ positionId, lotId: currentLot }) => currentLot === lotId && positionId === movement.positionId);
  const amount = position && historicalCorrectionBalance(movement, intent, position, snapshot.history);
  if (!position || amount === undefined) {
    return { ...slot, references, productKeys: [productKey], issue: { field: 'historyConflict', choices: [] } };
  }
  return { ...resolved, references: { ...references, source: sourceReference(position) },
    action: { type: 'CORRECT', input: { positionId: position.positionId, expectedVersion: version, quantity: amount } },
    policy: { operation: 'CORRECT', lotIds: [lotId], stockEffect: effect(position.quantity, amount) } };
}

function resolve(slot: SlottedIntent, snapshot: StockSnapshot, locations: ReturnType<typeof stockLocations>): ResolvedIntent | UnresolvedIntent {
  const { intent } = slot;
  if (intent.operation === 'UNDO' || intent.operation === 'HISTORICAL_CORRECTION') {
    return resolveHistory({ ...slot, intent }, snapshot, locations);
  }
  const targetText = 'destination' in intent ? intent.destination : undefined;
  const targets = targetText ? candidatesFor(locations, targetText, ({ name }) => [name]) : [];
  const target = unique(targets);
  const destination = locationReference(target);
  const possibleTargets = targetText === '' ? locations : targets;
  const destinationIssue = { field: 'destination' as const, choices: possibleTargets.map(({ name, freezer, id }) => `${freezer.name} › ${name} (${id})`) };
  const packageTargets = intent.operation === 'ADD' ? intent.packaging?.containers.map(({ destination: individual }) => {
    const candidates = individual === undefined ? possibleTargets
      : individual ? candidatesFor(locations, individual, ({ name }) => [name]) : locations;
    return { candidates, location: individual === undefined ? destination : individual ? locationReference(unique(candidates)) : undefined };
  }) : undefined;
  const containerDestinations = packageTargets?.map(({ location }) => location ?? null);
  const sourceText = 'source' in intent ? intent.source : undefined;
  const { locations: sources, position: identified } = sourceCandidates(snapshot, locations, sourceText);
  const sharedId = identified !== undefined && sources.length > 0;
  const sourceLocation = sourceText && !sharedId ? locationReference(unique(sources)) : undefined;
  const products = matchingProducts(snapshot.products, intent.product);
  const product = unique(products);
  const canCreate = intent.operation === 'ADD' && intent.allowPrivateProductCreation;
  const possibleProducts = (canCreate || intent.operation === 'CORRECT') && products.length === 0
    ? plausibleProducts(snapshot.products, intent.product) : products;
  const newName = canCreate && possibleProducts.length === 0
    && referenceKind(intent.product) === 'NAME' ? referenceValue(intent.product).trim() : undefined;
  const productIssue = { field: 'product' as const, choices: possibleProducts.map(({ id, name }) => `${name} (${id})`) };
  const otherReferences = { destination, containerDestinations, sourceLocation, source: sourceReference(sharedId ? undefined : identified), absentProductName: newName };

  const references = { productId: product?.id, destination, containerDestinations, absentProductName: newName };
  if (intent.operation === 'ADD') {
    const addition = product ? { kind: 'existing' as const, productId: product.id }
      : newName && isVerifiedProductName(intent.productNameEvidence) ? { kind: 'new' as const, productName: newName } : null;
    if (!addition) return { ...slot, issue: productIssue, references: otherReferences,
      productKeys: canCreate && possibleProducts.length ? possibleProducts.map(({ id }) => id) : undefined };
    const productKey = addition.kind === 'existing' ? addition.productId : `name:${normalized(addition.productName)}`;
    const selected = { ...slot, references };
    if (intent.amount.kind === 'MISSING_UNIT') return { ...selected, productKeys: [productKey], issue: unitIssue };
    const destinations = containerDestinations?.filter((location) => location !== null);
    if (intent.packaging && destinations?.length !== intent.packaging.containers.length) {
      const choices = [...new Set(packageTargets?.flatMap(({ location, candidates }) =>
        location ? [] : candidates.map(({ name, freezer, id }) => `${freezer.name} › ${name} (${id})`)))];
      return { ...selected, productKeys: [productKey], issue: { field: 'containerDestination', choices } };
    }
    const anchor = destinations?.[0] ?? destination;
    if (!anchor) return { ...selected, productKeys: [productKey], issue: destinationIssue };
    const input = { ...anchor, quantity: intent.amount, ...(intent.packaging && destinations && { packaging: {
      type: intent.packaging.type, destinations, quantities: intent.packaging.containers.map(({ value }) => value),
    } }) };
    return { ...selected, productKey, policy: { operation: 'ADD', lotIds: [`new:${slot.slot}`] },
      action: addition.kind === 'existing' ? { type: 'ADD', input: { ...input, productId: addition.productId } }
        : { type: 'ADD_PRIVATE_PRODUCT', input: { ...input, productName: addition.productName } } };
  }
  const correctionCandidates = intent.operation === 'CORRECT' ? possibleProducts.slice(0, 3).flatMap(({ id }) => {
    const productStock = snapshot.stock.filter(({ productId }) => productId === id);
    const named = identified?.productId === id && !sharedId ? [identified] : productStock.filter(({ freezerId, locationId }) => (
      sources.some(({ freezer, id }) => freezer.id === freezerId && id === locationId)
    ));
    return (named.length ? named : productStock).slice(0, 3).map((position) => sourceReference(position));
  }) : undefined;
  if (!product) return { ...slot, issue: productIssue, references: { ...otherReferences, correctionCandidates } };
  const stockReferences = { ...references, correctionCandidates };
  const productSlot = { ...slot, productKey: product.id, references: stockReferences };
  const productKeys = [product.id];
  if ((intent.operation === 'MOVE' || intent.operation === 'CORRECT') && sourceText && referenceKind(sourceText) === 'NAME' && sources.length > 1) {
    return { ...productSlot, productKeys, issue: { field: 'source', choices: sources.map(({ name, freezer, id }) => (
      `${freezer.name} › ${name} (${id})`
    )) } };
  }
  const stock = snapshot.stock.filter(({ productId }) => productId === product.id);
  if (stock.length === 0) return { ...slot, issue: { field: 'product', choices: [] }, references: { ...otherReferences, correctionCandidates } };
  const atLocation = stock.filter(({ freezerId, locationId }) => (
    sources.some(({ freezer, id }) => freezer.id === freezerId && id === locationId)
  ));
  const byPositionId = identified?.productId === product.id ? identified : undefined;
  // A location and a position can share an ID. Proceed only when the two
  // interpretations select the same position of the requested product.
  const ambiguousSource = sharedId && (!byPositionId || unique(atLocation)?.positionId !== byPositionId.positionId);
  const positions = byPositionId ? [byPositionId] : atLocation;
  const position = ambiguousSource ? null : unique(positions);
  if (!position || (intent.operation === 'CONSUME' && intent.requiresIndividualContainer && !position.individualContainer)) {
    if (intent.operation !== 'MOVE' && intent.amount?.kind === 'MISSING_UNIT') {
      return { ...productSlot, productKeys, issue: unitIssue, references: { ...stockReferences, sourceLocation } };
    }
    const choices = [...new Set((positions.length && !ambiguousSource ? positions : stock).map((entry) => (
      `${positionLabel(entry) ?? locations.find(({ id }) => id === entry.locationId)?.name ?? entry.locationId} (${entry.positionId})`
    )))];
    return { ...productSlot, productKeys, issue: { field: 'source', choices },
      references: { ...stockReferences, sourceLocation: positions.length ? sourceLocation : undefined } };
  }
  const { lotId, version, positionId, freezerId: sourceFreezerId, locationId: sourceLocationId } = position;
  const resolved = { ...productSlot, revision: { lotId, version }, references: { ...stockReferences, source: sourceReference(position) } };
  const selection = { positionId, sourceFreezerId, sourceLocationId };
  if (intent.operation === 'MOVE') {
    if (!target) return { ...resolved, productKeys, issue: destinationIssue };
    if (intent.unverifiedAmount) {
      const amount = intent.wholeAmount && exactMoveAmount(intent.unverifiedAmount);
      if (!amount || position.quantity.kind !== 'EXACT' || amount.unit !== position.quantity.unit
        || numeric(amount.value) !== numeric(position.quantity.value)) {
        return { ...resolved, productKeys, issue: { field: 'moveAmount', choices: [] } };
      }
    }
    if (intent.requiresWholePosition) return { ...resolved, productKeys, issue: { field: 'scope', choices: [] } };
    return { ...resolved, policy: { operation: 'MOVE', lotIds: [lotId] }, action: { type: 'CHANGE',
      input: { ...selection, operation: 'MOVE', freezerId: target.freezer.id, locationId: target.id } } };
  }
  const { operation, amount } = intent;
  if (amount?.kind === 'MISSING_UNIT') return { ...resolved, productKeys, issue: unitIssue };
  if (amount?.kind === 'MISSING_BASIS') return { ...resolved, productKeys, issue: { field: 'basis', choices: [] } };
  if (operation === 'CORRECT') {
    return { ...resolved, policy: { operation, lotIds: [lotId], stockEffect: effect(position.quantity, amount) },
      action: { type: 'CORRECT', input: { positionId, expectedVersion: version, quantity: amount } } };
  }
  return { ...resolved, policy: { operation, lotIds: [lotId] }, action: { type: 'CHANGE', input: {
    ...selection, operation, amount: amount.kind === 'FRACTION' || amount.kind === 'ALL' ? amount
      : { kind: 'MEASURED', value: amount.value, unit: amount.unit },
  } } };
}

function stockLocations(snapshot: StockSnapshot) {
  return snapshot.freezers.flatMap((freezer) => freezer.locations.map((location) => ({ ...location, freezer })));
}

export function matchingStockLocations(snapshot: StockSnapshot, reference: InventoryReference) {
  return candidatesFor(stockLocations(snapshot), reference, ({ name }) => [name]);
}

function matchesLocation(expected: StockLocation | undefined, current: StockLocation | undefined) {
  return expected === undefined || (expected.freezerId === current?.freezerId && expected.locationId === current.locationId);
}

export function matchesStockReferences(expected: StockReferences, intent: ExplicitInventoryIntent, snapshot: StockSnapshot) {
  const locations = stockLocations(snapshot);
  const current = resolve({ slot: 1, intent }, snapshot, locations).references ?? {};
  const { source } = expected;
  // A location can still be the same location even if the answer
  // surfaces a source question because it does not contain this product.
  const fallback = expected.sourceLocation && 'source' in intent && intent.source
    ? sourceCandidates(snapshot, locations, intent.source) : undefined;
  const sourceLocation = current.source ?? current.sourceLocation
    ?? (fallback && !fallback.position ? locationReference(unique(fallback.locations)) : undefined);
  return (expected.productId === undefined || expected.productId === current.productId)
    && matchesLocation(expected.destination, current.destination)
    && (!expected.containerDestinations || expected.containerDestinations.every((location, index) =>
      matchesLocation(location ?? undefined, current.containerDestinations?.[index] ?? undefined)))
    && matchesLocation(expected.sourceLocation, sourceLocation)
    && (!source || matchesPosition(source, current.source))
    && (!expected.correctionCandidates || !current.source || expected.correctionCandidates.some((candidate) => matchesPosition(candidate, current.source)));
}

function matchesPosition(expected: PositionReference, current: PositionReference | undefined) {
  return current !== undefined && matchesLocation(expected, current) && expected.positionId === current.positionId
    && expected.lotId === current.lotId && expected.version === current.version;
}

function referenceField(intent: ExplicitInventoryIntent): ClarificationField {
  return intent.operation === 'UNDO' || intent.operation === 'HISTORICAL_CORRECTION' ? 'movementId' : 'source';
}

export function acceptsClarification(original: ExplicitInventoryIntent, field: ClarificationField, answer: ExplicitInventoryIntent) {
  if (original.operation !== answer.operation) return false;
  if (field === 'historyConflict') return false;
  if (original.operation === 'MOVE' && answer.operation === 'MOVE') {
    if (original.unverifiedAmount !== answer.unverifiedAmount || original.wholeAmount !== answer.wholeAmount || field === 'moveAmount') return false;
    if (field === 'scope') {
      if (!original.requiresWholePosition || answer.requiresWholePosition) return false;
    } else if (original.requiresWholePosition !== answer.requiresWholePosition) return false;
  }
  if (original.operation === 'CONSUME' && answer.operation === 'CONSUME'
    && original.requiresIndividualContainer !== answer.requiresIndividualContainer) return false;
  if (original.operation === 'ADD' && answer.operation === 'ADD') {
    const before = original.packaging;
    const after = answer.packaging;
    if (before?.type !== after?.type || before?.containers.length !== after?.containers.length) return false;
    if (before && after && before.containers.some(({ value, destination }, index) => value !== after.containers[index].value
      || (field !== 'containerDestination' && !sameReference(destination, after.containers[index].destination)))) return false;
  }
  if (original.operation === 'HISTORICAL_CORRECTION' && answer.operation === 'HISTORICAL_CORRECTION'
    && (original.movementOperation !== answer.movementOperation || original.ownMovement !== answer.ownMovement
      || (original.recorded === undefined || answer.recorded === undefined ? original.recorded !== answer.recorded : !equalExactStockQuantity(original.recorded, answer.recorded))
      || !equalExactStockQuantity(original.replacement, answer.replacement))) return false;
  if (original.operation === 'UNDO' && answer.operation === 'UNDO') {
    if (original.selection?.movementOperation !== answer.selection?.movementOperation || original.selection?.latest !== answer.selection?.latest) return false;
    if (!sameReference(original.selection?.product, answer.selection?.product) && field !== 'product') return false;
    if (!sameReference(original.selection?.source, answer.selection?.source) && field !== 'source') return false;
    return field === 'movementId' ? answer.movementId !== '' : original.movementId === answer.movementId;
  }
  const fields = ['product', 'source', 'destination', 'movementId'] as const;
  const unchanged = (key: typeof fields[number]) => {
    const before = (original as Partial<Record<typeof key, InventoryReference>>)[key];
    const after = (answer as Partial<Record<typeof key, InventoryReference>>)[key];
    return sameReference(before, after);
  };
  const clarifiedReference = field === 'packagingSource' ? 'source' : field;
  if (fields.some((key) => key !== clarifiedReference && !(field === 'containerDestination' && key === 'destination') && !unchanged(key))) return false;
  if (!('amount' in original) || !('amount' in answer)) return field !== 'unit';
  if (field === 'basis') {
    return original.amount?.kind === 'MISSING_BASIS' && answer.amount?.kind === 'FRACTION'
      && original.amount.numerator === answer.amount.numerator && original.amount.denominator === answer.amount.denominator;
  }
  if (field === 'unit') {
    return original.amount?.kind === 'MISSING_UNIT' && answer.amount?.kind === 'EXACT'
      && original.amount.value === answer.amount.value;
  }
  if (original.amount === null || answer.amount === null) return original.amount === answer.amount;
  if (original.amount.kind !== answer.amount.kind) return false;
  if (original.amount.kind === 'MISSING_BASIS' || answer.amount.kind === 'MISSING_BASIS') {
    return original.amount.kind === 'MISSING_BASIS' && answer.amount.kind === 'MISSING_BASIS'
      && original.amount.numerator === answer.amount.numerator && original.amount.denominator === answer.amount.denominator;
  }
  if (original.amount.kind === 'ALL' || answer.amount.kind === 'ALL') return original.amount.kind === answer.amount.kind;
  if (original.amount.kind === 'FRACTION' || answer.amount.kind === 'FRACTION') {
    return original.amount.kind === 'FRACTION' && answer.amount.kind === 'FRACTION'
      && original.amount.basis === answer.amount.basis && original.amount.numerator === answer.amount.numerator
      && original.amount.denominator === answer.amount.denominator;
  }
  if (original.amount.kind === 'MISSING_UNIT' || answer.amount.kind === 'MISSING_UNIT') {
    return original.amount.kind === 'MISSING_UNIT' && answer.amount.kind === 'MISSING_UNIT' && original.amount.value === answer.amount.value;
  }
  return original.amount.kind === 'UNKNOWN' || (answer.amount.kind !== 'UNKNOWN'
    && original.amount.value === answer.amount.value && original.amount.unit === answer.amount.unit);
}

function sameReference(before: InventoryReference | undefined, after: InventoryReference | undefined) {
  if (before === undefined || after === undefined) return before === after;
  return referenceKind(before) === referenceKind(after)
    && normalized(referenceValue(before)) === normalized(referenceValue(after));
}

function positionOf(action: PlannedStockAction) {
  return action.type === 'CHANGE' || action.type === 'CORRECT' ? action.input.positionId : undefined;
}

function moveChangesSource(move: PlannedStockAction, other: PlannedStockAction) {
  return move.type === 'CHANGE' && move.input.operation === 'MOVE' && other.type === 'CHANGE'
    && move.input.freezerId === other.input.sourceFreezerId && move.input.locationId === other.input.sourceLocationId;
}

function undoMayChangeSource(undo: PlannedStockAction, move: PlannedStockAction, snapshot: StockSnapshot) {
  if (undo.type !== 'UNDO' || move.type !== 'CHANGE' || move.input.operation !== 'MOVE') return false;
  const movement = snapshot.history.find(({ id }) => id === undo.movementId);
  if (!movement) return true;
  const states = [movement.before, movement.after, ...movement.children, ...movement.removedChildren].filter((state) => state !== null);
  return states.length === 0 || states.some(({ freezerId, locationId }) => (
    freezerId === move.input.sourceFreezerId && locationId === move.input.sourceLocationId
  ));
}

function packagingMayChangeSource(addition: PlannedStockAction, source: ReturnType<typeof sourceCandidates>, positionId: string) {
  if ((addition.type !== 'ADD' && addition.type !== 'ADD_PRIVATE_PRODUCT') || !addition.input.packaging) return false;
  if (source.position?.positionId === positionId && source.locations.length === 0) return false;
  return addition.input.packaging.destinations.some(({ freezerId, locationId }) =>
    source.locations.some(({ freezer, id }) => freezer.id === freezerId && id === locationId));
}

function competesWithPrivateCreation(candidate: ResolvedIntent, unresolved: UnresolvedIntent) {
  const { action } = candidate;
  const otherName = unresolved.references?.absentProductName;
  return action.type === 'ADD_PRIVATE_PRODUCT' && otherName !== undefined && possiblySameProduct(
    { kind: 'NAME', value: action.input.productName }, { kind: 'NAME', value: otherName },
  );
}

export function planStockActions(intents: readonly ExplicitInventoryIntent[], snapshot: StockSnapshot) {
  return planRemainingStockActions(intents.map((intent, index) => ({ slot: index + 1, intent })), snapshot, []);
}

export function planRemainingStockActions(
  slots: readonly SlottedIntent[], snapshot: StockSnapshot, completedLots: readonly string[],
): PlannedStockResult {
  if (slots.length === 0 || slots.length > 50) return { status: 'clarification', remaining: [] };

  const locations = stockLocations(snapshot);
  const resolved = slots.map(({ slot, intent }): ResolvedIntent | UnresolvedIntent =>
    intent.operation === 'MOVE' && intent.unverifiedAmount && (!intent.wholeAmount || !exactMoveAmount(intent.unverifiedAmount))
      ? { slot, intent, issue: { field: 'moveAmount', choices: [] } } : resolve({ slot, intent }, snapshot, locations));
  const selections = resolved.filter(isResolved);
  const newProducts = resolved.flatMap(({ references }) => references?.absentProductName === undefined ? [] : [references.absentProductName]);
  const candidates = resolved.map((candidate): ResolvedIntent | UnresolvedIntent => {
    if ('issue' in candidate) return candidate;
    const { action, intent } = candidate;
    if (action.type === 'CHANGE' || action.type === 'CORRECT') {
      const priorActions = selections.filter((other) => other.slot < candidate.slot && other.productKey === candidate.productKey);
      const source = sourceCandidates(snapshot, locations, 'source' in intent ? intent.source : undefined);
      const packagingSource = priorActions.some((other) => packagingMayChangeSource(other.action, source, action.input.positionId));
      const explicitlySelectedPosition = intent.operation === 'MOVE' && referenceKind(intent.source) === 'ID'
        && referenceValue(intent.source).toLowerCase() === action.input.positionId.toLowerCase();
      const moveSourceChanged = action.type === 'CHANGE' && action.input.operation === 'MOVE' && priorActions.some(({ action: other }) =>
        (!explicitlySelectedPosition && undoMayChangeSource(other, action, snapshot))
        || ((other.type === 'ADD' || other.type === 'ADD_PRIVATE_PRODUCT') && !other.input.packaging
          && other.input.freezerId === action.input.sourceFreezerId && other.input.locationId === action.input.sourceLocationId));
      if (packagingSource || moveSourceChanged) {
        return { slot: candidate.slot, intent, productKeys: [candidate.productKey],
          issue: { field: packagingSource ? 'packagingSource' : 'source', choices: [] },
          references: { productId: candidate.references?.productId, destination: candidate.references?.destination } };
      }
    }
    if (candidate.action.type === 'ADD_PRIVATE_PRODUCT') {
      const { productName } = candidate.action.input;
      const reference = { kind: 'NAME' as const, value: productName };
      // Repeated exact names can share a catalog reference. Different names
      // with the same full wording may be dictation variants of one product.
      if (newProducts.some((value) => normalized(value) !== normalized(productName)
        && possiblySameProduct(reference, { kind: 'NAME', value }, 'FULL_NAME'))) {
        return { slot: candidate.slot, intent: candidate.intent, issue: { field: 'product', choices: [] }, references: candidate.references };
      }
    }
    if (!candidate.revision) return candidate;
    const sameProductMove = selections.some((other) => other.slot !== candidate.slot && other.productKey === candidate.productKey
      && (moveChangesSource(candidate.action, other.action) || moveChangesSource(other.action, candidate.action)));
    if (sameProductMove) return { slot: candidate.slot, intent: candidate.intent, productKeys: [candidate.productKey],
      issue: { field: referenceField(candidate.intent), choices: [] },
      references: { productId: candidate.references?.productId, destination: candidate.references?.destination,
        correctionCandidates: candidate.references?.correctionCandidates } };
    const sameLot = selections.filter((other) => other.slot !== candidate.slot && other.revision?.lotId === candidate.revision?.lotId);
    if (!sameLot.some((other) => candidate.movement || other.movement
      || positionOf(other.action) === positionOf(candidate.action))) return candidate;
    return { slot: candidate.slot, intent: candidate.intent, productKeys: [candidate.productKey],
      issue: { field: referenceField(candidate.intent), choices: [] },
      references: { productId: candidate.references?.productId, destination: candidate.references?.destination,
        correctionCandidates: candidate.references?.correctionCandidates } };
  });
  const rejected = candidates.flatMap((candidate) => 'issue' in candidate && candidate.issue.field === 'moveAmount'
    ? [{ slot: candidate.slot, intent: candidate.intent }] : []);
  const uncertain = candidates.filter((candidate): candidate is UnresolvedIntent => 'issue' in candidate && candidate.issue.field !== 'moveAmount');
  const ready = candidates.filter(isResolved);
  const previouslyApplied = { operation: 'ADD' as const, lotIds: completedLots };
  // Each unresolved command can affect one additional lot. Defer execution until the
  // actual number is known whenever applying a subset could bypass confirmation.
  const possibleLots = { operation: 'ADD' as const, lotIds: [
    ...ready.flatMap(({ policy }) => policy.lotIds), ...uncertain.map(({ slot }) => `unresolved:${slot}`),
  ] };
  const exceedsThreshold = classifyStockMutationGroup([previouslyApplied, possibleLots]) === 'CONFIRMATION_REQUIRED';
  const actionsToApply = uncertain.length === 0 ? ready : ready.filter((candidate) => !exceedsThreshold
    && classifyStockMutationGroup([candidate.policy]) === 'DIRECT'
    // Both names share a catalog decision. Resolve the whole group before one
    // proposed creation can become a catalog candidate for another slot.
    && uncertain.every((unresolved) => unresolved.productKeys?.every((key) => key !== candidate.productKey)
      && !competesWithPrivateCreation(candidate, unresolved)));
  const applying = new Set(actionsToApply.map(({ slot }) => slot));
  const remaining = candidates.filter(({ slot }) => !applying.has(slot) && !rejected.some((entry) => entry.slot === slot)).map((candidate): RemainingIntent => {
    const { slot, intent } = candidate;
    return 'issue' in candidate ? { slot, intent, issue: candidate.issue, references: candidate.references } : { slot, intent, binding: candidate };
  });
  if (actionsToApply.length === 0) return { status: 'clarification', remaining, rejected };
  const versions = Object.fromEntries(actionsToApply.flatMap(({ revision }) => revision ? [[revision.lotId, revision.version]] : []));
  return { status: uncertain.length === 0 ? 'ready' : 'partial', ready: actionsToApply, remaining, rejected,
    actions: actionsToApply.map(({ action }) => action), lots: Object.keys(versions), versions,
    requiresConfirmation: uncertain.length === 0
      && classifyStockMutationGroup([previouslyApplied, ...ready.map(({ policy }) => policy)]) === 'CONFIRMATION_REQUIRED' };
}
