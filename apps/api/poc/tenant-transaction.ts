import type { Pool, PoolClient } from 'pg';

export async function inTenantTransaction<T>(
  pool: Pool,
  householdId: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let canReuse = false;
  try {
    await client.query('BEGIN');
    try {
      await client.query("SELECT pg_catalog.set_config('app.household_id', $1, true)", [householdId]);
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
