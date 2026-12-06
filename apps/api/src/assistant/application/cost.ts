/** Prices are expressed in micro-euros per million tokens. */
export interface AssistantPrices {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

export interface AssistantTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

/** Round up to avoid silently understating a positive estimated cost. */
export function estimateAssistantCost(usage: AssistantTokenUsage, prices: AssistantPrices): number {
  const values = [usage.inputTokens, usage.cachedInputTokens, usage.cacheWriteTokens, usage.outputTokens, prices.input, prices.cachedInput, prices.cacheWrite, prices.output];
  if (values.some((value) => !Number.isSafeInteger(value) || value < 0) || usage.cachedInputTokens + usage.cacheWriteTokens > usage.inputTokens) {
    throw new RangeError('Invalid token usage or price');
  }
  const total = BigInt(usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteTokens) * BigInt(prices.input)
    + BigInt(usage.cachedInputTokens) * BigInt(prices.cachedInput)
    + BigInt(usage.cacheWriteTokens) * BigInt(prices.cacheWrite)
    + BigInt(usage.outputTokens) * BigInt(prices.output);
  const rounded = (total + 999_999n) / 1_000_000n;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Estimated cost exceeds safe integer range');
  return Number(rounded);
}
