export const units = ['g', 'kg', 'ml', 'cl', 'l', 'piece', 'unit', 'portion', 'packet', 'box', 'bag', 'jar'] as const;
export type Unit = typeof units[number];
export const containerTypes = ['box', 'bag', 'jar', 'packet', 'container', 'tray', 'pot'] as const;
export type ContainerType = typeof containerTypes[number];
export const maximumSplitContainers = 100;
export type KnownQuantity = { kind: 'EXACT' | 'ESTIMATED'; value: string; unit: Unit };
export type Quantity = { kind: 'UNKNOWN' } | KnownQuantity;
export class InvalidStock extends Error {}
const indivisible: readonly Unit[] = ['piece', 'unit', 'packet', 'box', 'bag', 'jar'];

export function quantity(input: unknown): Quantity {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InvalidStock('Invalid quantity');
  const object = input as Record<string, unknown>;
  if (object.kind === 'UNKNOWN' && Object.keys(object).length === 1) return { kind: 'UNKNOWN' };
  if ((object.kind !== 'EXACT' && object.kind !== 'ESTIMATED') || Object.keys(object).sort().join(',') !== 'kind,unit,value'
    || typeof object.value !== 'string' || typeof object.unit !== 'string' || !units.includes(object.unit as Unit)) {
    throw new InvalidStock('Invalid quantity');
  }
  if (!/^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/.test(object.value)) throw new InvalidStock('Invalid decimal');
  const [whole, fraction = ''] = object.value.split('.');
  const digits = fraction.replace(/0+$/, '');
  if (whole === '0' && !digits) throw new InvalidStock('Quantity must be positive');
  const unit = object.unit as Unit;
  if (indivisible.includes(unit) && digits) {
    throw new InvalidStock('Indivisible units must be whole');
  }
  return { kind: object.kind, value: whole + (digits ? `.${digits}` : ''), unit };
}

export interface StockPosition {
  freezerId: string;
  locationId: string;
  quantity: Quantity;
}

export interface UndoSnapshot extends StockPosition {
  positionId: string;
  initialQuantity: Quantity;
  individualContainer: boolean;
  containerType?: ContainerType;
  equivalence?: Equivalence;
}
export interface UndoChange<T extends StockPosition> {
  positionId: string;
  before: T | null;
  after: T | null;
  current: T | null;
}
function sameSnapshot(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a).sort();
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameSnapshot(a[key], b[key]));
}
export function undoSnapshots<T extends StockPosition>(changes: readonly UndoChange<T>[], version: number, currentVersion: number) {
  if (!Number.isSafeInteger(version) || version < 1 || version !== currentVersion || !changes.length) return null;
  const ids = new Set<string>();
  for (const change of changes) {
    if (!change.positionId || ids.has(change.positionId) || !sameSnapshot(change.current, change.after)) return null;
    ids.add(change.positionId);
  }
  return changes.map(({ positionId, before }) => ({ positionId, after: before }));
}

export function correctPosition(before: StockPosition, observed: unknown): StockPosition | null {
  return observed === null ? null : { ...before, quantity: quantity(observed) };
}

export function reconcileMissingPosition(freezerId: string, locationId: string, observed: unknown): StockPosition {
  return { freezerId, locationId, quantity: quantity(observed) };
}

export interface StockLot {
  productId: string;
  initialPosition: StockPosition;
}

export interface StockAdded { type: 'StockAdded'; lot: StockLot }

export function addStock(productId: string, freezerId: string, locationId: string, input: unknown): StockAdded {
  return {
    type: 'StockAdded',
    lot: { productId, initialPosition: { freezerId, locationId, quantity: quantity(input) } },
  };
}

export const withdrawalOperations = ['CONSUME', 'DISCARD', 'THAW'] as const;
export const fractionBases = ['INITIAL', 'REMAINING'] as const;
type WithdrawalOperation = typeof withdrawalOperations[number];
export type WithdrawalAmount = { kind: 'ALL' } | { kind: 'UNMEASURED' }
  | { kind: 'FRACTION'; basis: typeof fractionBases[number]; numerator: number; denominator: number }
  | { kind: 'MEASURED'; value: string; unit: Unit };

function gcd(left: number, right: number): number {
  return right === 0 ? left : gcd(right, left % right);
}

export function withdrawalAmount(input: unknown): WithdrawalAmount {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InvalidStock('Invalid withdrawal amount');
  const amount = input as Record<string, unknown>;
  if ((amount.kind === 'ALL' || amount.kind === 'UNMEASURED') && Object.keys(amount).length === 1) {
    return { kind: amount.kind };
  }
  if (amount.kind === 'FRACTION' && Object.keys(amount).sort().join(',') === 'basis,denominator,kind,numerator'
    && (amount.basis === 'INITIAL' || amount.basis === 'REMAINING')
    && typeof amount.numerator === 'number' && typeof amount.denominator === 'number'
    && validFraction(amount.numerator, amount.denominator)) {
    const divisor = gcd(amount.numerator, amount.denominator);
    return { kind: 'FRACTION', basis: amount.basis, numerator: amount.numerator / divisor, denominator: amount.denominator / divisor };
  }
  if (amount.kind !== 'MEASURED') throw new InvalidStock('Invalid withdrawal amount');
  const measured = quantity({ ...amount, kind: 'EXACT' });
  if (measured.kind !== 'EXACT') throw new InvalidStock('Invalid measured amount');
  return { kind: 'MEASURED', value: measured.value, unit: measured.unit };
}

interface PositionSelection { positionId: string; sourceFreezerId: string; sourceLocationId: string }
export type MovePosition = PositionSelection & { operation: 'MOVE'; freezerId: string; locationId: string };
export type WithdrawPosition = PositionSelection & { operation: WithdrawalOperation; amount: WithdrawalAmount };
export type PositionCommand = MovePosition | WithdrawPosition;

export interface StockPositionChanged {
  operation: PositionCommand['operation'];
  before: StockPosition;
  after: StockPosition | null;
}

function millionths(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(6, '0'));
}

export function splitPosition(source: Quantity, values: readonly string[], minimum = 2): KnownQuantity[] | null {
  if (source.kind === 'UNKNOWN' || values.length < minimum || values.length > maximumSplitContainers) return null;
  try {
    const parts = values.map((value) => quantity({ ...source, value }) as KnownQuantity);
    return parts.reduce((sum, part) => sum + millionths(part.value), 0n) === millionths(source.value) ? parts : null;
  } catch (error) {
    if (error instanceof InvalidStock) return null;
    throw error;
  }
}

const scale = 1000000n;

function decimal(value: bigint, places = 6) {
  const digits = value.toString().padStart(places + 1, '0');
  const fraction = digits.slice(-places).replace(/0+$/, '');
  return digits.slice(0, -places) + (fraction ? '.' + fraction : '');
}

function validFraction(numerator: number, denominator: number) {
  return Number.isSafeInteger(numerator) && Number.isSafeInteger(denominator)
    && numerator > 0 && numerator <= denominator;
}

function representable(value: bigint, divisor: bigint, unit: Unit) {
  if (value <= 0n || value % divisor !== 0n) return null;
  const result = value / divisor;
  return indivisible.includes(unit) && result % scale !== 0n ? null : result;
}

export function fractionOf(amount: Quantity, numerator: number, denominator: number): KnownQuantity | null {
  if (amount.kind === 'UNKNOWN' || !validFraction(numerator, denominator)) return null;
  const scaled = millionths(amount.value) * BigInt(numerator);
  const result = representable(scaled, BigInt(denominator), amount.unit);
  return result === null ? null : { ...amount, value: decimal(result) };
}

const unitFactors: Partial<Record<Unit, readonly [Unit, bigint]>> = {
  g: ['g', 1n], kg: ['g', 1000n],
  ml: ['ml', 1n], cl: ['ml', 10n], l: ['ml', 1000n],
  piece: ['piece', 1n], unit: ['piece', 1n],
};

function baseUnit(unit: Unit): readonly [Unit, bigint] {
  return unitFactors[unit] ?? [unit, 1n];
}

export function stockUnitsCompatible(left: Unit, right: Unit) {
  return baseUnit(left)[0] === baseUnit(right)[0];
}

export interface Equivalence { fromUnit: Unit; toUnit: Unit; value: string }

export function stockEquivalence(input: unknown): Equivalence {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).sort().join(',') !== 'fromUnit,toUnit,value') throw new InvalidStock('Invalid equivalence');
  const { fromUnit, toUnit, value } = input as Record<string, unknown>;
  const source = units.find((unit) => unit === fromUnit);
  const target = quantity({ kind: 'EXACT', unit: toUnit, value });
  if (!source || target.kind === 'UNKNOWN' || baseUnit(source)[0] === baseUnit(target.unit)[0]) {
    throw new InvalidStock('An equivalence must connect different unit groups');
  }
  return { fromUnit: source, toUnit: target.unit, value: target.value };
}

function convertMillionths(value: string, from: Unit, to: Unit, equivalence?: Equivalence): bigint | null {
  const [source, sourceFactor] = baseUnit(from);
  const [target, targetFactor] = baseUnit(to);
  const amount = millionths(value) * sourceFactor;
  if (source === target) return representable(amount, targetFactor, to);
  if (!equivalence) return null;
  const [fromGroup, fromFactor] = baseUnit(equivalence.fromUnit);
  const [toGroup, toFactor] = baseUnit(equivalence.toUnit);
  const fromSize = fromFactor * scale;
  const toSize = toFactor * millionths(equivalence.value);
  if (source === fromGroup && target === toGroup) return representable(amount * toSize, targetFactor * fromSize, to);
  if (source === toGroup && target === fromGroup) return representable(amount * fromSize, targetFactor * toSize, to);
  return null;
}

type ContainerDistribution = { kind: 'EQUAL'; count: number } | { kind: 'EXPLICIT'; amounts: readonly KnownQuantity[] };

export function containerQuantities(source: Quantity, distribution: ContainerDistribution): string[] | null {
  if (source.kind === 'UNKNOWN') return null;
  if (distribution.kind === 'EQUAL') {
    if (distribution.count > maximumSplitContainers) return null;
    const part = fractionOf(source, 1, distribution.count);
    return part && Array.from({ length: distribution.count }, () => part.value);
  }
  if (distribution.amounts.length > maximumSplitContainers) return null;
  const amounts: string[] = [];
  for (const amount of distribution.amounts) {
    const converted = convertMillionths(amount.value, amount.unit, source.unit);
    if (converted === null) return null;
    amounts.push(decimal(converted));
  }
  return splitPosition(source, amounts, 1)?.map(({ value }) => value) ?? null;
}

type ExactQuantity = KnownQuantity & { kind: 'EXACT' };

export function equalExactStockQuantity(left: Quantity, right: Quantity): boolean {
  return compareExactStockQuantity(left, right) === true;
}

/** Estimates, unknown amounts and units without a common base do not prove a mismatch. */
export function compareExactStockQuantity(left: Quantity, right: Quantity): boolean | undefined {
  if (left.kind !== 'EXACT' || right.kind !== 'EXACT') return undefined;
  const [leftUnit, leftFactor] = baseUnit(left.unit);
  const [rightUnit, rightFactor] = baseUnit(right.unit);
  return leftUnit !== rightUnit ? undefined : millionths(left.value) * leftFactor === millionths(right.value) * rightFactor;
}

/** Applies an exact historical difference to a known balance using compatible units. */
export function adjustExactStockQuantity(current: Quantity, added: ExactQuantity, removed: ExactQuantity): ExactQuantity | null | undefined {
  if (current.kind !== 'EXACT') return undefined;
  const increase = convertMillionths(added.value, added.unit, current.unit);
  const decrease = convertMillionths(removed.value, removed.unit, current.unit);
  if (increase === null || decrease === null) return undefined;
  const result = millionths(current.value) + increase - decrease;
  if (result === 0n) return null;
  if (result < 0n) return undefined;
  try {
    const adjusted = quantity({ ...current, value: decimal(result) });
    return adjusted.kind === 'EXACT' ? { ...adjusted, kind: 'EXACT' } : undefined;
  } catch (error) {
    if (error instanceof InvalidStock) return undefined;
    throw error;
  }
}

/** A missing comparison means the snapshots cannot establish the exact effect. */
export function compareExactStockWithdrawal(before: Quantity, after: Quantity | null, withdrawn: ExactQuantity): boolean | undefined {
  if (before.kind !== 'EXACT' || (after !== null && after.kind !== 'EXACT')) return undefined;
  const remainder = after ? convertMillionths(after.value, after.unit, before.unit) : 0n;
  const removed = convertMillionths(withdrawn.value, withdrawn.unit, before.unit);
  return remainder === null || removed === null ? undefined : millionths(before.value) - remainder === removed;
}

export interface PositionQuantityContext { initialQuantity?: Quantity; equivalence?: Equivalence }

export function changePosition(before: StockPosition, command: PositionCommand,
  context: PositionQuantityContext = {},
): StockPositionChanged | null {
  const { operation } = command;
  if (before.freezerId !== command.sourceFreezerId || before.locationId !== command.sourceLocationId) return null;
  if (operation === 'MOVE') {
    if (before.locationId === command.locationId && before.freezerId === command.freezerId) return null;
    return { operation, before, after: { ...before, freezerId: command.freezerId, locationId: command.locationId } };
  }
  const { amount } = command;
  if (amount.kind === 'ALL') return { operation, before, after: null };
  if (before.quantity.kind === 'UNKNOWN') return amount.kind === 'FRACTION' ? null : { operation, before, after: before };
  if (amount.kind === 'UNMEASURED') return null;
  const withdrawnQuantity = amount.kind === 'FRACTION'
    ? fractionOf(amount.basis === 'INITIAL' ? context.initialQuantity ?? { kind: 'UNKNOWN' } : before.quantity,
      amount.numerator, amount.denominator)
    : amount;
  if (!withdrawnQuantity) return null;
  const withdrawn = convertMillionths(withdrawnQuantity.value, withdrawnQuantity.unit, before.quantity.unit, context.equivalence);
  if (withdrawn === null) return null;
  const remaining = millionths(before.quantity.value) - withdrawn;
  if (remaining < 0n) return null;
  const after = remaining === 0n ? null : { ...before, quantity: { ...before.quantity, value: decimal(remaining) } };
  return { operation, before, after };
}

export interface StockTotal {
  productId: string;
  hasUnknown: boolean;
  quantities: KnownQuantity[];
}

interface UnitSubtotal {
  unit: Unit;
  value: bigint;
  estimated: boolean;
  conversion?: { unit: Unit; numerator: bigint; denominator: bigint };
}

function subtotalConversion(unit: Unit, equivalence?: Equivalence): UnitSubtotal['conversion'] {
  if (!equivalence) return undefined;
  const [fromUnit, denominator] = baseUnit(equivalence.fromUnit);
  if (fromUnit !== unit) return undefined;
  const [toUnit, factor] = baseUnit(equivalence.toUnit);
  const numerator = millionths(equivalence.value) * factor;
  // Reduce the rate so equivalent declarations share a subtotal, even when entered in different units.
  let a = numerator;
  let b = denominator;
  while (b !== 0n) [a, b] = [b, a % b];
  return { unit: toUnit, numerator: numerator / a, denominator: denominator / a };
}

function combineSubtotals(subtotals: Iterable<UnitSubtotal>): KnownQuantity[] {
  const totals = new Map<Unit, { value: bigint; estimated: boolean }>();
  for (const subtotal of subtotals) {
    let unit = subtotal.unit;
    let value = subtotal.value * scale;
    const conversion = subtotal.conversion;
    if (conversion) {
      const numerator = subtotal.value * conversion.numerator;
      const divisor = indivisible.includes(conversion.unit) ? conversion.denominator * scale * scale : conversion.denominator;
      if (numerator % divisor === 0n) {
        unit = conversion.unit;
        value = numerator / conversion.denominator;
      }
    }
    const previous = totals.get(unit);
    totals.set(unit, { value: (previous?.value ?? 0n) + value, estimated: subtotal.estimated || (previous?.estimated ?? false) });
  }
  return [...totals].map(([unit, { value, estimated }]) => ({
    unit, value: decimal(value, 12), kind: estimated ? 'ESTIMATED' : 'EXACT',
  }));
}

export function summarizeStock(positions: readonly { productId: string; quantity: Quantity; equivalence?: Equivalence }[]): StockTotal[] {
  const groups = new Map<string, { hasUnknown: boolean; subtotals: Map<string, UnitSubtotal> }>();
  for (const { productId, quantity, equivalence } of positions) {
    let group = groups.get(productId);
    if (!group) {
      group = { hasUnknown: false, subtotals: new Map() };
      groups.set(productId, group);
    }
    if (quantity.kind === 'UNKNOWN') {
      group.hasUnknown = true;
      continue;
    }
    const [unit, factor] = baseUnit(quantity.unit);
    const conversion = subtotalConversion(unit, equivalence);
    // Sum compatible positions before testing divisibility in the target unit.
    const key = conversion ? `${unit}:${conversion.unit}:${conversion.numerator}/${conversion.denominator}` : unit;
    const previous = group.subtotals.get(key);
    group.subtotals.set(key, {
      unit, conversion, value: (previous?.value ?? 0n) + millionths(quantity.value) * factor,
      estimated: quantity.kind === 'ESTIMATED' || (previous?.estimated ?? false),
    });
  }
  return [...groups].map(([productId, { hasUnknown, subtotals }]) => ({
    productId, hasUnknown, quantities: combineSubtotals(subtotals.values()),
  }));
}
