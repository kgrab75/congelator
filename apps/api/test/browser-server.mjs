import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createServer, request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { hashPassword } from 'better-auth/crypto';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { functionCall, ScriptedModel } from '@openai/agents/testing';
import { Pool } from 'pg';
import { migrateAuth } from '../database/migrate-auth.ts';
import { migrateHouseholds } from '../database/migrate-households.ts';
import { createApp } from '../dist/app.js';
import { createAuth } from '../dist/auth/infrastructure/better-auth.js';
import { createInventoryAssistant } from '../dist/assistant/infrastructure/openai-assistant.js';
import { PostgresAssistantMutations } from '../dist/assistant/infrastructure/postgres-assistant-mutations.js';
import { PostgresAssistantQuota } from '../dist/assistant/infrastructure/postgres-assistant-quota.js';

const origin = 'http://127.0.0.1:4180';
const password = 'Synthetic-password-1!';
const inbox = [];
const clarificationInterruptions = new Map();
const clarify = PostgresAssistantMutations.prototype.clarify;
PostgresAssistantMutations.prototype.clarify = async function (...args) {
  const receipt = await clarify.apply(this, args);
  const scope = args.at(-1)?.recovery;
  const interruption = clarificationInterruptions.get(scope?.requestId);
  if (interruption && interruption.conversationId === scope.conversationId) {
    // The mutation has committed and released its database connection. Stop the original
    // worker before it can write final_answer or publish its result.
    interruption.paused = true;
    await interruption.hold.promise;
  }
  return receipt;
};
let postgres;
let database;
let admin;
let app;
let web;

async function close() {
  for (const { hold } of clarificationInterruptions.values()) hold.resolve();
  web?.closeAllConnections();
  if (web?.listening) await new Promise((resolve) => web.close(resolve));
  try {
    try {
      await app?.close();
    } finally {
      await database?.end();
      await admin?.end();
    }
  } finally {
    await postgres?.stop({ remove: true, removeVolumes: true });
  }
}

async function start() {
  const bootstrapPassword = randomBytes(24).toString('hex');
  const migratorPassword = randomBytes(24).toString('hex');
  const runtimePassword = randomBytes(24).toString('hex');
  postgres = await new PostgreSqlContainer('postgres:18.7-bookworm')
    .withDatabase('congelator')
    .withUsername('congelator_bootstrap')
    .withPassword(bootstrapPassword)
    .withEnvironment({ CONGELATOR_DB_MIGRATOR_PASSWORD: migratorPassword, CONGELATOR_DB_RUNTIME_PASSWORD: runtimePassword })
    .withCopyFilesToContainer([{
      source: fileURLToPath(new URL('../../../infrastructure/postgres/10-poc-roles.sql', import.meta.url)),
      target: '/docker-entrypoint-initdb.d/10-poc-roles.sql',
    }]).start();
  const endpoint = { host: postgres.getHost(), port: postgres.getPort() };
  await migrateAuth({ ...endpoint, migratorPassword, bootstrapPassword });
  await migrateHouseholds({ ...endpoint, password: migratorPassword });
  const bootstrap = new Pool({ ...endpoint, user: 'congelator_bootstrap', password: bootstrapPassword, database: 'congelator' });
  try {
    await bootstrap.query('SELECT app.create_global_product($1, $2, $3, $4)',
      ['Petits pois', 'Marque exemple', '1234567890123', 'Synthetic browser fixture']);
  } finally {
    await bootstrap.end();
  }
  database = new Pool({ ...endpoint, user: 'congelator_runtime', password: runtimePassword, database: 'congelator' });
  admin = new Pool({ ...endpoint, user: 'congelator_bootstrap', password: bootstrapPassword, database: 'congelator' });
  const hash = await hashPassword(password);
  for (const [id, name] of [['owner', 'Lucie'], ['member', 'Camille'], ['homonym', 'Camille'], ['outsider', 'Dominique']]) {
    await database.query('INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)', [
      id, name, `${id}@example.test`,
    ]);
    await database.query(`
      INSERT INTO auth.account (id, "userId", "accountId", "providerId", password, "updatedAt")
      VALUES ($1, $1, $1, 'credential', $2, now())
    `, [id, hash]);
  }
  const auth = createAuth(database, {
    origin, secret: randomBytes(32).toString('hex'), approvedEmails: ['enrollment@example.test'],
  }, { async send(mail) { inbox.push(mail); } });
  const quota = new PostgresAssistantQuota(database);
  const quotaSettings = { model: 'synthetic', promptVersion: 'browser', tariffVersion: 'browser', maxTurns: 1,
    maxToolCalls: 1, timeoutMs: 60_000, prices: { input: 1, cachedInput: 1, cacheWrite: 1, output: 1 },
    limits: { dailyInteractions: 2, userMonthlyBudgetMicros: 2_000_000, globalMonthlyBudgetMicros: 10_000_000 } };
  const scripted = new ScriptedModel(Array.from({ length: 10 }, (_, index) =>
    [functionCall('consulter_stock', {}, { callId: `browser-stock-${index}` })]));
  const model = { async getResponse(request) { await new Promise((resolve) => setTimeout(resolve, 3000)); return { ...await scripted.getResponse(request), rawUsage: {
    input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  } }; }, getStreamedResponse(request) { return scripted.getStreamedResponse(request); } };
  app = await createApp({ logger: false, abortOnError: false }, {
    handler: toNodeHandler(auth), trustLoopbackProxy: false,
    async resolveAssistantSession(headers) {
      const session = await auth.api.getSession({
        headers: fromNodeHeaders(headers), query: { disableCookieCache: true, disableRefresh: true },
      });
      return session?.user.emailVerified ? { actor: session.user.id, sessionId: session.session.id } : null;
    },
    assistantQuota: quota, assistantQuotaSettings: quotaSettings,
    assistant: createInventoryAssistant(model, undefined, { quota, settings: quotaSettings }),
    households: {
      pool: database, origin, async resolveActor(headers) {
        const session = await auth.api.getSession({
          headers: fromNodeHeaders(headers), query: { disableCookieCache: true, disableRefresh: true },
        });
        return session?.user.emailVerified ? session.user.id : null;
      },
    },
  });
  await app.listen(0, '127.0.0.1');

  web = createServer(async (incoming, response) => {
    const url = new URL(incoming.url, origin);
    if (url.pathname === '/__test/expire-assistant-run' && incoming.method === 'POST') {
      const requestId = url.searchParams.get('requestId');
      const conversationId = url.searchParams.get('conversationId');
      if (!/^[0-9a-f-]{36}$/u.test(requestId ?? '') || !/^[0-9a-f-]{36}$/u.test(conversationId ?? '')) {
        response.writeHead(400).end();
        return;
      }
      let dispatched = false;
      for (let attempt = 0; attempt < 50 && !dispatched; attempt += 1) {
        const result = await admin.query(`SELECT 1 FROM app.assistant_quota_call
          WHERE request_id = $1 AND conversation_id = $2 AND dispatched_at IS NOT NULL AND input_tokens IS NULL`, [requestId, conversationId]);
        dispatched = result.rowCount === 1;
        if (!dispatched) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (!dispatched) { response.writeHead(409).end(); return; }
      await admin.query('UPDATE app.assistant_request_journal SET stream_expires_at = clock_timestamp() WHERE request_id = $1 AND conversation_id = $2', [requestId, conversationId]);
      await admin.query('UPDATE app.assistant_conversation SET lease_expires_at = clock_timestamp() WHERE id = $1', [conversationId]);
      response.writeHead(204).end();
      return;
    }
    if (url.pathname === '/__test/assistant-clarification-crash') {
      const requestId = url.searchParams.get('requestId');
      const conversationId = url.searchParams.get('conversationId');
      if (!/^[0-9a-f-]{36}$/u.test(requestId ?? '') || !/^[0-9a-f-]{36}$/u.test(conversationId ?? '')) {
        response.writeHead(400).end(); return;
      }
      const interruption = clarificationInterruptions.get(requestId);
      if (incoming.method === 'POST' && !interruption) {
        clarificationInterruptions.set(requestId, { conversationId, paused: false, hold: Promise.withResolvers() });
        response.writeHead(204).end(); return;
      }
      if (!interruption?.paused || interruption.conversationId !== conversationId) {
        response.writeHead(409).end(); return;
      }
      if (incoming.method === 'PUT') {
        const expired = await admin.query(`WITH expired AS (
          UPDATE app.assistant_conversation c SET lease_expires_at = clock_timestamp() - interval '1 second'
          FROM app.assistant_request_journal j
          WHERE j.request_id = $1 AND c.id = $2 AND j.conversation_id = c.id AND j.attempt_id = c.run_id
            AND j.receipt IS NOT NULL AND j.final_answer IS NULL
          RETURNING c.id
        )
        UPDATE app.assistant_request_journal j SET stream_expires_at = clock_timestamp() - interval '1 second'
        FROM expired WHERE j.request_id = $1 AND j.conversation_id = expired.id`, [requestId, conversationId]);
        response.writeHead(expired.rowCount === 1 ? 204 : 409).end(); return;
      }
      if (incoming.method === 'GET') {
        const { rows: [state] } = await admin.query(`SELECT j.request_id AS "requestId", j.conversation_id AS "conversationId",
          j.attempt_id AS "attemptId", j.receipt, j.final_answer AS "finalAnswer",
          c.lease_expires_at <= clock_timestamp() AS "conversationLeaseExpired",
          j.stream_expires_at <= clock_timestamp() AS "streamLeaseExpired",
          (SELECT count(*)::int FROM app.assistant_conversation_turn t
            WHERE t.conversation_id = c.id AND t.request_id = j.request_id) AS "finalizedTurns",
          (SELECT count(*)::int FROM app.stock_movement m
            WHERE m.household_id = c.household_id AND m.source = 'ASSISTANT') AS "assistantMovements"
          FROM app.assistant_request_journal j JOIN app.assistant_conversation c ON c.id = j.conversation_id
          WHERE j.request_id = $1 AND c.id = $2`, [requestId, conversationId]);
        if (!state) { response.writeHead(404).end(); return; }
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(state));
        return;
      }
      response.writeHead(405).end();
      return;
    }
    if (url.pathname === '/__test/mailbox') {
      const match = inbox.findLast(({ kind, to }) => kind === url.searchParams.get('kind') && to === url.searchParams.get('to'));
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Cache-Control', 'no-store');
      response.end(JSON.stringify(match ?? null));
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      const forward = request(`http://127.0.0.1:${app.getHttpServer().address().port}${url.pathname}${url.search}`, {
        method: incoming.method, headers: incoming.headers,
      }, (upstream) => {
        response.writeHead(upstream.statusCode, upstream.headers);
        upstream.pipe(response);
      });
      forward.on('error', () => { response.writeHead(502).end(); });
      incoming.pipe(forward);
      return;
    }

    // Serve only the fixture's production web build and its client-side routes.
    const types = { js: 'text/javascript', css: 'text/css', png: 'image/png', webmanifest: 'application/manifest+json' };
    const staticPath = /^\/(?:assets\/[\w.-]+\.(?:js|css)|(?:sw|workbox-[\w-]+)\.js|icon-(?:192|512)\.png|manifest\.webmanifest)$/.test(url.pathname);
    const filename = staticPath ? url.pathname.slice(1) : 'index.html';
    const file = createReadStream(new URL(`../../../dist/apps/web/${filename}`, import.meta.url));
    file.on('open', () => {
      response.setHeader('Content-Type', types[filename.split('.').at(-1)] ?? 'text/html');
      file.pipe(response);
    });
    file.on('error', () => response.writeHead(404).end());
  });
  await new Promise((resolve, reject) => {
    web.once('error', reject);
    web.listen(4180, '127.0.0.1', resolve);
  });
}

try {
  await start();
} catch (error) {
  await close();
  throw error;
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { void close().catch((error) => { console.error(error); process.exitCode = 1; }); });
}
