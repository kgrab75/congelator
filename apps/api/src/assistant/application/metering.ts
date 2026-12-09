type QuotaLimit = 'daily-limit' | 'user-budget' | 'global-budget';
type ReservationFailure = 'duplicate' | 'already-dispatched' | 'already-reconciled' | 'unavailable';
export type QuotaReservation = 'reserved' | QuotaLimit | ReservationFailure;

export class AssistantQuotaExceeded extends Error {
  constructor(readonly reason: QuotaLimit) {
    super('Assistant quota exhausted');
  }
}

export type AssistantCallFailureReason = ReservationFailure | 'configuration' | 'reservation' | 'dispatch'
  | 'transport' | 'usage' | 'reconciliation' | 'response';

export class AssistantCallFailure extends Error {
  override readonly name = 'AssistantCallFailure';

  constructor(readonly reason: AssistantCallFailureReason) {
    super('Assistant provider unavailable');
  }
}

/** A dispatched call with an unknown outcome remains reserved for later reconciliation. */
export async function executeMeteredCall<T, U>(store: {
  reserve(): Promise<QuotaReservation>;
  dispatch(): Promise<boolean>;
  reconcile(usage: U): Promise<boolean>;
}, provider: () => Promise<{ value: T; usage: U }>): Promise<T> {
  const reservation = await store.reserve();
  if (reservation === 'daily-limit' || reservation === 'user-budget' || reservation === 'global-budget') {
    throw new AssistantQuotaExceeded(reservation);
  }
  if (reservation !== 'reserved') throw new AssistantCallFailure(reservation);
  if (!await store.dispatch()) throw new AssistantCallFailure('dispatch');
  const result = await provider();
  if (!await store.reconcile(result.usage)) throw new AssistantCallFailure('reconciliation');
  return result.value;
}
