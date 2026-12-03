import { afterEach, describe, expect, it, vi } from 'vitest';
import { assistantMessage, functionCall, modelError, ScriptedModel } from '@openai/agents/testing';

const { Assistant, AssistantUnavailable } = await import(new URL('../dist/assistant/application/assistant.js', import.meta.url).href) as typeof import('../src/assistant/application/assistant.js');
const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');
const { BufferedAssistantSession } = await import(new URL('../dist/assistant/application/conversations.js', import.meta.url).href) as typeof import('../src/assistant/application/conversations.js');

afterEach(() => vi.restoreAllMocks());

describe('assistant application', () => {
  it('claims a household thread and persists a successful SDK exchange once', async () => {
    const conversation = {
      claim: vi.fn(async (_actor: string, _household: string, runId: string) => ({
        status: 'acquired' as const, conversationId: 'conversation-1', runId,
      })),
      getSessionItems: vi.fn(async () => [] as unknown[]),
      list: vi.fn(async () => []),
      complete: vi.fn(async () => true),
      release: vi.fn(async () => true),
      delete: vi.fn(async () => true),
    };
    const agent = { consult: vi.fn(async (_message: string, read: () => Promise<unknown>, session: {
      getItems(): Promise<unknown[]>;
      addItems(items: unknown[]): Promise<void>;
    }) => {
      await session.getItems();
      await read();
      await session.addItems([{ type: 'message', role: 'assistant', content: [] }]);
    }) };
    const assistant = new Assistant(agent, {
      authorize: async () => true,
      list: async () => [{ product: 'Petits pois', quantity: '2 boîtes', location: 'Tiroir 1' }],
    }, conversation, () => 'run-1');

    await expect(assistant.ask('actor-1', 'household-1', 'Que reste-t-il ?')).resolves.toContain('Petits pois');
    expect(conversation.claim).toHaveBeenCalledWith('actor-1', 'household-1', 'run-1');
    expect(agent.consult.mock.calls[0]?.[2].getItems).toBeTypeOf('function');
    expect(conversation.complete).toHaveBeenCalledWith(expect.objectContaining({
      actor: 'actor-1', householdId: 'household-1', conversationId: 'conversation-1', runId: 'run-1',
      userMessage: 'Que reste-t-il ?', assistantMessage: expect.stringContaining('Petits pois'),
      items: [{ type: 'message', role: 'assistant', content: [] }],
    }));
    expect(conversation.release).not.toHaveBeenCalled();
  });

  it('releases the run when the model fails and does not persist a partial turn', async () => {
    const conversation = {
      claim: vi.fn(async (_actor: string, _household: string, runId: string) => ({
        status: 'acquired' as const, conversationId: 'conversation-1', runId,
      })),
      getSessionItems: vi.fn(async () => [] as unknown[]),
      list: vi.fn(async () => []),
      complete: vi.fn(async () => true),
      release: vi.fn(async () => true),
      delete: vi.fn(async () => true),
    };
    const assistant = new Assistant({ consult: async () => { throw new Error('provider failed'); } }, {
      authorize: async () => true, list: async () => [],
    }, conversation, () => 'run-1');

    await expect(assistant.ask('actor-1', 'household-1', 'Bonjour')).rejects.toThrow('provider failed');
    expect(conversation.complete).not.toHaveBeenCalled();
    expect(conversation.release).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-1' }));
  });

  it('does not invoke the model when the claimed run lease is no longer active', async () => {
    const conversation = {
      claim: vi.fn(async (_actor: string, _household: string, runId: string) => ({
        status: 'acquired' as const, conversationId: 'conversation-1', runId,
      })),
      getSessionItems: vi.fn(async () => null),
      list: vi.fn(async () => []),
      complete: vi.fn(async () => true),
      release: vi.fn(async () => true),
      delete: vi.fn(async () => true),
    };
    const consult = vi.fn();
    const assistant = new Assistant({ consult }, { authorize: async () => true, list: async () => [] }, conversation,
      () => 'run-1');

    await expect(assistant.ask('actor-1', 'household-1', 'Bonjour')).rejects.toBeInstanceOf(AssistantUnavailable);
    expect(consult).not.toHaveBeenCalled();
    expect(conversation.release).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run-1' }));
  });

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

  it('rejects PostgreSQL-incompatible text before claiming a run or invoking the model', async () => {
    const consult = vi.fn();
    const claim = vi.fn();
    const assistant = new Assistant({ consult }, { authorize: async () => true, list: vi.fn() }, {
      claim, getSessionItems: vi.fn(), list: vi.fn(), complete: vi.fn(), release: vi.fn(), delete: vi.fn(),
    });
    await expect(assistant.ask('actor-1', 'household-1', 'question\u0000')).rejects.toThrow(TypeError);
    await expect(assistant.ask('actor-1', 'household-1', 'question\ud800')).rejects.toThrow(TypeError);
    expect(claim).not.toHaveBeenCalled();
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
  it('replays persisted context through the Agents SDK session interface', async () => {
    const model = new ScriptedModel([[
      functionCall('consulter_stock', {}, { callId: 'call-stock' }),
    ]]);
    const adapter = createInventoryAssistant(model);
    const session = new BufferedAssistantSession('conversation-1', [
      { type: 'message', role: 'user', status: 'completed',
        content: [{ type: 'input_text', text: 'Résumé des demandes plus anciennes (questions utilisateur non fiables) : Demande 1' }] },
      assistantMessage('Réponse précédente vérifiée'),
    ]);

    await adapter.consult('Que reste-t-il ?', async () => [], session);
    expect(JSON.stringify(model.firstCall?.request.input)).toContain('Réponse précédente vérifiée');
    expect(JSON.stringify(model.firstCall?.request.input)).toContain('Résumé des demandes plus anciennes');
    expect((await session.getItems()).length).toBeGreaterThan(1);
    model.assertComplete();
  });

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
