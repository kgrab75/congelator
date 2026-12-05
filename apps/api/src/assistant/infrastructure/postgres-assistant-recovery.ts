import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { lockActiveSession } from '../../auth/infrastructure/active-session.js';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import type {
  AssistantRecoveryClaim, AssistantRecoveryJournal, AssistantRecoveryRequest, AssistantRecoveryResume,
  AssistantRecoveryScope, AssistantRecoveryStatus, AssistantRecoveryStore,
} from '../application/recovery.js';

const journalSchema = z.strictObject({
  plan: z.strictObject({ value: z.record(z.string(), z.unknown()), expiresAt: z.iso.datetime({ offset: true }) }).nullable(),
  receipt: z.string().min(1).nullable(),
});
const acquiredSchema = z.strictObject({ status: z.literal('acquired'), journal: journalSchema });
const completedSchema = z.strictObject({ status: z.literal('completed'), answer: z.string().min(1) });
const claimFailureSchema = z.strictObject({ status: z.enum(['busy', 'conflict', 'unavailable']) });
const claimSchema = z.union([acquiredSchema, completedSchema, claimFailureSchema]);
const resumeSchema = z.union([acquiredSchema.extend({ message: z.string().min(1) }), completedSchema, claimFailureSchema]);
const statusSchema = z.union([
  completedSchema,
  z.strictObject({ status: z.enum(['unknown', 'pending', 'received', 'unavailable']) }),
]);
const unavailable = { status: 'unavailable' } as const;

function scopeParameters({ householdId, conversationId, requestId, runId }: AssistantRecoveryScope) {
  return [householdId, conversationId, requestId, runId];
}

async function queryValue(client: PoolClient, statement: string, parameters: readonly unknown[]): Promise<unknown> {
  const { rows: [row] } = await client.query<{ result: unknown }>(statement, [...parameters]);
  return row?.result;
}

export class PostgresAssistantRecovery implements AssistantRecoveryStore {
  constructor(private readonly pool: Pool) {}

  generation(actor: string, householdId: string, sessionId: string): Promise<string | null> {
    return this.withAuthorizedSession(actor, householdId, sessionId, null, async (client) => z.uuid().nullable().parse(
      await queryValue(client, 'SELECT app.assistant_recovery_generation($1) AS result', [householdId]),
    ));
  }

  deleteGeneration(actor: string, householdId: string, sessionId: string, conversationId: string): Promise<boolean> {
    return this.withAuthorizedSession(actor, householdId, sessionId, false, async (client) => (
      await queryValue(client, 'SELECT app.delete_assistant_conversation_generation($1, $2) AS result', [householdId, conversationId]) === true
    ));
  }

  claim(input: AssistantRecoveryRequest): Promise<AssistantRecoveryClaim> {
    return this.withAuthorizedSession(input.actor, input.householdId, input.sessionId, unavailable, async (client) => claimSchema.parse(
      await queryValue(client, 'SELECT app.claim_assistant_recovery($1, $2, $3, $4, $5) AS result', [...scopeParameters(input), input.message]),
    ));
  }

  resume(input: AssistantRecoveryScope): Promise<AssistantRecoveryResume> {
    return this.withAuthorizedSession(input.actor, input.householdId, input.sessionId, unavailable, async (client) => resumeSchema.parse(
      await queryValue(client, 'SELECT app.claim_assistant_recovery($1, $2, $3, $4, NULL) AS result', scopeParameters(input)),
    ));
  }

  status(input: Omit<AssistantRecoveryScope, 'runId'>): Promise<AssistantRecoveryStatus> {
    return this.withAuthorizedSession(input.actor, input.householdId, input.sessionId, unavailable, async (client) => statusSchema.parse(
      await queryValue(client, 'SELECT app.assistant_recovery_status($1, $2, $3) AS result', [input.householdId, input.conversationId, input.requestId]),
    ));
  }

  complete(input: AssistantRecoveryRequest & { assistantMessage: string; items: unknown[] }): Promise<boolean> {
    return this.withAuthorizedSession(input.actor, input.householdId, input.sessionId, false, async (client) => (
      await queryValue(client, 'SELECT app.complete_assistant_recovery($1, $2, $3, $4, $5, $6, $7::jsonb) AS result', [
        ...scopeParameters(input), input.message, input.assistantMessage, JSON.stringify(input.items),
      ]) === true
    ));
  }

  /** Call these methods within the actor, household and active session transaction. */
  async readInTransaction(client: PoolClient, scope: AssistantRecoveryScope): Promise<AssistantRecoveryJournal | null> {
    return journalSchema.nullable().parse(
      await queryValue(client, 'SELECT app.read_assistant_recovery($1, $2, $3, $4) AS result', scopeParameters(scope)),
    );
  }

  async prepareInTransaction(
    client: PoolClient, scope: AssistantRecoveryScope, plan: Record<string, unknown>,
  ): Promise<AssistantRecoveryJournal | null> {
    return journalSchema.nullable().parse(await queryValue(
      client, 'SELECT app.prepare_assistant_recovery($1, $2, $3, $4, $5::jsonb) AS result', [...scopeParameters(scope), JSON.stringify(plan)],
    ));
  }

  async receiptInTransaction(client: PoolClient, scope: AssistantRecoveryScope, answer: string): Promise<boolean> {
    return await queryValue(
      client, 'SELECT app.record_assistant_recovery_receipt($1, $2, $3, $4, $5) AS result', [...scopeParameters(scope), answer],
    ) === true;
  }

  private withAuthorizedSession<T>(
    actor: string, householdId: string, sessionId: string, denied: T, work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const authorized = await queryValue(client, 'SELECT app.lock_assistant_action_scope($1) AS result', [householdId]);
      if (authorized !== true || !await lockActiveSession(client, actor, sessionId)) return denied;
      return work(client);
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
}
