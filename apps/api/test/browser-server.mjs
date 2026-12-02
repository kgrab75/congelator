import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createServer, request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { hashPassword } from 'better-auth/crypto';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { Pool } from 'pg';
import { migrateAuth } from '../database/migrate-auth.ts';
import { migrateHouseholds } from '../database/migrate-households.ts';
import { createApp } from '../dist/app.js';
import { createAuth } from '../dist/auth/infrastructure/better-auth.js';

const origin = 'http://127.0.0.1:4180';
const password = 'Synthetic-password-1!';
const inbox = [];
let postgres;
let database;
let app;
let web;

async function close() {
  web?.closeAllConnections();
  if (web?.listening) await new Promise((resolve) => web.close(resolve));
  try {
    try {
      await app?.close();
    } finally {
      await database?.end();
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
  app = await createApp({ logger: false, abortOnError: false }, {
    handler: toNodeHandler(auth), trustLoopbackProxy: false,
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

  web = createServer((incoming, response) => {
    const url = new URL(incoming.url, origin);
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
