import { z } from 'zod';
import type { AssistantRecoveryJournal, AssistantRecoveryRequest, AssistantRecoveryScope } from './recovery.js';

const tool = z.strictObject({ tool: z.enum(['inventory', 'products', 'freezers', 'history']) });
const message = z.string().min(1);
const runFailureCode = z.enum(['unavailable', 'busy', 'provider_outcome_unknown', 'provider_result_unavailable']);
export type AssistantRunFailureCode = z.infer<typeof runFailureCode>;
const eventEnvelope = z.strictObject({ version: z.literal(1), sequence: z.number().int().positive() });
const eventPayloads = {
  'text.delta': z.strictObject({ delta: message }),
  'tool.started': tool,
  'tool.completed': tool,
  component: z.strictObject({ kind: z.literal('inventory'), count: z.number().int().nonnegative() }),
  clarification: z.strictObject({
    clarificationId: z.uuid().optional(),
    slots: z.array(z.number().int().min(1).max(50)).max(5).optional(),
    message,
  }),
  confirmation: z.strictObject({ actionId: z.uuid(), message }),
  usage: z.strictObject({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative() }),
  completed: z.strictObject({ message }),
  error: z.strictObject({ code: z.enum([...runFailureCode.options, 'interrupted']) }),
};

export type AssistantRunEventBody = {
  [Event in keyof typeof eventPayloads]: { type: Event; payload: z.infer<(typeof eventPayloads)[Event]> }
}[keyof typeof eventPayloads];

function event<Event extends keyof typeof eventPayloads>(type: Event) {
  return eventEnvelope.extend({ type: z.literal(type), payload: eventPayloads[type] });
}

export const assistantRunEventSchema = z.discriminatedUnion('type', [
  event('text.delta'), event('tool.started'), event('tool.completed'), event('component'),
  event('clarification'), event('confirmation'), event('usage'), event('completed'), event('error'),
]);

export type AssistantRunEvent = z.infer<typeof assistantRunEventSchema>;
export type AssistantToolName = z.infer<typeof tool>['tool'];
export type AssistantUsage = z.infer<typeof eventPayloads.usage>;
export type AssistantInteraction = Extract<AssistantRunEventBody, { type: 'clarification' | 'confirmation' }>;

export interface AssistantRunStore {
  start(input: AssistantRecoveryRequest): Promise<
    { status: 'acquired'; journal: AssistantRecoveryJournal } | { status: 'existing' | 'busy' | 'conflict' | 'unavailable' }
  >;
  append(input: AssistantRecoveryScope, events: readonly AssistantRunEventBody[]): Promise<boolean>;
  fail(input: AssistantRecoveryScope, code: AssistantRunFailureCode): Promise<void>;
}
