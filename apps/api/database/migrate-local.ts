import { execFileSync } from 'node:child_process';
import { migrateAuth } from './migrate-auth.ts';
import { migrateHouseholds } from './migrate-households.ts';
import { migratePoc } from './migrate.ts';

if (process.env.NX_LOAD_DOT_ENV_FILES !== 'false') {
  throw new Error('Set NX_LOAD_DOT_ENV_FILES=false before invoking Nx for db-migrate');
}

interface ComposeConfig {
  services?: {
    postgres?: {
      environment?: Record<string, string>;
      ports?: { host_ip?: string; target?: number; published?: string; protocol?: string }[];
    };
  };
}

let config: ComposeConfig;
try {
  // Compose owns interpolation and precedence. Never forward its output or errors.
  config = JSON.parse(execFileSync('docker', ['compose', 'config', '--format', 'json', 'postgres'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
  })) as ComposeConfig;
} catch {
  throw new Error('Could not resolve PostgreSQL configuration. Check Docker Compose and the required database settings.');
}

const postgres = config.services?.postgres;
const binding = postgres?.ports?.find(({ target, protocol }) => target === 5432 && protocol === 'tcp');
const port = Number(binding?.published);
// Compose escapes dollars in its rendered model so it can be loaded again.
const password = postgres?.environment?.CONGELATOR_DB_MIGRATOR_PASSWORD?.replaceAll('$$', () => '$');
const auth = process.argv[2] === 'auth';
const households = process.argv[2] === 'households';
const migration = auth ? 'auth' : households ? 'household' : 'POC';
const bootstrapPassword = postgres?.environment?.POSTGRES_PASSWORD?.replaceAll('$$', () => '$');
if (binding?.host_ip !== '127.0.0.1' || !/^[0-9]+$/.test(binding.published ?? '') ||
    port < 1 || port > 65535 || !password?.trim()) {
  throw new Error('The Compose PostgreSQL service must publish a fixed loopback port and have a nonblank migrator password');
}
if (auth && !bootstrapPassword?.trim()) {
  throw new Error('The Compose PostgreSQL service must have a nonblank bootstrap password for the auth migration');
}

try {
  const connection = { host: binding.host_ip, port };
  const applied = auth && bootstrapPassword
    ? await migrateAuth({ ...connection, bootstrapPassword, migratorPassword: password })
    : households
      ? await migrateHouseholds({ ...connection, password })
      : await migratePoc({ ...connection, password });
  console.log(`Applied ${applied.length} PostgreSQL ${migration} migration(s).`);
} catch (error) {
  const code = (error as { code?: unknown } | undefined)?.code;
  const diagnostic = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? ` (SQLSTATE ${code})` : '';
  console.error(`PostgreSQL ${migration} migration failed${diagnostic}. Check Compose readiness and the migration connection settings.`);
  process.exitCode = 1;
}
