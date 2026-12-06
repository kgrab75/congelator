export type PreferenceScope = 'PERSONAL' | 'HOUSEHOLD';
export type PreferenceProvenance = 'DECLARED' | 'INFERRED';
export type Preference = {
  scope: PreferenceScope;
  kind: 'HABIT';
  value: string;
  provenance: PreferenceProvenance;
  status: 'PROPOSED' | 'CONFIRMED';
};

export function validatePreference(input: { scope: unknown; kind: unknown; value: unknown; provenance: unknown }): Preference {
  if ((input.scope !== 'PERSONAL' && input.scope !== 'HOUSEHOLD') || input.kind !== 'HABIT'
    || (input.provenance !== 'DECLARED' && input.provenance !== 'INFERRED')
    || typeof input.value !== 'string' || !input.value.isWellFormed() || input.value.includes('\0')
    || !input.value.trim() || input.value.trim().length > 200) {
    throw new TypeError('Invalid preference');
  }
  return { scope: input.scope, kind: input.kind, value: input.value.trim(), provenance: input.provenance, status: 'PROPOSED' };
}

export function confirmPreference(proposal: Preference, accepted: boolean): Preference | null {
  if (proposal.status !== 'PROPOSED' || typeof accepted !== 'boolean') throw new TypeError('Invalid confirmation');
  return accepted ? { ...proposal, status: 'CONFIRMED' } : null;
}

export function mayManagePreference(
  scope: PreferenceScope, role: 'owner' | 'member', actor: string, personalOwner: string | null,
): boolean {
  return scope === 'HOUSEHOLD' ? role === 'owner' : actor === personalOwner;
}
