import { describe, expect, it, vi } from 'vitest';
import { functionCall, ScriptedModel } from '@openai/agents/testing';

const { Assistant, AssistantUnavailable } = await import(new URL('../dist/assistant/application/assistant.js', import.meta.url).href) as typeof import('../src/assistant/application/assistant.js');
const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');

describe('authorized assistant reads', () => {
  it('renders only the result of the product tool', async () => {
    const model = new ScriptedModel([[functionCall('rechercher_produits', { search: 'pois' }, { callId: 'p' })]]);
    const reads = { authorize: vi.fn(async () => true), list: vi.fn(async () => []),
      searchProducts: vi.fn(async () => [{ id: 'p1', name: 'Petits pois', aliases: [] }]) };
    const assistant = new Assistant(createInventoryAssistant(model), reads);
    const result = await assistant.ask('actor', 'household', 'Cherche pois');
    expect(result).toContain('Petits pois');
    expect(reads.searchProducts).toHaveBeenCalledWith('actor', 'household', 'pois');
  });

  it.each([
    ['structure_congelateurs', 'freezerStructure', [{ name: 'Cuisine', locations: [] }], 'Cuisine'],
    ['historique_stock', 'stockHistory', [{ operation: 'ADD', occurredAt: '2026-01-01' }], '2026-01-01'],
  ] as const)('renders verified %s results', async (tool, method, values, expected) => {
    const model = new ScriptedModel([[functionCall(tool, {}, { callId: 'read' })]]);
    const read = vi.fn(async () => values);
    const assistant = new Assistant(createInventoryAssistant(model), {
      authorize: async () => true, list: async () => [], [method]: read,
    });
    expect(await assistant.ask('actor', 'household', 'Consulte')).toContain(expected);
    expect(read).toHaveBeenCalledWith('actor', 'household');
  });

  it('does not disclose results when membership is revoked between tool calls', async () => {
    const authorize = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const list = vi.fn(async () => []);
    const model = new ScriptedModel([[functionCall('consulter_stock', {}, { callId: 's' })]]);
    const assistant = new Assistant(createInventoryAssistant(model), { authorize, list });
    await expect(assistant.ask('actor', 'household', 'Stock ?')).rejects.toBeInstanceOf(AssistantUnavailable);
    expect(list).not.toHaveBeenCalled();
  });

  it.each([
    ['actor', 'someone'], ['householdId', 'foreign'], ['sessionId', 'other-session'], ['role', 'OWNER'],
  ])('rejects a model-supplied %s before reading products', async (field, value) => {
    const model = new ScriptedModel([[functionCall('rechercher_produits', {
      search: 'pois', [field]: value,
    }, { callId: 'p' })]]);
    const searchProducts = vi.fn(async () => []);
    const assistant = new Assistant(createInventoryAssistant(model), { authorize: async () => true, list: async () => [], searchProducts });
    await expect(assistant.ask('actor', 'household', 'Cherche')).rejects.toThrow('Assistant provider unavailable');
    expect(searchProducts).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it('does not return or persist facts if the session is revoked during a read', async () => {
    const model = new ScriptedModel([[functionCall('consulter_stock', {}, { callId: 's' })]]);
    let valid = true;
    const complete = vi.fn(async () => true);
    const conversations = {
      claim: async () => ({ status: 'acquired' as const, conversationId: 'c', runId: 'r' }),
      getSessionItems: async () => [], list: async () => [], complete,
      release: async () => true, delete: async () => true,
    };
    const assistant = new Assistant(createInventoryAssistant(model), {
      authorize: async () => true,
      list: async () => { valid = false; return [{ product: 'Private', quantity: '1', location: 'A' }]; },
    }, conversations);
    await expect(assistant.ask('actor', 'household', 'Stock ?', async () => valid)).rejects.toBeInstanceOf(AssistantUnavailable);
    expect(complete).not.toHaveBeenCalled();
  });

  it('only displays complete records when results exceed the response budget', async () => {
    const model = new ScriptedModel([[functionCall('rechercher_produits', { search: '' }, { callId: 'p' })]]);
    const product = { name: 'A'.repeat(8000), aliases: ['end-marker'] };
    const assistant = new Assistant(createInventoryAssistant(model), {
      authorize: async () => true, list: async () => [], searchProducts: async () => [product],
    });
    const result = await assistant.ask('actor', 'household', 'Cherche');
    expect(result).not.toContain('AAAA');
    expect(result).toContain('Affichage limité');
  });

  it('rejects a revoked session before a tool reads data', async () => {
    const model = new ScriptedModel([[functionCall('consulter_stock', {}, { callId: 's' })]]);
    const list = vi.fn(async () => []);
    const assistant = new Assistant(createInventoryAssistant(model), { authorize: async () => true, list });
    await expect(assistant.ask('actor', 'household', 'Stock ?', async () => false)).rejects.toBeInstanceOf(AssistantUnavailable);
    expect(list).not.toHaveBeenCalled();
  });
});
