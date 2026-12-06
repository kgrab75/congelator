import { describe, expect, it } from 'vitest';

const { validatePreference, confirmPreference } = await import(new URL('../dist/preferences/domain/preference.js', import.meta.url).href) as typeof import('../src/preferences/domain/preference.js');

describe('preference proposals', () => {
  it('requires explicit acceptance before an inferred proposal becomes remembered', () => {
    const proposal = validatePreference({ scope: 'PERSONAL', kind: 'HABIT', value: 'Le tiroir du haut', provenance: 'INFERRED' });
    expect(proposal.status).toBe('PROPOSED');
    expect(confirmPreference(proposal, false)).toBeNull();
    expect(confirmPreference(proposal, true)).toEqual({ ...proposal, status: 'CONFIRMED' });
  });

  it('validates scope, kind and bounded text instead of trusting model output', () => {
    expect(() => validatePreference({ scope: 'OTHER', kind: 'HABIT', value: 'x', provenance: 'INFERRED' })).toThrow();
    expect(() => validatePreference({ scope: 'HOUSEHOLD', kind: 'ALLERGY', value: 'x', provenance: 'INFERRED' })).toThrow();
    expect(() => validatePreference({ scope: 'PERSONAL', kind: 'HABIT', value: ' '.repeat(2), provenance: 'DECLARED' })).toThrow();
  });
});

describe('preference write authorization', () => {
  it('allows only the personal owner to change a personal preference', async () => {
    const { mayManagePreference } = await import(new URL('../dist/preferences/domain/preference.js', import.meta.url).href) as typeof import('../src/preferences/domain/preference.js');
    expect(mayManagePreference('PERSONAL', 'member', 'alice', 'alice')).toBe(true);
    expect(mayManagePreference('PERSONAL', 'owner', 'bob', 'alice')).toBe(false);
  });

  it('allows only the household owner to change a shared preference', async () => {
    const { mayManagePreference } = await import(new URL('../dist/preferences/domain/preference.js', import.meta.url).href) as typeof import('../src/preferences/domain/preference.js');
    expect(mayManagePreference('HOUSEHOLD', 'owner', 'alice', null)).toBe(true);
    expect(mayManagePreference('HOUSEHOLD', 'member', 'bob', null)).toBe(false);
  });
});
