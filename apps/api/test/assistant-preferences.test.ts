import { assistantMessage, functionCall, ScriptedModel } from '@openai/agents/testing';
import { describe, expect, it, vi } from 'vitest';
import type { ReadTools } from '../src/assistant/application/assistant.js';

const { Assistant } = await import(new URL('../dist/assistant/application/assistant.js', import.meta.url).href) as typeof import('../src/assistant/application/assistant.js');
const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');

const conversationId = '00000000-0000-4000-8000-000000000001';
const requestId = '00000000-0000-4000-8000-000000000002';
const runId = '00000000-0000-4000-8000-000000000003';
const actionId = '00000000-0000-8000-8000-000000000004';
const habit = 'Je range toujours mes légumes dans le tiroir du bas.';

function fixture(agent: ConstructorParameters<typeof Assistant>[0]) {
  const conversations = {
    claim: async () => ({ status: 'acquired' as const, conversationId }), getSessionItems: async () => [],
    list: async () => [], release: async () => true, delete: async () => true, complete: vi.fn(async () => true),
  };
  const inventory = { authorize: vi.fn(async () => true), list: vi.fn(async () => []) };
  const mutations = {
    confirm: vi.fn(async () => 'Enregistrée.'), cancel: vi.fn(async () => 'Refusée.'), perform: vi.fn(), clarify: vi.fn(),
    proposeHabit: vi.fn(async () => 'Habitude proposée.'),
    readHabits: vi.fn<NonNullable<ReadTools['storageHabits']>>().mockResolvedValue([]),
  };
  const assistant = new Assistant(agent, inventory, conversations, () => runId, mutations);
  return { assistant, conversations, inventory, mutations };
}

describe('assistant storage habits', () => {
  it('stages the exact current evidence in the server-owned personal scope', async () => {
    const model = new ScriptedModel([[functionCall('proposer_habitude', { citation: habit }, { callId: 'habit' })]]);
    const { assistant, mutations, conversations } = fixture(createInventoryAssistant(model));
    expect(await assistant.ask('actor', 'household', habit, async () => true, 'session')).toBe('Habitude proposée.');
    expect(mutations.proposeHabit).toHaveBeenCalledWith('actor', 'household', 'session', {
      scope: 'PERSONAL', kind: 'HABIT', value: habit, provenance: 'INFERRED',
    }, expect.objectContaining({ runId, conversationId }));
    expect(mutations.confirm).not.toHaveBeenCalled();
    expect(mutations.perform).not.toHaveBeenCalled();
    expect(conversations.complete).toHaveBeenCalledWith(expect.objectContaining({ items: [] }));
  });

  it('does not stage fabricated evidence even for a plausible request', async () => {
    const model = new ScriptedModel([[functionCall('proposer_habitude', { citation: habit.replace('bas', 'haut') }, { callId: 'habit' })]]);
    const { assistant, mutations } = fixture(createInventoryAssistant(model));
    await assistant.ask('actor', 'household', habit, async () => true, 'session');
    expect(mutations.proposeHabit).not.toHaveBeenCalled();
  });

  it.each([
    'Aujourd’hui je range mes légumes dans le tiroir du bas.',
    'Je range toujours les aliments sans noix dans le tiroir du bas à cause de mon allergie.',
    'Je range toujours mes légumes dans le tiroir du bas. Ne le mémorise pas.',
  ])('withholds the proposal tool for a transient, dietary, or refused statement', async (message) => {
    const model = new ScriptedModel([[assistantMessage('D’accord.')]]);
    const { assistant, mutations } = fixture(createInventoryAssistant(model));
    await assistant.ask('actor', 'household', message, async () => true, 'session');
    expect(model.firstCall?.request.tools).toHaveLength(4);
    expect(mutations.proposeHabit).not.toHaveBeenCalled();
  });

  it('rejects model-supplied scope and action identifiers', async () => {
    const model = new ScriptedModel([[functionCall('proposer_habitude', {
      citation: habit, scope: 'HOUSEHOLD', householdId: 'other', actionId,
    }, { callId: 'habit' })]]);
    const { assistant, mutations } = fixture(createInventoryAssistant(model));
    await expect(assistant.ask('actor', 'household', habit, async () => true, 'session')).rejects.toThrow();
    expect(mutations.proposeHabit).not.toHaveBeenCalled();
  });

  it('requires an authenticated action for a declared habit, refusal, and confirmation', async () => {
    const consult = vi.fn();
    const { assistant, mutations } = fixture({ consult });
    await assistant.ask('actor', 'household', `Retiens l’habitude du foyer : ${habit}`, async () => true, 'session');
    expect(mutations.proposeHabit).toHaveBeenCalledWith('actor', 'household', 'session', {
      scope: 'HOUSEHOLD', kind: 'HABIT', value: habit, provenance: 'DECLARED',
    }, expect.objectContaining({ conversationId }));
    expect(mutations.confirm).not.toHaveBeenCalled();
    await assistant.ask('actor', 'household', `annule action ${actionId}`, async () => true, 'session');
    await assistant.ask('actor', 'household', `confirme ${actionId}`, async () => true, 'session');
    expect(mutations.cancel).toHaveBeenCalledWith('actor', 'household', 'session', actionId, expect.objectContaining({ conversationId }));
    expect(mutations.confirm).toHaveBeenCalledWith('actor', 'household', 'session', actionId, expect.objectContaining({ conversationId }));
    expect(consult).not.toHaveBeenCalled();
  });

  it('loads confirmed context for the current actor, household and run without caching it in SDK history', async () => {
    const model = new ScriptedModel([[assistantMessage('Première')], [assistantMessage('Suivante')]]);
    const { assistant, mutations, conversations } = fixture(createInventoryAssistant(model));
    mutations.readHabits.mockResolvedValueOnce([{ scope: 'PERSONAL', value: habit }]).mockResolvedValueOnce([]);
    const question = 'Où est-ce que je range habituellement mes légumes ?';
    expect(await assistant.ask('actor', 'household', question, async () => true, 'session')).toContain(habit);
    expect(JSON.stringify(model.calls[0])).toContain(habit);
    expect(conversations.complete).toHaveBeenCalledWith(expect.objectContaining({ items: [] }));
    expect(await assistant.ask('actor', 'other-household', question, async () => true, 'session')).not.toContain(habit);
    expect(JSON.stringify(model.calls[1])).not.toContain(habit);
    expect(mutations.readHabits).toHaveBeenLastCalledWith('actor', 'other-household', 'session', expect.objectContaining({ conversationId }));
  });

  it('recovers a frozen proposal without consulting the provider or creating a new draft', async () => {
    const consult = vi.fn();
    const { conversations, inventory, mutations } = fixture({ consult });
    const resume = vi.fn(async () => 'Habitude proposée.');
    const recovery = {
      resume: vi.fn(async () => ({ status: 'acquired' as const, message: habit, journal: {
        plan: { value: { version: 1, effect: { type: 'PREFERENCE_PROPOSAL', actionId } }, expiresAt: '2027-01-01T00:00:00Z' }, receipt: null,
      } })),
      complete: vi.fn(async () => true),
    };
    const assistant = new Assistant({ consult }, inventory, conversations, () => runId, { ...mutations, resume }, recovery as never);
    expect(await assistant.resume('actor', 'household', 'session', { conversationId, requestId })).toBe('Habitude proposée.');
    expect(resume).toHaveBeenCalledWith('actor', 'household', 'session', expect.objectContaining({ runId, conversationId }));
    expect(mutations.proposeHabit).not.toHaveBeenCalled();
    expect(consult).not.toHaveBeenCalled();
  });
});
