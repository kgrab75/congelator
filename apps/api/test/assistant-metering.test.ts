import { describe, expect, it, vi } from 'vitest';

const { executeMeteredCall, AssistantQuotaExceeded } = await import(new URL('../dist/assistant/application/metering.js', import.meta.url).href) as typeof import('../src/assistant/application/metering.js');

describe('assistant call metering', () => {
  it('reserves and marks dispatch before calling the provider, then reconciles its usage', async () => {
    const order: string[] = [];
    const store = {
      reserve: vi.fn(async () => { order.push('reserve'); return 'reserved' as const; }),
      dispatch: vi.fn(async () => { order.push('dispatch'); return true; }),
      reconcile: vi.fn(async () => { order.push('reconcile'); return true; }),
    };
    const value = await executeMeteredCall(store, async () => { order.push('provider'); return { value: 'ok', usage: 3 }; });
    expect(value).toBe('ok');
    expect(order).toEqual(['reserve', 'dispatch', 'provider', 'reconcile']);
    expect(store.reconcile).toHaveBeenCalledWith(3);
  });

  it('does not call the provider after quota rejection or duplicate dispatch', async () => {
    const provider = vi.fn(async () => ({ value: 'ok', usage: 3 }));
    const store = { reserve: vi.fn(async () => 'user-budget' as const), dispatch: vi.fn(async () => true), reconcile: vi.fn(async () => true) };
    await expect(executeMeteredCall(store, provider)).rejects.toBeInstanceOf(AssistantQuotaExceeded);
    expect(provider).not.toHaveBeenCalled();
  });

  it('does not release an uncertain dispatched request when the provider fails', async () => {
    const store = { reserve: vi.fn(async () => 'reserved' as const), dispatch: vi.fn(async () => true), reconcile: vi.fn(async () => true) };
    await expect(executeMeteredCall(store, async () => { throw new Error('network'); })).rejects.toThrow('network');
    expect(store.reconcile).not.toHaveBeenCalled();
  });

  it.each(['already-dispatched', 'already-reconciled', 'unavailable'] as const)(
    'distinguishes existing calls and technical admission failures from quota limits (%s)', async (reason) => {
      const provider = vi.fn(async () => ({ value: 'ok', usage: 3 }));
      const store = { reserve: vi.fn(async () => reason), dispatch: vi.fn(async () => true), reconcile: vi.fn(async () => true) };
      await expect(executeMeteredCall(store, provider)).rejects.toMatchObject({ name: 'AssistantCallFailure', reason });
      expect(store.dispatch).not.toHaveBeenCalled();
      expect(provider).not.toHaveBeenCalled();
    });

  it('distinguishes dispatch and reconciliation failures', async () => {
    const provider = vi.fn(async () => ({ value: 'ok', usage: 3 }));
    const store = { reserve: vi.fn(async () => 'reserved' as const), dispatch: vi.fn(async () => false), reconcile: vi.fn(async () => false) };
    await expect(executeMeteredCall(store, provider)).rejects.toMatchObject({ name: 'AssistantCallFailure', reason: 'dispatch' });
    expect(provider).not.toHaveBeenCalled();
    store.dispatch.mockResolvedValue(true);
    await expect(executeMeteredCall(store, provider)).rejects.toMatchObject({ name: 'AssistantCallFailure', reason: 'reconciliation' });
    expect(provider).toHaveBeenCalledOnce();
  });
});
