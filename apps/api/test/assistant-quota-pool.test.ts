import { expect, it, vi } from 'vitest';
import type { Pool, PoolClient } from 'pg';

const { PostgresAssistantQuota } = await import(new URL('../dist/assistant/infrastructure/postgres-assistant-quota.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/postgres-assistant-quota.js');

it('bounds connection acquisition and releases a connection obtained after the deadline', async () => {
  let finish!: (client: PoolClient) => void;
  const pool = { connect: () => new Promise<PoolClient>((resolve) => { finish = resolve; }) } as unknown as Pool;
  const quota = new PostgresAssistantQuota(pool);
  const scope = { actor: 'a', householdId: 'h', conversationId: 'c', requestId: 'r', runId: 'run', sessionId: 's' };
  const operation = quota.reconcile(scope, 1, { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, estimatedCostMicros: 1 },
    { providerCorrelationId: '8b29ca50-1486-42fb-8502-3f0b2f6d801d' }, performance.now() + 30);
  await expect(Promise.race([operation, new Promise((resolve) => setTimeout(() => resolve('blocked'), 200))])).resolves.toBe(false);
  const release = vi.fn();
  finish({ release } as unknown as PoolClient);
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
});

it('bounds a transaction whose acquired connection never answers BEGIN and destroys that connection', async () => {
  const release = vi.fn();
  const query = vi.fn(() => new Promise<never>(() => undefined));
  const client = { query, release } as unknown as PoolClient;
  const pool = { connect: async () => client } as unknown as Pool;
  const quota = new PostgresAssistantQuota(pool);
  const scope = { actor: 'a', householdId: 'h', conversationId: 'c', requestId: 'r', runId: 'run', sessionId: 's' };
  const operation = quota.reconcile(scope, 1, { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, estimatedCostMicros: 1 },
    { providerCorrelationId: '8b29ca50-1486-42fb-8502-3f0b2f6d801d' }, performance.now() + 30);
  await expect(Promise.race([operation, new Promise((resolve) => setTimeout(() => resolve('blocked'), 200))])).resolves.toBe(false);
  expect(release).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledWith(true);
});

it.each(['context', 'work', 'commit', 'rollback'] as const)('destroys a stalled transaction during %s without another query', async (phase) => {
  const { withDatabaseActor } = await import(new URL('../dist/persistence/actor-transaction.js', import.meta.url).href) as typeof import('../src/persistence/actor-transaction.js');
  let finish!: () => void;
  const stalled = new Promise<void>((resolve) => { finish = resolve; });
  const release = vi.fn();
  const query = vi.fn(async (sql: string) => {
    if ((phase === 'context' && sql.includes('set_config')) || (phase === 'commit' && sql === 'COMMIT')
      || (phase === 'rollback' && sql === 'ROLLBACK')) await stalled;
    return { rows: [] };
  });
  const client = { query, release } as unknown as PoolClient;
  const pool = { connect: async () => client } as unknown as Pool;
  const operation = withDatabaseActor(pool, 'actor', async () => {
    if (phase === 'work') await stalled;
    if (phase === 'rollback') throw new Error('forced failure');
    return true;
  }, 'BEGIN', performance.now() + 30);
  await expect(operation).rejects.toMatchObject({ code: '57014' });
  expect(release).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledWith(true);
  const count = query.mock.calls.length;
  finish();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(query).toHaveBeenCalledTimes(count);
  expect(release).toHaveBeenCalledOnce();
});
