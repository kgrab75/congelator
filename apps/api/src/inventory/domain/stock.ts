export const units = ['g', 'kg', 'ml', 'cl', 'l', 'piece', 'unit', 'portion', 'packet', 'box', 'bag', 'jar'] as const;
export type Unit = typeof units[number];
export type Quantity = { kind: 'UNKNOWN' } | { kind: 'EXACT' | 'ESTIMATED'; value: string; unit: Unit };
export class InvalidStock extends Error {}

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
  if (['piece', 'unit', 'packet', 'box', 'bag', 'jar'].includes(unit) && digits) {
    throw new InvalidStock('Indivisible units must be whole');
  }
  return { kind: object.kind, value: whole + (digits ? `.${digits}` : ''), unit };
}

export interface StockPosition {
  freezerId: string;
  locationId: string;
  quantity: Quantity;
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
type WithdrawalOperation = typeof withdrawalOperations[number];
export type WithdrawalAmount = { kind: 'ALL' } | { kind: 'UNMEASURED' }
  | { kind: 'MEASURED'; value: string; unit: Unit };

export function withdrawalAmount(input: unknown): WithdrawalAmount {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InvalidStock('Invalid withdrawal amount');
  const amount = input as Record<string, unknown>;
  if ((amount.kind === 'ALL' || amount.kind === 'UNMEASURED') && Object.keys(amount).length === 1) {
    return { kind: amount.kind };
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

function decimal(value: bigint) {
  const digits = value.toString().padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '');
  return digits.slice(0, -6) + (fraction ? '.' + fraction : '');
}

export function changePosition(before: StockPosition, command: PositionCommand): StockPositionChanged | null {
  const { operation } = command;
  if (before.freezerId !== command.sourceFreezerId || before.locationId !== command.sourceLocationId) return null;
  if (operation === 'MOVE') {
    if (before.locationId === command.locationId && before.freezerId === command.freezerId) return null;
    return { operation, before, after: { ...before, freezerId: command.freezerId, locationId: command.locationId } };
  }
  const { amount } = command;
  if (amount.kind === 'ALL') return { operation, before, after: null };
  if (before.quantity.kind === 'UNKNOWN') return { operation, before, after: before };
  if (amount.kind !== 'MEASURED' || amount.unit !== before.quantity.unit) return null;
  const remaining = millionths(before.quantity.value) - millionths(amount.value);
  if (remaining < 0n) return null;
  const after = remaining === 0n ? null : { ...before, quantity: { ...before.quantity, value: decimal(remaining) } };
  return { operation, before, after };
}
