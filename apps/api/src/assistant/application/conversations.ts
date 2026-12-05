export interface AssistantTranscriptMessage {
  role: 'user' | 'assistant';
  text: string;
  requestId?: string;
}

export type AssistantRunClaim = {
  status: 'acquired' | 'busy' | 'unavailable';
  conversationId?: string;
};

export interface AssistantConversationStore {
  claim(actor: string, householdId: string, runId: string): Promise<AssistantRunClaim>;
  getSessionItems(actor: string, householdId: string, conversationId: string, runId: string): Promise<unknown[] | null>;
  list(actor: string, householdId: string): Promise<AssistantTranscriptMessage[] | null>;
  complete(input: {
    actor: string;
    householdId: string;
    conversationId: string;
    runId: string;
    userMessage: string;
    assistantMessage: string;
    items: unknown[];
    sessionId?: string;
  }): Promise<boolean>;
  release(input: { actor: string; householdId: string; conversationId: string; runId: string }): Promise<boolean>;
  delete(actor: string, householdId: string): Promise<boolean>;
}

/** A per-run SDK session buffer. PostgreSQL commits the whole turn only after a successful run. */
export class BufferedAssistantSession {
  private readonly items: unknown[];
  private readonly initial: unknown[];

  constructor(private readonly id: string, history: unknown[]) {
    this.items = structuredClone(history);
    this.initial = structuredClone(history);
  }

  async getSessionId() {
    return this.id;
  }

  async getItems(limit?: number) {
    const snapshot = structuredClone(this.items);
    if (limit === undefined) return snapshot;
    return limit <= 0 ? [] : snapshot.slice(-limit);
  }

  async addItems(items: unknown[]) {
    this.items.push(...structuredClone(items));
  }

  async popItem() {
    return this.items.pop();
  }

  async clearSession() {
    this.items.length = 0;
  }

  appendedItems() {
    // Current runs append to their session. If the SDK rewrites history, persist the resulting
    // bounded snapshot as one turn rather than claiming that a non-prefix is an append.
    const samePrefix = this.initial.length <= this.items.length
      && this.initial.every((item, index) => JSON.stringify(item) === JSON.stringify(this.items[index]));
    return structuredClone(samePrefix ? this.items.slice(this.initial.length) : this.items);
  }
}
