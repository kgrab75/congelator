import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';

const { createApp } = await import(new URL('../dist/app.js', import.meta.url).href) as typeof import('../src/app.js');
const { operationalLogger } = await import(new URL('../dist/observability/http.js', import.meta.url).href) as typeof import('../src/observability/http.js');
const { requestTracing } = await import(new URL('../dist/observability/tracing.js', import.meta.url).href) as typeof import('../src/observability/tracing.js');

interface ExportedSpan {
  traceId: string;
  name: string;
  attributes: { key: string; value: { stringValue?: string; intValue?: number } }[];
}
interface TraceBatch {
  resourceSpans: { scopeSpans: { spans: ExportedSpan[] }[] }[];
}

afterEach(() => vi.unstubAllEnvs());

it('correlates succeeded and failed requests in JSON logs and emitted OTLP without copying request data', async () => {
  vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'authorization=synthetic-other-exporter-key,x-api-key=synthetic-api-key');
  vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'x-trace-key=synthetic-other-trace-key');
  const exported: TraceBatch[] = [];
  const receivedHeaders: IncomingHttpHeaders[] = [];
  const collector = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.method !== 'POST' || request.url !== '/v1/traces') {
      response.writeHead(404).end();
      return;
    }
    exported.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as TraceBatch);
    receivedHeaders.push(request.headers);
    response.setHeader('Content-Type', 'application/json');
    response.end('{}');
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  const port = (collector.address() as AddressInfo).port;
  const tracing = requestTracing(`http://127.0.0.1:${port}/v1/traces`);
  if (!tracing) throw new Error('Provide tracing in the fixture');
  const logs: string[] = [];
  const logger = operationalLogger({ write(line) { logs.push(line); } });
  const synthetic = {
    path: 'synthetic-url-token', query: 'synthetic-query-secret', id: 'synthetic-client-id',
    password: 'synthetic-password', cookie: 'synthetic-session-token', bearer: 'synthetic-authorization',
    error: 'synthetic-database-error containing a credential',
  };
  const app = await createApp({ logger: false, abortOnError: false }, {
    handler: () => { throw new Error(synthetic.error); },
    trustLoopbackProxy: false,
    checkReadiness: async () => { throw new Error(synthetic.error); },
  }, { logger, ...tracing });
  let successfulId: string | null;
  let failedId: string | null;
  let missingId: string | null;
  try {
    await app.listen(0, '127.0.0.1');
    const address = await app.getUrl();
    const [success, failure, missing] = await Promise.all([
      fetch(`${address}/api?secret=${synthetic.query}`),
      fetch(`${address}/api/auth/reset-password/${synthetic.path}?secret=${synthetic.query}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'X-Request-Id': synthetic.id,
          Authorization: `Bearer ${synthetic.bearer}`, Cookie: `session=${synthetic.cookie}`,
        },
        body: JSON.stringify({ password: synthetic.password }),
      }),
      fetch(`${address}/${synthetic.path}`),
    ]);
    const unavailable = await fetch(`${address}/api/ready?secret=${synthetic.query}`);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ status: 'unavailable' });
    expect(success.status).toBe(200);
    expect(failure.status).toBe(500);
    expect(await failure.json()).toEqual({ message: 'Authentication unavailable' });
    expect(missing.status).toBe(404);
    await success.text();
    await missing.text();
    [successfulId, failedId, missingId] = [success, failure, missing].map((response) =>
      response.headers.get('x-request-id'));
  } finally {
    try {
      await app.close(); // Flush the actual batch exporter before verifying the received JSON.
    } finally {
      await new Promise<void>((resolve, reject) => collector.close((error) => error ? reject(error) : resolve()));
    }
  }

  expect(new Set([successfulId, failedId, missingId]).size).toBe(3);
  const records = logs.map((line) => JSON.parse(line));
  const spans = exported.flatMap(({ resourceSpans }) => resourceSpans.flatMap(({ scopeSpans }) =>
    scopeSpans.flatMap(({ spans }) => spans)));
  expect(receivedHeaders.length).toBeGreaterThan(0);
  for (const headers of receivedHeaders) {
    expect(headers['content-type']).toBe('application/json');
    expect(headers).not.toHaveProperty('authorization');
    expect(headers).not.toHaveProperty('x-api-key');
    expect(headers).not.toHaveProperty('x-trace-key');
  }
  for (const [requestId, status, route] of [
    [successfulId, 200, '/api'], [failedId, 500, '/api/auth/{*path}'], [missingId, 404, 'unmatched'],
  ] as const) {
    expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
    const matching = records.filter((record) => record.event === 'http.request' && record.requestId === requestId);
    expect(matching).toHaveLength(1);
    expect(matching[0]).toMatchObject({ status, route, traceId: expect.stringMatching(/^[a-f0-9]{32}$/), outcome: 'finished' });
    const span = spans.find(({ traceId }) => traceId === matching[0].traceId);
    expect(span?.attributes).toContainEqual({ key: 'congelator.request_id', value: { stringValue: requestId } });
    expect(span?.attributes).toContainEqual({
      key: 'http.response.status_code', value: { intValue: status },
    });
  }
  for (const value of Object.values(synthetic)) {
    expect(logs.join('')).not.toContain(value);
    expect(JSON.stringify(exported)).not.toContain(value);
  }
  logger.info({ password: synthetic.password, req: { headers: { cookie: synthetic.cookie } } });
  expect(logs.at(-1)).not.toContain(synthetic.password);
  expect(logs.at(-1)).not.toContain(synthetic.cookie);
}, 15_000);

it('disables OTLP when unset and rejects unsafe endpoint settings without revealing them', () => {
  expect(requestTracing(undefined)).toBeUndefined();
  for (const value of [
    'http://collector.example.test/v1/traces',
    'https://exporter:synthetic-secret@example.test/v1/traces',
    'https://example.test/v1/traces?token=synthetic-secret',
  ]) {
    expect(() => requestTracing(value)).toThrow(/^CONGELATOR_OTLP_TRACES_URL must be an HTTPS or loopback HTTP URL/);
    expect(() => requestTracing(value)).not.toThrow(/synthetic-secret/);
  }
});
