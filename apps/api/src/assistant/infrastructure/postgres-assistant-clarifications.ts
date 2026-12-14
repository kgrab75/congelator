import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { units } from '../../inventory/domain/stock.js';
import { referenceId } from '../application/explicit-intent.js';
import type { ExplicitInventoryIntent, InventoryReference } from '../application/explicit-intent.js';
import type { ResolvedIntent } from '../application/plan-stock-action.js';
import { RollbackPending } from './postgres-pending-actions.js';

const uuid = z.string().uuid();
const slot = z.number().int().min(1).max(50);
const reference = z.union([
  z.string().min(1).max(1000),
  z.object({ kind: z.enum(['NAME', 'ID']), value: z.string().regex(referenceId) }).strict(),
]);
const emptyReference = z.literal('');
const equivalenceVersion = z.string().regex(/^[0-9]+$/u);
const amount = z.object({
  kind: z.literal('EXACT'),
  value: z.string().regex(/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,6})?$/u),
  unit: z.enum(units),
}).strict();
const measurement = z.union([amount, z.object({ kind: z.literal('MISSING_UNIT'), value: amount.shape.value }).strict()]);
const source = { product: reference, source: reference.optional() };
const quantity = z.union([measurement, z.object({ kind: z.literal('UNKNOWN') }).strict()]);
const intent = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('ADD'), product: reference, destination: z.union([reference, emptyReference]),
    amount: z.union([quantity, amount.extend({ kind: z.literal('ESTIMATED') })]), allowPrivateProductCreation: z.literal(true).optional(),
    productNameEvidence: z.enum(['SUPPORTED', 'QUOTED', 'UNVERIFIED']).optional() }).strict(),
  z.object({ operation: z.literal('CONSUME'), ...source, requiresIndividualContainer: z.literal(true).optional(), amount: z.union([measurement,
    z.object({ kind: z.literal('ALL') }).strict(),
    z.object({ kind: z.literal('FRACTION'), basis: z.enum(['INITIAL', 'REMAINING']), numerator: z.number().int().positive(), denominator: z.number().int().positive() }).strict(),
    z.object({ kind: z.literal('MISSING_BASIS'), numerator: z.number().int().positive(), denominator: z.number().int().positive() }).strict(),
  ]) }).strict(),
  z.object({ operation: z.literal('DISCARD'), ...source, amount: measurement }).strict(),
  z.object({ operation: z.literal('CORRECT'), ...source, amount: quantity.nullable() }).strict(),
  z.object({ operation: z.literal('MOVE'), product: reference, source: reference, destination: reference,
    requiresWholePosition: z.literal(true).optional(), unverifiedAmount: z.string().min(1).max(200).optional(),
    wholeAmount: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal('UNDO'), movementId: z.union([uuid, emptyReference]) }).strict(),
]);
const issue = z.object({ field: z.enum(['product', 'source', 'destination', 'movementId', 'unit', 'basis', 'scope', 'moveAmount']), choices: z.array(z.string()) }).strict();
const binding = z.object({
  signature: z.string().regex(/^[0-9a-f]{64}$/u),
  lot: z.object({ id: uuid, version: z.number().int().positive(), equivalenceVersion }).strict().optional(),
}).strict();
const location = z.object({ freezerId: uuid, locationId: uuid }).strict();
const references = z.object({
  productId: uuid.optional(),
  absentProductName: z.string().min(1).max(200).optional(),
  sourceLocation: location.optional(),
  source: location.extend({ positionId: uuid, lotId: uuid, version: z.number().int().positive() }).optional(),
  destination: location.optional(),
}).strict();
const remainingIntent = z.object({
  slot, intent, issue: issue.optional(), binding: binding.optional(),
  references: references.optional(), sourceEquivalenceVersion: equivalenceVersion.optional(),
}).strict().refine(({ references, sourceEquivalenceVersion }) => (
  (references?.source !== undefined) === (sourceEquivalenceVersion !== undefined)
));
export const clarificationProgressSchema = z.object({
  remaining: z.array(remainingIntent).max(50),
  applied: z.array(z.object({ slot, lotId: uuid, commandId: uuid }).strict()).max(50),
  pendingActionId: uuid.optional(),
  pendingDescription: z.string().min(1).max(7000).optional(),
}).strict();
const progress = clarificationProgressSchema;
const stored = z.object({ id: uuid, revision: z.number().int().positive(), state: z.enum(['OPEN', 'CLOSED']), progress }).strict();

export type ClarificationProgress = z.input<typeof progress>;
export type Clarification = z.output<typeof stored> & { hasAmbiguousStoredReferences: boolean };

function isUntypedId(reference: InventoryReference | undefined): reference is string {
  return typeof reference === 'string' && referenceId.test(reference.trim());
}

function hasUntypedId(intent: ExplicitInventoryIntent) {
  return intent.operation !== 'UNDO' && (isUntypedId(intent.product)
    || ('source' in intent && isUntypedId(intent.source))
    || ('destination' in intent && isUntypedId(intent.destination)));
}

function encodeIds(intent: ExplicitInventoryIntent): ExplicitInventoryIntent {
  if (intent.operation === 'UNDO') return intent;
  const encoded = { ...intent };
  // Internal callers can supply UUID strings to select IDs. Every stored UUID
  // must be explicit, since older strings have lost their original syntax.
  if (isUntypedId(encoded.product)) encoded.product = { kind: 'ID', value: encoded.product.trim() };
  if ('source' in encoded && isUntypedId(encoded.source)) encoded.source = { kind: 'ID', value: encoded.source.trim() };
  if ('destination' in encoded && isUntypedId(encoded.destination)) encoded.destination = { kind: 'ID', value: encoded.destination.trim() };
  return encoded;
}

export function actionSignature({ action, revision }: ResolvedIntent) {
  // JSONB can reorder object keys between the original request and a clarification.
  const value = JSON.stringify({ action, revision }, (_, item: unknown): unknown => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)));
  });
  return createHash('sha256').update(value).digest('hex');
}

export async function readClarification(client: PoolClient, householdId: string, clarificationId?: string): Promise<Clarification | null> {
  const { rows: [{ result }] } = await client.query<{ result: unknown }>(
    'SELECT app.read_assistant_clarification($1, $2) AS result', [householdId, clarificationId ?? null],
  );
  if (result === null) return null;
  const parsed = stored.safeParse(result);
  if (!parsed.success || (parsed.data.progress.pendingActionId && !parsed.data.progress.pendingDescription)) throw new RollbackPending('conflict');
  return { ...parsed.data, hasAmbiguousStoredReferences: parsed.data.progress.remaining.some(({ intent }) => hasUntypedId(intent)) };
}

export async function saveClarification(
  client: PoolClient, householdId: string, id: string, revision: number, state: Clarification['state'], value: ClarificationProgress,
) {
  const parsed = progress.safeParse({ ...value, remaining: value.remaining.map((entry) => ({ ...entry, intent: encodeIds(entry.intent) })) });
  if (!parsed.success) throw new RollbackPending('conflict');
  const { rows: [{ saved }] } = await client.query<{ saved: boolean }>(
    'SELECT app.save_assistant_clarification($1, $2, $3, $4, $5::jsonb) AS saved',
    [householdId, id, revision, state, JSON.stringify(parsed.data)],
  );
  if (!saved) throw new RollbackPending('conflict');
}
