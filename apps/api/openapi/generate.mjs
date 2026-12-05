import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { generate } from 'orval';
import { Pool } from 'pg';
import { createApp } from '../dist/app.js';
import { assistantRunSchemas } from '../dist/assistant/feature/assistant-run-contract.js';
import { inventorySchemas } from '../dist/inventory/feature/inventory-contract.js';
import { catalogSchemas } from '../dist/catalog/feature/catalog-contract.js';
import { freezerSchemas } from '../dist/freezers/feature/freezer-contract.js';
import { householdSchemas } from '../dist/households/feature/household-contract.js';
import { emailField as email, objectSchema as object, schemaRef as ref, textField as string, timestampField as date } from '../dist/http/public-contract.js';

const boolean = { type: 'boolean' };
const user = object({ id: string, name: string, email: string, emailVerified: boolean });
const session = { ...object({ user, session: object({ expiresAt: date }) }), nullable: true };
const oauth = object({ provider: { type: 'string', enum: ['google'] }, callbackURL: string, errorCallbackURL: string, disableRedirect: boolean });

// The application's Express auth wrapper intentionally exposes a subset of Better Auth.
// Describe the responses after its token redaction rather than the upstream auth schema.
const authOperations = [
  ['get', '/api/auth-capabilities', 'authCapabilities', 200, object({ google: boolean })],
  ['get', '/api/auth/session-state', 'getSession', 200, ref('Session')],
  ['post', '/api/auth/sign-in/email', 'signIn', 200, object({ user }), object({ email, password: string })],
  ['post', '/api/auth/sign-up/email', 'signUp', 200, object({ user }), object({ email, name: string, password: string, callbackURL: string })],
  ['post', '/api/auth/sign-out', 'signOut', 200, object({ success: boolean })],
  ['post', '/api/auth/request-password-reset', 'requestPasswordReset', 200, object({ status: boolean }), object({ email, redirectTo: string })],
  ['post', '/api/auth/reset-password', 'resetPassword', 200, object({ status: boolean }), object({ token: string, newPassword: string })],
  ['post', '/api/auth/send-verification-email', 'resendVerification', 200, object({ status: boolean }), object({ email, callbackURL: string })],
  ['post', '/api/auth/sign-in/social', 'signInGoogle', 200, object({ url: string }), oauth],
  ['post', '/api/auth/link-social', 'linkGoogle', 200, object({ url: string }), oauth],
];
const pool = new Pool();
const app = await createApp({ logger: false, abortOnError: false }, {
  handler: () => undefined,
  trustLoopbackProxy: false,
  households: { pool, origin: 'https://contracts.example.test', resolveActor: async () => null },
});
const directory = await mkdtemp(join(tmpdir(), 'congelator-web-contract-'));
try {
  const document = SwaggerModule.createDocument(app, new DocumentBuilder()
    .setTitle('Congelator UI API').setVersion('0.1.0').build());
  const paths = Object.fromEntries(Object.entries(document.paths).filter(([path]) =>
    path === '/api/households' || path.startsWith('/api/households/')));
  if (Object.keys(paths).length === 0) throw new Error('Public household controllers were not registered');
  for (const [path, methods] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(methods)) {
      if (!operation.tags?.includes('Congelator UI')) throw new Error(`Missing HTTP contract: ${method} ${path}`);
      for (const [, name] of path.matchAll(/\{([^}]+)\}/g)) {
        operation.parameters ??= [];
        if (!operation.parameters.some((parameter) => parameter.name === name && parameter.in === 'path')) {
          operation.parameters.push({ name, in: 'path', required: true, schema: string });
        }
      }
    }
  }
  const json = (schema) => ({ 'application/json': { schema } });
  for (const [method, path, operationId, status, response, request] of authOperations) {
    paths[path] = {
      [method]: {
        operationId,
        ...(request && { requestBody: { required: true, content: json(request) } }),
        responses: { [status]: { description: 'Success', content: json(response) } },
      },
    };
  }
  const specification = join(directory, 'openapi.json');
  const temporary = join(directory, 'client.ts');
  await writeFile(specification, JSON.stringify({
    openapi: document.openapi, info: document.info, paths, components: { schemas: { ...householdSchemas, ...freezerSchemas,
      ...catalogSchemas, ...inventorySchemas, ...assistantRunSchemas, Session: session } },
  }));
  await generate({
    input: specification,
    output: { client: 'fetch', target: temporary, override: { fetch: { includeHttpResponseReturnType: true } } },
  }, directory);
  const target = fileURLToPath(new URL('../../web/src/api/generated.ts', import.meta.url));
  const content = (await readFile(temporary, 'utf8')).replace(/[ \t]+$/gm, '');
  if (process.argv.includes('--check')) {
    if (await readFile(target, 'utf8') !== content) throw new Error('Generated client is stale. Run the api-contract target.');
  } else {
    await writeFile(target, content);
  }
} finally {
  await Promise.all([app.close(), pool.end(), rm(directory, { recursive: true, force: true })]);
}
