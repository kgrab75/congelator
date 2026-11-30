import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client } from 'pg';

const exec = promisify(execFile);
const root = join(import.meta.dirname, '../../..');
const bootstrapPassword = 'bootstrap$missing # space';
const filePassword = 'migrator$missing # space & @ % \\ " end';
const runtimePassword = 'runtime$missing # space';
const overridePassword = "override${missing} # space & @ % ' \\";
const wrongPassword = 'invalid-test-password';

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function withProject(run) {
  const directory = await mkdtemp(join(tmpdir(), 'congelator-compose-'));
  const envFile = join(directory, 'postgres.env');
  const composeFile = join(root, 'compose.yaml');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('COMPOSE_') && !key.startsWith('CONGELATOR_DB_')));
  Object.assign(env, {
    COMPOSE_FILE: composeFile,
    COMPOSE_PROJECT_NAME: `congelator-test-${randomUUID()}`,
    COMPOSE_ENV_FILES: envFile,
    NX_LOAD_DOT_ENV_FILES: 'false',
    NX_DAEMON: 'false',
    NX_TASKS_RUNNER_DYNAMIC_OUTPUT: 'false',
  });

  async function command(file, args, changes = {}, timeout = 120_000) {
    let status = 0;
    let output;
    try {
      const { stdout, stderr } = await exec(file, args, { cwd: root, env: { ...env, ...changes }, timeout });
      output = stdout + stderr;
    } catch (error) {
      status = error.code ?? error.signal;
      output = (error.stdout ?? '') + (error.stderr ?? '');
    }
    for (const secret of [bootstrapPassword, filePassword, runtimePassword, overridePassword, wrongPassword]) {
      assert.ok(!output.includes(secret), `${file} ${args[0]} exposed a database password`);
    }
    return { status, output };
  }

  const compose = (args, changes) => command('docker', ['compose', ...args], changes);
  try {
    const port = await unusedPort();
    await writeFile(envFile, [
      `CONGELATOR_DB_BOOTSTRAP_PASSWORD='${bootstrapPassword}'`,
      `CONGELATOR_DB_MIGRATOR_PASSWORD='${filePassword}'`,
      `CONGELATOR_DB_RUNTIME_PASSWORD='${runtimePassword}'`,
      `CONGELATOR_DB_PORT=${port}`,
      '',
    ].join('\n'), { mode: 0o600 });
    await run({ directory, env, port, compose, command });
  } finally {
    try {
      const cleanup = await compose(['down', '--volumes']);
      assert.equal(cleanup.status, 0, 'Could not remove this test project and its disposable volume');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

test('Compose credentials authenticate real migrations and shell values override the env file', async () => {
  for (const [label, overrides] of [
    ['single-quoted env file', {}],
    ['shell override', { CONGELATOR_DB_MIGRATOR_PASSWORD: overridePassword }],
  ]) {
    await withProject(async ({ port, compose, command }) => {
      const up = await compose(['up', '-d', '--wait', '--wait-timeout', '45'], overrides);
      assert.equal(up.status, 0, `Fresh Compose bootstrap did not become healthy with ${label}: ${up.output}`);
      const client = new Client({
        host: '127.0.0.1', port, database: 'congelator', user: 'congelator_migrator',
        password: overrides.CONGELATOR_DB_MIGRATOR_PASSWORD ?? filePassword, connectionTimeoutMillis: 5_000,
      });
      try {
        await client.connect();
        const { rows } = await client.query("SELECT current_user AS role, to_regclass('app.tenant_probe') AS probe");
        assert.deepEqual(rows, [{ role: 'congelator_migrator', probe: null }]);
      } finally {
        await client.end();
      }
      const args = ['exec', 'nx', 'run', '@congelator/api:db-migrate', '--output-style=static'];
      for (const count of [1, 0]) {
        const migration = await command('pnpm', args, overrides);
        assert.equal(migration.status, 0, `Migration with ${label} failed: ${migration.output}`);
        assert.ok(migration.output.includes(`Applied ${count} PostgreSQL POC migration(s).`));
      }
    });
  }
});

const testHealthcheck = `    healthcheck:
      interval: 1s
      start_period: 0s
      retries: 3
`;

async function containerState(compose, command, overrides) {
  const listing = await compose(['ps', '-a', '-q', 'postgres'], overrides);
  assert.equal(listing.status, 0);
  const id = listing.output.trim();
  assert.match(id, /^[a-f0-9]{12,64}$/);
  return { id, ...await inspectContainer(command, id) };
}

async function inspectContainer(command, id, timeout) {
  const state = await command('docker', ['inspect', '--format',
    '{{.State.Status}} {{.State.ExitCode}} {{.State.Health.Status}} {{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}',
    id], {}, timeout);
  assert.equal(state.status, 0, `docker inspect failed for ${id}: ${state.output}`);
  const [status, exitCode, health, volume] = state.output.trim().split(' ');
  assert.match(volume, /^congelator-test-[a-f0-9-]+_postgres-data$/);
  return { status, exitCode, health, volume };
}

async function waitForUnhealthy(command, id, label) {
  const deadline = performance.now() + 20_000;
  let remaining = deadline - performance.now();
  while (remaining > 0) {
    const state = await inspectContainer(command, id, Math.ceil(remaining));
    assert.equal(state.status, 'running', `${label} should keep PostgreSQL running after restart`);
    if (state.health === 'unhealthy') {
      return state;
    }
    assert.equal(state.health, 'starting', `${label} should never become healthy after restart`);
    await delay(250);
    remaining = deadline - performance.now();
  }
  assert.fail(`${label} did not become unhealthy within 20 seconds`);
}

test('an initialization error leaves the same volume unhealthy after restart', async () => {
  const bootstrap = await readFile(join(root, 'infrastructure/postgres/10-poc-roles.sql'), 'utf8');
  for (const [label, partialBootstrap, healthError] of [
    ['rolled-back roles', bootstrap.replace('COMMIT;', 'SELECT 1 / 0;\nCOMMIT;'), /password authentication failed/],
    ['committed roles without marker', bootstrap.split('CREATE TABLE app.poc_bootstrap_status')[0] +
      'COMMIT;\nSELECT 1 / 0;\n', /relation "app\.poc_bootstrap_status" does not exist/],
  ]) {
    await withProject(async ({ directory, env, compose, command }) => {
      const sqlFile = join(directory, 'bootstrap.sql');
      const overrideFile = join(directory, 'override.yaml');
      await writeFile(sqlFile, partialBootstrap);
      await writeFile(overrideFile, `services:
  postgres:
${testHealthcheck}    volumes:
      - ${sqlFile}:/docker-entrypoint-initdb.d/10-poc-roles.sql:ro
`);
      const overrides = { COMPOSE_FILE: `${env.COMPOSE_FILE}:${overrideFile}` };
      const first = await compose(['up', '-d'], overrides);
      assert.equal(first.status, 0, `${label} should start the entrypoint`);
      await compose(['wait', 'postgres'], overrides);
      const failed = await containerState(compose, command, overrides);
      assert.equal(failed.status, 'exited');
      assert.notEqual(failed.exitCode, '0');
      assert.notEqual(failed.health, 'healthy');
      const logs = await compose(['logs', '--no-color', 'postgres'], overrides);
      assert.equal(logs.status, 0);
      assert.match(logs.output, /division by zero/);

      const restart = await compose(['start', 'postgres'], overrides);
      assert.equal(restart.status, 0, `${label} should restart: ${restart.output}`);
      const restarted = await waitForUnhealthy(command, failed.id, label);
      assert.equal(restarted.volume, failed.volume);
      const ready = await compose(['exec', '-T', 'postgres', 'pg_isready', '-h', '127.0.0.1'], overrides);
      assert.equal(ready.status, 0, 'PostgreSQL should accept TCP connections after restart');
      const health = await compose(['exec', '-T', 'postgres', 'bash', '/usr/local/bin/congelator-healthcheck'], overrides);
      assert.notEqual(health.status, 0);
      assert.match(health.output, healthError);
    });
  }
});

test('incorrect credentials for either role prevent a healthy service on an initialized volume', async () => {
  await withProject(async ({ directory, env, compose, command }) => {
    const overrideFile = join(directory, 'override.yaml');
    await writeFile(overrideFile, `services:\n  postgres:\n${testHealthcheck}`);
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '45']);
    assert.equal(up.status, 0);
    const initialized = await containerState(compose, command);
    const migration = await command('pnpm', ['exec', 'nx', 'run', '@congelator/api:db-migrate', '--output-style=static'], {
      CONGELATOR_DB_MIGRATOR_PASSWORD: wrongPassword,
    });
    assert.notEqual(migration.status, 0);
    assert.match(migration.output, /SQLSTATE 28P01/);
    for (const role of ['MIGRATOR', 'RUNTIME']) {
      const overrides = {
        COMPOSE_FILE: `${env.COMPOSE_FILE}:${overrideFile}`,
        [`CONGELATOR_DB_${role}_PASSWORD`]: wrongPassword,
      };
      const result = await compose(['up', '-d', '--wait', '--wait-timeout', '20'], overrides);
      assert.notEqual(result.status, 0);
      const rejected = await containerState(compose, command, overrides);
      assert.equal(rejected.volume, initialized.volume);
      assert.equal(rejected.status, 'running');
      assert.equal(rejected.health, 'unhealthy');
      const health = await compose(['exec', '-T', 'postgres', 'bash', '/usr/local/bin/congelator-healthcheck'], overrides);
      assert.notEqual(health.status, 0);
      assert.match(health.output, new RegExp(`password authentication failed for user "congelator_${role.toLowerCase()}"`));
    }
  });
});
