import { describe, expect, it, vi } from 'vitest';

const { Assistant } = await import(new URL('../dist/assistant/application/assistant.js', import.meta.url).href) as typeof import('../src/assistant/application/assistant.js');
const { createInventoryAssistant } = await import(
  new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href
) as typeof import('../src/assistant/infrastructure/openai-assistant.js');
const { AssistantCallFailure, AssistantQuotaExceeded } = await import(
  new URL('../dist/assistant/application/metering.js', import.meta.url).href
) as typeof import('../src/assistant/application/metering.js');

const conversationId = '00000000-0000-4000-8000-000000000001';
const requestId = '00000000-0000-4000-8000-000000000002';
const request = { conversationId, requestId };

describe('durable assistant request routing', () => {
  it.each([
    [new AssistantQuotaExceeded('daily-limit'), 'La limite quotidienne de l’assistant est atteinte.'],
    [new AssistantQuotaExceeded('user-budget'), 'Le budget mensuel de ton assistant est atteint.'],
    [new AssistantQuotaExceeded('global-budget'), 'Le budget mensuel global de l’assistant est atteint.'],
  ])('persists specific admission guidance through the existing completion contract: %s', async (failure, message) => {
    const journal = { receipt: null, plan: null };
    const runs = { start: vi.fn(async () => ({ status: 'acquired', journal })), append: vi.fn(async () => true), fail: vi.fn() };
    const recovery = { complete: vi.fn<(input: { assistantMessage: string }) => Promise<boolean>>().mockResolvedValue(true) };
    const assistant = new Assistant({ consult: async () => { throw failure; } }, { authorize: async () => true, list: vi.fn() },
      { getSessionItems: vi.fn(async () => []), release: vi.fn() } as never, undefined, undefined, recovery as never, runs as never);
    await expect(assistant.startRun('actor', 'household', 'session', request, 'Montre le stock', async () => true)).resolves.toBe(requestId);
    await vi.waitFor(() => expect(recovery.complete).toHaveBeenCalledOnce());
    const answer = recovery.complete.mock.calls[0][0].assistantMessage;
    expect(answer).toContain(message);
    expect(answer).toContain('l’inventaire et l’historique');
    expect(runs.append).toHaveBeenCalledWith(expect.objectContaining({ requestId }), [{ type: 'text.delta', payload: { delta: answer } }]);
    expect(runs.fail).not.toHaveBeenCalled();
  });

  it('reports missing quota configuration without completing the recoverable request', async () => {
    const journal = { receipt: null, plan: null };
    const runs = { start: vi.fn(async () => ({ status: 'acquired', journal })), append: vi.fn(async () => true), fail: vi.fn() };
    const recovery = { complete: vi.fn() };
    const assistant = new Assistant({ consult: async () => { throw new AssistantCallFailure('configuration'); } },
      { authorize: async () => true, list: vi.fn() }, { getSessionItems: vi.fn(async () => []), release: vi.fn() } as never,
      undefined, undefined, recovery as never, runs as never);
    await assistant.startRun('actor', 'household', 'session', request, 'Montre le stock', async () => true);
    await vi.waitFor(() => expect(runs.fail).toHaveBeenCalledOnce());
    expect(recovery.complete).not.toHaveBeenCalled();
    expect(runs.append).toHaveBeenCalledWith(expect.objectContaining({ requestId }), [expect.objectContaining({
      type: 'text.delta', payload: { delta: expect.stringContaining('configuration des quotas') },
    })]);
  });

  it.each([
    [new AssistantCallFailure('reservation'), 'unavailable'],
    [new AssistantCallFailure('transport'), 'provider_outcome_unknown'],
    [new AssistantCallFailure('response'), 'provider_result_unavailable'],
    [new Error('PRIVATE_SYNTHETIC_FAILURE'), 'unavailable'],
  ])('keeps failures with no verified result recoverable: %s', async (failure, code) => {
    const journal = { receipt: null, plan: null };
    const runs = { start: vi.fn(async () => ({ status: 'acquired', journal })), append: vi.fn(async () => true), fail: vi.fn() };
    const recovery = { complete: vi.fn() };
    const observation = vi.fn();
    const assistant = new Assistant({ consult: async () => { throw failure; } }, { authorize: async () => true, list: vi.fn() },
      { getSessionItems: vi.fn(async () => []), release: vi.fn() } as never, undefined, undefined, recovery as never,
      runs as never, 60_000, observation);
    await assistant.startRun('actor', 'household', 'session', request, 'PRIVATE_SYNTHETIC_QUESTION', async () => true);
    await vi.waitFor(() => expect(runs.fail).toHaveBeenCalledWith(expect.objectContaining({ requestId }), code));
    expect(runs.append).not.toHaveBeenCalled();
    expect(recovery.complete).not.toHaveBeenCalled();
    expect(JSON.stringify(observation.mock.calls)).not.toContain('PRIVATE_SYNTHETIC');
  });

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

  it.each([true, false])('recovers after an incomplete provider response without another provider call (usage: %s)', async (hasUsage) => {
    const privateMessage = 'PRIVATE_SYNTHETIC_QUESTION';
    const observation = vi.fn();
    const observedError = Promise.withResolvers<string>();
    const transport = vi.fn<typeof fetch>(async () => Response.json({
      id: 'resp_private_fixture', status: 'incomplete', output: [], incomplete_details: { reason: 'max_output_tokens' },
      usage: hasUsage ? { input_tokens: 101, output_tokens: 96, total_tokens: 197,
        input_tokens_details: { cached_tokens: 90 }, output_tokens_details: { reasoning_tokens: 96 } } : null,
      metadata: { private: 'PRIVATE_SYNTHETIC_RESPONSE' },
    }, { headers: { 'x-request-id': 'req_private_fixture' } }));
    vi.stubGlobal('fetch', transport);
    let quotaState: 'reserved' | 'already-dispatched' | 'already-reconciled' | undefined;
    const settings = { model: 'test-model', promptVersion: 'p1', tariffVersion: 't1', maxToolCalls: 15, maxTurns: 8, timeoutMs: 60_000,
      prices: { input: 1_000_000, cachedInput: 100_000, cacheWrite: 1_250_000, output: 2_000_000 },
      limits: { dailyInteractions: 30, userMonthlyBudgetMicros: 2_000_000, globalMonthlyBudgetMicros: 10_000_000 } };
    const quota = {
      reserve: vi.fn(async () => quotaState ?? (quotaState = 'reserved')),
      dispatch: vi.fn(async () => { quotaState = 'already-dispatched'; return true; }),
      reconcile: vi.fn(async () => { quotaState = 'already-reconciled'; return true; }),
      recordProviderReceipt: vi.fn(async () => true),
    };
    const agent = createInventoryAssistant('test-model', 'synthetic-key', { quota, settings });
    const journal = { receipt: null, plan: null };
    const recovery = { resume: vi.fn(async () => ({ status: 'acquired', journal, message: privateMessage, streaming: true })),
      complete: vi.fn(async () => true) };
    const runs = { start: vi.fn(async () => ({ status: 'acquired', journal })), append: vi.fn(async () => true),
      fail: vi.fn(async (_scope: unknown, code: string) => { observedError.resolve(code); }) };
    const conversations = { getSessionItems: vi.fn(async () => []), release: vi.fn(async () => true) };
    const inventory = { authorize: vi.fn(async () => true), list: vi.fn(async () => []) };
    const perform = vi.fn();
    const firstAttempt = '00000000-0000-4000-8000-000000000003';
    const secondAttempt = '00000000-0000-4000-8000-000000000004';
    const attempt = vi.fn().mockReturnValueOnce(firstAttempt).mockReturnValueOnce(secondAttempt);
    const assistant = new Assistant(agent, inventory, conversations as never, attempt,
      { perform, confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn() }, recovery as never, runs as never, 60_000, observation);
    try {
      await expect(assistant.startRun('actor-fixture', 'household-fixture', 'session-fixture', request, privateMessage, async () => true))
        .resolves.toBe(requestId);
      await expect(observedError.promise).resolves.toBe(hasUsage ? 'provider_result_unavailable' : 'provider_outcome_unknown');
      expect(recovery.complete).not.toHaveBeenCalled();
      const answer = await assistant.resume('actor-fixture', 'household-fixture', 'session-fixture', request);
      expect(answer).toContain('Consulte le stock et l’historique');
      expect(answer).not.toContain('quota');
      expect(recovery.complete).toHaveBeenCalledOnce();
      expect(recovery.complete).toHaveBeenCalledWith(expect.objectContaining({ requestId, runId: secondAttempt, assistantMessage: answer }));
      expect(transport).toHaveBeenCalledOnce();
      expect(quota.dispatch).toHaveBeenCalledOnce();
      expect(quota.reconcile).toHaveBeenCalledTimes(hasUsage ? 1 : 0);
      expect(quota.recordProviderReceipt).toHaveBeenCalledTimes(hasUsage ? 0 : 1);
      expect(inventory.list).not.toHaveBeenCalled();
      expect(perform).not.toHaveBeenCalled();
      expect(observation.mock.calls).toEqual([
        [{ stage: 'execute', reason: hasUsage ? 'response' : 'usage', attemptId: firstAttempt }],
        [{ stage: 'execute', reason: hasUsage ? 'already-reconciled' : 'already-dispatched', attemptId: secondAttempt }],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

});
