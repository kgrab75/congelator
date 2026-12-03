import { randomUUID } from 'node:crypto';
import { BufferedAssistantSession } from './conversations.js';
import type { AssistantConversationStore } from './conversations.js';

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
}

export interface AssistantInventory {
  authorize(actor: string, householdId: string): Promise<boolean>;
  list(actor: string, householdId: string): Promise<InventoryFact[] | null>;
  searchProducts?(actor: string, householdId: string, search: string): Promise<unknown[] | null>;
  freezerStructure?(actor: string, householdId: string): Promise<unknown[] | null>;
  stockHistory?(actor: string, householdId: string): Promise<unknown[] | null>;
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
  ) {}

  async ask(actor: string, householdId: string, input: unknown, revalidate: () => Promise<boolean> = async () => true, sessionId?: string) {
    const message = parseMessage(input);
    const runSignal = AbortSignal.timeout(60_000);
    if (!await this.inventory.authorize(actor, householdId)) throw new AssistantUnavailable();
    const runId = this.createRunId();
    const claim = await this.conversations?.claim(actor, householdId, runId);
    if (claim?.status === 'busy') throw new AssistantBusy();
    if (claim?.status === 'unavailable') throw new AssistantUnavailable();
    const conversationId = claim?.conversationId;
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
      await this.agent.consult(message, readInventory, session, runSignal);
      await ensureAccess();
      const answer = otherAnswer ?? (!read
        ? 'Je peux consulter le stock de ce foyer. Que souhaites-tu savoir ?'
        : facts === null ? (() => { throw new AssistantUnavailable(); })() : describeInventory(facts));
      if (conversationId && this.conversations) {
        const persisted = await this.conversations.complete({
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
