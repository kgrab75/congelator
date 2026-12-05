/** Identity of a logical request and of the currently fenced processing attempt. */
export interface AssistantRecoveryScope {
  actor: string;
  householdId: string;
  sessionId: string;
  conversationId: string;
  requestId: string;
  runId: string;
}

export interface AssistantRecoveryRequest extends AssistantRecoveryScope { message: string }
export interface AssistantRecoveryJournal { plan: { value: Record<string, unknown>; expiresAt: string } | null; receipt: string | null }
export type AssistantRecoveryClaim = { status: 'acquired'; journal: AssistantRecoveryJournal }
  | { status: 'completed'; answer: string }
  | { status: 'busy' | 'conflict' | 'unavailable' };

export type AssistantRecoveryResume = { status: 'acquired'; journal: AssistantRecoveryJournal; message: string; streaming?: true }
  | { status: 'completed'; answer: string }
  | { status: 'busy' | 'conflict' | 'unavailable' };
export type AssistantRecoveryStatus = { status: 'unknown' | 'pending' | 'received' | 'unavailable' | 'session_replaced' }
  | { status: 'completed'; answer: string };

export interface AssistantRecoveryStore {
  generation(actor: string, householdId: string, sessionId: string): Promise<string | null>;
  claim(input: AssistantRecoveryRequest): Promise<AssistantRecoveryClaim>;
  resume(input: AssistantRecoveryScope): Promise<AssistantRecoveryResume>;
  status(input: Omit<AssistantRecoveryScope, 'runId'>): Promise<AssistantRecoveryStatus>;
  complete(input: AssistantRecoveryRequest & { assistantMessage: string; items: unknown[] }): Promise<boolean>;
}
