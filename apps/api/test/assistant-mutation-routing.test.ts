import { describe, expect, it, vi } from 'vitest';

const { Assistant } = await import(new URL('../dist/assistant/application/assistant.js', import.meta.url).href) as typeof import('../src/assistant/application/assistant.js');

describe('conversation mutation routing', () => {
  it('routes a supported explicit request through the server mutation service', async () => {
    const perform = vi.fn(async () => 'Stock ajouté.');
    const agent = { consult: vi.fn(async () => {}) };
    const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, undefined,
      () => 'run', { perform, confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn() });
    expect(await assistant.ask('actor', 'household', 'Ajoute 2 portions de petits pois dans tiroir haut', async () => true, 'session'))
      .toBe('Stock ajouté.');
    expect(perform).toHaveBeenCalledOnce();
    expect(agent.consult).not.toHaveBeenCalled();
  });

  it('routes an explicit cancellation to the exact pending action', async () => {
    const actionId = '00000000-0000-4000-8000-000000000001';
    const cancel = vi.fn(async () => 'Annulée.');
    const assistant = new Assistant({ consult: vi.fn() }, { authorize: async () => true, list: async () => [] }, undefined,
      () => 'run', { perform: vi.fn(), confirm: vi.fn(), cancel, clarify: vi.fn() });
    expect(await assistant.ask('actor', 'household', `annule action ${actionId}`, async () => true, 'session')).toBe('Annulée.');
    expect(cancel).toHaveBeenCalledWith('actor', 'household', 'session', actionId, expect.objectContaining({ runId: 'run' }));
  });

  it('routes a clarification to the specified server-owned pending slot', async () => {
    const clarificationId = '00000000-0000-4000-8000-000000000001';
    const clarify = vi.fn(async () => 'Précision prise en compte.');
    const assistant = new Assistant({ consult: vi.fn() }, { authorize: async () => true, list: async () => [] }, undefined,
      () => 'run', { perform: vi.fn(), confirm: vi.fn(), cancel: vi.fn(), clarify });
    const answer = await assistant.ask('actor', 'household', `précise ${clarificationId} 1 : consomme 1 portion de soupe dans tiroir haut`,
      async () => true, 'session');
    expect(answer).toBe('Précision prise en compte.');
    expect(clarify).toHaveBeenCalledWith('actor', 'household', 'session', clarificationId, 1, expect.arrayContaining([
      expect.objectContaining({ operation: 'CONSUME', product: 'soupe', source: 'tiroir haut' }),
    ]), expect.objectContaining({ runId: 'run' }));
  });

  it('does not execute an intention expressed in the future', async () => {
    const perform = vi.fn();
    const agent = { consult: vi.fn(async () => {}) };
    const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, undefined,
      () => 'run', { perform, confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn() });
    await assistant.ask('actor', 'household', 'Demain je vais ajouter 2 portions de petits pois', async () => true, 'session');
    expect(perform).not.toHaveBeenCalled();
  });
  it.each(['Ajoute 2 portions de soupe', 'Annule la dernière opération', 'Corrige petits pois à 2'])(
    'routes an incomplete request to targeted clarification: %s', async (message) => {
      const perform = vi.fn(async () => 'Quelle précision ?');
      const agent = { consult: vi.fn(async () => {}) };
      const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, undefined,
        () => 'run', { perform, confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn() });
      expect(await assistant.ask('actor', 'household', message, async () => true, 'session')).toBe('Quelle précision ?');
      expect(perform).toHaveBeenCalledOnce();
      expect(agent.consult).not.toHaveBeenCalled();
    },
  );

  it('keeps the complete slot when routing a compound request with a missing consumption unit', async () => {
    const perform = vi.fn(async () => 'Quelle unité pour cette quantité ?');
    const agent = { consult: vi.fn(async () => {}) };
    const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, undefined,
      () => 'run', { perform, confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn() });
    const message = 'Ajoute 1 portion de fraises dans tiroir haut puis consomme 2 de soupe dans tiroir bas';
    expect(await assistant.ask('actor', 'household', message, async () => true, 'session')).toContain('Quelle unité');
    expect(perform).toHaveBeenCalledWith('actor', 'household', 'session', [
      { operation: 'ADD', product: 'fraises', destination: 'tiroir haut', amount: { kind: 'EXACT', value: '1', unit: 'portion' } },
      { operation: 'CONSUME', product: 'soupe', source: 'tiroir bas', amount: { kind: 'MISSING_UNIT', value: '2' } },
    ], expect.objectContaining({ runId: 'run' }));
    expect(agent.consult).not.toHaveBeenCalled();
  });

  it('routes a polite request for consumption with a missing unit without the model', async () => {
    const perform = vi.fn(async () => 'Quelle unité pour cette quantité ?');
    const propose = vi.fn();
    const agent = { consult: vi.fn(async () => {}), propose: vi.fn() };
    const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, undefined,
      () => 'run', { perform, confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn(), propose });
    expect(await assistant.ask('actor', 'household', 'Peux-tu consommer 2 de soupe dans tiroir bas ?', async () => true, 'session'))
      .toContain('Quelle unité');
    expect(perform).toHaveBeenCalledWith('actor', 'household', 'session', [
      { operation: 'CONSUME', product: 'soupe', source: 'tiroir bas', amount: { kind: 'MISSING_UNIT', value: '2' } },
    ], expect.objectContaining({ runId: 'run' }));
    expect(agent.consult).not.toHaveBeenCalled();
    expect(agent.propose).not.toHaveBeenCalled();
    expect(propose).not.toHaveBeenCalled();
  });

  it.each([
    'Consomme 1 portion de soupe dans une demi-heure',
    'Peux-tu consommer 1 portion de soupe dans une demi-heure ?',
    'précise 00000000-0000-4000-8000-000000000001 1 : consomme 1 portion de soupe dans une demi-heure',
  ])('cannot mutate, create a proposal, or advance clarification with a delayed action: %s', async (message) => {
    const perform = vi.fn();
    const propose = vi.fn();
    const clarify = vi.fn();
    const agent = { consult: vi.fn(async () => {}), propose: vi.fn() };
    const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, undefined,
      () => 'run', { perform, confirm: vi.fn(), cancel: vi.fn(), clarify, propose });
    await assistant.ask('actor', 'household', message, async () => true, 'session');
    expect(perform).not.toHaveBeenCalled();
    expect(agent.propose).not.toHaveBeenCalled();
    expect(propose).not.toHaveBeenCalled();
    expect(clarify).not.toHaveBeenCalled();
  });

  it('clarifies polite requests without a model proposal adapter', async () => {
    const perform = vi.fn(async () => 'Quelle unité ?');
    const assistant = new Assistant({ consult: vi.fn(async () => {}) }, { authorize: async () => true, list: async () => [] }, undefined,
      () => 'run', { perform, confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn() });
    expect(await assistant.ask('actor', 'household', 'Peux-tu consommer 2 de soupe dans tiroir bas ?', async () => true, 'session'))
      .toContain('Quelle unité');
    expect(perform).toHaveBeenCalledOnce();
  });

  it.each([
    'Consomme 1 portion de soupe dans le futur',
    'Peux-tu consommer 1 portion de soupe dans le futur ?',
    'Précise 00000000-0000-4000-8000-000000000001 1 : consomme 1 portion de soupe dans le futur',
    'Ajoute 1 portion de fraises dans tiroir haut puis consomme 1 portion de soupe dans le futur',
  ])('clarifies an unmarked ambiguous reference without a mutation or a model call: %s', async (message) => {
    const mutations = { perform: vi.fn(), confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn(), propose: vi.fn() };
    const agent = { consult: vi.fn(async () => {}), propose: vi.fn() };
    const assistant = new Assistant(agent, { authorize: async () => true, list: async () => [] }, undefined,
      () => 'run', mutations);
    const answer = await assistant.ask('actor', 'household', message, async () => true, 'session');
    expect(answer).toContain('«');
    expect(answer).toContain('identifiant');
    expect(mutations.perform).not.toHaveBeenCalled();
    expect(mutations.propose).not.toHaveBeenCalled();
    expect(mutations.clarify).not.toHaveBeenCalled();
    expect(agent.propose).not.toHaveBeenCalled();
    expect(agent.consult).not.toHaveBeenCalled();
  });

});
