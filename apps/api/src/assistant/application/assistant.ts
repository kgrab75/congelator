import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parseExplicitInventoryIntent, parseExplicitInventoryRequest } from './explicit-intent.js';
import type { ExplicitInventoryIntent, ExplicitInventoryRequest } from './explicit-intent.js';
import { BufferedAssistantSession } from './conversations.js';
import type { AssistantConversationStore } from './conversations.js';
import type { AssistantRecoveryClaim, AssistantRecoveryScope, AssistantRecoveryStore } from './recovery.js';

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
}
export interface AssistantPort {
  consult(
    message: string, readInventory: ReadTools, session?: unknown, signal?: AbortSignal,
  ): Promise<void>;
  propose?(message: string, signal?: AbortSignal): Promise<string | undefined>;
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
}

export interface AssistantMutations {
  resume?(actor: string, householdId: string, sessionId: string, run: AssistantMutationRun): Promise<string>;
  perform(actor: string, householdId: string, sessionId: string, intents: readonly ExplicitInventoryIntent[], run: AssistantMutationRun): Promise<string>;
  propose?(actor: string, householdId: string, sessionId: string, intent: ExplicitInventoryIntent, run: AssistantMutationRun): Promise<string>;
  confirm(actor: string, householdId: string, sessionId: string, actionId: string, run: AssistantMutationRun): Promise<string>;
  cancel(actor: string, householdId: string, sessionId: string, actionId: string, run: AssistantMutationRun): Promise<string>;
  clarify(actor: string, householdId: string, sessionId: string, clarificationId: string, slot: number,
    intents: readonly ExplicitInventoryIntent[], run: AssistantMutationRun): Promise<string>;
}

export class AssistantUnavailable extends Error {}

export class AssistantBusy extends Error {}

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
  ['ajouter', 'ajoute'], ['consommer', 'consomme'], ['déplacer', 'déplace'],
  ['corriger', 'corrige'], ['jeter', 'jette'], ['annuler', 'annule'],
  ['manger', 'consomme'], ['transférer', 'déplace'], ['rectifier', 'corrige'],
]);
const alternativeImperatives = new Map([
  ['ajoutez', 'ajoute'], ['consommez', 'consomme'], ['déplacez', 'déplace'],
  ['corrigez', 'corrige'], ['jetez', 'jette'], ['annulez', 'annule'],
  ['mange', 'consomme'], ['mangez', 'consomme'], ['transfère', 'déplace'],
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
  ) {}

  async resume(actor: string, householdId: string, sessionId: string, identity: { conversationId: string; requestId: string },
    revalidate: () => Promise<boolean> = async () => true) {
    if (!this.recovery || !await revalidate() || !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
    const scope = { actor, householdId, sessionId, ...identity, runId: this.createRunId() };
    const claim = await this.recovery.resume(scope);
    if (claim.status === 'busy' || claim.status === 'conflict') throw new AssistantBusy();
    if (claim.status === 'unavailable') throw new AssistantUnavailable();
    if (claim.status === 'completed') {
      if (!await revalidate() || !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
      return claim.answer;
    }
    if (claim.status !== 'acquired') throw new AssistantUnavailable();
    return this.ask(actor, householdId, claim.message, revalidate, sessionId, identity,
      { scope, claim: { status: 'acquired', journal: claim.journal } });
  }

  async ask(actor: string, householdId: string, input: unknown, revalidate: () => Promise<boolean> = async () => true, sessionId?: string,
    identity?: { conversationId: string; requestId: string },
    resumed?: { scope: AssistantRecoveryScope; claim: AssistantRecoveryClaim }) {
    const message = parseMessage(input);
    const requestTimeout = 60_000;
    const deadline = performance.now() + requestTimeout;
    const runSignal = AbortSignal.timeout(requestTimeout);
    if (!await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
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
    try {
      const sessionItems = conversationId && this.conversations
        ? await this.conversations.getSessionItems(actor, householdId, conversationId, runId)
        : [];
      if (sessionItems === null) throw new AssistantUnavailable();
      const session = new BufferedAssistantSession(conversationId ?? `ephemeral-${runId}`, sessionItems);
      runSignal.throwIfAborted();
      const ensureAccess = async () => {
        if (!await revalidate() || !await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
      };
      const readInventory: ReadTools = async () => {
        await ensureAccess();
        facts = await this.inventory.list(actor, householdId);
        read = true;
        if (facts === null) throw new AssistantUnavailable();
        return facts;
      };
      const capture = async (label: string, result: Promise<unknown[] | null>) => {
        const values = await result;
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
        return values;
      };
      readInventory.searchProducts = async (search) => {
        await ensureAccess();
        if (!this.inventory.searchProducts) throw new AssistantUnavailable();
        return capture('Produits trouvés', this.inventory.searchProducts(actor, householdId, search));
      };
      readInventory.freezerStructure = async () => {
        await ensureAccess();
        if (!this.inventory.freezerStructure) throw new AssistantUnavailable();
        return capture('Structure des congélateurs', this.inventory.freezerStructure(actor, householdId));
      };
      readInventory.stockHistory = async () => {
        await ensureAccess();
        if (!this.inventory.stockHistory) throw new AssistantUnavailable();
        return capture('Historique du stock', this.inventory.stockHistory(actor, householdId));
      };
      const request = parseExplicitInventoryRequest(message);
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
          conversationId, runId, deadline, signal: runSignal, recovery: scope,
        });
        await session.addItems([
          { type: 'message', role: 'user', status: 'completed', content: [{ type: 'input_text', text: message }] },
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer }] },
        ]);
      } else if (this.mutations && (intents || confirmation || clarification || requestProposal || ambiguousReference)) {
        if (!sessionId) throw new AssistantUnavailable();
        const run = { conversationId, runId, deadline, signal: runSignal, ...(scope && { recovery: scope }) };
        await ensureAccess();
        if (ambiguousReference) {
          answer = clarifyReference(ambiguousReference);
        } else if (requestProposal && incompleteProposal) {
          answer = await this.mutations.perform(actor, householdId, sessionId, [requestProposal], run);
        } else if (requestProposal && this.agent.propose && this.mutations.propose) {
          const output = await this.agent.propose(message, runSignal);
          runSignal.throwIfAborted();
          await ensureAccess();
          const verified = verifiedProposal(output, requestProposal);
          answer = verified ? await this.mutations.propose(actor, householdId, sessionId, verified, run)
            : 'Reformule une demande de stock avec une action, un produit et les précisions nécessaires.';
        } else if (clarification) {
          const clarified = parseExplicitInventoryRequest(clarification[3]);
          if (clarified?.kind === 'COMMANDS' && clarified.intents.length === 1) {
            answer = await this.mutations.clarify(actor, householdId, sessionId, clarification[1], Number(clarification[2]), clarified.intents, run);
          } else {
            answer = clarified?.kind === 'AMBIGUOUS_REFERENCE' ? clarifyReference(clarified.field)
              : 'Je ne reconnais pas cette précision. Reformule uniquement l’action demandée.';
          }
        } else if (intents) answer = await this.mutations.perform(actor, householdId, sessionId, intents, run);
        else if (confirmation![1].toLowerCase() === 'confirme') {
          answer = await this.mutations.confirm(actor, householdId, sessionId, confirmation![2], run);
        } else answer = await this.mutations.cancel(actor, householdId, sessionId, confirmation![2], run);
        await session.addItems([
          { type: 'message', role: 'user', status: 'completed', content: [{ type: 'input_text', text: message }] },
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer }] },
        ]);
      } else {
        await this.agent.consult(message, readInventory, session, runSignal);
        await ensureAccess();
        const help = this.mutations
          ? 'Je peux consulter ou mettre à jour le stock de ce foyer. Que souhaites-tu faire ?'
          : 'Je peux consulter le stock de ce foyer. Que souhaites-tu savoir ?';
        answer = otherAnswer ?? (!read
          ? help
          : facts === null ? (() => { throw new AssistantUnavailable(); })() : describeInventory(facts));
      }
      if (conversationId && this.conversations) {
        const persisted = this.recovery && scope
          ? await this.recovery.complete({ ...scope, message, assistantMessage: answer, items: session.appendedItems() })
          : await this.conversations.complete({
            actor, householdId, conversationId, runId, userMessage: message, assistantMessage: answer,
            items: session.appendedItems(), sessionId,
          });
        if (!persisted) throw new AssistantUnavailable();
      }
      completed = true;
      return answer;
    } finally {
      if (!completed && conversationId && this.conversations) {
        try {
          await this.conversations.release({ actor, householdId, conversationId, runId });
        } catch {
          // The lease expires by database time if the request cannot release it.
        }
      }
    }
  }
}
