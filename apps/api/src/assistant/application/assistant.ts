import { randomUUID } from 'node:crypto';
import { AssistantCallFailure, AssistantQuotaExceeded } from './metering.js';
import type { AssistantCallFailureReason } from './metering.js';
import { isDeepStrictEqual } from 'node:util';
import { parseClarificationDestination, parseCompletedAdditions } from './completed-additions.js';
import { parseCompletedConsumption } from './completed-consumption.js';
import { parseCompletedMove } from './completed-move.js';
import { parseCompletedCorrection } from './completed-correction.js';
import { parseLocationInventory } from './location-inventory.js';
import type { LocationInventory } from './location-inventory.js';
import { parseExplicitInventoryIntent, parseExplicitInventoryRequest } from './explicit-intent.js';
import type { ExplicitInventoryIntent, ExplicitInventoryRequest, InventoryReference } from './explicit-intent.js';
import { BufferedAssistantSession } from './conversations.js';
import type { AssistantConversationStore } from './conversations.js';
import type { AssistantRecoveryClaim, AssistantRecoveryScope, AssistantRecoveryStore } from './recovery.js';
import type { AssistantRunEventBody, AssistantRunFailureCode, AssistantRunStore, AssistantToolName, AssistantUsage } from './run-events.js';
import { checkStockBeforeRepeating, manualStockGuidance, quotaConfigurationUnavailable, unsupportedRequestGuidance } from './request-guidance.js';
import { asksAboutStorageHabits, declaredStorageHabit, inferredStorageHabit } from './storage-habits.js';
import type { StorageHabitProposal } from './storage-habits.js';

export interface InventoryFact {
  product: string;
  location: string;
  quantity: string;
}
export interface ReadTools {
  (): Promise<InventoryFact[] | null>;
  searchProducts?: (search: string) => Promise<unknown[] | null>;
  freezerStructure?: () => Promise<unknown[] | null>;
  stockHistory?: () => Promise<unknown[] | null>;
  suggestStorageHabit?: (evidence: unknown) => boolean;
  storageHabits?: () => Promise<readonly { scope: StorageHabitProposal['scope']; value: string }[]>;
}
export interface AssistantPort {
  consult(
    message: string, readInventory: ReadTools, session?: unknown, signal?: AbortSignal,
    reportUsage?: (usage: AssistantUsage) => Promise<void>, scope?: AssistantRecoveryScope, deadline?: number,
  ): Promise<void>;
  propose?(message: string, signal?: AbortSignal, reportUsage?: (usage: AssistantUsage) => Promise<void>, scope?: AssistantRecoveryScope, deadline?: number): Promise<string | undefined>;
}

export interface AssistantInventory {
  authorize(actor: string, householdId: string): Promise<boolean>;
  list(actor: string, householdId: string): Promise<InventoryFact[] | null>;
  searchProducts?(actor: string, householdId: string, search: string): Promise<unknown[] | null>;
  freezerStructure?(actor: string, householdId: string): Promise<unknown[] | null>;
  stockHistory?(actor: string, householdId: string): Promise<unknown[] | null>;
}

export interface AssistantMutationRun {
  readonly conversationId: string | undefined;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly deadline: number;
  readonly recovery?: AssistantRecoveryScope;
  readonly streaming?: boolean;
  readonly ignoredStatements?: boolean;
  readonly negatedProducts?: readonly InventoryReference[];
}

export type AssistantClarification = readonly ExplicitInventoryIntent[] | { destination: InventoryReference } | { wholePosition: true };

export interface AssistantMutations {
  resume?(actor: string, householdId: string, sessionId: string, run: AssistantMutationRun): Promise<string>;
  reconcileLocation?(actor: string, householdId: string, sessionId: string, inventory: LocationInventory, run: AssistantMutationRun): Promise<string>;
  perform(actor: string, householdId: string, sessionId: string, intents: readonly ExplicitInventoryIntent[], run: AssistantMutationRun): Promise<string>;
  propose?(actor: string, householdId: string, sessionId: string, intent: ExplicitInventoryIntent, run: AssistantMutationRun): Promise<string>;
  proposeHabit?(actor: string, householdId: string, sessionId: string, preference: StorageHabitProposal, run: AssistantMutationRun): Promise<string>;
  readHabits?(actor: string, householdId: string, sessionId: string, run: AssistantMutationRun): ReturnType<NonNullable<ReadTools['storageHabits']>>;
  confirm(actor: string, householdId: string, sessionId: string, actionId: string, run: AssistantMutationRun): Promise<string>;
  cancel(actor: string, householdId: string, sessionId: string, actionId: string, run: AssistantMutationRun): Promise<string>;
  clarify(actor: string, householdId: string, sessionId: string, clarificationId: string, slot: number,
    response: AssistantClarification, run: AssistantMutationRun): Promise<string>;
}

export class AssistantUnavailable extends Error {}

export class AssistantBusy extends Error {}

type Publish = (events: readonly AssistantRunEventBody[]) => Promise<void>;
type RequestIdentity = Pick<AssistantRecoveryScope, 'conversationId' | 'requestId'>;

export interface AssistantFailureObservation {
  stage: 'start' | 'resume' | 'load' | 'execute' | 'publish' | 'complete' | 'record-failure' | 'release';
  reason: AssistantCallFailureReason | AssistantQuotaExceeded['reason'] | 'busy' | 'timeout' | 'unavailable' | 'unexpected';
  attemptId: string;
}

function runFailureCode(error: unknown): AssistantRunFailureCode {
  if (error instanceof AssistantBusy) return 'busy';
  if (error instanceof AssistantCallFailure) {
    if (error.reason === 'transport' || error.reason === 'usage' || error.reason === 'reconciliation' || error.reason === 'already-dispatched') {
      return 'provider_outcome_unknown';
    }
    if (error.reason === 'response' || error.reason === 'already-reconciled') return 'provider_result_unavailable';
  }
  return 'unavailable';
}

export function assistantFailureMessage(error: unknown) {
  const recovery = `Reprends la demande existante si elle est disponible. ${checkStockBeforeRepeating}`;
  if (error instanceof AssistantCallFailure && error.reason === 'configuration') return `${quotaConfigurationUnavailable} ${recovery}`;
  switch (runFailureCode(error)) {
    case 'busy': return `Une demande est déjà en cours ou cette demande est en conflit. ${recovery}`;
    case 'provider_outcome_unknown': return `L’appel au fournisseur de l’assistant n’a pas pu être confirmé. Le résultat de la demande reste incertain. ${recovery}`;
    case 'provider_result_unavailable': return `La réponse du fournisseur de l’assistant n’a pas pu être utilisée. ${recovery}`;
    case 'unavailable': return `La demande n’a pas pu aboutir. La cause et le résultat restent incertains. ${recovery}`;
  }
}

function completedFailureGuidance(error: unknown) {
  if (error instanceof AssistantQuotaExceeded) {
    const reason = error.reason === 'daily-limit' ? 'La limite quotidienne de l’assistant est atteinte.'
      : error.reason === 'user-budget' ? 'Le budget mensuel de ton assistant est atteint.'
        : 'Le budget mensuel global de l’assistant est atteint.';
    return `${reason} ${manualStockGuidance}`;
  }
  if (!(error instanceof AssistantCallFailure)) return undefined;
  if (error.reason === 'already-dispatched') {
    return `Le résultat de l’appel de l’assistant reste incertain. ${checkStockBeforeRepeating} Tu peux toujours utiliser les fonctions manuelles.`;
  }
  if (error.reason === 'already-reconciled') {
    return `Le résultat de la demande n’a pas pu être récupéré. ${checkStockBeforeRepeating} Tu peux toujours utiliser les fonctions manuelles.`;
  }
  return undefined;
}

function parseMessage(input: unknown) {
  if (typeof input !== 'string' || !input.trim() || input.trim().length > 1000) {
    throw new TypeError('Assistant message must contain between 1 and 1000 characters');
  }
  const message = input.trim();
  for (let index = 0; index < message.length; index += 1) {
    const code = message.charCodeAt(index);
    if (code === 0 || (code >= 0xdc00 && code <= 0xdfff)) {
      throw new TypeError('Assistant message contains unsupported text');
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = message.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new TypeError('Assistant message contains unsupported text');
      index += 1;
    }
  }
  return message;
}

const politeVerbs = new Map([
  ['ajouter', 'ajoute'], ['consommer', 'consomme'],
  ['corriger', 'corrige'], ['jeter', 'jette'], ['annuler', 'annule'],
  ['manger', 'consomme'], ['rectifier', 'corrige'],
]);
const alternativeImperatives = new Map([
  ['ajoutez', 'ajoute'], ['consommez', 'consomme'],
  ['corrigez', 'corrige'], ['jetez', 'jette'], ['annulez', 'annule'],
  ['mange', 'consomme'], ['mangez', 'consomme'],
  ['rectifie', 'corrige'], ['rectifiez', 'corrige'],
]);
function requestedProposal(message: string): ExplicitInventoryRequest | null {
  const text = message.normalize('NFC');
  const polite = /^(?:peux-tu|pouvez-vous|merci\p{Zs}+de)\p{Zs}+([^\p{Zs}]+)\p{Zs}+(.+?)\p{Zs}*\??$/iu.exec(text);
  const imperative = /^([^\p{Zs}]+)\p{Zs}+(.+)$/u.exec(text);
  const wording = polite ?? imperative;
  if (!wording) return null;
  const verb = (polite ? politeVerbs : alternativeImperatives).get(wording[1].toLocaleLowerCase('fr'));
  if (!verb) return null;
  // Only the request frame or the first verb may be rewritten. The established
  // command parser still has to validate the proposed operation and its entire body.
  const parsed = parseExplicitInventoryRequest(`${verb} ${wording[2]}`);
  return parsed?.kind === 'COMMANDS' && parsed.intents.length !== 1 ? null : parsed;
}

function verifiedProposal(output: unknown, requested: ExplicitInventoryIntent) {
  if (typeof output !== 'string' || output.length > 1000) return null;
  const parsed = parseExplicitInventoryIntent(output);
  return parsed?.length === 1 && isDeepStrictEqual(parsed[0], requested) ? parsed[0] : null;
}

function clarifyReference(field: 'product' | 'location') {
  const name = field === 'product' ? 'produit' : 'emplacement';
  return `Pour une action immédiate, quel ${name} désignes-tu ? Reformule l’action complète avec son nom exact entre guillemets français (« … ») ou son identifiant.`;
}

function confirmsWholePosition(message: string) {
  const text = message.normalize('NFC').trim().replace(/\p{Zs}+/gu, ' ');
  return /^(?:oui|(?:oui,? )?(?:tout(?:e?s)?|la totalité|toute la position)) *[.!]?$/iu.test(text);
}

const responseLimit = 8000;
const itemLimit = 50;
const truncationMessage = '\n\nAffichage limité. Consultez l’inventaire complet dans l’onglet Inventaire.';

function displayField(value: string, limit: number) {
  const clean = [...value].map((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? ' ' : character;
  }).join('').trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

function describeInventory(items: InventoryFact[]) {
  if (items.length === 0) return 'Le stock de ce foyer est vide.';
  let response = 'Voici le stock de ce foyer :';
  let displayed = 0;
  for (const { product, quantity, location } of items.slice(0, itemLimit)) {
    const line = `- ${displayField(product, 200)} — ${displayField(quantity, 80)} — ${displayField(location, 300)}`;
    if (response.length + line.length + 1 + truncationMessage.length > responseLimit) break;
    response += `\n${line}`;
    displayed += 1;
  }
  if (displayed < items.length) response += truncationMessage;
  return response;
}

export class Assistant {
  constructor(
    private readonly agent: AssistantPort,
    private readonly inventory: AssistantInventory,
    private readonly conversations?: AssistantConversationStore,
    private readonly createRunId: () => string = randomUUID,
    private readonly mutations?: AssistantMutations,
    private readonly recovery?: AssistantRecoveryStore,
    private readonly runs?: AssistantRunStore,
    private readonly timeoutMs = 60_000,
    private readonly observeFailure?: (event: AssistantFailureObservation) => void,
  ) {}

  async startRun(actor: string, householdId: string, sessionId: string, identity: RequestIdentity, input: unknown,
    revalidate: () => Promise<boolean>) {
    const message = parseMessage(input);
    if (!this.runs || !await revalidate() || !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
    const scope = { actor, householdId, sessionId, ...identity, runId: this.createRunId() };
    const runs = this.runs;
    const claim = await runs.start({ ...scope, message }).catch((error: unknown) => {
      this.reportFailure('start', scope.runId, error);
      throw error;
    });
    if (claim.status === 'existing') return identity.requestId;
    if (claim.status === 'busy' || claim.status === 'conflict') throw new AssistantBusy();
    if (claim.status !== 'acquired') throw new AssistantUnavailable();
    const publish = this.runPublisher(scope, revalidate);
    // The durable claim is independent of the client connection. All effects
    // still require the originating session, household and fenced attempt.
    void this.ask(actor, householdId, message, revalidate, sessionId, identity,
      { scope, claim: { status: 'acquired', journal: claim.journal } }, publish)
      .catch((error: unknown) => this.recordRunFailure(scope, error));
    return identity.requestId;
  }

  async resume(actor: string, householdId: string, sessionId: string, identity: { conversationId: string; requestId: string },
    revalidate: () => Promise<boolean> = async () => true) {
    if (!this.recovery || !await revalidate() || !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
    const scope = { actor, householdId, sessionId, ...identity, runId: this.createRunId() };
    const claim = await this.recovery.resume(scope).catch((error: unknown) => {
      this.reportFailure('resume', scope.runId, error);
      throw error;
    });
    if (claim.status === 'busy' || claim.status === 'conflict') throw new AssistantBusy();
    if (claim.status === 'unavailable') throw new AssistantUnavailable();
    if (claim.status === 'completed') {
      if (!await revalidate() || !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
      return claim.answer;
    }
    if (claim.status !== 'acquired') throw new AssistantUnavailable();
    const publish = claim.streaming && this.runPublisher(scope, revalidate);
    try {
      return await this.ask(actor, householdId, claim.message, revalidate, sessionId, identity,
        { scope, claim: { status: 'acquired', journal: claim.journal } }, publish);
    } catch (error) {
      if (publish) await this.recordRunFailure(scope, error);
      throw error;
    }
  }

  private runPublisher(scope: AssistantRecoveryScope, revalidate: () => Promise<boolean>): Publish {
    const runs = this.runs;
    if (!runs) throw new AssistantUnavailable();
    return async (events) => {
      if (!await revalidate() || !await runs.append(scope, events)) throw new AssistantUnavailable();
    };
  }

  private async recordRunFailure(scope: AssistantRecoveryScope, error: unknown) {
    try {
      await this.runs?.fail(scope, runFailureCode(error));
    } catch (failure) {
      this.reportFailure('record-failure', scope.runId, failure);
      // The persisted lease bounds recovery when the database is unavailable.
    }
  }

  private reportFailure(stage: AssistantFailureObservation['stage'], attemptId: string, error: unknown, timedOut = false) {
    const reason = error instanceof AssistantCallFailure || error instanceof AssistantQuotaExceeded ? error.reason
      : timedOut ? 'timeout' : error instanceof AssistantBusy ? 'busy' : error instanceof AssistantUnavailable ? 'unavailable' : 'unexpected';
    this.observeFailure?.({ stage, reason, attemptId });
  }

  async ask(actor: string, householdId: string, input: unknown, revalidate: () => Promise<boolean> = async () => true, sessionId?: string,
    identity?: { conversationId: string; requestId: string },
    resumed?: { scope: AssistantRecoveryScope; claim: AssistantRecoveryClaim }, publish?: Publish) {
    const message = parseMessage(input);
    const requestTimeout = this.timeoutMs;
    const deadline = performance.now() + requestTimeout;
    const runSignal = AbortSignal.timeout(requestTimeout);
    if ((!resumed || !publish) && !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
    const runId = resumed?.scope.runId ?? this.createRunId();
    const scope = resumed?.scope ?? (identity && sessionId ? { actor, householdId, sessionId, ...identity, runId } : undefined);
    if (this.recovery && !scope) throw new AssistantUnavailable();
    const recoveryClaim = resumed?.claim ?? (this.recovery && scope ? await this.recovery.claim({ ...scope, message }) : undefined);
    if (recoveryClaim?.status === 'busy' || recoveryClaim?.status === 'conflict') throw new AssistantBusy();
    if (recoveryClaim?.status === 'unavailable') throw new AssistantUnavailable();
    if (recoveryClaim?.status === 'completed') {
      if (!await revalidate() || !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
      return recoveryClaim.answer;
    }
    const claim = recoveryClaim ? undefined : await this.conversations?.claim(actor, householdId, runId);
    if (claim?.status === 'busy') throw new AssistantBusy();
    if (claim?.status === 'unavailable') throw new AssistantUnavailable();
    const conversationId = recoveryClaim ? scope?.conversationId : claim?.conversationId;
    if (claim && (!conversationId || claim.status !== 'acquired')) throw new AssistantUnavailable();
    let facts: InventoryFact[] | null = null;
    let read = false;
    let otherAnswer: string | null = null;
    let completed = false;
    let preferenceProposal = false;
    let stage: AssistantFailureObservation['stage'] = 'load';
    try {
      const sessionItems = conversationId && this.conversations
        ? await this.conversations.getSessionItems(actor, householdId, conversationId, runId)
        : [];
      if (sessionItems === null) throw new AssistantUnavailable();
      stage = 'execute';
      const session = new BufferedAssistantSession(conversationId ?? `ephemeral-${runId}`, sessionItems);
      runSignal.throwIfAborted();
      const ensureAccess = async () => {
        if (!await revalidate() || !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
      };
      const reportUsage = publish && ((usage: AssistantUsage) => publish([{ type: 'usage', payload: usage }]));
      let textPublished = false;
      const publishText = async (answer: string, preceding: AssistantRunEventBody[] = []) => {
        if (!publish) return;
        if (textPublished) {
          if (preceding.length) await publish(preceding);
          return;
        }
        const chunks = answer.match(/[\s\S]{1,512}/gu) ?? [];
        await publish([...preceding, ...chunks.map((delta) => ({ type: 'text.delta' as const, payload: { delta } }))]);
        textPublished = true;
      };
      const toolEvent = (type: 'tool.started' | 'tool.completed', tool: AssistantToolName): AssistantRunEventBody =>
        ({ type, payload: { tool } });
      const readInventory: ReadTools = async () => {
        await ensureAccess();
        await publish?.([toolEvent('tool.started', 'inventory')]);
        facts = await this.inventory.list(actor, householdId);
        read = true;
        if (facts === null) throw new AssistantUnavailable();
        if (publish) await publishText(describeInventory(facts), [
          toolEvent('tool.completed', 'inventory'),
          { type: 'component', payload: { kind: 'inventory', count: facts.length } },
        ]);
        return facts;
      };
      const capture = async (tool: AssistantToolName, label: string, read: () => Promise<unknown[] | null>) => {
        await publish?.([toolEvent('tool.started', tool)]);
        const values = await read();
        if (values === null) throw new AssistantUnavailable();
        let answer = `${label} :`;
        let displayed = 0;
        for (const value of values.slice(0, 50)) {
          const line = `\n- ${JSON.stringify(value)}`;
          if (answer.length + line.length > 7000) break;
          answer += line;
          displayed += 1;
        }
        if (displayed < values.length) answer += '\nAffichage limité.';
        otherAnswer = answer;
        await publishText(answer, [toolEvent('tool.completed', tool)]);
        return values;
      };
      readInventory.searchProducts = async (search) => {
        await ensureAccess();
        if (!this.inventory.searchProducts) throw new AssistantUnavailable();
        return capture('products', 'Produits trouvés', () => this.inventory.searchProducts!(actor, householdId, search));
      };
      readInventory.freezerStructure = async () => {
        await ensureAccess();
        if (!this.inventory.freezerStructure) throw new AssistantUnavailable();
        return capture('freezers', 'Structure des congélateurs', () => this.inventory.freezerStructure!(actor, householdId));
      };
      readInventory.stockHistory = async () => {
        await ensureAccess();
        if (!this.inventory.stockHistory) throw new AssistantUnavailable();
        return capture('history', 'Historique du stock', () => this.inventory.stockHistory!(actor, householdId));
      };
      const completedAdditions = this.mutations && parseCompletedAdditions(message);
      const completedConsumption = this.mutations && parseCompletedConsumption(message);
      const completedMove = this.mutations && parseCompletedMove(message);
      const completedCorrection = this.mutations && parseCompletedCorrection(message);
      const locationInventory = this.mutations?.reconcileLocation && parseLocationInventory(message);
      const explicitRequest = parseExplicitInventoryRequest(message);
      const unverifiedMove = (explicitRequest?.kind === 'COMMANDS' && explicitRequest.intents.some(({ operation }) => operation === 'MOVE'))
        || (completedAdditions?.kind === 'COMMANDS' && completedAdditions.intents.some(({ operation }) => operation === 'MOVE'))
        ? { kind: 'CLARIFICATION' as const, field: 'details' as const } : null;
      const request = completedCorrection ?? completedMove ?? unverifiedMove ?? completedAdditions ?? (explicitRequest?.kind === 'COMMANDS' ? explicitRequest : null)
        ?? (completedConsumption?.kind === 'COMMANDS' ? completedConsumption : null) ?? explicitRequest ?? completedConsumption;
      const intents = request?.kind === 'COMMANDS' ? request.intents : null;
      const confirmation = /^(confirme|annule action) ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[.!]?$/iu.exec(message);
      const clarification = /^précise ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) ([1-9][0-9]?)\s*:\s*(.+)$/iu.exec(message);
      const proposal = !request && !confirmation && !clarification && this.mutations ? requestedProposal(message) : null;
      const parsedProposal = proposal?.kind === 'COMMANDS' ? proposal.intents[0] : null;
      const ambiguousReference = request?.kind === 'AMBIGUOUS_REFERENCE' ? request.field
        : proposal?.kind === 'AMBIGUOUS_REFERENCE' ? proposal.field : undefined;
      const incompleteProposal = parsedProposal && (('amount' in parsedProposal && parsedProposal.amount?.kind === 'MISSING_UNIT')
        || (parsedProposal.operation === 'ADD' && !parsedProposal.destination)
        || (parsedProposal.operation === 'UNDO' && !parsedProposal.movementId));
      const requestProposal = incompleteProposal || (this.agent.propose && this.mutations?.propose) ? parsedProposal : null;
      const mutationRun = { conversationId, runId, deadline, signal: runSignal, ...(scope && { recovery: scope }), streaming: !!publish };
      const declaredHabit = this.mutations?.proposeHabit && declaredStorageHabit(message);
      const unsupported = unsupportedRequestGuidance(message);
      let answer: string;
      if (recoveryClaim?.status === 'acquired' && recoveryClaim.journal.receipt !== null) {
        answer = recoveryClaim.journal.receipt;
        await session.addItems([
          { type: 'message', role: 'user', status: 'completed', content: [{ type: 'input_text', text: message }] },
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer }] },
        ]);
      } else if (recoveryClaim?.status === 'acquired' && recoveryClaim.journal.plan !== null) {
        if (!this.mutations?.resume || !sessionId || !scope) throw new AssistantUnavailable();
        await ensureAccess();
        answer = await this.mutations.resume(actor, householdId, sessionId, {
          conversationId, runId, deadline, signal: runSignal, recovery: scope, streaming: !!publish,
        });
        await session.addItems([
          { type: 'message', role: 'user', status: 'completed', content: [{ type: 'input_text', text: message }] },
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer }] },
        ]);
      } else if (declaredHabit !== undefined && this.mutations?.proposeHabit) {
        if (!sessionId || !conversationId) throw new AssistantUnavailable();
        await ensureAccess();
        preferenceProposal = true;
        answer = declaredHabit ? await this.mutations.proposeHabit(actor, householdId, sessionId, declaredHabit, mutationRun)
          : 'Indique une habitude de rangement liée à un emplacement du congélateur, en 200 caractères maximum.';
      } else if (this.mutations && (locationInventory || intents || confirmation || clarification || requestProposal || ambiguousReference || completedAdditions || completedConsumption || completedMove || completedCorrection || unverifiedMove)) {
        if (!sessionId) throw new AssistantUnavailable();
        const run = mutationRun;
        await ensureAccess();
        if (locationInventory && this.mutations.reconcileLocation) {
          if (locationInventory.kind === 'CLARIFICATION') {
            answer = locationInventory.message;
            await publish?.([{ type: 'clarification', payload: { message: answer } }]);
          } else {
            answer = await this.mutations.reconcileLocation(actor, householdId, sessionId, locationInventory.inventory, run);
          }
        } else if (request === completedCorrection && completedCorrection?.kind === 'CLARIFICATION') {
          const questions = {
            current: 'Quel produit observes-tu, quelle quantité reste-t-il et à quel emplacement ?',
            history: 'Quel mouvement veux-tu rectifier ? Précise le produit, la quantité enregistrée et la quantité corrigée.',
            undo: 'Quel mouvement veux-tu annuler ? Précise l’opération et le produit, ou indique l’identifiant du mouvement.',
          };
          answer = `${questions[completedCorrection.field]} Tu peux aussi consulter l’historique dans l’inventaire.`;
          await publish?.([{ type: 'clarification', payload: { message: answer } }]);
        } else if (request?.kind === 'CLARIFICATION' && (request === completedMove || request === unverifiedMove)) {
          answer = completedMove?.kind === 'CLARIFICATION' && completedMove.field === 'request'
            ? 'Tu peux déplacer une position entière entre deux emplacements du foyer. Pour effectuer un déplacement, formule une demande directe avec le produit, le départ et la destination. Tu peux aussi utiliser l’onglet Inventaire.'
            : 'Précise le déplacement complet avec le produit, le départ et la destination. Pour déplacer une partie du stock, consulte l’inventaire manuel.';
          await publish?.([{ type: 'clarification', payload: { message: answer } }]);
        } else if (request === completedConsumption && completedConsumption?.kind === 'CLARIFICATION') {
          answer = 'Précise la consommation, le produit et si la fraction porte sur la quantité initiale ou le restant.';
          await publish?.([{ type: 'clarification', payload: { message: answer } }]);
        } else if (request === completedAdditions && completedAdditions?.kind === 'CLARIFICATION') {
          const questions = {
            product: 'Quel est le nom exact du produit ? Reformule le récit complet avec son nom entre guillemets français (« … »).',
            quantity: 'Quelle quantité as-tu finalement rangée, et dans quelle unité ?',
            destination: 'Dans quel emplacement les as-tu rangés ? Reformule le récit complet avec son nom entre guillemets français (« … ») ou son identifiant.',
            distribution: 'Comment la quantité est-elle répartie entre les contenants ? Indique des parts égales ou la quantité dans chaque contenant, avec le récit complet. Tu peux aussi utiliser l’inventaire manuel.',
            unknownPackaging: 'Quelle quantité de produit as-tu rangée dans les contenants ? Pour déclarer une quantité inconnue, indique le produit et l’emplacement sans demander de suivi des contenants.',
            details: 'Quels produits as-tu déjà rangés ? Indique leur quantité et leur emplacement. Tu peux aussi utiliser l’onglet Inventaire.',
          };
          answer = questions[completedAdditions.field];
          await publish?.([{ type: 'clarification', payload: { message: answer } }]);
        } else if (ambiguousReference) {
          answer = clarifyReference(ambiguousReference);
          await publish?.([{ type: 'clarification', payload: { message: answer } }]);
        } else if (requestProposal && incompleteProposal) {
          answer = await this.mutations.perform(actor, householdId, sessionId, [requestProposal], run);
        } else if (requestProposal && this.agent.propose && this.mutations.propose) {
          const output = await this.agent.propose(message, runSignal, reportUsage, scope, deadline);
          runSignal.throwIfAborted();
          await ensureAccess();
          const verified = verifiedProposal(output, requestProposal);
          if (verified) answer = await this.mutations.propose(actor, householdId, sessionId, verified, run);
          else {
            answer = 'Reformule une demande de stock avec une action, un produit et les précisions nécessaires.';
            await publish?.([{ type: 'clarification', payload: { message: answer } }]);
          }
        } else if (clarification) {
          // A slot already binds the action. An imperative restatement can
          // specify its product name using the same evidence as a completed fact.
          const completedClarification = parseCompletedAdditions(clarification[3].replace(/^ajoute +/iu, "J'ai rangé "));
          const explicitClarification = parseExplicitInventoryRequest(clarification[3]);
          const naturalClarification = parseCompletedConsumption(clarification[3]);
          const moveClarification = parseCompletedMove(clarification[3]);
          const correctionClarification = parseCompletedCorrection(clarification[3]);
          const clarified = correctionClarification ?? moveClarification ?? completedClarification ?? (explicitClarification?.kind === 'COMMANDS' ? explicitClarification : null)
            ?? (naturalClarification?.kind === 'COMMANDS' ? naturalClarification : null) ?? explicitClarification ?? naturalClarification;
          const includesNegation = completedClarification?.kind === 'COMMANDS' && completedClarification.negatedProducts?.length;
          const destination = parseClarificationDestination(clarification[3]);
          if (confirmsWholePosition(clarification[3])) {
            answer = await this.mutations.clarify(actor, householdId, sessionId, clarification[1], Number(clarification[2]), { wholePosition: true }, run);
          } else if (destination) {
            answer = await this.mutations.clarify(actor, householdId, sessionId, clarification[1], Number(clarification[2]), { destination }, run);
          } else if (clarified?.kind === 'COMMANDS' && clarified.intents.length === 1 && !includesNegation
            && (clarified.intents[0].operation !== 'MOVE' || clarified === moveClarification)) {
            answer = await this.mutations.clarify(actor, householdId, sessionId, clarification[1], Number(clarification[2]), clarified.intents, run);
          } else {
            answer = clarified?.kind === 'AMBIGUOUS_REFERENCE' ? clarifyReference(clarified.field)
              : 'Je ne reconnais pas cette précision. Reformule uniquement l’action demandée.';
            await publish?.([{ type: 'clarification', payload: { message: answer } }]);
          }
        } else if (intents) answer = await this.mutations.perform(actor, householdId, sessionId, intents,
          request && 'ignoredStatements' in request && request.ignoredStatements
            ? { ...run, ignoredStatements: true, negatedProducts: 'negatedProducts' in request && Array.isArray(request.negatedProducts)
              ? request.negatedProducts : undefined } : run);
        else if (confirmation![1].toLowerCase() === 'confirme') {
          answer = await this.mutations.confirm(actor, householdId, sessionId, confirmation![2], run);
        } else answer = await this.mutations.cancel(actor, householdId, sessionId, confirmation![2], run);
        await session.addItems([
          { type: 'message', role: 'user', status: 'completed', content: [{ type: 'input_text', text: message }] },
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer }] },
        ]);
      } else if (unsupported) {
        await ensureAccess();
        answer = unsupported;
      } else {
        let suggestedHabit: StorageHabitProposal | null = null;
        let habitAnswer: string | null = null;
        const mutations = this.mutations;
        const candidate = sessionId && conversationId && mutations?.proposeHabit && inferredStorageHabit(message, message);
        if (candidate) {
          readInventory.suggestStorageHabit = (evidence) => {
            if (evidence !== message) return false;
            suggestedHabit = candidate;
            return true;
          };
        }
        if (sessionId && conversationId && mutations?.readHabits && asksAboutStorageHabits(message)) {
          const readHabits = mutations.readHabits.bind(mutations);
          readInventory.storageHabits = async () => {
            await ensureAccess();
            const habits = await readHabits(actor, householdId, sessionId, mutationRun);
            habitAnswer = habits.length ? ['Voici les habitudes de rangement enregistrées :', ...habits.map(({ scope, value }) =>
              `- ${scope === 'PERSONAL' ? 'Personnelle' : 'Foyer'} — ${value}`)].join('\n')
              : 'Aucune habitude de rangement enregistrée pour ce foyer.';
            return habits;
          };
        }
        await this.agent.consult(message, readInventory, session, runSignal, reportUsage, scope, deadline);
        await ensureAccess();
        const help = this.mutations
          ? 'Je peux consulter ou mettre à jour le stock de ce foyer. Que souhaites-tu faire ?'
          : 'Je peux consulter le stock de ce foyer. Que souhaites-tu savoir ?';
        if (suggestedHabit && sessionId && mutations?.proposeHabit && !read && !otherAnswer) {
          preferenceProposal = true;
          answer = await mutations.proposeHabit(actor, householdId, sessionId, suggestedHabit, mutationRun);
        } else {
          answer = otherAnswer ?? (!read
            ? habitAnswer ?? help
            : facts === null ? (() => { throw new AssistantUnavailable(); })() : describeInventory(facts));
          if (!otherAnswer && !read && !habitAnswer) await publish?.([{ type: 'clarification', payload: { message: help } }]);
        }
      }
      if (publish) {
        stage = 'publish';
        runSignal.throwIfAborted();
        await publishText(answer);
      }
      if (conversationId && this.conversations) {
        stage = 'complete';
        const items = preferenceProposal ? [] : session.appendedItems();
        const persisted = this.recovery && scope
          ? await this.recovery.complete({ ...scope, message, assistantMessage: answer, items })
          : await this.conversations.complete({
            actor, householdId, conversationId, runId, userMessage: message, assistantMessage: answer,
            items, sessionId,
          });
        if (!persisted) throw new AssistantUnavailable();
      }
      completed = true;
      return answer;
    } catch (error) {
      this.reportFailure(stage, runId, error, runSignal.aborted);
      if (error instanceof AssistantCallFailure && error.reason === 'configuration' && publish) {
        if (!await revalidate() || !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
        await publish([{ type: 'text.delta', payload: { delta: `${quotaConfigurationUnavailable} ${checkStockBeforeRepeating}` } }]);
      }
      const guidance = completedFailureGuidance(error);
      if (guidance) {
        if (!await revalidate() || !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
        await publish?.([{ type: 'text.delta', payload: { delta: guidance } }]);
        if (scope && this.recovery && !await this.recovery.complete({ ...scope, message, assistantMessage: guidance, items: [] })) {
          throw new AssistantUnavailable();
        }
        completed = true;
        return guidance;
      }
      throw error;
    } finally {
      if (!completed && conversationId && this.conversations) {
        try {
          await this.conversations.release({ actor, householdId, conversationId, runId });
        } catch (error) {
          this.reportFailure('release', runId, error);
          // The lease expires by database time if the request cannot release it.
        }
      }
    }
  }
}
