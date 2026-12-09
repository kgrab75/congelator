import { randomUUID } from 'node:crypto';
import type { Client, Pool, PoolClient } from 'pg';
import { expect, it } from 'vitest';
import type { AssistantRecoveryRequest } from '../src/assistant/application/recovery.ts';
import { withDatabaseActor } from '../src/persistence/actor-transaction.ts';

interface Fixture {
  actor: string;
  householdId: string;
  sessionId: string;
}

export function registerAssistantRecoveryJournalTests(
  createFixture: () => Promise<Fixture>, runtime: () => Pool, bootstrap: () => Client,
) {
  async function setup() {
    const { PostgresAssistantRecovery } = await import(
      new URL('../dist/assistant/infrastructure/postgres-assistant-recovery.js', import.meta.url).href
    ) as typeof import('../src/assistant/infrastructure/postgres-assistant-recovery.js');
    const repository = new PostgresAssistantRecovery(runtime());
    const fixture = await createFixture();
    const conversationId = await repository.generation(fixture.actor, fixture.householdId, fixture.sessionId);
    if (!conversationId) throw new Error('Recovery fixture could not create a conversation');
    const request: AssistantRecoveryRequest = { ...fixture, conversationId, requestId: randomUUID(), runId: randomUUID(), message: 'Ajoute une portion' };
    const transaction = <T>(work: (client: PoolClient) => Promise<T>) => withDatabaseActor(runtime(), request.actor, work);
    return { repository, request, transaction };
  }

  it('scopes request identity to the original message, conversation, household, actor and live session', async () => {
    const { repository, request } = await setup();
    const second = await createFixture();
    const secondConversationId = await repository.generation(second.actor, second.householdId, second.sessionId);
    if (!secondConversationId) throw new Error('Recovery fixture could not create a second conversation');
    const differentHousehold = { ...request, ...second, conversationId: secondConversationId, runId: randomUUID() };
    expect(await repository.status(request)).toEqual({ status: 'unknown' });
    expect(await repository.resume(request)).toEqual({ status: 'unavailable' });
    expect(await repository.status(request)).toEqual({ status: 'unknown' });
    expect(await repository.claim(request)).toEqual({ status: 'acquired', journal: { plan: null, receipt: null } });
    expect(await repository.status(request)).toEqual({ status: 'pending' });
    expect(await repository.claim({ ...request, runId: randomUUID(), message: 'Ajoute deux portions' })).toEqual({ status: 'conflict' });
    expect(await repository.claim(differentHousehold)).toEqual({ status: 'conflict' });
    expect(await repository.status(differentHousehold)).toEqual({ status: 'unknown' });
    expect(await repository.resume(differentHousehold)).toEqual({ status: 'unavailable' });
    expect(await repository.status({ ...request, actor: 'different-recovery-actor' })).toEqual({ status: 'unavailable' });
    await runtime().query('DELETE FROM auth.session WHERE id = $1', [request.sessionId]);
    expect(await repository.status(request)).toEqual({ status: 'unavailable' });
    expect(await repository.resume({ ...request, runId: randomUUID() })).toEqual({ status: 'unavailable' });
    await expect(runtime().query('SELECT * FROM app.assistant_request_journal')).rejects.toMatchObject({ code: '42501' });
  });

  it('serializes simultaneous claims for the same logical request', async () => {
    const { repository, request } = await setup();
    const other = { ...request, runId: randomUUID() };
    const claims = await Promise.all([repository.claim(request), repository.claim(other)]);
    expect(claims.filter(({ status }) => status === 'acquired')).toHaveLength(1);
    expect(claims.filter(({ status }) => status === 'busy')).toHaveLength(1);
    expect((await bootstrap().query('SELECT 1 FROM app.assistant_request_journal WHERE request_id = $1', [request.requestId])).rowCount).toBe(1);
  });

  it.each([false, true])('discards a replaced synchronous request and preserves its committed receipt (%s)', async (committed) => {
    const { repository, request, transaction } = await setup();
    const replacement = { ...request, sessionId: (await createFixture()).sessionId, runId: randomUUID() };
    const receipt = 'Action déjà enregistrée.';
    expect(await repository.claim(request)).toMatchObject({ status: 'acquired' });
    expect(await repository.discard(request)).toBe(false);
    if (committed) {
      expect(await transaction((client) => repository.receiptInTransaction(client, request, receipt))).toBe(true);
    } else {
      expect(await transaction((client) => repository.prepareInTransaction(client, request, { frozen: true })))
        .toMatchObject({ plan: { value: { frozen: true } }, receipt: null });
    }
    expect(await repository.status(replacement)).toEqual({ status: 'session_replaced' });
    expect(await repository.resume(replacement)).toEqual({ status: 'unavailable' });
    expect(await Promise.all([repository.discard(replacement), repository.discard(replacement)])).toEqual([true, true]);
    expect(await repository.resume(replacement)).toEqual({ status: 'unavailable' });
    const after = await repository.resume({ ...request, runId: randomUUID() });
    expect(after).toEqual({ status: 'completed', answer: committed ? receipt : expect.stringContaining('a été abandonnée') });
    expect(await transaction((client) => repository.readInTransaction(client, request))).toBeNull();
    expect((await bootstrap().query(`SELECT assistant_message FROM app.assistant_conversation_turn
      WHERE conversation_id = $1`, [request.conversationId])).rows).toEqual(committed ? [{ assistant_message: receipt }] : []);
  });

  it('finalizes a committed receipt before allowing another tab to start the next turn', async () => {
    const { repository, request, transaction } = await setup();
    const receipt = 'Précise le produit demandé.';
    expect(await repository.claim(request)).toMatchObject({ status: 'acquired' });
    expect(await transaction((client) => repository.receiptInTransaction(client, request, receipt))).toBe(true);

    const next = { ...request, requestId: randomUUID(), runId: randomUUID(), message: 'Que reste-t-il ?' };
    const other = { ...next, requestId: randomUUID(), runId: randomUUID() };
    expect(await repository.claim(next)).toEqual({ status: 'busy' });
    expect(await repository.resume({ ...request, runId: randomUUID() })).toEqual({ status: 'busy' });
    await bootstrap().query('UPDATE app.assistant_conversation SET lease_expires_at = pg_catalog.clock_timestamp() WHERE id = $1', [request.conversationId]);

    const legacy = await transaction((client) => client.query('SELECT status FROM app.claim_assistant_run($1, $2)', [request.householdId, randomUUID()]));
    expect(legacy.rows).toEqual([{ status: 'busy' }]);
    const claims = await Promise.all([repository.claim(next), repository.claim(other)]);
    expect(claims.map(({ status }) => status).sort()).toEqual(['acquired', 'busy']);
    const nextTurn = claims[0]?.status === 'acquired' ? next : other;
    expect(await repository.status(request)).toEqual({ status: 'completed', answer: receipt });
    expect(await repository.complete({ ...nextTurn, assistantMessage: 'Voici le stock.', items: [] })).toBe(true);
    expect(await repository.resume({ ...request, runId: randomUUID() })).toEqual({ status: 'completed', answer: receipt });
    expect((await bootstrap().query(`
      SELECT user_message, assistant_message FROM app.assistant_conversation_turn
      WHERE conversation_id = $1 ORDER BY sequence
    `, [request.conversationId])).rows).toEqual([
      { user_message: request.message, assistant_message: receipt },
      { user_message: nextTurn.message, assistant_message: 'Voici le stock.' },
    ]);
  });

  it('fences deletion by generation and denies receipt finalization for a revoked session', async () => {
    const { repository, request, transaction } = await setup();
    expect(await repository.claim(request)).toMatchObject({ status: 'acquired' });
    expect(await transaction((client) => repository.receiptInTransaction(client, request, 'Appliqué.'))).toBe(true);
    await transaction((client) => client.query('SELECT app.release_assistant_run($1, $2, $3)', [request.householdId, request.conversationId, request.runId]));
    await runtime().query('DELETE FROM auth.session WHERE id = $1', [request.sessionId]);
    expect(await repository.claim({ ...request, requestId: randomUUID(), runId: randomUUID() })).toEqual({ status: 'unavailable' });
    expect(await repository.resume({ ...request, runId: randomUUID() })).toEqual({ status: 'unavailable' });
    expect((await bootstrap().query('SELECT final_answer FROM app.assistant_request_journal WHERE request_id = $1', [request.requestId])).rows)
      .toEqual([{ final_answer: null }]);

    const deleteGeneration = (generation: string) => transaction(async (client) => {
      const { rows: [row] } = await client.query('SELECT app.delete_assistant_conversation_generation($1, $2) AS deleted', [request.householdId, generation]);
      return row.deleted;
    });
    expect(await deleteGeneration(request.conversationId)).toBe(true);
    const { rows: [{ id: replacement }] } = await bootstrap().query(
      'INSERT INTO app.assistant_conversation (household_id, user_id) VALUES ($1, $2) RETURNING id AS id', [request.householdId, request.actor],
    );
    await bootstrap().query(`
      INSERT INTO app.assistant_conversation_turn (conversation_id, sequence, user_message, assistant_message, items)
      VALUES ($1, 1, 'Nouvelle demande', 'Nouvelle réponse', '[]')
    `, [replacement]);
    expect(await deleteGeneration(request.conversationId)).toBe(false);
    expect((await bootstrap().query('SELECT assistant_message FROM app.assistant_conversation_turn WHERE conversation_id = $1', [replacement])).rows)
      .toEqual([{ assistant_message: 'Nouvelle réponse' }]);
    expect((await bootstrap().query('SELECT 1 FROM app.assistant_request_journal WHERE request_id = $1', [request.requestId])).rowCount).toBe(0);
  });

  it('rolls back the effect and receipt together and resumes its frozen plan with a new attempt', async () => {
    const { repository, request, transaction } = await setup();
    expect(await repository.claim(request)).toMatchObject({ status: 'acquired' });
    const clarificationId = randomUUID();
    const plan = { clarificationId };
    const receipt = 'Précise le produit demandé.';
    const prepared = await transaction((client) => repository.prepareInTransaction(client, request, plan));
    expect(prepared).toEqual({ plan: { value: plan, expiresAt: expect.any(String) }, receipt: null });
    expect(await transaction((client) => repository.prepareInTransaction(client, request, { clarificationId: randomUUID() }))).toEqual(prepared);
    expect(await repository.complete({ ...request, assistantMessage: receipt, items: [] })).toBe(false);

    const saveEffectAndReceipt = async (client: PoolClient, attempt: AssistantRecoveryRequest) => {
      const progress = { applied: [], remaining: [] };
      expect((await client.query<{ saved: boolean }>(
        "SELECT app.save_assistant_clarification($1, $2, 0, 'OPEN', $3::jsonb) AS saved",
        [request.householdId, clarificationId, JSON.stringify(progress)],
      )).rows).toEqual([{ saved: true }]);
      expect(await repository.receiptInTransaction(client, attempt, receipt)).toBe(true);
    };
    await expect(transaction(async (client) => {
      await saveEffectAndReceipt(client, request);
      throw new Error('Crash before commit');
    })).rejects.toThrow('Crash before commit');
    expect(await repository.status(request)).toEqual({ status: 'pending' });
    await bootstrap().query('UPDATE app.assistant_conversation SET lease_expires_at = pg_catalog.clock_timestamp() WHERE id = $1', [request.conversationId]);
    const retry = { ...request, runId: randomUUID() };
    expect(await repository.resume(retry)).toEqual({ status: 'acquired', journal: prepared, message: request.message });
    expect(await transaction((client) => repository.readInTransaction(client, request))).toBeNull();
    await transaction((client) => saveEffectAndReceipt(client, retry));

    expect(await repository.status(request)).toEqual({ status: 'received' });
    await bootstrap().query('UPDATE app.assistant_request_journal SET plan_expires_at = pg_catalog.clock_timestamp() WHERE request_id = $1', [request.requestId]);
    const afterCommit = { ...request, runId: randomUUID() };
    await transaction((client) => client.query('SELECT app.release_assistant_run($1, $2, $3)', [request.householdId, request.conversationId, retry.runId]));
    expect(await repository.resume(afterCommit)).toMatchObject({ status: 'acquired', journal: { receipt }, message: request.message });
    expect(await transaction((client) => repository.readInTransaction(client, afterCommit))).toMatchObject({ receipt });
    expect(await transaction((client) => repository.receiptInTransaction(client, afterCommit, receipt))).toBe(false);
    expect(await repository.complete({ ...afterCommit, assistantMessage: 'Mauvais résultat', items: [] })).toBe(false);
    expect(await repository.complete({ ...afterCommit, message: 'Mauvais message', assistantMessage: receipt, items: [] })).toBe(false);
    expect(await repository.complete({ ...afterCommit, assistantMessage: receipt, items: [] })).toBe(true);
    expect(await repository.resume({ ...request, runId: randomUUID() })).toEqual({ status: 'completed', answer: receipt });
    expect(await repository.status(request)).toEqual({ status: 'completed', answer: receipt });
    expect((await bootstrap().query('SELECT request_message FROM app.assistant_request_journal WHERE request_id = $1', [request.requestId])).rows)
      .toEqual([{ request_message: null }]);
    expect((await bootstrap().query('SELECT assistant_message FROM app.assistant_conversation_turn WHERE conversation_id = $1', [request.conversationId])).rows)
      .toEqual([{ assistant_message: receipt }]);
  });

  it('rejects expired plans and erases request recovery when a conversation is deleted', async () => {
    const { repository, request, transaction } = await setup();
    expect(await repository.claim(request)).toMatchObject({ status: 'acquired' });
    await transaction((client) => repository.prepareInTransaction(client, request, { pendingId: randomUUID() }));
    await bootstrap().query('UPDATE app.assistant_request_journal SET plan_expires_at = pg_catalog.clock_timestamp() WHERE request_id = $1', [request.requestId]);
    expect(await transaction((client) => repository.readInTransaction(client, request))).toBeNull();
    expect(await transaction((client) => repository.receiptInTransaction(client, request, 'Appliqué'))).toBe(false);
    await transaction((client) => client.query('SELECT app.delete_assistant_conversation($1)', [request.householdId]));
    const next = await repository.generation(request.actor, request.householdId, request.sessionId);
    expect(next).not.toBe(request.conversationId);
    expect(await repository.status(request)).toEqual({ status: 'unavailable' });
    expect(await repository.claim({ ...request, runId: randomUUID() })).toEqual({ status: 'unavailable' });
    expect((await bootstrap().query('SELECT 1 FROM app.assistant_request_journal WHERE request_id = $1', [request.requestId])).rowCount).toBe(0);
  });

  it('keeps command IDs after an interrupted stock transaction and replays its committed outcome once', async () => {
    const { PostgresAssistantMutations } = await import(
      new URL('../dist/assistant/infrastructure/postgres-assistant-mutations.js', import.meta.url).href
    ) as typeof import('../src/assistant/infrastructure/postgres-assistant-mutations.js');
    const { repository, request, transaction } = await setup();
    await bootstrap().query('INSERT INTO app.household_product (household_id, id, name) VALUES ($1, $2, $3)',
      [request.householdId, randomUUID(), 'Fraises']);
    await transaction((client) => client.query("SELECT app.create_freezer($1, 'Cuisine', 'custom')", [request.householdId]));
    const mutations = new PostgresAssistantMutations(runtime());
    const interruptedPool = {
      connect: async () => {
        const client = await runtime().connect();
        return {
          release: client.release.bind(client),
          query: async (sql: string, values?: unknown[]) => {
            const result = await client.query(sql, values);
            if (sql.includes('app.record_assistant_recovery_receipt')) throw new Error('Interrupted before stock commit');
            return result;
          },
        };
      },
    } as unknown as Pool;
    const run = (attempt: AssistantRecoveryRequest) => ({
      conversationId: attempt.conversationId, runId: attempt.runId, recovery: attempt,
      deadline: performance.now() + 10_000, signal: new AbortController().signal,
    });
    expect(await repository.claim(request)).toMatchObject({ status: 'acquired' });
    await expect(new PostgresAssistantMutations(interruptedPool).perform(request.actor, request.householdId, request.sessionId, [{
      operation: 'ADD', product: 'Fraises', destination: 'Cuisine', amount: { kind: 'EXACT', value: '1', unit: 'portion' },
    }], run(request))).rejects.toThrow('Interrupted before stock commit');
    expect(await repository.status(request)).toEqual({ status: 'pending' });
    expect((await bootstrap().query('SELECT 1 FROM app.stock_movement WHERE household_id = $1', [request.householdId])).rowCount).toBe(0);
    const journal = await transaction((client) => repository.readInTransaction(client, request));
    expect(journal).toMatchObject({ plan: { value: { effect: { pending: { actionId: expect.any(String), commands: [expect.any(String)] } } } } });
    await bootstrap().query('UPDATE app.assistant_conversation SET lease_expires_at = pg_catalog.clock_timestamp() WHERE id = $1', [request.conversationId]);
    const retry = { ...request, runId: randomUUID() };
    expect(await repository.resume(retry)).toEqual({ status: 'acquired', journal, message: request.message });
    const receipt = await mutations.resume(retry.actor, retry.householdId, retry.sessionId, run(retry));
    expect(receipt).toContain('enregistrée');
    expect(await repository.status(request)).toEqual({ status: 'received' });
    await transaction((client) => client.query('SELECT app.release_assistant_run($1, $2, $3)', [request.householdId, request.conversationId, retry.runId]));
    const afterCommit = { ...request, runId: randomUUID() };
    expect(await repository.resume(afterCommit)).toMatchObject({ status: 'acquired', journal: { receipt } });
    expect(await mutations.resume(afterCommit.actor, afterCommit.householdId, afterCommit.sessionId, run(afterCommit))).toBe(receipt);
    expect(await repository.complete({ ...afterCommit, assistantMessage: receipt, items: [] })).toBe(true);
    const { rows: [{ id: actionId, command_ids: commands }] } = await bootstrap().query(
      'SELECT id, command_ids FROM app.assistant_pending_action WHERE household_id = $1', [request.householdId],
    );
    expect(journal).toMatchObject({ plan: { value: { effect: { pending: { actionId, commands } } } } });
    expect((await bootstrap().query('SELECT source FROM app.stock_movement WHERE household_id = $1', [request.householdId])).rows)
      .toEqual([{ source: 'ASSISTANT' }]);
  });
}
