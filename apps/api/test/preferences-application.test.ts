import { describe, expect, it, vi } from 'vitest';

const { Preferences } = await import(new URL('../dist/preferences/application/preferences.js', import.meta.url).href) as typeof import('../src/preferences/application/preferences.js');

describe('preference application', () => {
  it('only proposes validated input and keeps actor, household and provenance server controlled', async () => {
    const stage = vi.fn().mockResolvedValue('proposal-id');
    const preferences = new Preferences({ stage } as never);
    await expect(preferences.propose('actor', 'household', 'session', 'conversation', {
      scope: 'PERSONAL', kind: 'HABIT', value: ' Tiroir haut ', provenance: 'INFERRED',
    })).resolves.toBe('proposal-id');
    expect(stage).toHaveBeenCalledWith('actor', 'household', 'session', 'conversation', {
      scope: 'PERSONAL', kind: 'HABIT', value: 'Tiroir haut', provenance: 'INFERRED', status: 'PROPOSED',
    });
    await expect(preferences.propose('actor', 'household', 'session', 'conversation', {
      scope: 'PERSONAL', kind: 'HABIT', value: '', provenance: 'INFERRED',
    })).rejects.toThrow();
    expect(stage).toHaveBeenCalledTimes(1);
  });

  it('forwards a positive or negative decision without converting it into a write in the application', async () => {
    const decide = vi.fn().mockResolvedValue(true);
    const preferences = new Preferences({ decide } as never);
    await preferences.decide('actor', 'household', 'session', 'conversation', 'proposal-id', false);
    expect(decide).toHaveBeenCalledWith('actor', 'household', 'session', 'conversation', 'proposal-id', false);
    await expect(preferences.decide('actor', 'household', 'session', 'conversation', 'proposal-id', 'yes' as never)).rejects.toThrow();
  });
});
