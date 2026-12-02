import { afterEach, describe, expect, it, vi } from 'vitest';
import { assistantMessage, functionCall, modelError, ScriptedModel } from '@openai/agents/testing';

const { Assistant, AssistantUnavailable } = await import(new URL('../dist/assistant/application/assistant.js', import.meta.url).href) as typeof import('../src/assistant/application/assistant.js');
const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');

afterEach(() => vi.restoreAllMocks());

describe('assistant application', () => {
  it('uses the authorized inventory reader and renders only verified facts', async () => {
    const inventory = { authorize: vi.fn(async (actor: string, householdId: string) => {
      expect(actor).toBe('actor-1');
      expect(householdId).toBe('household-1');
      return true;
    }), list: vi.fn(async (actor: string, householdId: string) => {
      expect(actor).toBe('actor-1');
      expect(householdId).toBe('household-1');
      return [{ product: 'Petits pois', quantity: '2 boîtes', location: 'Tiroir 1' }];
    }) };
    const assistant = new Assistant({ consult: async (_message, read) => {
      await read();
    } }, inventory);

    await expect(assistant.ask('actor-1', 'household-1', '  Que reste-t-il ?  ')).resolves.toBe(
      'Voici le stock de ce foyer :\n- Petits pois — 2 boîtes — Tiroir 1');
    expect(inventory.list).toHaveBeenCalledTimes(1);
  });

  it('asks for a usable inventory question when the model chooses no tool', async () => {
    const assistant = new Assistant({ consult: async () => {} }, { authorize: async () => true, list: vi.fn() });
    await expect(assistant.ask('actor-1', 'household-1', 'Bonjour')).resolves.toContain('Que souhaites-tu savoir');
  });

  it('does not turn a missing authorized inventory into an empty stock claim', async () => {
    const assistant = new Assistant({ consult: async (_message, read) => { await read(); } },
      { authorize: async () => true, list: async () => null });
    await expect(assistant.ask('actor-1', 'household-1', 'Que reste-t-il ?')).rejects.toBeInstanceOf(AssistantUnavailable);
  });

  it('states that a successfully read empty inventory is empty', async () => {
    const assistant = new Assistant({ consult: async (_message, read) => { await read(); } },
      { authorize: async () => true, list: async () => [] });
    await expect(assistant.ask('actor-1', 'household-1', 'Que reste-t-il ?')).resolves.toBe('Le stock de ce foyer est vide.');
  });

  it('validates message length before invoking the model', async () => {
    const consult = vi.fn();
    const assistant = new Assistant({ consult }, { authorize: async () => true, list: vi.fn() });
    await expect(assistant.ask('actor-1', 'household-1', '  ')).rejects.toThrow(TypeError);
    await expect(assistant.ask('actor-1', 'household-1', 'x'.repeat(1001))).rejects.toThrow(TypeError);
    expect(consult).not.toHaveBeenCalled();
  });

  it('rejects unauthorized household requests before calling the model', async () => {
    const consult = vi.fn();
    const assistant = new Assistant({ consult }, { authorize: async () => false, list: vi.fn() });
    await expect(assistant.ask('actor-1', 'other-household', 'Que reste-t-il ?')).rejects.toBeInstanceOf(AssistantUnavailable);
    expect(consult).not.toHaveBeenCalled();
  });

  it('bounds large deterministic inventory replies and tells the user to open the full inventory', async () => {
    const positions = Array.from({ length: 250 }, (_, index) => ({
      product: `Produit ${index} ${'a'.repeat(100)}`, quantity: 'quantité inconnue', location: `Tiroir ${index}`,
    }));
    const assistant = new Assistant({ consult: async (_message, read) => { await read(); } },
      { authorize: async () => true, list: async () => positions });
    const answer = await assistant.ask('actor-1', 'household-1', 'Que reste-t-il ?');
    expect(answer.length).toBeLessThanOrEqual(8000);
    expect(answer).toContain('inventaire complet');
    expect(answer).not.toContain('Produit 249');
  });
});

describe('OpenAI Agents SDK adapter', () => {
  it('calls the typed inventory tool without sending inventory details back to the model', async () => {
    const model = new ScriptedModel([[
      functionCall('consulter_stock', {}, { callId: 'call-stock' }),
    ]]);
    const adapter = createInventoryAssistant(model);
    const readInventory = vi.fn(async () => [{ product: 'Haricots', quantity: '1 sachet', location: 'Bac A' }]);

    await expect(adapter.consult('Que reste-t-il ?', readInventory)).resolves.toBeUndefined();
    expect(readInventory).toHaveBeenCalledTimes(1);
    expect(model.firstCall?.request.modelSettings?.maxTokens).toBe(96);
    expect(JSON.stringify(model.firstCall?.request.input)).not.toContain('Haricots');
    model.assertComplete();
  });

  it('does not claim inventory facts when the model does not call the tool', async () => {
    const model = new ScriptedModel([[assistantMessage('Il reste 99 steaks.')]]);
    const adapter = createInventoryAssistant(model);
    const readInventory = vi.fn();

    await expect(adapter.consult('Combien de steaks ?', readInventory)).resolves.toBeUndefined();
    expect(readInventory).not.toHaveBeenCalled();
    model.assertComplete();
  });

  it('surfaces provider failure for the feature to handle without changing manual flows', async () => {
    const model = new ScriptedModel([modelError(new Error('provider failed'))]);
    const adapter = createInventoryAssistant(model);
    await expect(adapter.consult('Que reste-t-il ?', async () => [])).rejects.toThrow('Assistant provider unavailable');
  });

  it('preserves household authorization errors raised while executing the SDK tool', async () => {
    const model = new ScriptedModel([[
      functionCall('consulter_stock', {}, { callId: 'call-stock' }),
    ]]);
    const adapter = createInventoryAssistant(model);
    await expect(adapter.consult('Que reste-t-il ?', async () => { throw new AssistantUnavailable(); }))
      .rejects.toBeInstanceOf(AssistantUnavailable);
  });
});
