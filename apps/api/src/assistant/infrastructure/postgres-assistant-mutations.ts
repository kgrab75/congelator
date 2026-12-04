import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { lockActiveSession } from '../../auth/infrastructure/active-session.js';
import { AssistantUnavailable } from '../application/assistant.js';
import type { AssistantMutationRun, AssistantMutations } from '../application/assistant.js';
import type { ExplicitInventoryIntent, InventoryReference } from '../application/explicit-intent.js';
import { acceptsClarification, matchesStockReferences, planRemainingStockActions, planStockActions, positionLabel } from '../application/plan-stock-action.js';
import type { ClarificationField, PlannedStockResult, ResolvedIntent, StockSnapshot } from '../application/plan-stock-action.js';
import { actionSignature, readClarification, saveClarification } from './postgres-assistant-clarifications.js';
import type { Clarification, ClarificationProgress } from './postgres-assistant-clarifications.js';
import { PostgresAssistantInventory } from './postgres-assistant-inventory.js';
import { PostgresPendingActions, RollbackPending } from './postgres-pending-actions.js';
import type { PendingActionOutcome, PendingActionPlan } from './postgres-pending-actions.js';

const conflict = 'La modification demandée n’a pas été appliquée car le stock ou la demande a changé.';
const questionLabels: Record<ClarificationField, string> = {
  source: 'Quel emplacement ou quelle position désignes-tu ?',
  destination: 'Vers quel emplacement ?',
  product: 'Quel produit désignes-tu ?',
  movementId: 'Quel mouvement de l’historique veux-tu annuler ?',
  unit: 'Quelle unité pour cette quantité ?',
};

function amountLabel(amount: Extract<ExplicitInventoryIntent, { operation: 'CORRECT' }>['amount']) {
  if (amount === null) return 'absent du stock';
  if (amount.kind === 'UNKNOWN') return 'quantité inconnue';
  return amount.kind === 'MISSING_UNIT' ? `${amount.value} (unité à préciser)` : `${amount.value} ${amount.unit}`;
}

function referenceLabel(reference: InventoryReference) {
  if (typeof reference === 'string') return reference;
  return reference.kind === 'NAME' ? `« ${reference.value} »` : reference.value;
}

function describeIntent(intent: ExplicitInventoryIntent) {
  const product = 'product' in intent ? referenceLabel(intent.product) : undefined;
  const source = 'source' in intent && intent.source ? referenceLabel(intent.source) : undefined;
  const destination = 'destination' in intent && intent.destination ? referenceLabel(intent.destination) : undefined;
  switch (intent.operation) {
    case 'UNDO': return intent.movementId ? `annuler le mouvement ${intent.movementId}` : 'annuler une opération';
    case 'MOVE': return `déplacer ${product} de ${source} vers ${destination}`;
    case 'ADD': return `ajouter ${product}${destination ? ` dans ${destination}` : ''} (${amountLabel(intent.amount)})`;
    case 'CORRECT': return `corriger ${product} (${amountLabel(intent.amount)})${source ? ` dans ${source}` : ''}`;
    case 'CONSUME':
    case 'DISCARD':
      return `${intent.operation === 'DISCARD' ? 'jeter' : 'consommer'} ${amountLabel(intent.amount)} de ${product}${source ? ` dans ${source}` : ''}`;
  }
}

function describeReady({ action, intent }: ResolvedIntent, snapshot: StockSnapshot) {
  if (action.type === 'CHANGE' || action.type === 'CORRECT') {
    const position = snapshot.stock.find(({ positionId }) => positionId === action.input.positionId);
    const path = position && positionLabel(position);
    if (path && 'source' in intent) return describeIntent({ ...intent, source: path });
    if (path && (intent.operation === 'CONSUME' || intent.operation === 'DISCARD' || intent.operation === 'CORRECT')) {
      return describeIntent({ ...intent, source: path });
    }
  }
  return describeIntent(intent);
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
    rejected.length ? `Non appliqué : ${rejected.join(' ; ')}.` : ''].filter(Boolean).join('\n');
}

function confirmationPrompt(actionId: string, description?: string) {
  const request = description ? `Confirme cette opération dans les cinq minutes : ${description}\n` : '';
  return `${request}Écris « confirme ${actionId} » pour continuer, ou « annule action ${actionId} » pour refuser.`;
}

function describeQuestion({ field, choices }: { field: ClarificationField; choices: readonly string[] }) {
  const options = choices.slice(0, 3).map((choice) => choice.slice(0, 250)).join(' ; ');
  return `${questionLabels[field]}${options ? ` Choix : ${options}.` : ''}`;
}

function clarificationPrompt(id: string, progress: ClarificationProgress) {
  const lines = progress.remaining.flatMap(({ slot, intent, issue }) => {
    if (!issue) return [];
    return [`Action ${slot} — ${describeIntent(intent)}. ${describeQuestion(issue)}\n`
      + `Écris « précise ${id} ${slot} : » suivi de cette seule action, avec la référence précisée.`];
  }).slice(0, 5);
  return [...lines, `Pour abandonner les actions restantes, écris « annule action ${id} ».`].join('\n');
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

type Scope = { client: PoolClient; actor: string; householdId: string; assertRun: () => Promise<void> };

function assertDeadline(run: AssistantMutationRun) {
  if (run.signal.aborted || !Number.isFinite(run.deadline) || performance.now() >= run.deadline) {
    throw new RollbackPending('unavailable');
  }
}

export class PostgresAssistantMutations implements AssistantMutations {
  private readonly reads: PostgresAssistantInventory;
  private readonly pending: PostgresPendingActions;
  constructor(pool: Pool) {
    this.reads = new PostgresAssistantInventory(pool);
    this.pending = new PostgresPendingActions(pool);
  }

  private async inScope(
    actor: string, householdId: string, sessionId: string, run: AssistantMutationRun, work: (scope: Scope) => Promise<string>,
  ) {
    if (!run?.conversationId) throw new AssistantUnavailable();
    const result = await this.pending.withActionScope(actor, householdId, sessionId, run.deadline, async (client) => {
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
      const answer = await work({ client, actor, householdId, assertRun });
      await assertRun();
      if (!await lockActiveSession(client, actor, sessionId)) throw new RollbackPending('unavailable');
      assertDeadline(run);
      return answer;
    });
    if (typeof result === 'string') return result;
    if (result.status === 'unavailable') throw new AssistantUnavailable();
    return conflict;
  }

  private async snapshot({ client, actor, householdId }: Scope) {
    const snapshot = await this.reads.snapshot(actor, householdId, client);
    if (!snapshot) throw new RollbackPending('unavailable');
    return snapshot;
  }

  async perform(actor: string, householdId: string, sessionId: string, intents: readonly ExplicitInventoryIntent[], run: AssistantMutationRun) {
    return this.inScope(actor, householdId, sessionId, run, async (scope) => {
      const current = await readClarification(scope.client, householdId);
      if (current) return activePrompt(current);
      const snapshot = await this.snapshot(scope);
      return this.applyPlan(scope, planStockActions(intents, snapshot), snapshot, null);
    });
  }

  async propose(actor: string, householdId: string, sessionId: string, intent: ExplicitInventoryIntent, run: AssistantMutationRun) {
    return this.inScope(actor, householdId, sessionId, run, async (scope) => {
      const current = await readClarification(scope.client, householdId);
      if (current) return activePrompt(current);
      const snapshot = await this.snapshot(scope);
      const plan = planStockActions([intent], snapshot);
      if (plan.status !== 'ready') {
        const questions = plan.remaining.flatMap(({ issue }) => issue ? [describeQuestion(issue)] : []);
        return [...questions, 'Reformule la demande complète avec cette précision.'].join('\n');
      }
      const descriptions = descriptionsFor(plan.ready, snapshot);
      const pendingId = await this.prepare(scope, plan, descriptions);
      return confirmationPrompt(pendingId, descriptions.join(' ; '));
    });
  }

  private async prepare({ client, householdId, assertRun }: Scope, plan: PendingActionPlan, descriptions: readonly string[]) {
    await assertRun();
    const prepared = await this.pending.prepareInTransaction(client, householdId, plan, descriptions);
    if (prepared.status !== 'prepared') throw new RollbackPending(prepared.status);
    return prepared.actionId;
  }

  async clarify(
    actor: string, householdId: string, sessionId: string, clarificationId: string, slot: number,
    intents: readonly ExplicitInventoryIntent[], run: AssistantMutationRun,
  ) {
    return this.inScope(actor, householdId, sessionId, run, async (scope) => {
      const current = await readClarification(scope.client, householdId, clarificationId);
      if (!current || current.state !== 'OPEN') return 'Cette clarification n’est plus disponible.';
      if (current.hasAmbiguousStoredReferences) return activePrompt(current);
      const target = current.progress.remaining.find((entry) => entry.slot === slot);
      const [answer] = intents;
      if (!target?.issue || intents.length !== 1 || !answer || !acceptsClarification(target.intent, target.issue.field, answer)) {
        return `La précision doit porter sur une seule référence de l’action demandée.\n${activePrompt(current)}`;
      }

      const snapshot = await this.snapshot(scope);
      const remaining = current.progress.remaining.map((entry) => entry.slot === slot ? { ...entry, intent: answer } : entry);
      await this.verifyBindings(scope, current.progress, remaining, snapshot);
      const plan = planRemainingStockActions(remaining, snapshot, current.progress.applied.map(({ lotId }) => lotId));
      return this.applyPlan(scope, plan, snapshot, current);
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
      boundLots.set(id, revision);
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
    const revisions = await this.pending.revisions(client, householdId, {
      lots: [...boundLots.keys()], versions: Object.fromEntries([...boundLots].map(([id, revision]) => [id, revision.version])),
    });
    if ([...boundLots].some(([id, revision]) => revisions[id]?.equivalenceVersion !== revision.equivalenceVersion)) {
      throw new RollbackPending('conflict');
    }
  }

  private async remainingProgress({ client, householdId }: Scope, plan: PlannedStockResult, previous: ClarificationProgress['remaining']) {
    const versions = Object.fromEntries(plan.remaining.flatMap(({ binding, references }) => [
      ...(binding?.revision ? [[binding.revision.lotId, binding.revision.version]] : []),
      ...(references?.source ? [[references.source.lotId, references.source.version]] : []),
    ]));
    const revisions = await this.pending.revisions(client, householdId, { lots: Object.keys(versions), versions });
    return plan.remaining.map(({ slot, intent, issue, binding, references }): ClarificationProgress['remaining'][number] => {
      const prior = previous.find((entry) => entry.slot === slot);
      const existing = prior?.binding;
      if (existing) return { slot, intent, binding: existing };
      if (!binding) {
        const retained = { ...references, ...prior?.references };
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
  }

  private async applyPlan(scope: Scope, plan: PlannedStockResult, snapshot: StockSnapshot, current: Clarification | null) {
    const { client, actor, householdId, assertRun } = scope;
    const id = current?.id ?? randomUUID();
    const revision = current?.revision ?? 0;
    const applied = current?.progress.applied ?? [];
    const remaining = await this.remainingProgress(scope, plan, current?.progress.remaining ?? []);
    if (plan.status === 'clarification') {
      if (!remaining.length) return 'Précise le produit ou son emplacement.';
      const progress = { applied, remaining };
      await assertRun();
      await saveClarification(client, householdId, id, revision, 'OPEN', progress);
      return `${recordedActions(progress)}${clarificationPrompt(id, progress)}`;
    }

    const descriptions = descriptionsFor(plan.ready, snapshot);
    const pendingId = await this.prepare(scope, plan, descriptions);
    if (plan.requiresConfirmation) {
      if (current) {
        await assertRun();
        await saveClarification(client, householdId, id, revision, 'OPEN', {
          applied, remaining: [], pendingActionId: pendingId, pendingDescription: descriptions.join(' ; '),
        });
      }
      return `${recordedActions({ applied, remaining })}${confirmationPrompt(pendingId, descriptions.join(' ; '))}`;
    }

    await assertRun();
    const result = await this.pending.confirmInTransaction(client, actor, householdId, pendingId);
    if (result.status !== 'completed' || !('results' in result)) {
      throw new RollbackPending(result.status === 'unavailable' ? 'unavailable' : 'conflict');
    }
    if (!current && plan.status === 'ready') return formatOutcomes(result.results, result.descriptions);

    const receipts = plan.ready.flatMap((entry, index) => {
      const actionResult = result.results[index];
      if (!actionResult || actionResult.status === 'rejected') return [];
      const lotId = actionResult.status === 'created' ? actionResult.stock.lotId : entry.revision?.lotId;
      const commandId = result.commands[index];
      if (!lotId || !commandId) throw new RollbackPending('conflict');
      return [{ slot: entry.slot, lotId, commandId }];
    });
    const progress = { applied: [...applied, ...receipts], remaining };
    await assertRun();
    await saveClarification(client, householdId, id, revision, remaining.length ? 'OPEN' : 'CLOSED', progress);
    const success = formatOutcomes(result.results, result.descriptions);
    return remaining.length ? `${success}\n${clarificationPrompt(id, progress)}` : success;
  }

  async cancel(actor: string, householdId: string, sessionId: string, actionId: string, run: AssistantMutationRun) {
    const id = actionId.toLowerCase();
    return this.inScope(actor, householdId, sessionId, run, async ({ client, assertRun }) => {
      const current = await readClarification(client, householdId);
      await assertRun();
      if (current && (current.id === id || current.progress.pendingActionId === id)) {
        if (current.progress.pendingActionId) {
          await this.pending.cancelInTransaction(client, householdId, current.progress.pendingActionId);
        }
        const progress = { ...current.progress, remaining: [] };
        await assertRun();
        await saveClarification(client, householdId, current.id, current.revision, 'CLOSED', progress);
        return `${recordedActions(progress)}Les actions restantes ont été annulées.`;
      }
      return await this.pending.cancelInTransaction(client, householdId, id)
        ? 'La demande a été annulée.' : 'Cette demande n’est plus disponible.';
    });
  }

  async confirm(actor: string, householdId: string, sessionId: string, actionId: string, run: AssistantMutationRun) {
    const id = actionId.toLowerCase();
    return this.inScope(actor, householdId, sessionId, run, async ({ client, assertRun }) => {
      const result = await this.pending.confirmInTransaction(client, actor, householdId, id);
      if (result.status === 'completed') {
        const current = await readClarification(client, householdId);
        if (current?.progress.pendingActionId === id) {
          await assertRun();
          await saveClarification(client, householdId, current.id, current.revision, 'CLOSED', current.progress);
        }
        return formatOutcomes(result.results, result.descriptions);
      }
      if (result.status === 'expired') return 'Cette confirmation a expiré. Annule la demande avant de reformuler les actions restantes.';
      if (result.status === 'unavailable') throw new RollbackPending('unavailable');
      return conflict;
    });
  }
}
