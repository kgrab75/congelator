import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { Client } from 'pg';
import { Migration20261130000100 } from './auth-migrations/Migration20261130000100.ts';

interface AuthMigrationConnection {
  host: string;
  port: number;
  bootstrapPassword: string;
  migratorPassword: string;
}

export async function migrateAuth({ host, port, bootstrapPassword, migratorPassword }: AuthMigrationConnection) {
  const bootstrap = new Client({
    host, port, user: 'congelator_bootstrap', database: 'congelator',
    password: bootstrapPassword, connectionTimeoutMillis: 5_000,
  });
  try {
    await bootstrap.connect();
    await bootstrap.query('CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION congelator_migrator');
  } finally {
    await bootstrap.end();
  }

  await using orm = await MikroORM.init({
    host, port, password: migratorPassword, user: 'congelator_migrator', dbName: 'congelator',
    debug: false, entities: [], discovery: { warnWhenNoEntities: false }, extensions: [Migrator],
    migrations: {
      tableName: 'poc_migrations.auth_migrations',
      migrationsList: [Migration20261130000100],
      disableForeignKeys: false,
      transactional: true,
      allOrNothing: true,
      snapshot: false,
    },
  });
  return await orm.migrator.up();
}
