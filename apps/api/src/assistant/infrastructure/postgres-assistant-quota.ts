import type { Pool } from 'pg';
import { z } from 'zod';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import type { AssistantRecoveryScope } from '../application/recovery.js';

const ordinal = z.int().min(1).max(100);
const natural = z.int().nonnegative();
const identifier = z.string().regex(/^[-a-zA-Z0-9._:]{1,100}$/);
const callSchema = z.strictObject({
  ordinal,
  provider: identifier,
  model: identifier,
  promptVersion: identifier,
  tariffVersion: identifier,
  currency: z.literal('EUR'),
  maximumCostMicros: natural,
});
const limitsSchema = z.strictObject({
  dailyInteractions: natural.max(2_147_483_647),
  userMonthlyBudgetMicros: natural,
  globalMonthlyBudgetMicros: natural,
});
const usageSchema = z.strictObject({
  inputTokens: natural,
  cachedInputTokens: natural,
  cacheWriteTokens: natural.optional(),
  outputTokens: natural,
  estimatedCostMicros: natural,
}).refine((usage) => usage.cachedInputTokens + (usage.cacheWriteTokens ?? 0) <= usage.inputTokens);
const providerIdentifier = z.string().regex(/^[-a-zA-Z0-9._:]{1,512}$/);
const receiptSchema = z.strictObject({
  providerCorrelationId: z.uuid(),
  providerRequestId: providerIdentifier.optional(),
  providerResponseId: providerIdentifier.optional(),
});
const reserveOutcome = z.enum(['reserved', 'reserved-global-50', 'reserved-global-80', 'reserved-global-100', 'duplicate',
  'already-dispatched', 'already-reconciled', 'daily-limit', 'user-budget', 'global-budget', 'unavailable']);
const userUsage = z.strictObject({ dailyInteractions: natural, monthlyCostMicros: natural }).nullable();

export type AssistantQuotaCall = z.infer<typeof callSchema>;
export type AssistantQuotaLimits = z.infer<typeof limitsSchema>;
export type AssistantQuotaUsage = z.infer<typeof usageSchema>;
export type AssistantQuotaReceipt = z.infer<typeof receiptSchema>;

function scopeParameters({ householdId, conversationId, requestId, runId, sessionId }: AssistantRecoveryScope) {
  return [householdId, conversationId, requestId, runId, sessionId];
}

export class PostgresAssistantQuota {
  constructor(private readonly pool: Pool, private readonly onGlobalAlert?: (threshold: 50 | 80 | 100) => void) {}

  async reserve(scope: AssistantRecoveryScope, call: AssistantQuotaCall, limits: AssistantQuotaLimits,
    deadline = performance.now() + 60_000) {
    const request = callSchema.parse(call);
    const budget = limitsSchema.parse(limits);
    const result = await this.query(scope.actor, `SELECT app.reserve_assistant_quota_call(
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) AS result`, [
      ...scopeParameters(scope), request.ordinal, request.provider, request.model, request.promptVersion,
      request.tariffVersion, request.currency, request.maximumCostMicros,
      budget.dailyInteractions, budget.userMonthlyBudgetMicros, budget.globalMonthlyBudgetMicros,
    ], { deadline, expiredResult: 'unavailable' });
    const outcome = reserveOutcome.parse(result);
    if (outcome === 'global-budget') this.onGlobalAlert?.(100);
    if (outcome.startsWith('reserved-global-')) {
      this.onGlobalAlert?.(Number(outcome.slice(-2)) === 50 ? 50 : outcome.endsWith('80') ? 80 : 100);
      return 'reserved' as const;
    }
    return outcome as Exclude<typeof outcome, 'reserved-global-50' | 'reserved-global-80' | 'reserved-global-100'>;
  }

  async dispatch(scope: AssistantRecoveryScope, callOrdinal: number,
    { deadline, providerCorrelationId }: { deadline: number; providerCorrelationId: string }): Promise<boolean> {
    return await this.query(scope.actor, 'SELECT app.dispatch_assistant_quota_call($1, $2, $3, $4, $5, $6, $7, $8) AS result', [
      ...scopeParameters(scope), ordinal.parse(callOrdinal), z.uuid().parse(providerCorrelationId),
    ], { deadline, expiredResult: false }) === true;
  }

  reconcile(scope: AssistantRecoveryScope, callOrdinal: number, usage: AssistantQuotaUsage, receipt: AssistantQuotaReceipt,
    deadline = performance.now() + 60_000): Promise<boolean> {
    return this.saveReceipt(scope, callOrdinal, receipt, usageSchema.parse(usage), deadline);
  }

  recordProviderReceipt(scope: AssistantRecoveryScope, callOrdinal: number, receipt: AssistantQuotaReceipt,
    deadline = performance.now() + 60_000): Promise<boolean> {
    return this.saveReceipt(scope, callOrdinal, receipt, undefined, deadline);
  }

  private async saveReceipt(scope: AssistantRecoveryScope, callOrdinal: number, receipt: AssistantQuotaReceipt,
    usage: AssistantQuotaUsage | undefined, deadline: number): Promise<boolean> {
    const observed = receiptSchema.parse(receipt);
    return await this.query(scope.actor, `SELECT app.reconcile_assistant_quota_call(
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) AS result`, [
      ...scopeParameters(scope), ordinal.parse(callOrdinal), observed.providerCorrelationId, observed.providerRequestId ?? null,
      observed.providerResponseId ?? null, usage?.inputTokens ?? null, usage?.cachedInputTokens ?? null,
      usage?.cacheWriteTokens ?? null, usage?.outputTokens ?? null, usage?.estimatedCostMicros ?? null,
    ], { deadline, expiredResult: false, passRemaining: false }) === true;
  }

  async readUserUsage(actor: string, sessionId: string) {
    const result = await this.query(actor, 'SELECT app.read_assistant_quota_usage($1) AS result', [sessionId]);
    return userUsage.parse(result);
  }

  private async query(actor: string, statement: string, parameters: ReadonlyArray<string | number | null>,
    timeLimit?: { deadline: number; expiredResult: 'unavailable' | false; passRemaining?: boolean }) {
    const remaining = () => timeLimit && Number.isFinite(timeLimit.deadline)
      ? Math.min(120_000, Math.floor(timeLimit.deadline - performance.now())) : 0;
    if (timeLimit && remaining() <= 0) return timeLimit.expiredResult;
    try {
      return await withDatabaseActor(this.pool, actor, async (client) => {
        const values = [...parameters];
        if (timeLimit) {
          const timeout = remaining();
          if (timeout <= 0) return timeLimit.expiredResult;
          await client.query(`SELECT pg_catalog.set_config('statement_timeout', $1, true),
            pg_catalog.set_config('lock_timeout', $1, true)`, [`${timeout}ms`]);
          const waitMillis = remaining();
          if (waitMillis <= 0) return timeLimit.expiredResult;
          if (timeLimit.passRemaining !== false) values.push(waitMillis);
        }
        const { rows: [row] } = await client.query<{ result: unknown }>(statement, values);
        return row?.result;
      }, 'BEGIN ISOLATION LEVEL READ COMMITTED', timeLimit?.deadline);
    } catch (error) {
      if (timeLimit && typeof error === 'object' && error && 'code' in error && ['55P03', '57014'].includes(String(error.code))) {
        return timeLimit.expiredResult;
      }
      throw error;
    }
  }
}
