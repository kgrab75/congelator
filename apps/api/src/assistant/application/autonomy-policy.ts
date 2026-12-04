export type StockEffect = 'INCREASES_OR_UNCHANGED' | 'DECREASES' | 'UNKNOWN';

export type ValidatedStockMutation = { lotIds: readonly string[] } & (
  | { operation: 'ADD' | 'CONSUME' | 'DISCARD' | 'THAW' | 'MOVE' | 'SPLIT' }
  | { operation: 'CORRECT' | 'UNDO'; stockEffect: StockEffect }
);

export type StockAutonomyDecision = 'DIRECT' | 'CONFIRMATION_REQUIRED';

const confirmationLotThreshold = 3;

/** Classifies all server-validated mutations in one logical action group. */
export function classifyStockMutationGroup(operations: readonly ValidatedStockMutation[]): StockAutonomyDecision {
  const lotIds = new Set<string>();
  for (const mutation of operations) {
    if (mutation.operation === 'DISCARD') return 'CONFIRMATION_REQUIRED';
    if ((mutation.operation === 'CORRECT' || mutation.operation === 'UNDO') &&
      mutation.stockEffect !== 'INCREASES_OR_UNCHANGED') {
      return 'CONFIRMATION_REQUIRED';
    }
    for (const lotId of mutation.lotIds) lotIds.add(lotId);
    if (lotIds.size >= confirmationLotThreshold) return 'CONFIRMATION_REQUIRED';
  }
  return 'DIRECT';
}
