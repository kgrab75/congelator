export type QuotaReservation = 'reserved' | 'duplicate' | 'daily-limit' | 'user-budget' | 'global-budget' | 'unavailable';

export class AssistantQuotaExceeded extends Error {
  constructor(readonly reason: Exclude<QuotaReservation, 'reserved'>) {
    super('Assistant quota unavailable or exhausted');
  }
}

/** A dispatched call with an unknown outcome remains reserved for later reconciliation. */
export async function executeMeteredCall<T, U>(store: {
  reserve(): Promise<QuotaReservation>;
  dispatch(): Promise<boolean>;
  reconcile(usage: U): Promise<boolean>;
}, provider: () => Promise<{ value: T; usage: U }>): Promise<T> {
  const reservation = await store.reserve();
  if (reservation !== 'reserved') throw new AssistantQuotaExceeded(reservation);
  if (!await store.dispatch()) throw new AssistantQuotaExceeded('duplicate');
  const result = await provider();
  if (!await store.reconcile(result.usage)) throw new AssistantQuotaExceeded('unavailable');
  return result.value;
}
