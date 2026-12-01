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
