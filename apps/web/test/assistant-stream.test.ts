import { describe, expect, it } from 'vitest';
import { readEventStream } from '../src/features/assistant-stream';

function stream(...chunks: string[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe('assistant event stream', () => {
  it('handles chunk boundaries, CRLF and multiline data in order', async () => {
    const events: unknown[] = [];
    await readEventStream(stream(': heartbeat\r\nevent: text.delta\r\nid: 1\r\ndata: {"te', 'xt":\r\ndata: "é"}\r\n\r\nevent: completed\nid: 2\ndata: {}\n\n'), (event) => events.push(event));
    expect(events).toEqual([
      { type: 'text.delta', id: '1', data: '{"text":\n"é"}' },
      { type: 'completed', id: '2', data: '{}' },
    ]);
  });

  it('rejects a truncated frame and releases the reader', async () => {
    await expect(readEventStream(stream('event: completed\ndata: {}'), () => undefined)).rejects.toThrow();
  });

  it('rejects oversized frames', async () => {
    await expect(readEventStream(stream('data: ' + 'x'.repeat(65537)), () => undefined)).rejects.toThrow();
  });
});

it('validates envelopes and suppresses duplicate events without accepting gaps', async () => {
  const { eventSequence } = await import('../src/features/assistant-stream');
  const seen: string[] = [];
  const accept = eventSequence((event) => seen.push(event.type));
  const frame = (sequence: number, type: string, payload: unknown) => ({
    id: String(sequence), type, data: JSON.stringify({ version: 1, sequence, type, payload }),
  });
  accept(frame(1, 'text.delta', { delta: 'Bonjour' }));
  accept(frame(1, 'text.delta', { delta: 'Bonjour' }));
  expect(seen).toEqual(['text.delta']);
  expect(() => accept(frame(3, 'completed', { message: 'Bonjour' }))).toThrow();
  expect(() => accept(frame(2, 'confirmation', { actionId: '<script>', message: 'OK' }))).toThrow();
});

it('decodes UTF-8 characters split across network chunks', async () => {
  const bytes = new TextEncoder().encode('event: text.delta\nid: 1\ndata: é\n\n');
  const split = bytes.indexOf(0xc3) + 1;
  const source = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(bytes.slice(0, split));
    controller.enqueue(bytes.slice(split));
    controller.close();
  } });
  const seen: string[] = [];
  await readEventStream(source, (event) => seen.push(event.data));
  expect(seen).toEqual(['é']);
});

it('reports a stream closed without a terminal event', async () => {
  const { attachAssistantStream } = await import('../src/features/assistant-stream');
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(stream('event: text.delta\nid: 1\ndata: {"version":1,"sequence":1,"type":"text.delta","payload":{"delta":"Bonjour"}}\n\n'), { headers: { 'content-type': 'text/event-stream' } });
  try {
    await expect(attachAssistantStream('/events', {}, () => undefined)).rejects.toThrow('Interrupted');
  } finally {
    globalThis.fetch = original;
  }
});

it('accepts a resumed attempt after a persisted error without changing its sequence', async () => {
  const { eventSequence } = await import('../src/features/assistant-stream');
  const seen: string[] = [];
  const accept = eventSequence((event) => seen.push(event.type));
  for (const [sequence, type, payload] of [[1, 'error', { code: 'interrupted' }], [2, 'confirmation', { actionId: '00000000-0000-4000-8000-000000000001', message: 'Confirmer ?' }], [3, 'completed', { message: 'Confirmer ?' }]] as const) {
    accept({ id: String(sequence), type, data: JSON.stringify({ version: 1, sequence, type, payload }) });
  }
  expect(seen).toEqual(['error', 'confirmation', 'completed']);
});

it.each(['provider_outcome_unknown', 'provider_result_unavailable'])('accepts a persisted provider failure: %s', async (code) => {
  const { eventSequence } = await import('../src/features/assistant-stream');
  const seen: string[] = [];
  const accept = eventSequence((event) => seen.push(event.type));
  accept({ id: '1', type: 'error', data: JSON.stringify({ version: 1, sequence: 1, type: 'error', payload: { code } }) });
  expect(seen).toEqual(['error']);
});
