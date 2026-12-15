import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { lockActiveSession } from '../../auth/infrastructure/active-session.js';
import type { ContainerType } from '../../inventory/domain/stock.js';
import { AssistantUnavailable } from '../application/assistant.js';
import type { AssistantClarification, AssistantMutationRun, AssistantMutations } from '../application/assistant.js';
import type { AssistantInteraction } from '../application/run-events.js';
import { isVerifiedProductName, possiblySameProduct, referenceKind } from '../application/explicit-intent.js';
import type { ExplicitInventoryIntent, InventoryReference } from '../application/explicit-intent.js';
import { recordedHistoricalAmount } from '../application/historical-correction.js';
import type { LocationInventory } from '../application/location-inventory.js';
import { planLocationInventory } from '../application/plan-location-inventory.js';
import { acceptsClarification, contradictsCatalogProducts, matchesStockReferences, matchingProducts, planRemainingStockActions, planStockActions, positionLabel } from '../application/plan-stock-action.js';
import type { ClarificationField, PlannedStockResult, ResolvedIntent, StockSnapshot } from '../application/plan-stock-action.js';
import { checkStockBeforeRepeating } from '../application/request-guidance.js';
import { isStorageHabit, storageContextHint } from '../application/storage-habits.js';
import type { StorageHabitProposal } from '../application/storage-habits.js';
import { actionSignature, clarificationProgressSchema, readClarification, saveClarification } from './postgres-assistant-clarifications.js';
import type { Clarification, ClarificationProgress } from './postgres-assistant-clarifications.js';
import { PostgresAssistantInventory } from './postgres-assistant-inventory.js';
import { PostgresAssistantRecovery } from './postgres-assistant-recovery.js';
import { pendingActionDraftSchema, PostgresPendingActions, RollbackPending, stockRevisionsSchema } from './postgres-pending-actions.js';
import type { LotRevision, PendingActionOutcome } from './postgres-pending-actions.js';

const conflict = `Un conflit a empêché le traitement. La modification demandée n’a pas été appliquée lors de cette tentative. ${checkStockBeforeRepeating}`;
const awaitingClarification = 'En attente de précision.';
const questionLabels: Record<ClarificationField, string> = {
  source: 'Quel emplacement ou quelle position désignes-tu ?',
  packagingSource: 'Quel lot ou contenant est concerné ? Indique son emplacement exact ou son identifiant s’il est déjà dans l’inventaire. Si l’action concerne un nouveau contenant, abandonne les actions restantes, enregistre l’ajout seul, puis désigne le contenant utilisé.',
  destination: 'Vers quel emplacement ?',
  containerDestination: 'Dans quels emplacements les contenants sont-ils rangés ? Indique chaque emplacement exact ou son identifiant.',
  product: 'Quel produit désignes-tu ?',
  movementId: 'Quel mouvement de l’historique veux-tu annuler ?',
  unit: 'Quelle unité pour cette quantité ?',
  basis: 'Cette fraction porte-t-elle sur la quantité initiale ou sur le restant ?',
  scope: 'As-tu déplacé toute cette position de stock ?',
  moveAmount: 'La quantité indiquée ne peut pas être vérifiée pour ce déplacement. Utilise l’inventaire manuel.',
  historyConflict: 'Les mouvements enregistrés ou la quantité disponible empêchent de calculer la rectification. Consulte l’historique et vérifie le stock dans l’inventaire.',
};

function amountLabel(amount: Extract<ExplicitInventoryIntent, { amount: unknown }>['amount']) {
  if (amount === null) return 'absent du stock';
  if (amount.kind === 'UNKNOWN') return 'quantité inconnue';
  if (amount.kind === 'MISSING_UNIT') return `${amount.value} (unité à préciser)`;
  if (amount.kind === 'ALL') return 'tout le restant';
  if (amount.kind === 'MISSING_BASIS') return `${amount.numerator}/${amount.denominator} (base à préciser)`;
  if (amount.kind === 'FRACTION') return `${amount.numerator}/${amount.denominator} ${amount.basis === 'INITIAL' ? 'de la quantité initiale' : 'du restant'}`;
  return `${amount.kind === 'ESTIMATED' ? 'environ ' : ''}${amount.value} ${amount.unit}`;
}

function referenceLabel(reference: InventoryReference) {
  if (typeof reference === 'string') return reference;
  return reference.kind === 'NAME' ? `« ${reference.value} »` : reference.value;
}

const containerLabels: Record<ContainerType, [string, string]> = {
  box: ['boîte', 'boîtes'], bag: ['sachet', 'sachets'], jar: ['bocal', 'bocaux'], packet: ['paquet', 'paquets'],
  container: ['contenant', 'contenants'], tray: ['barquette', 'barquettes'], pot: ['pot', 'pots'],
};

function describePackaging(intent: Extract<ExplicitInventoryIntent, { operation: 'ADD' }>) {
  if (!intent.packaging) return '';
  const { type, containers } = intent.packaging;
  const allocations = new Map<string, number>();
  const unit = 'unit' in intent.amount ? intent.amount.unit : '';
  const estimate = intent.amount.kind === 'ESTIMATED' ? 'environ ' : '';
  for (const { value, destination = intent.destination } of containers) {
    const allocation = `${estimate}${value} ${unit}${destination ? ` dans ${referenceLabel(destination)}` : ''}`.trim();
    allocations.set(allocation, (allocations.get(allocation) ?? 0) + 1);
  }
  const details = [...allocations].map(([allocation, count]) => `${count} × ${allocation}`).join(', ');
  const count = containers.length;
  const displayed = details.length > 2000 ? `${details.slice(0, 1999)}…` : details;
  return ` dans ${count} ${containerLabels[type][count === 1 ? 0 : 1]} (${displayed})`;
}

function describeIntent(intent: ExplicitInventoryIntent) {
  const product = 'product' in intent ? referenceLabel(intent.product) : undefined;
  const source = 'source' in intent && intent.source ? referenceLabel(intent.source) : undefined;
  const destination = 'destination' in intent && intent.destination ? referenceLabel(intent.destination) : undefined;
  switch (intent.operation) {
    case 'UNDO': return intent.movementId ? `annuler le mouvement ${intent.movementId}`
      : intent.selection ? `annuler un mouvement de ${referenceLabel(intent.selection.product)}` : 'annuler une opération';
    case 'MOVE': return `déplacer ${intent.unverifiedAmount ? `${intent.unverifiedAmount} de ` : ''}${product} de ${source} vers ${destination}`;
    case 'ADD': return `ajouter ${product}${intent.packaging ? describePackaging(intent) : destination ? ` dans ${destination}` : ''} (${amountLabel(intent.amount)})`;
    case 'CORRECT': return `corriger ${product} (${amountLabel(intent.amount)})${source ? ` dans ${source}` : ''}`;
    case 'HISTORICAL_CORRECTION': return intent.recorded
      ? `rectifier ${product} de ${amountLabel(intent.recorded)} à ${amountLabel(intent.replacement)}`
      : `rectifier la consommation de ${product} à ${amountLabel(intent.replacement)}`;
    case 'CONSUME':
    case 'DISCARD':
      return `${intent.operation === 'DISCARD' ? 'jeter' : 'consommer'} ${amountLabel(intent.amount)} de ${product}${source ? ` dans ${source}` : ''}`;
  }
}

function describeReady({ action, intent, movement }: ResolvedIntent, snapshot: StockSnapshot) {
  if (action.type === 'UNDO' && movement) {
    const name = snapshot.products.find(({ id }) => id === movement.productId)?.name ?? 'Produit indisponible';
    const restored = describeMovementState(movement.before, snapshot);
    const outcome = movement.children.length ? movement.operation === 'ADD'
      ? `retirer les ${movement.children.length} contenants de cet ajout`
      : `regrouper ${movement.children.length} contenants et rétablir ${restored}`
      : `${describeMovementState(movement.after, snapshot)} → ${restored}`;
    return `annuler le mouvement ${movement.id} de ${name} (${movement.occurredAt}) : ${outcome}`;
  }
  if (action.type === 'CHANGE' || action.type === 'CORRECT') {
    const position = snapshot.stock.find(({ positionId }) => positionId === action.input.positionId);
    const path = position && positionLabel(position);
    if (action.type === 'CORRECT' && position) {
      const name = snapshot.products.find(({ id }) => id === position.productId)?.name ?? 'Produit indisponible';
      const balance = `${name}${path ? ` dans ${path}` : ''}, stock actuel : ${amountLabel(position.quantity)} → ${amountLabel(action.input.quantity)}`;
      if (movement && intent.operation === 'HISTORICAL_CORRECTION') {
        const recorded = recordedHistoricalAmount(movement, intent);
        return `${describeIntent({ ...intent, recorded })} (mouvement ${movement.id}, ${movement.occurredAt}). ${balance}`;
      }
      return `corriger ${balance}`;
    }
    if (path && 'source' in intent) return describeIntent({ ...intent, source: path });
    if (path && (intent.operation === 'CONSUME' || intent.operation === 'DISCARD' || intent.operation === 'CORRECT')) {
      return describeIntent({ ...intent, source: path });
    }
  }
  return describeIntent(intent);
}

function describeMovementState(state: StockSnapshot['history'][number]['before'], snapshot: StockSnapshot) {
  if (!state) return 'position absente';
  const freezer = snapshot.freezers.find(({ id }) => id === state.freezerId);
  const location = freezer?.locations.find(({ id }) => id === state.locationId);
  return `${amountLabel(state.quantity)} dans ${location && freezer ? `${freezer.name} › ${location.name}` : `l’emplacement ${state.locationId}`}`;
}

function descriptionsFor(actions: readonly ResolvedIntent[], snapshot: StockSnapshot) {
  return actions.map((action) => describeReady(action, snapshot));
}

function formatOutcomes(results: readonly PendingActionOutcome[], descriptions: readonly string[]) {
  const succeeded = results.flatMap((result, index) => result.status === 'rejected' ? [] : [descriptions[index]]);
  const rejected = results.flatMap((result, index) => result.status !== 'rejected' ? [] : [
    `${descriptions[index]} — ${result.reason === 'dependent' ? 'une action liée a échoué' : result.reason === 'unavailable'
      ? 'référence indisponible' : 'conflit ou quantité incompatible'}`,
  ]);
  return [succeeded.length ? `${rejected.length ? '' : 'La modification du stock a été enregistrée. '}Enregistré : ${succeeded.join(' ; ')}.` : '',
    rejected.length ? `Non appliqué : ${rejected.join(' ; ')}. ${checkStockBeforeRepeating}` : ''].filter(Boolean).join('\n');
}

function confirmationPrompt(actionId: string, description?: string) {
  const request = description ? `Confirme cette opération dans les cinq minutes : ${description}\n` : '';
  return `${request}Écris « confirme ${actionId} » pour continuer, ou « annule action ${actionId} » pour refuser.`;
}

function formatRejectedMoves(rejected: z.output<typeof rejectedMoves>) {
  if (!rejected?.length) return '';
  const descriptions = rejected.map(({ slot, description }) => `action ${slot} — ${description}`).join(' ; ');
  return `Non appliqué : ${descriptions}. La quantité indiquée n’a pas pu être vérifiée pour un déplacement complet. Utilise l’inventaire manuel.`;
}

function describeQuestion({ field, choices }: { field: ClarificationField; choices: readonly string[] }) {
  const options = choices.slice(0, 3).map((choice) => choice.slice(0, 250)).join(' ; ');
  return `${questionLabels[field]}${options ? ` Choix : ${options}.` : ''}`;
}

function clarificationQuestions(progress: ClarificationProgress) {
  return progress.remaining.flatMap(({ slot, intent, issue, references }) => issue
    ? [{ slot, question: `Action ${slot} — ${describeIntent(intent)}. ${intent.operation === 'HISTORICAL_CORRECTION' && issue.field === 'movementId'
      ? describeQuestion(issue).replace('veux-tu annuler', 'veux-tu rectifier') : describeQuestion(issue)}`,
      quoteProduct: issue.field === 'product' && intent.operation === 'ADD'
        && !isVerifiedProductName(intent.productNameEvidence) && references?.absentProductName !== undefined,
      historicalMovement: intent.operation === 'HISTORICAL_CORRECTION' && issue.field === 'movementId',
      destinationOnly: issue.field === 'destination' && intent.operation === 'ADD' && intent.allowPrivateProductCreation === true }] : []).slice(0, 5);
}

function clarificationPrompt(id: string, progress: ClarificationProgress) {
  const lines = clarificationQuestions(progress).map(({ slot, question, destinationOnly, quoteProduct, historicalMovement }) => `${question}\n`
    + `Écris « précise ${id} ${slot} : »${destinationOnly ? ' puis indique le nom de l’emplacement entre guillemets français ou son identifiant.'
      : quoteProduct ? ' suivi de cette seule action, avec le nom exact du produit entre guillemets français.'
        : historicalMovement ? ' puis reformule la rectification en ajoutant « pour le mouvement » suivi de son identifiant.'
        : ' suivi de cette seule action, avec la référence précisée.'}`);
  return [awaitingClarification, ...lines, `Pour abandonner les actions restantes, écris « annule action ${id} ».`].join('\n');
}

function recordedActions(progress: ClarificationProgress) {
  const total = progress.applied.length;
  return total ? `${total} action${total === 1 ? ' a déjà été enregistrée' : 's ont déjà été enregistrées'}.\n` : '';
}

function activePrompt({ id, progress, hasAmbiguousStoredReferences }: Clarification) {
  if (hasAmbiguousStoredReferences) {
    return `${recordedActions(progress)}Écris « annule action ${id} », puis reformule les actions restantes avec leurs références exactes.`;
  }
  return `${recordedActions(progress)}${progress.pendingActionId
    ? confirmationPrompt(progress.pendingActionId, progress.pendingDescription) : clarificationPrompt(id, progress)}`;
}

type EffectResult = string | { answer: string; interaction: AssistantInteraction };

function confirmationResult(answer: string, actionId: string, description?: string, notice?: string): EffectResult {
  const message = [notice, 'Cette opération est en attente de confirmation. Confirme-la dans les cinq minutes.', description].filter(Boolean).join('\n');
  return { answer, interaction: { type: 'confirmation', payload: { actionId, message } } };
}

function clarificationResult(answer: string, clarificationId: string, progress: ClarificationProgress,
  notice?: string, hasAmbiguousStoredReferences = false): EffectResult {
  const questions = hasAmbiguousStoredReferences ? [] : clarificationQuestions(progress);
  const prompt = hasAmbiguousStoredReferences
    ? 'Annule les actions restantes, puis reformule-les avec leurs références exactes.'
    : 'Précise les références des actions restantes.';
  const message = [notice?.trim(), awaitingClarification, ...(questions.length ? questions.map(({ question }) => question) : [prompt])]
    .filter(Boolean).join('\n');
  return { answer, interaction: { type: 'clarification', payload: { clarificationId, slots: questions.map(({ slot }) => slot), message } } };
}

function answerText(result: EffectResult) {
  return typeof result === 'string' ? result : result.answer;
}

function ignoredStatementsNotice(result: EffectResult, ignoredStatements?: true): EffectResult {
  if (!ignoredStatements) return result;
  const notice = 'Les actions niées ou envisagées restent hors de l’inventaire.';
  const answer = `${answerText(result)}\n${notice}`;
  if (typeof result === 'string') return answer;
  result.interaction.payload.message += `\n${notice}`;
  return { answer, interaction: result.interaction };
}

type Scope = { client: PoolClient; actor: string; householdId: string; conversationId: string; sessionId: string; assertRun: () => Promise<void> };

const uuid = z.uuid();
const preferenceActionId = uuid.refine((id) => id[14] === '8');
const storedHabit = z.object({ scope: z.enum(['PERSONAL', 'HOUSEHOLD']), value: z.string() });
const habitDecisions = {
  CONFIRMED: 'L’habitude a été enregistrée.',
  REJECTED: 'Proposition refusée.',
  EXPIRED: 'Cette proposition d’habitude a expiré.',
  UNAVAILABLE: 'Cette proposition d’habitude est indisponible.',
};

function newPreferenceActionId() {
  // Use RFC 9562 custom UUIDs to route existing confirmation buttons without
  // ever trying a preference decision against the stock action store.
  const id = randomUUID();
  return `${id.slice(0, 14)}8${id.slice(15)}`;
}

const clarificationBindingSchema = z.strictObject({ id: uuid, revision: z.number().int().positive() });
const clarificationDraftSchema = clarificationBindingSchema.extend({
  revision: z.number().int().nonnegative(),
  progress: clarificationProgressSchema,
});
const current = clarificationBindingSchema.nullable();
const ignoredStatements = z.literal(true).optional();
const rejectedMoves = z.array(z.strictObject({
  slot: z.number().int().min(1).max(50), description: z.string().min(1),
})).max(50).optional();
const effectSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('REPLY'), answer: z.string().min(1), clarification: z.literal(true).optional() }),
  z.strictObject({ type: z.literal('REMIND'), current: clarificationBindingSchema, notice: z.string() }),
  z.strictObject({
    type: z.literal('CLARIFY'), current, draft: clarificationDraftSchema, revisions: stockRevisionsSchema, ignoredStatements, rejected: rejectedMoves,
    feedback: z.literal(questionLabels.historyConflict).optional(),
  }),
  z.strictObject({
    type: z.literal('STOCK'), current, mode: z.enum(['PREPARE', 'APPLY']),
    pending: pendingActionDraftSchema, slots: z.array(z.number().int().min(1).max(50)).min(1).max(50),
    clarification: clarificationDraftSchema.nullable(), revisions: stockRevisionsSchema, ignoredStatements, rejected: rejectedMoves,
  }),
  z.strictObject({ type: z.literal('CONFIRM'), current, actionId: uuid }),
  z.strictObject({ type: z.literal('CANCEL'), current, actionId: uuid }),
  z.strictObject({ type: z.literal('PREFERENCE_PROPOSAL'), actionId: preferenceActionId, habit: storedHabit.extend({
    kind: z.literal('HABIT'), value: z.string().refine(isStorageHabit), provenance: z.enum(['DECLARED', 'INFERRED']),
  }).strict().refine(({ scope, provenance }) => scope === 'PERSONAL' || provenance === 'DECLARED') }),
  z.strictObject({ type: z.literal('PREFERENCE_DECISION'), actionId: preferenceActionId, accepted: z.boolean() }),
]);
const recoveryPlanSchema = z.strictObject({ version: z.literal(1), effect: effectSchema });
type Effect = z.output<typeof effectSchema>;

const reply = (answer: string): Effect => ({ type: 'REPLY', answer });
const remind = ({ id, revision }: Clarification, notice = ''): Effect => ({ type: 'REMIND', current: { id, revision }, notice });
const bind = (value: Clarification | null) => value && { id: value.id, revision: value.revision };

function assertDeadline(run: AssistantMutationRun) {
  if (run.signal.aborted || !Number.isFinite(run.deadline) || performance.now() >= run.deadline) {
    throw new RollbackPending('unavailable');
  }
}

export class PostgresAssistantMutations implements AssistantMutations {
  private readonly reads: PostgresAssistantInventory;
  private readonly pending: PostgresPendingActions;
  private readonly recovery: PostgresAssistantRecovery;
  constructor(pool: Pool) {
    this.reads = new PostgresAssistantInventory(pool);
    this.pending = new PostgresPendingActions(pool);
    this.recovery = new PostgresAssistantRecovery(pool);
  }

  private async inScope<T>(
    actor: string, householdId: string, sessionId: string, run: AssistantMutationRun, work: (scope: Scope) => Promise<T>,
  ) {
    const conversationId = run?.conversationId;
    if (!conversationId) throw new AssistantUnavailable();
    return this.pending.withActionScope(actor, householdId, sessionId, run.deadline, async (client) => {
      const assertRun = async () => {
        assertDeadline(run);
        // Claim, release and deletion all take the household lock held by this transaction.
        const { rowCount } = await client.query(`
          SELECT 1 FROM app.assistant_conversation
          WHERE (household_id, user_id, id, run_id) = ($1, $2, $3, $4)
            AND lease_expires_at > pg_catalog.clock_timestamp()
        `, [householdId, actor, run.conversationId, run.runId]);
        if (rowCount !== 1) throw new RollbackPending('unavailable');
        assertDeadline(run);
      };
      await assertRun();
      const answer = await work({ client, actor, householdId, conversationId, sessionId, assertRun });
      await assertRun();
      if (!await lockActiveSession(client, actor, sessionId)) throw new RollbackPending('unavailable');
      assertDeadline(run);
      return answer;
    });
  }

  private async execute(
    actor: string, householdId: string, sessionId: string, run: AssistantMutationRun, draft?: (scope: Scope) => Promise<Effect>,
  ): Promise<string> {
    const recovery = run.recovery;
    const inScope = <T>(work: (scope: Scope) => Promise<T>) => this.inScope(actor, householdId, sessionId, run, work);
    const answer = (result: string | { status: 'unavailable' | 'conflict' }) => {
      if (typeof result === 'string') return result;
      if (result.status === 'unavailable') throw new AssistantUnavailable();
      return conflict;
    };
    if (!recovery) {
      if (!draft) throw new AssistantUnavailable();
      return answer(await inScope(async (scope) => answerText(await this.applyEffect(scope, await draft(scope)))));
    }
    if (recovery.actor !== actor || recovery.householdId !== householdId || recovery.sessionId !== sessionId
      || recovery.conversationId !== run.conversationId || recovery.runId !== run.runId) throw new AssistantUnavailable();

    // The first transaction freezes the complete plan and leaves stock and clarification untouched.
    const prepared = await inScope(async (scope) => {
      const { client } = scope;
      const journal = await this.recovery.readInTransaction(client, recovery);
      if (!journal) throw new RollbackPending('conflict');
      if (journal.receipt !== null || journal.plan !== null) return journal;
      if (!draft) throw new RollbackPending('unavailable');
      const plan = recoveryPlanSchema.safeParse({ version: 1, effect: await draft(scope) });
      if (!plan.success) throw new RollbackPending('conflict');
      const saved = await this.recovery.prepareInTransaction(client, recovery, plan.data);
      if (!saved) throw new RollbackPending('unavailable');
      return saved;
    });
    if ('status' in prepared) return answer(prepared);
    if (prepared.receipt !== null) return prepared.receipt;

    // The second transaction validates the frozen state, then commits the effect and receipt together.
    const result = await inScope(async (scope) => {
      const { client } = scope;
      const journal = await this.recovery.readInTransaction(client, recovery);
      if (!journal) throw new RollbackPending('conflict');
      if (journal.receipt !== null) return journal.receipt;
      const plan = recoveryPlanSchema.safeParse(journal.plan?.value);
      if (!plan.success) throw new RollbackPending('conflict');
      const result = await this.applyEffect(scope, plan.data.effect);
      const receipt = answerText(result);
      if (!await this.recovery.receiptInTransaction(client, recovery, receipt)) throw new RollbackPending('unavailable');
      if (run.streaming && typeof result !== 'string'
        && !await this.recovery.appendInTransaction(client, recovery, [result.interaction])) throw new RollbackPending('unavailable');
      return receipt;
    });
    if (typeof result === 'string' || result.status === 'unavailable') return answer(result);

    // If execution required rolling back, record its refusal in a fresh transaction.
    return answer(await inScope(async ({ client }) => {
      const journal = await this.recovery.readInTransaction(client, recovery);
      if (!journal) return conflict;
      if (journal.receipt !== null) return journal.receipt;
      if (!await this.recovery.receiptInTransaction(client, recovery, conflict)) throw new RollbackPending('unavailable');
      return conflict;
    }));
  }

  resume(actor: string, householdId: string, sessionId: string, run: AssistantMutationRun) {
    return this.execute(actor, householdId, sessionId, run);
  }

  private async snapshot({ client, actor, householdId }: Scope) {
    const snapshot = await this.reads.snapshot(actor, householdId, client);
    if (!snapshot) throw new RollbackPending('unavailable');
    return snapshot;
  }

  reconcileLocation(actor: string, householdId: string, sessionId: string, observation: LocationInventory, run: AssistantMutationRun) {
    return this.execute(actor, householdId, sessionId, run, async ({ client }) => {
      const current = await readClarification(client, householdId);
      if (current) return remind(current);
      const snapshot = await this.reads.snapshot(actor, householdId, client, { history: false });
      if (!snapshot) throw new RollbackPending('unavailable');
      const preview = planLocationInventory(observation, snapshot);
      if (preview.kind === 'CLARIFICATION') return { type: 'REPLY', answer: preview.message, clarification: true };
      if (!preview.changes.length) return reply(preview.message);

      const pending = await this.pending.draftLocationInventory(client, householdId, observation, preview);
      return {
        type: 'STOCK', current: null, mode: 'PREPARE', pending,
        slots: preview.changes.map((_, index) => index + 1), clarification: null, revisions: pending.expectedVersions,
      };
    });
  }

  async perform(actor: string, householdId: string, sessionId: string, intents: readonly ExplicitInventoryIntent[], run: AssistantMutationRun) {
    return this.execute(actor, householdId, sessionId, run, async (scope) => {
      const current = await readClarification(scope.client, householdId);
      if (current) return remind(current);
      const snapshot = await this.snapshot(scope);
      if (run.negatedProducts?.length && contradictsCatalogProducts(intents, run.negatedProducts, snapshot.products)) {
        return reply('Le message décrit des actions contradictoires pour le même produit. Quels produits as-tu effectivement rangés ? Reformule le récit complet.');
      }
      const effect = await this.draftEffect(scope, planStockActions(intents, snapshot), snapshot, null);
      return run.ignoredStatements && (effect.type === 'CLARIFY' || effect.type === 'STOCK') ? { ...effect, ignoredStatements: true } : effect;
    });
  }

  async propose(actor: string, householdId: string, sessionId: string, intent: ExplicitInventoryIntent, run: AssistantMutationRun) {
    return this.execute(actor, householdId, sessionId, run, async (scope) => {
      const current = await readClarification(scope.client, householdId);
      if (current) return remind(current);
      const snapshot = await this.snapshot(scope);
      const plan = planStockActions([intent], snapshot);
      if (plan.status !== 'ready') {
        if (plan.rejected?.length) return this.draftEffect(scope, plan, snapshot, null);
        const questions = plan.remaining.flatMap(({ issue }) => issue ? [describeQuestion(issue)] : []);
        return reply([...questions, 'Reformule la demande complète avec cette précision.'].join('\n'));
      }
      return this.draftEffect(scope, { ...plan, requiresConfirmation: true }, snapshot, null);
    });
  }

  async proposeHabit(actor: string, householdId: string, sessionId: string, preference: StorageHabitProposal, run: AssistantMutationRun) {
    const { scope, kind, value, provenance } = preference;
    if (!isStorageHabit(value) || (provenance === 'INFERRED' && scope !== 'PERSONAL')) {
      throw new AssistantUnavailable();
    }
    return this.execute(actor, householdId, sessionId, run, async () => ({
      type: 'PREFERENCE_PROPOSAL', actionId: newPreferenceActionId(), habit: { scope, kind, value, provenance },
    }));
  }

  async readHabits(actor: string, householdId: string, sessionId: string, run: AssistantMutationRun) {
    const result = await this.inScope(actor, householdId, sessionId, run, async ({ client }) => {
      const { rows } = await client.query<{ result: unknown }>('SELECT app.list_preferences($1) AS result', [householdId]);
      const habits = z.array(storedHabit).nullable().parse(rows[0]?.result);
      if (!habits) throw new RollbackPending('unavailable');
      return habits.flatMap(({ scope, value }) => {
        const hint = storageContextHint(value);
        return hint === null ? [] : [{ scope, value: hint }];
      }).slice(0, 4);
    });
    if (!Array.isArray(result)) throw new AssistantUnavailable();
    return result;
  }

  async clarify(
    actor: string, householdId: string, sessionId: string, clarificationId: string, slot: number,
    response: AssistantClarification, run: AssistantMutationRun,
  ) {
    return this.execute(actor, householdId, sessionId, run, async (scope) => {
      const current = await readClarification(scope.client, householdId, clarificationId);
      if (!current || current.state !== 'OPEN') return reply('Cette clarification n’est plus disponible.');
      if (current.hasAmbiguousStoredReferences) return remind(current);
      const target = current.progress.remaining.find((entry) => entry.slot === slot);
      let answer = 'wholePosition' in response
        ? target?.intent.operation === 'MOVE' && target.issue?.field === 'scope' && target.intent.requiresWholePosition
          ? { ...target.intent, requiresWholePosition: undefined } : undefined
        : 'destination' in response
        ? target?.intent.operation === 'ADD' && target.intent.allowPrivateProductCreation && target.issue?.field === 'destination'
          ? { ...target.intent, destination: response.destination } : undefined
        : response.length === 1 ? response[0] : undefined;
      if (target?.intent.operation === 'UNDO' && target.issue?.field === 'movementId' && answer?.operation === 'UNDO'
        && !answer.selection && answer.movementId) answer = { ...answer, selection: target.intent.selection };
      if (!target?.issue || !answer || !acceptsClarification(target.intent, target.issue.field, answer)) {
        return remind(current, 'La précision doit porter sur une seule référence de l’action demandée.');
      }

      const snapshot = await this.snapshot(scope);
      // Only a completed fact that was already eligible for private creation
      // can retain that authority while clarifying its product. A verified
      // name can settle a spelling variant. An unverified name needs a literal.
      const absent = target.references?.absentProductName;
      const originalNameEvidence = target.intent.operation === 'ADD' ? target.intent.productNameEvidence : undefined;
      const namesAbsentProduct = absent !== undefined && answer.operation === 'ADD' && referenceKind(answer.product) === 'NAME'
        && (!isVerifiedProductName(originalNameEvidence)
          ? answer.productNameEvidence === 'QUOTED'
          : isVerifiedProductName(answer.productNameEvidence) && possiblySameProduct({ kind: 'NAME', value: absent }, answer.product, 'FULL_NAME'));
      if (target.issue.field === 'product' && absent !== undefined && answer.operation === 'ADD' && !namesAbsentProduct
        && matchingProducts(snapshot.products, answer.product).length === 0) {
        return remind(current, 'Précise le nom exact du produit pour cette action.');
      }
      const clarified = answer.operation === 'ADD' ? { ...answer,
        allowPrivateProductCreation: target.intent.operation === 'ADD' && (target.issue.field !== 'product' || namesAbsentProduct)
          ? target.intent.allowPrivateProductCreation : undefined,
        productNameEvidence: target.issue.field === 'product' ? answer.productNameEvidence : originalNameEvidence,
      } : answer;
      const remaining = current.progress.remaining.map((entry) => entry.slot === slot ? { ...entry, intent: clarified } : entry);
      const revisions = await this.verifyBindings(scope, current.progress, remaining, snapshot);
      const plan = planRemainingStockActions(remaining, snapshot, current.progress.applied.map(({ lotId }) => lotId));
      return this.draftEffect(scope, plan, snapshot, current, revisions);
    });
  }

  private async verifyBindings(
    { client, householdId }: Scope, progress: ClarificationProgress,
    revised: ClarificationProgress['remaining'], snapshot: StockSnapshot,
  ) {
    const boundLots = new Map<string, { version: number; equivalenceVersion: string }>();
    const bindLot = (id: string, revision: { version: number; equivalenceVersion: string }) => {
      const existing = boundLots.get(id);
      if (existing && (existing.version !== revision.version || existing.equivalenceVersion !== revision.equivalenceVersion)) {
        throw new RollbackPending('conflict');
      }
      boundLots.set(id, { version: revision.version, equivalenceVersion: revision.equivalenceVersion });
    };
    for (const { binding, references, sourceEquivalenceVersion, ...entry } of progress.remaining) {
      const updated = revised.find(({ slot }) => slot === entry.slot);
      if (!updated || (references && !matchesStockReferences(references, updated.intent, snapshot))) throw new RollbackPending('conflict');
      if (references?.source && sourceEquivalenceVersion) {
        bindLot(references.source.lotId, { version: references.source.version, equivalenceVersion: sourceEquivalenceVersion });
      }
      if (!binding) continue;
      const plan = planRemainingStockActions([entry], snapshot, []);
      if (plan.status !== 'ready' || actionSignature(plan.ready[0]) !== binding.signature) throw new RollbackPending('conflict');
      if (binding.lot) bindLot(binding.lot.id, binding.lot);
    }
    const revisions = Object.fromEntries(boundLots);
    await this.pending.requireRevisions(client, householdId, revisions);
    return revisions;
  }

  private async remainingProgress({ client, householdId }: Scope, plan: PlannedStockResult, previous: ClarificationProgress['remaining']) {
    const versions = Object.fromEntries(plan.remaining.flatMap(({ binding, references }) => [
      ...(binding?.revision ? [[binding.revision.lotId, binding.revision.version]] : []),
      ...(references?.source ? [[references.source.lotId, references.source.version]] : []),
    ]));
    const revisions = await this.pending.revisions(client, householdId, { lots: Object.keys(versions), versions });
    const remaining = plan.remaining.map(({ slot, intent, issue, binding, references }): ClarificationProgress['remaining'][number] => {
      const prior = previous.find((entry) => entry.slot === slot);
      const existing = prior?.binding;
      // Resolving an earlier packaged addition can introduce other positions
      // into a source selection that was unique when its binding was saved.
      if (existing && issue?.field !== 'packagingSource') return { slot, intent, binding: existing };
      if (!binding) {
        const retained = { ...references, ...prior?.references };
        if (references?.containerDestinations) {
          retained.containerDestinations = references.containerDestinations.map((location, index) =>
            prior?.references?.containerDestinations?.[index] ?? location);
        }
        if (references?.absentProductName !== undefined) retained.absentProductName = references.absentProductName;
        else delete retained.absentProductName;
        // A unit answer preserves the named location. If that location does
        // not hold the product, the next answer must be able to select a source.
        if (prior?.issue?.field === 'unit' && issue?.field === 'source' && !references?.sourceLocation) {
          delete retained.sourceLocation;
        }
        const source = retained.source;
        return { slot, intent, issue: issue && { ...issue, choices: [...issue.choices] },
          references: Object.keys(retained).length ? retained : undefined,
          sourceEquivalenceVersion: source ? prior?.sourceEquivalenceVersion ?? revisions[source.lotId]?.equivalenceVersion : undefined };
      }
      const lotId = binding.revision?.lotId;
      return { slot, intent, binding: { signature: actionSignature(binding), lot: lotId ? { id: lotId, ...revisions[lotId] } : undefined } };
    });
    return { remaining, revisions };
  }

  private async draftEffect(
    scope: Scope, plan: PlannedStockResult, snapshot: StockSnapshot, existing: Clarification | null, bound: Record<string, LotRevision> = {},
  ): Promise<Effect> {
    const { client, householdId } = scope;
    if (plan.status === 'clarification' && plan.remaining.length === 1 && plan.remaining[0].issue?.field === 'historyConflict') {
      const answer = questionLabels.historyConflict;
      return existing ? { type: 'CLARIFY', current: bind(existing), draft: {
        id: existing.id, revision: existing.revision, progress: { applied: existing.progress.applied, remaining: [] },
      }, revisions: bound, feedback: answer } : reply(answer);
    }
    const { remaining, revisions } = await this.remainingProgress(scope, plan, existing?.progress.remaining ?? []);
    const draft = { id: existing?.id ?? randomUUID(), revision: existing?.revision ?? 0,
      progress: { applied: existing?.progress.applied ?? [], remaining } };
    const expected = { ...revisions, ...bound };
    const rejected = plan.rejected?.map(({ slot, intent }) => ({ slot, description: describeIntent(intent) }));
    if (plan.status === 'clarification') {
      if (remaining.length || (existing && rejected?.length)) {
        return { type: 'CLARIFY', current: bind(existing), draft, revisions: expected, rejected };
      }
      return reply(formatRejectedMoves(rejected) || 'Précise le produit ou son emplacement.');
    }
    const pending = await this.pending.draft(client, householdId, plan, descriptionsFor(plan.ready, snapshot));
    // A brand new request only creates clarification progress when an action
    // was applied and there are remaining questions for the same request.
    const clarification = existing || (plan.status === 'partial' && !plan.requiresConfirmation) ? draft : null;
    return { type: 'STOCK', current: bind(existing), mode: plan.requiresConfirmation ? 'PREPARE' : 'APPLY',
      pending, slots: plan.ready.map(({ slot }) => slot), clarification, revisions: { ...pending.expectedVersions, ...expected }, rejected };
  }

  private async applyEffect(scope: Scope, effect: Effect): Promise<EffectResult> {
    if (effect.type === 'REPLY') return effect.clarification
      ? { answer: effect.answer, interaction: { type: 'clarification', payload: { message: effect.answer } } }
      : effect.answer;
    if (effect.type === 'PREFERENCE_PROPOSAL' || effect.type === 'PREFERENCE_DECISION') return this.applyPreference(scope, effect);
    const { client, householdId, assertRun } = scope;
    const current = await readClarification(client, householdId);
    if (current?.id !== effect.current?.id || current?.revision !== effect.current?.revision) {
      throw new RollbackPending('conflict');
    }
    await assertRun();
    switch (effect.type) {
      case 'REMIND': {
        if (!current) throw new RollbackPending('conflict');
        const answer = [effect.notice, activePrompt(current)].filter(Boolean).join('\n');
        const notice = [effect.notice, recordedActions(current.progress).trim()].filter(Boolean).join('\n');
        return current.progress.pendingActionId && !current.hasAmbiguousStoredReferences
          ? confirmationResult(answer, current.progress.pendingActionId, current.progress.pendingDescription, notice)
          : clarificationResult(answer, current.id, current.progress, notice, current.hasAmbiguousStoredReferences);
      }
      case 'CLARIFY': {
        const { id, revision, progress } = effect.draft;
        const notice = [recordedActions(progress).trim(), formatRejectedMoves(effect.rejected), effect.feedback].filter(Boolean).join('\n');
        const open = progress.remaining.length > 0;
        if (!open && (!current || (!effect.rejected?.length && !effect.feedback))) throw new RollbackPending('conflict');
        await this.pending.requireRevisions(client, householdId, effect.revisions);
        await saveClarification(client, householdId, id, revision, open ? 'OPEN' : 'CLOSED', progress);
        const answer = open ? [notice, clarificationPrompt(id, progress)].filter(Boolean).join('\n') : notice;
        const result = open ? clarificationResult(answer, id, progress, notice) : answer;
        return ignoredStatementsNotice(result, effect.ignoredStatements);
      }
      case 'STOCK':
        return ignoredStatementsNotice(await this.applyStock(scope, effect), effect.ignoredStatements);
      case 'CANCEL':
        return this.cancelAction(scope, effect.actionId, current);
      case 'CONFIRM':
        return this.confirmAction(scope, effect.actionId, current);
    }
  }

  private async applyPreference({ client, householdId, conversationId, sessionId }: Scope,
    effect: Extract<Effect, { type: 'PREFERENCE_PROPOSAL' | 'PREFERENCE_DECISION' }>): Promise<EffectResult> {
    const { actionId } = effect;
    if (effect.type === 'PREFERENCE_DECISION') {
      const { rows } = await client.query<{ result: keyof typeof habitDecisions }>(
        'SELECT app.decide_preference($1, $2, $3, $4, $5) AS result', [householdId, conversationId, sessionId, actionId, effect.accepted],
      );
      return habitDecisions[rows[0]?.result] ?? habitDecisions.UNAVAILABLE;
    }
    const { scope, kind, value, provenance } = effect.habit;
    const { rows } = await client.query<{ result: boolean }>(
      'SELECT app.stage_preference($1, $2, $3, $4, $5, $6, $7, $8) AS result',
      [householdId, conversationId, sessionId, actionId, scope, kind, value, provenance],
    );
    if (rows[0]?.result !== true) return habitDecisions.UNAVAILABLE;
    const label = scope === 'PERSONAL' ? 'Habitude personnelle' : 'Habitude partagée avec le foyer';
    const message = `${label} proposée : « ${value} »\nConfirme l’enregistrement dans les cinq minutes.`;
    return {
      answer: `${message}\nÉcris « confirme ${actionId} » pour enregistrer, ou « annule action ${actionId} » pour refuser.`,
      interaction: { type: 'confirmation', payload: { actionId, message } },
    };
  }

  private async applyStock(
    { client, actor, householdId, assertRun }: Scope,
    { pending, slots, mode, clarification, revisions, rejected }: Extract<Effect, { type: 'STOCK' }>,
  ) {
    if (slots.length !== pending.commands.length) throw new RollbackPending('conflict');
    await this.pending.requireRevisions(client, householdId, revisions);
    const prepared = await this.pending.prepareDraft(client, actor, householdId, pending);
    if (prepared.status !== 'prepared') throw new RollbackPending(prepared.status);
    const pendingId = prepared.actionId;
    const refusal = formatRejectedMoves(rejected);
    if (mode === 'PREPARE') {
      if (pending.payload.locationInventory) {
        const preview = pending.payload.locationInventory.preview;
        const answer = `${preview}\n${confirmationPrompt(pendingId)}`;
        return confirmationResult(answer, pendingId, preview);
      }
      const description = pending.payload.descriptions.join(' ; ');
      const notice = [clarification && recordedActions(clarification.progress).trim(), refusal].filter(Boolean).join('\n');
      if (clarification) {
        const { id, revision, progress } = clarification;
        await assertRun();
        await saveClarification(client, householdId, id, revision, 'OPEN', {
          applied: progress.applied, remaining: [], pendingActionId: pendingId, pendingDescription: description,
        });
      }
      const answer = [notice, confirmationPrompt(pendingId, description)].filter(Boolean).join('\n');
      return confirmationResult(answer, pendingId, description, notice);
    }

    await assertRun();
    const result = await this.pending.confirmInTransaction(client, actor, householdId, pendingId);
    if (result.status !== 'completed' || !('results' in result)) {
      throw new RollbackPending(result.status === 'unavailable' ? 'unavailable' : 'conflict');
    }
    const outcomes = [formatOutcomes(result.results, result.descriptions), refusal].filter(Boolean).join('\n');
    if (!clarification) return outcomes;

    const receipts = slots.flatMap((slot, index) => {
      const actionResult = result.results[index];
      if (!actionResult || actionResult.status === 'rejected') return [];
      const lotId = actionResult.status === 'created' ? actionResult.stock.lotId : pending.payload.lotIds[index];
      const commandId = result.commands[index];
      if (!lotId || !commandId) throw new RollbackPending('conflict');
      return [{ slot, lotId, commandId }];
    });
    const { id, revision, progress: { applied, remaining } } = clarification;
    const progress = { applied: [...applied, ...receipts], remaining };
    await assertRun();
    await saveClarification(client, householdId, id, revision, remaining.length ? 'OPEN' : 'CLOSED', progress);
    const outcome = `${recordedActions(clarification.progress)}${outcomes}`;
    return remaining.length ? clarificationResult(`${outcome}\n${clarificationPrompt(id, progress)}`, id, progress, outcome) : outcome;
  }

  async cancel(actor: string, householdId: string, sessionId: string, actionId: string, run: AssistantMutationRun) {
    if (preferenceActionId.safeParse(actionId).success) return this.decideHabit(actor, householdId, sessionId, actionId, false, run);
    return this.execute(actor, householdId, sessionId, run, async ({ client }) => ({
      type: 'CANCEL', actionId: actionId.toLowerCase(), current: bind(await readClarification(client, householdId)),
    }));
  }

  async confirm(actor: string, householdId: string, sessionId: string, actionId: string, run: AssistantMutationRun) {
    if (preferenceActionId.safeParse(actionId).success) return this.decideHabit(actor, householdId, sessionId, actionId, true, run);
    return this.execute(actor, householdId, sessionId, run, async ({ client }) => ({
      type: 'CONFIRM', actionId: actionId.toLowerCase(), current: bind(await readClarification(client, householdId)),
    }));
  }

  private decideHabit(actor: string, householdId: string, sessionId: string, actionId: string, accepted: boolean, run: AssistantMutationRun) {
    return this.execute(actor, householdId, sessionId, run, async () => ({
      type: 'PREFERENCE_DECISION', actionId: actionId.toLowerCase(), accepted,
    }));
  }

  private async cancelAction({ client, householdId, assertRun }: Scope, id: string, current: Clarification | null) {
    if (current && (current.id === id || current.progress.pendingActionId === id)) {
      const pendingId = current.progress.pendingActionId;
      const cancelled = !pendingId || await this.pending.cancelInTransaction(client, householdId, pendingId);
      const progress = { ...current.progress, remaining: [] };
      await assertRun();
      await saveClarification(client, householdId, current.id, current.revision, 'CLOSED', progress);
      const outcome = cancelled ? 'Les actions restantes ont été annulées.'
        : `Cette confirmation n’est plus disponible. ${checkStockBeforeRepeating}`;
      return `${recordedActions(progress)}${outcome}`;
    }
    return await this.pending.cancelInTransaction(client, householdId, id)
      ? 'La demande a été annulée.' : `Cette demande n’est plus disponible. ${checkStockBeforeRepeating}`;
  }

  private async confirmAction({ client, actor, householdId, assertRun }: Scope, id: string, current: Clarification | null) {
    const result = await this.pending.confirmInTransaction(client, actor, householdId, id);
    if (result.status === 'completed') {
      if (current?.progress.pendingActionId === id) {
        await assertRun();
        await saveClarification(client, householdId, current.id, current.revision, 'CLOSED', current.progress);
      }
      const beforeConfirmation = current?.progress.pendingActionId === id ? recordedActions(current.progress) : '';
      return `${beforeConfirmation}${formatOutcomes(result.results, result.descriptions)}`;
    }
    if (result.status === 'unavailable') throw new RollbackPending('unavailable');
    if (current?.progress.pendingActionId === id) {
      await assertRun();
      await saveClarification(client, householdId, current.id, current.revision, 'CLOSED', current.progress);
    }
    if (result.status === 'expired') return 'Cette confirmation a expiré. Reformule les actions restantes.';
    return conflict;
  }
}
