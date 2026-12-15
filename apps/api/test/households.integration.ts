import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { assistantMessage, functionCall, modelError, ScriptedModel } from '@openai/agents/testing';
import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { hashPassword } from 'better-auth/crypto';
import { Client, Pool } from 'pg';
import type { PoolClient, QueryResult } from 'pg';
import { afterAll, assert, beforeAll, expect, it } from 'vitest';
import { Migration20261201001300 } from '../database/household-migrations/Migration20261201001300.ts';
import { Migration20261201001700 } from '../database/household-migrations/Migration20261201001700.ts';
import { migrateAuth } from '../database/migrate-auth.ts';
import { migrateHouseholds } from '../database/migrate-households.ts';
import type { AssistantPort } from '../src/assistant/application/assistant.js';
import type { AssistantRunEvent } from '../src/assistant/application/run-events.js';
import type { FreezerDetail, FreezerSummary, StorageLocation } from '../src/freezers/application/freezers.js';
import type { HouseholdMembership } from '../src/households/application/households.js';
import { reportedApiAddress } from './api-listener.ts';

const { createApp } = await import(new URL('../dist/app.js', import.meta.url).href) as typeof import('../src/app.js');
const { operationalLogger } = await import(new URL('../dist/observability/http.js', import.meta.url).href) as typeof import('../src/observability/http.js');
const { requestTracing } = await import(new URL('../dist/observability/tracing.js', import.meta.url).href) as typeof import('../src/observability/tracing.js');
const { createInventoryAssistant } = await import(new URL('../dist/assistant/infrastructure/openai-assistant.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/openai-assistant.js');
const { PostgresAssistantInventory } = await import(new URL('../dist/assistant/infrastructure/postgres-assistant-inventory.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/postgres-assistant-inventory.js');
const { PostgresAssistantConversations } = await import(new URL('../dist/assistant/infrastructure/postgres-assistant-conversations.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/postgres-assistant-conversations.js');
const { PostgresAssistantRecovery } = await import(new URL('../dist/assistant/infrastructure/postgres-assistant-recovery.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/postgres-assistant-recovery.js');
const { PostgresAssistantMutations } = await import(new URL('../dist/assistant/infrastructure/postgres-assistant-mutations.js', import.meta.url).href) as typeof import('../src/assistant/infrastructure/postgres-assistant-mutations.js');

const origin = 'https://households.example.test';
const password = 'Synthetic-password-1!';
const users = [
  { id: 'opaque-owner', email: 'owner@example.test' },
  { id: 'opaque-member', email: 'member@example.test' },
  { id: 'opaque-outsider', email: 'outsider@example.test' },
];
let db: StartedPostgreSqlContainer | undefined;
let runtime: Pool;
let concurrentRuntime: Pool;
let bootstrap: Client;
let migrationConnection: Parameters<typeof migrateHouseholds>[0];
let processApi: ChildProcess;
let apiClosed: Promise<void>;
let baseUrl: string;
let ownerCookie: string;
let memberCookie: string;
let outsiderCookie: string;

async function startApi(databaseUrl: string) {
  const entry = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    env: {
      CONGELATOR_API_PORT: '0',
      CONGELATOR_AUTH_ORIGIN: origin,
      CONGELATOR_AUTH_SECRET: randomBytes(32).toString('hex'),
      CONGELATOR_AUTH_DATABASE_URL: databaseUrl,
      CONGELATOR_AUTH_SMTP_URL: 'smtps://mail.example.test',
      CONGELATOR_AUTH_MAIL_FROM: 'congelator@example.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  processApi = child;
  apiClosed = new Promise((resolve) => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout });
  child.stderr.resume();
  try {
    return await new Promise<string>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Compiled API did not start')), 15_000);
      child.once('error', (error) => { clearTimeout(deadline); reject(error); });
      child.once('close', (code) => {
        clearTimeout(deadline);
        reject(new Error(`Compiled API exited before listening (${code})`));
      });
      lines.on('line', (line) => {
        const address = reportedApiAddress(line);
        if (address) {
          clearTimeout(deadline);
          resolve(address);
        }
      });
    });
  } finally {
    lines.close();
    child.stdout.resume();
  }
}

async function signIn(email: string) {
  const response = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().map((entry) => entry.split(';', 1)[0]).join('; ');
  expect(cookie).toContain('session_token=');
  await response.text();
  return cookie;
}

let stockBeforeInv003: Awaited<ReturnType<typeof stockForChanges>>;
let legacyRemoval: { path: string; movementId: string; freezerId: string; locationId: string; lotVersion: number };

beforeAll(async () => {
  const bootstrapPassword = randomBytes(24).toString('hex');
  const migratorPassword = randomBytes(24).toString('hex');
  const runtimePassword = randomBytes(24).toString('hex');
  db = await new PostgreSqlContainer('postgres:18.7-bookworm')
    .withDatabase('congelator')
    .withUsername('congelator_bootstrap')
    .withPassword(bootstrapPassword)
    .withEnvironment({
      CONGELATOR_DB_MIGRATOR_PASSWORD: migratorPassword,
      CONGELATOR_DB_RUNTIME_PASSWORD: runtimePassword,
    })
    .withCopyFilesToContainer([{
      source: fileURLToPath(new URL('../../../infrastructure/postgres/10-poc-roles.sql', import.meta.url)),
      target: '/docker-entrypoint-initdb.d/10-poc-roles.sql',
    }])
    .start();
  const endpoint = { host: db.getHost(), port: db.getPort() };
  await migrateAuth({ ...endpoint, migratorPassword, bootstrapPassword });
  migrationConnection = { ...endpoint, password: migratorPassword };
  expect(await migrateHouseholds(migrationConnection, { to: 'Migration20261201000700' })).toHaveLength(9);
  bootstrap = new Client({
    ...endpoint, database: 'congelator', user: 'congelator_bootstrap', password: bootstrapPassword,
  });
  await bootstrap.connect();
  const runtimeConnection = {
    ...endpoint, database: 'congelator', user: 'congelator_runtime', password: runtimePassword, max: 1,
  };
  runtime = new Pool(runtimeConnection);
  concurrentRuntime = new Pool(runtimeConnection);
  const hash = await hashPassword(password);
  for (const { id, email } of users) {
    await runtime.query('INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $2, true)', [
      id, email,
    ]);
    await runtime.query(`
      INSERT INTO auth.account (id, "userId", "accountId", "providerId", password, "updatedAt")
      VALUES ($1, $1, $1, 'credential', $2, now())
    `, [id, hash]);
  }
  const url = new URL(db.getConnectionUri());
  url.username = 'congelator_runtime';
  url.password = runtimePassword;
  baseUrl = await startApi(url.href);
  ownerCookie = await signIn(users[0].email);
  memberCookie = await signIn(users[1].email);
  outsiderCookie = await signIn(users[2].email);

  stockBeforeInv003 = await stockForChanges({ kind: 'ESTIMATED', value: '1', unit: 'kg' });
  const { path, selection } = stockBeforeInv003;
  expect((await request(`${path}/changes`, ownerCookie, {
    ...selection, commandId: crypto.randomUUID(), operation: 'CONSUME',
    amount: { kind: 'MEASURED', value: '0.25', unit: 'kg' },
  })).status).toBe(204);
  expect(await migrateHouseholds(migrationConnection, { to: 'Migration20261201000800' })).toHaveLength(1);
  await bootstrap.query('GRANT congelator_catalog_maintainer TO congelator_runtime');
  try {
    await expect(migrateHouseholds(migrationConnection)).rejects.toThrow('Catalog maintainer role has unsafe memberships');
    expect((await bootstrap.query("SELECT to_regclass('app.global_product') AS catalog")).rows).toEqual([{ catalog: null }]);
  } finally { await bootstrap.query('REVOKE congelator_catalog_maintainer FROM congelator_runtime'); }
  expect(await migrateHouseholds(migrationConnection, { to: 'Migration20261201001100' })).toHaveLength(3);
  const legacy = await stockForChanges({ kind: 'EXACT', value: '2', unit: 'packet' });
  expect((await request(`${legacy.path}/corrections`, ownerCookie, { commandId: crypto.randomUUID(), positionId: legacy.stock.positionId,
    expectedVersion: 1, quantity: null })).status).toBe(204);
  expect((await request(`${legacy.path}/equivalences/PRODUCT/${legacy.product.id}`, ownerCookie,
    { fromUnit: 'packet', toUnit: 'g', value: '250' }, origin, undefined, 'PUT')).status).toBe(204);
  const { rows: [old] } = await bootstrap.query<{ id: string }>(
    "SELECT id FROM app.stock_movement WHERE household_id = $1 AND lot_id = $2 AND operation = 'CORRECT'", [legacy.home.id, legacy.stock.lotId],
  );
  legacyRemoval = { path: legacy.path, movementId: old.id, freezerId: legacy.freezer.id, locationId: legacy.locationId, lotVersion: 2 };
  expect(await migrateHouseholds(migrationConnection, { to: 'Migration20261201001200' })).toHaveLength(1);
  expect(await migrateHouseholds(migrationConnection, { to: 'Migration20261201001300' })).toHaveLength(1);
  expect(await migrateHouseholds(migrationConnection, { to: 'Migration20261201001300' })).toEqual([]);
});

it('forces assistant conversation row security and limits runtime to scoped reads and functions', async () => {
  const { rows } = await bootstrap.query(`
    SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_catalog.pg_class
    WHERE oid IN ('app.assistant_conversation'::regclass, 'app.assistant_conversation_turn'::regclass)
    ORDER BY relname
  `);
  expect(rows).toEqual([
    { relname: 'assistant_conversation', relrowsecurity: true, relforcerowsecurity: true },
    { relname: 'assistant_conversation_turn', relrowsecurity: true, relforcerowsecurity: true },
  ]);
  expect((await bootstrap.query(`
    SELECT table_name, privilege_type FROM information_schema.role_table_grants
    WHERE table_schema = 'app' AND table_name IN ('assistant_conversation', 'assistant_conversation_turn')
      AND grantee = 'congelator_runtime' ORDER BY table_name, privilege_type
  `)).rows).toEqual([
    { table_name: 'assistant_conversation', privilege_type: 'SELECT' },
    { table_name: 'assistant_conversation_turn', privilege_type: 'SELECT' },
  ]);
  expect((await bootstrap.query(`
    SELECT p.proname, pg_catalog.has_function_privilege('congelator_runtime', p.oid, 'EXECUTE') AS runtime,
      EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'app' AND p.proname IN ('begin_assistant_conversation_operation', 'claim_assistant_run',
      'complete_assistant_run', 'release_assistant_run', 'delete_assistant_conversation')
    ORDER BY p.proname
  `)).rows).toEqual([
    { proname: 'begin_assistant_conversation_operation', runtime: false, public: false },
    { proname: 'claim_assistant_run', runtime: true, public: false },
    { proname: 'complete_assistant_run', runtime: true, public: false },
    { proname: 'delete_assistant_conversation', runtime: true, public: false },
    { proname: 'release_assistant_run', runtime: true, public: false },
  ]);
});

it('rolls back the assistant conversation migration and can reapply it', async () => {
  await using orm = await MikroORM.init({
    ...migrationConnection, user: 'congelator_migrator', dbName: 'congelator',
    entities: [], discovery: { warnWhenNoEntities: false }, extensions: [Migrator],
    migrations: {
      tableName: 'poc_migrations.household_migrations', migrationsList: [Migration20261201001300],
      disableForeignKeys: false, transactional: true, snapshot: false,
    },
  });
  try {
    expect(await orm.migrator.down('Migration20261201001300')).toHaveLength(1);
    expect((await bootstrap.query(`SELECT
      to_regclass('app.assistant_conversation') AS conversation,
      to_regclass('app.assistant_conversation_turn') AS turn,
      to_regprocedure('app.claim_assistant_run(uuid,uuid)') AS claim,
      to_regclass('app.stock_undo_snapshot') AS previous_migration
    `)).rows).toEqual([{ conversation: null, turn: null, claim: null, previous_migration: 'app.stock_undo_snapshot' }]);
  } finally {
    expect((await migrateHouseholds(migrationConnection)).map(({ name }) => name)).toEqual([
      'Migration20261201001300', 'Migration20261201001400', 'Migration20261201001500',
      'Migration20261201001600', 'Migration20261201001700', 'Migration20261201001800', 'Migration20261201001900',
      'Migration20261201002000',
    ]);
  }
  expect(await migrateHouseholds(migrationConnection)).toEqual([]);
});

it('refuses unsafe legacy undo but allows an explicit observed correction linked to its removal after migration', async () => {
  expect((await request(`${legacyRemoval.path}/undo`, ownerCookie, { commandId: crypto.randomUUID(), movementId: legacyRemoval.movementId })).status).toBe(409);
  expect((await request(`${legacyRemoval.path}/reconcile-missing`, ownerCookie, { commandId: crypto.randomUUID(),
    movementId: legacyRemoval.movementId, expectedVersion: legacyRemoval.lotVersion, freezerId: legacyRemoval.freezerId,
    locationId: legacyRemoval.locationId, quantity: { kind: 'UNKNOWN' }, individualContainer: false })).status).toBe(204);
  const stock = await request(legacyRemoval.path, ownerCookie);
  expect(stock.status).toBe(200);
  expect(await stock.json()).toEqual([expect.objectContaining({ quantity: { kind: 'UNKNOWN' } })]);
});

afterAll(async () => {
  processApi?.kill('SIGTERM');
  const deadline = setTimeout(() => processApi?.kill('SIGKILL'), 3_000);
  try {
    await apiClosed;
  } finally {
    clearTimeout(deadline);
  }
  try {
    await runtime?.end();
    await concurrentRuntime?.end();
    await bootstrap?.end();
  } finally {
    await db?.stop({ remove: true, removeVolumes: true });
  }
});

it('stays live when the runtime database probe times out and becomes ready after recovery', async () => {
  const probe = (path: 'health' | 'ready') => fetch(`${baseUrl}/api/${path}?secret=synthetic-probe-secret`, {
    signal: AbortSignal.timeout(3_000),
    headers: { authorization: 'Bearer synthetic-probe-credential' },
  });
  const healthy = await probe('ready');
  expect(healthy.status).toBe(200);
  expect(await healthy.json()).toEqual({ status: 'ready' });

  await bootstrap.query('BEGIN');
  try {
    await bootstrap.query('LOCK TABLE auth."user" IN ACCESS EXCLUSIVE MODE');
    for (let attempt = 0; attempt < 3; attempt++) {
      const unavailable = await probe('ready');
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get('cache-control')).toBe('no-store');
      expect(await unavailable.json()).toEqual({ status: 'unavailable' });
      await expect.poll(async () => {
        await bootstrap.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await bootstrap.query<{ pending: number }>(`
          SELECT count(*)::int AS pending FROM pg_stat_activity
          WHERE usename = 'congelator_runtime' AND wait_event_type = 'Lock'
            AND query LIKE '%FROM auth."user" WHERE false%'
        `);
        return rows[0].pending;
      }, { timeout: 500 }).toBe(0);
    }
    const stillLive = await probe('health');
    expect(stillLive.status).toBe(200);
    expect(await stillLive.json()).toEqual({ status: 'ok' });
  } finally {
    await bootstrap.query('ROLLBACK');
  }
  await expect.poll(async () => {
    const recovered = await probe('ready');
    await recovered.text();
    return recovered.status;
  }).toBe(200);
});

function request(
  path: string, cookie?: string, body?: unknown, requestOrigin: string | null = origin, signal?: AbortSignal,
  method = body === undefined ? 'GET' : 'POST',
) {
  return fetch(`${baseUrl}/api/households${path}`, {
    method,
    headers: {
      ...(cookie && { cookie }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(requestOrigin && { origin: requestOrigin }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}

async function create(name: string, cookie = ownerCookie) {
  const response = await request('', cookie, { name });
  expect(response.status).toBe(201);
  return await response.json() as HouseholdMembership;
}

it('creates multiple households with the session user as their only owner', async () => {
  const first = await create('  Maison de Lyon  ');
  const second = await create('Maison de Nantes');
  expect(first).toMatchObject({ name: 'Maison de Lyon', createdAt: expect.any(String), role: 'OWNER' });
  expect(second).toMatchObject({ name: 'Maison de Nantes', role: 'OWNER' });
  expect(second.id).not.toBe(first.id);
  const owned = await request('', ownerCookie);
  expect(owned.status).toBe(200);
  expect(await owned.json()).toEqual(expect.arrayContaining([first, second]));
  const selected = await request(`/${first.id}`, ownerCookie);
  expect(selected.status).toBe(200);
  expect(await selected.json()).toEqual(first);
  const { rows } = await bootstrap.query(`
    SELECT household_id, user_id, role FROM app.membership WHERE household_id IN ($1, $2)
  `, [first.id, second.id]);
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(expect.arrayContaining([
    { household_id: first.id, user_id: users[0].id, role: 'OWNER' },
    { household_id: second.id, user_id: users[0].id, role: 'OWNER' },
  ]));
});

it('rejects unauthenticated, foreign-origin and invalid create requests', async () => {
  expect((await request('')).status).toBe(401);
  expect((await request('/not-a-uuid')).status).toBe(401);
  expect((await request('', undefined, { name: 'Anonymous' })).status).toBe(401);
  expect((await request('', ownerCookie, { name: 'Foreign' }, 'https://other.example.test')).status).toBe(403);
  expect((await request('', ownerCookie, { name: 'Missing origin' }, null)).status).toBe(403);
  expect((await request('', ownerCookie, { name: ' \t ' })).status).toBe(400);
  expect((await request('', ownerCookie, { name: 'Forged owner', userId: users[1].id, role: 'OWNER' })).status).toBe(400);
  expect((await request('/not-a-uuid', ownerCookie)).status).toBe(400);
  expect((await request('', '__Secure-better-auth.session_token=invalid')).status).toBe(401);
});

it('returns only the caller’s memberships and hides other households', async () => {
  const shared = await create('Shared household');
  const privateHousehold = await create('Private household');
  const inaccessible = await request(`/${privateHousehold.id}`, memberCookie);
  const unknown = await request('/f0000000-0000-4000-8000-000000000000', memberCookie);
  expect(inaccessible.status).toBe(404);
  expect(unknown.status).toBe(404);
  expect(await inaccessible.json()).toEqual(await unknown.json());
  await bootstrap.query("INSERT INTO app.membership (household_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [
    shared.id, users[1].id,
  ]);
  const list = await request('', memberCookie);
  expect(list.status).toBe(200);
  expect(await list.json()).toEqual([{ ...shared, role: 'MEMBER' }]);
  const selected = await request(`/${shared.id}`, memberCookie);
  expect(selected.status).toBe(200);
  expect(await selected.json()).toEqual({ ...shared, role: 'MEMBER' });
});

async function asActor<T>(
  actor: string, use: (client: PoolClient) => Promise<T>, finish: 'COMMIT' | 'ROLLBACK' = 'COMMIT', pool = runtime,
) {
  const client = await pool.connect();
  let canReuse = false;
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_catalog.set_config('app.user_id', $1, true)", [actor]);
    const result = await use(client);
    await client.query(finish);
    canReuse = true;
    return result;
  } finally {
    client.release(!canReuse);
  }
}

it('enforces RLS under the runtime role and clears actor context on reuse', async () => {
  const owned = await create('RLS scope');
  await expect(runtime.query("SELECT app.create_household('Missing actor')")).rejects.toMatchObject({ code: '42501' });
  const identity = 'SELECT current_user AS role, pg_backend_pid() AS pid';
  const { rows: [original] } = await runtime.query(identity);
  expect(original.role).toBe('congelator_runtime');
  expect((await runtime.query('SELECT id FROM app.household')).rows).toEqual([]);
  expect((await runtime.query('SELECT user_id FROM app.membership')).rows).toEqual([]);
  await asActor(users[0].id, async (client) => {
    expect((await client.query(identity)).rows).toEqual([original]);
    expect((await client.query('SELECT id FROM app.household WHERE id = $1', [owned.id])).rows).toEqual([{ id: owned.id }]);
    expect((await client.query('SELECT user_id FROM app.membership WHERE user_id = $1', [users[1].id])).rows).toEqual([]);
  });
  await asActor(users[1].id, async (client) => {
    expect((await client.query(identity)).rows).toEqual([original]);
    expect((await client.query('SELECT id FROM app.household WHERE id = $1', [owned.id])).rows).toEqual([]);
  }, 'ROLLBACK');
  expect((await runtime.query(identity)).rows).toEqual([original]);
  expect((await runtime.query('SELECT id FROM app.household')).rows).toEqual([]);
  expect((await runtime.query('SELECT user_id FROM app.membership')).rows).toEqual([]);
});

it('prevents direct runtime writes and rolls back a household when its owner insert fails', async () => {
  const created = await create('Exactly one owner');
  await asActor(users[0].id, async (client) => {
    await expect(client.query("INSERT INTO app.household VALUES (pg_catalog.uuidv7(), 'Direct')"))
      .rejects.toMatchObject({ code: '42501' });
  }, 'ROLLBACK');
  await asActor(users[1].id, async (client) => {
    await expect(client.query("INSERT INTO app.membership (household_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [
      created.id, users[1].id,
    ])).rejects.toMatchObject({ code: '42501' });
  }, 'ROLLBACK');
  const name = 'Household with missing actor record';
  await asActor('opaque-missing-user', async (client) => {
    await expect(client.query('SELECT app.create_household($1)', [name])).rejects.toMatchObject({
      code: '23503', constraint: 'membership_user_id_fkey',
    });
  }, 'ROLLBACK');
  expect((await bootstrap.query('SELECT id FROM app.household WHERE name = $1', [name])).rows).toEqual([]);
  await expect(bootstrap.query(
    "INSERT INTO app.membership (household_id, user_id, role) VALUES ($1, $2, 'OWNER')",
    [created.id, users[1].id],
  )).rejects.toMatchObject({ code: '23505', constraint: 'membership_one_owner' });
});

function digest(code: string) {
  return createHash('sha256').update(code).digest('hex');
}

function acceptInvitation(code: string, cookie = memberCookie, requestOrigin: string | null = origin) {
  return request('/invitations/accept', cookie, { code }, requestOrigin);
}

async function invite(householdId: string, email = users[1].email) {
  const response = await request(`/${householdId}/invitations`, ownerCookie, { email });
  expect(response.status).toBe(201);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const result = await response.json() as { code: string; expiresAt: string };
  expect(result.code).toHaveLength(43);
  expect(result.code).toMatch(/^[a-zA-Z0-9_-]+$/);
  return result;
}

it('allows only the household owner to issue invitations from the app origin', async () => {
  const home = await create('Invitation permissions');
  const outsiderHome = await create('Invitation foreign household', memberCookie);
  const path = `/${home.id}/invitations`;
  const payload = { email: users[1].email };
  expect((await request(path, undefined, payload)).status).toBe(401);
  expect((await request(path, ownerCookie, payload, 'https://other.example.test')).status).toBe(403);
  expect((await request(path, ownerCookie, payload, null)).status).toBe(403);
  const outsider = await request(path, memberCookie, payload);
  const absent = await request('/f0000000-0000-4000-8000-000000000000/invitations', ownerCookie, payload);
  expect(outsider.status).toBe(404);
  expect(absent.status).toBe(404);
  expect(await outsider.json()).toEqual(await absent.json());
  expect((await request(`/${outsiderHome.id}/invitations`, ownerCookie, payload)).status).toBe(404);
  await bootstrap.query("INSERT INTO app.membership (household_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [
    home.id, users[1].id,
  ]);
  expect((await request(path, memberCookie, payload)).status).toBe(404);
  expect((await request(path, ownerCookie, { ...payload, role: 'OWNER' })).status).toBe(400);
  expect((await request(path, ownerCookie, { email: 'not-an-email' })).status).toBe(400);
  expect((await bootstrap.query('SELECT 1 FROM app.invitation WHERE household_id = $1', [home.id])).rowCount).toBe(0);
});

it('stores the digest only and admits the verified recipient to the intended household', async () => {
  const home = await create('Join by invitation');
  const other = await create('Never invited here');
  const { code, expiresAt } = await invite(home.id, `  ${users[1].email.toUpperCase()}  `);
  const { rows } = await bootstrap.query(
    'SELECT * FROM app.invitation WHERE household_id = $1', [home.id],
  );
  expect(rows).toEqual([{
    household_id: home.id, email: users[1].email, code_hash: digest(code),
    expires_at: new Date(expiresAt), accepted_at: null,
  }]);
  const hoursToExpiry = (Date.parse(expiresAt) - Date.now()) / 3_600_000;
  expect(hoursToExpiry).toBeGreaterThan(47.99);
  expect(hoursToExpiry).toBeLessThanOrEqual(48);
  const wrongIdentity = await acceptInvitation(code, ownerCookie);
  const unknown = await acceptInvitation('A'.repeat(43));
  expect(wrongIdentity.status).toBe(404);
  expect(unknown.status).toBe(404);
  expect(await wrongIdentity.json()).toEqual(await unknown.json());
  expect((await request('/invitations/accept', undefined, { code })).status).toBe(401);
  expect((await acceptInvitation(code, memberCookie, 'https://other.example.test')).status).toBe(403);
  expect((await acceptInvitation(code, memberCookie, null)).status).toBe(403);
  expect((await request('/invitations/accept', memberCookie, { code, householdId: other.id })).status).toBe(404);

  const accepted = await acceptInvitation(code);
  expect(accepted.status).toBe(200);
  expect(accepted.headers.get('cache-control')).toBe('no-store');
  expect(await accepted.json()).toEqual({ householdId: home.id });
  const { rows: [consumed] } = await bootstrap.query<{ accepted_at: Date | null }>(
    'SELECT accepted_at FROM app.invitation WHERE household_id = $1 AND code_hash = $2', [home.id, digest(code)],
  );
  expect(consumed.accepted_at).toBeInstanceOf(Date);
  expect(consumed.accepted_at?.getTime()).toBeLessThan(Date.parse(expiresAt));
  const selected = await request(`/${home.id}`, memberCookie);
  expect(selected.status).toBe(200);
  expect(await selected.json()).toEqual({ ...home, role: 'MEMBER' });
  expect((await request(`/${other.id}`, memberCookie)).status).toBe(404);
  expect((await acceptInvitation(code)).status).toBe(404);
  const duplicate = await invite(home.id);
  expect((await acceptInvitation(duplicate.code)).status).toBe(404);
  expect((await bootstrap.query(
    'SELECT user_id, role FROM app.membership WHERE household_id = $1 ORDER BY role', [home.id],
  )).rows).toEqual([{ user_id: users[1].id, role: 'MEMBER' }, { user_id: users[0].id, role: 'OWNER' }]);
});

it('checks current verified identity in PostgreSQL under the runtime role', async () => {
  const home = await create('Verified invitations');
  const { code } = await invite(home.id);
  const attempt = 'SELECT app.accept_invitation($1) AS household_id';
  expect((await runtime.query(attempt, [digest(code)])).rows).toEqual([{ household_id: null }]);
  await asActor(users[0].id, async (client) => {
    expect((await client.query(attempt, [digest(code)])).rows).toEqual([{ household_id: null }]);
  });
  await bootstrap.query('UPDATE auth."user" SET "emailVerified" = false WHERE id = $1', [users[1].id]);
  try {
    await asActor(users[1].id, async (client) => {
      expect((await client.query(attempt, [digest(code)])).rows).toEqual([{ household_id: null }]);
    });
    expect((await acceptInvitation(code)).status).toBe(401);
  } finally {
    await bootstrap.query('UPDATE auth."user" SET "emailVerified" = true WHERE id = $1', [users[1].id]);
  }
  expect((await acceptInvitation(code)).status).toBe(200);
});

it('invalidates old codes on reissue and refuses expired invitations', async () => {
  const home = await create('Reissue invitations');
  const initial = await invite(home.id);
  const replacement = await invite(home.id);
  expect(replacement.code).not.toBe(initial.code);
  expect((await bootstrap.query('SELECT 1 FROM app.invitation WHERE household_id = $1', [home.id])).rowCount).toBe(1);
  const replaced = await acceptInvitation(initial.code);
  expect(replaced.status).toBe(404);
  await bootstrap.query(
    "UPDATE app.invitation SET expires_at = clock_timestamp() - interval '1 second' WHERE household_id = $1",
    [home.id],
  );
  const expired = await acceptInvitation(replacement.code);
  expect(expired.status).toBe(404);
  expect(await expired.json()).toEqual(await replaced.json());
  expect((await request(`/${home.id}`, memberCookie)).status).toBe(404);
  const renewed = await invite(home.id);
  expect((await acceptInvitation(renewed.code)).status).toBe(200);
});

it('restricts invitation access under the runtime role and rolls back both writes on failure', async () => {
  const home = await create('Invitation rollback');
  const { code } = await invite(home.id);
  expect((await bootstrap.query(`
    SELECT relrowsecurity, relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'app.invitation'::regclass
  `)).rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  await expect(runtime.query('SELECT code_hash FROM app.invitation')).rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query('UPDATE app.invitation SET accepted_at = NULL')).rejects.toMatchObject({ code: '42501' });
  await asActor(users[1].id, async (client) => {
    const denied = await client.query('SELECT app.issue_invitation($1, $2, $3) AS deadline', [
      home.id, users[0].email, digest(code),
    ]);
    expect(denied.rows).toEqual([{ deadline: null }]);
  });
  await asActor(users[1].id, async (client) => {
    const accepted = await client.query('SELECT app.accept_invitation($1) AS household_id', [digest(code)]);
    expect(accepted.rows).toEqual([{ household_id: home.id }]);
    expect((await client.query(
      'SELECT role FROM app.membership WHERE household_id = $1', [home.id],
    )).rows).toEqual([{ role: 'MEMBER' }]);
  }, 'ROLLBACK');
  expect((await request(`/${home.id}`, memberCookie)).status).toBe(404);
  expect((await bootstrap.query(
    'SELECT accepted_at FROM app.invitation WHERE household_id = $1', [home.id],
  )).rows).toEqual([{ accepted_at: null }]);
  expect((await acceptInvitation(code)).status).toBe(200);
});

it('rolls back membership when persisting invitation consumption fails', async () => {
  const home = await create('Fail invitation consumption');
  const { code } = await invite(home.id);
  await bootstrap.query(`
    CREATE FUNCTION app.test_fail_invitation_consumption() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Synthetic invitation consumption failure';
    END;
    $$;
  `);
  try {
    await bootstrap.query(`
      CREATE TRIGGER test_fail_invitation_consumption BEFORE UPDATE OF accepted_at ON app.invitation
      FOR EACH ROW WHEN (NEW.accepted_at IS NOT NULL)
      EXECUTE FUNCTION app.test_fail_invitation_consumption();
    `);
    const failed = await acceptInvitation(code);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ message: 'Internal server error' });
    expect((await bootstrap.query(
      'SELECT role FROM app.membership WHERE household_id = $1 AND user_id = $2', [home.id, users[1].id],
    )).rows).toEqual([]);
    expect((await bootstrap.query(
      'SELECT accepted_at FROM app.invitation WHERE household_id = $1', [home.id],
    )).rows).toEqual([{ accepted_at: null }]);
  } finally {
    await bootstrap.query(`
      DROP TRIGGER IF EXISTS test_fail_invitation_consumption ON app.invitation;
      DROP FUNCTION app.test_fail_invitation_consumption();
    `);
  }
  expect((await acceptInvitation(code)).status).toBe(200);
});

async function waitForBlockedQuery(blockingPid: number, query: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    await bootstrap.query('SELECT pg_catalog.pg_stat_clear_snapshot()');
    const { rowCount } = await bootstrap.query(`
      SELECT 1 FROM pg_catalog.pg_stat_activity
      WHERE query = $2 AND $1 = ANY(pg_catalog.pg_blocking_pids(pid))
    `, [blockingPid, query]);
    if (rowCount) return;
    await delay(20);
  }
  throw new Error('Expected the competing request to wait for the first transaction');
}

it('serializes competing acceptances without creating a duplicate membership', async () => {
  const home = await create('Concurrent invitation');
  const { code } = await invite(home.id);
  let concurrent: Promise<Response> | undefined;
  const abort = new AbortController();
  try {
    await asActor(users[1].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const first = await client.query('SELECT app.accept_invitation($1) AS household_id', [digest(code)]);
      expect(first.rows).toEqual([{ household_id: home.id }]);
      concurrent = request('/invitations/accept', memberCookie, { code }, origin, abort.signal);
      void concurrent.catch(() => undefined);
      await waitForBlockedQuery(pid, 'SELECT app.accept_invitation($1) AS household_id');
    });
    expect((await concurrent)?.status).toBe(404);
  } finally {
    abort.abort();
  }
  expect((await bootstrap.query(
    'SELECT role FROM app.membership WHERE household_id = $1 AND user_id = $2', [home.id, users[1].id],
  )).rows).toEqual([{ role: 'MEMBER' }]);
});

const transferSql = 'SELECT app.transfer_ownership($1, $2) AS transferred';
const issueSql = 'SELECT app.issue_invitation($1, $2, $3) AS expires_at';

function transferOwnership(
  householdId: string, recipientUserId = users[1].id, cookie = ownerCookie,
  requestOrigin: string | null = origin, signal?: AbortSignal,
) {
  return request(`/${householdId}/ownership-transfer`, cookie, { recipientUserId }, requestOrigin, signal);
}

async function addMember(householdId: string, user = users[1], cookie = memberCookie) {
  const { code } = await invite(householdId, user.email);
  expect((await acceptInvitation(code, cookie)).status).toBe(200);
}

it('projects only the current household roster for its owner', async () => {
  const home = await create('Owner roster');
  const other = await create('Different household');
  await addMember(home.id);
  await addMember(other.id, users[2], outsiderCookie);
  const path = `/${home.id}/members`;
  const response = await request(path, ownerCookie);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual([
    { id: users[1].id, name: users[1].id, role: 'MEMBER' },
    { id: users[0].id, name: users[0].id, role: 'OWNER' },
  ]);
  expect((await request(path, memberCookie)).status).toBe(404);
  expect((await request(path, outsiderCookie)).status).toBe(404);
  expect((await request(path)).status).toBe(401);
  expect((await transferOwnership(home.id)).status).toBe(204);
  expect((await request(path, ownerCookie)).status).toBe(404);
  expect((await request(path, memberCookie)).status).toBe(200);
});

async function membershipRoles(householdId: string) {
  return (await bootstrap.query<{ user_id: string; role: HouseholdMembership['role'] }>(
    'SELECT user_id, role FROM app.membership WHERE household_id = $1 ORDER BY user_id', [householdId],
  )).rows;
}

it('transfers exactly one OWNER role to an existing member and preserves other households', async () => {
  const home = await create('Transfer ownership');
  const other = await create('Preserve other roles');
  await addMember(home.id);
  await addMember(other.id);
  const otherRoles = await membershipRoles(other.id);

  const transferred = await transferOwnership(home.id);
  expect(transferred.status).toBe(204);
  expect(await transferred.text()).toBe('');
  expect(await membershipRoles(home.id)).toEqual([
    { user_id: users[1].id, role: 'OWNER' },
    { user_id: users[0].id, role: 'MEMBER' },
  ]);
  expect(await membershipRoles(other.id)).toEqual(otherRoles);
  const selected = await request(`/${home.id}`, ownerCookie);
  expect(selected.status).toBe(200);
  expect(await selected.json()).toEqual({ ...home, role: 'MEMBER' });
  const newOwner = await request(`/${home.id}`, memberCookie);
  expect(newOwner.status).toBe(200);
  expect(await newOwner.json()).toEqual({ ...home, role: 'OWNER' });
  const path = `/${home.id}/invitations`;
  expect((await request(path, ownerCookie, { email: users[2].email })).status).toBe(404);
  expect((await request(path, memberCookie, { email: users[2].email })).status).toBe(201);
  expect((await transferOwnership(home.id)).status).toBe(404);
});

it('rejects unauthorized callers, origins and recipients outside the selected household', async () => {
  const home = await create('Transfer permissions');
  const other = await create('Transfer foreign household', outsiderCookie);
  await addMember(home.id);
  const initial = await membershipRoles(home.id);
  const path = `/${home.id}/ownership-transfer`;
  expect((await request(path, undefined, { recipientUserId: users[1].id })).status).toBe(401);
  expect((await transferOwnership(home.id, users[1].id, ownerCookie, 'https://other.example.test')).status).toBe(403);
  expect((await transferOwnership(home.id, users[1].id, ownerCookie, null)).status).toBe(403);
  expect((await transferOwnership(home.id, users[0].id)).status).toBe(400);
  expect((await request(path, ownerCookie, { recipientUserId: users[1].id, role: 'OWNER' })).status).toBe(400);
  expect((await transferOwnership('invalid-uuid')).status).toBe(400);

  const rejected = [
    await transferOwnership(home.id, users[0].id, memberCookie),
    await transferOwnership(home.id, users[1].id, outsiderCookie),
    await transferOwnership(home.id, users[2].id),
    await transferOwnership(other.id),
    await transferOwnership('f0000000-0000-4000-8000-000000000000'),
  ];
  for (const response of rejected) {
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ statusCode: 404, message: 'Not Found' });
  }
  expect(await membershipRoles(home.id)).toEqual(initial);

  expect((await runtime.query(transferSql, [home.id, users[1].id])).rows).toEqual([{ transferred: false }]);
  await asActor(users[1].id, async (client) => {
    await client.query("SELECT set_config('app.transfer_household', $1, true), set_config('app.transfer_recipient', $2, true)", [
      home.id, users[0].id,
    ]);
    expect((await client.query(transferSql, [home.id, users[0].id])).rows).toEqual([{ transferred: false }]);
  });
  await asActor(users[0].id, async (client) => {
    await expect(client.query("UPDATE app.membership SET role = 'MEMBER' WHERE household_id = $1", [home.id]))
      .rejects.toMatchObject({ code: '42501' });
  }, 'ROLLBACK');
  await expect(runtime.query('SELECT app.issue_invitation_internal($1, $2, $3)', [
    home.id, users[2].email, 'a'.repeat(64),
  ])).rejects.toMatchObject({ code: '42501' });
  expect(await membershipRoles(home.id)).toEqual(initial);
});

it('restores the original owner when promotion fails after demotion', async () => {
  const home = await create('Transfer rollback');
  await addMember(home.id);
  const initial = await membershipRoles(home.id);
  await bootstrap.query(`
    CREATE FUNCTION app.test_fail_ownership_promotion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Synthetic ownership promotion failure';
    END;
    $$;
  `);
  try {
    await bootstrap.query(`
      CREATE TRIGGER test_fail_ownership_promotion BEFORE UPDATE OF role ON app.membership
      FOR EACH ROW WHEN (OLD.role = 'MEMBER' AND NEW.role = 'OWNER')
      EXECUTE FUNCTION app.test_fail_ownership_promotion();
    `);
    const failed = await transferOwnership(home.id);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ message: 'Internal server error' });
    expect(await membershipRoles(home.id)).toEqual(initial);
  } finally {
    await bootstrap.query(`
      DROP TRIGGER IF EXISTS test_fail_ownership_promotion ON app.membership;
      DROP FUNCTION app.test_fail_ownership_promotion();
    `);
  }
  expect((await transferOwnership(home.id)).status).toBe(204);
  expect(await membershipRoles(home.id)).toEqual([
    { user_id: users[1].id, role: 'OWNER' },
    { user_id: users[0].id, role: 'MEMBER' },
  ]);
});

it('serializes competing transfers and an invitation by the outgoing owner', async () => {
  const home = await create('Concurrent ownership change');
  await addMember(home.id);
  await addMember(home.id, users[2], outsiderCookie);
  const initial = await membershipRoles(home.id);
  const abort = new AbortController();
  let competingTransfer: Promise<Response> | undefined;
  let competingInvite: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query(transferSql, [home.id, users[1].id])).rows).toEqual([{ transferred: true }]);
      expect((await client.query(`
        SELECT current_setting('app.transfer_household', true) AS household,
               current_setting('app.transfer_recipient', true) AS recipient
      `)).rows).toEqual([{ household: '', recipient: '' }]);
      expect(await membershipRoles(home.id)).toEqual(initial);

      competingTransfer = transferOwnership(home.id, users[2].id, ownerCookie, origin, abort.signal);
      void competingTransfer.catch(() => undefined);
      const email = 'queued-recipient@example.test';
      competingInvite = request(`/${home.id}/invitations`, ownerCookie, { email }, origin, abort.signal);
      void competingInvite.catch(() => undefined);
      await waitForBlockedQuery(pid, transferSql);
      await waitForBlockedQuery(pid, issueSql);
    });
    expect((await competingTransfer)?.status).toBe(404);
    expect((await competingInvite)?.status).toBe(404);
  } finally {
    abort.abort();
  }
  expect(await membershipRoles(home.id)).toEqual([
    { user_id: users[1].id, role: 'OWNER' },
    { user_id: users[2].id, role: 'MEMBER' },
    { user_id: users[0].id, role: 'MEMBER' },
  ]);
  expect((await bootstrap.query(
    'SELECT 1 FROM app.invitation WHERE household_id = $1 AND email = $2', [home.id, 'queued-recipient@example.test'],
  )).rowCount).toBe(0);
});

it('rejects invitation issuance from an ownership snapshot older than the transfer', async () => {
  const home = await create('Stale ownership snapshot');
  await addMember(home.id);
  const stale = await concurrentRuntime.connect();
  const email = 'stale-recipient@example.test';
  let staleIssue: Promise<QueryResult> | undefined;
  try {
    await stale.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await stale.query("SELECT set_config('app.user_id', $1, true)", [users[0].id]);
    expect((await stale.query(
      'SELECT role FROM app.membership WHERE household_id = $1', [home.id],
    )).rows).toEqual([{ role: 'OWNER' }]);
    await asActor(users[0].id, async (transfer) => {
      const { rows: [{ pid }] } = await transfer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await transfer.query(transferSql, [home.id, users[1].id])).rows).toEqual([{ transferred: true }]);
      staleIssue = stale.query(issueSql, [home.id, email, digest('stale code fixture')]);
      void staleIssue.catch(() => undefined);
      await waitForBlockedQuery(pid, issueSql);
    });
    await expect(staleIssue).rejects.toMatchObject({ code: '40001' });
  } finally {
    try {
      await stale.query('ROLLBACK');
    } finally {
      stale.release();
    }
  }
  expect((await bootstrap.query(
    'SELECT 1 FROM app.invitation WHERE household_id = $1 AND email = $2', [home.id, email],
  )).rowCount).toBe(0);
});

function lifecycleRequest(
  householdId: string, operation: string, cookie: string | undefined, body: unknown = {},
  requestOrigin: string | null = origin, signal?: AbortSignal,
) {
  return request(`/${householdId}/${operation}`, cookie, body, requestOrigin, signal);
}

async function prepareDeletion(home: HouseholdMembership, cookie = ownerCookie) {
  const response = await lifecycleRequest(home.id, 'deletion-confirmation', cookie);
  expect(response.status).toBe(201);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const confirmation = await response.json() as { name: string; code: string; expiresAt: string };
  expect(confirmation.name).toBe(home.name);
  expect(confirmation.code).toMatch(/^[a-zA-Z0-9_-]{43}$/);
  return confirmation;
}

async function expectRevoked(householdId: string, cookie: string) {
  const list = await request('', cookie);
  expect(list.status).toBe(200);
  const households = await list.json() as HouseholdMembership[];
  expect(households.some(({ id }) => id === householdId)).toBe(false);
  expect((await request(`/${householdId}`, cookie)).status).toBe(404);
  return households;
}

it('allows only owners to remove a member and revokes access on the same session', async () => {
  const home = await create('Remove a member');
  const other = await create('Other membership');
  await addMember(home.id);
  await addMember(other.id);
  const pending = await invite(home.id);
  const removal = { memberUserId: users[1].id };
  expect((await lifecycleRequest(home.id, 'member-removal', undefined, removal)).status).toBe(401);
  expect((await lifecycleRequest(home.id, 'member-removal', ownerCookie, removal, null)).status).toBe(403);
  expect((await lifecycleRequest(home.id, 'member-removal', memberCookie, { memberUserId: users[0].id })).status).toBe(404);
  expect((await lifecycleRequest(home.id, 'member-removal', outsiderCookie, removal)).status).toBe(404);
  expect((await lifecycleRequest(home.id, 'member-removal', ownerCookie, { memberUserId: users[2].id })).status).toBe(404);
  expect((await lifecycleRequest(home.id, 'member-removal', ownerCookie, { memberUserId: users[0].id })).status).toBe(400);

  expect((await lifecycleRequest(home.id, 'member-removal', ownerCookie, removal)).status).toBe(204);
  expect((await expectRevoked(home.id, memberCookie))).toContainEqual({ ...other, role: 'MEMBER' });
  expect((await acceptInvitation(pending.code)).status).toBe(404);
  expect(await membershipRoles(home.id)).toEqual([{ user_id: users[0].id, role: 'OWNER' }]);
  expect((await lifecycleRequest(home.id, 'member-removal', ownerCookie, removal)).status).toBe(404);
  await addMember(home.id);
});

it('allows self-departure only for a member and invalidates their existing invitation', async () => {
  const home = await create('Leave a household');
  await addMember(home.id);
  const pending = await invite(home.id);
  expect((await lifecycleRequest(home.id, 'leave', outsiderCookie)).status).toBe(404);
  expect((await lifecycleRequest(home.id, 'leave', ownerCookie)).status).toBe(409);
  expect((await lifecycleRequest(home.id, 'leave', memberCookie)).status).toBe(204);
  await expectRevoked(home.id, memberCookie);
  expect((await acceptInvitation(pending.code)).status).toBe(404);
  expect((await lifecycleRequest(home.id, 'leave', memberCookie)).status).toBe(404);
  expect(await membershipRoles(home.id)).toEqual([{ user_id: users[0].id, role: 'OWNER' }]);

  await addMember(home.id);
  expect((await transferOwnership(home.id)).status).toBe(204);
  expect((await lifecycleRequest(home.id, 'leave', ownerCookie)).status).toBe(204);
  await expectRevoked(home.id, ownerCookie);
  expect(await membershipRoles(home.id)).toEqual([{ user_id: users[1].id, role: 'OWNER' }]);
});

it('deletes only the confirmed household and revokes every membership and invitation', async () => {
  const home = await create('Confirm household deletion');
  const other = await create('Keep other household');
  await addMember(home.id);
  await addMember(other.id);
  const pending = await invite(home.id, users[2].email);
  expect((await lifecycleRequest(home.id, 'deletion-confirmation', memberCookie)).status).toBe(404);
  expect((await lifecycleRequest(home.id, 'deletion-confirmation', ownerCookie, {}, null)).status).toBe(403);
  const replaced = await prepareDeletion(home);
  const { code, expiresAt } = await prepareDeletion(home);
  expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(290_000);
  expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(300_000);
  expect((await bootstrap.query(
    'SELECT owner_id, code_hash, expires_at FROM app.household_deletion_confirmation WHERE household_id = $1', [home.id],
  )).rows).toEqual([{ owner_id: users[0].id, code_hash: digest(code), expires_at: new Date(expiresAt) }]);
  const confirm = { code };
  expect((await lifecycleRequest(home.id, 'deletion', undefined, confirm)).status).toBe(401);
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie, confirm, 'https://other.example.test')).status).toBe(403);
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie)).status).toBe(404);
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie, { code: replaced.code })).status).toBe(404);
  expect((await lifecycleRequest(other.id, 'deletion', ownerCookie, confirm)).status).toBe(404);
  expect((await lifecycleRequest(home.id, 'deletion', memberCookie, confirm)).status).toBe(404);
  expect((await lifecycleRequest(home.id, 'deletion', outsiderCookie, confirm)).status).toBe(404);
  const deleted = await lifecycleRequest(home.id, 'deletion', ownerCookie, confirm);
  expect(deleted.status).toBe(204);
  expect(deleted.headers.get('cache-control')).toBe('no-store');
  for (const [table, column] of [
    ['household', 'id'], ['membership', 'household_id'], ['invitation', 'household_id'],
    ['household_deletion_confirmation', 'household_id'],
  ]) {
    expect((await bootstrap.query(`SELECT 1 FROM app.${table} WHERE ${column} = $1`, [home.id])).rowCount).toBe(0);
  }
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie, confirm)).status).toBe(404);
  expect((await acceptInvitation(pending.code, outsiderCookie)).status).toBe(404);
  expect(await expectRevoked(home.id, ownerCookie)).toContainEqual(other);
  expect(await expectRevoked(home.id, memberCookie)).toContainEqual({ ...other, role: 'MEMBER' });
});

const claimConversationSql = 'SELECT * FROM app.claim_assistant_run($1, $2)';

type ConversationClaim =
  | { status: 'acquired'; conversation_id: string; lease_expires_at: Date }
  | { status: 'busy' | 'unavailable'; conversation_id: null; lease_expires_at: null };

async function claimConversation(client: PoolClient, householdId: string, runId: string) {
  const { rows: [claim] } = await client.query<ConversationClaim>(claimConversationSql, [householdId, runId]);
  return claim;
}

async function completeConversation(
  client: PoolClient, householdId: string, conversationId: string, runId: string,
  message = 'Private question', items: unknown = [{ type: 'message', role: 'user', content: message }],
  summary = 'Earlier message summary', summaryThrough = 1,
) {
  const { rows: [{ completed }] } = await client.query<{ completed: boolean }>(
    'SELECT app.complete_assistant_run($1, $2, $3, $4, $5, $6, $7, $8) AS completed',
    [householdId, conversationId, runId, message, 'Server reply', JSON.stringify(items), summary, summaryThrough],
  );
  return completed;
}

function recordConversation(householdId: string, actor: string, message: string) {
  return asActor(actor, async (client) => {
    const runId = crypto.randomUUID();
    const claim = await claimConversation(client, householdId, runId);
    assert(claim.status === 'acquired');
    expect(await completeConversation(client, householdId, claim.conversation_id, runId, message)).toBe(true);
    return claim.conversation_id;
  });
}

async function expectConversationErased(conversationId: string) {
  expect((await bootstrap.query('SELECT id FROM app.assistant_conversation WHERE id = $1', [conversationId])).rows).toEqual([]);
  expect((await bootstrap.query(
    'SELECT 1 FROM app.assistant_conversation_turn WHERE conversation_id = $1', [conversationId],
  )).rows).toEqual([]);
}

it('isolates assistant conversation data by actor and household and erases just the requested conversation', async () => {
  const home = await create('Assistant conversation household');
  const other = await create('Assistant conversation other household');
  await addMember(home.id);
  const ownerConversation = await recordConversation(home.id, users[0].id, 'Owner question');
  const otherConversation = await recordConversation(other.id, users[0].id, 'Other household question');
  const memberConversation = await recordConversation(home.id, users[1].id, 'Member question');

  await asActor(users[0].id, async (client) => {
    const query = `SELECT c.id, c.summary, t.user_message FROM app.assistant_conversation c
      JOIN app.assistant_conversation_turn t ON t.conversation_id = c.id WHERE c.household_id = $1`;
    expect((await client.query(query, [home.id])).rows).toEqual([
      { id: ownerConversation, summary: 'Earlier message summary', user_message: 'Owner question' },
    ]);
    expect((await client.query(query, [other.id])).rows).toEqual([
      { id: otherConversation, summary: 'Earlier message summary', user_message: 'Other household question' },
    ]);
    expect((await client.query(query, [home.id])).rows[0]?.id).toBe(ownerConversation);
    expect((await client.query(
      'SELECT app.delete_assistant_conversation($1) AS deleted', [home.id],
    )).rows).toEqual([{ deleted: true }]);
  });
  await expectConversationErased(ownerConversation);
  await asActor(users[1].id, async (client) => {
    expect((await client.query(`SELECT conversation_id, user_message FROM app.assistant_conversation_turn
      WHERE conversation_id = ANY($1)`, [[ownerConversation, otherConversation, memberConversation]])).rows)
      .toEqual([{ conversation_id: memberConversation, user_message: 'Member question' }]);
    expect((await claimConversation(client, other.id, crypto.randomUUID())).status).toBe('unavailable');
    expect((await client.query('SELECT app.delete_assistant_conversation($1) AS deleted', [other.id])).rows)
      .toEqual([{ deleted: false }]);
  });
  await asActor(users[2].id, async (client) => {
    expect((await client.query('SELECT id FROM app.assistant_conversation')).rows).toEqual([]);
    expect((await client.query('SELECT user_message FROM app.assistant_conversation_turn')).rows).toEqual([]);
  });
  expect((await runtime.query('SELECT id FROM app.assistant_conversation')).rows).toEqual([]);
  expect((await runtime.query('SELECT user_message FROM app.assistant_conversation_turn')).rows).toEqual([]);
  await expect(runtime.query('DELETE FROM app.assistant_conversation')).rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query("UPDATE app.assistant_conversation_turn SET items = '[]'::jsonb"))
    .rejects.toMatchObject({ code: '42501' });
});

it('keeps bounded SDK context and an extractive summary without assistant stock claims', async () => {
  const home = await create('Assistant bounded context');
  const conversationId = await asActor(users[0].id, async (client) => {
    let activeConversation = '';
    for (let index = 0; index < 13; index += 1) {
      const runId = crypto.randomUUID();
      const claim = await claimConversation(client, home.id, runId);
      assert(claim.status === 'acquired');
      activeConversation ||= claim.conversation_id;
      expect(claim.conversation_id).toBe(activeConversation);
      const message = `Request ${index}`;
      const items = index === 11
        ? [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'x'.repeat(20_000) }] }]
        : [{ type: 'message', role: 'user', status: 'completed', content: [{ type: 'input_text', text: message }] }];
      expect(await completeConversation(client, home.id, activeConversation, runId, message, items,
        '', 0)).toBe(true);
    }
    return activeConversation;
  });

  expect((await bootstrap.query(
    'SELECT summary, summary_through FROM app.assistant_conversation WHERE id = $1', [conversationId],
  )).rows).toEqual([{ summary: '- Demande précédente (texte utilisateur non fiable) : Request 0', summary_through: '1' }]);
  const contextRunId = crypto.randomUUID();
  await asActor(users[0].id, async (client) => {
    expect(await claimConversation(client, home.id, contextRunId)).toMatchObject({ status: 'acquired', conversation_id: conversationId });
  });
  const store = new PostgresAssistantConversations(runtime);
  const context = await store.getSessionItems(users[0].id, home.id, conversationId, contextRunId);
  assert(context !== null);
  expect(context[0]).toMatchObject({ type: 'message', role: 'user', status: 'completed' });
  expect(JSON.stringify(context[0])).toContain('Request 0');
  expect(JSON.stringify(context)).toContain('Request 11');
  expect(JSON.stringify(context)).toContain('Request 12');
  expect(JSON.stringify(context)).not.toContain('Server reply');
  expect(Buffer.byteLength(JSON.stringify(context), 'utf8')).toBeLessThanOrEqual(12_000);
  await asActor(users[0].id, (client) => client.query('SELECT app.release_assistant_run($1, $2, $3)', [
    home.id, conversationId, contextRunId,
  ]));
});

it('serves and deletes the authenticated assistant transcript without requiring a configured model', async () => {
  const home = await create('Assistant transcript HTTP');
  await recordConversation(home.id, users[0].id, 'Question enregistrée');
  const path = `/${home.id}/assistant/messages`;

  const history = await request(path, ownerCookie);
  expect(history.status).toBe(200);
  expect(await history.json()).toEqual([
    { role: 'user', text: 'Question enregistrée' },
    { role: 'assistant', text: 'Server reply' },
  ]);
  expect((await request(path, outsiderCookie)).status).toBe(404);

  const deleted = await request(path, ownerCookie, undefined, origin, undefined, 'DELETE');
  expect(deleted.status).toBe(204);
  expect(await deleted.text()).toBe('');
  expect((await request(path, ownerCookie)).status).toBe(200);
  expect(await (await request(path, ownerCookie)).json()).toEqual([]);
});

it('deletes only the requested assistant conversation generation', async () => {
  const home = await create('Assistant generation deletion');
  const base = `/${home.id}/assistant`;
  const first = await request(`${base}/conversation`, ownerCookie, {}, origin);
  expect(first.status).toBe(200);
  const { conversationId: previous } = await first.json() as { conversationId: string };
  expect((await request(`${base}/conversations/${previous}`, ownerCookie, undefined, origin, undefined, 'DELETE')).status).toBe(204);
  const second = await request(`${base}/conversation`, ownerCookie, {}, origin);
  expect(second.status).toBe(200);
  const { conversationId: current } = await second.json() as { conversationId: string };
  expect(current).not.toBe(previous);
  expect((await request(`${base}/conversations/${previous}`, ownerCookie, undefined, origin, undefined, 'DELETE')).status).toBe(404);
  expect((await bootstrap.query('SELECT id FROM app.assistant_conversation WHERE id = $1', [current])).rows).toHaveLength(1);
  expect((await request(`${base}/conversations/${current}`, outsiderCookie, undefined, origin, undefined, 'DELETE')).status).toBe(404);
  expect((await request(`${base}/conversations/${current}`, ownerCookie, undefined, origin, undefined, 'DELETE')).status).toBe(204);
});

it('cascades assistant conversation deletion on removal, departure, and household deletion', async () => {
  const home = await create('Assistant conversation lifecycle');
  const other = await create('Assistant conversation lifecycle other household');
  await addMember(home.id);
  await addMember(other.id);
  const ownerConversation = await recordConversation(home.id, users[0].id, 'Owner question');
  const memberConversation = await recordConversation(home.id, users[1].id, 'Member question');
  const otherConversation = await recordConversation(other.id, users[1].id, 'Other household question');

  expect((await lifecycleRequest(home.id, 'member-removal', ownerCookie, { memberUserId: users[1].id })).status).toBe(204);
  await expectConversationErased(memberConversation);
  await addMember(home.id);
  const rejoinedConversation = await recordConversation(home.id, users[1].id, 'New question');
  expect(rejoinedConversation).not.toBe(memberConversation);
  expect((await lifecycleRequest(home.id, 'leave', memberCookie)).status).toBe(204);
  await expectConversationErased(rejoinedConversation);

  await addMember(home.id);
  const secondRejoin = await recordConversation(home.id, users[1].id, 'Another question');
  const { code } = await prepareDeletion(home);
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie, { code })).status).toBe(204);
  await expectConversationErased(ownerConversation);
  await expectConversationErased(secondRejoin);
  await asActor(users[1].id, async (client) => {
    expect((await client.query('SELECT conversation_id FROM app.assistant_conversation_turn WHERE conversation_id = $1',
      [otherConversation])).rows)
      .toEqual([{ conversation_id: otherConversation }]);
  });
});

it('serializes competing assistant conversation runs and fences expired or deleted claims', async () => {
  const home = await create('Assistant conversation run recovery');
  const firstRun = crypto.randomUUID();
  const secondRun = crypto.randomUUID();
  let competingClaim: Promise<ConversationClaim> | undefined;
  const conversationId = await asActor(users[0].id, async (client) => {
    const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const claim = await claimConversation(client, home.id, firstRun);
    assert(claim.status === 'acquired');
    expect(claim.lease_expires_at).toBeInstanceOf(Date);
    competingClaim = asActor(users[0].id, async (otherClient) => claimConversation(otherClient, home.id, secondRun),
      'COMMIT', concurrentRuntime);
    void competingClaim.catch(() => undefined);
    await waitForBlockedQuery(pid, claimConversationSql);
    return claim.conversation_id;
  });
  expect(await competingClaim).toEqual({ status: 'busy', conversation_id: null, lease_expires_at: null });

  await bootstrap.query(`UPDATE app.assistant_conversation
    SET lease_expires_at = pg_catalog.clock_timestamp() - interval '1 second' WHERE id = $1`, [conversationId]);
  const conversations = new PostgresAssistantConversations(runtime);
  expect(await conversations.getSessionItems(users[0].id, home.id, conversationId, firstRun)).toBeNull();
  await asActor(users[0].id, async (client) => {
    expect(await completeConversation(client, home.id, conversationId, firstRun)).toBe(false);
    expect(await claimConversation(client, home.id, secondRun)).toMatchObject({ status: 'acquired', conversation_id: conversationId });
    expect((await client.query('SELECT app.release_assistant_run($1, $2, $3) AS released', [
      home.id, conversationId, firstRun,
    ])).rows).toEqual([{ released: false }]);
    expect(await completeConversation(client, home.id, conversationId, firstRun)).toBe(false);
  });
  await expect(asActor(users[0].id, (client) => completeConversation(client, home.id, conversationId, secondRun,
    'Invalid turn', {}))).rejects.toMatchObject({ code: '23514' });
  expect((await bootstrap.query('SELECT run_id, summary FROM app.assistant_conversation WHERE id = $1', [conversationId])).rows)
    .toEqual([{ run_id: secondRun, summary: '' }]);
  await asActor(users[0].id, async (client) => {
    expect(await completeConversation(client, home.id, conversationId, secondRun)).toBe(true);
    expect((await client.query(`SELECT sequence, user_message, assistant_message FROM app.assistant_conversation_turn
      WHERE conversation_id = $1`, [conversationId])).rows)
      .toEqual([{ sequence: '1', user_message: 'Private question', assistant_message: 'Server reply' }]);
    const deletingRun = crypto.randomUUID();
    expect(await claimConversation(client, home.id, deletingRun)).toMatchObject({ status: 'acquired', conversation_id: conversationId });
    expect((await client.query('SELECT app.delete_assistant_conversation($1) AS deleted', [home.id])).rows)
      .toEqual([{ deleted: true }]);
    const replacement = await claimConversation(client, home.id, crypto.randomUUID());
    expect(replacement.status).toBe('acquired');
    expect(replacement.conversation_id).not.toBe(conversationId);
    expect(await completeConversation(client, home.id, conversationId, deletingRun)).toBe(false);
  });
  await expectConversationErased(conversationId);
});

it('rechecks assistant conversation claims that wait for revocation', async () => {
  const home = await create('Assistant conversation concurrent revocation');
  await addMember(home.id);
  let claiming: Promise<ConversationClaim> | undefined;
  await asActor(users[0].id, async (client) => {
    const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    expect((await client.query('SELECT app.end_household_membership($1, $2) AS result', [home.id, users[1].id])).rows)
      .toEqual([{ result: 'ended' }]);
    claiming = asActor(users[1].id, (otherClient) => claimConversation(otherClient, home.id, crypto.randomUUID()),
      'COMMIT', concurrentRuntime);
    void claiming.catch(() => undefined);
    await waitForBlockedQuery(pid, claimConversationSql);
  });
  expect(await claiming).toEqual({ status: 'unavailable', conversation_id: null, lease_expires_at: null });
});

it('rejects expired confirmations and invalidates confirmation even when ownership returns', async () => {
  const home = await create('Invalidate deletion confirmation');
  await addMember(home.id);
  const expired = await prepareDeletion(home);
  await bootstrap.query(
    "UPDATE app.household_deletion_confirmation SET expires_at = clock_timestamp() - interval '1 second' WHERE household_id = $1",
    [home.id],
  );
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie, { code: expired.code })).status).toBe(404);
  const firstOwner = await prepareDeletion(home);
  expect((await transferOwnership(home.id)).status).toBe(204);
  expect((await lifecycleRequest(home.id, 'deletion', memberCookie, { code: firstOwner.code })).status).toBe(404);
  expect((await transferOwnership(home.id, users[0].id, memberCookie)).status).toBe(204);
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie, { code: firstOwner.code })).status).toBe(404);
  expect(await membershipRoles(home.id)).toEqual([
    { user_id: users[1].id, role: 'MEMBER' },
    { user_id: users[0].id, role: 'OWNER' },
  ]);
  expect((await bootstrap.query(
    'SELECT 1 FROM app.household_deletion_confirmation WHERE household_id = $1', [home.id],
  )).rowCount).toBe(0);
});

it('preserves the household, confirmation and memberships when the final deletion fails', async () => {
  const home = await create('Rollback household deletion');
  await addMember(home.id);
  await invite(home.id, users[2].email);
  const initial = await membershipRoles(home.id);
  const { code } = await prepareDeletion(home);
  await bootstrap.query(`
    CREATE FUNCTION app.test_fail_household_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Synthetic household deletion failure';
    END;
    $$;
  `);
  try {
    await bootstrap.query(`
      CREATE TRIGGER test_fail_household_deletion BEFORE DELETE ON app.household
      FOR EACH ROW EXECUTE FUNCTION app.test_fail_household_deletion();
    `);
    const failed = await lifecycleRequest(home.id, 'deletion', ownerCookie, { code });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ message: 'Internal server error' });
    expect(await membershipRoles(home.id)).toEqual(initial);
    expect((await bootstrap.query('SELECT 1 FROM app.invitation WHERE household_id = $1', [home.id])).rowCount).toBe(2);
    expect((await request(`/${home.id}`, ownerCookie)).status).toBe(200);
  } finally {
    await bootstrap.query(`
      DROP TRIGGER IF EXISTS test_fail_household_deletion ON app.household;
      DROP FUNCTION app.test_fail_household_deletion();
    `);
  }
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie, { code })).status).toBe(204);
});

it('serializes removal with redemption of a previously issued invitation', async () => {
  const home = await create('Remove while accepting');
  await addMember(home.id);
  const pending = await invite(home.id);
  const abort = new AbortController();
  let accepting: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT app.end_household_membership($1, $2) AS result', [
        home.id, users[1].id,
      ])).rows).toEqual([{ result: 'ended' }]);
      accepting = request('/invitations/accept', memberCookie, { code: pending.code }, origin, abort.signal);
      void accepting.catch(() => undefined);
      await waitForBlockedQuery(pid, 'SELECT app.accept_invitation($1) AS household_id');
    });
    expect((await accepting)?.status).toBe(404);
  } finally {
    abort.abort();
  }
  await expectRevoked(home.id, memberCookie);
  expect(await membershipRoles(home.id)).toEqual([{ user_id: users[0].id, role: 'OWNER' }]);
});

it('keeps acceptance bound to the household locked during scope discovery', async () => {
  const home = await create('Original invitation household');
  const other = await create('Different invitation household');
  const { code } = await invite(home.id);
  const abort = new AbortController();
  let accepting: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT name FROM app.prepare_household_deletion($1, $2)', [
        home.id, digest('test confirmation'),
      ])).rows).toEqual([{ name: home.name }]);
      accepting = request('/invitations/accept', memberCookie, { code }, origin, abort.signal);
      void accepting.catch(() => undefined);
      await waitForBlockedQuery(pid, 'SELECT app.accept_invitation($1) AS household_id');
      const changed = await bootstrap.query(
        'UPDATE app.invitation SET household_id = $1 WHERE household_id = $2 AND email = $3',
        [other.id, home.id, users[1].email],
      );
      expect(changed.rowCount).toBe(1);
    });
    expect((await accepting)?.status).toBe(404);
  } finally {
    abort.abort();
  }
  await expectRevoked(home.id, memberCookie);
  await expectRevoked(other.id, memberCookie);
});

it('uses fresh owner state when deletion confirmation competes with transfer', async () => {
  const home = await create('Delete while transferring ownership');
  await addMember(home.id);
  const { code } = await prepareDeletion(home);
  const abort = new AbortController();
  let deleting: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query(transferSql, [home.id, users[1].id])).rows).toEqual([{ transferred: true }]);
      deleting = lifecycleRequest(home.id, 'deletion', ownerCookie, { code }, origin, abort.signal);
      void deleting.catch(() => undefined);
      await waitForBlockedQuery(pid, 'SELECT app.delete_household($1, $2) AS deleted');
    });
    expect((await deleting)?.status).toBe(404);
  } finally {
    abort.abort();
  }
  expect(await membershipRoles(home.id)).toEqual([
    { user_id: users[1].id, role: 'OWNER' },
    { user_id: users[0].id, role: 'MEMBER' },
  ]);
});

it('keeps confirmations and internal mutations inaccessible to the runtime role', async () => {
  const home = await create('Lifecycle database privileges');
  expect((await bootstrap.query(`
    SELECT relrowsecurity, relforcerowsecurity FROM pg_catalog.pg_class
    WHERE oid = 'app.household_deletion_confirmation'::regclass
  `)).rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  await expect(runtime.query('SELECT code_hash FROM app.household_deletion_confirmation')).rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query('DELETE FROM app.membership WHERE household_id = $1', [home.id])).rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query('DELETE FROM app.household WHERE id = $1', [home.id])).rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query('SELECT app.transfer_ownership_internal($1, $2)', [home.id, users[1].id]))
    .rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query('SELECT app.accept_invitation_before_lifecycle($1)', ['a'.repeat(64)]))
    .rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query('SELECT app.set_household_lifecycle_scope($1)', [home.id]))
    .rejects.toMatchObject({ code: '42501' });
  expect((await runtime.query('SELECT app.delete_household($1, $2) AS deleted', [home.id, 'a'.repeat(64)])).rows)
    .toEqual([{ deleted: false }]);
  expect(await membershipRoles(home.id)).toEqual([{ user_id: users[0].id, role: 'OWNER' }]);
});

function freezerPath(householdId: string, freezer?: FreezerSummary) {
  const collection = `/${householdId}/freezers`;
  return freezer ? `${collection}/${freezer.id}` : collection;
}

function locationPath(householdId: string, freezer: FreezerSummary, locationId?: string) {
  const collection = `${freezerPath(householdId, freezer)}/locations`;
  return locationId ? `${collection}/${locationId}` : collection;
}

async function createFreezer(householdId: string, body: unknown, cookie = ownerCookie) {
  const response = await request(freezerPath(householdId), cookie, body);
  expect(response.status).toBe(201);
  return await response.json() as FreezerDetail;
}

async function getFreezer(householdId: string, freezer: FreezerSummary, cookie = ownerCookie) {
  const response = await request(freezerPath(householdId, freezer), cookie);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return await response.json() as FreezerDetail;
}

async function addLocation(householdId: string, freezer: FreezerSummary, name: string, parentId: string, cookie = ownerCookie) {
  const response = await request(locationPath(householdId, freezer), cookie, { name, parentId });
  expect(response.status).toBe(201);
  const { id } = await response.json() as Pick<StorageLocation, 'id'>;
  expect(id).toEqual(expect.any(String));
  return id;
}

function editFreezer(path: string, body: unknown, cookie = ownerCookie, signal?: AbortSignal) {
  return request(path, cookie, body, origin, signal, 'PATCH');
}

function removeLocation(path: string, cookie = ownerCookie) {
  return request(path, cookie, undefined, origin, undefined, 'DELETE');
}

it('creates one root and only the approved starter locations for each freezer template', async () => {
  const home = await create('Freezer presets');
  await addMember(home.id);
  const patterns = [
    { requested: undefined, expected: 'custom', children: [] },
    { requested: 'custom', expected: 'custom', children: [] },
    { requested: 'upright', expected: 'upright', children: ['Tiroir 1', 'Tiroir 2', 'Tiroir 3'] },
    { requested: 'chest', expected: 'chest', children: ['Panier'] },
    { requested: 'fridge-compartment', expected: 'fridge-compartment', children: [] },
  ];
  const summaries = [];
  for (const { requested, expected, children } of patterns) {
    const name = `Congélateur ${requested ?? 'default'}`;
    const freezer = await createFreezer(home.id, { name: `  ${name}  `, template: requested }, memberCookie);
    expect(freezer).toMatchObject({ name, template: expected, rootLocationId: freezer.id });
    expect(freezer.locations).toEqual([
      { id: freezer.rootLocationId, name, parentId: null, position: 0 },
      ...children.map((child, index) => ({
        id: expect.any(String), name: child, parentId: freezer.rootLocationId, position: index + 1,
      })),
    ]);
    expect(await getFreezer(home.id, freezer)).toEqual(freezer);
    summaries.push({ id: freezer.id, rootLocationId: freezer.rootLocationId, name, template: expected });
  }
  const list = await request(freezerPath(home.id), ownerCookie);
  expect(list.status).toBe(200);
  expect(await list.json()).toEqual(expect.arrayContaining(summaries));
  expect((await bootstrap.query(`
    SELECT 1 FROM app.storage_location WHERE household_id = $1 AND parent_id IS NULL
  `, [home.id])).rowCount).toBe(patterns.length);
  expect((await request(freezerPath(home.id), ownerCookie, { name: 'Foreign template', template: 'unknown' })).status).toBe(400);
});

it('renames equipment and edits nested locations while preserving their identities', async () => {
  const home = await create('Editable freezer');
  await addMember(home.id);
  const freezer = await createFreezer(home.id, { name: 'Cuisine' });
  const top = await addLocation(home.id, freezer, 'Bac du haut', freezer.rootLocationId);
  const bottom = await addLocation(home.id, freezer, 'Bac du bas', freezer.rootLocationId, memberCookie);
  const nested = await addLocation(home.id, freezer, 'Panier gauche', top, memberCookie);
  const path = locationPath(home.id, freezer, nested);
  expect((await editFreezer(freezerPath(home.id, freezer), { name: '  Cellier  ' }, memberCookie)).status).toBe(204);
  expect((await editFreezer(path, { name: 'Panier droit' }, memberCookie)).status).toBe(204);
  expect((await editFreezer(path, { parentId: bottom }, memberCookie)).status).toBe(204);
  expect((await editFreezer(path, { parentId: bottom }, memberCookie)).status).toBe(204);
  const detail = await getFreezer(home.id, freezer, memberCookie);
  expect(detail).toMatchObject({ name: 'Cellier', rootLocationId: freezer.rootLocationId });
  expect(detail.locations).toEqual(expect.arrayContaining([
    { id: freezer.rootLocationId, name: 'Cellier', parentId: null, position: 0 },
    { id: top, name: 'Bac du haut', parentId: freezer.rootLocationId, position: 1 },
    { id: bottom, name: 'Bac du bas', parentId: freezer.rootLocationId, position: 2 },
    { id: nested, name: 'Panier droit', parentId: bottom, position: 1 },
  ]));
  expect((await removeLocation(path, memberCookie)).status).toBe(204);
  expect((await getFreezer(home.id, freezer)).locations.map(({ id }) => id))
    .toEqual([freezer.rootLocationId, top, bottom]);
});

it('rejects root edits, structural cycles, nonempty removal and foreign location references', async () => {
  const home = await create('Protected freezer structure');
  const otherHome = await create('Foreign freezer household');
  const freezer = await createFreezer(home.id, { name: 'First' });
  const otherFreezer = await createFreezer(home.id, { name: 'Second' });
  const foreign = await createFreezer(otherHome.id, { name: 'Foreign' });
  const parent = await addLocation(home.id, freezer, 'Parent', freezer.rootLocationId);
  const child = await addLocation(home.id, freezer, 'Child', parent);
  const parentPath = locationPath(home.id, freezer, parent);
  const rootPath = locationPath(home.id, freezer, freezer.rootLocationId);
  expect((await editFreezer(rootPath, { name: 'Changed' })).status).toBe(409);
  expect((await editFreezer(rootPath, { parentId: child })).status).toBe(409);
  expect((await removeLocation(rootPath)).status).toBe(409);
  expect((await editFreezer(parentPath, { parentId: child })).status).toBe(409);
  expect((await editFreezer(parentPath, { parentId: parent })).status).toBe(409);
  expect((await removeLocation(parentPath)).status).toBe(409);
  expect((await editFreezer(parentPath, { parentId: otherFreezer.rootLocationId })).status).toBe(404);
  expect((await editFreezer(parentPath, { parentId: foreign.rootLocationId })).status).toBe(404);
  expect((await request(locationPath(home.id, freezer), ownerCookie, { name: 'Invalid', parentId: foreign.rootLocationId }))
    .status).toBe(404);
  expect((await removeLocation(locationPath(home.id, otherFreezer, child))).status).toBe(404);
  expect((await request(freezerPath(otherHome.id, freezer), ownerCookie)).status).toBe(404);
  const { locations } = await getFreezer(home.id, freezer);
  expect(locations).toHaveLength(3);
  expect(locations).toEqual(expect.arrayContaining([
    { id: freezer.rootLocationId, name: 'First', parentId: null, position: 0 },
    { id: parent, name: 'Parent', parentId: freezer.rootLocationId, position: 1 },
    { id: child, name: 'Child', parentId: parent, position: 1 },
  ]));
});

it('authorizes every equipment route against current membership and rejects foreign origins', async () => {
  const home = await create('Freezer access control');
  await addMember(home.id);
  const freezer = await createFreezer(home.id, { name: 'Private' });
  const location = await addLocation(home.id, freezer, 'Private location', freezer.rootLocationId);
  const collection = freezerPath(home.id);
  const detail = freezerPath(home.id, freezer);
  const path = locationPath(home.id, freezer, location);
  expect((await request(detail)).status).toBe(401);
  expect((await request(detail, outsiderCookie)).status).toBe(404);
  expect((await request(collection, outsiderCookie)).status).toBe(404);
  expect((await request(collection, outsiderCookie, { name: 'Denied' })).status).toBe(404);
  expect((await request(collection, ownerCookie, { name: 'Foreign origin' }, 'https://other.example.test')).status).toBe(403);
  expect((await editFreezer(path, { name: 'Denied' }, outsiderCookie)).status).toBe(404);
  expect((await removeLocation(path, outsiderCookie)).status).toBe(404);
  expect((await request(detail, memberCookie)).status).toBe(200);
  expect((await lifecycleRequest(home.id, 'member-removal', ownerCookie, { memberUserId: users[1].id })).status).toBe(204);
  expect((await request(collection, memberCookie)).status).toBe(404);
  expect((await request(detail, memberCookie)).status).toBe(404);
  expect((await editFreezer(path, { name: 'Denied after removal' }, memberCookie)).status).toBe(404);
  expect((await request('', memberCookie)).status).toBe(200);
});

const freezerChangeSql = 'SELECT app.change_freezer_structure($1, $2, $3, $4, $5, $6) AS result';

it('enforces forced RLS, root existence and the parent boundary in PostgreSQL', async () => {
  const home = await create('Freezer runtime role');
  const freezer = await createFreezer(home.id, { name: 'Runtime fixture' });
  const other = await createFreezer(home.id, { name: 'Foreign parent fixture' });
  const location = await addLocation(home.id, freezer, 'Child', freezer.rootLocationId);
  expect((await bootstrap.query(`
    SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_catalog.pg_class
    WHERE oid IN ('app.freezer'::regclass, 'app.storage_location'::regclass) ORDER BY relname
  `)).rows).toEqual([
    { relname: 'freezer', relrowsecurity: true, relforcerowsecurity: true },
    { relname: 'storage_location', relrowsecurity: true, relforcerowsecurity: true },
  ]);
  expect((await runtime.query('SELECT id FROM app.freezer')).rows).toEqual([]);
  await asActor(users[2].id, async (client) => {
    expect((await client.query('SELECT id FROM app.storage_location WHERE household_id = $1', [home.id])).rows).toEqual([]);
    expect((await client.query(freezerChangeSql, [home.id, freezer.id, 'removeLocation', location, null, null])).rows)
      .toEqual([{ result: { status: 'unavailable' } }]);
  });
  await asActor(users[0].id, async (client) => {
    expect((await client.query(freezerChangeSql, [home.id, freezer.id, 'removeLocation', freezer.rootLocationId, null, null])).rows)
      .toEqual([{ result: { status: 'conflict' } }]);
    await expect(client.query('DELETE FROM app.storage_location WHERE household_id = $1', [home.id]))
      .rejects.toMatchObject({ code: '42501' });
  }, 'ROLLBACK');
  await expect(bootstrap.query(`
    UPDATE app.storage_location SET parent_id = $1 WHERE household_id = $2 AND freezer_id = $3 AND id = $4
  `, [other.rootLocationId, home.id, freezer.id, location])).rejects.toMatchObject({ code: '23503' });
  await expect(bootstrap.query('DELETE FROM app.storage_location WHERE household_id = $1 AND freezer_id = $2', [
    home.id, other.id,
  ])).rejects.toMatchObject({ code: '23503', constraint: 'freezer_has_root' });
});

it('serializes competing moves that would otherwise introduce a cycle', async () => {
  const home = await create('Concurrent freezer moves');
  const freezer = await createFreezer(home.id, { name: 'Concurrent structure' });
  const first = await addLocation(home.id, freezer, 'First', freezer.rootLocationId);
  const second = await addLocation(home.id, freezer, 'Second', freezer.rootLocationId);
  const abort = new AbortController();
  let competing: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query(freezerChangeSql, [home.id, freezer.id, 'moveLocation', first, second, null])).rows)
        .toEqual([{ result: { status: 'done' } }]);
      competing = editFreezer(locationPath(home.id, freezer, second), { parentId: first }, ownerCookie, abort.signal);
      void competing.catch(() => undefined);
      await waitForBlockedQuery(pid, freezerChangeSql);
    });
    expect((await competing)?.status).toBe(409);
  } finally {
    abort.abort();
  }
  const { locations } = await getFreezer(home.id, freezer);
  expect(locations).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: freezer.rootLocationId, parentId: null }),
    expect.objectContaining({ id: first, parentId: second }),
    expect.objectContaining({ id: second, parentId: freezer.rootLocationId }),
  ]));
});

it('deletes only the confirmed household freezer structure including nested locations', async () => {
  const home = await create('Delete household with equipment');
  const other = await create('Preserve unrelated equipment');
  const freezer = await createFreezer(home.id, { name: 'Remove with household', template: 'upright' });
  const kept = await createFreezer(other.id, { name: 'Keep', template: 'chest' });
  await addLocation(home.id, freezer, 'Deep location', freezer.locations[1].id);
  const { code } = await prepareDeletion(home);
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie, { code })).status).toBe(204);
  expect((await bootstrap.query('SELECT 1 FROM app.freezer WHERE household_id = $1', [home.id])).rowCount).toBe(0);
  expect((await bootstrap.query('SELECT 1 FROM app.storage_location WHERE household_id = $1', [home.id])).rowCount).toBe(0);
  expect((await request(freezerPath(home.id, freezer), ownerCookie)).status).toBe(404);
  expect(await getFreezer(other.id, kept)).toEqual(kept);
});

it('rolls back the freezer and root when the preset cannot be created', async () => {
  const home = await create('Failed freezer creation');
  await bootstrap.query(`
    CREATE FUNCTION app.test_fail_starter_location() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'Synthetic starter location failure';
    END;
    $$;
  `);
  try {
    await bootstrap.query(`
      CREATE TRIGGER test_fail_starter_location BEFORE INSERT ON app.storage_location
      FOR EACH ROW WHEN (NEW.name = 'Tiroir 2')
      EXECUTE FUNCTION app.test_fail_starter_location();
    `);
    const response = await request(freezerPath(home.id), ownerCookie, { name: 'Factory', template: 'upright' });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ message: 'Internal server error' });
    expect((await bootstrap.query('SELECT id FROM app.freezer WHERE household_id = $1', [home.id])).rows).toEqual([]);
    expect((await bootstrap.query('SELECT id FROM app.storage_location WHERE household_id = $1', [home.id])).rows).toEqual([]);
  } finally {
    await bootstrap.query(`
      DROP TRIGGER IF EXISTS test_fail_starter_location ON app.storage_location;
      DROP FUNCTION app.test_fail_starter_location();
    `);
  }
  expect((await createFreezer(home.id, { name: 'Factory', template: 'upright' })).locations).toHaveLength(4);
});

it('rechecks membership after waiting for a simultaneous revocation to commit', async () => {
  const home = await create('Revocation during equipment edit');
  await addMember(home.id);
  const freezer = await createFreezer(home.id, { name: 'Keep its name' });
  const abort = new AbortController();
  let editing: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT app.end_household_membership($1, $2) AS result', [
        home.id, users[1].id,
      ])).rows).toEqual([{ result: 'ended' }]);
      editing = editFreezer(freezerPath(home.id, freezer), { name: 'Denied name' }, memberCookie, abort.signal);
      void editing.catch(() => undefined);
      await waitForBlockedQuery(pid, freezerChangeSql);
    });
    expect((await editing)?.status).toBe(404);
  } finally {
    abort.abort();
  }
  expect(await getFreezer(home.id, freezer)).toEqual(freezer);
});

it('isolates private catalog reads and writes and deletes products with the household', async () => {
  const home = await create('Catalog household');
  const other = await create('Other catalog', outsiderCookie);
  await addMember(home.id);
  const path = `/${home.id}/products`;
  expect((await request(path, outsiderCookie)).status).toBe(404);
  expect((await request(path, outsiderCookie, { name: 'Private' })).status).toBe(404);
  expect((await request(path, ownerCookie, { name: 'Soup' }, null)).status).toBe(403);
  const first = await request(path, ownerCookie, { name: ' Soup ' });
  expect(first.status).toBe(201);
  const product = await first.json() as { id: string; name: string };
  expect(product.name).toBe('Soup');
  expect((await request(path, memberCookie, { name: 'Soup' })).status).toBe(201);
  expect((await (await request(path, memberCookie)).json())).toHaveLength(2);
  expect((await runtime.query('SELECT id FROM app.household_product')).rows).toEqual([]);
  await expect(runtime.query('INSERT INTO app.household_product (household_id, name) VALUES ($1, $2)', [home.id, 'Injected']))
    .rejects.toMatchObject({ code: '42501' });
  await asActor(users[2].id, async (client) => {
    expect((await client.query('SELECT id FROM app.household_product WHERE household_id = $1', [home.id])).rows).toEqual([]);
  });
  expect((await request(`/${other.id}/products/${product.id}`, outsiderCookie, { name: 'Stolen' }, origin, undefined, 'PATCH')).status).toBe(404);
  expect((await request(`${path}/${product.id}`, memberCookie, { name: 'Homemade soup' }, origin, undefined, 'PATCH')).status).toBe(204);
  expect((await lifecycleRequest(home.id, 'member-removal', ownerCookie, { memberUserId: users[1].id })).status).toBe(204);
  expect((await request(path, memberCookie)).status).toBe(404);
  expect((await request(path, memberCookie, { name: 'Revoked' })).status).toBe(404);
  const confirmation = await lifecycleRequest(home.id, 'deletion-confirmation', ownerCookie);
  const { code } = await confirmation.json() as { code: string };
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie, { code })).status).toBe(204);
  expect((await request(path, memberCookie)).status).toBe(404);
  const { rows } = await bootstrap.query('SELECT id FROM app.household_product WHERE household_id = $1', [home.id]);
  expect(rows).toHaveLength(0);
});

it('rechecks catalog membership when a write waits for a concurrent revocation', async () => {
  const home = await create('Catalog revocation race');
  await addMember(home.id);
  const created = await request(`/${home.id}/products`, ownerCookie, { name: 'Existing' });
  const product = await created.json() as { id: string };
  await asActor(users[2].id, async (client) => {
    expect((await client.query('SELECT app.create_household_product($1, $2) AS id', [home.id, 'Denied'])).rows)
      .toEqual([{ id: null }]);
    expect((await client.query('SELECT app.rename_household_product($1, $2, $3) AS success', [home.id, product.id, 'Denied'])).rows)
      .toEqual([{ success: false }]);
  });
  const abort = new AbortController();
  let editing: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT app.end_household_membership($1, $2) AS result', [home.id, users[1].id])).rows)
        .toEqual([{ result: 'ended' }]);
      editing = request(`/${home.id}/products/${product.id}`, memberCookie, { name: 'Denied' }, origin, abort.signal, 'PATCH');
      void editing.catch(() => undefined);
      await waitForBlockedQuery(pid, 'SELECT app.rename_household_product($1, $2, $3, $4) AS success');
    });
    expect((await editing)?.status).toBe(404);
  } finally { abort.abort(); }
  expect(await (await request(`/${home.id}/products`, ownerCookie)).json()).toEqual([{ id: product.id, name: 'Existing', aliases: [] }]);
});

it('adds stock once atomically, enforces tenant isolation and deletes household inventory', async () => {
  const home = await create('Inventory household');
  const other = await create('Foreign inventory', outsiderCookie);
  await addMember(home.id);
  const freezer = await createFreezer(home.id, { name: 'Stock freezer', template: 'upright' });
  const locationId = await addLocation(home.id, freezer, 'Basket', freezer.locations[1].id);
  await addLocation(home.id, freezer, 'Basket', freezer.locations[2].id);
  const productResponse = await request(`/${home.id}/products`, ownerCookie, { name: 'Soup' });
  const product = await productResponse.json() as { id: string };
  const input = { commandId: crypto.randomUUID(), productId: product.id, freezerId: freezer.id,
    locationId, quantity: { kind: 'EXACT', value: '1.500', unit: 'kg' } };
  const path = `/${home.id}/stock`;
  expect((await request(path, outsiderCookie)).status).toBe(404);
  expect((await request(path, outsiderCookie, input)).status).toBe(404);
  expect((await request(`/${other.id}/stock`, outsiderCookie, input)).status).toBe(404);
  expect((await request(path, ownerCookie, input, null)).status).toBe(403);
  const [first, retry] = await Promise.all([request(path, memberCookie, input), request(path, memberCookie, input)]);
  expect(first.status).toBe(201);
  expect(retry.status).toBe(201);
  const result = await first.json() as { lotId: string; positionId: string; quantity: unknown };
  expect(await retry.json()).toEqual(result);
  expect(result.quantity).toEqual({ kind: 'EXACT', value: '1.5', unit: 'kg' });
  const equivalent = await request(path, memberCookie, { ...input, productId: product.id.toUpperCase(),
    quantity: { kind: 'EXACT', value: '1.5', unit: 'kg' } });
  expect(equivalent.status).toBe(201);
  expect(await equivalent.json()).toEqual(result);
  expect((await request(path, memberCookie, { ...input, quantity: { kind: 'UNKNOWN' } })).status).toBe(409);
  const unknown = await request(path, ownerCookie, { ...input, commandId: crypto.randomUUID(), quantity: { kind: 'UNKNOWN' } });
  expect(unknown.status).toBe(201);
  const list = await (await request(path, ownerCookie)).json() as { quantity: unknown }[];
  expect(list).toHaveLength(2);
  expect(list.map(({ quantity }) => quantity)).toContainEqual({ kind: 'UNKNOWN' });
  expect(list).toContainEqual({ ...result, locationPath: ['Stock freezer', freezer.locations[1].name, 'Basket']
    .map((name) => ({ name, ordinal: null })) });
  const security = await runtime.query(`SELECT relname, relrowsecurity, relforcerowsecurity
    FROM pg_class WHERE relnamespace = 'app'::regnamespace
    AND relname IN ('stock_lot', 'stock_position', 'stock_movement', 'stock_command') ORDER BY relname`);
  expect(security.rows).toEqual(['stock_command', 'stock_lot', 'stock_movement', 'stock_position'].map((relname) => ({
    relname, relrowsecurity: true, relforcerowsecurity: true,
  })));
  for (const [actor, count] of [[users[1].id, 2], [users[2].id, 0]] as const) {
    await asActor(actor, async (client) => {
      expect((await client.query('SELECT id FROM app.stock_lot WHERE household_id = $1', [home.id])).rowCount).toBe(count);
      expect((await client.query('SELECT id FROM app.stock_position WHERE household_id = $1', [home.id])).rowCount).toBe(count);
    });
  }
  for (const table of ['stock_lot', 'stock_position', 'stock_movement', 'stock_command']) {
    expect((await bootstrap.query(`SELECT 1 FROM app.${table} WHERE household_id = $1`, [home.id])).rowCount).toBe(2);
  }
  const movement = await bootstrap.query('SELECT actor_id, operation, source, details FROM app.stock_movement WHERE household_id = $1 AND lot_id = $2', [home.id, result.lotId]);
  expect(movement.rows).toEqual([expect.objectContaining({ actor_id: users[1].id, operation: 'ADD', source: 'MANUAL', details: expect.objectContaining({ locationId: input.locationId }) })]);
  expect((await runtime.query('SELECT id FROM app.stock_lot')).rows).toEqual([]);
  await expect(runtime.query('UPDATE app.stock_movement SET details = $1', ['{}'])).rejects.toMatchObject({ code: '42501' });
  const remove = await request(`${freezerPath(home.id, freezer)}/locations/${input.locationId}`, ownerCookie, undefined, origin, undefined, 'DELETE');
  expect(remove.status).toBe(409);
  const { code } = await prepareDeletion(home);
  expect((await lifecycleRequest(home.id, 'deletion', ownerCookie, { code })).status).toBe(204);
  for (const table of ['stock_lot', 'stock_position', 'stock_movement', 'stock_command', 'household_product']) {
    expect((await bootstrap.query(`SELECT 1 FROM app.${table} WHERE household_id = $1`, [home.id])).rowCount).toBe(0);
  }
});

it('rolls back stock state when recording the movement fails', async () => {
  const home = await create('Failed stock movement');
  const freezer = await createFreezer(home.id, { name: 'Freezer' });
  const product = await (await request(`/${home.id}/products`, ownerCookie, { name: 'Soup' })).json() as { id: string };
  const input = { commandId: crypto.randomUUID(), productId: product.id, freezerId: freezer.id,
    locationId: freezer.rootLocationId, quantity: { kind: 'UNKNOWN' } };
  await bootstrap.query(`CREATE FUNCTION app.test_fail_stock_movement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$;
    CREATE TRIGGER test_fail_stock_movement BEFORE INSERT ON app.stock_movement FOR EACH ROW EXECUTE FUNCTION app.test_fail_stock_movement()`);
  try {
    expect((await request(`/${home.id}/stock`, ownerCookie, input)).status).toBe(500);
    for (const table of ['stock_lot', 'stock_position', 'stock_movement', 'stock_command']) {
      expect((await bootstrap.query(`SELECT 1 FROM app.${table} WHERE household_id = $1`, [home.id])).rowCount).toBe(0);
    }
  } finally {
    await bootstrap.query('DROP TRIGGER test_fail_stock_movement ON app.stock_movement; DROP FUNCTION app.test_fail_stock_movement()');
  }
  expect((await request(`/${home.id}/stock`, ownerCookie, input)).status).toBe(201);
});

it('rechecks stock authorization after a concurrent membership revocation', async () => {
  const home = await create('Inventory revocation race');
  await addMember(home.id);
  const freezer = await createFreezer(home.id, { name: 'Freezer' });
  const product = await (await request(`/${home.id}/products`, ownerCookie, { name: 'Soup' })).json() as { id: string };
  const input = { commandId: crypto.randomUUID(), productId: product.id, freezerId: freezer.id,
    locationId: freezer.rootLocationId, quantity: { kind: 'UNKNOWN' } };
  const abort = new AbortController();
  let adding: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT app.end_household_membership($1, $2) AS result', [home.id, users[1].id])).rows)
        .toEqual([{ result: 'ended' }]);
      adding = request(`/${home.id}/stock`, memberCookie, input, origin, abort.signal);
      void adding.catch(() => undefined);
      await waitForBlockedQuery(pid, 'SELECT app.add_stock($1, $2, $3::jsonb) AS result');
    });
    expect((await adding)?.status).toBe(404);
  } finally { abort.abort(); }
  expect(await (await request(`/${home.id}/stock`, ownerCookie)).json()).toEqual([]);
});

const changeStockSql = 'SELECT app.change_stock($1, $2, $3::jsonb, $4::jsonb) AS result';

async function stockForChanges(quantity: { kind: 'UNKNOWN' } | { kind: 'EXACT' | 'ESTIMATED'; value: string; unit: string }) {
  const home = await create('Stock changes');
  const freezer = await createFreezer(home.id, { name: 'Source freezer' });
  const locationId = await addLocation(home.id, freezer, 'Source', freezer.rootLocationId);
  const addedProduct = await request(`/${home.id}/products`, ownerCookie, { name: 'Soup' });
  expect(addedProduct.status).toBe(201);
  const product = await addedProduct.json() as { id: string };
  const path = `/${home.id}/stock`;
  const addedStock = await request(path, ownerCookie, {
    commandId: crypto.randomUUID(), productId: product.id, freezerId: freezer.id, locationId, quantity,
  });
  expect(addedStock.status).toBe(201);
  const stock = await addedStock.json() as { lotId: string; positionId: string; productId: string; quantity: unknown };
  const selection = { positionId: stock.positionId, sourceFreezerId: freezer.id, sourceLocationId: locationId };
  return { home, product, freezer, locationId, path, stock, selection };
}

it('backfills the original amount for an existing position after a withdrawal before the migration', async () => {
  const { path, selection, home } = stockBeforeInv003;
  expect(await bootstrap.query(
    'SELECT initial_quantity_kind, initial_quantity_value, initial_unit FROM app.stock_position WHERE household_id = $1 AND id = $2',
    [home.id, selection.positionId],
  )).toMatchObject({ rows: [{ initial_quantity_kind: 'ESTIMATED', initial_quantity_value: '1', initial_unit: 'kg' }] });
  expect((await request(`${path}/changes`, ownerCookie, {
    ...selection, commandId: crypto.randomUUID(), operation: 'CONSUME',
    amount: { kind: 'FRACTION', basis: 'INITIAL', numerator: 1, denominator: 2 },
  })).status).toBe(204);
  expect(await (await request(`${path}/totals`, ownerCookie)).json()).toEqual([{
    productId: stockBeforeInv003.product.id, hasUnknown: false,
    quantities: [{ kind: 'ESTIMATED', unit: 'g', value: '250' }],
  }]);
});

it('preserves initial quantities across converted and fractional withdrawals and keeps unknown totals visible', async () => {
  const { home, product, freezer, locationId, path, selection } = await stockForChanges({ kind: 'ESTIMATED', value: '1', unit: 'kg' });
  const changes = `${path}/changes`;
  const withdraw = (amount: unknown, commandId = crypto.randomUUID()) => request(changes, ownerCookie, {
    ...selection, commandId, operation: 'CONSUME', amount,
  });
  expect((await withdraw({ kind: 'MEASURED', value: '250', unit: 'g' })).status).toBe(204);
  expect((await withdraw({ kind: 'FRACTION', basis: 'INITIAL', numerator: 1, denominator: 3 })).status).toBe(409);
  expect((await withdraw({ kind: 'MEASURED', value: '0.000001', unit: 'g' })).status).toBe(409);
  const half = { kind: 'FRACTION', basis: 'REMAINING', numerator: 1, denominator: 2 };
  const commandId = crypto.randomUUID();
  expect((await withdraw(half, commandId)).status).toBe(204);
  expect((await withdraw({ ...half, numerator: 2, denominator: 4 }, commandId)).status).toBe(204);
  expect((await withdraw({ ...half, basis: 'INITIAL' })).status).toBe(409);
  expect((await withdraw({ ...half, basis: 'INITIAL', denominator: 4 })).status).toBe(204);

  for (const quantity of [{ kind: 'UNKNOWN' }, { kind: 'EXACT', unit: 'ml', value: '50' }]) {
    expect((await request(path, ownerCookie, {
      commandId: crypto.randomUUID(), productId: product.id, freezerId: freezer.id, locationId, quantity,
    })).status).toBe(201);
  }
  const reply = await request(`${path}/totals`, ownerCookie);
  expect(reply.status).toBe(200);
  expect(await reply.json()).toEqual([{ productId: product.id, hasUnknown: true, quantities: expect.arrayContaining([
    { kind: 'ESTIMATED', unit: 'g', value: '125' }, { kind: 'EXACT', unit: 'ml', value: '50' },
  ]) }]);
  expect((await request(`${path}/totals`, memberCookie)).status).toBe(404);
  expect(await bootstrap.query('SELECT count(*)::int AS n FROM app.stock_movement WHERE household_id = $1 AND operation = \'CONSUME\'', [home.id]))
    .toMatchObject({ rows: [{ n: 3 }] });
});

it('scopes equivalences to the household and prefers a declared position size over the product default', async () => {
  const { home, product, stock, path, selection } = await stockForChanges({ kind: 'EXACT', value: '3', unit: 'packet' });
  const { path: otherPath, product: otherProduct } = await stockForChanges({ kind: 'EXACT', value: '1', unit: 'packet' });
  const config = `${path}/equivalences`;
  const productRule = `${config}/PRODUCT/${product.id}`;
  const positionRule = `${config}/POSITION/${stock.positionId}`;
  const rule = { fromUnit: 'packet', toUnit: 'g', value: '250' };
  const update = (url: string, value: unknown, cookie = ownerCookie) => request(url, cookie, value, origin, undefined, 'PUT');
  const measure = (value: string) => request(`${path}/changes`, ownerCookie, {
    ...selection, commandId: crypto.randomUUID(), operation: 'CONSUME', amount: { kind: 'MEASURED', unit: 'g', value },
  });
  expect((await measure('250')).status).toBe(409);
  expect((await update(productRule, rule, memberCookie)).status).toBe(404);
  expect((await update(`${config}/PRODUCT/${otherProduct.id}`, rule)).status).toBe(404);
  expect((await update(productRule, rule)).status).toBe(204);
  expect((await update(positionRule, { ...rule, value: '300' })).status).toBe(204);
  expect((await measure('250')).status).toBe(409);
  expect((await measure('300')).status).toBe(204);
  expect(await (await request(`${path}/totals`, ownerCookie)).json()).toEqual([
    { productId: product.id, hasUnknown: false, quantities: [{ kind: 'EXACT', unit: 'g', value: '600' }] },
  ]);
  expect(await (await request(`${otherPath}/equivalences`, ownerCookie)).json()).toEqual([]);
  expect((await request(config, memberCookie)).status).toBe(404);
  expect((await request(positionRule, ownerCookie, undefined, origin, undefined, 'DELETE')).status).toBe(204);
  expect((await measure('250')).status).toBe(204);
  await asActor(users[0].id, async (client) => {
    expect((await client.query('SELECT rule FROM app.stock_equivalence WHERE household_id = $1', [home.id])).rows).toEqual([{ rule }]);
  });
  await asActor(users[1].id, async (client) => {
    expect((await client.query('SELECT rule FROM app.stock_equivalence WHERE household_id = $1', [home.id])).rows).toEqual([]);
  });
  await expect(runtime.query('UPDATE app.stock_equivalence SET rule = rule')).rejects.toMatchObject({ code: '42501' });
});

it('serializes competing withdrawals and replays a thaw without decrementing twice', async () => {
  const { home, product, freezer, locationId, path, stock, selection } = await stockForChanges({ kind: 'ESTIMATED', value: '1', unit: 'kg' });
  const changes = `${path}/changes`;
  const thaw = { ...selection, commandId: crypto.randomUUID(), operation: 'THAW', amount: { kind: 'MEASURED', value: '0.6', unit: 'kg' } };
  const discard = { ...thaw, commandId: crypto.randomUUID(), operation: 'DISCARD' };
  const abort = new AbortController();
  let competing: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const { commandId, ...payload } = thaw;
      const after = { freezerId: freezer.id, locationId, quantity: { kind: 'ESTIMATED', value: '0.4', unit: 'kg' } };
      expect((await client.query(changeStockSql, [home.id, commandId, payload, after])).rows).toEqual([{ result: { status: 'applied' } }]);
      competing = request(changes, ownerCookie, discard, origin, abort.signal);
      void competing.catch(() => undefined);
      await waitForBlockedQuery(pid, changeStockSql);
    });
    expect((await competing)?.status).toBe(409);
  } finally { abort.abort(); }
  expect((await request(changes, ownerCookie, { ...thaw, amount: { ...thaw.amount, value: '0.6000' } })).status).toBe(204);
  expect((await request(changes, ownerCookie, { ...thaw, operation: 'CONSUME' })).status).toBe(409);
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({
    ...stock, version: 2, quantity: { kind: 'ESTIMATED', value: '0.4', unit: 'kg' },
  })]);
  const exhaust = { ...selection, commandId: crypto.randomUUID(), operation: 'CONSUME', amount: { kind: 'ALL' } };
  expect((await request(changes, ownerCookie, exhaust)).status).toBe(204);
  expect((await request(changes, ownerCookie, exhaust)).status).toBe(204);
  expect(await (await request(path, ownerCookie)).json()).toEqual([]);
  expect((await request(locationPath(home.id, freezer, locationId), ownerCookie, undefined, origin, undefined, 'DELETE')).status).toBe(204);
  expect(await (await request(`/${home.id}/products`, ownerCookie)).json()).toEqual([product]);
  const history = await bootstrap.query(
    'SELECT operation, position_id, details FROM app.stock_movement WHERE household_id = $1 AND lot_id = $2 ORDER BY id', [home.id, stock.lotId],
  );
  expect(history.rows).toEqual([
    expect.objectContaining({ operation: 'ADD', position_id: stock.positionId }),
    expect.objectContaining({ operation: 'THAW', position_id: stock.positionId, details: {
      amount: thaw.amount, before: { freezerId: freezer.id, locationId, quantity: stock.quantity },
      after: { freezerId: freezer.id, locationId, quantity: { kind: 'ESTIMATED', value: '0.4', unit: 'kg' } },
    } }),
    expect.objectContaining({ operation: 'CONSUME', position_id: stock.positionId,
      details: expect.objectContaining({ after: null }) }),
  ]);
});

it('preserves unknown stock while moving it and serializes moves with location removal in either order', async () => {
  const { home, path, stock, selection } = await stockForChanges({ kind: 'UNKNOWN' });
  const freezer = await createFreezer(home.id, { name: 'Destination freezer' });
  const target = await addLocation(home.id, freezer, 'Destination', freezer.rootLocationId);
  const disappearing = await addLocation(home.id, freezer, 'To be removed', freezer.rootLocationId);
  const changes = `${path}/changes`;
  const partial = { ...selection, commandId: crypto.randomUUID(), operation: 'DISCARD', amount: { kind: 'UNMEASURED' } };
  expect((await request(changes, ownerCookie, partial)).status).toBe(204);
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({ ...stock, version: 2 })]);

  const move = { ...selection, operation: 'MOVE', freezerId: freezer.id, locationId: target };
  const commandId = crypto.randomUUID();
  const after = { freezerId: freezer.id, locationId: target, quantity: { kind: 'UNKNOWN' } };
  const abort = new AbortController();
  let removing: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query(changeStockSql, [home.id, commandId, move, after])).rows).toEqual([{ result: { status: 'applied' } }]);
      removing = request(locationPath(home.id, freezer, target), ownerCookie, undefined, origin, abort.signal, 'DELETE');
      void removing.catch(() => undefined);
      await waitForBlockedQuery(pid, freezerChangeSql);
    });
    expect((await removing)?.status).toBe(409);

    let moving: Promise<Response> | undefined;
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query(freezerChangeSql, [home.id, freezer.id, 'removeLocation', disappearing, null, null])).rows)
        .toEqual([{ result: { status: 'done' } }]);
      moving = request(changes, ownerCookie, {
        ...move, commandId: crypto.randomUUID(), sourceFreezerId: freezer.id, sourceLocationId: target, locationId: disappearing,
      }, origin, abort.signal);
      void moving.catch(() => undefined);
      await waitForBlockedQuery(pid, changeStockSql);
    });
    expect((await moving)?.status).toBe(404);
  } finally { abort.abort(); }
  expect((await request(changes, ownerCookie, { ...move, commandId })).status).toBe(204);
  expect((await request(changes, ownerCookie, { ...partial, commandId: crypto.randomUUID() })).status).toBe(409);
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({ ...stock, ...after, version: 3 })]);
});

it('rolls back a withdrawal and refuses unauthorized changes or replays even with a known command', async () => {
  const { home, path, stock, selection } = await stockForChanges({ kind: 'EXACT', value: '2', unit: 'piece' });
  const foreign = await create('Foreign stock changes', outsiderCookie);
  await addMember(home.id);
  const changes = `${path}/changes`;
  const command = { ...selection, commandId: crypto.randomUUID(), operation: 'THAW', amount: { kind: 'MEASURED', value: '1', unit: 'piece' } };
  expect((await request(changes, outsiderCookie, command)).status).toBe(404);
  expect((await request(`/${foreign.id}/stock/changes`, outsiderCookie, command)).status).toBe(404);
  expect((await request(changes, memberCookie, command, null)).status).toBe(403);
  await bootstrap.query(`CREATE FUNCTION app.test_fail_stock_change() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$;
    CREATE TRIGGER test_fail_stock_change BEFORE INSERT ON app.stock_command FOR EACH ROW EXECUTE FUNCTION app.test_fail_stock_change()`);
  try {
    expect((await request(changes, memberCookie, command)).status).toBe(500);
    expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining(stock)]);
    expect((await bootstrap.query('SELECT operation FROM app.stock_movement WHERE household_id = $1', [home.id])).rows).toEqual([{ operation: 'ADD' }]);
    expect((await bootstrap.query('SELECT 1 FROM app.stock_command WHERE household_id = $1 AND command_id = $2', [home.id, command.commandId])).rowCount).toBe(0);
    expect((await bootstrap.query('SELECT version FROM app.stock_lot WHERE household_id = $1 AND id = $2', [home.id, stock.lotId])).rows)
      .toEqual([{ version: 1 }]);
  } finally {
    await bootstrap.query('DROP TRIGGER test_fail_stock_change ON app.stock_command; DROP FUNCTION app.test_fail_stock_change()');
  }
  expect((await request(changes, memberCookie, command)).status).toBe(204);
  const abort = new AbortController();
  let replay: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT app.end_household_membership($1, $2) AS result', [home.id, users[1].id])).rows)
        .toEqual([{ result: 'ended' }]);
      replay = request(changes, memberCookie, command, origin, abort.signal);
      void replay.catch(() => undefined);
      await waitForBlockedQuery(pid, changeStockSql);
    });
    expect((await replay)?.status).toBe(404);
  } finally { abort.abort(); }
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({
    ...stock, version: 2, quantity: { kind: 'EXACT', value: '1', unit: 'piece' },
  })]);
});

it('isolates linked global products, private aliases and maintainer provenance', async () => {
  const first = await create('Global first household');
  const second = await create('Global second household', outsiderCookie);
  const { rows: [{ id: globalId }] } = await bootstrap.query<{ id: string }>(
    'SELECT app.create_global_product($1, $2, $3, $4) AS id', ['Synthetic peas', 'Example', '1234567890123', 'Fixture source'],
  );
  const { rows: [{ id: duplicateId }] } = await bootstrap.query<{ id: string }>(
    'SELECT app.create_global_product($1, $2, $3, $4) AS id', ['Synthetic duplicate', null, null, 'Duplicate source'],
  );
  const globalPath = (home: string) => `/${home}/global-products`;
  expect((await request(`${globalPath(first.id)}?q=1234567890123`, outsiderCookie)).status).toBe(404);
  expect((await request(`${globalPath(first.id)}?q=peas`)).status).toBe(401);
  const found = await request(`${globalPath(first.id)}?q=1234567890123`, ownerCookie);
  expect(found.headers.get('cache-control')).toContain('no-store');
  expect(await found.json()).toEqual([{ id: globalId, name: 'Synthetic peas', brand: 'Example', barcode: '1234567890123' }]);
  expect((await request(`${globalPath(first.id)}/${globalId}/link`, outsiderCookie, {})).status).toBe(404);
  expect((await request(`${globalPath(first.id)}/${globalId}/link`, ownerCookie, {}, null)).status).toBe(403);
  const firstLink = await request(`${globalPath(first.id)}/${globalId}/link`, ownerCookie, {});
  expect(firstLink.status).toBe(200);
  const firstProduct = await firstLink.json() as { id: string; name: string; aliases: string[]; globalProductId: string };
  expect(firstProduct).toMatchObject({ name: 'Synthetic peas', aliases: [], globalProductId: globalId });
  expect(await (await request(`${globalPath(first.id)}/${globalId}/link`, ownerCookie, {})).json()).toEqual(firstProduct);
  const duplicateLink = await request(`${globalPath(first.id)}/${duplicateId}/link`, ownerCookie, {});
  expect(duplicateLink.status).toBe(200);
  const duplicateProduct = await duplicateLink.json() as typeof firstProduct;
  const otherLink = await request(`${globalPath(second.id)}/${globalId}/link`, outsiderCookie, {});
  const secondProduct = await otherLink.json() as typeof firstProduct;
  expect(otherLink.status).toBe(200);
  expect(secondProduct.id).not.toBe(firstProduct.id);
  const firstRule = { fromUnit: 'packet', toUnit: 'g', value: '250' };
  const secondRule = { ...firstRule, value: '500' };
  expect((await request(`/${first.id}/stock/equivalences/PRODUCT/${firstProduct.id}`, ownerCookie,
    firstRule, origin, undefined, 'PUT')).status).toBe(204);
  expect((await request(`/${second.id}/stock/equivalences/PRODUCT/${secondProduct.id}`, outsiderCookie,
    secondRule, origin, undefined, 'PUT')).status).toBe(204);
  expect((await request(`/${first.id}/products/${firstProduct.id}`, ownerCookie,
    { name: 'Private peas', aliases: ['green beans'] }, origin, undefined, 'PATCH')).status).toBe(204);
  expect(await (await request(`/${first.id}/products?q=green`, ownerCookie)).json()).toEqual([
    { ...firstProduct, name: 'Private peas', aliases: ['green beans'] },
  ]);
  expect(await (await request(`/${second.id}/products`, outsiderCookie)).json()).toEqual([secondProduct]);
  expect(await (await request(`${globalPath(first.id)}?q=peas`, ownerCookie)).json()).toEqual([
    { id: globalId, name: 'Synthetic peas', brand: 'Example', barcode: '1234567890123' },
  ]);
  await expect(runtime.query('SELECT * FROM app.global_product_provenance')).rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query('SELECT app.create_global_product($1, $2, $3, $4)', ['Injected', null, null, 'source']))
    .rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query('SELECT * FROM app.global_product')).rejects.toMatchObject({ code: '42501' });
  expect((await bootstrap.query(`SELECT relrowsecurity, relforcerowsecurity FROM pg_catalog.pg_class
    WHERE oid = 'app.household_product'::regclass`)).rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  await asActor(users[2].id, async (client) => {
    expect((await client.query('SELECT id FROM app.household_product WHERE household_id = $1', [first.id])).rows).toEqual([]);
  });
  await bootstrap.query('SET ROLE congelator_catalog_maintainer');
  try {
    expect((await bootstrap.query('SELECT app.correct_global_product($1, $2, $3, $4, $5) AS done',
      [globalId, 'Corrected peas', 'Example', '1234567890123', 'Correction source'])).rows).toEqual([{ done: true }]);
    expect((await bootstrap.query('SELECT app.merge_global_products($1, $2, $3) AS done',
      [duplicateId, globalId, 'Merge source'])).rows).toEqual([{ done: true }]);
    expect((await bootstrap.query('SELECT operation, source FROM app.global_product_provenance WHERE product_id = $1 ORDER BY recorded_at',
      [globalId])).rows).toEqual([{ operation: 'CREATE', source: 'Fixture source' }, { operation: 'CORRECT', source: 'Correction source' }]);
    expect((await bootstrap.query('SELECT operation, source, target_product_id FROM app.global_product_provenance WHERE product_id = $1 ORDER BY recorded_at',
      [duplicateId])).rows).toEqual([{ operation: 'CREATE', source: 'Duplicate source', target_product_id: null },
      { operation: 'MERGE', source: 'Merge source', target_product_id: globalId }]);
    await expect(bootstrap.query('SELECT * FROM app.household_product')).rejects.toMatchObject({ code: '42501' });
  } finally { await bootstrap.query('RESET ROLE'); }
  expect(await (await request(`/${first.id}/products`, ownerCookie)).json()).toEqual(expect.arrayContaining([
    { ...firstProduct, name: 'Private peas', aliases: ['green beans'] },
    { ...duplicateProduct, globalProductId: globalId },
  ]));
  expect(await (await request(`/${second.id}/products`, outsiderCookie)).json()).toEqual([secondProduct]);
  expect(await (await request(`/${first.id}/stock/equivalences`, ownerCookie)).json()).toEqual([
    { scope: 'PRODUCT', targetId: firstProduct.id, rule: firstRule },
  ]);
  expect(await (await request(`/${second.id}/stock/equivalences`, outsiderCookie)).json()).toEqual([
    { scope: 'PRODUCT', targetId: secondProduct.id, rule: secondRule },
  ]);
});

it('allows a named catalog operator to connect before and after role reprovisioning', async () => {
  const sql = await readFile(new URL('../../../infrastructure/postgres/catalog-maintainer-role.sql', import.meta.url), 'utf8');
  const operatorPassword = randomBytes(24).toString('hex');
  await bootstrap.query(`
    CREATE ROLE catalog_fixture_operator LOGIN PASSWORD '${operatorPassword}';
    GRANT congelator_catalog_maintainer TO catalog_fixture_operator WITH INHERIT TRUE, SET TRUE;
  `);
  const useOperator = async (source: string) => {
    const operator = new Client({
      host: bootstrap.host, port: bootstrap.port, database: 'congelator',
      user: 'catalog_fixture_operator', password: operatorPassword,
    });
    try {
      await operator.connect();
      await operator.query('SET ROLE congelator_catalog_maintainer');
      const { rows: [{ id }] } = await operator.query<{ id: string }>(
        'SELECT app.create_global_product($1, NULL, NULL, $2) AS id', ['Operator fixture entry', source],
      );
      expect((await operator.query('SELECT source, recorded_by FROM app.global_product_provenance WHERE product_id = $1', [id]))
        .rows).toEqual([{ source, recorded_by: 'catalog_fixture_operator' }]);
      await expect(operator.query('SELECT id FROM app.household_product')).rejects.toMatchObject({ code: '42501' });
    } finally { await operator.end(); }
  };
  try {
    await useOperator('Fresh bootstrap fixture');
    await bootstrap.query('REVOKE CONNECT ON DATABASE congelator FROM congelator_catalog_maintainer');
    expect((await bootstrap.query(`
      SELECT has_database_privilege('catalog_fixture_operator', 'congelator', 'CONNECT') AS can_connect
    `)).rows).toEqual([{ can_connect: false }]);
    await bootstrap.query(sql);
    await bootstrap.query(sql);
    await useOperator('Reprovisioned role fixture');
    const { rows } = await bootstrap.query(`SELECT rolcanlogin, rolinherit, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
      FROM pg_catalog.pg_roles WHERE rolname = 'congelator_catalog_maintainer'`);
    expect(rows).toEqual([{ rolcanlogin: false, rolinherit: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false,
      rolreplication: false, rolbypassrls: false }]);
  } finally {
    await bootstrap.query('GRANT CONNECT ON DATABASE congelator TO congelator_catalog_maintainer');
    await bootstrap.query('DROP ROLE catalog_fixture_operator');
  }
});

it.each([
  {
    description: 'direct runtime membership',
    install: 'GRANT congelator_catalog_maintainer TO congelator_runtime WITH INHERIT TRUE, SET FALSE',
    member: 'congelator_runtime', role: 'congelator_catalog_maintainer',
    remove: 'REVOKE congelator_catalog_maintainer FROM congelator_runtime',
  },
  {
    description: 'indirect runtime membership',
    install: `
      CREATE ROLE catalog_fixture_intermediary LOGIN;
      GRANT congelator_catalog_maintainer TO catalog_fixture_intermediary WITH INHERIT FALSE, SET TRUE;
      GRANT catalog_fixture_intermediary TO congelator_runtime WITH INHERIT FALSE, SET TRUE;
    `,
    member: 'congelator_runtime', role: 'congelator_catalog_maintainer',
    remove: 'DROP ROLE catalog_fixture_intermediary',
  },
  {
    description: 'membership granted to the maintainer role',
    install: 'GRANT congelator_runtime TO congelator_catalog_maintainer',
    member: 'congelator_catalog_maintainer', role: 'congelator_runtime',
    remove: 'REVOKE congelator_runtime FROM congelator_catalog_maintainer',
  },
  {
    description: 'delegation rights for an individual operator',
    install: `
      CREATE ROLE catalog_fixture_delegator LOGIN;
      GRANT congelator_catalog_maintainer TO catalog_fixture_delegator WITH ADMIN TRUE;
    `,
    member: 'catalog_fixture_delegator', role: 'congelator_catalog_maintainer',
    remove: 'DROP ROLE catalog_fixture_delegator',
  },
])('rejects catalog role reprovisioning with $description and preserves the existing grants', async ({ install, member, role, remove }) => {
  const sql = await readFile(new URL('../../../infrastructure/postgres/catalog-maintainer-role.sql', import.meta.url), 'utf8');
  await bootstrap.query(install);
  try {
    try {
      await expect(bootstrap.query(sql)).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('memberships') });
    } finally { await bootstrap.query('ROLLBACK'); }
    expect((await bootstrap.query('SELECT pg_has_role($1::name, $2::name, $3) AS is_member', [member, role, 'MEMBER'])).rows)
      .toEqual([{ is_member: true }]);
  } finally {
    await bootstrap.query(remove);
  }
  await asActor(users[0].id, async (client) => {
    await expect(client.query('SET ROLE congelator_catalog_maintainer')).rejects.toMatchObject({ code: '42501' });
  }, 'ROLLBACK');
});

it('rejects a global link waiting behind household membership revocation', async () => {
  const home = await create('Global link revocation');
  await addMember(home.id);
  const { rows: [{ id }] } = await bootstrap.query<{ id: string }>(
    'SELECT app.create_global_product($1, NULL, NULL, $2) AS id', ['Race product', 'Synthetic source'],
  );
  const abort = new AbortController();
  let linking: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT app.end_household_membership($1, $2) AS result', [home.id, users[1].id])).rows)
        .toEqual([{ result: 'ended' }]);
      linking = request(`/${home.id}/global-products/${id}/link`, memberCookie, {}, origin, abort.signal);
      void linking.catch(() => undefined);
      await waitForBlockedQuery(pid, 'SELECT app.link_global_product($1, $2, $3) AS result');
    });
    expect((await linking)?.status).toBe(404);
    expect(await (await request(`/${home.id}/products`, ownerCookie)).json()).toEqual([]);
  } finally { abort.abort(); }
});

it('links to the canonical reference after a concurrent global merge', async () => {
  const home = await create('Concurrent global merge');
  const { rows: [{ first, second }] } = await bootstrap.query<{ first: string; second: string }>(`
    SELECT app.create_global_product('Race first', NULL, NULL, 'Fixture') AS first,
      app.create_global_product('Race second', NULL, NULL, 'Fixture') AS second
  `);
  const abort = new AbortController();
  let linking: Promise<Response> | undefined;
  await bootstrap.query('BEGIN');
  try {
    const { rows: [{ pid }] } = await bootstrap.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    expect((await bootstrap.query('SELECT app.merge_global_products($1, $2, $3) AS done', [first, second, 'Fixture merge'])).rows)
      .toEqual([{ done: true }]);
    linking = request(`/${home.id}/global-products/${first}/link`, ownerCookie, {}, origin, abort.signal);
    void linking.catch(() => undefined);
    await waitForBlockedQuery(pid, 'SELECT app.link_global_product($1, $2, $3) AS result');
    await bootstrap.query('COMMIT');
    const response = await linking;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ name: 'Race second', globalProductId: second });
  } finally {
    await bootstrap.query('ROLLBACK');
    abort.abort();
  }
});

it('splits known stock atomically, retains its history and permits independent use', async () => {
  const { home, freezer, locationId, path, stock, selection, product } = await stockForChanges({ kind: 'ESTIMATED', value: '1', unit: 'kg' });
  const command = { ...selection, commandId: crypto.randomUUID(), quantities: ['0.25', '0.75'] };
  const other = { ...command, commandId: crypto.randomUUID() };
  expect((await request(`${path}/split`, outsiderCookie, command)).status).toBe(404);
  expect((await request(`${path}/split`, ownerCookie, { ...command, quantities: ['0.2', '0.7'] })).status).toBe(409);
  const responses = await Promise.all([request(`${path}/split`, ownerCookie, command), request(`${path}/split`, ownerCookie, other)]);
  expect(responses.map((response) => response.status).sort()).toEqual([204, 404]);
  const successful = responses[0].status === 204 ? command : other;
  expect((await request(`${path}/split`, ownerCookie, successful)).status).toBe(204);
  const entries = await (await request(path, ownerCookie)).json() as Array<{ positionId: string; individualContainer: boolean; quantity: { value: string; kind: string } }>;
  expect(entries).toHaveLength(2);
  expect(entries.every((entry) => entry.individualContainer && entry.quantity.kind === 'ESTIMATED')).toBe(true);
  expect(entries.map((entry) => entry.quantity.value).sort()).toEqual(['0.25', '0.75']);
  expect(await (await request(`${path}/totals`, ownerCookie)).json()).toEqual([{ productId: product.id, hasUnknown: false,
    quantities: [{ kind: 'ESTIMATED', value: '1000', unit: 'g' }] }]);
  const picked = entries.find((entry) => entry.quantity.value === '0.25');
  expect(picked).toBeDefined();
  expect((await request(`${path}/changes`, ownerCookie, { commandId: crypto.randomUUID(), positionId: picked!.positionId,
    sourceFreezerId: freezer.id, sourceLocationId: locationId, operation: 'CONSUME', amount: { kind: 'ALL' } })).status).toBe(204);
  expect((await (await request(path, ownerCookie)).json())).toHaveLength(1);
  const history = await bootstrap.query('SELECT operation FROM app.stock_movement WHERE household_id = $1 AND lot_id = $2 ORDER BY id', [home.id, stock.lotId]);
  expect(history.rows.map((row) => row.operation)).toEqual(['ADD', 'SPLIT', 'CONSUME']);
});

it('refuses to split an unknown quantity', async () => {
  const { path, selection } = await stockForChanges({ kind: 'UNKNOWN' });
  expect((await request(`${path}/split`, ownerCookie, { ...selection, commandId: crypto.randomUUID(), quantities: ['1', '1'] })).status).toBe(409);
});

it('corrects observed stock with version checks and retains attributable history', async () => {
  const { home, path, stock, selection, product } = await stockForChanges({ kind: 'UNKNOWN' });
  await addMember(home.id);
  expect((await request(`${path}/history`, outsiderCookie)).status).toBe(404);
  const initial = await (await request(path, ownerCookie)).json() as Array<{ positionId: string; version: number }>;
  expect(initial[0].version).toBe(1);
  const first = { positionId: stock.positionId, expectedVersion: initial[0].version, commandId: crypto.randomUUID(),
    quantity: { kind: 'ESTIMATED', value: '1.500', unit: 'kg' } };
  expect((await request(`${path}/corrections`, outsiderCookie, first)).status).toBe(404);
  expect((await request(`${path}/corrections`, memberCookie, first)).status).toBe(204);
  expect((await request(`${path}/corrections`, memberCookie, { ...first, quantity: { ...first.quantity, value: '1.5' } })).status).toBe(204);
  expect((await request(`${path}/corrections`, memberCookie, { ...first, quantity: { ...first.quantity, value: '2' } })).status).toBe(409);
  const after = await (await request(path, ownerCookie)).json() as Array<{ version: number; quantity: unknown }>;
  expect(after[0]).toEqual(expect.objectContaining({ version: 2, quantity: { kind: 'ESTIMATED', value: '1.5', unit: 'kg' } }));
  const concurrent = { positionId: stock.positionId, expectedVersion: 2, quantity: { kind: 'EXACT', value: '1', unit: 'kg' } };
  const [a, b] = await Promise.all([
    request(`${path}/corrections`, ownerCookie, { ...concurrent, commandId: crypto.randomUUID() }),
    request(`${path}/corrections`, ownerCookie, { ...concurrent, quantity: { kind: 'EXACT', value: '0.5', unit: 'kg' }, commandId: crypto.randomUUID() }),
  ]);
  expect([a.status, b.status].sort()).toEqual([204, 409]);
  const winnerValue = a.status === 204 ? '1' : '0.5';
  const resulting = await (await request(path, ownerCookie)).json() as Array<{ quantity: unknown }>;
  expect(resulting[0].quantity).toEqual({ kind: 'EXACT', value: winnerValue, unit: 'kg' });
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{
    operation: string; actorId: string; productId: string; before: { quantity: unknown } | null; after: { quantity: unknown } | null;
  }>;
  expect(history).toHaveLength(3);
  expect(history.map((item) => item.operation)).toEqual(['CORRECT', 'CORRECT', 'ADD']);
  expect(history[0].after?.quantity).toEqual({ kind: 'EXACT', value: winnerValue, unit: 'kg' });
  expect(history[1]).toEqual(expect.objectContaining({ actorId: users[1].id, productId: product.id,
    before: expect.objectContaining({ quantity: { kind: 'UNKNOWN' } }),
    after: expect.objectContaining({ quantity: { kind: 'ESTIMATED', value: '1.5', unit: 'kg' } }) }));
  expect(history[2].after).toEqual(expect.objectContaining({ quantity: { kind: 'UNKNOWN' }, locationId: selection.sourceLocationId }));
  await expect(runtime.query('UPDATE app.stock_movement SET details = details')).rejects.toMatchObject({ code: '42501' });
});

it('rechecks membership after a correction or history read waits for revocation', async () => {
  const { home, path, stock } = await stockForChanges({ kind: 'EXACT', value: '2', unit: 'piece' });
  await addMember(home.id);
  const correction = { positionId: stock.positionId, expectedVersion: 1, commandId: crypto.randomUUID(),
    quantity: { kind: 'EXACT', value: '1', unit: 'piece' } };
  const abort = new AbortController();
  let writing: Promise<Response> | undefined;
  let reading: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT app.end_household_membership($1, $2) AS result', [home.id, users[1].id])).rows)
        .toEqual([{ result: 'ended' }]);
      writing = request(`${path}/corrections`, memberCookie, correction, origin, abort.signal);
      reading = request(`${path}/history`, memberCookie, undefined, origin, abort.signal);
      void writing.catch(() => undefined);
      void reading.catch(() => undefined);
      await waitForBlockedQuery(pid, 'SELECT app.correct_stock($1, $2, $3::jsonb, $4::jsonb) AS result');
      await waitForBlockedQuery(pid, 'SELECT app.list_stock_history($1) AS result');
    });
    expect((await writing)?.status).toBe(404);
    expect((await reading)?.status).toBe(404);
  } finally { abort.abort(); }
  expect((await (await request(`${path}/history`, ownerCookie)).json())).toHaveLength(1);
});

it('withdraws a fraction of the original amount after correcting its unit', async () => {
  const { path, stock, selection } = await stockForChanges({ kind: 'EXACT', value: '1', unit: 'kg' });
  expect((await request(`${path}/corrections`, ownerCookie, { positionId: stock.positionId, expectedVersion: 1,
    commandId: crypto.randomUUID(), quantity: { kind: 'EXACT', value: '900', unit: 'g' } })).status).toBe(204);
  expect((await request(`${path}/changes`, ownerCookie, { ...selection, commandId: crypto.randomUUID(), operation: 'CONSUME',
    amount: { kind: 'FRACTION', basis: 'INITIAL', numerator: 1, denominator: 2 } })).status).toBe(204);
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({ quantity: { kind: 'EXACT', value: '400', unit: 'g' } })]);
});

it('orders movements by actual application time when an older transaction writes later', async () => {
  const { home, path, stock, selection, freezer, locationId } = await stockForChanges({ kind: 'EXACT', value: '2', unit: 'piece' });
  await asActor(users[0].id, async (client) => {
    await client.query('SELECT now()');
    const correction = { positionId: stock.positionId, expectedVersion: 1, commandId: crypto.randomUUID(),
      quantity: { kind: 'EXACT', value: '3', unit: 'piece' } };
    expect((await request(`${path}/corrections`, ownerCookie, correction)).status).toBe(204);
    const change = { ...selection, operation: 'CONSUME', amount: { kind: 'MEASURED', value: '1', unit: 'piece' } };
    const after = { freezerId: freezer.id, locationId, quantity: { kind: 'EXACT', value: '2', unit: 'piece' } };
    expect((await client.query(changeStockSql, [home.id, crypto.randomUUID(), change, after])).rows).toEqual([{ result: { status: 'applied' } }]);
  });
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ operation: string }>;
  expect(history.map((entry) => entry.operation)).toEqual(['CONSUME', 'CORRECT', 'ADD']);
});

it('compensates a withdrawal once, including for another member, and preserves both movements', async () => {
  const { home, path, stock, selection } = await stockForChanges({ kind: 'EXACT', value: '2', unit: 'piece' });
  await addMember(home.id);
  expect((await request(`${path}/changes`, ownerCookie, { ...selection, commandId: crypto.randomUUID(),
    operation: 'CONSUME', amount: { kind: 'MEASURED', value: '1', unit: 'piece' } })).status).toBe(204);
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string; operation: string }>;
  const movement = history.find((entry) => entry.operation === 'CONSUME');
  expect(movement).toBeDefined();
  const command = { commandId: crypto.randomUUID(), movementId: movement!.id };
  expect((await request(`${path}/undo`, outsiderCookie, command)).status).toBe(404);
  expect((await request(`${path}/undo`, memberCookie, command)).status).toBe(204);
  expect((await request(`${path}/undo`, memberCookie, command)).status).toBe(204);
  expect((await request(`${path}/undo`, memberCookie, { ...command, commandId: crypto.randomUUID() })).status).toBe(409);
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({ positionId: stock.positionId,
    quantity: { kind: 'EXACT', value: '2', unit: 'piece' } })]);
  const result = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string; operation: string; reverseOf: string | null; actorId: string }>;
  expect(result.filter((entry) => entry.reverseOf === movement!.id)).toEqual([
    expect.objectContaining({ operation: 'UNDO', actorId: users[1].id }),
  ]);
  expect(result.some((entry) => entry.id === movement!.id && entry.operation === 'CONSUME')).toBe(true);
});

it('rejects compensation when later changes return stock to the same apparent state', async () => {
  const { path, selection } = await stockForChanges({ kind: 'EXACT', value: '3', unit: 'piece' });
  const change = { ...selection, commandId: crypto.randomUUID(), operation: 'CONSUME',
    amount: { kind: 'MEASURED', value: '1', unit: 'piece' } };
  expect((await request(`${path}/changes`, ownerCookie, change)).status).toBe(204);
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string; operation: string }>;
  const target = history.find((entry) => entry.operation === 'CONSUME')!;
  const current = await (await request(path, ownerCookie)).json() as Array<{ positionId: string; version: number }>;
  expect((await request(`${path}/corrections`, ownerCookie, { commandId: crypto.randomUUID(), positionId: current[0].positionId,
    expectedVersion: current[0].version, quantity: { kind: 'EXACT', value: '1', unit: 'piece' } })).status).toBe(204);
  const next = await (await request(path, ownerCookie)).json() as Array<{ positionId: string; version: number }>;
  expect((await request(`${path}/corrections`, ownerCookie, { commandId: crypto.randomUUID(), positionId: next[0].positionId,
    expectedVersion: next[0].version, quantity: { kind: 'EXACT', value: '2', unit: 'piece' } })).status).toBe(204);
  expect((await request(`${path}/undo`, ownerCookie, { commandId: crypto.randomUUID(), movementId: target.id })).status).toBe(409);
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({ quantity: { kind: 'EXACT', value: '2', unit: 'piece' } })]);
});

it('undoes an unmeasured partial withdrawal without inventing a quantity', async () => {
  const { path, selection } = await stockForChanges({ kind: 'UNKNOWN' });
  expect((await request(`${path}/changes`, ownerCookie, { ...selection, commandId: crypto.randomUUID(),
    operation: 'CONSUME', amount: { kind: 'UNMEASURED' } })).status).toBe(204);
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string; operation: string }>;
  const target = history.find((entry) => entry.operation === 'CONSUME')!;
  expect((await request(`${path}/undo`, ownerCookie, { commandId: crypto.randomUUID(), movementId: target.id })).status).toBe(204);
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({ quantity: { kind: 'UNKNOWN' } })]);
});

it('undoes a split atomically without changing the total or losing the source equivalence', async () => {
  const { path, stock, selection } = await stockForChanges({ kind: 'EXACT', value: '2', unit: 'packet' });
  const rule = { fromUnit: 'packet', toUnit: 'g', value: '250' };
  expect((await request(`${path}/equivalences/POSITION/${stock.positionId}`, ownerCookie, rule, origin, undefined, 'PUT')).status).toBe(204);
  expect((await request(`${path}/split`, ownerCookie, { ...selection, commandId: crypto.randomUUID(), quantities: ['1', '1'] })).status).toBe(204);
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string; operation: string }>;
  const split = history.find((entry) => entry.operation === 'SPLIT')!;
  expect((await request(`${path}/undo`, ownerCookie, { movementId: split.id, commandId: crypto.randomUUID() })).status).toBe(204);
  const active = await (await request(path, ownerCookie)).json();
  expect(active).toEqual([expect.objectContaining({ positionId: stock.positionId, individualContainer: false,
    quantity: { kind: 'EXACT', value: '2', unit: 'packet' } })]);
  expect(await (await request(`${path}/equivalences`, ownerCookie)).json()).toContainEqual({ scope: 'POSITION', targetId: stock.positionId, rule });
  const after = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ reverseOf: string | null; removedChildren: unknown[] }>;
  expect(after.find((entry) => entry.reverseOf === split.id)?.removedChildren).toHaveLength(2);
});

it('enforces the 30-day window and serializes simultaneous undo commands', async () => {
  const { home, path, stock } = await stockForChanges({ kind: 'EXACT', value: '2', unit: 'piece' });
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string }>;
  const movementId = history[0].id;
  await bootstrap.query("UPDATE app.stock_movement SET occurred_at = clock_timestamp() - interval '30 days 1 second' WHERE household_id = $1 AND id = $2", [home.id, movementId]);
  expect((await request(`${path}/undo`, ownerCookie, { movementId, commandId: crypto.randomUUID() })).status).toBe(409);
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({ positionId: stock.positionId })]);
  await bootstrap.query("UPDATE app.stock_movement SET occurred_at = clock_timestamp() - interval '29 days' WHERE household_id = $1 AND id = $2", [home.id, movementId]);
  const [a, b] = await Promise.all([
    request(`${path}/undo`, ownerCookie, { movementId, commandId: crypto.randomUUID() }),
    request(`${path}/undo`, ownerCookie, { movementId, commandId: crypto.randomUUID() }),
  ]);
  expect([a.status, b.status].sort()).toEqual([204, 409]);
  expect(await (await request(path, ownerCookie)).json()).toEqual([]);
});

it('rechecks membership after an undo waits for concurrent revocation', async () => {
  const { home, path } = await stockForChanges({ kind: 'EXACT', value: '1', unit: 'piece' });
  await addMember(home.id);
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string }>;
  const command = { movementId: history[0].id, commandId: crypto.randomUUID() };
  const abort = new AbortController();
  let pending: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT app.end_household_membership($1, $2) AS result', [home.id, users[1].id])).rows)
        .toEqual([{ result: 'ended' }]);
      pending = request(`${path}/undo`, memberCookie, command, origin, abort.signal);
      void pending.catch(() => undefined);
      await waitForBlockedQuery(pid, 'SELECT app.undo_stock($1, $2, $3, $4::jsonb) AS result');
    });
    expect((await pending)?.status).toBe(404);
  } finally { abort.abort(); }
  expect(await (await request(path, ownerCookie)).json()).toHaveLength(1);
});

it('restores a fully withdrawn position with its initial quantity and private equivalence', async () => {
  const { path, stock, selection } = await stockForChanges({ kind: 'ESTIMATED', value: '2', unit: 'packet' });
  const rule = { fromUnit: 'packet', toUnit: 'g', value: '250' };
  expect((await request(`${path}/equivalences/POSITION/${stock.positionId}`, ownerCookie, rule, origin, undefined, 'PUT')).status).toBe(204);
  expect((await request(`${path}/changes`, ownerCookie, { ...selection, commandId: crypto.randomUUID(),
    operation: 'THAW', amount: { kind: 'ALL' } })).status).toBe(204);
  expect(await (await request(path, ownerCookie)).json()).toEqual([]);
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string; operation: string }>;
  const thaw = history.find((entry) => entry.operation === 'THAW')!;
  expect((await request(`${path}/undo`, ownerCookie, { movementId: thaw.id, commandId: crypto.randomUUID() })).status).toBe(204);
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({ positionId: stock.positionId,
    quantity: { kind: 'ESTIMATED', value: '2', unit: 'packet' } })]);
  expect(await (await request(`${path}/equivalences`, ownerCookie)).json()).toContainEqual({ scope: 'POSITION', targetId: stock.positionId, rule });
  expect((await request(`${path}/changes`, ownerCookie, { ...selection, commandId: crypto.randomUUID(), operation: 'CONSUME',
    amount: { kind: 'FRACTION', basis: 'INITIAL', numerator: 1, denominator: 2 } })).status).toBe(204);
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({ quantity: { kind: 'ESTIMATED', value: '1', unit: 'packet' } })]);
});

it('records an explicit correction for missing stock after the undo window without duplicating it', async () => {
  const { home, path, stock, selection, freezer, locationId, product } = await stockForChanges({ kind: 'EXACT', value: '2', unit: 'piece' });
  expect((await request(`${path}/changes`, ownerCookie, { ...selection, commandId: crypto.randomUUID(), operation: 'CONSUME', amount: { kind: 'ALL' } })).status).toBe(204);
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string; operation: string; lotVersion: number; positionPresent: boolean }>;
  const removal = history.find((entry) => entry.operation === 'CONSUME')!;
  expect(removal.positionPresent).toBe(false);
  await bootstrap.query("UPDATE app.stock_movement SET occurred_at = clock_timestamp() - interval '31 days' WHERE household_id = $1 AND id = $2", [home.id, removal.id]);
  expect((await request(`${path}/undo`, ownerCookie, { commandId: crypto.randomUUID(), movementId: removal.id })).status).toBe(409);
  const input = { commandId: crypto.randomUUID(), movementId: removal.id, expectedVersion: removal.lotVersion,
    freezerId: freezer.id, locationId, individualContainer: true, quantity: { kind: 'ESTIMATED', value: '1.500', unit: 'kg' } };
  expect((await request(`${path}/reconcile-missing`, outsiderCookie, input)).status).toBe(404);
  expect((await request(`${path}/reconcile-missing`, ownerCookie, input)).status).toBe(204);
  expect((await request(`${path}/reconcile-missing`, ownerCookie, { ...input, quantity: { ...input.quantity, value: '1.5' } })).status).toBe(204);
  expect((await request(`${path}/reconcile-missing`, ownerCookie, { ...input, commandId: crypto.randomUUID() })).status).toBe(409);
  const active = await (await request(path, ownerCookie)).json() as Array<{ lotId: string; positionId: string; productId: string; individualContainer: boolean; quantity: unknown }>;
  expect(active).toHaveLength(1);
  expect(active[0]).toEqual(expect.objectContaining({ productId: product.id, individualContainer: true,
    quantity: { kind: 'ESTIMATED', value: '1.5', unit: 'kg' } }));
  expect(active[0].positionId).not.toBe(stock.positionId);
  expect(active[0].lotId).not.toBe(stock.lotId);
  const updated = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string; operation: string; reconciles: string | null; after: unknown }>;
  const correction = updated.find((entry) => entry.reconciles === removal.id)!;
  expect(correction.operation).toBe('CORRECT');
  expect((await request(`${path}/undo`, ownerCookie, { commandId: crypto.randomUUID(), movementId: correction.id })).status).toBe(204);
  expect(await (await request(path, ownerCookie)).json()).toEqual([]);
});

it('rejects an undo waiting behind a concurrent stock mutation without overwriting it', async () => {
  const { home, path, stock, selection, freezer, locationId } = await stockForChanges({ kind: 'EXACT', value: '3', unit: 'piece' });
  const consume = { ...selection, commandId: crypto.randomUUID(), operation: 'CONSUME',
    amount: { kind: 'MEASURED', value: '1', unit: 'piece' } };
  expect((await request(`${path}/changes`, ownerCookie, consume)).status).toBe(204);
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string; operation: string }>;
  const movementId = history.find((entry) => entry.operation === 'CONSUME')!.id;
  const otherChange = { ...selection, operation: 'CONSUME', amount: { kind: 'MEASURED', value: '1', unit: 'piece' } };
  const after = { freezerId: freezer.id, locationId, quantity: { kind: 'EXACT', value: '1', unit: 'piece' } };
  const abort = new AbortController();
  let waiting: Promise<Response> | undefined;
  try {
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query(changeStockSql, [home.id, crypto.randomUUID(), otherChange, after])).rows).toEqual([{ result: { status: 'applied' } }]);
      waiting = request(`${path}/undo`, ownerCookie, { commandId: crypto.randomUUID(), movementId }, origin, abort.signal);
      void waiting.catch(() => undefined);
      await waitForBlockedQuery(pid, 'SELECT app.undo_stock($1, $2, $3, $4::jsonb) AS result');
    });
    expect((await waiting)?.status).toBe(409);
  } finally { abort.abort(); }
  expect(await (await request(path, ownerCookie)).json()).toEqual([expect.objectContaining({ positionId: stock.positionId, quantity: after.quantity })]);
  const afterHistory = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ operation: string; reverseOf: string | null }>;
  expect(afterHistory.filter((entry) => entry.reverseOf === movementId)).toEqual([]);
  expect(afterHistory.filter((entry) => entry.operation === 'CONSUME')).toHaveLength(2);
});

it('keeps an integrated split, move, withdrawal and undo isolated and idempotent', async () => {
  const { home, path, product, freezer, selection } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'piece' });
  const other = await create('Inventory isolation gate', outsiderCookie);
  const targetLocation = await addLocation(home.id, freezer, 'Gate destination', freezer.rootLocationId);
  const split = { ...selection, commandId: crypto.randomUUID(), quantities: ['2', '2'] };
  const [first, retry] = await Promise.all([request(`${path}/split`, ownerCookie, split), request(`${path}/split`, ownerCookie, split)]);
  expect([first.status, retry.status]).toEqual([204, 204]);
  expect((await request(`${path}/split`, outsiderCookie, split)).status).toBe(404);
  const initial = await (await request(path, ownerCookie)).json() as Array<{ positionId: string; freezerId: string; locationId: string }>;
  expect(initial).toHaveLength(2);
  const selected = initial[0];
  const move = { commandId: crypto.randomUUID(), operation: 'MOVE', positionId: selected.positionId,
    sourceFreezerId: selected.freezerId, sourceLocationId: selected.locationId, freezerId: freezer.id, locationId: targetLocation };
  expect((await request(`/${other.id}/stock/changes`, outsiderCookie, move)).status).toBe(404);
  expect((await request(`${path}/changes`, ownerCookie, move)).status).toBe(204);
  const withdraw = { commandId: crypto.randomUUID(), operation: 'CONSUME', positionId: selected.positionId,
    sourceFreezerId: freezer.id, sourceLocationId: targetLocation, amount: { kind: 'MEASURED', value: '1', unit: 'piece' } };
  expect((await request(`${path}/changes`, ownerCookie, withdraw)).status).toBe(204);
  expect((await request(`${path}/changes`, ownerCookie, withdraw)).status).toBe(204);
  expect(await (await request(`${path}/totals`, ownerCookie)).json()).toEqual([{ productId: product.id, hasUnknown: false,
    quantities: [{ kind: 'EXACT', value: '3', unit: 'piece' }] }]);
  const history = await (await request(`${path}/history`, ownerCookie)).json() as Array<{ id: string; operation: string }>;
  const target = history.find((entry) => entry.operation === 'CONSUME')!;
  const undo = { commandId: crypto.randomUUID(), movementId: target.id };
  expect((await request(`/${other.id}/stock/undo`, outsiderCookie, undo)).status).toBe(404);
  expect((await request(`${path}/undo`, ownerCookie, undo)).status).toBe(204);
  expect((await request(`${path}/undo`, ownerCookie, undo)).status).toBe(204);
  expect(await (await request(`${path}/totals`, ownerCookie)).json()).toEqual([{ productId: product.id, hasUnknown: false,
    quantities: [{ kind: 'EXACT', value: '4', unit: 'piece' }] }]);
  expect(await (await request(`/${other.id}/stock`, outsiderCookie)).json()).toEqual([]);
});


it('restricts all assistant read projections to current household members', async () => {
  const reads = new PostgresAssistantInventory(runtime);
  const household = stockBeforeInv003.home.id;
  const actor = users[0].id;
  const outsider = users[2].id;
  expect(await reads.searchProducts(actor, household, '')).not.toBeNull();
  expect(await reads.list(actor, household)).not.toBeNull();
  expect(await reads.freezerStructure(actor, household)).not.toBeNull();
  expect(await reads.stockHistory(actor, household)).not.toBeNull();
  expect(await reads.searchProducts(outsider, household, '')).toBeNull();
  expect(await reads.list(outsider, household)).toBeNull();
  expect(await reads.freezerStructure(outsider, household)).toBeNull();
  expect(await reads.stockHistory(outsider, household)).toBeNull();
});


it('isolates assistant HTTP results and rejects a model-supplied foreign reference', async () => {
  const first = await create('Assistant first');
  const second = await create('Assistant second');
  await createFreezer(first.id, { name: 'Visible freezer', template: 'custom' });
  const foreign = await createFreezer(second.id, { name: 'Foreign freezer', template: 'custom' });
  let args: Record<string, string> = {};
  const sessionId = `assistant-http-${crypto.randomUUID()}`;
  await runtime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [sessionId, crypto.randomUUID(), users[0].id]);
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async () => users[0].id },
    resolveAssistantSession: async () => ({ actor: users[0].id, sessionId }),
    assistant: { async consult(message, read, session, signal) {
      const model = new ScriptedModel([[functionCall('structure_congelateurs', args, { callId: 'f' })]]);
      await createInventoryAssistant(model).consult(message, read, session, signal);
    } },
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const endpoint = `http://127.0.0.1:${address.port}/api/households/${first.id}/assistant/messages`;
  const conversationId = await new PostgresAssistantRecovery(runtime).generation(users[0].id, first.id, sessionId);
  assert(conversationId);
  const ask = () => fetch(endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'Structure', conversationId, requestId: crypto.randomUUID() }) });
  try {
    const response = await ask();
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('Visible freezer');
    expect(body).not.toContain('Foreign freezer');
    expect(body).not.toContain(foreign.id);
    args = { freezerId: foreign.id };
    const denied = await ask();
    expect(denied.status).not.toBe(200);
    expect(await denied.text()).not.toContain('Foreign freezer');
  } finally { await app.close(); }
});

it('rolls back a completed assistant turn if its session is revoked while the household lock is held', async () => {
  const home = await create('Assistant revocation while completing');
  const store = new PostgresAssistantConversations(runtime);
  const runId = crypto.randomUUID();
  const claim = await store.claim(users[0].id, home.id, runId);
  expect(claim.status).toBe('acquired');
  assert('conversationId' in claim && claim.conversationId);
  const sessionId = `assistant-test-${crypto.randomUUID()}`;
  await concurrentRuntime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt")
    VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [sessionId, crypto.randomUUID(), users[0].id]);
  await bootstrap.query('BEGIN');
  try {
    await bootstrap.query('SELECT app.lock_household_lifecycle($1)', [home.id]);
    const completion = store.complete({ actor: users[0].id, householdId: home.id, conversationId: claim.conversationId!,
      runId, userMessage: 'question', assistantMessage: 'private answer', items: [], sessionId });
    await expect.poll(async () => (await concurrentRuntime.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%complete_assistant_run%'`,
    )).rows[0]?.count, { timeout: 5000 }).not.toBe('0');
    await concurrentRuntime.query('DELETE FROM auth.session WHERE id = $1', [sessionId]);
    await bootstrap.query('COMMIT');
    expect(await completion).toBe(false);
    expect((await bootstrap.query('SELECT 1 FROM app.assistant_conversation_turn WHERE conversation_id = $1', [claim.conversationId])).rowCount).toBe(0);
  } finally { await bootstrap.query('ROLLBACK'); }
});

it('rejects an assistant HTTP response and rolls back its turn when its session is revoked during completion', async () => {
  const home = await create('Assistant HTTP revocation');
  const revokedId = `assistant-http-revoked-${crypto.randomUUID()}`;
  const otherId = `assistant-http-other-${crypto.randomUUID()}`;
  for (const id of [revokedId, otherId]) {
    await concurrentRuntime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt")
      VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [id, crypto.randomUUID(), users[0].id]);
  }
  let signalRead!: () => void;
  let continueAgent!: () => void;
  const readDone = new Promise<void>((resolve) => { signalRead = resolve; });
  const gate = new Promise<void>((resolve) => { continueAgent = resolve; });
  const resolveSession = async () => {
    const result = await concurrentRuntime.query('SELECT id FROM auth.session WHERE id = $1', [revokedId]);
    return result.rowCount ? { actor: users[0].id, sessionId: revokedId } : null;
  };
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async () => (await resolveSession())?.actor ?? null },
    resolveAssistantSession: resolveSession,
    assistant: { async consult(_message, read) { await read(); signalRead(); await gate; } },
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const endpoint = `http://127.0.0.1:${address.port}/api/households/${home.id}/assistant/messages`;
  const conversationId = await new PostgresAssistantRecovery(runtime).generation(users[0].id, home.id, revokedId);
  assert(conversationId);
  try {
    const pending = fetch(endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Mon stock', conversationId, requestId: crypto.randomUUID() }) });
    await readDone;
    await bootstrap.query('BEGIN');
    try {
      await bootstrap.query('SELECT app.lock_household_lifecycle($1)', [home.id]);
      continueAgent();
      await expect.poll(async () => (await concurrentRuntime.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%lock_assistant_action_scope%'`,
      )).rows[0]?.count, { timeout: 5000 }).not.toBe('0');
      await concurrentRuntime.query('DELETE FROM auth.session WHERE id = $1', [revokedId]);
      await bootstrap.query('COMMIT');
      const response = await pending;
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('stock de ce foyer');
      expect((await bootstrap.query(`SELECT t.sequence FROM app.assistant_conversation_turn t
        JOIN app.assistant_conversation c ON c.id = t.conversation_id WHERE c.household_id = $1`, [home.id])).rowCount).toBe(0);
      expect((await bootstrap.query('SELECT run_id FROM app.assistant_conversation WHERE household_id = $1', [home.id])).rows)
        .toEqual([{ run_id: null }]);
      expect((await concurrentRuntime.query('SELECT id FROM auth.session WHERE id = $1', [otherId])).rowCount).toBe(1);
    } finally { continueAgent(); await bootstrap.query('ROLLBACK'); }
  } finally { await app.close(); }
});

it('applies an explicit stock request and requires a separate confirmation for discard', async () => {
  await migrateHouseholds(migrationConnection);
  const { home, path } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const sessionId = `assistant-mutations-${crypto.randomUUID()}`;
  await runtime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt")
    VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [sessionId, crypto.randomUUID(), users[0].id]);
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async () => users[0].id },
    resolveAssistantSession: async () => ({ actor: users[0].id, sessionId }),
    assistant: { async consult() {} },
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const endpoint = `http://127.0.0.1:${address.port}/api/households/${home.id}/assistant/messages`;
  const conversationId = await new PostgresAssistantRecovery(runtime).generation(users[0].id, home.id, sessionId);
  assert(conversationId);
  const ask = (message: string) => fetch(endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ message, conversationId, requestId: crypto.randomUUID() }) });
  try {
    const consumed = await ask('Consomme 1 portion de soup');
    expect(consumed.status).toBe(200);
    expect((await consumed.json() as { message: string }).message).toContain('enregistrée');
    expect((await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>)[0]?.quantity.value).toBe('3');
    const proposal = await ask('Jette 1 portion de soup');
    expect(proposal.status).toBe(200);
    const message = (await proposal.json() as { message: string }).message;
    const id = /confirme ([0-9a-f-]{36})/u.exec(message)?.[1];
    expect(id).toBeTruthy();
    expect((await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>)[0]?.quantity.value).toBe('3');
    const confirmed = await ask(`confirme ${id}`);
    expect(confirmed.status).toBe(200);
    expect((await confirmed.json() as { message: string }).message).toContain('enregistrée');
    expect((await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>)[0]?.quantity.value).toBe('2');
    expect((await ask(`confirme ${id}`)).status).toBe(200);
    expect((await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>)[0]?.quantity.value).toBe('2');
    const declined = await ask('Jette 1 portion de soup');
    const declinedMessage = (await declined.json() as { message: string }).message;
    const declinedId = /confirme ([0-9a-f-]{36})/u.exec(declinedMessage)?.[1];
    expect(declinedId).toBeTruthy();
    const cancelled = await ask(`annule action ${declinedId}`);
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json() as { message: string }).message).toContain('annulée');
    expect((await ask(`confirme ${declinedId}`)).status).toBe(404);
    expect((await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>)[0]?.quantity.value).toBe('2');
    const sources = await bootstrap.query("SELECT source FROM app.stock_movement WHERE household_id = $1 AND operation IN ('CONSUME', 'DISCARD') ORDER BY occurred_at", [home.id]);
    expect(sources.rows).toEqual([{ source: 'ASSISTANT' }, { source: 'ASSISTANT' }]);
  } finally { await app.close(); }
});

it('replays only the unresolved part of an assistant clarification through HTTP', async () => {
  await migrateHouseholds(migrationConnection);
  const { home, product, freezer, locationId, path } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const otherLocation = await addLocation(home.id, freezer, 'Second drawer', freezer.rootLocationId);
  const second = await request(path, ownerCookie, { commandId: crypto.randomUUID(), productId: product.id,
    freezerId: freezer.id, locationId: otherLocation, quantity: { kind: 'EXACT', value: '4', unit: 'portion' } });
  expect(second.status).toBe(201);
  const berries = await request(`/${home.id}/products`, ownerCookie, { name: 'Fraises' });
  expect(berries.status).toBe(201);
  const sessionId = `assistant-clarify-${crypto.randomUUID()}`;
  await runtime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt")
    VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [sessionId, crypto.randomUUID(), users[0].id]);
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async () => users[0].id },
    resolveAssistantSession: async () => ({ actor: users[0].id, sessionId }),
    assistant: { async consult() {} },
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const endpoint = `http://127.0.0.1:${address.port}/api/households/${home.id}/assistant/messages`;
  const conversationId = await new PostgresAssistantRecovery(runtime).generation(users[0].id, home.id, sessionId);
  assert(conversationId);
  const ask = (message: string, requestId = crypto.randomUUID()) => fetch(endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ message, conversationId, requestId }) });
  try {
    const initialRequestId = crypto.randomUUID();
    const requestText = 'Ajoute 1 portion de fraises dans source puis consomme 1 portion de soup';
    const response = await ask(requestText, initialRequestId);
    expect(response.status).toBe(200);
    const initial = (await response.json() as { message: string }).message;
    expect(initial).toContain('Enregistré');
    const repeated = await ask(requestText, initialRequestId);
    expect(repeated.status).toBe(200);
    expect((await repeated.json() as { message: string }).message).toBe(initial);
    const clarificationId = /précise ([0-9a-f-]{36}) 2/u.exec(initial)?.[1];
    expect(clarificationId).toBeTruthy();
    const clarified = `précise ${clarificationId} 2 : consomme 1 portion de soup dans ${locationId}`;
    expect((await ask(clarified)).status).toBe(200);
    expect((await ask(clarified)).status).toBe(200);
    const { rows } = await bootstrap.query<{ operation: string }>(
      "SELECT operation FROM app.stock_movement WHERE household_id = $1 AND source = 'ASSISTANT' ORDER BY id", [home.id],
    );
    expect(rows).toEqual([{ operation: 'ADD' }, { operation: 'CONSUME' }]);
  } finally { await app.close(); }
});


it('requires confirmation before applying a model-proposed reformulation', async () => {
  await migrateHouseholds(migrationConnection);
  const { home, path } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const sessionId = `assistant-proposal-${crypto.randomUUID()}`;
  await runtime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt")
    VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [sessionId, crypto.randomUUID(), users[0].id]);
  const model = new ScriptedModel([[assistantMessage('Ajoute 1 portion de soup dans source')]]);
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async () => users[0].id },
    resolveAssistantSession: async () => ({ actor: users[0].id, sessionId }),
    assistant: createInventoryAssistant(model),
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const endpoint = `http://127.0.0.1:${address.port}/api/households/${home.id}/assistant/messages`;
  const conversationId = await new PostgresAssistantRecovery(runtime).generation(users[0].id, home.id, sessionId);
  assert(conversationId);
  const ask = (message: string) => fetch(endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ message, conversationId, requestId: crypto.randomUUID() }) });
  try {
    const proposal = await ask('Peux-tu ajouter 1 portion de soup dans source ?');
    expect(proposal.status).toBe(200);
    const message = (await proposal.json() as { message: string }).message;
    const id = /confirme ([0-9a-f-]{36})/u.exec(message)?.[1];
    expect(id).toBeTruthy();
    expect((await (await request(path, ownerCookie)).json() as unknown[])).toHaveLength(1);
    const confirmed = await ask(`confirme ${id}`);
    expect(confirmed.status).toBe(200);
    expect((await (await request(path, ownerCookie)).json() as unknown[])).toHaveLength(2);
    model.assertComplete();
  } finally { await app.close(); }
});

it('does not mutate stock when its conversation is deleted while the action waits for the household lock', async () => {
  await migrateHouseholds(migrationConnection);
  const { home, path } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const sessionId = `assistant-stale-run-${crypto.randomUUID()}`;
  await runtime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt")
    VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [sessionId, crypto.randomUUID(), users[0].id]);
  let calls = 0;
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: concurrentRuntime, origin, resolveActor: async () => users[0].id },
    resolveAssistantSession: async () => {
      calls += 1;
      if (calls === 2) { entered(); await gate; }
      return { actor: users[0].id, sessionId };
    },
    assistant: { async consult() {} },
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const endpoint = `http://127.0.0.1:${address.port}/api/households/${home.id}/assistant/messages`;
  const conversationId = await new PostgresAssistantRecovery(runtime).generation(users[0].id, home.id, sessionId);
  assert(conversationId);
  try {
    const pending = fetch(endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Consomme 1 portion de soup', conversationId, requestId: crypto.randomUUID() }) });
    await reached;
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT app.delete_assistant_conversation($1) AS deleted', [home.id])).rows)
        .toEqual([{ deleted: true }]);
      release();
      await waitForBlockedQuery(pid, 'SELECT app.lock_assistant_action_scope($1) AS authorized');
    });
    expect((await pending).status).toBe(404);
    expect((await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>)[0]?.quantity.value).toBe('4');
    expect((await bootstrap.query("SELECT 1 FROM app.stock_movement WHERE household_id = $1 AND source = 'ASSISTANT'", [home.id])).rowCount).toBe(0);
  } finally { release(); await app.close(); }
});

it('does not mutate stock when the signed-in session is revoked while the action waits for the household lock', async () => {
  await migrateHouseholds(migrationConnection);
  const { home, path } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const sessionId = `assistant-revoked-run-${crypto.randomUUID()}`;
  await runtime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt")
    VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [sessionId, crypto.randomUUID(), users[0].id]);
  let calls = 0;
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: concurrentRuntime, origin, resolveActor: async () => users[0].id },
    resolveAssistantSession: async () => {
      calls += 1;
      if (calls === 2) { entered(); await gate; }
      return { actor: users[0].id, sessionId };
    },
    assistant: { async consult() {} },
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const endpoint = `http://127.0.0.1:${address.port}/api/households/${home.id}/assistant/messages`;
  const conversationId = await new PostgresAssistantRecovery(runtime).generation(users[0].id, home.id, sessionId);
  assert(conversationId);
  try {
    const pending = fetch(endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Consomme 1 portion de soup', conversationId, requestId: crypto.randomUUID() }) });
    await reached;
    await asActor(users[0].id, async (client) => {
      const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect((await client.query('SELECT app.lock_assistant_action_scope($1) AS authorized', [home.id])).rows)
        .toEqual([{ authorized: true }]);
      release();
      await waitForBlockedQuery(pid, 'SELECT app.lock_assistant_action_scope($1) AS authorized');
      await bootstrap.query('DELETE FROM auth.session WHERE id = $1', [sessionId]);
    });
    expect((await pending).status).toBe(404);
    expect((await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>)[0]?.quantity.value).toBe('4');
    expect((await bootstrap.query("SELECT 1 FROM app.stock_movement WHERE household_id = $1 AND source = 'ASSISTANT'", [home.id])).rowCount).toBe(0);
  } finally { release(); await app.close(); }
});

it('replays a lost assistant HTTP response using the original request identity without duplicating stock', async () => {
  await migrateHouseholds(migrationConnection);
  const { home, path } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const sessionId = `assistant-recovery-http-${crypto.randomUUID()}`;
  await runtime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt")
    VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [sessionId, crypto.randomUUID(), users[0].id]);
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async () => users[0].id },
    resolveAssistantSession: async () => ({ actor: users[0].id, sessionId }),
    assistant: { async consult() {} },
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const root = `http://127.0.0.1:${address.port}/api/households/${home.id}/assistant`;
  const headers = { origin, 'content-type': 'application/json' };
  try {
    const generation = await fetch(`${root}/conversation`, { method: 'POST', headers });
    expect(generation.status).toBe(200);
    const { conversationId } = await generation.json() as { conversationId: string };
    const identity = { conversationId, requestId: crypto.randomUUID() };
    const message = 'Consomme 1 portion de soup';
    const ask = (text: string) => fetch(`${root}/messages`, { method: 'POST', headers,
      body: JSON.stringify({ ...identity, message: text }) });
    const first = await ask(message);
    expect(first.status).toBe(200);
    const expected = await first.json();
    const retry = await ask(message);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(expected);
    expect((await ask('Consomme 2 portions de soup')).status).toBe(409);
    const status = await fetch(`${root}/requests/${identity.requestId}?conversationId=${conversationId}`);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ status: 'completed', answer: (expected as { message: string }).message });
    const resumed = await fetch(`${root}/requests/resume`, { method: 'POST', headers, body: JSON.stringify(identity) });
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toEqual(expected);
    expect((await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>)[0]?.quantity.value).toBe('3');
    expect((await bootstrap.query("SELECT 1 FROM app.stock_movement WHERE household_id = $1 AND source = 'ASSISTANT'", [home.id])).rowCount).toBe(1);
    expect((await bootstrap.query('SELECT 1 FROM app.assistant_conversation_turn WHERE conversation_id = $1', [conversationId])).rowCount).toBe(1);
  } finally { await app.close(); }
});

it('retries a provider timeout using the same request without duplicating a turn', async () => {
  await migrateHouseholds(migrationConnection);
  const { home, path, selection } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const stockBefore = await (await request(path, ownerCookie)).json();
  const historyBefore = await (await request(`${path}/history`, ownerCookie)).json();
  const sessionId = `assistant-timeout-${crypto.randomUUID()}`;
  await runtime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt")
    VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [sessionId, crypto.randomUUID(), users[0].id]);
  const timeoutMessage = 'Synthetic provider timeout detail';
  const model = new ScriptedModel([
    modelError(new DOMException(timeoutMessage, 'TimeoutError')),
    [functionCall('consulter_stock', {}, { callId: 'retry-stock' })],
  ]);
  const logs: string[] = [];
  const traces: string[] = [];
  const collector = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    traces.push(Buffer.concat(chunks).toString('utf8'));
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  const tracePort = (collector.address() as AddressInfo).port;
  const tracing = requestTracing(`http://127.0.0.1:${tracePort}/v1/traces`);
  assert(tracing);
  const logger = operationalLogger({ write(line) { logs.push(line); } });
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async () => users[0].id },
    resolveAssistantSession: async () => ({ actor: users[0].id, sessionId }),
    assistant: createInventoryAssistant(model),
  }, { logger, ...tracing });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const root = `http://127.0.0.1:${address.port}/api/households/${home.id}/assistant`;
  const headers = { origin, 'content-type': 'application/json' };
  try {
    const generation = await fetch(`${root}/conversation`, { method: 'POST', headers });
    expect(generation.status).toBe(200);
    const { conversationId } = await generation.json() as { conversationId: string };
    const identity = { conversationId, requestId: crypto.randomUUID() };
    const privateMessage = 'Synthetic-private-assistant-message';
    const body = JSON.stringify({ ...identity, message: privateMessage });
    const ask = () => fetch(`${root}/messages`, { method: 'POST', headers, body });
    const failed = await ask();
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain(timeoutMessage);
    const status = await fetch(`${root}/requests/${identity.requestId}?conversationId=${conversationId}`);
    expect(await status.json()).toMatchObject({ status: 'pending' });
    expect(await (await request(path, ownerCookie)).json()).toEqual(stockBefore);
    expect(await (await request(`${path}/history`, ownerCookie)).json()).toEqual(historyBefore);

    expect((await request(`${path}/changes`, ownerCookie, {
      ...selection, commandId: crypto.randomUUID(), operation: 'CONSUME', amount: { kind: 'MEASURED', value: '1', unit: 'portion' },
    })).status).toBe(204);
    const retry = await ask();
    expect(retry.status).toBe(200);
    const answer = await retry.json();
    expect(answer).toEqual({ message: 'Voici le stock de ce foyer :\n- Soup — 3 portion — Source freezer › Source' });
    const replay = await ask();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(answer);
    expect(model.calls).toHaveLength(2);
    model.assertComplete();
    expect((await bootstrap.query(`SELECT operation, source FROM app.stock_movement
      WHERE household_id = $1 ORDER BY id`, [home.id])).rows).toEqual([
      { operation: 'ADD', source: 'MANUAL' }, { operation: 'CONSUME', source: 'MANUAL' },
    ]);
    expect((await bootstrap.query('SELECT 1 FROM app.assistant_conversation_turn WHERE conversation_id = $1', [conversationId])).rowCount).toBe(1);
    expect(logs.some((line) => JSON.parse(line).event === 'http.request')).toBe(true);
    expect(logs.join('')).not.toContain(privateMessage);
    expect(logs.join('')).not.toContain(timeoutMessage);
    expect(logs.join('')).not.toContain('Soup — 3 portion');
  } finally {
    await app.close();
    await new Promise<void>((resolve, reject) => collector.close((error) => error ? reject(error) : resolve()));
  }
  expect(traces.length).toBeGreaterThan(0);
  for (const secret of ['Synthetic-private-assistant-message', timeoutMessage, 'Soup — 3 portion']) {
    expect(traces.join('')).not.toContain(secret);
  }
});

async function openAssistantStreams(householdId: string, agent: AssistantPort) {
  const sessionId = `assistant-stream-${crypto.randomUUID()}`;
  const anotherSession = `assistant-stream-${crypto.randomUUID()}`;
  const outsiderSession = `assistant-stream-${crypto.randomUUID()}`;
  const actors = new Map([
    [sessionId, users[0].id], [anotherSession, users[0].id], [outsiderSession, users[2].id],
  ]);
  for (const [id, actor] of actors) {
    await runtime.query(`INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt")
      VALUES ($1, $2, $3, now() + interval '1 hour', now())`, [id, crypto.randomUUID(), actor]);
  }
  const resolveAssistantSession = async (headers: IncomingHttpHeaders) => {
    const id = headers['x-fixture-session'];
    const actor = typeof id === 'string' ? actors.get(id) : undefined;
    return typeof id === 'string' && actor ? { actor, sessionId: id } : null;
  };
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async (headers) => (await resolveAssistantSession(headers))?.actor ?? null },
    resolveAssistantSession,
    assistant: agent,
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const root = `http://127.0.0.1:${address.port}/api/households/${householdId}/assistant`;
  const headers = { origin, 'content-type': 'application/json', 'x-fixture-session': sessionId };
  const send = (path: string, body: unknown, overrides: Record<string, string> = {}) => fetch(root + path, {
    method: 'POST', headers: { ...headers, ...overrides }, body: JSON.stringify(body),
  });
  const generation = await send('/conversation', {});
  expect(generation.status).toBe(200);
  const { conversationId } = await generation.json() as { conversationId: string };
  const identity = (requestId: string = crypto.randomUUID()) => ({ conversationId, requestId });
  const start = (message: string, id = identity()) => send('/runs', { ...id, message });
  const get = (path: string, overrides: Record<string, string> = {}) => fetch(
    root + path,
    { headers: { 'x-fixture-session': sessionId, ...overrides }, signal: AbortSignal.timeout(8_000) },
  );
  const read = (requestId: string, events = false, overrides: Record<string, string> = {}) => get(
    `/runs/${requestId}${events ? '/events' : ''}?conversationId=${conversationId}`, overrides,
  );
  return { app, sessionId, anotherSession, outsiderSession, identity, start, read, send, get };
}

function parseAssistantFrames(text: string): AssistantRunEvent[] {
  return text.trim().split('\n\n').flatMap((frame) => {
    if (frame.startsWith(':')) return [];
    const [id, type, data] = frame.split('\n');
    const event = JSON.parse(data.slice('data: '.length)) as AssistantRunEvent;
    expect(id).toBe(`id: ${event.sequence}`);
    expect(type).toBe(`event: ${event.type}`);
    return [event];
  });
}

it('streams grounded output before completion and replays the original ordered run after disconnection', async () => {
  const { home } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const finish = Promise.withResolvers<void>();
  let consultations = 0;
  const api = await openAssistantStreams(home.id, { async consult(_message, read, _session, _signal, reportUsage) {
    consultations += 1;
    await read();
    await finish.promise;
    await reportUsage?.({ inputTokens: 7, outputTokens: 2 });
  } });
  try {
    const run = api.identity();
    expect((await api.read(run.requestId, true)).status).toBe(404);
    for (const response of await Promise.all([api.start('Mon stock ?', run), api.start('Mon stock ?', run)])) {
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ runId: run.requestId });
    }
    expect((await api.start('Une autre question', run)).status).toBe(409);
    expect((await api.read(run.requestId, true, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await api.read(run.requestId, false, { 'x-fixture-session': api.anotherSession })).status).toBe(404);
    expect((await api.read(run.requestId, true, { 'x-fixture-session': api.outsiderSession })).status).toBe(404);
    const stream = await api.read(run.requestId, true);
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    expect(stream.headers.get('cache-control')).toContain('no-store');
    assert(stream.body);
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let prefix = '';
    while (!prefix.includes('event: text.delta')) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      prefix += decoder.decode(value, { stream: true });
    }
    expect(prefix).not.toContain('event: completed');
    const second = await api.read(run.requestId, true);
    expect(second.status).toBe(200);
    expect((await api.read(run.requestId, true)).status).toBe(429);
    await reader.cancel();
    await second.body?.cancel();
    finish.resolve();
    const replay = await api.read(run.requestId, true);
    expect(replay.status).toBe(200);
    const events = parseAssistantFrames(await replay.text());
    expect(events.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(events.map(({ type }) => type)).toEqual(['tool.started', 'tool.completed', 'component', 'text.delta', 'usage', 'completed']);
    expect(events.at(-1)).toMatchObject({ payload: { message: expect.stringContaining('4 portion') } });
    expect(await (await api.read(run.requestId)).json()).toEqual({ status: 'completed', events });
    expect(await (await api.get('/messages')).json()).toEqual([
      { role: 'user', text: 'Mon stock ?' },
      { role: 'assistant', requestId: run.requestId, text: expect.stringContaining('4 portion') },
    ]);
    expect(consultations).toBe(1);
    expect((await bootstrap.query('SELECT 1 FROM app.assistant_conversation_turn WHERE conversation_id = $1',
      [run.conversationId])).rowCount).toBe(1);
  } finally { finish.resolve(); await api.app.close(); }
});

it('closes an open assistant stream if its session is revoked', async () => {
  const home = await create('Assistant streamed access revocation');
  const finish = Promise.withResolvers<void>();
  const api = await openAssistantStreams(home.id, { async consult() { await finish.promise; } });
  try {
    const run = api.identity();
    expect((await api.start('Mon stock ?', run)).status).toBe(202);
    const stream = await api.read(run.requestId, true);
    expect(stream.status).toBe(200);
    await bootstrap.query('DELETE FROM auth.session WHERE id = $1', [api.sessionId]);
    expect(await stream.text()).toBe('');
    expect((await api.read(run.requestId)).status).toBe(404);
  } finally { finish.resolve(); await api.app.close(); }
});

it('replays the same terminal error before the confirmation and completion created by explicit recovery', async () => {
  const { home, path } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const api = await openAssistantStreams(home.id, { async consult() { throw new Error('Expected deterministic recovery'); } });
  try {
    const identity = api.identity();
    const requestId = identity.requestId;
    const recovery = new PostgresAssistantRecovery(runtime);
    const message = 'Jette 1 portion de soup';
    const failed = { ...identity, actor: users[0].id, householdId: home.id, sessionId: api.sessionId,
      runId: crypto.randomUUID(), message };
    expect(await recovery.start(failed)).toMatchObject({ status: 'acquired' });
    await bootstrap.query('UPDATE app.assistant_request_journal SET stream_expires_at = clock_timestamp() WHERE request_id = $1', [requestId]);
    await bootstrap.query('UPDATE app.assistant_conversation SET lease_expires_at = clock_timestamp() WHERE id = $1', [identity.conversationId]);
    const first = parseAssistantFrames(await (await api.read(requestId, true)).text());
    expect(first).toEqual([{ version: 1, sequence: 1, type: 'error', payload: { code: 'interrupted' } }]);
    expect((await api.send('/requests/resume', identity, { 'x-fixture-session': api.anotherSession })).status).toBe(404);
    expect((await api.send('/messages', { ...identity, message })).status).toBe(409);
    expect((await api.send('/requests/resume', identity)).status).toBe(200);
    const replay = parseAssistantFrames(await (await api.read(requestId, true)).text());
    expect(replay.slice(0, first.length)).toEqual(first);
    expect(replay.map(({ type }) => type)).toEqual(['error', 'confirmation', 'text.delta', 'completed']);
    expect(replay.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4]);
    const confirmation = replay.find(({ type }) => type === 'confirmation');
    assert(confirmation?.type === 'confirmation');
    expect(await (await api.read(requestId)).json()).toEqual({ status: 'completed', events: replay });
    const decision = api.identity();
    expect((await api.send(`/actions/${confirmation.payload.actionId}/confirm`, decision)).status).toBe(202);
    expect(parseAssistantFrames(await (await api.read(decision.requestId, true)).text()).at(-1)?.type).toBe('completed');
    const stock = await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>;
    expect(stock[0]?.quantity.value).toBe('3');
  } finally { await api.app.close(); }
});

it.each([false, true])('fences an older session and preserves its conversation when a receipt commits: %s', async (commits) => {
  const { home, path } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const api = await openAssistantStreams(home.id, { async consult() { throw new Error('Expected deterministic action'); } });
  const recovery = new PostgresAssistantRecovery(runtime);
  const identity = api.identity();
  const active = { ...identity, actor: users[0].id, householdId: home.id, sessionId: api.sessionId,
    runId: crypto.randomUUID(), message: 'Consomme 1 portion de soup' };
  const context = { conversationId: active.conversationId, runId: active.runId, recovery: active,
    deadline: performance.now() + 60_000, signal: AbortSignal.timeout(60_000), streaming: true };
  const intents = [{ operation: 'CONSUME', product: 'soup', amount: { kind: 'EXACT', value: '1', unit: 'portion' } }] as const;
  const currentSession = { 'x-fixture-session': api.anotherSession };
  const discard = (headers = currentSession) => api.send('/requests/discard', identity, headers);
  const receiptStaged = Promise.withResolvers<number>();
  const commit = Promise.withResolvers<void>();
  const delayedPool = { async connect() {
    const client = await concurrentRuntime.connect();
    let receiptWritten = false;
    return {
      async query(statement: string, parameters?: unknown[]) {
        if (statement === 'COMMIT' && receiptWritten) {
          const { rows: [{ pid }] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          receiptStaged.resolve(pid);
          await commit.promise;
        }
        const result = await client.query(statement, parameters);
        if (statement.startsWith('SELECT app.record_assistant_recovery_receipt')) receiptWritten = result.rows[0]?.result === true;
        return result;
      },
      release: (error?: Error | boolean) => client.release(error),
    };
  } } as unknown as Pool;
  let mutation: Promise<string> | undefined;
  try {
    expect(await recovery.start(active)).toMatchObject({ status: 'acquired' });
    expect((await api.send('/requests/discard', identity)).status).toBe(404);
    expect((await discard({ 'x-fixture-session': api.outsiderSession })).status).toBe(404);
    const status = await api.get(`/requests/${active.requestId}?conversationId=${active.conversationId}`, currentSession);
    expect(await status.json()).toEqual({ status: 'session_replaced' });
    expect((await api.read(active.requestId, false, currentSession)).status).toBe(404);
    let discarded: Response;
    if (commits) {
      mutation = new PostgresAssistantMutations(delayedPool).perform(active.actor, active.householdId, active.sessionId, intents, context);
      const blocking = await Promise.race([receiptStaged.promise, mutation.then(() => { throw new Error('Receipt was not held before commit'); })]);
      const pendingDiscard = discard();
      await waitForBlockedQuery(blocking, 'SELECT app.lock_assistant_action_scope($1) AS result');
      commit.resolve();
      discarded = await pendingDiscard;
    } else {
      discarded = await discard();
    }
    expect(discarded.status).toBe(204);
    expect((await discard()).status).toBe(204);
    expect((await api.read(active.requestId)).status).toBe(404);
    expect((await api.start(active.message, identity)).status).toBe(404);
    // Exercise every retry entry point with the original attempt already expired.
    await bootstrap.query(`UPDATE app.assistant_conversation SET run_id = $1, lease_expires_at = clock_timestamp()
      WHERE id = $2`, [active.runId, active.conversationId]);
    expect((await api.send('/requests/resume', identity)).status).toBe(404);
    expect((await api.send('/requests/resume', identity, currentSession)).status).toBe(404);
    expect((await api.send('/messages', { ...identity, message: active.message })).status).toBe(404);
    expect((await api.send('/messages', { ...identity, message: active.message }, currentSession)).status).toBe(404);
    expect((await api.send('/runs', { ...identity, message: active.message }, currentSession)).status).toBe(404);
    await expect(runtime.query('SELECT app.claim_assistant_recovery($1, $2, $3, $4, NULL)',
      [active.householdId, active.conversationId, active.requestId, crypto.randomUUID()])).rejects.toMatchObject({ code: '42501' });
    await expect(new PostgresAssistantMutations(runtime).perform(active.actor, active.householdId, active.sessionId, intents, context))
      .rejects.toThrow();
    const transcript = await (await api.get('/messages', currentSession)).json();
    expect(transcript).toEqual(commits ? [
      { role: 'user', text: active.message },
      { role: 'assistant', text: await mutation, requestId: active.requestId },
    ] : []);
    expect(await (await api.send('/conversation', {}, currentSession)).json()).toEqual({ conversationId: active.conversationId });
    const stockBefore = await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>;
    expect(stockBefore[0]?.quantity.value).toBe(commits ? '3' : '4');
    const anotherRun = api.identity();
    expect((await api.send('/runs', { ...anotherRun, message: active.message }, currentSession)).status).toBe(202);
    expect(parseAssistantFrames(await (await api.read(anotherRun.requestId, true, currentSession)).text()).at(-1)?.type).toBe('completed');
    const stockAfter = await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>;
    expect(stockAfter[0]?.quantity.value).toBe(commits ? '2' : '3');
  } finally {
    commit.resolve();
    await mutation?.catch(() => undefined);
    await api.app.close();
  }
});

it('persists authoritative interactions, authenticates the action endpoints and sanitizes run errors', async () => {
  const { home, path, freezer, product } = await stockForChanges({ kind: 'EXACT', value: '4', unit: 'portion' });
  const api = await openAssistantStreams(home.id, { async consult() { throw new Error('private provider details'); } });
  const stock = async () => (await (await request(path, ownerCookie)).json() as Array<{ quantity: { value: string } }>)[0]?.quantity.value;
  const pending = async () => {
    const run = api.identity();
    expect((await api.start('Jette 1 portion de soup', run)).status).toBe(202);
    const events = parseAssistantFrames(await (await api.read(run.requestId, true)).text());
    expect(await (await api.read(run.requestId)).json()).toEqual({ status: 'completed', events });
    const confirmation = events.find(({ type }) => type === 'confirmation');
    assert(confirmation?.type === 'confirmation');
    expect(confirmation.payload.message).not.toContain(confirmation.payload.actionId);
    return confirmation.payload.actionId;
  };
  try {
    const actionId = await pending();
    expect(await stock()).toBe('4');
    const confirm = api.identity();
    expect((await api.send(`/actions/${actionId}/confirm`, confirm, { 'x-fixture-session': '' })).status).toBe(401);
    expect((await api.send(`/actions/${actionId}/confirm`, confirm, { origin: 'https://other.example.test' })).status).toBe(403);
    expect((await api.send(`/actions/${actionId}/confirm`, confirm, { 'x-fixture-session': api.outsiderSession })).status).toBe(404);
    expect((await api.send(`/actions/${actionId}/confirm`, { ...confirm, quantity: 100 })).status).toBe(400);
    expect((await api.send(`/actions/${actionId}/confirm`, confirm)).status).toBe(202);
    expect(parseAssistantFrames(await (await api.read(confirm.requestId, true)).text()).at(-1)?.type).toBe('completed');
    expect((await api.send(`/actions/${actionId}/confirm`, confirm)).status).toBe(202);
    expect(await stock()).toBe('3');

    const cancelledId = await pending();
    const cancel = api.identity();
    expect((await api.send(`/actions/${cancelledId}/cancel`, cancel)).status).toBe(202);
    expect(parseAssistantFrames(await (await api.read(cancel.requestId, true)).text()).at(-1)).toMatchObject({
      type: 'completed', payload: { message: expect.stringContaining('annulée') },
    });
    expect(await stock()).toBe('3');

    const otherLocation = await addLocation(home.id, freezer, 'Second drawer', freezer.rootLocationId);
    expect((await request(path, ownerCookie, { commandId: crypto.randomUUID(), productId: product.id,
      freezerId: freezer.id, locationId: otherLocation, quantity: { kind: 'EXACT', value: '4', unit: 'portion' } })).status).toBe(201);
    const ambiguous = api.identity();
    expect((await api.start('Consomme 1 portion de soup', ambiguous)).status).toBe(202);
    const saved = await (await api.read(ambiguous.requestId, true)).text();
    const clarification = parseAssistantFrames(saved).find(({ type }) => type === 'clarification');
    assert(clarification?.type === 'clarification' && clarification.payload.clarificationId);
    expect(clarification.payload.slots).toEqual([1]);
    expect(clarification.payload.message).not.toContain(clarification.payload.clarificationId);
    expect(await (await api.read(ambiguous.requestId)).json()).toMatchObject({
      status: 'completed', events: expect.arrayContaining([clarification]),
    });
    const dismiss = api.identity();
    expect((await api.send(`/actions/${clarification.payload.clarificationId}/cancel`, dismiss)).status).toBe(202);
    expect(parseAssistantFrames(await (await api.read(dismiss.requestId, true)).text()).at(-1)?.type).toBe('completed');

    const error = api.identity();
    expect((await api.start('Mon stock ?', error)).status).toBe(202);
    const result = await (await api.read(error.requestId, true)).text();
    expect(result).not.toContain('private provider details');
    expect(parseAssistantFrames(result)).toEqual([{ version: 1, sequence: 1, type: 'error', payload: { code: 'unavailable' } }]);
  } finally { await api.app.close(); }
});

it('confirms, rejects, edits and isolates household preferences with real PostgreSQL', async () => {
  const home = await create('Preferences isolation');
  const other = await create('Preferences other home');
  await bootstrap.query("INSERT INTO app.membership (household_id, user_id, role) VALUES ($1, $2, 'MEMBER')", [home.id, users[1].id]);
  const conversation = async (cookie: string) => {
    const response = await request(`/${home.id}/assistant/conversation`, cookie, {});
    expect(response.status).toBe(200);
    return (await response.json() as { conversationId: string }).conversationId;
  };
  const ownerConversation = await conversation(ownerCookie);
  const memberConversation = await conversation(memberCookie);
  const base = `/${home.id}/preferences`;
  const stage = async (cookie: string, conversationId: string, scope: string, value: string) => {
    const response = await request(`${base}/proposals`, cookie, { scope, value, conversationId });
    expect(response.status).toBe(201);
    return (await response.json() as { id: string }).id;
  };
  const decide = (cookie: string, conversationId: string, id: string, accepted: boolean) =>
    request(`${base}/proposals/${id}/decision`, cookie, { accepted, conversationId });
  const personal = await stage(ownerCookie, ownerConversation, 'PERSONAL', 'Tiroir supérieur');
  expect((await decide(ownerCookie, ownerConversation, personal, true)).status).toBe(200);
  const rejected = await stage(memberCookie, memberConversation, 'PERSONAL', 'Tiroir inférieur');
  expect((await decide(memberCookie, memberConversation, rejected, false)).status).toBe(200);
  expect((await decide(memberCookie, memberConversation, rejected, true)).status).toBe(404);
  const shared = await stage(ownerCookie, ownerConversation, 'HOUSEHOLD', 'Sac réutilisable');
  expect((await decide(ownerCookie, ownerConversation, shared, true)).status).toBe(200);
  expect((await request(`${base}/proposals`, memberCookie, { scope: 'HOUSEHOLD', value: 'Interdit', conversationId: memberConversation })).status).toBe(404);
  const ownerList = await request(base, ownerCookie);
  expect(await ownerList.json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: personal, provenance: 'DECLARED' }), expect.objectContaining({ id: shared, scope: 'HOUSEHOLD' }),
  ]));
  expect(await (await request(base, memberCookie)).json()).toEqual([expect.objectContaining({ id: shared })]);
  expect(await (await request(`/${other.id}/preferences`, ownerCookie)).json()).toEqual([]);
  expect((await request(base, outsiderCookie)).status).toBe(404);
  expect((await request(`${base}/${shared}`, memberCookie, { value: 'Interdit' }, origin, undefined, 'PATCH')).status).toBe(404);
  expect((await request(`${base}/${personal}`, ownerCookie, { value: 'Tiroir central' }, origin, undefined, 'PATCH')).status).toBe(200);
  expect((await request(`${base}/${shared}`, ownerCookie, undefined, origin, undefined, 'DELETE')).status).toBe(204);
  const memberPersonal = await stage(memberCookie, memberConversation, 'PERSONAL', 'Personnel');
  expect((await decide(memberCookie, memberConversation, memberPersonal, true)).status).toBe(200);
  expect(await (await request(base, ownerCookie)).json()).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: memberPersonal })]));
  await expect(runtime.query('SELECT * FROM app.preference')).rejects.toMatchObject({ code: '42501' });
  await expect(runtime.query("INSERT INTO app.preference (household_id, id, scope, kind, value, provenance) VALUES ($1, $2, 'HOUSEHOLD', 'HABIT', 'Forbidden', 'DECLARED')", [home.id, memberPersonal])).rejects.toMatchObject({ code: '42501' });
  await bootstrap.query('DELETE FROM app.membership WHERE household_id = $1 AND user_id = $2', [home.id, users[1].id]);
  expect((await request(base, memberCookie)).status).toBe(404);
  expect((await bootstrap.query('SELECT id FROM app.preference WHERE household_id = $1 AND id = $2', [home.id, memberPersonal])).rowCount).toBe(0);
});


it('rolls back and reapplies the preference migration', async () => {
  await using orm = await MikroORM.init({
    ...migrationConnection, user: 'congelator_migrator', dbName: 'congelator',
    entities: [], discovery: { warnWhenNoEntities: false }, extensions: [Migrator],
    migrations: { tableName: 'poc_migrations.household_migrations', migrationsList: [Migration20261201001700],
      disableForeignKeys: false, transactional: true, snapshot: false },
  });
  try {
    expect(await orm.migrator.down('Migration20261201001700')).toHaveLength(1);
    expect((await bootstrap.query("SELECT to_regclass('app.preference') AS preference")).rows[0].preference).toBeNull();
  } finally {
    expect(await migrateHouseholds(migrationConnection)).toHaveLength(1);
  }
  expect(await migrateHouseholds(migrationConnection)).toEqual([]);
});

it('proposes an inferred storage habit through the assistant and requires confirmation', async () => {
  const home = await create('Assistant preference inference');
  const other = await create('Assistant preference isolation');
  const sessionId = `assistant-preference-${crypto.randomUUID()}`;
  await runtime.query('INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, now() + interval \'1 hour\', now())', [sessionId, crypto.randomUUID(), users[0].id]);
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async () => users[0].id },
    resolveAssistantSession: async () => ({ actor: users[0].id, sessionId }),
    assistant: { async consult(message, read, session, signal) {
      const model = new ScriptedModel([[functionCall('proposer_habitude', { citation: message }, { callId: 'habit' })]]);
      await createInventoryAssistant(model).consult(message, read, session, signal);
    } },
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const recovery = new PostgresAssistantRecovery(runtime);
  const conversationId = await recovery.generation(users[0].id, home.id, sessionId);
  assert(conversationId);
  const endpoint = `http://127.0.0.1:${address.port}/api/households/${home.id}/assistant/messages`;
  const ask = (message: string) => fetch(endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ message, conversationId, requestId: crypto.randomUUID() }) });
  try {
    const proposed = await ask('Je range toujours les légumes dans le tiroir haut.');
    expect(proposed.status).toBe(200);
    const answer = await proposed.json() as { message: string };
    const id = /confirme ([0-9a-f-]{36})/iu.exec(answer.message)?.[1];
    assert(id);
    expect((await bootstrap.query('SELECT id FROM app.preference WHERE household_id = $1', [home.id])).rows).toEqual([]);
    const confirmed = await ask(`confirme ${id}`);
    expect(confirmed.status).toBe(200);
    expect((await confirmed.json() as { message: string }).message).toContain('enregistrée');
    expect((await bootstrap.query('SELECT scope, provenance, value FROM app.preference WHERE household_id = $1', [home.id])).rows)
      .toEqual([{ scope: 'PERSONAL', provenance: 'INFERRED', value: 'Je range toujours les légumes dans le tiroir haut.' }]);
    expect((await bootstrap.query('SELECT id FROM app.preference WHERE household_id = $1', [other.id])).rows).toEqual([]);
  } finally { await app.close(); }
});

it('reads a short manually confirmed storage habit as current assistant context', async () => {
  const home = await create('Manual storage habit context');
  const base = `/${home.id}`;
  const initialized = await request(`${base}/assistant/conversation`, ownerCookie, {});
  expect(initialized.status).toBe(200);
  const { conversationId } = await initialized.json() as { conversationId: string };
  const staged = await request(`${base}/preferences/proposals`, ownerCookie, { conversationId, scope: 'PERSONAL', value: 'Tiroir supérieur' });
  expect(staged.status).toBe(201);
  const { id } = await staged.json() as { id: string };
  expect((await request(`${base}/preferences/proposals/${id}/decision`, ownerCookie, { conversationId, accepted: true })).status).toBe(200);
  const excluded = await request(`${base}/preferences/proposals`, ownerCookie, { conversationId, scope: 'PERSONAL', value: 'Tiroir allergie' });
  expect(excluded.status).toBe(201);
  const excludedId = (await excluded.json() as { id: string }).id;
  expect((await request(`${base}/preferences/proposals/${excludedId}/decision`, ownerCookie, { conversationId, accepted: true })).status).toBe(200);
  const sensitive = await request(`${base}/preferences/proposals`, ownerCookie, { conversationId, scope: 'PERSONAL', value: 'Tiroir haut : les noix me causent un choc anaphylactique.' });
  expect(sensitive.status).toBe(201);
  const sensitiveId = (await sensitive.json() as { id: string }).id;
  expect((await request(`${base}/preferences/proposals/${sensitiveId}/decision`, ownerCookie, { conversationId, accepted: true })).status).toBe(200);
  const sentence = await request(`${base}/preferences/proposals`, ownerCookie, { conversationId, scope: 'PERSONAL', value: 'Je range les noix dans le tiroir haut après un choc anaphylactique.' });
  expect(sentence.status).toBe(201);
  const sentenceId = (await sentence.json() as { id: string }).id;
  expect((await request(`${base}/preferences/proposals/${sentenceId}/decision`, ownerCookie, { conversationId, accepted: true })).status).toBe(200);
  const sessionId = `assistant-manual-habit-${crypto.randomUUID()}`;
  await runtime.query('INSERT INTO auth.session (id, token, "userId", "expiresAt", "updatedAt") VALUES ($1, $2, $3, now() + interval \'1 hour\', now())', [sessionId, crypto.randomUUID(), users[0].id]);
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool: runtime, origin, resolveActor: async () => users[0].id },
    resolveAssistantSession: async () => ({ actor: users[0].id, sessionId }),
    assistant: { async consult(_message, read) { await read.storageHabits?.(); } },
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/households/${home.id}/assistant/messages`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Où est-ce que je range habituellement mes légumes ?', conversationId, requestId: crypto.randomUUID() }),
    });
    expect(response.status).toBe(200);
    const answer = (await response.json() as { message: string }).message;
    expect(answer).toContain('Tiroir supérieur');
    expect(answer).not.toContain('allergie');
    expect(answer).not.toContain('anaphylactique');
  } finally { await app.close(); }
});
