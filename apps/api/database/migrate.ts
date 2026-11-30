import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { Migration20261130000000 } from './migrations/Migration20261130000000.ts';

interface MigrationConnection {
  host: string;
  port: number;
  password: string;
}

export async function migratePoc({ host, port, password }: MigrationConnection) {
  await using orm = await MikroORM.init({
    host,
    port,
    password,
    debug: false,
    user: 'congelator_migrator',
    dbName: 'congelator',
    entities: [],
    discovery: { warnWhenNoEntities: false },
    extensions: [Migrator],
    migrations: {
      tableName: 'poc_migrations.mikro_orm_migrations',
      migrationsList: [Migration20261130000000],
      disableForeignKeys: false,
      transactional: true,
      allOrNothing: true,
      snapshot: false,
    },
  });

  return await orm.migrator.up();
}
