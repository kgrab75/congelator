import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { lockActiveSession } from '../../auth/infrastructure/active-session.js';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import type { Preference } from '../domain/preference.js';

const item = z.strictObject({ id: z.uuid(), scope: z.enum(['PERSONAL', 'HOUSEHOLD']), kind: z.literal('HABIT'),
  value: z.string(), provenance: z.enum(['DECLARED', 'INFERRED']) });
export type StoredPreference = z.infer<typeof item>;

export class PostgresPreferences {
  constructor(private readonly pool: Pool) {}

  private transaction<T>(actor: string, householdId: string, sessionId: string, denied: T, work: (client: PoolClient) => Promise<T>) {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const lock = await client.query<{ result: boolean }>('SELECT app.lock_assistant_action_scope($1) AS result', [householdId]);
      if (lock.rows[0]?.result !== true || !await lockActiveSession(client, actor, sessionId)) return denied;
      return work(client);
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }

  list(actor: string, householdId: string, sessionId: string): Promise<StoredPreference[] | null> {
    return this.transaction(actor, householdId, sessionId, null as StoredPreference[] | null, async (client) => {
      const result = await client.query<{ result: unknown }>('SELECT app.list_preferences($1) AS result', [householdId]);
      return z.array(item).nullable().parse(result.rows[0]?.result);
    });
  }

  stage(actor: string, householdId: string, sessionId: string, conversationId: string, preference: Preference) {
    const proposalId = randomUUID();
    return this.transaction(actor, householdId, sessionId, null as string | null, async (client) => {
      const result = await client.query<{ result: boolean }>('SELECT app.stage_preference($1,$2,$3,$4,$5,$6,$7,$8) AS result',
        [householdId, conversationId, sessionId, proposalId, preference.scope, preference.kind, preference.value, preference.provenance]);
      return result.rows[0]?.result === true ? proposalId : null;
    });
  }

  decide(actor: string, householdId: string, sessionId: string, conversationId: string, proposalId: string, accepted: boolean) {
    return this.transaction(actor, householdId, sessionId, 'UNAVAILABLE', async (client) => {
      const result = await client.query<{ result: string }>('SELECT app.decide_preference($1,$2,$3,$4,$5) AS result',
        [householdId, conversationId, sessionId, proposalId, accepted]);
      return z.enum(['CONFIRMED', 'REJECTED', 'EXPIRED', 'UNAVAILABLE']).parse(result.rows[0]?.result);
    });
  }

  update(actor: string, householdId: string, sessionId: string, preferenceId: string, value: string) {
    return this.transaction(actor, householdId, sessionId, null as StoredPreference | null, async (client) => {
      const result = await client.query<{ result: unknown }>('SELECT app.update_preference($1,$2,$3) AS result', [householdId, preferenceId, value]);
      return item.nullable().parse(result.rows[0]?.result);
    });
  }

  delete(actor: string, householdId: string, sessionId: string, preferenceId: string) {
    return this.transaction(actor, householdId, sessionId, false, async (client) => {
      const result = await client.query<{ result: boolean }>('SELECT app.delete_preference($1,$2) AS result', [householdId, preferenceId]);
      return result.rows[0]?.result === true;
    });
  }
}
