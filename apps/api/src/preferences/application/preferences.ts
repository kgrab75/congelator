import { validatePreference } from '../domain/preference.js';
import type { Preference } from '../domain/preference.js';

export interface PreferencesStore {
  stage(actor: string, householdId: string, sessionId: string, conversationId: string, preference: Preference): Promise<string | null>;
  decide(actor: string, householdId: string, sessionId: string, conversationId: string, proposalId: string, accepted: boolean): Promise<string>;
}

export class Preferences {
  constructor(private readonly store: PreferencesStore) {}

  async propose(actor: string, householdId: string, sessionId: string, conversationId: string, input: {
    scope: unknown; kind: unknown; value: unknown; provenance: unknown;
  }) {
    return this.store.stage(actor, householdId, sessionId, conversationId, validatePreference(input));
  }

  async decide(actor: string, householdId: string, sessionId: string, conversationId: string, proposalId: string, accepted: boolean) {
    if (typeof accepted !== 'boolean') throw new TypeError('Invalid preference decision');
    return this.store.decide(actor, householdId, sessionId, conversationId, proposalId, accepted);
  }
}
