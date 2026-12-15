import { isDeepStrictEqual } from 'node:util';
import type { HistoryEntry, StockEntry } from '../../inventory/application/inventory.js';
import { adjustExactStockQuantity, compareExactStockQuantity, compareExactStockWithdrawal, equalExactStockQuantity, stockUnitsCompatible } from '../../inventory/domain/stock.js';
import type { ExplicitInventoryIntent } from './explicit-intent.js';

type HistoricalCorrection = Extract<ExplicitInventoryIntent, { operation: 'HISTORICAL_CORRECTION' }>;

export function movementLocation(movement: HistoryEntry) {
  return movement.before && !['ADD', 'MOVE'].includes(movement.operation) ? movement.before : movement.after;
}

export function matchesHistoricalCorrection(movement: HistoryEntry, intent: HistoricalCorrection) {
  const { operation, before, after } = movement;
  const recordedBalance = intent.movementOperation === 'RECORDED_QUANTITY';
  if (recordedBalance ? !['ADD', 'CORRECT'].includes(operation) : operation !== intent.movementOperation) return false;
  // Only rule out movements whose recorded effect contradicts the request.
  // Unknown comparisons remain candidates, but they cannot justify a correction.
  if (recordedBalance || operation === 'ADD') return intent.recorded !== undefined
    && (!after || compareExactStockQuantity(after.quantity, intent.recorded) !== false);

  return !intent.recorded || !before || compareExactStockWithdrawal(before.quantity, after?.quantity ?? null, intent.recorded) !== false;
}

export function recordedHistoricalAmount(movement: HistoryEntry, intent: HistoricalCorrection) {
  const { operation, before, after, amount } = movement;
  if (intent.movementOperation === 'RECORDED_QUANTITY' || intent.movementOperation === 'ADD') {
    return matchesHistoricalCorrection(movement, intent) && intent.recorded && after && equalExactStockQuantity(after.quantity, intent.recorded)
      ? intent.recorded : undefined;
  }
  if (intent.movementOperation !== operation || !before || amount?.kind !== 'MEASURED') return undefined;
  const recorded = intent.recorded ?? { kind: 'EXACT' as const, value: amount.value, unit: amount.unit };
  return stockUnitsCompatible(recorded.unit, intent.replacement.unit) && compareExactStockWithdrawal(before.quantity, after?.quantity ?? null, recorded) === true
    ? recorded : undefined;
}

/** Prove continuity of one active position and retain the actual later withdrawals and moves. */
export function historicalCorrectionBalance(
  movement: HistoryEntry, intent: HistoricalCorrection, position: StockEntry, history: readonly HistoryEntry[],
) {
  if (!movement.after || position.version !== movement.lotVersion || history.some(({ reverseOf }) => reverseOf === movement.id)) return undefined;
  const related = history.filter((entry) => entry.id !== movement.id && entry.lotId === movement.lotId
    && (entry.positionId === position.positionId
      || [...entry.children, ...entry.removedChildren].some(({ positionId }) => positionId === position.positionId)));
  // The recorded time is the transaction time. A stock writer can wait for
  // the household lock, so reject a chronology that disagrees with the
  // time-ordered IDs generated when the movements were inserted.
  if (related.some((entry) => entry.id[14] === '7' && movement.id[14] === '7'
    && (entry.id > movement.id) !== (entry.occurredAt > movement.occurredAt))) return undefined;
  const subsequent = related.filter(({ occurredAt }) => occurredAt >= movement.occurredAt)
    .sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
  const recorded = recordedHistoricalAmount(movement, intent);
  if (!recorded || equalExactStockQuantity(recorded, intent.replacement)) return undefined;
  const withdrawal = movement.operation !== 'ADD' && movement.operation !== 'CORRECT';
  const [added, removed] = withdrawal ? [recorded, intent.replacement] : [intent.replacement, recorded];
  let previousState = movement.after;
  let previousTime = movement.occurredAt;
  let previousId = movement.id;
  let correctedBalance = adjustExactStockQuantity(previousState.quantity, added, removed);
  for (const entry of subsequent) {
    // Relative withdrawals, splits, corrections and undos can change the
    // interpretation of the original balance. Ask for inventory reconciliation.
    if (entry.occurredAt === previousTime || (entry.id[14] === '7' && previousId[14] === '7' && entry.id < previousId)
      || !correctedBalance || !entry.after || !isDeepStrictEqual(entry.before, previousState)
      || (entry.operation !== 'MOVE' && !(['CONSUME', 'DISCARD', 'THAW'].includes(entry.operation) && entry.amount?.kind === 'MEASURED'))) {
      return undefined;
    }
    previousTime = entry.occurredAt;
    previousId = entry.id;
    previousState = entry.after;
    correctedBalance = adjustExactStockQuantity(previousState.quantity, added, removed);
  }
  const { freezerId, locationId, quantity } = position;
  if (!isDeepStrictEqual(previousState, { freezerId, locationId, quantity })) return undefined;

  return correctedBalance;
}
