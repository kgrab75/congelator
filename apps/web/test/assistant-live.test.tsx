// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { useHouseholdActions } from '../src/features/private-scope';

vi.mock('../src/api/generated', () => ({
  getAssistantConversation: vi.fn().mockResolvedValue({ data: [], status: 200 }),
  initializeAssistantConversation: vi.fn().mockResolvedValue({ data: { conversationId: '00000000-0000-4000-8000-000000000001' }, status: 200 }),
  startAssistantRun: vi.fn(async (_household, body) => ({ data: { runId: body.requestId }, status: 202 })),
  getAssistantRequest: vi.fn().mockResolvedValue({ data: { status: 'pending' }, status: 200 }),
  getAssistantRun: vi.fn().mockResolvedValue({ data: { status: 'completed', events: [
    { version: 1, sequence: 1, type: 'completed', payload: { message: 'Une soupe' } },
  ] }, status: 200 }),
  resumeAssistantRequest: vi.fn(),
  getStreamAssistantRunUrl: vi.fn(() => '/events'),
}));
import { AssistantConversation } from '../src/features/assistant';
import { loadPendingRequest, saveLatestAssistantRun, savePendingRequest } from '../src/features/assistant-recovery';
import * as api from '../src/api/generated';

afterEach(() => { cleanup(); sessionStorage.clear(); vi.unstubAllGlobals(); vi.resetAllMocks(); });
beforeEach(() => {
  vi.mocked(api.initializeAssistantConversation).mockResolvedValue({ data: { conversationId: '00000000-0000-4000-8000-000000000001' }, status: 200 } as never);
  vi.mocked(api.startAssistantRun).mockImplementation(async (_household, body) => ({ data: { runId: body.requestId }, status: 202 }) as never);
  vi.mocked(api.getStreamAssistantRunUrl).mockReturnValue('/events');
});

const frame = (sequence: number, type: string, payload: unknown) => new TextEncoder().encode(
  `id: ${sequence}\nevent: ${type}\ndata: ${JSON.stringify({ version: 1, sequence, type, payload })}\n\n`,
);

it('shows the final receipt after replaying text from an earlier failed attempt', async () => {
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  saveLatestAssistantRun(sessionStorage, { actor: 'actor-1', household: 'home' }, identity);
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'completed', events: [
    { version: 1, sequence: 1, type: 'text.delta', payload: { delta: 'Ancien échec' } },
    { version: 1, sequence: 2, type: 'error', payload: { code: 'unavailable' } },
    { version: 1, sequence: 3, type: 'completed', payload: { message: 'Stock enregistré' } },
  ] }, status: 200 } as never);
  const signal = new AbortController().signal;
  const actions = { user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', 'home'],
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AssistantConversation householdId="home" actions={actions} /></QueryClientProvider>);
  expect(await screen.findByText('Stock enregistré')).toBeTruthy();
  expect(screen.queryByText('Ancien échec')).toBeNull();
});

it('shows the verified quota configuration cause when explicit recovery returns 503', async () => {
  const user = userEvent.setup();
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  savePendingRequest(sessionStorage, { actor: 'actor-1', household: 'home' }, identity);
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'pending' }, status: 200 } as never);
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'failed', events: [] }, status: 200 } as never);
  vi.mocked(api.resumeAssistantRequest).mockResolvedValue({ status: 503, data: { message: 'La configuration des quotas de l’assistant est indisponible. Reprends la demande existante si elle est disponible. Consulte le stock et l’historique avant de répéter une action.' } } as never);
  const signal = new AbortController().signal;
  const actions = { user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', 'home'], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AssistantConversation householdId="home" actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Reprendre la demande' }));
  expect(await screen.findByText(/La configuration des quotas de l’assistant est indisponible/)).toBeTruthy();
});

it.each(['send', 'reload'] as const)('warns about an uncertain outcome on %s transport failure', async (entry) => {
  const user = userEvent.setup();
  const signal = new AbortController().signal;
  const actions = { user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', 'home'], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'pending' }, status: 200 } as never);
  if (entry === 'reload') {
    const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
    savePendingRequest(sessionStorage, { actor: 'actor-1', household: 'home' }, identity);
    saveLatestAssistantRun(sessionStorage, { actor: 'actor-1', household: 'home' }, identity);
    vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'running', events: [] }, status: 200 } as never);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ start(controller) { controller.close(); } }),
      { headers: { 'content-type': 'text/event-stream' } })));
  } else {
    vi.mocked(api.startAssistantRun).mockResolvedValue({ data: {}, status: 503 } as never);
  }
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AssistantConversation householdId="home" actions={actions} /></QueryClientProvider>);
  if (entry === 'send') {
    const input = await screen.findByLabelText('Votre question');
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
    await user.type(input, 'Consomme une soupe');
    await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  }
  expect(await screen.findByText(/consultez le stock et l’historique avant de répéter/)).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Reprendre la demande' })).toBeTruthy();
});

it('offers manual inventory and safe guidance after an interrupted stream', async () => {
  const user = userEvent.setup();
  const signal = new AbortController().signal;
  const actions = { user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', 'home'], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'pending' }, status: 200 } as never);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ start(controller) { controller.close(); } }),
    { headers: { 'content-type': 'text/event-stream' } })));
  const openInventory = vi.fn();
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AssistantConversation householdId="home" actions={actions} onOpenInventory={openInventory} /></QueryClientProvider>);
  const input = await screen.findByLabelText('Votre question');
  await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
  await user.type(input, 'Consomme une soupe');
  await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  expect(await screen.findByText(/La demande a été interrompue/)).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Reprendre la demande' })).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Consulter l’inventaire et l’historique' }));
  expect(openInventory).toHaveBeenCalledOnce();
});

it.each([
  ['provider_outcome_unknown', 'Le résultat de l’appel de l’assistant reste incertain.'],
  ['provider_result_unavailable', 'La réponse de l’assistant n’a pas pu être utilisée.'],
] as const)('explains %s immediately and after reload', async (code, message) => {
  const user = userEvent.setup();
  const scope = { actor: 'actor-1', household: 'home' };
  const signal = new AbortController().signal;
  const actions = { user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', 'home'], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'pending' }, status: 200 } as never);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(frame(1, 'error', { code })); controller.close();
  } }), { headers: { 'content-type': 'text/event-stream' } })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><AssistantConversation householdId="home" actions={actions} /></QueryClientProvider>);
  const input = await screen.findByLabelText('Votre question');
  await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
  await user.type(input, 'Que reste-t-il ?');
  await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  expect(await screen.findByText(new RegExp(message))).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Reprendre la demande' })).toBeTruthy();
  const identity = loadPendingRequest(sessionStorage, scope)!;
  expect(identity).toBeTruthy();
  view.unmount();
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'failed', events: [
    { version: 1, sequence: 1, type: 'error', payload: { code } },
  ] }, status: 200 } as never);
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AssistantConversation householdId="home" actions={actions} /></QueryClientProvider>);
  expect(await screen.findByText(new RegExp(message))).toBeTruthy();
});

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
  controller.enqueue(frame(1, 'text.delta', { delta: 'Une soupe' }));
  expect(await screen.findByText('Une soupe')).toBeTruthy();
  controller.enqueue(frame(2, 'component', { kind: 'inventory', count: 1 }));
  expect(await screen.findByText('1 élément trouvé dans l’inventaire')).toBeTruthy();
  expect(api.getAssistantConversation).toHaveBeenCalledTimes(1);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'completed', answer: 'Une soupe' }, status: 200 } as never);
  controller.enqueue(frame(3, 'completed', { message: 'Une soupe' }));
  controller.close();
  await waitFor(() => expect(vi.mocked(api.getAssistantConversation).mock.calls.length).toBeGreaterThan(1));
});

it.each(['send', 'reload'] as const)('keeps recovery available when %s receives a terminal receipt before the transcript exists', async (entry) => {
  const user = userEvent.setup();
  const householdId = 'home';
  const scope = { actor: 'actor-1', household: householdId };
  const previous = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  if (entry === 'reload') {
    savePendingRequest(sessionStorage, scope, previous);
    saveLatestAssistantRun(sessionStorage, scope, previous);
  }
  const receipt = 'Consommation enregistrée.';
  const snapshot = { status: 'completed', events: [{ version: 1, sequence: 1, type: 'completed', payload: { message: receipt } }] };
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
  const fetchStream = vi.fn(async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
  vi.stubGlobal('fetch', fetchStream);
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'running', events: [] }, status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'pending' }, status: 200 } as never);
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  if (entry === 'send') {
    const input = await screen.findByLabelText('Votre question') as HTMLTextAreaElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    await user.type(input, 'Consomme 1 portion de soupe');
    await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  }
  await waitFor(() => expect(fetchStream).toHaveBeenCalledOnce());
  const identity = loadPendingRequest(sessionStorage, scope)!;
  const requestKey = [...actions.queryKey, 'assistant-conversation', 'request', identity.requestId];
  await waitFor(() => expect(client.getQueryData(requestKey)).toEqual({ status: 'pending' }));

  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'received' }, status: 200 } as never);
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: snapshot, status: 200 } as never);
  controller.enqueue(frame(1, 'completed', { message: receipt }));
  controller.close();
  await waitFor(() => expect(client.getQueryData(requestKey)).toEqual({ status: 'received' }));
  expect(loadPendingRequest(sessionStorage, scope)).toEqual(identity);
  expect(api.resumeAssistantRequest).not.toHaveBeenCalled();

  vi.mocked(api.resumeAssistantRequest).mockImplementation(async () => {
    vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [{ role: 'assistant', text: receipt, requestId: identity.requestId }],
      status: 200 } as never);
    return { data: { message: receipt }, status: 200 } as never;
  });
  const resume = await screen.findByRole('button', { name: 'Reprendre la demande' }) as HTMLButtonElement;
  await waitFor(() => expect(resume.disabled).toBe(false));
  await user.click(resume);
  await waitFor(() => expect(api.resumeAssistantRequest).toHaveBeenCalledExactlyOnceWith(householdId, identity, expect.anything()));
  await waitFor(() => expect(screen.getByText(receipt).closest('li')).toBeTruthy());
  await waitFor(() => expect(loadPendingRequest(sessionStorage, scope)).toBeNull());
  expect(api.startAssistantRun).toHaveBeenCalledTimes(entry === 'send' ? 1 : 0);
});
