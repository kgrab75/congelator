import { describe, expect, it, vi } from 'vitest';

const { Assistant } = await import(new URL('../dist/assistant/application/assistant.js', import.meta.url).href) as typeof import('../src/assistant/application/assistant.js');

const conversationId = '00000000-0000-4000-8000-000000000001';
const requestId = '00000000-0000-4000-8000-000000000002';
const request = { conversationId, requestId };

describe('durable assistant request routing', () => {
  it('returns a previously committed answer without consulting the model or mutating stock', async () => {
    const recovery = { claim: vi.fn(async () => ({ status: 'completed' as const, answer: 'Déjà enregistrée.' })) };
    const agent = { consult: vi.fn(async () => {}) };
    const perform = vi.fn();
    const conversations = { claim: vi.fn() };
    const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, conversations as never,
      () => '00000000-0000-4000-8000-000000000003', { perform, confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn() }, recovery as never);
    expect(await assistant.ask('actor', 'household', 'Ajoute 1 portion de soupe dans tiroir haut', async () => true, 'session', request))
      .toBe('Déjà enregistrée.');
    expect(recovery.claim).toHaveBeenCalledWith(expect.objectContaining({ actor: 'actor', householdId: 'household',
      conversationId, requestId, sessionId: 'session' }));
    expect(perform).not.toHaveBeenCalled();
    expect(agent.consult).not.toHaveBeenCalled();
    expect(conversations.claim).not.toHaveBeenCalled();
  });
  it('finishes a committed receipt without rerunning the model or the mutation', async () => {
    const recovery = { claim: vi.fn(async () => ({ status: 'acquired' as const, journal: { plan: null, receipt: 'Enregistrée.' } })),
      complete: vi.fn(async () => true) };
    const agent = { consult: vi.fn(async () => {}) };
    const perform = vi.fn();
    const conversations = { getSessionItems: vi.fn(async () => []), release: vi.fn() };
    const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, conversations as never,
      () => '00000000-0000-4000-8000-000000000003', { perform, confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn() }, recovery as never);
    expect(await assistant.ask('actor', 'household', 'Ajoute 1 portion de soupe dans tiroir haut', async () => true, 'session', request))
      .toBe('Enregistrée.');
    expect(recovery.complete).toHaveBeenCalledWith(expect.objectContaining({ assistantMessage: 'Enregistrée.', requestId }));
    expect(perform).not.toHaveBeenCalled();
    expect(agent.consult).not.toHaveBeenCalled();
  });

  it('resumes with the server-held message and finishes a committed receipt without rerunning stock', async () => {
    const recovery = { resume: vi.fn(async () => ({ status: 'acquired' as const,
      message: 'Ajoute 1 portion de soupe dans tiroir haut', journal: { plan: null, receipt: 'Enregistrée.' } })),
      complete: vi.fn(async () => true) };
    const agent = { consult: vi.fn(async () => {}) };
    const perform = vi.fn();
    const conversations = { getSessionItems: vi.fn(async () => []), release: vi.fn() };
    const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, conversations as never,
      () => '00000000-0000-4000-8000-000000000003', { perform, confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn() }, recovery as never);
    expect(await assistant.resume('actor', 'household', 'session', request)).toBe('Enregistrée.');
    expect(recovery.complete).toHaveBeenCalledWith(expect.objectContaining({ requestId, assistantMessage: 'Enregistrée.' }));
    expect(perform).not.toHaveBeenCalled();
    expect(agent.consult).not.toHaveBeenCalled();
  });

  it('resumes a frozen plan without consulting the model again', async () => {
    const recovery = { claim: vi.fn(async () => ({ status: 'acquired' as const,
      journal: { plan: { value: { version: 1 }, expiresAt: '2027-01-01T00:00:00Z' }, receipt: null } })),
      complete: vi.fn(async () => true) };
    const agent = { consult: vi.fn(async () => {}), propose: vi.fn(async () => 'unexpected') };
    const resume = vi.fn(async () => 'Reprise enregistrée.');
    const conversations = { getSessionItems: vi.fn(async () => []), release: vi.fn() };
    const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, conversations as never,
      () => '00000000-0000-4000-8000-000000000003',
      { perform: vi.fn(), confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn(), resume }, recovery as never);
    expect(await assistant.ask('actor', 'household', 'Peux-tu ajouter 1 portion de soupe dans tiroir haut ?', async () => true, 'session', request))
      .toBe('Reprise enregistrée.');
    expect(resume).toHaveBeenCalledOnce();
    expect(agent.propose).not.toHaveBeenCalled();
    expect(agent.consult).not.toHaveBeenCalled();
  });

});
