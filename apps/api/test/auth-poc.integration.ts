import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { getMigrations } from 'better-auth/db/migration';
import express from 'express';
import { generate } from 'orval';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { migratePoc } from '../database/migrate.ts';
import { authOptions, createAuth, createAuthPocApp } from '../poc/auth-app.js';
import { inTenantTransaction } from '../poc/tenant-transaction.js';

const householdA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const householdB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const probe = 'SELECT note FROM app.tenant_probe ORDER BY id';
const sessionCookieName = '__Secure-better-auth.session_token';
const bootstrapPassword = randomBytes(24).toString('hex');
const migratorPassword = randomBytes(24).toString('hex');
const runtimePassword = randomBytes(24).toString('hex');
const authSecret = randomBytes(32).toString('hex');
const accounts = [
  { email: 'account-a@example.test', householdId: householdA, note: 'Household A' },
  { email: 'account-b@example.test', householdId: householdB, note: 'Household B' },
] as const;
const password = randomBytes(24).toString('hex');
const households = new Map<string, string>();
const expressApp = express();
const server = createServer(expressApp);
let postgres: StartedPostgreSqlContainer | undefined;
let pool: Pool;
let authPool: Pool;
let app: INestApplication;
let origin: string;

async function prepareAuthSchema(endpoint: { host: string; port: number }) {
  const bootstrap = new Client({
    ...endpoint, database: 'congelator', user: 'congelator_bootstrap', password: bootstrapPassword,
  });
  try {
    await bootstrap.connect();
    await bootstrap.query('CREATE SCHEMA auth AUTHORIZATION congelator_migrator');
  } finally {
    await bootstrap.end();
  }

  const migrator = new Pool({
    ...endpoint, database: 'congelator', user: 'congelator_migrator',
    password: migratorPassword, options: '-c search_path=auth',
  });
  try {
    const migration = await getMigrations(authOptions(migrator, origin, authSecret));
    await migration.runMigrations();
    await migrator.query('GRANT USAGE ON SCHEMA auth TO congelator_runtime');
    await migrator.query(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO congelator_runtime',
    );
  } finally {
    await migrator.end();
  }
}

beforeAll(async () => {
  postgres = await new PostgreSqlContainer('postgres:18.7-bookworm')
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
  const endpoint = { host: postgres.getHost(), port: postgres.getPort() };
  await migratePoc({ ...endpoint, password: migratorPassword });
  const runtime = {
    ...endpoint,
    database: 'congelator',
    user: 'congelator_runtime',
    password: runtimePassword,
    connectionTimeoutMillis: 5_000,
  };
  pool = new Pool({ ...runtime, max: 1 });
  authPool = new Pool({ ...runtime, options: '-c search_path=auth' });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await prepareAuthSchema(endpoint);

  const auth = createAuth(authPool, origin, authSecret);
  for (const account of accounts) {
    const { user } = await auth.api.signUpEmail({
      body: { name: account.note, email: account.email, password },
    });
    expect(typeof user.id).toBe('string');
    expect(user.id).not.toBe(account.email);
    households.set(user.id, account.householdId);
    await inTenantTransaction(pool, account.householdId, async (client) => {
      await client.query('INSERT INTO app.tenant_probe VALUES ($1, 1, $2)', [
        account.householdId, account.note,
      ]);
    });
  }
  expect(households.size).toBe(2);
  app = await createAuthPocApp(expressApp, auth, pool, households);
  await app.init();
});

afterAll(async () => {
  try {
    const results = await Promise.allSettled([
      server[Symbol.asyncDispose](), app?.close(), authPool?.end(), pool?.end(),
    ]);
    const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'Failed to close auth POC resources');
  } finally {
    await postgres?.stop({ remove: true, removeVolumes: true });
  }
});

it('clears tenant scope when the same physical connection commits and rolls back', async () => {
  const readPid = 'SELECT pg_backend_pid() AS pid, current_user AS role';
  const [outside] = (await pool.query(readPid)).rows;
  expect(outside.role).toBe('congelator_runtime');
  await inTenantTransaction(pool, householdA, async (client) => {
    expect((await client.query(readPid)).rows).toEqual([outside]);
    expect((await client.query(probe)).rows).toEqual([{ note: 'Household A' }]);
  });
  expect((await pool.query(probe)).rows).toEqual([]);
  await expect(inTenantTransaction(pool, householdB, async (client) => {
    expect((await client.query(readPid)).rows).toEqual([outside]);
    expect((await client.query(probe)).rows).toEqual([{ note: 'Household B' }]);
    await client.query('INSERT INTO app.tenant_probe VALUES ($1, 2, $2)', [householdB, 'Rolled back']);
    throw new Error('Abort the transaction');
  })).rejects.toThrow('Abort the transaction');
  expect((await pool.query(readPid)).rows).toEqual([outside]);
  expect((await pool.query(probe)).rows).toEqual([]);
  await inTenantTransaction(pool, householdB, async (client) => {
    expect((await client.query(probe)).rows).toEqual([{ note: 'Household B' }]);
  });
});

it('isolates overlapping tenant transactions waiting for one connection', async () => {
  const firstEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const readPid = 'SELECT pg_backend_pid() AS pid';
  const first = inTenantTransaction(pool, householdA, async (client) => {
    firstEntered.resolve();
    await releaseFirst.promise;
    return { backend: (await client.query(readPid)).rows, notes: (await client.query(probe)).rows };
  });
  await Promise.race([firstEntered.promise, first]);

  const second = inTenantTransaction(pool, householdB, async (client) => ({
    backend: (await client.query(readPid)).rows,
    notes: (await client.query(probe)).rows,
  }));
  const waiting = pool.waitingCount;
  releaseFirst.resolve();
  const [a, b] = await Promise.all([first, second]);

  expect(waiting).toBe(1);
  expect(a.backend).toHaveLength(1);
  expect(b.backend).toEqual(a.backend);
  expect(a.notes).toEqual([{ note: 'Household A' }]);
  expect(b.notes).toEqual([{ note: 'Household B' }]);
  expect((await pool.query(readPid)).rows).toEqual(a.backend);
  expect((await pool.query(probe)).rows).toEqual([]);
});

function signIn(email: string, requestOrigin: string) {
  return fetch(`${origin}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { origin: requestOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
}

async function sessionCookie(email: string) {
  const response = await signIn(email, origin);
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${sessionCookieName}=`));
  expect(cookie).toMatch(/; Secure(?:;|$)/i);
  expect(cookie).toMatch(/; HttpOnly(?:;|$)/i);
  expect(cookie).toMatch(/; SameSite=Lax(?:;|$)/i);
  await response.json();
  return cookie!.split(';', 1)[0];
}

it('rejects sign-in from an untrusted origin', async () => {
  const response = await signIn(accounts[0].email, 'https://other.example.test');
  expect(response.status).toBe(403);
  expect(response.headers.getSetCookie()).toEqual([]);
  await response.text();
});

it('authorizes each cookie session server-side when HTTP requests reuse the pool', async () => {
  const cookieA = await sessionCookie(accounts[0].email);
  const cookieB = await sessionCookie(accounts[1].email);
  const read = (household: string, cookie?: string) =>
    fetch(`${origin}/api/tenant-probe/${household}`, { headers: cookie ? { cookie } : {} });
  const session = await fetch(`${origin}/api/auth/get-session`, { headers: { cookie: cookieA } });
  expect(session.status).toBe(200);
  expect(await session.json()).toMatchObject({ user: { email: accounts[0].email } });

  for (const [household, cookie, note] of [
    [householdA, cookieA, 'Household A'],
    [householdB, cookieB, 'Household B'],
    [householdA, cookieA, 'Household A'],
  ]) {
    const response = await read(household, cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ householdId: household, notes: [note] });
  }
  const denied = await read(householdB, cookieA);
  expect(denied.status).toBe(403);
  await denied.text();
  const anonymous = await read(householdA);
  expect(anonymous.status).toBe(401);
  await anonymous.text();
  expect((await pool.query(probe)).rows).toEqual([]);

  const signOut = (requestOrigin: string) => fetch(`${origin}/api/auth/sign-out`, {
    method: 'POST',
    headers: { origin: requestOrigin, cookie: cookieA },
  });
  const deniedSignOut = await signOut('https://other.example.test');
  expect(deniedSignOut.status).toBe(403);
  await deniedSignOut.text();
  const stillAuthenticated = await read(householdA, cookieA);
  expect(stillAuthenticated.status).toBe(200);
  await stillAuthenticated.text();
  const allowedSignOut = await signOut(origin);
  expect(allowedSignOut.status).toBe(200);
  await allowedSignOut.text();
  const revoked = await read(householdA, cookieA);
  expect(revoked.status).toBe(401);
  await revoked.text();
});

it('generates and type-checks an independent Orval client from the Nest OpenAPI contract', async () => {
  const document = SwaggerModule.createDocument(app, new DocumentBuilder()
    .setTitle('Congelator auth POC')
    .addCookieAuth(sessionCookieName, undefined, 'poc-session').build());
  const operation = document.paths['/api/tenant-probe/{householdId}'].get;
  expect(operation?.security).toEqual([{ 'poc-session': [] }]);
  expect(operation?.parameters).toContainEqual(expect.objectContaining({
    name: 'householdId', in: 'path', required: true,
  }));
  expect(Object.keys(operation?.responses ?? {}).sort()).toEqual(['200', '401', '403']);

  const directory = await mkdtemp(join(tmpdir(), 'congelator-openapi-'));
  try {
    const specification = join(directory, 'openapi.json');
    const target = join(directory, 'client.ts');
    await writeFile(specification, JSON.stringify(document));
    await generate({ input: specification, output: { client: 'fetch', target } }, directory);
    expect(await readFile(target, 'utf8')).toContain('/api/tenant-probe/');
    const compiled = spawnSync(process.execPath, [
      fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
      '--ignoreConfig', '--noEmit', '--strict', '--skipLibCheck', '--target', 'ES2024', target,
    ], { encoding: 'utf8' });
    if (compiled.error) throw compiled.error;
    expect(compiled.status, compiled.stdout + compiled.stderr).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
