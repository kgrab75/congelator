import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export function authRateLimitStorage(database: Pool, publicPaths: ReadonlySet<string>) {
  return {
    async consume(key: string, rule: { window: number; max: number }) {
      const separator = key.indexOf('|');
      const path = key.slice(separator + 1);
      // Better Auth builds this key before route dispatch, so dynamic paths can contain secrets.
      const bucket = publicPaths.has(path) ? path
        : path.startsWith('/reset-password/') ? '/reset-password/:token'
        : path.startsWith('/callback/') ? '/callback/:id'
        : '/other';
      const now = Date.now();
      const windowMs = rule.window * 1000;
      const result = await database.query<{ count: number; lastRequest: string }>(`
        INSERT INTO auth."rateLimit" AS counters (id, key, count, "lastRequest")
        VALUES ($1, $2, 1, $3)
        ON CONFLICT (key) DO UPDATE SET
          count = CASE WHEN counters."lastRequest" <= $3 - $4 THEN 1
            ELSE LEAST(counters.count + 1, $5 + 1) END,
          "lastRequest" = CASE WHEN counters."lastRequest" <= $3 - $4 THEN $3 ELSE counters."lastRequest" END
        RETURNING count, "lastRequest"
      `, [randomUUID(), `${key.slice(0, separator + 1)}${bucket}`, now, windowMs, rule.max]);
      const { count, lastRequest } = result.rows[0];
      return count <= rule.max
        ? { allowed: true, retryAfter: null }
        : { allowed: false, retryAfter: Math.max(1, Math.ceil((Number(lastRequest) + windowMs - now) / 1000)) };
    },
  };
}
