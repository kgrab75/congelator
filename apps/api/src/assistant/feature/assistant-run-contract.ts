import { z } from 'zod';
import { arraySchema, objectSchema, schemaRef, textField } from '../../http/public-contract.js';
import { assistantRunEventSchema } from '../application/run-events.js';

export const uuidField = { type: 'string', format: 'uuid' };
export const runIdentitySchema = objectSchema({ conversationId: uuidField, requestId: uuidField });
export const runInputSchema = objectSchema({
  ...runIdentitySchema.properties, message: { ...textField, maxLength: 1000 },
});
export const runStartedSchema = objectSchema({ runId: uuidField });
export const runStatusSchema = objectSchema({
  status: { type: 'string', enum: ['running', 'completed', 'error'] },
  events: arraySchema(schemaRef('AssistantRunEvent')),
});

export const assistantRunSchemas = {
  AssistantRunEvent: z.toJSONSchema(assistantRunEventSchema, { target: 'openapi-3.0' }),
};
