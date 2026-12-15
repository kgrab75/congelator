import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { lockActiveSession } from '../../auth/infrastructure/active-session.js';
import { Catalog } from '../../catalog/application/catalog.js';
import { PostgresCatalogStore } from '../../catalog/infrastructure/postgres-catalog-store.js';
import { Inventory } from '../../inventory/application/inventory.js';
import type { AddStock, SplitPackaging } from '../../inventory/application/inventory.js';
import { containerTypes, maximumSplitContainers } from '../../inventory/domain/stock.js';
import { PostgresInventoryStore } from '../../inventory/infrastructure/postgres-inventory-store.js';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import { referenceKind, referenceValue } from '../application/explicit-intent.js';
import type { InventoryReference } from '../application/explicit-intent.js';
import type { LocationInventory } from '../application/location-inventory.js';
import { planLocationInventory } from '../application/plan-location-inventory.js';
import { matchesStockReferences, matchingProducts, planStockActions, plausibleProducts } from '../application/plan-stock-action.js';
import type { ExecutableStockPlan, ResolvedIntent } from '../application/plan-stock-action.js';
import { amount as exactQuantity, correctionIntent, encodeIds, reference } from './postgres-assistant-correction-intent.js';
import { PostgresAssistantInventory } from './postgres-assistant-inventory.js';

const uuid = z.string().uuid();
const amount = z.union([
  z.object({ kind: z.literal('ALL') }).strict(),
  z.object({ kind: z.literal('UNMEASURED') }).strict(),
  z.object({ kind: z.literal('MEASURED'), value: z.string(), unit: z.string() }).strict(),
  z.object({ kind: z.literal('FRACTION'), basis: z.enum(['INITIAL', 'REMAINING']), numerator: z.number(), denominator: z.number() }).strict(),
]);
const selection = { positionId: uuid, sourceFreezerId: uuid, sourceLocationId: uuid };
const destination = z.strictObject({ freezerId: uuid, locationId: uuid });
const addition = { ...destination.shape, quantity: z.unknown(), packaging: z.strictObject({
  type: z.enum(containerTypes),
  destinations: z.array(destination).min(1).max(maximumSplitContainers),
  quantities: z.array(exactQuantity.shape.value).min(1).max(maximumSplitContainers),
}).refine(({ destinations, quantities }) => destinations.length === quantities.length).optional() };
const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ADD'), input: z.strictObject({ productId: uuid, ...addition }) }),
  z.strictObject({ type: z.literal('ADD_PRIVATE_PRODUCT'), input: z.strictObject({ productName: z.string().min(1).max(200), ...addition }) }),
  z.object({ type: z.literal('CHANGE'), input: z.union([
    z.object({ ...selection, operation: z.literal('MOVE'), freezerId: uuid, locationId: uuid }).strict(),
    z.object({ ...selection, operation: z.enum(['CONSUME', 'DISCARD', 'THAW']), amount }).strict(),
  ]) }).strict(),
  z.object({ type: z.literal('CORRECT'), input: z.object({ positionId: uuid, expectedVersion: z.number().int().positive(), quantity: z.unknown() }).strict() }).strict(),
  z.object({ type: z.literal('UNDO'), movementId: uuid }).strict(),
]);
const stockReferenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('NAME'), value: z.string().min(1).max(1000) }),
  z.strictObject({ kind: z.literal('ID'), value: uuid }),
]);
const withdrawalSelectionSchema = z.strictObject({
  product: stockReferenceSchema,
  productId: uuid,
  source: stockReferenceSchema.optional(),
  requiresIndividualContainer: z.literal(true).optional(),
});
const moveSelectionSchema = z.strictObject({ product: stockReferenceSchema, productId: uuid,
  source: stockReferenceSchema, destination: stockReferenceSchema });
const correctionSelectionSchema = z.strictObject({ intent: correctionIntent, movementId: uuid.optional() })
  .refine(({ intent, movementId }) => intent.operation !== 'HISTORICAL_CORRECTION' || movementId !== undefined);
const descriptionsSchema = z.array(z.string().min(1).max(4000)).min(1).max(50);
const locationInventorySchema = z.strictObject({
  observation: z.strictObject({
    location: reference,
    scope: z.enum(['COMPLETE', 'PARTIAL']),
    items: z.array(z.strictObject({ product: reference, quantity: exactQuantity.nullable(), positionId: uuid.optional() })).max(50),
  }),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  preview: z.string().min(1).max(12000),
});
const payloadSchema = z.object({
  actions: z.array(actionSchema).min(1).max(50),
  lotIds: z.array(uuid.nullable()).min(1).max(50),
  descriptions: descriptionsSchema,
  // Older payloads contain the frozen commands and revisions alone.
  withdrawalSelections: z.array(withdrawalSelectionSchema.nullable()).min(1).max(50).optional(),
  moveSelections: z.array(moveSelectionSchema.nullable()).min(1).max(50).optional(),
  correctionSelections: z.array(correctionSelectionSchema.nullable()).min(1).max(50).optional(),
  locationInventory: locationInventorySchema.optional(),
}).strict().refine(({ actions, withdrawalSelections, moveSelections }) => (!withdrawalSelections || (
  withdrawalSelections.length === actions.length && actions.every((action, index) => (
    isWithdrawal(action) === (withdrawalSelections[index] !== null)
  ))
)) && (!moveSelections || (moveSelections.length === actions.length && actions.every((action, index) => (
  isMove(action) === (moveSelections[index] !== null)
))))).refine(({ actions, correctionSelections }) => !correctionSelections || (
  correctionSelections.length === actions.length && correctionSelections.every((selector, index) => {
    const type = actions[index].type;
    return selector === null || (selector.intent.operation === 'UNDO' ? type === 'UNDO' : type === 'CORRECT');
  })
)).refine(({ actions, locationInventory, correctionSelections }) => !locationInventory || (
  !correctionSelections && actions.every((action) => action.type === 'ADD' || action.type === 'CORRECT')
));
export const stockRevisionsSchema = z.record(uuid, z.strictObject({
  version: z.number().int().positive(),
  equivalenceVersion: z.string().regex(/^[0-9]+$/u),
}));
export const pendingActionDraftSchema = z.strictObject({
  actionId: uuid,
  commands: z.array(uuid).min(1).max(50),
  payload: payloadSchema,
  expectedVersions: stockRevisionsSchema,
}).refine(({ commands, payload, expectedVersions }) => (
  commands.length === payload.actions.length && commands.length === payload.lotIds.length
  && commands.length === payload.descriptions.length && new Set(commands).size === commands.length
  && payload.actions.every((action, index) => {
    const lotId = payload.lotIds[index];
    return createsLot(action) ? lotId === null : lotId !== null && Object.hasOwn(expectedVersions, lotId);
  })
));
const outcomeSchema = z.union([
  z.object({ status: z.literal('created'), stock: z.object({ lotId: uuid }).strict() }).strict(),
  z.object({ status: z.literal('applied') }).strict(),
  z.object({ status: z.literal('rejected'), reason: z.enum(['conflict', 'unavailable']) }).strict(),
  z.object({ status: z.literal('rejected'), reason: z.literal('dependent'), blockedBy: z.number().int().min(0).max(49) }).strict(),
]);
const completedResultSchema = z.object({
  results: z.array(outcomeSchema).min(1).max(50),
  commands: z.array(uuid).min(1).max(50),
  descriptions: descriptionsSchema,
}).strict();
export type PendingActionOutcome = z.output<typeof outcomeSchema>;
type PendingActionSelection = Pick<ResolvedIntent, 'revision'> & Partial<Pick<ResolvedIntent, 'intent' | 'references' | 'movement'>>;
type LocationInventoryPreview = Extract<ReturnType<typeof planLocationInventory>, { kind: 'PREVIEW' }>;
export type PendingActionPlan = ExecutableStockPlan & {
  ready: readonly PendingActionSelection[];
  locationInventory?: z.output<typeof locationInventorySchema>;
};
type PendingActionDraft = z.output<typeof pendingActionDraftSchema>;
type Action = z.output<typeof actionSchema>;
type BoundCommand = { index: number; commandId: string; lotId: string | null; action: Action };

function createsLot(action: { type: Action['type'] }) {
  return action.type === 'ADD' || action.type === 'ADD_PRIVATE_PRODUCT';
}

function isWithdrawal(action: Action) {
  return action.type === 'CHANGE' && (action.input.operation === 'CONSUME' || action.input.operation === 'DISCARD');
}

function isMove(action: Action) { return action.type === 'CHANGE' && action.input.operation === 'MOVE'; }

function locationFingerprint({ path, positions, selectedProducts }: LocationInventoryPreview) {
  const entries = positions.map(({ positionId, lotId, productId, version, quantity, individualContainer }) => [
    positionId, lotId, productId, version, quantity.kind, quantity.kind === 'UNKNOWN' ? null : [quantity.unit, quantity.value], individualContainer,
  ]);
  return createHash('sha256').update(JSON.stringify([path, entries, selectedProducts])).digest('hex');
}

function storedReference(reference: InventoryReference) {
  return { kind: referenceKind(reference), value: referenceValue(reference).trim() };
}

function withdrawalSelection({ intent, references }: PendingActionSelection) {
  if ((intent?.operation !== 'CONSUME' && intent?.operation !== 'DISCARD') || !references?.productId) {
    throw new RollbackPending('conflict');
  }
  return {
    product: storedReference(intent.product), productId: references.productId,
    source: intent.source ? storedReference(intent.source) : undefined,
    requiresIndividualContainer: intent.operation === 'CONSUME' ? intent.requiresIndividualContainer : undefined,
  };
}

function moveSelection({ intent, references }: PendingActionSelection) {
  if (intent?.operation !== 'MOVE' || !references?.productId) throw new RollbackPending('conflict');
  return { product: storedReference(intent.product), productId: references.productId,
    source: storedReference(intent.source), destination: storedReference(intent.destination) };
}

export class RollbackPending extends Error {
  constructor(readonly status: 'unavailable' | 'conflict') { super(status); }
}

export type LotRevision = z.output<typeof stockRevisionsSchema>[string];
type Claim = { status: 'claimed'; commandIds: string[]; payload: unknown; expectedVersions: Record<string, LotRevision> }
  | { status: 'completed'; result: unknown }
  | { status: 'unavailable' | 'expired' | 'conflict' };

function commandGroups(commands: readonly BoundCommand[]) {
  const groups = new Map<string, BoundCommand[]>();
  for (const command of commands) {
    // ADD creates a distinct lot, even when two additions name the same product.
    const key = command.lotId ?? `new:${command.index}`;
    const group = groups.get(key) ?? [];
    group.push(command);
    groups.set(key, group);
  }
  return groups.values();
}

export class PostgresPendingActions {
  private readonly reads: PostgresAssistantInventory;
  constructor(private readonly pool: Pool) { this.reads = new PostgresAssistantInventory(pool); }

  async withActionScope<T>(actor: string, householdId: string, sessionId: string, deadline: number, work: (client: PoolClient) => Promise<T>) {
    return this.run(actor, async (client) => {
      const remaining = Math.min(60_000, Math.ceil(deadline - performance.now()));
      if (!Number.isFinite(remaining) || remaining <= 0) throw new RollbackPending('unavailable');
      await client.query("SELECT pg_catalog.set_config('statement_timeout', $1, true)", [`${remaining}ms`]);
      const { rows: [{ authorized }] } = await client.query<{ authorized: boolean }>(
        'SELECT app.lock_assistant_action_scope($1) AS authorized', [householdId],
      );
      if (!authorized || !await lockActiveSession(client, actor, sessionId)) throw new RollbackPending('unavailable');
      return work(client);
    });
  }

  private async run<T>(actor: string, work: (client: PoolClient) => Promise<T>) {
    try {
      return await withDatabaseActor(this.pool, actor, work, 'BEGIN ISOLATION LEVEL READ COMMITTED');
    } catch (error) {
      if (error instanceof RollbackPending) return { status: error.status };
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '57014') return { status: 'unavailable' as const };
      throw error;
    }
  }

  async revisions(client: PoolClient, householdId: string, plan: Pick<ExecutableStockPlan, 'lots' | 'versions'>) {
    if (!plan.lots.length) return {};
    const { rows } = await client.query<{ id: string; version: number; equivalence_version: string }>(
      `SELECT id, version, undo_equivalence_version::text AS equivalence_version FROM app.stock_lot
        WHERE household_id = $1 AND id = ANY($2::uuid[])`, [householdId, plan.lots],
    );
    if (rows.length !== plan.lots.length || rows.some(({ id, version }) => plan.versions[id] !== version)) {
      throw new RollbackPending('conflict');
    }
    return Object.fromEntries(rows.map(({ id, version, equivalence_version: equivalenceVersion }) => [id, { version, equivalenceVersion }]));
  }

  prepare(actor: string, householdId: string, sessionId: string, plan: PendingActionPlan, descriptions: readonly string[]) {
    return this.run(actor, async (client) => {
      const prepared = await this.prepareInTransaction(client, actor, householdId, plan, descriptions);
      if (!await lockActiveSession(client, actor, sessionId)) throw new RollbackPending('unavailable');
      return prepared;
    });
  }

  async prepareInTransaction(client: PoolClient, actor: string, householdId: string, plan: PendingActionPlan, descriptions: readonly string[]) {
    const draft = await this.draft(client, householdId, plan, descriptions);
    return this.prepareDraft(client, actor, householdId, draft);
  }

  draftLocationInventory(client: PoolClient, householdId: string, observation: LocationInventory, preview: LocationInventoryPreview) {
    const versions = Object.fromEntries(preview.positions.map(({ lotId, version }) => [lotId, version]));
    return this.draft(client, householdId, {
      actions: preview.changes.map(({ action }) => action),
      lots: Object.keys(versions),
      versions,
      ready: preview.changes,
      locationInventory: { observation, fingerprint: locationFingerprint(preview), preview: preview.message },
    }, preview.changes.map(({ description }) => description));
  }

  async requireRevisions(client: PoolClient, householdId: string, expected: Record<string, LotRevision>) {
    const current = await this.revisions(client, householdId, {
      lots: Object.keys(expected),
      versions: Object.fromEntries(Object.entries(expected).map(([id, revision]) => [id, revision.version])),
    });
    if (Object.entries(expected).some(([id, revision]) => current[id]?.equivalenceVersion !== revision.equivalenceVersion)) {
      throw new RollbackPending('conflict');
    }
  }

  async draft(client: PoolClient, householdId: string, plan: PendingActionPlan, descriptions: readonly string[]): Promise<PendingActionDraft> {
    const expected = await this.revisions(client, householdId, plan);
    const withdrawalSelections = plan.actions.some(isWithdrawal)
      ? plan.actions.map((action, index) => isWithdrawal(action) ? withdrawalSelection(plan.ready[index]) : null) : undefined;
    const moveSelections = plan.actions.some(isMove)
      ? plan.actions.map((action, index) => isMove(action) ? moveSelection(plan.ready[index]) : null) : undefined;
    const corrections = plan.ready.map(({ intent, movement }) => intent && ['CORRECT', 'HISTORICAL_CORRECTION', 'UNDO'].includes(intent.operation)
      ? { intent: encodeIds(intent), movementId: movement?.id } : null);
    const draft = pendingActionDraftSchema.safeParse({
      actionId: randomUUID(),
      commands: plan.actions.map(() => randomUUID()),
      payload: {
        actions: plan.actions,
        lotIds: plan.ready.map(({ revision }) => revision?.lotId ?? null),
        descriptions,
        withdrawalSelections,
        moveSelections,
        correctionSelections: corrections.some(Boolean) ? corrections : undefined,
        locationInventory: plan.locationInventory,
      },
      expectedVersions: expected,
    });
    if (!draft.success || plan.actions.some((action, index) => {
        const revision = plan.ready[index].revision;
        return createsLot(action) ? revision !== undefined : !revision || expected[revision.lotId]?.version !== revision.version;
      })) {
      throw new RollbackPending('conflict');
    }
    return draft.data;
  }

  async prepareDraft(client: PoolClient, actor: string, householdId: string, { actionId, commands, payload, expectedVersions }: PendingActionDraft) {
    const { rows: [{ result }] } = await client.query<{ result: { status: 'prepared'; expiresAt: string } | { status: 'unavailable' | 'conflict' } }>(
      'SELECT app.prepare_assistant_pending_action($1, $2, $3::uuid[], $4::jsonb, $5::jsonb) AS result',
      [householdId, actionId, commands, JSON.stringify(payload), JSON.stringify(expectedVersions)],
    );
    if (result.status !== 'prepared') return result;
    if (!await this.matchesWithdrawalSelections(client, actor, householdId, payload, expectedVersions)) throw new RollbackPending('conflict');
    if (!await this.matchesMoveSelections(client, actor, householdId, payload, expectedVersions)) throw new RollbackPending('conflict');
    if (!await this.matchesCorrectionSelections(client, actor, householdId, payload, expectedVersions)) throw new RollbackPending('conflict');
    if (!await this.matchesLocationInventory(client, actor, householdId, payload)) throw new RollbackPending('conflict');
    return { ...result, actionId };
  }

  private async matchesLocationInventory(
    client: PoolClient, actor: string, householdId: string, { locationInventory, actions, descriptions }: PendingActionDraft['payload'],
  ) {
    if (!locationInventory) return true;
    // The household lifecycle lock also covers stock, catalog and freezer writes.
    // Comparing the entire scope catches newly inserted positions as well as removed positions.
    const snapshot = await this.reads.snapshot(actor, householdId, client, { history: false });
    if (!snapshot) throw new RollbackPending('unavailable');
    const current = planLocationInventory(locationInventory.observation, snapshot);
    return current.kind === 'PREVIEW' && locationFingerprint(current) === locationInventory.fingerprint
      && current.message === locationInventory.preview
      && isDeepStrictEqual(current.changes.map(({ action }) => action), actions)
      && isDeepStrictEqual(current.changes.map(({ description }) => description), descriptions);
  }

  private async matchesCorrectionSelections(
    client: PoolClient, actor: string, householdId: string, { actions, lotIds, correctionSelections }: PendingActionDraft['payload'],
    expectedVersions: Record<string, LotRevision>,
  ) {
    if (!correctionSelections) return true;
    const snapshot = await this.reads.snapshot(actor, householdId, client);
    if (!snapshot) throw new RollbackPending('unavailable');
    return correctionSelections.every((selector, index) => {
      if (!selector) return true;
      const current = planStockActions([selector.intent], snapshot);
      if (current.status !== 'ready') return false;
      const lotId = lotIds[index];
      const revision = current.ready[0].revision;
      return lotId && revision?.lotId === lotId && revision.version === expectedVersions[lotId]?.version
        && current.ready[0].movement?.id === selector.movementId
        && isDeepStrictEqual(current.actions[0], actions[index]);
    });
  }

  private async matchesMoveSelections(
    client: PoolClient, actor: string, householdId: string, { actions, lotIds, moveSelections }: PendingActionDraft['payload'],
    expectedVersions: Record<string, LotRevision>,
  ) {
    if (!actions.some(isMove)) return true;
    // Older unexecuted moves lack the original references and cannot be revalidated.
    if (!moveSelections) return false;
    const snapshot = await this.reads.snapshot(actor, householdId, client);
    if (!snapshot) throw new RollbackPending('unavailable');
    return moveSelections.every((selector, index) => {
      if (!selector) return true;
      const action = actions[index];
      const lotId = lotIds[index];
      const version = lotId && expectedVersions[lotId]?.version;
      if (action.type !== 'CHANGE' || action.input.operation !== 'MOVE' || !lotId || !version) return false;
      const { positionId, sourceFreezerId: freezerId, sourceLocationId: locationId } = action.input;
      const { productId, ...intent } = selector;
      return matchesStockReferences({ productId, source: { positionId, lotId, version, freezerId, locationId },
        destination: { freezerId: action.input.freezerId, locationId: action.input.locationId } },
      { ...intent, operation: 'MOVE' }, snapshot);
    });
  }

  private async matchesWithdrawalSelections(
    client: PoolClient, actor: string, householdId: string, { actions, lotIds, withdrawalSelections }: PendingActionDraft['payload'],
    expectedVersions: Record<string, LotRevision>,
  ) {
    if (!withdrawalSelections) return true;
    // Both preparation and claim hold the household lifecycle lock. Other
    // stock writers take it before changing the set of possible positions.
    const snapshot = await this.reads.snapshot(actor, householdId, client);
    if (!snapshot) throw new RollbackPending('unavailable');
    return withdrawalSelections.every((selector, index) => {
      if (!selector) return true;
      const action = actions[index];
      const lotId = lotIds[index];
      const version = lotId && expectedVersions[lotId]?.version;
      if (action.type !== 'CHANGE' || !lotId || !version) return false;
      const { positionId, sourceFreezerId: freezerId, sourceLocationId: locationId } = action.input;
      const { productId, ...intent } = selector;
      // CONSUME and DISCARD resolve the same source. The withdrawal amount
      // does not change the candidate set, and is already bound in the action.
      return matchesStockReferences({ productId, source: { positionId, lotId, version, freezerId, locationId } },
        { ...intent, operation: 'CONSUME', amount: { kind: 'ALL' } }, snapshot);
    });
  }

  async cancelInTransaction(client: PoolClient, householdId: string, actionId: string) {
    const { rows: [{ cancelled }] } = await client.query<{ cancelled: boolean }>(
      'SELECT app.cancel_assistant_pending_action($1, $2) AS cancelled', [householdId, actionId],
    );
    return cancelled;
  }

  confirm(actor: string, householdId: string, sessionId: string, actionId: string) {
    return this.run(actor, async (client) => {
      const claim = await this.claim(client, householdId, actionId);
      if (!await lockActiveSession(client, actor, sessionId)) throw new RollbackPending('unavailable');
      return this.execute(client, actor, householdId, actionId, claim);
    });
  }

  async confirmInTransaction(client: PoolClient, actor: string, householdId: string, actionId: string) {
    const claim = await this.claim(client, householdId, actionId);
    return this.execute(client, actor, householdId, actionId, claim);
  }

  private async claim(client: PoolClient, householdId: string, actionId: string) {
    const { rows: [{ result }] } = await client.query<{ result: Claim }>(
      'SELECT app.claim_assistant_pending_action($1, $2) AS result', [householdId, actionId],
    );
    return result;
  }

  private async execute(client: PoolClient, actor: string, householdId: string, actionId: string, claim: Claim) {
    if (claim.status === 'completed') {
      const saved = completedResultSchema.safeParse(claim.result);
      if (!saved.success || saved.data.results.length !== saved.data.commands.length
        || saved.data.descriptions.length !== saved.data.commands.length) throw new RollbackPending('conflict');
      return { status: 'completed' as const, ...saved.data };
    }
    if (claim.status !== 'claimed') return claim;
    const parsed = payloadSchema.safeParse(claim.payload);
    if (!parsed.success || claim.commandIds.length !== parsed.data.actions.length || claim.commandIds.length !== parsed.data.lotIds.length
      || claim.commandIds.length !== parsed.data.descriptions.length
      || !claim.commandIds.every((id) => uuid.safeParse(id).success)
      || new Set(claim.commandIds).size !== claim.commandIds.length) throw new RollbackPending('conflict');
    const commands = parsed.data.actions.map((action, index): BoundCommand => {
      const lotId = parsed.data.lotIds[index];
      if (createsLot(action) ? lotId !== null : !lotId || !Object.hasOwn(claim.expectedVersions, lotId)) {
        throw new RollbackPending('conflict');
      }
      return { index, commandId: claim.commandIds[index], action, lotId };
    });
    if (!await this.matchesWithdrawalSelections(client, actor, householdId, parsed.data, claim.expectedVersions)) {
      await this.finish(client, householdId, actionId, 'FAILED', { status: 'conflict' });
      return { status: 'conflict' as const };
    }
    if (!await this.matchesMoveSelections(client, actor, householdId, parsed.data, claim.expectedVersions)
      || !await this.matchesCorrectionSelections(client, actor, householdId, parsed.data, claim.expectedVersions)
      || !await this.matchesLocationInventory(client, actor, householdId, parsed.data)) {
      await this.finish(client, householdId, actionId, 'FAILED', { status: 'conflict' });
      return { status: 'conflict' as const };
    }
    await client.query("SELECT pg_catalog.set_config('app.stock_source', 'ASSISTANT', true)");
    const inventory = new Inventory(new PostgresInventoryStore(this.pool).forClient(client, actor));
    const newProductIds = new Set<string>();
    const results: PendingActionOutcome[] = [];
    for (const group of commandGroups(commands)) {
      await client.query('SAVEPOINT assistant_stock_group');
      for (const command of group) {
        const outcome = await this.executeCommand(client, inventory, actor, householdId, command, claim.expectedVersions, newProductIds);
        results[command.index] = outcome;
        if (outcome.status !== 'rejected') continue;
        await client.query('ROLLBACK TO SAVEPOINT assistant_stock_group');
        for (const member of group) {
          if (member.index !== command.index) results[member.index] = { status: 'rejected', reason: 'dependent', blockedBy: command.index };
        }
        break;
      }
      await client.query('RELEASE SAVEPOINT assistant_stock_group');
    }
    const completed = completedResultSchema.safeParse({ results, commands: claim.commandIds, descriptions: parsed.data.descriptions });
    if (!completed.success) throw new RollbackPending('conflict');
    await this.finish(client, householdId, actionId, 'COMPLETED', completed.data);
    return { status: 'completed' as const, ...completed.data };
  }

  private async finish(client: PoolClient, householdId: string, actionId: string, status: 'COMPLETED' | 'FAILED', result: object) {
    const { rows: [{ finished }] } = await client.query<{ finished: boolean }>(
      'SELECT app.finish_assistant_pending_action($1, $2, $3, $4::jsonb) AS finished',
      [householdId, actionId, status, JSON.stringify(result)],
    );
    if (!finished) throw new RollbackPending('conflict');
  }

  private async executeCommand(
    client: PoolClient, inventory: Inventory, actor: string, householdId: string,
    { action, commandId, lotId }: BoundCommand, expectedVersions: Record<string, LotRevision>, newProductIds: Set<string>,
  ): Promise<PendingActionOutcome> {
    let result;
    switch (action.type) {
      case 'ADD':
        result = await this.applyAddition(inventory, actor, householdId, commandId, action.input);
        break;
      case 'ADD_PRIVATE_PRODUCT': {
        // The household lifecycle lock spans the lookup, catalog write, stock
        // write and receipt. The group's savepoint rolls the reference back
        // if its addition fails. Only another addition in this same plan can
        // supply an exact reference that was absent when the plan was frozen.
        const catalog = new Catalog(new PostgresCatalogStore(this.pool).forClient(client, actor));
        const { productName, ...input } = action.input;
        const products = await catalog.list(actor, householdId, '');
        if (!products) return { status: 'rejected', reason: 'unavailable' };
        const reference = { kind: 'NAME' as const, value: productName };
        const matches = matchingProducts(products, reference);
        if (matches.length > 1 || (matches[0] && !newProductIds.has(matches[0].id))) {
          return { status: 'rejected', reason: 'conflict' };
        }
        if (!matches.length) {
          // A shorter or longer name already created by this plan was also
          // explicitly requested. It must not invalidate another distinct
          // name. Full-name variants and matches outside this plan still conflict.
          const priorProducts = products.filter(({ id }) => !newProductIds.has(id));
          const planProducts = products.filter(({ id }) => newProductIds.has(id));
          if (plausibleProducts(priorProducts, reference).length || plausibleProducts(planProducts, reference, 'FULL_NAME').length) {
            return { status: 'rejected', reason: 'conflict' };
          }
        }
        const product = matches[0] ?? await catalog.create(actor, householdId, productName);
        if (!product) return { status: 'rejected', reason: 'unavailable' };
        result = await this.applyAddition(inventory, actor, householdId, commandId, { ...input, productId: product.id });
        if (result.status === 'created') newProductIds.add(product.id);
        break;
      }
      case 'CHANGE':
        result = await inventory.change(actor, householdId, commandId, action.input);
        break;
      case 'CORRECT': {
        // Claim checked the original version. A successful command in this lot's
        // savepoint can advance it before correcting another position.
        const { rows: [lot] } = await client.query<{ id: string; version: number }>(`
          SELECT lot.id, lot.version FROM app.stock_position p
          JOIN app.stock_lot lot ON (lot.household_id, lot.id) = (p.household_id, p.lot_id)
          WHERE (p.household_id, p.id) = ($1, $2)
        `, [householdId, action.input.positionId]);
        if (!lot) return { status: 'rejected', reason: 'unavailable' };
        if (lot.id !== lotId || expectedVersions[lot.id]?.version !== action.input.expectedVersion) throw new RollbackPending('conflict');
        result = await inventory.correct(actor, householdId, commandId, { ...action.input, expectedVersion: lot.version });
        break;
      }
      case 'UNDO':
        result = await inventory.undo(actor, householdId, commandId, action.movementId);
        break;
    }
    if (result.status === 'created') return { status: 'created', stock: { lotId: result.stock.lotId } };
    if (result.status === 'applied') return { status: 'applied' };
    return { status: 'rejected', reason: result.status };
  }

  private async applyAddition(inventory: Inventory, actor: string, householdId: string, commandId: string,
    { packaging, ...input }: Omit<AddStock, 'quantity'> & { quantity: unknown; packaging?: SplitPackaging & { quantities: string[] } },
  ) {
    const added = await inventory.add(actor, householdId, commandId, input);
    if (added.status !== 'created' || !packaging) return added;
    const { quantities, ...allocation } = packaging;
    // The pending command is a UUIDv4. Its UUIDv8 counterpart is a distinct,
    // stable command for the split in the same savepoint.
    const splitId = commandId.slice(0, 14) + '8' + commandId.slice(15);
    const { positionId, freezerId: sourceFreezerId, locationId: sourceLocationId } = added.stock;
    const result = await inventory.split(actor, householdId, splitId, {
      positionId, sourceFreezerId, sourceLocationId, quantities, packaging: allocation, additionCommandId: commandId,
    });
    return result.status === 'applied' ? added : { status: result.status };
  }
}
