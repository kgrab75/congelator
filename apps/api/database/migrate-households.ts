import { Migrator } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { Migration20261130000200 } from './household-migrations/Migration20261130000200.ts';
import { Migration20261201000000 } from './household-migrations/Migration20261201000000.ts';
import { Migration20261201000100 } from './household-migrations/Migration20261201000100.ts';
import { Migration20261201000200 } from './household-migrations/Migration20261201000200.ts';
import { Migration20261201000300 } from './household-migrations/Migration20261201000300.ts';
import { Migration20261201000400 } from './household-migrations/Migration20261201000400.ts';

import { Migration20261201000500 } from './household-migrations/Migration20261201000500.ts';

import { Migration20261201000600 } from './household-migrations/Migration20261201000600.ts';
import { Migration20261201000700 } from './household-migrations/Migration20261201000700.ts';
import { Migration20261201000800 } from './household-migrations/Migration20261201000800.ts';
import { Migration20261201000900 } from './household-migrations/Migration20261201000900.ts';
import { Migration20261201001000 } from './household-migrations/Migration20261201001000.ts';
import { Migration20261201001100 } from './household-migrations/Migration20261201001100.ts';
import { Migration20261201001200 } from './household-migrations/Migration20261201001200.ts';
import { Migration20261201001300 } from './household-migrations/Migration20261201001300.ts';
import { Migration20261201001400 } from './household-migrations/Migration20261201001400.ts';
import { Migration20261201001500 } from './household-migrations/Migration20261201001500.ts';
import { Migration20261201001600 } from './household-migrations/Migration20261201001600.ts';
import { Migration20261201001700 } from './household-migrations/Migration20261201001700.ts';
import { Migration20261201001800 } from './household-migrations/Migration20261201001800.ts';
import { Migration20261201001900 } from './household-migrations/Migration20261201001900.ts';
import { Migration20261201002000 } from './household-migrations/Migration20261201002000.ts';

export async function migrateHouseholds(
  { host, port, password }: { host: string; port: number; password: string },
  { to }: { to?: string } = {},
) {
  await using orm = await MikroORM.init({
    host, port, password, user: 'congelator_migrator', dbName: 'congelator',
    debug: false, entities: [], discovery: { warnWhenNoEntities: false }, extensions: [Migrator],
    migrations: {
      tableName: 'poc_migrations.household_migrations',
      migrationsList: [
        Migration20261130000200, Migration20261201000000, Migration20261201000100, Migration20261201000200,
        Migration20261201000300, Migration20261201000400, Migration20261201000500, Migration20261201000600,
        Migration20261201000700,
        Migration20261201000800,
        Migration20261201000900,
        Migration20261201001000,
        Migration20261201001100,
        Migration20261201001200,
        Migration20261201001300,
        Migration20261201001400,
        Migration20261201001500,
        Migration20261201001600,
        Migration20261201001700,
        Migration20261201001800,
        Migration20261201001900,
        Migration20261201002000,
      ],
      disableForeignKeys: false,
      transactional: true,
      allOrNothing: true,
      snapshot: false,
    },
  });
  return await orm.migrator.up(to ? { to } : undefined);
}
