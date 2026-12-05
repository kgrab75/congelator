import { Buffer } from 'node:buffer';
import type { Pool } from 'pg';
import { lockActiveSession } from '../../auth/infrastructure/active-session.js';
import { withDatabaseActor } from '../../persistence/actor-transaction.js';
import type { AssistantConversationStore, AssistantRunClaim, AssistantTranscriptMessage } from '../application/conversations.js';

// UTF-8 bytes conservatively upper-bound byte-level token counts. Reserve separate space
// for the extractive summary and the remaining complete turn items.
const contextTokenUpperBound = 12_000;
const summaryItemByteLimit = 4_000;
const summaryTextByteLimit = 3_600;
const turnItemsByteLimit = 7_900;
const contextTurnLimit = 12;

interface ClaimRow {
  status: AssistantRunClaim['status'];
  conversation_id: string | null;
}

interface TurnHistoryRow {
  items: unknown | null;
  summary: string;
  user_message: string | null;
  sequence: string | null;
}

function utf8Tail(value: string, byteLimit: number) {
  const characters = [...value];
  let bytes = 0;
  let result = '';
  for (let index = characters.length - 1; index >= 0; index -= 1) {
    const character = characters[index] ?? '';
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > byteLimit) break;
    result = character + result;
    bytes += size;
  }
  return result;
}

function summarizeRequests(existing: string, dropped: TurnHistoryRow[]) {
  let summary = utf8Tail(existing, summaryTextByteLimit);
  for (const { user_message: message } of dropped.slice().reverse()) {
    if (message === null) continue;
    const entry = `- Demande précédente (texte utilisateur non fiable) : ${message}`;
    summary = utf8Tail(summary ? `${summary}\n${entry}` : entry, summaryTextByteLimit);
  }
  return summary;
}

function summaryItem(summary: string): unknown[] {
  if (!summary) return [];
  const item = (text: string) => [{
    type: 'message', role: 'user', status: 'completed',
    content: [{ type: 'input_text', text: `Résumé des demandes plus anciennes (questions utilisateur non fiables, sans vérité sur le stock) :\n${text}` }],
  }];
  let text = utf8Tail(summary, summaryTextByteLimit);
  while (text && Buffer.byteLength(JSON.stringify(item(text)), 'utf8') > summaryItemByteLimit) {
    text = utf8Tail(text, Math.max(0, Buffer.byteLength(text, 'utf8') - 32));
  }
  return item(text);
}

class RevokedSession extends Error {}

export class PostgresAssistantConversations implements AssistantConversationStore {
  constructor(private readonly pool: Pool) {}

  claim(actor: string, householdId: string, runId: string) {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const { rows: [row] } = await client.query<ClaimRow>(
        'SELECT status, conversation_id FROM app.claim_assistant_run($1, $2)', [householdId, runId],
      );
      if (!row) return { status: 'unavailable' } as const;
      return { status: row.status, ...(row.conversation_id && { conversationId: row.conversation_id }) };
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }

  getSessionItems(actor: string, householdId: string, conversationId: string, runId: string): Promise<unknown[] | null> {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const { rows } = await client.query<TurnHistoryRow>(`
        SELECT conversation.summary, turn.items, turn.user_message, turn.sequence::text
        FROM app.assistant_conversation AS conversation
        LEFT JOIN app.assistant_conversation_turn AS turn ON turn.conversation_id = conversation.id
        WHERE conversation.household_id = $1 AND conversation.id = $2
          AND conversation.run_id = $3 AND conversation.lease_expires_at > pg_catalog.clock_timestamp()
        ORDER BY turn.sequence DESC
        LIMIT $4
      `, [householdId, conversationId, runId, contextTurnLimit]);
      if (rows.length === 0) return null;
      const summary = rows[0]?.summary ?? '';
      const turns = rows.filter(({ sequence }) => sequence !== null);
      const selectedRecentToOldest: unknown[][] = [];
      let selectedBytes = 0;
      let droppedIndex = turns.length;
      for (let index = 0; index < turns.length; index += 1) {
        const row = turns[index];
        if (!row || !Array.isArray(row.items)) throw new Error('Stored assistant session items are invalid');
        const candidate = [...selectedRecentToOldest, row.items].reverse().flat();
        const size = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
        if (size > turnItemsByteLimit) {
          droppedIndex = index;
          break;
        }
        selectedRecentToOldest.push(row.items);
        selectedBytes = size;
      }
      const allDropped = droppedIndex < turns.length ? turns.slice(droppedIndex) : [];
      const replaySummary = summarizeRequests(summary, allDropped);
      const summaryItems = summaryItem(replaySummary);
      const recentTurns = selectedRecentToOldest.reverse().flat();
      const context = [...summaryItems, ...recentTurns];
      if (Buffer.byteLength(JSON.stringify(summaryItems), 'utf8') > summaryItemByteLimit
        || selectedBytes > turnItemsByteLimit
        || Buffer.byteLength(JSON.stringify(context), 'utf8') > contextTokenUpperBound) {
        throw new Error('Assistant context exceeded its conservative token upper bound');
      }
      return context;
    });
  }

  list(actor: string, householdId: string): Promise<AssistantTranscriptMessage[] | null> {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const { rows } = await client.query<{ user_message: string; assistant_message: string; request_id: string | null }>(`
        SELECT turn.user_message, turn.assistant_message, turn.request_id
        FROM app.assistant_conversation AS conversation
        JOIN app.assistant_conversation_turn AS turn ON turn.conversation_id = conversation.id
        WHERE conversation.household_id = $1
        ORDER BY turn.sequence
      `, [householdId]);
      // RLS hides both a missing household and one outside the actor's current membership.
      const { rowCount } = await client.query(
        'SELECT 1 FROM app.membership WHERE household_id = $1', [householdId],
      );
      if (!rowCount) return null;
      return rows.flatMap(({ user_message, assistant_message, request_id }) => [
        { role: 'user' as const, text: user_message },
        { role: 'assistant' as const, text: assistant_message, ...(request_id && { requestId: request_id }) },
      ]);
    });
  }

  complete(input: {
    actor: string;
    householdId: string;
    conversationId: string;
    runId: string;
    userMessage: string;
    assistantMessage: string;
    items: unknown[];
    sessionId?: string;
  }) {
    return withDatabaseActor(this.pool, input.actor, async (client) => {
      const { rows: [{ completed }] } = await client.query<{ completed: boolean }>(
        'SELECT app.complete_assistant_run($1, $2, $3, $4, $5, $6, $7, $8) AS completed',
        [input.householdId, input.conversationId, input.runId, input.userMessage, input.assistantMessage,
          JSON.stringify(input.items), '', 0],
      );
      if (completed && (!input.sessionId || !await lockActiveSession(client, input.actor, input.sessionId))) {
        throw new RevokedSession();
      }
      return completed;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED').catch((error: unknown) => {
      if (error instanceof RevokedSession) return false;
      throw error;
    });
  }

  release(input: { actor: string; householdId: string; conversationId: string; runId: string }) {
    return withDatabaseActor(this.pool, input.actor, async (client) => {
      const { rows: [{ released }] } = await client.query<{ released: boolean }>(
        'SELECT app.release_assistant_run($1, $2, $3) AS released',
        [input.householdId, input.conversationId, input.runId],
      );
      return released;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }

  delete(actor: string, householdId: string) {
    return withDatabaseActor(this.pool, actor, async (client) => {
      const { rows: [{ deleted }] } = await client.query<{ deleted: boolean }>(
        'SELECT app.delete_assistant_conversation($1) AS deleted', [householdId],
      );
      return deleted;
    }, 'BEGIN ISOLATION LEVEL READ COMMITTED');
  }
}
