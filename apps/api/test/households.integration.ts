import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { hashPassword } from 'better-auth/crypto';
import { Client, Pool } from 'pg';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { migrateAuth } from '../database/migrate-auth.ts';
import { migrateHouseholds } from '../database/migrate-households.ts';
import type { HouseholdMembership } from '../src/households/application/households.js';

const origin = 'https://households.example.test';
const password = 'Synthetic-password-1!';
const users = [
  { id: 'opaque-owner', email: 'owner@example.test' },
  { id: 'opaque-member', email: 'member@example.test' },
];
let db: StartedPostgreSqlContainer | undefined;
let runtime: Pool;
let bootstrap: Client;
let processApi: ChildProcess;
let apiClosed: Promise<void>;
let baseUrl: string;
let ownerCookie: string;
let memberCookie: string;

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
        const address = /^Congelator API listening at (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1];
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
  expect(await migrateHouseholds({ ...endpoint, password: migratorPassword })).toHaveLength(1);
  expect(await migrateHouseholds({ ...endpoint, password: migratorPassword })).toEqual([]);
  bootstrap = new Client({
    ...endpoint, database: 'congelator', user: 'congelator_bootstrap', password: bootstrapPassword,
  });
  await bootstrap.connect();
  runtime = new Pool({
    ...endpoint, database: 'congelator', user: 'congelator_runtime', password: runtimePassword, max: 1,
  });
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
    await bootstrap?.end();
  } finally {
    await db?.stop({ remove: true, removeVolumes: true });
  }
});

function request(path: string, cookie?: string, body?: unknown, requestOrigin: string | null = origin) {
  return fetch(`${baseUrl}/api/households${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(cookie && { cookie }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(requestOrigin && { origin: requestOrigin }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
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

async function asActor(
  actor: string, use: (client: PoolClient) => Promise<void>, finish: 'COMMIT' | 'ROLLBACK' = 'COMMIT',
) {
  const client = await runtime.connect();
  let canReuse = false;
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_catalog.set_config('app.user_id', $1, true)", [actor]);
    await use(client);
    await client.query(finish);
    canReuse = true;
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
