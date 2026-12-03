import type { PoolClient } from 'pg';

// Called after household and conversation locks. The row lock orders completion
// against session revocation until the caller commits or rolls back.
export async function lockActiveSession(client: PoolClient, actor: string, sessionId: string): Promise<boolean> {
  const { rowCount } = await client.query(`
    SELECT 1 FROM auth.session AS session
    JOIN auth."user" AS actor ON actor.id = session."userId"
    WHERE session.id = $1 AND session."userId" = $2
      AND session."expiresAt" > pg_catalog.clock_timestamp() AND actor."emailVerified"
    FOR SHARE OF session, actor
  `, [sessionId, actor]);
  return rowCount === 1;
}
