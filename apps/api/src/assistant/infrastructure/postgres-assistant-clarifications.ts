import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { containerTypes, maximumSplitContainers } from '../../inventory/domain/stock.js';
import type { ExplicitInventoryIntent } from '../application/explicit-intent.js';
import type { ResolvedIntent } from '../application/plan-stock-action.js';
import { amount, correctionIntent, encodeIds, isUntypedId, measurement, quantity, reference, source } from './postgres-assistant-correction-intent.js';
import { RollbackPending } from './postgres-pending-actions.js';

const uuid = z.string().uuid();
const slot = z.number().int().min(1).max(50);
const emptyReference = z.literal('');
const equivalenceVersion = z.string().regex(/^[0-9]+$/u);
const intent = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('ADD'), product: reference, destination: z.union([reference, emptyReference]),
    amount: z.union([quantity, amount.extend({ kind: z.literal('ESTIMATED') })]), allowPrivateProductCreation: z.literal(true).optional(),
    productNameEvidence: z.enum(['SUPPORTED', 'QUOTED', 'UNVERIFIED']).optional(),
    packaging: z.strictObject({
      type: z.enum(containerTypes),
      containers: z.array(z.strictObject({ value: amount.shape.value, destination: z.union([reference, emptyReference]).optional() }))
        .min(1).max(maximumSplitContainers),
    }).optional() }).strict(),
  z.object({ operation: z.literal('CONSUME'), ...source, requiresIndividualContainer: z.literal(true).optional(), amount: z.union([measurement,
    z.object({ kind: z.literal('ALL') }).strict(),
    z.object({ kind: z.literal('FRACTION'), basis: z.enum(['INITIAL', 'REMAINING']), numerator: z.number().int().positive(), denominator: z.number().int().positive() }).strict(),
    z.object({ kind: z.literal('MISSING_BASIS'), numerator: z.number().int().positive(), denominator: z.number().int().positive() }).strict(),
  ]) }).strict(),
  z.object({ operation: z.literal('DISCARD'), ...source, amount: measurement }).strict(),
  correctionIntent,
  z.object({ operation: z.literal('MOVE'), product: reference, source: reference, destination: reference,
    requiresWholePosition: z.literal(true).optional(), unverifiedAmount: z.string().min(1).max(200).optional(),
    wholeAmount: z.literal(true).optional() }).strict(),
]);
const issue = z.object({ field: z.enum(['product', 'source', 'packagingSource', 'destination', 'containerDestination', 'movementId', 'unit', 'basis', 'scope', 'moveAmount', 'historyConflict']), choices: z.array(z.string()) }).strict();
const binding = z.object({
  signature: z.string().regex(/^[0-9a-f]{64}$/u),
  lot: z.object({ id: uuid, version: z.number().int().positive(), equivalenceVersion }).strict().optional(),
}).strict();
const location = z.object({ freezerId: uuid, locationId: uuid }).strict();
const position = location.extend({ positionId: uuid, lotId: uuid, version: z.number().int().positive() });
const references = z.object({
  productId: uuid.optional(),
  absentProductName: z.string().min(1).max(200).optional(),
  sourceLocation: location.optional(),
  source: position.optional(),
  correctionCandidates: z.array(position).max(9).optional(),
  destination: location.optional(),
  containerDestinations: z.array(location.nullable()).min(1).max(maximumSplitContainers).optional(),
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

function hasUntypedId(intent: ExplicitInventoryIntent) {
  if (intent.operation === 'UNDO') return isUntypedId(intent.selection?.product) || isUntypedId(intent.selection?.source);
  return isUntypedId(intent.product)
    || ('source' in intent && isUntypedId(intent.source))
    || ('destination' in intent && isUntypedId(intent.destination))
    || (intent.operation === 'ADD' && intent.packaging?.containers.some(({ destination }) => isUntypedId(destination)));
}

export function actionSignature({ action, revision, intent, movement }: ResolvedIntent) {
  // JSONB can reorder object keys between the original request and a clarification.
  const movementId = intent.operation === 'HISTORICAL_CORRECTION' ? movement?.id : undefined;
  const value = JSON.stringify({ action, revision, movementId }, (_, item: unknown): unknown => {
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
  return { ...parsed.data, hasAmbiguousStoredReferences: parsed.data.progress.remaining.some(({ intent, binding, references }) => (
    hasUntypedId(intent) || (intent.operation === 'CORRECT' && !binding && !references?.source && !references?.correctionCandidates)
  )) };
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
