import { describe, expect, it } from 'vitest';

const { estimateAssistantCost } = await import(new URL('../dist/assistant/application/cost.js', import.meta.url).href) as typeof import('../src/assistant/application/cost.js');

describe('assistant cost estimation', () => {
  it('rounds up fractional micro-euros and distinguishes cached input', () => {
    expect(estimateAssistantCost({ inputTokens: 101, cachedInputTokens: 90, cacheWriteTokens: 10, outputTokens: 2 },
      { input: 1_000_000, cachedInput: 100_000, cacheWrite: 1_250_000, output: 2_000_000 })).toBe(27);
    expect(estimateAssistantCost({ inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
      { input: 1, cachedInput: 1, cacheWrite: 1, output: 1 })).toBe(1);
  });

  it('rejects inconsistent usage and invalid prices instead of underestimating', () => {
    const prices = { input: 10, cachedInput: 5, cacheWrite: 15, output: 20 };
    expect(() => estimateAssistantCost({ inputTokens: 1, cachedInputTokens: 2, cacheWriteTokens: 0, outputTokens: 0 }, prices)).toThrow();
    expect(() => estimateAssistantCost({ inputTokens: -1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }, prices)).toThrow();
    expect(() => estimateAssistantCost({ inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }, { ...prices, input: NaN })).toThrow();
  });
});
