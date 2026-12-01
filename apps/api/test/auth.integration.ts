import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { hashPassword } from 'better-auth/crypto';
import { toNodeHandler } from 'better-auth/node';
import { Client, Pool } from 'pg';
import type { ClientConfig } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { migrateAuth } from '../database/migrate-auth.ts';
import { createApp } from '../src/app.js';
import type { AuthEmail } from '../src/auth/application/email-delivery.js';
import { createAuth } from '../src/auth/infrastructure/better-auth.js';

const origin = 'https://auth.example.test';
const password = 'Synthetic-password-1!';
const approvedEmails = ['alice', 'reset', 'oauth', 'expired', 'rate', 'race', 'reset-race', 'session-observer']
  .map((name) => `${name}@example.test`);
const google = { clientId: 'congelator-test-client', clientSecret: 'synthetic-oauth-secret' };
const messages: AuthEmail[] = [];
const http = globalThis.fetch;
let db: StartedPostgreSqlContainer | undefined;
let pool: Pool;
let app: INestApplication;
let local: string;
let migrationLogin: ClientConfig;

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
  migrationLogin = { ...endpoint, database: 'congelator', user: 'congelator_migrator', password: migratorPassword };
  const connection = { ...endpoint, migratorPassword, bootstrapPassword };
  expect(await migrateAuth(connection)).toHaveLength(1);
  expect(await migrateAuth(connection)).toEqual([]);
  pool = new Pool({ ...endpoint, database: 'congelator', user: 'congelator_runtime', password: runtimePassword });
  const auth = createAuth(pool, {
    origin, approvedEmails, google, secret: randomBytes(32).toString('hex'),
  }, { async send(message) { messages.push(message); } });
  app = await createApp({ logger: false, abortOnError: false }, {
    handler: toNodeHandler(auth), trustLoopbackProxy: false, close: () => pool.end(),
  });
  await app.listen(0, '127.0.0.1');
  local = await app.getUrl();
});

afterAll(async () => {
  try {
    if (app) await app.close();
    else await pool?.end();
  } finally {
    await db?.stop({ remove: true, removeVolumes: true });
  }
});

beforeEach(async () => {
  await pool.query('DELETE FROM auth."rateLimit"');
  messages.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function request(path: string, body?: object, headers?: Record<string, string>) {
  return http(`${local}/api/auth${path}`, {
    redirect: 'manual',
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? headers : { 'content-type': 'application/json', origin, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookies(response: Response) {
  return response.headers.getSetCookie().map((cookie) => cookie.split(';', 1)[0]).join('; ');
}

function redirectUrl(response: Response) {
  const location = response.headers.get('location');
  if (!location) throw new Error('Expected a redirect');
  return new URL(location, origin).href;
}

function signUp(email: string) {
  return request('/sign-up/email', { email, password, name: 'Synthetic account', callbackURL: '/' });
}

function signIn(email: string, pass = password) {
  return request('/sign-in/email', { email, password: pass });
}

async function message(kind: AuthEmail['kind'], email: string) {
  await expect.poll(() => messages.findLast(({ to, kind: type }) => to === email && kind === type)).toBeDefined();
  return new URL(messages.findLast(({ to, kind: type }) => to === email && kind === type)!.url);
}

async function verify(email: string) {
  const link = await message('verify-email', email);
  return request(link.pathname.replace('/api/auth', '') + link.search);
}

function requestReset(email: string) {
  return request('/request-password-reset', { email, redirectTo: '/reset-password' });
}

async function setInitialPassword(email: string) {
  expect((await requestReset(email)).status).toBe(200);
  const token = (await message('reset-password', email)).pathname.split('/').at(-1)!;
  expect((await request('/reset-password', { token, newPassword: password })).status).toBe(200);
  messages.length = 0;
}

async function register(email: string) {
  expect((await signUp(email)).status).toBe(200);
  const verified = await verify(email);
  expect(redirectUrl(verified)).toBe(`${origin}/`);
  expect(cookies(verified)).not.toContain('session_token');
  await setInitialPassword(email);
}

it('allows approved registration and requires verification before issuing a cookie-only session', async () => {
  const email = 'alice@example.test';
  expect((await signUp('unapproved@example.test')).status).toBe(403);
  expect(messages).toEqual([]);
  expect((await signUp(email.toUpperCase())).status).toBe(200);
  expect((await signIn(email)).status).toBe(401);
  const verified = await verify(email);
  expect(redirectUrl(verified)).toBe(`${origin}/`);
  expect(cookies(verified)).not.toContain('session_token');
  expect((await signIn(email)).status).toBe(401);
  await setInitialPassword(email);
  expect((await signIn(email, 'incorrect-password')).status).toBe(401);
  const login = await signIn(email);
  expect(login.status).toBe(200);
  expect(await login.json()).not.toHaveProperty('token');
  const sessionCookie = login.headers.getSetCookie().find((value) => value.startsWith('__Secure-better-auth.session_token='));
  expect(sessionCookie).toMatch(/; Secure(?:;|$)/i);
  expect(sessionCookie).toMatch(/; HttpOnly(?:;|$)/i);
  expect(sessionCookie).toMatch(/; SameSite=Lax(?:;|$)/i);
  const cookie = cookies(login);
  const session = await request('/get-session', undefined, { cookie });
  expect(await session.json()).toMatchObject({ user: { email, emailVerified: true } });
  expect((await request('/list-sessions', undefined, { cookie })).status).toBe(404);
  const rejected = await request('/sign-out', {}, { cookie, origin: 'https://foreign.example.test' });
  expect(rejected.status).toBe(403);
  const active = await (await request('/get-session', undefined, { cookie })).json();
  expect(active).toEqual({ session: { expiresAt: expect.any(String) }, user: expect.any(Object) });
  expect((await request('/sign-out', {}, { cookie })).status).toBe(200);
  expect(await (await request('/get-session', undefined, { cookie })).json()).toBeNull();
  const expiring = cookies(await signIn(email));
  expect(expiring).toContain('session_token');
  await pool.query(`
    UPDATE auth.session SET "expiresAt" = now() - interval '1 minute'
    WHERE "userId" = (SELECT id FROM auth."user" WHERE email = $1)
  `, [email]);
  expect(await (await request('/get-session', undefined, { cookie: expiring })).json()).toBeNull();
});

it('observes browser sessions and revokes a matching actor without changing the browser cookie', async () => {
  const email = 'session-observer@example.test';
  await register(email);
  const cookie = cookies(await signIn(email));
  const { rows: [old] } = await pool.query(`
    UPDATE auth.session SET "expiresAt" = now() + interval '10 minute'
    WHERE "userId" = (SELECT id FROM auth."user" WHERE email = $1)
    RETURNING "expiresAt", "userId"
  `, [email]);
  const observed = await request('/session-state', undefined, { cookie });
  expect(observed.headers.getSetCookie()).toEqual([]);
  expect(await observed.json()).toMatchObject({
    user: { id: old.userId, email }, session: { expiresAt: old.expiresAt.toISOString() },
  });

  const rejected = await request('/sign-out', {}, { cookie, 'x-congelator-expected-actor': 'different-actor' });
  expect(rejected.status).toBe(401);
  expect(rejected.headers.getSetCookie()).toEqual([]);
  expect(await (await request('/session-state', undefined, { cookie })).json()).toMatchObject({ user: { id: old.userId } });

  const migration = new Client(migrationLogin);
  await migration.connect();
  try {
    await migration.query(`
      CREATE FUNCTION auth.fail_test_session_delete() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'synthetic session deletion failure'; END; $$;
      CREATE TRIGGER fail_test_session_delete BEFORE DELETE ON auth.session
      FOR EACH ROW EXECUTE FUNCTION auth.fail_test_session_delete();
    `);
    const failed = await request('/sign-out', {}, { cookie, 'x-congelator-expected-actor': old.userId });
    expect(failed.status).toBe(500);
    expect(failed.headers.getSetCookie()).toEqual([]);
    expect(await failed.json()).toEqual({ message: 'Authentication unavailable' });
    expect(await (await request('/session-state', undefined, { cookie })).json()).toMatchObject({ user: { id: old.userId } });
  } finally {
    try {
      await migration.query(`
        DROP TRIGGER IF EXISTS fail_test_session_delete ON auth.session;
        DROP FUNCTION IF EXISTS auth.fail_test_session_delete();
      `);
    } finally {
      await migration.end();
    }
  }

  const revoked = await request('/sign-out', {}, { cookie, 'x-congelator-expected-actor': old.userId });
  expect(revoked.status).toBe(200);
  expect(revoked.headers.getSetCookie()).toEqual([]);
  const gone = await request('/session-state', undefined, { cookie });
  expect(gone.headers.getSetCookie()).toEqual([]);
  expect(await gone.json()).toBeNull();

  const expiring = cookies(await signIn(email));
  await pool.query(`UPDATE auth.session SET "expiresAt" = now() - interval '1 minute' WHERE "userId" = $1`, [old.userId]);
  const expired = await request('/session-state', undefined, { cookie: expiring });
  expect(expired.headers.getSetCookie()).toEqual([]);
  expect(await expired.json()).toBeNull();
});

it('rejects invalid and expired verification links without creating a session', async () => {
  const email = 'expired@example.test';
  expect((await signUp(email)).status).toBe(200);
  const link = await message('verify-email', email);
  await setInitialPassword(email);
  const invalid = await request('/verify-email?token=invalid');
  expect(invalid.status).toBe(401);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
  const expired = await request(link.pathname.replace('/api/auth', '') + link.search);
  expect(expired.headers.get('location')).toContain('error=');
  expect(cookies(expired)).not.toContain('session_token');
  vi.useRealTimers();
  expect((await signIn(email)).status).toBe(403);
});

it('returns generic reset results and consumes a valid token while revoking all old sessions', async () => {
  const email = 'reset@example.test';
  await register(email);
  const first = cookies(await signIn(email));
  const second = cookies(await signIn(email));
  expect(first).toContain('session_token');
  expect(second).toContain('session_token');
  expect(first).not.toBe(second);

  const unknown = await requestReset('unknown@example.test');
  const known = await requestReset(email);
  expect(await known.json()).toEqual(await unknown.json());
  const expired = (await message('reset-password', email)).pathname.split('/').at(-1)!;
  await pool.query('UPDATE auth.verification SET "expiresAt" = now() - interval \'1 minute\' WHERE identifier = $1', [
    `reset-password:${expired}`,
  ]);
  const newPassword = 'Synthetic-password-2!';
  const consume = (token: string) => request('/reset-password', { token, newPassword });
  expect((await consume(expired)).status).toBe(400);

  messages.length = 0;
  expect((await requestReset(email)).status).toBe(200);
  const link = await message('reset-password', email);
  const token = link.pathname.split('/').at(-1)!;
  expect((await request(link.pathname.replace('/api/auth', '') + link.search)).status).toBe(302);
  const keys = (await pool.query<{ key: string }>('SELECT key FROM auth."rateLimit"')).rows;
  expect(keys.some(({ key }) => key.endsWith('|/reset-password/:token'))).toBe(true);
  expect(keys.every(({ key }) => !key.includes(token))).toBe(true);
  expect((await consume(token)).status).toBe(200);
  expect((await consume(token)).status).toBe(400);
  for (const cookie of [first, second]) {
    expect(await (await request('/get-session', undefined, { cookie })).json()).toBeNull();
  }
  expect((await signIn(email)).status).toBe(401);
  expect((await signIn(email, newPassword)).status).toBe(200);
});

it('denies a session based on a password that changes during sign-in', async () => {
  const email = 'race@example.test';
  await register(email);
  const newPassword = 'Synthetic-password-after-race!';
  const newHash = await hashPassword(newPassword);
  const reset = await pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await reset.query('BEGIN');
    const identity = await reset.query<{ id: string; pid: number }>(
      'SELECT id, pg_backend_pid() AS pid FROM auth."user" WHERE email = $1', [email],
    );
    const { id, pid } = identity.rows[0];
    await reset.query('SELECT id FROM auth.account WHERE "userId" = $1 FOR UPDATE', [id]);
    pending = signIn(email);
    await expect.poll(async () => {
      const { rows } = await pool.query<{ waiting: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
            AND query ILIKE 'insert into %session%'
        ) AS waiting
      `, [pid]);
      return rows[0].waiting;
    }).toBe(true);
    await reset.query('UPDATE auth.account SET password = $1 WHERE "userId" = $2', [newHash, id]);
    await reset.query('DELETE FROM auth.session WHERE "userId" = $1', [id]);
    await reset.query('COMMIT');
  } finally {
    await reset.query('ROLLBACK');
    reset.release();
  }
  const stale = await pending!;
  expect(stale.ok).toBe(false);
  expect(cookies(stale)).not.toContain('session_token');
  expect((await signIn(email, newPassword)).status).toBe(200);
  expect((await pool.query('SELECT 1 FROM auth.session WHERE "passwordProof" IS NOT NULL')).rowCount).toBe(0);
});

it('revokes an old-password session issued while an HTTP password reset waits to update the credential', async () => {
  const email = 'reset-race@example.test';
  await register(email);
  expect((await requestReset(email)).status).toBe(200);
  const token = (await message('reset-password', email)).pathname.split('/').at(-1)!;
  const newPassword = 'Synthetic-password-after-http-reset!';
  const owner = new Client(migrationLogin);
  await owner.connect();
  try {
    // Pause before the reset UPDATE takes its row lock, after Better Auth's initial session deletion.
    await owner.query(`
      CREATE FUNCTION auth.test_pause_credential_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(240701);
        RETURN NULL;
      END;
      $$;
      CREATE TRIGGER test_pause_credential_update BEFORE UPDATE OF password ON auth.account
        FOR EACH STATEMENT EXECUTE FUNCTION auth.test_pause_credential_update();
    `);
    const barrier = await pool.connect();
    let resetting: Promise<Response> | undefined;
    let cookie: string;
    try {
      await barrier.query('BEGIN');
      await barrier.query('SELECT pg_advisory_xact_lock(240701)');
      const { rows: [{ pid }] } = await barrier.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      resetting = request('/reset-password', { token, newPassword });
      await expect.poll(async () => {
        const { rows } = await pool.query<{ waiting: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
              AND query ILIKE 'update %account%'
          ) AS waiting
        `, [pid]);
        return rows[0].waiting;
      }, { timeout: 5_000 }).toBe(true);
      const login = await signIn(email);
      expect(login.status).toBe(200);
      cookie = cookies(login);
      expect(cookie).toContain('session_token');
    } finally {
      await barrier.query('ROLLBACK');
      barrier.release();
    }
    expect((await resetting!).status).toBe(200);
    expect(await (await request('/get-session', undefined, { cookie })).json()).toBeNull();
    expect((await signIn(email, newPassword)).status).toBe(200);
  } finally {
    try {
      await owner.query(`
        DROP TRIGGER IF EXISTS test_pause_credential_update ON auth.account;
        DROP FUNCTION IF EXISTS auth.test_pause_credential_update();
      `);
    } finally {
      await owner.end();
    }
  }
});

it('redacts unexpected storage errors at the HTTP boundary', async () => {
  const details = 'synthetic-private-database-diagnostic';
  const consoleError = vi.spyOn(console, 'error');
  const query = vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error(details));
  try {
    const response = await request('/get-session');
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ message: 'Authentication unavailable' });
    const malformed = await http(`${local}/api/auth/sign-in/email`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: details,
    });
    expect(malformed.status).toBeGreaterThanOrEqual(400);
    expect(await malformed.text()).not.toContain(details);
    expect(consoleError.mock.calls.flat().map(String).join('\n')).not.toContain(details);
  } finally {
    consoleError.mockRestore();
    query.mockRestore();
  }
});

it('enforces the rate limit despite caller-supplied forwarding headers', async () => {
  for (let attempt = 0; attempt < 11; attempt++) {
    const response = await request('/sign-in/email', { email: 'rate@example.test', password }, {
      'x-forwarded-for': `192.0.2.${attempt + 1}`,
      'x-congelator-client-ip': `192.0.2.${attempt + 1}`,
    });
    expect(response.status).toBe(attempt < 10 ? 401 : 429);
  }
});

it('redirects OAuth errors without reflecting submitted provider details or state', async () => {
  const marker = 'synthetic-oauth-credential';
  const diagnostics = { error: marker, error_description: marker };
  const expected = (path = '/') => `${origin}${path}?oauth=error&error=authentication_failed`;
  const direct = await request(`/error?${new URLSearchParams(diagnostics)}`);
  expect(direct.status).toBe(302);
  expect(redirectUrl(direct)).toBe(expected());
  expect(await direct.text()).toBe('');

  for (const callbackMethod of ['GET', 'POST']) {
    const start = await request('/sign-in/social', {
      provider: 'google', callbackURL: '/', disableRedirect: true,
      errorCallbackURL: `/compte?hint=${marker}`,
    });
    expect(start.status).toBe(200);
    const { url } = await start.json() as { url: string };
    const state = new URL(url).searchParams.get('state');
    expect(state).toBeTruthy();
    const params = { ...diagnostics, state: state! };
    const cookie = cookies(start);
    const failure = callbackMethod === 'GET'
      ? await request(`/callback/google?${new URLSearchParams(params)}`, undefined, { cookie })
      : await request('/callback/google', params, { cookie });
    expect(failure.status).toBe(302);
    expect(redirectUrl(failure)).toBe(expected('/compte'));
    expect(await failure.text()).toBe('');
    expect(cookies(failure)).not.toContain('session_token=');
  }

  for (const callback of ['/callback/google', '/callback/%67oogle']) {
    const invalidState = await request(callback, { state: marker, code: marker });
    expect(invalidState.status).toBe(302);
    expect(redirectUrl(invalidState)).toBe(expected());
    expect(await invalidState.text()).toBe('');
  }
});

it('allows Google only after explicit linking of matching verified accounts', async () => {
  const email = 'oauth@example.test';
  await register(email);
  const localLogin = await signIn(email);
  const { user: localUser } = await localLogin.json() as { user: { id: string } };
  const cookie = cookies(localLogin);
  const linkRequest = { provider: 'google', callbackURL: '/', disableRedirect: true };
  expect((await request('/link-social', linkRequest)).status).toBe(403);
  expect((await request('/link-social', { ...linkRequest, scopes: ['custom-scope'] }, { cookie })).status).toBe(400);
  await pool.query('UPDATE auth."user" SET "emailVerified" = false WHERE email = $1', [email]);
  try {
    expect((await request('/link-social', linkRequest, { cookie })).status).toBe(403);
  } finally {
    await pool.query('UPDATE auth."user" SET "emailVerified" = true WHERE email = $1', [email]);
  }
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const claims = new Map<string, { email: string; email_verified: boolean; nonce: string | null }>();
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const upstream = new Request(input, init);
    if (upstream.url === 'https://www.googleapis.com/oauth2/v3/certs') {
      return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256' }] });
    }
    if (upstream.url === 'https://oauth2.googleapis.com/token') {
      const code = String((await upstream.formData()).get('code'));
      const profile = claims.get(code);
      if (!profile) throw new Error('Missing synthetic OAuth profile');
      const now = Math.floor(Date.now() / 1000);
      const payload = {
        ...profile, iss: 'https://accounts.google.com', aud: google.clientId,
        sub: 'synthetic-google-subject', name: 'Synthetic Google account', iat: now, exp: now + 300,
      };
      const unsigned = `${encode({ kid: 'fixture', alg: 'RS256' })}.${encode(payload)}`;
      const idToken = `${unsigned}.${sign('sha256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
      return Response.json({ access_token: 'fixture-token', token_type: 'Bearer', id_token: idToken });
    }
    throw new Error('Unexpected upstream request in the OAuth test');
  });

  async function complete(link: boolean, profileEmail: string, verified: boolean) {
    const start = await request(link ? '/link-social' : '/sign-in/social', {
      provider: 'google', callbackURL: '/', disableRedirect: true, requestSignUp: true,
    }, link ? { cookie } : undefined);
    expect(start.status).toBe(200);
    const { url } = await start.json() as { url: string };
    const authorization = new URL(url);
    expect(authorization.origin).toBe('https://accounts.google.com');
    const code = randomBytes(8).toString('hex');
    claims.set(code, { email: profileEmail, email_verified: verified, nonce: authorization.searchParams.get('nonce') });
    return request(`/callback/google?code=${code}&state=${authorization.searchParams.get('state')}`, undefined, {
      cookie: [link ? cookie : '', cookies(start)].filter(Boolean).join('; '),
    });
  }

  expect((await complete(false, 'new-google@example.test', true)).headers.get('location')).toContain('error=');
  expect((await complete(false, email, true)).headers.get('location')).toContain('error=');
  expect((await complete(true, 'different@example.test', true)).headers.get('location')).toContain('error=');
  expect((await complete(true, email, false)).headers.get('location')).toContain('error=');
  expect((await pool.query('SELECT id FROM auth.account WHERE "providerId" = $1', ['google'])).rows).toEqual([]);
  expect(redirectUrl(await complete(true, email, true))).toBe(`${origin}/`);
  const login = await complete(false, email, true);
  expect(redirectUrl(login)).toBe(`${origin}/`);
  const active = await (await request('/get-session', undefined, { cookie: cookies(login) })).json();
  expect(active).toMatchObject({ user: { id: localUser.id } });
  expect((await pool.query(`
    SELECT "accessToken", "refreshToken", "idToken" FROM auth.account WHERE "providerId" = $1
  `, ['google'])).rows).toEqual([{ accessToken: null, refreshToken: null, idToken: null }]);
});
