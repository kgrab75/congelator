import { describe, expect, it } from 'vitest';

const { readQuotaSettings } = await import(new URL('../dist/assistant/quota-settings.js', import.meta.url).href) as typeof import('../src/assistant/quota-settings.js');

const tariff = { CONGELATOR_AI_TARIFF_VERSION: 'eur-v1', CONGELATOR_AI_INPUT_PRICE_MICROS: '100',
  CONGELATOR_AI_CACHE_READ_PRICE_MICROS: '10', CONGELATOR_AI_CACHE_WRITE_PRICE_MICROS: '125', CONGELATOR_AI_OUTPUT_PRICE_MICROS: '500' };

describe('quota settings', () => {
  it('fails closed until the complete tariff is configured', () => {
    expect(readQuotaSettings({}, 'model', 'prompt')).toBeUndefined();
    expect(readQuotaSettings({ ...tariff, CONGELATOR_AI_OUTPUT_PRICE_MICROS: '' }, 'model', 'prompt')).toBeUndefined();
  });

  it('uses the initial limits and permits explicit overrides', () => {
    expect(readQuotaSettings(tariff, 'model', 'prompt')).toMatchObject({ maxTurns: 8, maxToolCalls: 15, timeoutMs: 60_000,
      limits: { dailyInteractions: 30, userMonthlyBudgetMicros: 2_000_000, globalMonthlyBudgetMicros: 10_000_000 } });
    expect(readQuotaSettings({ ...tariff, CONGELATOR_AI_DAILY_INTERACTIONS: '4' }, 'model', 'prompt')?.limits.dailyInteractions).toBe(4);
    expect(readQuotaSettings({ ...tariff, CONGELATOR_AI_GLOBAL_MONTHLY_MICROS: 'invalid' }, 'model', 'prompt')).toBeUndefined();
  });
});
