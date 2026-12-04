import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { AssistantMutationRun } from '../src/assistant/application/assistant.js';

const { AssistantUnavailable } = await import(
  new URL('../dist/assistant/application/assistant.js', import.meta.url).href
) as typeof import('../src/assistant/application/assistant.js');
const { PostgresAssistantMutations } = await import(
  new URL('../dist/assistant/infrastructure/postgres-assistant-mutations.js', import.meta.url).href
) as typeof import('../src/assistant/infrastructure/postgres-assistant-mutations.js');

const actor = 'synthetic-actor';
const household = '00000000-0000-4000-8000-000000000001';
const conversationId = '00000000-0000-4000-8000-000000000002';
const runId = '00000000-0000-4000-8000-000000000003';
const pendingId = '00000000-0000-4000-8000-000000000004';
const session = 'synthetic-session';

function fixture(options: { lock?: () => Promise<void>; activeRun?: () => boolean; activeSession?: () => boolean } = {}) {
  const calls: { sql: string; args?: unknown[] }[] = [];
  const query = vi.fn(async (sql: string, args?: unknown[]) => {
    calls.push({ sql, args });
    if (sql.includes('lock_assistant_action_scope')) {
      await options.lock?.();
      return { rows: [{ authorized: true }] };
    }
    if (sql.includes('auth.session')) return { rows: [], rowCount: (options.activeSession?.() ?? true) ? 1 : 0 };
    if (sql.includes('FROM app.assistant_conversation')) return { rows: [], rowCount: (options.activeRun?.() ?? true) ? 1 : 0 };
    if (sql.includes('read_assistant_clarification')) return { rows: [{ result: null }] };
    if (sql.includes('cancel_assistant_pending_action')) return { rows: [{ cancelled: true }] };
    return { rows: [] };
  });
  const connect = vi.fn(async () => ({ query, release: vi.fn() }));
  const service = new PostgresAssistantMutations({ connect } as unknown as Pool);
  const controller = new AbortController();
  const run: AssistantMutationRun = { conversationId, runId, signal: controller.signal, deadline: performance.now() + 60_000 };
  return { calls, connect, controller, run, cancel: (context = run) => service.cancel(actor, household, session, pendingId, context) };
}

describe('assistant stock mutation run guard', () => {
  it('refuses a missing conversation ID before opening a database transaction', async () => {
    const { cancel, connect, run } = fixture();
    await expect(cancel({ ...run, conversationId: undefined })).rejects.toBeInstanceOf(AssistantUnavailable);
    expect(connect).not.toHaveBeenCalled();
  });

  it('checks the exact run and database lease after acquiring the household lock', async () => {
    const { cancel, calls } = fixture({ activeRun: () => false });
    await expect(cancel()).rejects.toBeInstanceOf(AssistantUnavailable);

    const lock = calls.findIndex(({ sql }) => sql.includes('lock_assistant_action_scope'));
    const run = calls.findIndex(({ sql }) => sql.includes('FROM app.assistant_conversation'));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(run).toBeGreaterThan(lock);
    expect(calls[run]?.sql).toContain('lease_expires_at > pg_catalog.clock_timestamp()');
    expect(calls[run]?.args).toEqual([household, actor, conversationId, runId]);
    expect(calls.map(({ sql }) => sql)).not.toContainEqual(expect.stringMatching(/read_assistant_clarification|cancel_assistant_pending_action|^COMMIT$/u));
    expect(calls.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('sets a bounded database statement timeout before waiting for the household lock', async () => {
    const { cancel, calls } = fixture();
    await cancel();
    const timeout = calls.findIndex(({ sql }) => sql.includes('statement_timeout'));
    const lock = calls.findIndex(({ sql }) => sql.includes('lock_assistant_action_scope'));
    expect(timeout).toBeGreaterThanOrEqual(0);
    expect(timeout).toBeLessThan(lock);
    expect(calls[timeout]?.args?.[0]).toMatch(/^[1-9][0-9]*ms$/u);
  });

  it('refuses a timed-out request when the household lock finally becomes available', async () => {
    const acquired = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const { cancel, calls, controller } = fixture({ lock: async () => {
      waiting.resolve();
      await acquired.promise;
    } });

    const rejection = expect(cancel()).rejects.toBeInstanceOf(AssistantUnavailable);
    await waiting.promise;
    controller.abort();
    acquired.resolve();

    await rejection;
    expect(calls.map(({ sql }) => sql)).not.toContainEqual(expect.stringMatching(/read_assistant_clarification|cancel_assistant_pending_action|^COMMIT$/u));
    expect(calls.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('uses the monotonic deadline even when the signal timer has not fired', async () => {
    const { cancel, calls, run } = fixture();
    await expect(cancel({ ...run, deadline: performance.now() - 1 })).rejects.toBeInstanceOf(AssistantUnavailable);
    expect(run.signal.aborted).toBe(false);
    expect(calls.map(({ sql }) => sql)).not.toContainEqual(expect.stringMatching(/read_assistant_clarification|cancel_assistant_pending_action|^COMMIT$/u));
    expect(calls.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('rolls back a write if the run lease expires during the operation', async () => {
    let checks = 0;
    const { cancel, calls } = fixture({ activeRun: () => ++checks < 3 });
    await expect(cancel()).rejects.toBeInstanceOf(AssistantUnavailable);
    expect(calls.some(({ sql }) => sql.includes('cancel_assistant_pending_action'))).toBe(true);
    expect(calls.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('rolls back a write if the locked session expires before commit', async () => {
    let checks = 0;
    const { cancel, calls } = fixture({ activeSession: () => ++checks === 1 });
    await expect(cancel()).rejects.toBeInstanceOf(AssistantUnavailable);
    expect(calls.some(({ sql }) => sql.includes('cancel_assistant_pending_action'))).toBe(true);
    expect(checks).toBe(2);
    expect(calls.at(-1)?.sql).toBe('ROLLBACK');
  });
});
