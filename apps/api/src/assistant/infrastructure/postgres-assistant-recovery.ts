import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { lockActiveSession } from '../../auth/infrastructure/active-session.js';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import type {
  AssistantRecoveryClaim, AssistantRecoveryJournal, AssistantRecoveryRequest, AssistantRecoveryResume,
  AssistantRecoveryScope, AssistantRecoveryStatus, AssistantRecoveryStore,
} from '../application/recovery.js';
import { assistantRunEventSchema } from '../application/run-events.js';
import type { AssistantRunEventBody, AssistantRunFailureCode, AssistantRunStore } from '../application/run-events.js';

const journalSchema = z.strictObject({
  plan: z.strictObject({ value: z.record(z.string(), z.unknown()), expiresAt: z.iso.datetime({ offset: true }) }).nullable(),
  receipt: z.string().min(1).nullable(),
});
const acquiredSchema = z.strictObject({ status: z.literal('acquired'), journal: journalSchema });
const completedSchema = z.strictObject({ status: z.literal('completed'), answer: z.string().min(1) });
const claimFailureSchema = z.strictObject({ status: z.enum(['busy', 'conflict', 'unavailable']) });
const claimSchema = z.union([acquiredSchema, completedSchema, claimFailureSchema]);
const resumeSchema = z.union([acquiredSchema.extend({ message: z.string().min(1), streaming: z.literal(true).optional() }),
  completedSchema, claimFailureSchema]);
const statusSchema = z.union([
  completedSchema,
  z.strictObject({ status: z.enum(['unknown', 'pending', 'received', 'unavailable', 'session_replaced']) }),
]);
const unavailable = { status: 'unavailable' } as const;
const startSchema = z.union([acquiredSchema, claimFailureSchema, z.strictObject({ status: z.literal('existing') })]);
const streamSchema = z.strictObject({
  events: z.array(z.unknown()).max(129),
  status: z.enum(['running', 'completed', 'error']),
}).nullable();

function scopeParameters({ householdId, conversationId, requestId, runId }: AssistantRecoveryScope) {
  return [householdId, conversationId, requestId, runId];
}

async function queryValue(client: PoolClient, statement: string, parameters: readonly unknown[]): Promise<unknown> {
  const { rows: [row] } = await client.query<{ result: unknown }>(statement, [...parameters]);
  return row?.result;
}

export class PostgresAssistantRecovery implements AssistantRecoveryStore, AssistantRunStore {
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
      await queryValue(client, 'SELECT app.claim_assistant_request($1, $2, $3, $4, $5, $6) AS result',
        [...scopeParameters(input), input.sessionId, input.message]),
    ));
  }

  resume(input: AssistantRecoveryScope): Promise<AssistantRecoveryResume> {
    return this.withAuthorizedSession(input.actor, input.householdId, input.sessionId, unavailable, async (client) => resumeSchema.parse(
      await queryValue(client, 'SELECT app.claim_assistant_request($1, $2, $3, $4, $5, NULL) AS result',
        [...scopeParameters(input), input.sessionId]),
    ));
  }

  status(input: Omit<AssistantRecoveryScope, 'runId'>): Promise<AssistantRecoveryStatus> {
    return this.withAuthorizedSession(input.actor, input.householdId, input.sessionId, unavailable, async (client) => statusSchema.parse(
      await queryValue(client, 'SELECT app.assistant_request_status($1, $2, $3, $4) AS result',
        [input.householdId, input.conversationId, input.requestId, input.sessionId]),
    ));
  }

  discard({ actor, householdId, sessionId, conversationId, requestId }: Omit<AssistantRecoveryScope, 'runId'>): Promise<boolean> {
    return this.withAuthorizedSession(actor, householdId, sessionId, false, async (client) => (
      await queryValue(client, 'SELECT app.discard_assistant_recovery($1, $2, $3, $4) AS result',
        [householdId, conversationId, requestId, sessionId]) === true
    ));
  }

  complete(input: AssistantRecoveryRequest & { assistantMessage: string; items: unknown[] }): Promise<boolean> {
    return this.withAuthorizedSession(input.actor, input.householdId, input.sessionId, false, async (client) => (
      await queryValue(client, 'SELECT app.complete_assistant_recovery($1, $2, $3, $4, $5, $6, $7::jsonb) AS result', [
        ...scopeParameters(input), input.message, input.assistantMessage, JSON.stringify(input.items),
      ]) === true
    ));
  }

  start(input: AssistantRecoveryRequest): ReturnType<AssistantRunStore['start']> {
    return this.withAuthorizedSession(input.actor, input.householdId, input.sessionId, unavailable, async (client) => startSchema.parse(
      await queryValue(client, 'SELECT app.start_assistant_stream($1, $2, $3, $4, $5, $6) AS result',
        [...scopeParameters(input), input.sessionId, input.message]),
    ));
  }

  append(input: AssistantRecoveryScope, events: readonly AssistantRunEventBody[]): Promise<boolean> {
    return this.withAuthorizedSession(input.actor, input.householdId, input.sessionId, false, (client) => (
      this.appendInTransaction(client, input, events)
    ));
  }

  async appendInTransaction(client: PoolClient, input: AssistantRecoveryScope, events: readonly AssistantRunEventBody[]): Promise<boolean> {
    for (const event of events) assistantRunEventSchema.parse({ version: 1, sequence: 1, ...event });
    return await queryValue(client, 'SELECT app.append_assistant_stream($1, $2, $3, $4, $5, $6::jsonb) AS result',
      [...scopeParameters(input), input.sessionId, JSON.stringify(events)]) === true;
  }

  async fail(input: AssistantRecoveryScope, code: AssistantRunFailureCode): Promise<void> {
    await this.withAuthorizedSession(input.actor, input.householdId, input.sessionId, undefined, async (client) => {
      await queryValue(client, 'SELECT app.fail_assistant_stream($1, $2, $3, $4, $5, $6) AS result',
        [...scopeParameters(input), input.sessionId, code]);
    });
  }

  async readStream({ actor, householdId, sessionId, conversationId, requestId }: Omit<AssistantRecoveryScope, 'runId'>) {
    return withDatabaseActor(this.pool, actor, async (client) => {
      if (!await lockActiveSession(client, actor, sessionId)) return null;
      const stream = streamSchema.parse(await queryValue(client, 'SELECT app.read_assistant_stream($1, $2, $3, $4) AS result',
        [householdId, conversationId, requestId, sessionId]));
      if (!stream) return null;
      const events = stream.events.map((body, index) => assistantRunEventSchema.parse({
        ...z.record(z.string(), z.unknown()).parse(body), version: 1, sequence: index + 1,
      }));
      return { status: stream.status, events };
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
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
