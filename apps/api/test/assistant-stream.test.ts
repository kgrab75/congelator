import { expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Response } from 'express';
import type { AssistantMutations, AssistantPort } from '../src/assistant/application/assistant.js';
import type { AssistantRunStore } from '../src/assistant/application/run-events.js';

const { Assistant } = await import(
  new URL('../dist/assistant/application/assistant.js', import.meta.url).href
) as typeof import('../src/assistant/application/assistant.js');
const { createApp } = await import(new URL('../dist/app.js', import.meta.url).href) as typeof import('../src/app.js');

it('starts once and publishes grounded text while the model call is still open', async () => {
  const reading = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  let starts = 0;
  const journal = { plan: null, receipt: null };
  const publish = vi.fn<AssistantRunStore['append']>(async () => true);
  const runs: AssistantRunStore = {
    start: async () => ++starts === 1 ? { status: 'acquired', journal } : { status: 'existing' },
    append: publish,
    fail: vi.fn(async () => undefined),
  };
  const consult: AssistantPort['consult'] = vi.fn(async (_input, tools, _session, _signal, reportUsage) => {
    await tools();
    reading.resolve();
    await finish.promise;
    await reportUsage?.({ inputTokens: 12, outputTokens: 4 });
  });
  const app = new Assistant({ consult }, {
    authorize: async () => true,
    list: async () => [{ product: 'Petits pois', quantity: '2 portions', location: 'Tiroir' }],
  }, {
    list: vi.fn(),
    delete: vi.fn(),
    claim: vi.fn(),
    release: vi.fn(),
    getSessionItems: async () => [],
    complete: vi.fn(),
  }, undefined, undefined, {
    generation: vi.fn(),
    claim: vi.fn(),
    resume: vi.fn(),
    status: vi.fn(),
    complete: async () => { complete.resolve(); return true; },
  }, runs);
  const identity = { conversationId: 'generation', requestId: 'request' };

  await expect(app.startRun('actor', 'household', 'session', identity, 'Mon stock ?', async () => true))
    .resolves.toBe(identity.requestId);
  await reading.promise;
  await expect(app.startRun('actor', 'household', 'session', identity, 'Mon stock ?', async () => true))
    .resolves.toBe(identity.requestId);
  try {
    expect(consult).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls.flatMap(([, events]) => events)).toEqual([
      { type: 'tool.started', payload: { tool: 'inventory' } },
      { type: 'tool.completed', payload: { tool: 'inventory' } },
      { type: 'component', payload: { kind: 'inventory', count: 1 } },
      { type: 'text.delta', payload: { delta: expect.stringContaining('Petits pois') } },
    ]);
  } finally {
    finish.resolve();
    await complete.promise;
  }
  expect(publish.mock.calls.flatMap(([, events]) => events).at(-1)).toEqual({
    type: 'usage', payload: { inputTokens: 12, outputTokens: 4 },
  });
});

it.each(['session', 'household'])('checks %s revocation when writes are backpressured', async (revocation) => {
  let allowed = true;
  const firstWrite = Promise.withResolvers<Response>();
  const writes: string[] = [];
  const origin = 'https://assistant.example.test';
  const query = vi.fn(async (statement: string) => {
    if (statement.includes('auth.session')) return { rowCount: allowed || revocation !== 'session' ? 1 : 0 };
    if (statement.includes('app.read_assistant_stream')) return { rows: [{ result: allowed || revocation !== 'household' ? {
      events: [{ type: 'text.delta', payload: { delta: 'First frame' } },
        { type: 'text.delta', payload: { delta: 'Private second frame' } },
        { type: 'completed', payload: { message: 'Private result' } }],
      status: 'completed',
    } : null }] };
    return { rows: [] };
  });
  const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
  const app = await createApp({ logger: false }, {
    handler: (_req, _res, next) => next(), trustLoopbackProxy: false,
    households: { pool, origin, resolveActor: async () => 'actor' },
    resolveAssistantSession: async () => ({ actor: 'actor', sessionId: 'session' }),
  });
  app.use((_request: unknown, response: Response, next: () => void) => {
    const write = response.write;
    vi.spyOn(response, 'write').mockImplementation(function (...parameters: Parameters<Response['write']>) {
      writes.push(String(parameters[0]));
      const accepted = Reflect.apply(write, response, parameters) as boolean;
      if (writes.length !== 1) return accepted;
      firstWrite.resolve(response);
      return false;
    });
    next();
  });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as { port: number };
  const id = '00000000-0000-4000-8000-000000000001';
  const controller = new AbortController();
  const request = fetch(`http://127.0.0.1:${port}/api/households/${id}/assistant/runs/${id}/events?conversationId=${id}`, {
    signal: controller.signal,
  });
  try {
    void request.catch(() => undefined);
    const response = await firstWrite.promise;
    allowed = false;
    if (revocation === 'session') response.emit('drain');
    await request.then((result) => result.text()).catch(() => undefined);
    expect(writes).toEqual([expect.stringContaining('First frame')]);
    expect(query.mock.calls.filter(([statement]) => statement.includes('auth.session'))).toHaveLength(2);
  } finally {
    controller.abort();
    await app.close();
  }
});

it('publishes the answer and lets a recovered frozen plan persist its typed interaction', async () => {
  const answer = 'Confirmation requise.';
  const journal = { plan: { value: {}, expiresAt: '2026-12-05T00:00:00Z' }, receipt: null };
  const execute = vi.fn<NonNullable<AssistantMutations['resume']>>(async () => answer);
  const publish = vi.fn<AssistantRunStore['append']>(async () => true);
  const app = new Assistant({ consult: vi.fn() }, {
    authorize: async () => true, list: async () => [],
  }, {
    list: vi.fn(), delete: vi.fn(), claim: vi.fn(), release: vi.fn(), getSessionItems: async () => [], complete: vi.fn(),
  }, () => 'next-attempt', {
    resume: execute, perform: vi.fn(), confirm: vi.fn(), cancel: vi.fn(), clarify: vi.fn(),
  }, {
    generation: vi.fn(), claim: vi.fn(), status: vi.fn(), complete: async () => true,
    resume: async () => ({ status: 'acquired', journal, message: 'Jette 1 portion de soupe', streaming: true }),
  }, { start: vi.fn(), append: publish, fail: vi.fn() });
  const identity = { conversationId: 'generation', requestId: 'request' };

  await expect(app.resume('actor', 'household', 'session', identity)).resolves.toBe(answer);
  expect(execute).toHaveBeenCalledWith('actor', 'household', 'session', expect.objectContaining({ streaming: true }));
  expect(publish).toHaveBeenCalledWith(expect.objectContaining({ ...identity, runId: 'next-attempt' }), [
    { type: 'text.delta', payload: { delta: answer } },
  ]);
});
