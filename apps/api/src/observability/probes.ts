import type { Express } from 'express';
import type { Pool } from 'pg';

export const readinessTimeoutMs = 1_000;
const readinessStatementTimeoutMs = 750;

export async function assertRuntimeDatabase(pool: Pool) {
  const client = await pool.connect();
  let reusable = false;
  try {
    // The local timeout releases server-side locks even if a disconnected client is not yet noticed.
    const begin = {
      text: `BEGIN READ ONLY; SET LOCAL statement_timeout = '${readinessStatementTimeoutMs}ms'`,
      query_timeout: readinessTimeoutMs,
    };
    await client.query(begin);
    const query = {
      text: 'SELECT current_user AS role FROM (SELECT count(*) FROM auth."user" WHERE false) AS auth_schema',
      query_timeout: readinessTimeoutMs,
    };
    const result = await client.query<{ role: string }>(query);
    if (result.rows[0]?.role !== 'congelator_runtime') throw new Error('Unexpected database role');
    const commit = { text: 'COMMIT', query_timeout: readinessTimeoutMs };
    await client.query(commit);
    reusable = true;
  } finally {
    client.release(!reusable);
  }
}

export function registerProbes(server: Express, requireDatabase: boolean, checkDatabase?: () => Promise<void>) {
  let pending: Promise<boolean> | undefined;
  server.get('/api/health', (_request, response) => {
    response.set('Cache-Control', 'no-store').json({ status: 'ok' });
  });
  server.get('/api/ready', async (_request, response) => {
    let ready = !requireDatabase;
    if (checkDatabase) {
      pending ??= Promise.resolve().then(checkDatabase).then(() => true, () => false).finally(() => { pending = undefined; });
      // Share a pending check so saturated pools cannot accumulate work on every probe.
      let timer: NodeJS.Timeout | undefined;
      try {
        ready = await Promise.race([
          pending,
          new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), readinessTimeoutMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    response.set('Cache-Control', 'no-store').status(ready ? 200 : 503)
      .json({ status: ready ? 'ready' : 'unavailable' });
  });
}
