import type { Pool, PoolClient } from 'pg';

export async function withDatabaseActor<T>(
  pool: Pool, actorId: string, work: (client: PoolClient) => Promise<T>, begin = 'BEGIN',
): Promise<T> {
  const client = await pool.connect();
  let canReuse = false;
  try {
    await client.query(begin);
    try {
      await client.query("SELECT pg_catalog.set_config('app.user_id', $1, true)", [actorId]);
      const result = await work(client);
      await client.query('COMMIT');
      canReuse = true;
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
        canReuse = true;
      } catch {
        // A connection with uncertain transaction state must leave the pool.
      }
      throw error;
    }
  } finally {
    client.release(!canReuse);
  }
}
