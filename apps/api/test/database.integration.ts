import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { migratePoc } from '../database/migrate.ts';

const postgresImage = 'postgres:18.7-bookworm';
const database = 'congelator';
const runtimeRole = 'congelator_runtime';
const migratorRole = 'congelator_migrator';
const runtimePassword = randomBytes(24).toString('hex');
const migratorPassword = randomBytes(24).toString('hex');

const householdA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const householdB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const rowA = { household_id: householdA, id: 1, note: 'Household A' };
const rowB = { household_id: householdB, id: 1, note: 'Household B' };
const probeSql = 'SELECT household_id, id, note FROM app.tenant_probe ORDER BY id';
const insertSql = 'INSERT INTO app.tenant_probe (household_id, id, note) VALUES ($1, $2, $3)';
const historySql = 'SELECT id, name, executed_at FROM poc_migrations.mikro_orm_migrations ORDER BY id';

let postgres: StartedPostgreSqlContainer | undefined;

function endpoint() {
  if (!postgres) {
    throw new Error('PostgreSQL Testcontainer has not started');
  }
  return { host: postgres.getHost(), port: postgres.getPort() };
}

async function withClient<T>(role: 'runtime' | 'migrator', run: (client: Client) => Promise<T>) {
  const client = new Client({
    ...endpoint(),
    database,
    user: role === 'runtime' ? runtimeRole : migratorRole,
    password: role === 'runtime' ? runtimePassword : migratorPassword,
    connectionTimeoutMillis: 5_000,
  });
  try {
    await client.connect();
    return await run(client);
  } finally {
    await client.end();
  }
}

async function setHousehold(client: Client, household: string) {
  await client.query("SELECT set_config('app.household_id', $1, true)", [household]);
}

async function inTransaction(client: Client, work: () => Promise<void>, household?: string) {
  await client.query('BEGIN');
  try {
    if (household !== undefined) {
      await setHousehold(client, household);
    }
    await work();
  } finally {
    await client.query('ROLLBACK');
  }
}

async function expectProtectedRows(client: Client) {
  for (const row of [rowA, rowB]) {
    await inTransaction(client, async () => {
      expect((await client.query(probeSql)).rows).toEqual([row]);
    }, row.household_id);
  }
}

beforeAll(async () => {
  postgres = await new PostgreSqlContainer(postgresImage)
    .withDatabase(database)
    .withUsername('congelator_bootstrap')
    .withPassword(randomBytes(24).toString('hex'))
    .withEnvironment({
      CONGELATOR_DB_MIGRATOR_PASSWORD: migratorPassword,
      CONGELATOR_DB_RUNTIME_PASSWORD: runtimePassword,
    })
    .withCopyFilesToContainer([{
      source: fileURLToPath(new URL('../../../infrastructure/postgres/10-poc-roles.sql', import.meta.url)),
      target: '/docker-entrypoint-initdb.d/10-poc-roles.sql',
    }])
    .start();

  await withClient('migrator', async (client) => {
    const { rows } = await client.query(`
      SELECT current_setting('server_version_num') AS version,
             to_regclass('app.tenant_probe') AS probe,
             to_regclass('poc_migrations.mikro_orm_migrations') AS history
    `);
    expect(rows).toEqual([{ version: '180007', probe: null, history: null }]);
  });
  const applied = await migratePoc({ ...endpoint(), password: migratorPassword });
  expect(applied.map(({ name }) => name)).toEqual(['Migration20261130000000']);

  await withClient('runtime', async (client) => {
    for (const row of [rowA, rowB]) {
      await client.query('BEGIN');
      await setHousehold(client, row.household_id);
      expect((await client.query(insertSql, [row.household_id, row.id, row.note])).rowCount).toBe(1);
      await client.query('COMMIT');
    }
  });
});

afterAll(async () => {
  await postgres?.stop({ remove: true, removeVolumes: true });
});

it('records the migration once under the migrator and preserves data on rerun', async () => {
  const readHistory = () => withClient('migrator', async (client) => (await client.query(historySql)).rows);
  const history = await readHistory();
  expect(history).toEqual([{ id: 1, name: 'Migration20261130000000', executed_at: expect.any(Date) }]);
  expect(await migratePoc({ ...endpoint(), password: migratorPassword })).toEqual([]);
  expect(await readHistory()).toEqual(history);
  await withClient('runtime', expectProtectedRows);
});

it('limits effective runtime privileges, including grants to PUBLIC', async () => {
  await withClient('runtime', async (client) => {
    const { rows: [role] } = await client.query(`
      SELECT session_user AS login, current_user AS role, rolinherit, rolsuper, rolbypassrls,
             rolcreaterole, rolcreatedb, rolreplication,
             EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid) AS has_membership,
             has_database_privilege(current_database(), 'CONNECT') AS can_connect,
             has_database_privilege(current_database(), 'CREATE') AS can_create_schema,
             has_database_privilege(current_database(), 'TEMP') AS can_create_temp,
             has_database_privilege('postgres', 'CONNECT') AS can_connect_postgres,
             has_database_privilege('template1', 'CONNECT') AS can_connect_template
      FROM pg_roles r WHERE rolname = current_user
    `);
    expect(role).toEqual({
      login: runtimeRole, role: runtimeRole, rolinherit: false, rolsuper: false,
      rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false,
      has_membership: false, can_connect: true, can_create_schema: false, can_create_temp: false,
      can_connect_postgres: false, can_connect_template: false,
    });

    const { rows: schemas } = await client.query(`
      SELECT nspname AS schema, has_schema_privilege(oid, 'USAGE') AS usage,
             has_schema_privilege(oid, 'CREATE') AS create
      FROM pg_namespace WHERE nspname IN ('app', 'poc_migrations', 'public') ORDER BY nspname
    `);
    expect(schemas).toEqual([
      { schema: 'app', usage: true, create: false },
      { schema: 'poc_migrations', usage: false, create: false },
      { schema: 'public', usage: false, create: false },
    ]);

    const { rows: tables } = await client.query(`
      SELECT relname AS table, pg_get_userbyid(relowner) AS owner,
             relrowsecurity AS rls, relforcerowsecurity AS force_rls,
             ARRAY(SELECT privilege FROM unnest(ARRAY[
               'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'
             ]) AS privilege WHERE has_table_privilege(c.oid, privilege)) AS privileges,
             has_table_privilege(c.oid, 'SELECT WITH GRANT OPTION, INSERT WITH GRANT OPTION,
                 UPDATE WITH GRANT OPTION, DELETE WITH GRANT OPTION') AS can_grant
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (nspname, relname) IN (('app', 'tenant_probe'), ('poc_migrations', 'mikro_orm_migrations'))
      ORDER BY relname
    `);
    expect(tables).toEqual([
      { table: 'mikro_orm_migrations', owner: migratorRole, rls: false, force_rls: false, privileges: [], can_grant: false },
      {
        table: 'tenant_probe', owner: migratorRole, rls: true, force_rls: true,
        privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'], can_grant: false,
      },
    ]);
    const { rows: metadataPrivileges } = await client.query(`
      SELECT has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE, REFERENCES') AS any_column,
             has_sequence_privilege(s.oid, 'USAGE, SELECT, UPDATE') AS sequence
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_class s ON s.relname = 'mikro_orm_migrations_id_seq'
      WHERE n.nspname = 'poc_migrations' AND c.relname = 'mikro_orm_migrations'
    `);
    expect(metadataPrivileges).toEqual([{ any_column: false, sequence: false }]);
  });
});

it('denies DDL, truncation, role changes and access to migration metadata', async () => {
  const readHistory = () => withClient('migrator', async (client) => (await client.query(historySql)).rows);
  const history = await readHistory();
  await withClient('runtime', async (client) => {
    for (const sql of [
      'CREATE SCHEMA denied',
      'CREATE TABLE public.denied (id integer)',
      'CREATE TABLE app.denied (id integer)',
      'CREATE TEMP TABLE denied (id integer)',
      'TRUNCATE app.tenant_probe',
      'ALTER TABLE app.tenant_probe DISABLE ROW LEVEL SECURITY',
      'ALTER TABLE app.tenant_probe NO FORCE ROW LEVEL SECURITY',
      'SET ROLE congelator_migrator',
      'SET ROLE congelator_bootstrap',
      historySql,
      "INSERT INTO poc_migrations.mikro_orm_migrations (name) VALUES ('denied')",
      "UPDATE poc_migrations.mikro_orm_migrations SET name = 'denied'",
      'DELETE FROM poc_migrations.mikro_orm_migrations',
    ]) {
      await expect(client.query(sql), sql).rejects.toMatchObject({ code: '42501' });
    }
    await inTransaction(client, async () => {
      await client.query('SET LOCAL row_security = off');
      await expect(client.query(probeSql)).rejects.toMatchObject({
        code: '42501', message: expect.stringContaining('would be affected by row-level security'),
      });
    }, householdA);
    await expectProtectedRows(client);
  });
  expect(await readHistory()).toEqual(history);
});

it('permits runtime CRUD inside the selected household', async () => {
  await withClient('runtime', async (client) => {
    await inTransaction(client, async () => {
      expect((await client.query(probeSql)).rows).toEqual([rowA]);
      expect((await client.query(insertSql, [householdA, 2, 'Created'])).rowCount).toBe(1);
      const updated = await client.query("UPDATE app.tenant_probe SET note = 'Updated' WHERE id = 2 RETURNING note");
      expect(updated.rowCount).toBe(1);
      expect(updated.rows).toEqual([{ note: 'Updated' }]);
      expect((await client.query('DELETE FROM app.tenant_probe WHERE id = 2')).rowCount).toBe(1);
      expect((await client.query(probeSql)).rows).toEqual([rowA]);
    }, householdA);
    await expectProtectedRows(client);
  });
});

it('filters the other household on reads, updates and deletes', async () => {
  await withClient('runtime', async (client) => {
    await inTransaction(client, async () => {
      const whereOther = 'WHERE household_id = $1';
      expect((await client.query(`SELECT note FROM app.tenant_probe ${whereOther}`, [householdB])).rowCount).toBe(0);
      expect((await client.query(`UPDATE app.tenant_probe SET note = 'Denied' ${whereOther}`, [householdB])).rowCount).toBe(0);
      expect((await client.query(`DELETE FROM app.tenant_probe ${whereOther}`, [householdB])).rowCount).toBe(0);
      expect((await client.query(probeSql)).rows).toEqual([rowA]);
    }, householdA);
    await expectProtectedRows(client);
  });
});

const rlsViolation = { code: '42501', message: expect.stringContaining('violates row-level security policy') };

it('rejects inserts into and moves to the other household', async () => {
  await withClient('runtime', async (client) => {
    await inTransaction(client, async () => {
      await expect(client.query(insertSql, [householdB, 2, 'Denied'])).rejects.toMatchObject(rlsViolation);
    }, householdA);
    await inTransaction(client, async () => {
      await expect(client.query('UPDATE app.tenant_probe SET household_id = $1, id = 2 WHERE id = 1', [householdB]))
        .rejects.toMatchObject(rlsViolation);
    }, householdA);
    await expectProtectedRows(client);
  });
});

it.each([
  { label: 'missing', value: undefined },
  { label: 'empty', value: '' },
  { label: 'malformed', value: `${householdA}x` },
])('fails closed for $label household context', async ({ value }) => {
  await withClient('runtime', async (client) => {
    await inTransaction(client, async () => {
      const context = await client.query("SELECT current_setting('app.household_id', true) AS value");
      expect(context.rows).toEqual([{ value: value ?? null }]);
      expect((await client.query(probeSql)).rowCount).toBe(0);
      expect((await client.query("UPDATE app.tenant_probe SET note = 'Denied'")).rowCount).toBe(0);
      expect((await client.query('DELETE FROM app.tenant_probe')).rowCount).toBe(0);
      await expect(client.query(insertSql, [householdA, 2, 'Denied'])).rejects.toMatchObject(rlsViolation);
    }, value);
    await expectProtectedRows(client);
  });
});

it.each(['COMMIT', 'ROLLBACK'])('clears the transaction-local context on the same connection after %s', async (end) => {
  await withClient('runtime', async (client) => {
    const sessionSql = "SELECT pg_backend_pid() AS pid, current_setting('app.household_id', true) AS context";
    const { rows: [{ pid }] } = await client.query(sessionSql);

    await client.query('BEGIN');
    await setHousehold(client, householdA);
    expect((await client.query(sessionSql)).rows).toEqual([{ pid, context: householdA }]);
    expect((await client.query(probeSql)).rows).toEqual([rowA]);
    expect((await client.query(end)).command).toBe(end);

    await inTransaction(client, async () => {
      expect((await client.query(sessionSql)).rows).toEqual([{ pid, context: '' }]);
      expect((await client.query(probeSql)).rowCount).toBe(0);
      await expect(client.query(insertSql, [householdA, 2, 'Denied'])).rejects.toMatchObject(rlsViolation);
    });
    await inTransaction(client, async () => {
      await setHousehold(client, householdB);
      expect((await client.query(sessionSql)).rows).toEqual([{ pid, context: householdB }]);
      expect((await client.query(probeSql)).rows).toEqual([rowB]);
    });
    await expectProtectedRows(client);
  });
});
