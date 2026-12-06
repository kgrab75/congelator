import type { MeteredModelSettings } from './infrastructure/metered-model.js';

function integer(value: string | undefined, fallback?: number): number | undefined {
  if (value === undefined || value.trim() === '') return fallback;
  if (!/^\d+$/.test(value)) throw new Error('Invalid assistant quota configuration');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error('Invalid assistant quota configuration');
  return parsed;
}

/** Prices are configured in EUR micro-units per million tokens, with an explicit tariff version. */
export function readQuotaSettings(env: NodeJS.ProcessEnv, model: string, promptVersion: string): MeteredModelSettings | undefined {
  try { return parseQuotaSettings(env, model, promptVersion); } catch { return undefined; }
}

function parseQuotaSettings(env: NodeJS.ProcessEnv, model: string, promptVersion: string): MeteredModelSettings | undefined {
  const tariffVersion = env.CONGELATOR_AI_TARIFF_VERSION?.trim();
  const input = integer(env.CONGELATOR_AI_INPUT_PRICE_MICROS);
  const cachedInput = integer(env.CONGELATOR_AI_CACHE_READ_PRICE_MICROS);
  const cacheWrite = integer(env.CONGELATOR_AI_CACHE_WRITE_PRICE_MICROS);
  const output = integer(env.CONGELATOR_AI_OUTPUT_PRICE_MICROS);
  if (!tariffVersion || input === undefined || cachedInput === undefined || cacheWrite === undefined || output === undefined) return undefined;
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(tariffVersion)) throw new Error('Invalid assistant tariff version');
  const maxTurns = integer(env.CONGELATOR_AI_MAX_TURNS, 8)!;
  if (maxTurns > 100) throw new Error('Invalid assistant turn limit');
  return { model, promptVersion, tariffVersion, maxToolCalls: integer(env.CONGELATOR_AI_MAX_TOOL_CALLS, 15)!,
    maxTurns, timeoutMs: integer(env.CONGELATOR_AI_TIMEOUT_MS, 60_000)!, prices: { input, cachedInput, cacheWrite, output }, limits: {
    dailyInteractions: integer(env.CONGELATOR_AI_DAILY_INTERACTIONS, 30)!,
    userMonthlyBudgetMicros: integer(env.CONGELATOR_AI_USER_MONTHLY_MICROS, 2_000_000)!,
    globalMonthlyBudgetMicros: integer(env.CONGELATOR_AI_GLOBAL_MONTHLY_MICROS, 10_000_000)!,
  } };
}
