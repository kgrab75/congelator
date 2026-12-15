import { z } from 'zod';
import { units } from '../../inventory/domain/stock.js';
import { historicalQuantityOperations, namedUndoOperations, referenceId } from '../application/explicit-intent.js';
import type { ExplicitInventoryIntent, InventoryReference } from '../application/explicit-intent.js';

const uuid = z.string().uuid();
export const reference = z.union([
  z.string().min(1).max(1000),
  z.strictObject({ kind: z.enum(['NAME', 'ID']), value: z.string().regex(referenceId) }),
]);
export const amount = z.strictObject({
  kind: z.literal('EXACT'),
  value: z.string().regex(/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,6})?$/u),
  unit: z.enum(units),
});
export const measurement = z.union([amount, z.strictObject({ kind: z.literal('MISSING_UNIT'), value: amount.shape.value })]);
export const source = { product: reference, source: reference.optional() };
export const quantity = z.union([measurement, z.strictObject({ kind: z.literal('UNKNOWN') })]);
export const correctionIntent = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('CORRECT'), ...source, amount: quantity.nullable() }),
  z.strictObject({ operation: z.literal('HISTORICAL_CORRECTION'), ...source, movementId: uuid.optional(),
    movementOperation: z.enum(historicalQuantityOperations), recorded: amount.optional(), replacement: amount, ownMovement: z.literal(true).optional() })
    .refine(({ recorded, ownMovement, movementOperation }) => recorded !== undefined || (ownMovement && movementOperation === 'CONSUME')),
  z.strictObject({ operation: z.literal('UNDO'), movementId: z.union([uuid, z.literal('')]), selection: z.strictObject({
    ...source, movementOperation: z.enum(namedUndoOperations), latest: z.literal(true).optional(),
  }).optional() }),
]);

export function isUntypedId(reference: InventoryReference | undefined): reference is string {
  return typeof reference === 'string' && referenceId.test(reference.trim());
}

export function encodeIds(intent: ExplicitInventoryIntent): ExplicitInventoryIntent {
  if (intent.operation === 'UNDO') return !intent.selection ? intent : { ...intent, selection: encodeReferenceIds(intent.selection) };
  if (intent.operation === 'ADD' && intent.packaging) {
    return { ...encodeReferenceIds(intent), packaging: { ...intent.packaging,
      containers: intent.packaging.containers.map(({ destination, ...container }) => ({
        ...container, destination: isUntypedId(destination) ? { kind: 'ID', value: destination.trim() } : destination,
      })),
    } };
  }
  return encodeReferenceIds(intent);
}

function encodeReferenceIds<T extends { product: InventoryReference; source?: InventoryReference; destination?: InventoryReference }>(value: T): T {
  const encoded = { ...value };
  // Persist the distinction between an ID and a name that happens to look like one.
  if (isUntypedId(encoded.product)) encoded.product = { kind: 'ID', value: encoded.product.trim() };
  if (isUntypedId(encoded.source)) encoded.source = { kind: 'ID', value: encoded.source.trim() };
  if (isUntypedId(encoded.destination)) encoded.destination = { kind: 'ID', value: encoded.destination.trim() };
  return encoded;
}
