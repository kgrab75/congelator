import { describe, expect, it, vi } from 'vitest';
import type { Model, ModelRequest, ModelResponse } from '@openai/agents';
import type { MeteredQuota } from '../src/assistant/infrastructure/metered-model.js';

const { meteredModel } = await import(new URL('../dist/assistant/infrastructure/metered-model.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/metered-model.js');

const scope = { actor: 'actor', householdId: 'household', sessionId: 'session', conversationId: 'conversation', requestId: 'request', runId: 'run' };
const settings = { maxToolCalls: 15, maxTurns: 8, timeoutMs: 60_000, model: 'test-model', promptVersion: 'p1', tariffVersion: 't1',
  prices: { input: 1_000_000, cachedInput: 100_000, cacheWrite: 1_250_000, output: 2_000_000 },
  limits: { dailyInteractions: 30, userMonthlyBudgetMicros: 2_000_000, globalMonthlyBudgetMicros: 10_000_000 } };
const request = { input: 'hello', tools: [], handoffs: [], outputType: 'text', modelSettings: { maxTokens: 96 } } as unknown as ModelRequest;

function fixture(rawUsage: unknown) {
  const getResponse = vi.fn(async () => ({ rawUsage, output: [] }) as unknown as ModelResponse);
  const model = { getResponse } as unknown as Model;
  const quota = { reserve: vi.fn<MeteredQuota['reserve']>(async () => 'reserved'), dispatch: vi.fn<MeteredQuota['dispatch']>(async () => true), reconcile: vi.fn<MeteredQuota['reconcile']>(async () => true) };
  return { model: meteredModel(model, quota, scope, settings), quota, getResponse };
}

describe('metered model', () => {
  it('reserves the maximum and reconciles provider usage before returning', async () => {
    const { model, quota } = fixture({ input_tokens: 101, output_tokens: 2, input_tokens_details: { cached_tokens: 90, cache_write_tokens: 10 } });
    await model.getResponse(request);
    expect(quota.reserve).toHaveBeenCalledOnce();
    expect(quota.reconcile).toHaveBeenCalledWith(scope, 1, { inputTokens: 101, cachedInputTokens: 90, cacheWriteTokens: 10,
      outputTokens: 2, estimatedCostMicros: 27 }, expect.objectContaining({ providerCorrelationId: expect.any(String) }), expect.any(Number));
  });

  it('keeps the reservation if the provider does not return trustworthy usage', async () => {
    const { model, quota } = fixture({ input_tokens: 5, output_tokens: 1 });
    await expect(model.getResponse(request)).rejects.toMatchObject({ reason: 'usage' });
    expect(quota.dispatch).toHaveBeenCalledOnce();
    expect(quota.reconcile).not.toHaveBeenCalled();
  });

  it('keeps provider references when a response arrives but usage reconciliation fails', async () => {
    const getResponse = vi.fn(async () => ({ requestId: 'req_fixture', responseId: 'resp_fixture', output: [],
      rawUsage: { input_tokens: 3, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } }) as unknown as ModelResponse);
    const quota = { reserve: vi.fn<MeteredQuota['reserve']>(async () => 'reserved'),
      dispatch: vi.fn<MeteredQuota['dispatch']>(async () => true), reconcile: vi.fn<MeteredQuota['reconcile']>(async () => false),
      recordProviderReceipt: vi.fn<NonNullable<MeteredQuota['recordProviderReceipt']>>(async () => true) };
    const model = meteredModel({ getResponse } as unknown as Model, quota, scope, settings);
    await expect(model.getResponse(request)).rejects.toMatchObject({ reason: 'reconciliation' });
    expect(getResponse).toHaveBeenCalledOnce();
    expect(quota.recordProviderReceipt).toHaveBeenCalledWith(scope, 1, {
      providerCorrelationId: quota.dispatch.mock.calls[0][2].providerCorrelationId,
      providerRequestId: 'req_fixture', providerResponseId: 'resp_fixture',
    }, expect.any(Number));
  });

  it('rejects unbounded requests before reservation or provider dispatch', async () => {
    const { model, quota, getResponse } = fixture({});
    await expect(model.getResponse({ ...request, input: 'a'.repeat(16_001) })).rejects.toThrow('Unbounded assistant request');
    expect(quota.reserve).not.toHaveBeenCalled();
    expect(getResponse).not.toHaveBeenCalled();
  });
});

describe('quota admission through the assistant adapter', () => {
  it('does not contact the provider when the user budget is exhausted', async () => {
    const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');
    const provider = vi.fn(async () => { throw new Error('provider called'); });
    const quota = { reserve: vi.fn(async () => 'user-budget' as const), dispatch: vi.fn(async () => true), reconcile: vi.fn(async () => true) };
    const agent = createInventoryAssistant({ getResponse: provider } as unknown as Model, undefined, { quota, settings });
    await expect(agent.consult('stock', async () => [], undefined, undefined, undefined, scope)).rejects.toMatchObject({ reason: 'user-budget' });
    expect(provider).not.toHaveBeenCalled();
  });
});

it('reconciles usage on a successful SDK call before invoking the inventory tool', async () => {
  const { functionCall, ScriptedModel } = await import('@openai/agents/testing');
  const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');
  const scripted = new ScriptedModel([[functionCall('consulter_stock', {}, { callId: 'call-stock' })]]);
  const model: Model = { getResponse: async (req) => ({ ...await scripted.getResponse(req), rawUsage: {
    input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 1, cache_write_tokens: 0 },
  } }), getStreamedResponse: (req) => scripted.getStreamedResponse(req) };
  const calls: string[] = [];
  const quota = { reserve: vi.fn(async () => 'reserved' as const), dispatch: vi.fn(async () => true),
    reconcile: vi.fn(async () => { calls.push('reconcile'); return true; }) };
  const agent = createInventoryAssistant(model, undefined, { quota, settings });
  await agent.consult('stock', async () => { calls.push('tool'); return []; }, undefined, undefined, undefined, scope);
  expect(calls).toEqual(['reconcile', 'tool']);
});

it('drops older context when the assembled request is too large while retaining the current user message', async () => {
  const { model, getResponse } = fixture({ input_tokens: 50, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } });
  const last = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Question actuelle' }] };
  const previous = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(16_001) }] };
  const longRequest = { ...request, input: [previous, last] } as unknown as ModelRequest;
  await expect(model.getResponse(longRequest)).resolves.toBeDefined();
  expect(getResponse).toHaveBeenCalledWith(expect.objectContaining({ input: [last] }));
});

it('accounts for multiple model turns separately and enforces the configured turn ceiling', async () => {
  const { model, quota, getResponse } = fixture({ input_tokens: 3, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } });
  await model.getResponse(request);
  await model.getResponse(request);
  expect(quota.reserve.mock.calls.map((call) => call[1].ordinal)).toEqual([1, 2]);
  for (let i = 0; i < 6; i += 1) await model.getResponse(request);
  await expect(model.getResponse(request)).rejects.toThrow('Assistant turn limit exceeded');
  expect(getResponse).toHaveBeenCalledTimes(8);
});

it('does not mark a provider call dispatched if its deadline expires while reserving', async () => {
  const abort = new AbortController();
  const getResponse = vi.fn(async () => ({}) as ModelResponse);
  const model = { getResponse } as unknown as Model;
  const quota = { reserve: vi.fn(async () => { abort.abort(); return 'reserved' as const; }),
    dispatch: vi.fn(async () => true), reconcile: vi.fn(async () => true) };
  await expect(meteredModel(model, quota, scope, settings).getResponse({ ...request, signal: abort.signal })).rejects.toThrow();
  expect(quota.dispatch).not.toHaveBeenCalled();
  expect(getResponse).not.toHaveBeenCalled();
});

it('forces SDK model and tool data logging off even if another setting enabled it', async () => {
  const { getLogger, setSensitiveDataLoggingEnabled } = await import('@openai/agents');
  const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');
  setSensitiveDataLoggingEnabled(true);
  createInventoryAssistant({} as Model);
  expect(getLogger().dontLogModelData).toBe(true);
  expect(getLogger().dontLogToolData).toBe(true);
});

describe('OpenAI Responses HTTP transport', () => {
  it('reconciles an observed response even when the SDK cannot convert its output', async () => {
    const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');
    const transport = vi.fn<typeof fetch>(async () => Response.json({
      id: 'resp_conversion_fixture', status: 'completed',
      output: [{ type: 'message', role: 'assistant', id: 'msg_fixture', status: 'completed',
        content: [{ type: 'unsupported_fixture', private: 'SYNTHETIC PRIVATE CONTENT' }] }],
      usage: { input_tokens: 101, output_tokens: 2, total_tokens: 103,
        input_tokens_details: { cached_tokens: 90 }, output_tokens_details: { reasoning_tokens: 0 } },
    }, { headers: { 'x-request-id': 'req_conversion_fixture' } }));
    vi.stubGlobal('fetch', transport);
    const readStock = vi.fn(async () => []);
    const quota = { reserve: vi.fn<MeteredQuota['reserve']>(async () => 'reserved'),
      dispatch: vi.fn<MeteredQuota['dispatch']>(async () => true), reconcile: vi.fn<MeteredQuota['reconcile']>(async () => true) };
    try {
      const agent = createInventoryAssistant('test-model', 'synthetic-key', { quota, settings });
      const failure = agent.consult('stock', readStock, undefined, undefined, undefined, scope);
      await expect(failure).rejects.toMatchObject({ reason: 'response' });
      await expect(failure).rejects.not.toHaveProperty('cause');
      expect(quota.reconcile).toHaveBeenCalledWith(scope, 1, expect.objectContaining({ inputTokens: 101, outputTokens: 2 }),
        { providerCorrelationId: quota.dispatch.mock.calls[0][2].providerCorrelationId,
          providerRequestId: 'req_conversion_fixture', providerResponseId: 'resp_conversion_fixture' }, expect.any(Number));
      expect(transport).toHaveBeenCalledOnce();
      expect(readStock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])('handles an incomplete response with usage present: %s', async (hasUsage) => {
    const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');
    const transport = vi.fn<typeof fetch>(async () => Response.json({
      id: 'resp_incomplete_fixture', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'function_call', name: 'consulter_stock', arguments: '{}', call_id: 'call_fixture' }],
      usage: hasUsage ? { input_tokens: 101, output_tokens: 96, total_tokens: 197,
        input_tokens_details: { cached_tokens: 90, cache_write_tokens: 10 }, output_tokens_details: { reasoning_tokens: 96 } } : null,
    }, { headers: { 'x-request-id': 'req_incomplete_fixture' } }));
    vi.stubGlobal('fetch', transport);
    const readStock = vi.fn(async () => []);
    const reportUsage = vi.fn(async () => undefined);
    const quota = { reserve: vi.fn<MeteredQuota['reserve']>(async () => 'reserved'),
      dispatch: vi.fn<MeteredQuota['dispatch']>(async () => true), reconcile: vi.fn<MeteredQuota['reconcile']>(async () => true),
      recordProviderReceipt: vi.fn<NonNullable<MeteredQuota['recordProviderReceipt']>>(async () => true) };
    try {
      const agent = createInventoryAssistant('test-model', 'synthetic-key', { quota, settings });
      await expect(agent.consult('stock', readStock, undefined, undefined, reportUsage, scope))
        .rejects.toMatchObject({ reason: hasUsage ? 'response' : 'usage' });
      expect(transport).toHaveBeenCalledOnce();
      expect(readStock).not.toHaveBeenCalled();
      expect(reportUsage).not.toHaveBeenCalled();
      const correlation = new Headers(transport.mock.calls[0]?.[1]?.headers).get('X-Client-Request-Id');
      expect(correlation).toMatch(/^[a-f0-9-]{36}$/u);
      const receipt = { providerCorrelationId: correlation, providerRequestId: 'req_incomplete_fixture', providerResponseId: 'resp_incomplete_fixture' };
      if (hasUsage) {
        expect(quota.reconcile).toHaveBeenCalledOnce();
        expect(quota.reconcile.mock.calls[0]?.slice(0, 4)).toEqual([scope, 1, {
          inputTokens: 101, cachedInputTokens: 90, cacheWriteTokens: 10, outputTokens: 96, estimatedCostMicros: 215,
        }, receipt]);
        expect(quota.recordProviderReceipt).not.toHaveBeenCalled();
      } else {
        expect(quota.reconcile).not.toHaveBeenCalled();
        expect(quota.recordProviderReceipt).toHaveBeenCalledOnce();
        expect(quota.recordProviderReceipt.mock.calls[0]?.slice(0, 3)).toEqual([scope, 1, receipt]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])('disables HTTP-client logging under OPENAI_LOG=debug with an explicit key: %s', async (explicitKey) => {
    const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');
    const sensitiveText = 'SYNTHETIC PRIVATE PROVIDER RESPONSE';
    const transport = vi.fn<typeof fetch>(async () => new Response(sensitiveText, { status: 500 }));
    const logs = (['error', 'warn', 'info', 'debug', 'log'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    vi.stubEnv('OPENAI_LOG', 'debug');
    vi.stubEnv('OPENAI_API_KEY', 'synthetic-key');
    vi.stubGlobal('fetch', transport);
    try {
      const agent = createInventoryAssistant('test-model', explicitKey ? 'synthetic-key' : undefined);
      const failure = agent.propose?.('SYNTHETIC PRIVATE REQUEST');
      await expect(failure).rejects.toThrow('Assistant provider unavailable');
      await expect(failure).rejects.not.toHaveProperty('cause');
      expect(transport).toHaveBeenCalledOnce();
      for (const log of logs) expect(log).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      for (const log of logs) log.mockRestore();
    }
  });
});
