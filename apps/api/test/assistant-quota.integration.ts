import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { migrateAuth } from '../database/migrate-auth.ts';
import { migrateHouseholds } from '../database/migrate-households.ts';

const { PostgresAssistantQuota } = await import(
  new URL('../dist/assistant/infrastructure/postgres-assistant-quota.js', import.meta.url).href
) as typeof import('../src/assistant/infrastructure/postgres-assistant-quota.js');
const { PostgresAssistantRecovery } = await import(
  new URL('../dist/assistant/infrastructure/postgres-assistant-recovery.js', import.meta.url).href
) as typeof import('../src/assistant/infrastructure/postgres-assistant-recovery.js');
const { withDatabaseActor } = await import(
  new URL('../dist/persistence/actor-transaction.js', import.meta.url).href
) as typeof import('../src/persistence/actor-transaction.js');
const { createApp } = await import(new URL('../dist/app.js', import.meta.url).href) as typeof import('../src/app.js');
const { createInventoryAssistant } = await import(
  new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href
) as typeof import('../src/assistant/infrastructure/openai-assistant.js');

const alice = 'quota-alice';
const bob = 'quota-bob';
const call = {
  ordinal: 1, provider: 'openai', model: 'test-model', promptVersion: 'test-prompt-v1',
  tariffVersion: 'test-tariff-v1', currency: 'EUR', maximumCostMicros: 60,
} as const;
const limits = { dailyInteractions: 30, userMonthlyBudgetMicros: 100, globalMonthlyBudgetMicros: 100 };
const usage = { inputTokens: 25, cachedInputTokens: 7, cacheWriteTokens: 3, outputTokens: 5, estimatedCostMicros: 20 };
const dispatchParameters = () => ({ deadline: performance.now() + 60_000, providerCorrelationId: randomUUID() });
const operatorList = 'SELECT * FROM app.list_uncertain_assistant_quota_calls($1, $2)';
const operatorSettle = 'SELECT app.settle_uncertain_assistant_quota_call($1, $2, $3, $4, $5, $6, $7, $8) AS settled';

let container: StartedPostgreSqlContainer | undefined;
let bootstrap: Client;
let runtime: Pool;
let quota: InstanceType<typeof PostgresAssistantQuota>;
let recovery: InstanceType<typeof PostgresAssistantRecovery>;

beforeAll(async () => {
  const bootstrapPassword = randomBytes(24).toString('hex');
  const migratorPassword = randomBytes(24).toString('hex');
  const runtimePassword = randomBytes(24).toString('hex');
  const localSocket = process.env.CONGELATOR_ASSISTANT_QUOTA_TEST_SOCKET;
  if (localSocket && !/^\/tmp\/congelator-ast009-[a-zA-Z0-9._-]+\/socket$/.test(localSocket)) {
    throw new Error('Expected the dedicated integration-test PostgreSQL socket under /tmp');
  }
  if (!localSocket) {
    container = await new PostgreSqlContainer('postgres:18.7-bookworm')
      .withDatabase('congelator').withUsername('congelator_bootstrap').withPassword(bootstrapPassword)
      .withEnvironment({ CONGELATOR_DB_MIGRATOR_PASSWORD: migratorPassword, CONGELATOR_DB_RUNTIME_PASSWORD: runtimePassword })
      .withCopyFilesToContainer([{
        source: fileURLToPath(new URL('../../../infrastructure/postgres/10-poc-roles.sql', import.meta.url)),
        target: '/docker-entrypoint-initdb.d/10-poc-roles.sql',
      }]).start();
  }
  const endpoint = localSocket ? { host: localSocket, port: 5432 } : { host: container!.getHost(), port: container!.getPort() };
  bootstrap = new Client({ ...endpoint, database: 'congelator', user: 'congelator_bootstrap', password: bootstrapPassword });
  await bootstrap.connect();
  if (localSocket) {
    const { rows: [settings] } = await bootstrap.query<{ data_directory: string }>('SHOW data_directory');
    if (settings.data_directory !== new URL('../data', `file://${localSocket}/`).pathname) {
      throw new Error('Expected the dedicated integration-test PostgreSQL cluster');
    }
  }
  await migrateAuth({ ...endpoint, migratorPassword, bootstrapPassword });
  await migrateHouseholds({ ...endpoint, password: migratorPassword });
  await bootstrap.query(`DO $$ BEGIN CREATE ROLE congelator_quota_test_operator NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    GRANT USAGE ON SCHEMA app TO congelator_quota_test_operator;
    GRANT EXECUTE ON FUNCTION app.list_uncertain_assistant_quota_calls(timestamptz, timestamptz),
      app.settle_uncertain_assistant_quota_call(text, uuid, text, bigint, bigint, bigint, bigint, bigint) TO congelator_quota_test_operator`);
  runtime = new Pool({ ...endpoint, database: 'congelator', user: 'congelator_runtime', password: runtimePassword, max: 4 });
  quota = new PostgresAssistantQuota(runtime);
  recovery = new PostgresAssistantRecovery(runtime);
  for (const actor of [alice, bob]) {
    await runtime.query('INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $2, true) ON CONFLICT DO NOTHING',
      [actor, `${actor}@example.test`]);
  }
});

beforeEach(async () => {
  await bootstrap.query('TRUNCATE app.assistant_quota_call');
});

afterAll(async () => {
  await runtime?.end();
  await bootstrap?.end();
  await container?.stop();
});

async function createRequest(actor: string, sessionId = randomUUID()) {
  const householdId = await withDatabaseActor(runtime, actor, async (client) => {
    const { rows: [row] } = await client.query<{ id: string }>('SELECT app.create_household($1) AS id', ['Quota fixture']);
    return row.id;
  });
  await runtime.query(`INSERT INTO auth.session (id, "userId", "expiresAt", token, "updatedAt")
    VALUES ($1, $2, clock_timestamp() + interval '1 hour', $3, clock_timestamp()) ON CONFLICT (id) DO NOTHING`,
  [sessionId, actor, randomUUID()]);
  const conversationId = await recovery.generation(actor, householdId, sessionId);
  if (!conversationId) throw new Error('Expected a conversation');
  return { actor, householdId, sessionId, conversationId, requestId: randomUUID(), runId: randomUUID() };
}

async function createRun(actor: string, sessionId = randomUUID()) {
  const scope = await createRequest(actor, sessionId);
  expect(await recovery.start({ ...scope, message: 'Test inventory question' })).toMatchObject({ status: 'acquired' });
  return scope;
}

it.each([false, true])('recovers a failed provider call through HTTP and SSE with durable accounting (usage: %s)', async (hasUsage) => {
  const scope = await createRequest(alice);
  const origin = 'http://localhost:3000';
  const settings = { model: call.model, promptVersion: call.promptVersion, tariffVersion: call.tariffVersion,
    prices: { input: 1_000_000, cachedInput: 100_000, cacheWrite: 1_250_000, output: 2_000_000 },
    maxToolCalls: 15, maxTurns: 8, timeoutMs: 60_000,
    limits: { dailyInteractions: 30, userMonthlyBudgetMicros: 2_000_000, globalMonthlyBudgetMicros: 10_000_000 } };
  const assistant = createInventoryAssistant(call.model, 'synthetic-key', { quota, settings });
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async () => alice },
    resolveAssistantSession: async () => ({ actor: alice, sessionId: scope.sessionId }),
    assistant, assistantQuota: quota, assistantQuotaSettings: settings,
  });
  const realFetch = globalThis.fetch;
  const provider = vi.fn<typeof fetch>(async () => Response.json({
    id: 'resp_recovery_fixture', status: hasUsage ? 'completed' : 'incomplete',
    output: hasUsage ? [{ type: 'message', role: 'assistant', id: 'msg_fixture', status: 'completed',
      content: [{ type: 'unsupported_fixture' }] }] : [],
    incomplete_details: hasUsage ? null : { reason: 'max_output_tokens' },
    usage: hasUsage ? { input_tokens: 101, output_tokens: 2, total_tokens: 103,
      input_tokens_details: { cached_tokens: 90 }, output_tokens_details: { reasoning_tokens: 0 } } : null,
  }, { headers: { 'x-request-id': 'req_recovery_fixture' } }));
  const state = async () => (await bootstrap.query(`SELECT j.attempt_id, j.receipt, j.plan, j.final_answer,
    (SELECT count(*)::int FROM app.assistant_conversation_turn t WHERE t.conversation_id = c.id) AS turns,
    (SELECT count(*)::int FROM app.assistant_pending_action p WHERE p.household_id = c.household_id) AS pending_actions,
    (SELECT count(*)::int FROM app.stock_command s WHERE s.household_id = c.household_id) AS stock_commands,
    (SELECT count(*)::int FROM app.stock_movement m WHERE m.household_id = c.household_id) AS movements
    FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id WHERE j.request_id = $1`,
  [scope.requestId])).rows;
  const callState = async () => (await bootstrap.query(`SELECT attempt_id, call_ordinal, provider_correlation_id,
    dispatched_at, reconciled_at, input_tokens, output_tokens, provider_request_id, provider_response_id
    FROM app.assistant_quota_call WHERE request_id = $1`, [scope.requestId])).rows;
  try {
    await app.listen(0, '127.0.0.1');
    const root = await app.getUrl();
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith(`${root}/`) ? realFetch(input, init) : provider(input, init);
    });
    const endpoint = `${root}/api/households/${scope.householdId}/assistant`;
    const identity = { conversationId: scope.conversationId, requestId: scope.requestId };
    const send = (path: string, body: object) => fetch(`${endpoint}/${path}`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const get = (path: string) => fetch(`${endpoint}/${path}?conversationId=${scope.conversationId}`);
    const readEvents = async () => {
      const response = await get(`runs/${scope.requestId}/events`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const frames = (await response.text()).split('\n\n').filter((frame) => frame.startsWith('id: '));
      return frames.map((frame) => {
        const [id, type, data] = frame.split('\n');
        const event = JSON.parse(data.slice('data: '.length)) as { sequence: number; type: string };
        expect(id).toBe(`id: ${event.sequence}`);
        expect(type).toBe(`event: ${event.type}`);
        return event;
      });
    };
    const started = await send('runs', { ...identity, message: 'Peux-tu ajouter 2 portions de soupe dans tiroir bas ?' });
    expect(started.status).toBe(202);
    expect(await started.json()).toEqual({ runId: scope.requestId });
    const code = hasUsage ? 'provider_result_unavailable' : 'provider_outcome_unknown';
    const firstError = { version: 1, sequence: 1, type: 'error', payload: { code } };
    expect(await readEvents()).toEqual([firstError]);
    const firstSnapshot = await get(`runs/${scope.requestId}`);
    expect(firstSnapshot.status).toBe(200);
    expect(await firstSnapshot.json()).toEqual({ status: 'error', events: [firstError] });
    expect(await (await get(`requests/${scope.requestId}`)).json()).toEqual({ status: 'pending' });
    const before = await state();
    expect(before).toEqual([{ attempt_id: expect.any(String), receipt: null, plan: null, final_answer: null,
      turns: 0, pending_actions: 0, stock_commands: 0, movements: 0 }]);
    expect(provider).toHaveBeenCalledOnce();
    const correlation = new Headers(provider.mock.calls[0][1]?.headers).get('X-Client-Request-Id');
    expect(correlation).toMatch(/^[a-f0-9-]{36}$/u);
    const ledger = await callState();
    expect(ledger).toEqual([{ attempt_id: before[0].attempt_id, call_ordinal: 1, provider_correlation_id: correlation,
      dispatched_at: expect.any(Date), reconciled_at: hasUsage ? expect.any(Date) : null,
      input_tokens: hasUsage ? '101' : null, output_tokens: hasUsage ? '2' : null,
      provider_request_id: 'req_recovery_fixture', provider_response_id: 'resp_recovery_fixture' }]);

    const resumed = await send('requests/resume', identity);
    expect(resumed.status).toBe(200);
    const { message } = await resumed.json() as { message: string };
    expect(message).toContain('Consulte le stock et l’historique');
    expect(message).not.toContain('quota');
    expect(await (await get(`requests/${scope.requestId}`)).json()).toEqual({ status: 'completed', answer: message });
    const completed = { version: 1, sequence: 3, type: 'completed', payload: { message } };
    expect(await readEvents()).toEqual([firstError, { version: 1, sequence: 2, type: 'text.delta', payload: { delta: message } }, completed]);
    const after = await state();
    expect(after).toEqual([{ ...before[0], attempt_id: expect.any(String), final_answer: message, turns: 1 }]);
    expect(after[0].attempt_id).not.toBe(before[0].attempt_id);
    expect(await callState()).toEqual(ledger);
    expect(provider).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});

it('allows just one across concurrent households when the common budget cannot cover both', async () => {
  const [first, second] = await Promise.all([createRun(alice), createRun(bob)]);
  await bootstrap.query('BEGIN');
  const { rows: [blocker] } = await bootstrap.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid,
    pg_advisory_xact_lock(hashtextextended('app.assistant_quota_call', 0))`);
  const outcomes = Promise.all([quota.reserve(first, call, limits), quota.reserve(second, call, limits)]);
  try {
    let waiting = 0;
    for (let attempt = 0; attempt < 100 && waiting < 2; attempt += 1) {
      const { rowCount } = await runtime.query(`SELECT pid FROM pg_stat_activity
        WHERE query LIKE 'SELECT app.reserve_assistant_quota_call(%' AND $1 = ANY(pg_blocking_pids(pid))`, [blocker.pid]);
      waiting = rowCount ?? 0;
      if (waiting < 2) await delay(25);
    }
    expect(waiting).toBe(2);
  } finally {
    await bootstrap.query('COMMIT');
  }
  expect((await outcomes).sort()).toEqual(['global-budget', 'reserved']);
});

it('shares actor caps across households and counts each request once per day', async () => {
  const first = await createRun(alice);
  const second = await createRun(alice, first.sessionId);
  const aliceLimits = { ...limits, dailyInteractions: 1, globalMonthlyBudgetMicros: 500 };
  expect(await quota.reserve(first, call, aliceLimits)).toBe('reserved');
  expect(await quota.reserve(first, { ...call, ordinal: 2, maximumCostMicros: 20 }, aliceLimits)).toBe('reserved');
  expect(await quota.reserve(second, call, aliceLimits)).toBe('daily-limit');
  expect(await quota.reserve(second, call, { ...aliceLimits, dailyInteractions: 30 })).toBe('user-budget');
  expect(await quota.readUserUsage(alice, first.sessionId)).toEqual({ dailyInteractions: 1, monthlyCostMicros: 80 });
});

it('deduplicates reservation, dispatch and reconciliation, and records the observed usage', async () => {
  const scope = await createRun(alice);
  const receipt = dispatchParameters();
  const proof = { providerCorrelationId: receipt.providerCorrelationId, providerRequestId: 'req_quota_fixture', providerResponseId: 'resp_quota_fixture' };
  expect(await quota.reserve(scope, call, limits)).toBe('reserved');
  expect(await quota.reserve(scope, call, limits)).toBe('duplicate');
  expect(await Promise.all([quota.dispatch(scope, 1, receipt), quota.dispatch(scope, 1, receipt)]))
    .toEqual(expect.arrayContaining([true, false]));
  expect(await quota.reserve(scope, call, limits)).toBe('already-dispatched');
  expect(await quota.reconcile(scope, 1, usage, proof)).toBe(true);
  expect(await quota.reserve(scope, call, limits)).toBe('already-reconciled');
  expect(await quota.reconcile(scope, 1, usage, proof)).toBe(true);
  expect(await quota.reconcile(scope, 1, { ...usage, estimatedCostMicros: 1 }, proof)).toBe(false);
  expect(await quota.readUserUsage(alice, scope.sessionId)).toEqual({ dailyInteractions: 1, monthlyCostMicros: 20 });
  expect((await bootstrap.query(`SELECT provider, model, prompt_version, tariff_version, input_tokens, cached_input_tokens,
    cache_write_tokens, output_tokens, estimated_cost_micros, provider_request_id, provider_response_id
    FROM app.assistant_quota_call`)).rows).toEqual([{
    provider: call.provider, model: call.model, prompt_version: call.promptVersion, tariff_version: call.tariffVersion,
    input_tokens: '25', cached_input_tokens: '7', cache_write_tokens: '3', output_tokens: '5', estimated_cost_micros: '20',
    provider_request_id: proof.providerRequestId, provider_response_id: proof.providerResponseId,
  }]);
});

it('allows exactly one new attempt to reserve an unsent call without counting the previous hold twice', async () => {
  const first = await createRun(alice);
  expect(await quota.reserve(first, call, limits)).toBe('reserved');
  await withDatabaseActor(runtime, alice, (client) => client.query(
    'SELECT app.release_assistant_run($1, $2, $3)', [first.householdId, first.conversationId, first.runId],
  ));
  const retries = [first, first].map((scope) => ({ ...scope, runId: randomUUID() }));
  const outcomes = await Promise.all(retries.map((scope) => recovery.resume(scope)));
  expect(outcomes.map(({ status }) => status).sort()).toEqual(['acquired', 'busy']);
  const winner = retries[outcomes.findIndex(({ status }) => status === 'acquired')];
  expect(await quota.reserve(winner, call, limits)).toBe('reserved');
  expect(await quota.dispatch(first, 1, dispatchParameters())).toBe(false);
  expect(await quota.dispatch(winner, 1, dispatchParameters())).toBe(true);
  expect(await quota.readUserUsage(alice, first.sessionId)).toEqual({ dailyInteractions: 1, monthlyCostMicros: 60 });
  expect((await bootstrap.query(`SELECT attempt_id, dispatched_at IS NOT NULL AS dispatched
    FROM app.assistant_quota_call WHERE request_id = $1`, [first.requestId])).rows)
    .toEqual([{ attempt_id: winner.runId, dispatched: true }]);
});

it('requires the originating active session for requests admitted through the non-streaming endpoint', async () => {
  const first = await createRun(alice);
  const other = await createRun(alice);
  const request = { ...first, requestId: randomUUID(), runId: randomUUID(), message: 'Test inventory question' };
  const release = (runId: string) => withDatabaseActor(runtime, alice, (client) => client.query(
    'SELECT app.release_assistant_run($1, $2, $3)', [first.householdId, first.conversationId, runId],
  ));
  await release(first.runId);
  expect(await recovery.claim(request)).toMatchObject({ status: 'acquired' });
  expect(await quota.reserve({ ...request, sessionId: other.sessionId }, call, limits)).toBe('unavailable');
  await release(request.runId);
  const retry = { ...request, runId: randomUUID() };
  const rejected = { ...retry, sessionId: other.sessionId };
  expect(await recovery.status(rejected)).toEqual({ status: 'session_replaced' });
  expect(await recovery.resume(rejected)).toEqual({ status: 'unavailable' });
  expect(await recovery.resume(retry)).toMatchObject({ status: 'acquired' });
  expect(await quota.reserve(retry, call, limits)).toBe('reserved');
});

it('recovers expired undispatched holds and retains dispatched uncertainty after conversation deletion', async () => {
  const [first, second] = await Promise.all([createRun(alice), createRun(bob)]);
  expect(await quota.reserve(first, call, limits)).toBe('reserved');
  await bootstrap.query('UPDATE app.assistant_quota_call SET expires_at = clock_timestamp() WHERE request_id = $1', [first.requestId]);
  expect(await quota.dispatch(first, 1, dispatchParameters())).toBe(false);
  expect(await quota.reserve(second, call, limits)).toBe('reserved');
  expect(await quota.dispatch(second, 1, dispatchParameters())).toBe(true);
  await bootstrap.query('UPDATE app.assistant_quota_call SET expires_at = clock_timestamp() WHERE request_id = $1', [second.requestId]);
  expect(await recovery.deleteGeneration(bob, second.householdId, second.sessionId, second.conversationId)).toBe(true);
  expect(await quota.reserve(first, call, limits)).toBe('global-budget');
  expect(await quota.readUserUsage(bob, second.sessionId)).toEqual({ dailyInteractions: 1, monthlyCostMicros: 60 });
  expect(await quota.readUserUsage(alice, first.sessionId)).toEqual({ dailyInteractions: 0, monthlyCostMicros: 0 });
});

it('requires the originating active session and the fenced attempt, and denies direct ledger access', async () => {
  const [first, second] = await Promise.all([createRun(alice), createRun(bob)]);
  expect(await quota.reserve({ ...first, runId: randomUUID() }, call, limits)).toBe('unavailable');
  expect(await quota.reserve({ ...first, sessionId: second.sessionId }, call, limits)).toBe('unavailable');
  expect(await quota.reserve({ ...first, actor: bob, sessionId: second.sessionId }, call, limits)).toBe('unavailable');
  expect(await quota.reserve(first, call, limits)).toBe('reserved');
  await runtime.query('DELETE FROM auth.session WHERE id = $1', [first.sessionId]);
  expect(await quota.dispatch(first, 1, dispatchParameters())).toBe(false);
  expect(await quota.readUserUsage(alice, first.sessionId)).toBeNull();
  expect((await bootstrap.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_catalog.pg_class
    WHERE oid = 'app.assistant_quota_call'::regclass`)).rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  await expect(runtime.query('SELECT * FROM app.assistant_quota_call')).rejects.toMatchObject({ code: '42501' });
});

it('reports only aggregate global budget thresholds to the technical alert sink', async () => {
  const thresholds: number[] = [];
  const instrumented = new PostgresAssistantQuota(runtime, (threshold) => thresholds.push(threshold));
  const first = await createRun(alice);
  expect(await instrumented.reserve(first, call, limits)).toBe('reserved');
  expect(thresholds).toEqual([50]);
  const second = await createRun(bob);
  expect(await instrumented.reserve(second, call, limits)).toBe('global-budget');
  expect(thresholds).toEqual([50, 100]);
});

it('retains unknown cache-write usage instead of recording zero', async () => {
  const scope = await createRun(alice);
  const receipt = dispatchParameters();
  expect(await quota.reserve(scope, call, limits)).toBe('reserved');
  expect(await quota.dispatch(scope, 1, receipt)).toBe(true);
  const partial = { inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens, estimatedCostMicros: usage.estimatedCostMicros };
  expect(await quota.reconcile(scope, 1, partial, { providerCorrelationId: receipt.providerCorrelationId })).toBe(true);
  expect(await quota.reconcile(scope, 1, partial, { providerCorrelationId: receipt.providerCorrelationId })).toBe(true);
  expect((await bootstrap.query('SELECT cache_write_tokens FROM app.assistant_quota_call')).rows[0].cache_write_tokens).toBeNull();
});

it('reconciles an observed response after session revocation using the original server-only identifiers', async () => {
  const [scope, unrelated] = await Promise.all([createRun(alice), createRun(bob)]);
  const receipt = dispatchParameters();
  const proof = { providerCorrelationId: receipt.providerCorrelationId };
  expect(await quota.reserve(scope, call, limits)).toBe('reserved');
  expect(await quota.dispatch(scope, 1, receipt)).toBe(true);
  expect(await recovery.deleteGeneration(alice, scope.householdId, scope.sessionId, scope.conversationId)).toBe(true);
  await runtime.query('DELETE FROM auth.session WHERE id = $1', [scope.sessionId]);
  expect(await quota.reconcile({ ...scope, actor: bob }, 1, usage, proof)).toBe(false);
  expect(await quota.reconcile({ ...scope, sessionId: unrelated.sessionId }, 1, usage, proof)).toBe(false);
  expect(await quota.reconcile(scope, 1, usage, { providerCorrelationId: randomUUID() })).toBe(false);
  expect(await quota.reconcile(scope, 1, usage, proof)).toBe(true);
  expect(await quota.reserve(unrelated, call, limits)).toBe('reserved');
});

it('settles an uncertain provider dispatch through the private operator grant after the session is gone', async () => {
  const [scope, unrelated] = await Promise.all([createRun(alice), createRun(bob)]);
  const receipt = dispatchParameters();
  const proof = { providerCorrelationId: receipt.providerCorrelationId, providerRequestId: 'req_timeout_fixture' };
  const range = ['2000-01-01', '2100-01-01'];
  const charges = ['openai', receipt.providerCorrelationId, 'case_fixture_charged', 25, 7, 3, 5, 20];
  expect(await quota.reserve(scope, call, limits)).toBe('reserved');
  expect(await quota.dispatch(scope, 1, receipt)).toBe(true);
  expect(await quota.recordProviderReceipt(scope, 1, proof)).toBe(true);
  await runtime.query('DELETE FROM auth.session WHERE id = $1', [scope.sessionId]);
  expect(await quota.reserve(unrelated, call, limits)).toBe('global-budget');
  await bootstrap.query('UPDATE app.assistant_quota_call SET expires_at = clock_timestamp() WHERE request_id = $1', [scope.requestId]);
  await expect(runtime.query(operatorList, range)).rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query(operatorSettle, charges)).rejects.toMatchObject({ code: '42501' });
  await bootstrap.query('SET ROLE congelator_quota_test_operator');
  try {
    await expect(bootstrap.query('SELECT * FROM app.assistant_quota_call')).rejects.toMatchObject({ code: '42501' });
    const [unknown] = (await bootstrap.query(operatorList, range)).rows;
    expect(unknown).toEqual({ provider: 'openai', correlation_id: receipt.providerCorrelationId, provider_request_id: proof.providerRequestId,
      provider_response_id: null, model: call.model, tariff_version: call.tariffVersion, currency: 'EUR', dispatched_at: expect.any(Date),
      maximum_cost_micros: '60' });
    expect((await bootstrap.query(operatorSettle, ['other', ...charges.slice(1)])).rows).toEqual([{ settled: false }]);
    expect((await bootstrap.query(operatorSettle, charges)).rows).toEqual([{ settled: true }]);
    expect((await bootstrap.query(operatorSettle, charges)).rows).toEqual([{ settled: true }]);
    expect((await bootstrap.query(operatorSettle, [...charges.slice(0, -1), 0])).rows).toEqual([{ settled: false }]);
    expect((await bootstrap.query(operatorList, range)).rows).toEqual([]);
  } finally {
    await bootstrap.query('RESET ROLE');
  }
  expect(await quota.reserve(unrelated, call, limits)).toBe('reserved');
});

it('records confirmed no-charge evidence while leaving token counts unknown', async () => {
  const scope = await createRun(alice);
  const receipt = dispatchParameters();
  const noCharge = ['openai', receipt.providerCorrelationId, 'case_fixture_no_charge', null, null, null, null, 0];
  expect(await quota.reserve(scope, call, limits)).toBe('reserved');
  expect(await quota.dispatch(scope, 1, receipt)).toBe(true);
  expect((await bootstrap.query(operatorSettle, noCharge)).rows).toEqual([{ settled: false }]);
  await bootstrap.query('UPDATE app.assistant_quota_call SET expires_at = clock_timestamp() WHERE request_id = $1', [scope.requestId]);
  expect((await bootstrap.query(operatorSettle, noCharge)).rows).toEqual([{ settled: true }]);
  expect((await bootstrap.query(`SELECT reconciliation_source, reconciliation_evidence, input_tokens, estimated_cost_micros
    FROM app.assistant_quota_call`)).rows).toEqual([{
    reconciliation_source: 'operator-no-charge', reconciliation_evidence: 'case_fixture_no_charge',
    input_tokens: null, estimated_cost_micros: '0',
  }]);
  expect(await quota.readUserUsage(alice, scope.sessionId)).toEqual({ dailyInteractions: 1, monthlyCostMicros: 0 });
});

it('leaves the reservation undispatched when PostgreSQL waits beyond the run deadline', async () => {
  const scope = await createRun(alice);
  expect(await quota.reserve(scope, call, limits)).toBe('reserved');
  await bootstrap.query('BEGIN');
  await bootstrap.query("SELECT pg_advisory_xact_lock(hashtextextended('app.assistant_quota_call', 0))");
  try {
    const result = await Promise.race([quota.dispatch(scope, 1, { ...dispatchParameters(), deadline: performance.now() + 300 }),
      delay(2_000, 'exceeded test deadline')]);
    expect(result).toBe(false);
  } finally {
    await bootstrap.query('COMMIT');
  }
  expect((await bootstrap.query('SELECT dispatched_at, provider_correlation_id FROM app.assistant_quota_call')).rows)
    .toEqual([{ dispatched_at: null, provider_correlation_id: null }]);
  expect(await quota.dispatch(scope, 1, dispatchParameters())).toBe(true);
});

it('bounds post-response reconciliation while a global quota lock is held', async () => {
  const scope = await createRun(alice);
  const receipt = dispatchParameters();
  expect(await quota.reserve(scope, call, limits)).toBe('reserved');
  expect(await quota.dispatch(scope, 1, receipt)).toBe(true);
  await bootstrap.query('BEGIN');
  await bootstrap.query("SELECT pg_advisory_xact_lock(hashtextextended('app.assistant_quota_call', 0))");
  const proof = { providerCorrelationId: receipt.providerCorrelationId };
  try {
    const result = await Promise.race([quota.reconcile(scope, 1, usage, proof, performance.now() + 300),
      delay(2_000, 'exceeded test deadline')]);
    expect(result).toBe(false);
  } finally { await bootstrap.query('COMMIT'); }
  expect(await quota.reconcile(scope, 1, usage, proof)).toBe(true);
});

it('exposes personal usage only through an authenticated household membership', async () => {
  const { createApp } = await import(new URL('../dist/app.js', import.meta.url).href) as typeof import('../src/app.js');
  const first = await createRun(alice);
  const second = await createRun(bob);
  expect(await quota.reserve(first, call, limits)).toBe('reserved');
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin: 'https://example.test', resolveActor: async () => alice },
    resolveAssistantSession: async () => ({ actor: alice, sessionId: first.sessionId }),
    assistantQuota: quota,
    assistantQuotaSettings: { model: 'test-model', promptVersion: 'p', tariffVersion: 't', maxTurns: 8, maxToolCalls: 15,
      timeoutMs: 60_000, limits, prices: { input: 1, cachedInput: 1, cacheWrite: 1, output: 1 } },
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  try {
    const base = `http://127.0.0.1:${address.port}/api/households`;
    const own = await fetch(`${base}/${first.householdId}/assistant/quota`);
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual({ dailyInteractions: 1, dailyLimit: 30, monthlyCostMicros: 60, monthlyLimitMicros: 100 });
    expect((await fetch(`${base}/${second.householdId}/assistant/quota`)).status).toBe(404);
    await runtime.query('DELETE FROM auth.session WHERE id = $1', [first.sessionId]);
    expect((await fetch(`${base}/${first.householdId}/assistant/quota`)).status).toBe(404);
  } finally { await app.close(); }
});
