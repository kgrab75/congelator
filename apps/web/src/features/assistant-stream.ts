import type { AssistantRunEvent } from '../api/generated';
import { RequestError } from '../api/request';

export class AssistantStreamFailure extends Error {
  constructor(readonly code: Extract<AssistantRunEvent, { type: 'error' }>['payload']['code']) {
    super('Assistant run failed');
  }
}

/** Read a bounded SSE transport without letting a truncated event appear complete. */
export async function readEventStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: { type: string; id: string; data: string }) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (buffer.length > 65536 && !/\r?\n\r?\n/u.test(buffer)) throw new Error('SSE frame too large');
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/u.exec(buffer))) {
        const frame = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        if (frame.length > 65536) throw new Error('SSE frame too large');
        let type = 'message';
        let id = '';
        const data: string[] = [];
        for (const line of frame.split(/\r?\n/u)) {
          if (line.startsWith(':')) continue;
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const raw = colon < 0 ? '' : line.slice(colon + 1);
          const fieldValue = raw.startsWith(' ') ? raw.slice(1) : raw;
          if (field === 'event') type = fieldValue;
          else if (field === 'id') id = fieldValue;
          else if (field === 'data') data.push(fieldValue);
        }
        if (data.length) onEvent({ type, id, data: data.join('\n') });
      }
      if (done) {
        if (buffer.trim()) throw new Error('Truncated SSE frame');
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Validate each frame before exposing it to UI code, and reject missing events. */
export function eventSequence(onEvent: (event: AssistantRunEvent) => void) {
  let sequence = 0;
  let terminal = false;
  return (frame: { type: string; id: string; data: string }) => {
    const parsed: unknown = JSON.parse(frame.data);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid event');
    const event = parsed as Record<string, unknown>;
    if (event.version !== 1 || typeof event.sequence !== 'number' || !Number.isSafeInteger(event.sequence)
      || event.sequence < 1 || String(event.sequence) !== frame.id || event.type !== frame.type
      || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) throw new Error('Invalid event');
    const payload = event.payload as Record<string, unknown>;
    const valid = event.type === 'text.delta' ? typeof payload.delta === 'string'
      : event.type === 'tool.started' || event.type === 'tool.completed' ? ['inventory', 'products', 'freezers', 'history'].includes(String(payload.tool))
      : event.type === 'component' ? payload.kind === 'inventory' && Number.isSafeInteger(payload.count) && Number(payload.count) >= 0
      : event.type === 'clarification' ? typeof payload.message === 'string' && (payload.clarificationId === undefined || typeof payload.clarificationId === 'string' && uuid.test(payload.clarificationId))
        && (payload.slots === undefined || Array.isArray(payload.slots) && payload.slots.length <= 5 && payload.slots.every((slot: unknown) => Number.isInteger(slot) && Number(slot) >= 1 && Number(slot) <= 50))
      : event.type === 'confirmation' ? typeof payload.actionId === 'string' && uuid.test(payload.actionId) && typeof payload.message === 'string'
      : event.type === 'usage' ? Number.isSafeInteger(payload.inputTokens) && Number(payload.inputTokens) >= 0 && Number.isSafeInteger(payload.outputTokens) && Number(payload.outputTokens) >= 0
      : event.type === 'completed' ? typeof payload.message === 'string'
      : event.type === 'error' ? ['unavailable', 'busy', 'interrupted', 'provider_outcome_unknown', 'provider_result_unavailable'].includes(String(payload.code)) : false;
    if (!valid) throw new Error('Invalid event payload');
    if (event.sequence <= sequence) return;
    if (terminal || event.sequence !== sequence + 1) throw new Error('Out of order event');
    sequence = event.sequence;
    terminal = event.type === 'completed';
    onEvent(event as unknown as AssistantRunEvent);
  };
}

/** Attach to an existing run. A closed stream without a terminal event is interrupted. */
export async function attachAssistantStream(url: string, options: RequestInit, onEvent: (event: AssistantRunEvent) => void) {
  const headers = new Headers(options.headers);
  headers.set('Accept', 'text/event-stream');
  const response = await fetch(url, { ...options, headers, cache: 'no-store' });
  if (!response.ok) {
    throw new RequestError(response.status);
  }
  if (!response.body || !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')) {
    throw new Error('Invalid event stream');
  }
  let terminal: 'completed' | 'error' | null = null;
  let failure: AssistantStreamFailure | undefined;
  const accept = eventSequence((event) => {
    terminal = event.type === 'completed' || event.type === 'error' ? event.type : null;
    if (event.type === 'error') failure = new AssistantStreamFailure(event.payload.code);
    onEvent(event);
  });
  await readEventStream(response.body, accept);
  if (terminal === 'error' && failure) throw failure;
  if (terminal !== 'completed') throw new Error('Interrupted event stream');
}
