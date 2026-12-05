// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { useHouseholdActions } from '../src/features/private-scope';

vi.mock('../src/api/generated', () => ({
  getAssistantConversation: vi.fn().mockResolvedValue({ data: [], status: 200 }),
  initializeAssistantConversation: vi.fn().mockResolvedValue({ data: { conversationId: '00000000-0000-4000-8000-000000000001' }, status: 200 }),
  startAssistantRun: vi.fn(async (_household, body) => ({ data: { runId: body.requestId }, status: 202 })),
  getAssistantRequest: vi.fn().mockResolvedValue({ data: { status: 'pending' }, status: 200 }),
  getAssistantRun: vi.fn().mockResolvedValue({ data: { status: 'completed', events: [
    { version: 1, sequence: 1, type: 'completed', payload: { message: 'Une soupe' } },
  ] }, status: 200 }),
  getStreamAssistantRunUrl: vi.fn(() => '/events'),
}));
import { AssistantConversation } from '../src/features/assistant';
import * as api from '../src/api/generated';

afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); });

it('shows progressive server text before completion and refreshes the transcript afterward', async () => {
  const user = userEvent.setup();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })));
  const signal = new AbortController().signal;
  const actions = { user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', 'home'], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId="home" actions={actions} /></QueryClientProvider>);
  const input = await screen.findByLabelText('Votre question');
  await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
  await user.type(input, 'Que reste-t-il ?');
  await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  await waitFor(() => expect(api.startAssistantRun).toHaveBeenCalledOnce());
  const frame = (sequence: number, type: string, payload: unknown) => new TextEncoder().encode(
    `id: ${sequence}\nevent: ${type}\ndata: ${JSON.stringify({ version: 1, sequence, type, payload })}\n\n`,
  );
  controller.enqueue(frame(1, 'text.delta', { delta: 'Une soupe' }));
  expect(await screen.findByText('Une soupe')).toBeTruthy();
  controller.enqueue(frame(2, 'component', { kind: 'inventory', count: 1 }));
  expect(await screen.findByText('1 élément trouvé dans l’inventaire')).toBeTruthy();
  expect(api.getAssistantConversation).toHaveBeenCalledTimes(1);
  controller.enqueue(frame(3, 'completed', { message: 'Une soupe' }));
  controller.close();
  await waitFor(() => expect(vi.mocked(api.getAssistantConversation).mock.calls.length).toBeGreaterThan(1));
});
