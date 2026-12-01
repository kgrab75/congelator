import { applyDecorators, HttpCode } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { ReferenceObject, SchemaObject } from '@nestjs/swagger';

type Schema = SchemaObject | ReferenceObject;

export const textField = { type: 'string' } satisfies SchemaObject;
export const emailField = { type: 'string', format: 'email' } satisfies SchemaObject;
export const timestampField = { type: 'string', format: 'date-time' } satisfies SchemaObject;

export function objectSchema<Fields extends Record<string, Schema>>(
  properties: Fields, required?: (keyof Fields & string)[],
) {
  return { type: 'object', properties, required: required ?? Object.keys(properties), additionalProperties: false };
}

export function arraySchema(items: Schema) {
  return { type: 'array', items };
}

export function schemaRef(name: string) {
  return { $ref: `#/components/schemas/${name}` };
}

export function jsonOperation(operationId: string, status: number, response?: Schema, request?: Schema) {
  return applyDecorators(
    HttpCode(status),
    ApiOperation({ operationId, tags: ['Congelator UI'] }),
    ApiResponse({ status, description: 'Success', ...(response && { schema: response }) }),
    ...(request ? [ApiBody({ schema: request })] : []),
  );
}
