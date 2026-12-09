import { randomUUID } from 'node:crypto';
import { ModelBehaviorError } from '@openai/agents';
import type { Model, ModelRequest, ModelResponse, StreamEvent } from '@openai/agents';
import { estimateAssistantCost } from '../application/cost.js';
import type { AssistantPrices } from '../application/cost.js';
import { AssistantCallFailure, executeMeteredCall } from '../application/metering.js';
import type { QuotaReservation } from '../application/metering.js';
import type { AssistantRecoveryScope } from '../application/recovery.js';

export interface MeteredQuota {
  reserve(scope: AssistantRecoveryScope, call: {
    ordinal: number; provider: string; model: string; promptVersion: string; tariffVersion: string;
    currency: 'EUR'; maximumCostMicros: number;
  }, limits: { dailyInteractions: number; userMonthlyBudgetMicros: number; globalMonthlyBudgetMicros: number }, deadline?: number):
    Promise<QuotaReservation>;
  dispatch(scope: AssistantRecoveryScope, ordinal: number, options: { deadline: number; providerCorrelationId: string }): Promise<boolean>;
  reconcile(scope: AssistantRecoveryScope, ordinal: number, usage: {
    inputTokens: number; cachedInputTokens: number; cacheWriteTokens?: number; outputTokens: number; estimatedCostMicros: number;
  }, receipt: ProviderReferences & { providerCorrelationId: string }, deadline?: number): Promise<boolean>;
  recordProviderReceipt?(scope: AssistantRecoveryScope, ordinal: number,
    receipt: ProviderReferences & { providerCorrelationId: string }, deadline?: number): Promise<boolean>;
}

export interface MeteredModelSettings {
  model: string;
  promptVersion: string;
  tariffVersion: string;
  prices: AssistantPrices;
  maxToolCalls: number;
  maxTurns: number;
  timeoutMs: number;
  limits: { dailyInteractions: number; userMonthlyBudgetMicros: number; globalMonthlyBudgetMicros: number };
}

// The serialized request is bounded independently of the model's context window. The
// reserved input allowance includes headroom for provider framing and tokenization.
const maximumRequestBytes = 16_000;
const maximumInputTokens = 33_024;
const maximumOutputTokens = 96;

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function properties(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function readProviderUsage(value: unknown) {
  const raw = properties(value);
  const details = properties(raw?.input_tokens_details);
  const inputTokens = raw?.input_tokens;
  const outputTokens = raw?.output_tokens;
  const cachedInputTokens = details?.cached_tokens;
  const cacheWriteTokens = details?.cache_write_tokens;
  if (!nonnegativeInteger(inputTokens) || !nonnegativeInteger(outputTokens) || !nonnegativeInteger(cachedInputTokens)
    || (cacheWriteTokens !== undefined && !nonnegativeInteger(cacheWriteTokens)) || inputTokens > maximumInputTokens
    || outputTokens > maximumOutputTokens || cachedInputTokens + (cacheWriteTokens ?? 0) > inputTokens) return undefined;
  return { inputTokens, cachedInputTokens, ...(cacheWriteTokens !== undefined && { cacheWriteTokens }), outputTokens };
}

interface ProviderReferences {
  providerRequestId?: string;
  providerResponseId?: string;
}

function providerReferences(requestId: unknown, responseId: unknown): ProviderReferences {
  const identifier = /^[-a-zA-Z0-9._:]{1,512}$/;
  return {
    ...(typeof requestId === 'string' && identifier.test(requestId) && { providerRequestId: requestId }),
    ...(typeof responseId === 'string' && identifier.test(responseId) && { providerResponseId: responseId }),
  };
}

export class UnsuccessfulProviderResponse extends ModelBehaviorError {
  readonly usage: ReturnType<typeof readProviderUsage>;
  readonly references: ProviderReferences;
  readonly unsafeToReplay = true;
  readonly responseStarted = true;

  constructor(rawUsage: unknown, requestId: unknown, responseId: unknown) {
    super('OpenAI Responses request ended without a usable response');
    this.usage = readProviderUsage(rawUsage);
    this.references = providerReferences(requestId, responseId);
  }
}

export class ProviderTransportFailure extends Error {
  readonly references: ProviderReferences;

  constructor(requestId: unknown) {
    super('OpenAI Responses transport failed');
    this.references = providerReferences(requestId, undefined);
  }
}

export function meteredModel(model: Model, quota: MeteredQuota, scope: AssistantRecoveryScope, settings: MeteredModelSettings, deadline = performance.now() + settings.timeoutMs): Model {
  let turns = 0;
  let toolCalls = 0;
  return {
    async getResponse(request: ModelRequest): Promise<ModelResponse> {
      const size = (input: ModelRequest['input']) => Buffer.byteLength(JSON.stringify({ instructions: request.systemInstructions,
        input, tools: request.tools, outputType: request.outputType, handoffs: request.handoffs }), 'utf8');
      let boundedRequest = request;
      if (size(request.input) > maximumRequestBytes && Array.isArray(request.input)) {
        const last = request.input.at(-1);
        if (last && last.type === 'message' && last.role === 'user') boundedRequest = { ...request, input: [last] };
      }
      if (size(boundedRequest.input) > maximumRequestBytes || request.previousResponseId || request.conversationId
        || request.prompt || request.modelSettings.maxTokens !== maximumOutputTokens) throw new Error('Unbounded assistant request');
      if (turns >= settings.maxTurns) throw new Error('Assistant turn limit exceeded');
      request.signal?.throwIfAborted();
      const ordinal = ++turns;
      const providerCorrelationId = randomUUID();
      const maxInputPrice = Math.max(settings.prices.input, settings.prices.cachedInput, settings.prices.cacheWrite);
      const maximumCostMicros = estimateAssistantCost({ inputTokens: maximumInputTokens, cachedInputTokens: 0,
        cacheWriteTokens: 0, outputTokens: maximumOutputTokens }, { ...settings.prices, input: maxInputPrice });
      // Accounting gets a short independent window after a provider response.
      // Domain processing still uses the original run deadline.
      const accountingDeadline = () => performance.now() + 1_000;
      const recordReceipt = async (references: ProviderReferences) => {
        if (references.providerRequestId || references.providerResponseId) {
          await quota.recordProviderReceipt?.(scope, ordinal, { providerCorrelationId, ...references }, accountingDeadline())
            .catch(() => false);
        }
      };
      const call = await executeMeteredCall({
        reserve: () => quota.reserve(scope, { ordinal, provider: 'openai', model: settings.model,
          promptVersion: settings.promptVersion, tariffVersion: settings.tariffVersion, currency: 'EUR', maximumCostMicros }, settings.limits, deadline)
          .catch(() => { throw new AssistantCallFailure('reservation'); }),
        dispatch: () => {
          request.signal?.throwIfAborted();
          return quota.dispatch(scope, ordinal, { deadline, providerCorrelationId })
            .catch(() => { throw new AssistantCallFailure('dispatch'); });
        },
        reconcile: async (result) => {
          if (await quota.reconcile(scope, ordinal, result.usage, result.receipt, accountingDeadline()).catch(() => false)) return true;
          await recordReceipt(result.receipt);
          return false;
        },
      }, async () => {
        const response = await model.getResponse({ ...boundedRequest, modelSettings: { ...boundedRequest.modelSettings,
          providerData: { ...boundedRequest.modelSettings.providerData, extraHeaders: { 'X-Client-Request-Id': providerCorrelationId } } } })
          .catch(async (error: unknown) => {
            if (error instanceof UnsuccessfulProviderResponse) return error;
            if (error instanceof ProviderTransportFailure) await recordReceipt(error.references);
            throw new AssistantCallFailure('transport');
          });
        const incomplete = response instanceof UnsuccessfulProviderResponse;
        const usage = incomplete ? response.usage : readProviderUsage(response.rawUsage);
        const receipt = { providerCorrelationId, ...(incomplete ? response.references : providerReferences(response.requestId, response.responseId)) };
        if (!usage) {
          await recordReceipt(receipt);
          throw new AssistantCallFailure('usage');
        }
        // If cache-write usage is omitted, cost every non-cached input at the higher
        // write price. Do not claim to know how many tokens were written.
        const estimatedCostMicros = estimateAssistantCost({ ...usage, cacheWriteTokens: usage.cacheWriteTokens ?? 0 }, usage.cacheWriteTokens === undefined
          ? { ...settings.prices, input: Math.max(settings.prices.input, settings.prices.cacheWrite) } : settings.prices);
        return { value: response, usage: { usage: { ...usage, estimatedCostMicros }, receipt } };
      });
      if (call instanceof UnsuccessfulProviderResponse) throw new AssistantCallFailure('response');
      toolCalls += call.output.filter((item) => item.type === 'function_call').length;
      if (toolCalls > settings.maxToolCalls) throw new Error('Assistant tool limit exceeded');
      return call;
    },
    getStreamedResponse(): AsyncIterable<StreamEvent> {
      throw new Error('Streaming model calls are not supported');
    },
  };
}
