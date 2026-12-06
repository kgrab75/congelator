import type { Pool, PoolClient } from 'pg';

export async function withDatabaseActor<T>(
  pool: Pool, actorId: string, work: (client: PoolClient) => Promise<T>, begin = 'BEGIN', deadline?: number,
): Promise<T> {
  const pending = pool.connect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let client: PoolClient;
  try {
    if (deadline === undefined) client = await pending;
    else client = await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(Object.assign(new Error('Database connection deadline exceeded'), { code: '57014' }));
      }, Math.max(0, deadline - performance.now()));
    })]);
  } catch (error) {
    if (timedOut) void pending.then((connection) => connection.release(), () => undefined);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
  let canReuse = false;
  let expired = false;
  const failIfExpired = () => {
    if (expired) throw Object.assign(new Error('Database transaction deadline exceeded'), { code: '57014' });
  };
  const transaction = async () => {
    await client.query(begin);
    failIfExpired();
    try {
      await client.query("SELECT pg_catalog.set_config('app.user_id', $1, true)", [actorId]);
      failIfExpired();
      const result = await work(client);
      failIfExpired();
      await client.query('COMMIT');
      failIfExpired();
      canReuse = true;
      return result;
    } catch (error) {
      if (!expired) {
        try {
          await client.query('ROLLBACK');
          failIfExpired();
          canReuse = true;
        } catch {
          // A connection with uncertain transaction state must leave the pool.
        }
      }
      throw error;
    }
  };
  let transactionTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (deadline === undefined) return await transaction();
    return await Promise.race([transaction(), new Promise<never>((_resolve, reject) => {
      transactionTimer = setTimeout(() => {
        expired = true;
        reject(Object.assign(new Error('Database transaction deadline exceeded'), { code: '57014' }));
      }, Math.max(0, deadline - performance.now()));
    })]);
  } finally {
    if (transactionTimer) clearTimeout(transactionTimer);
    client.release(!canReuse);
  }
}
