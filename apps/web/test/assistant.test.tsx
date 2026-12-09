// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as StreamModule from '../src/features/assistant-stream';

vi.mock('../src/api/generated', () => ({
  getAssistantConversation: vi.fn(),
  getAssistantQuota: vi.fn(),
  deleteAssistantConversation: vi.fn(),
  deleteAssistantConversationGeneration: vi.fn(),
  askAssistant: vi.fn(),
  initializeAssistantConversation: vi.fn(),
  getAssistantRequest: vi.fn(),
  discardAssistantRecovery: vi.fn(),
  resumeAssistantRequest: vi.fn(),
  startAssistantRun: vi.fn(),
  getAssistantRun: vi.fn(),
  getStreamAssistantRunUrl: vi.fn(() => '/events'),
  confirmAssistantAction: vi.fn(),
  cancelAssistantAction: vi.fn(),
}));

vi.mock('../src/features/assistant-stream', async (importOriginal) => {
  const original = await importOriginal<typeof StreamModule>();
  return { ...original, attachAssistantStream: vi.fn(async (_url, _options, onEvent) => {
    onEvent({ version: 1, sequence: 1, type: 'completed', payload: { message: 'Enregistré' } });
  }) };
});

import * as api from '../src/api/generated';
import { RequestError } from '../src/api/request';
import { AssistantConversation } from '../src/features/assistant';
import { clearPendingRequest, loadPendingRequest, saveLatestAssistantRun, savePendingRequest } from '../src/features/assistant-recovery';
import { PrivateWorkspace, useHouseholdActions } from '../src/features/private-scope';

beforeEach(() => {
  sessionStorage.clear();
  vi.mocked(api.getAssistantQuota).mockRejectedValue(new Error('Quota unavailable'));
  vi.mocked(api.initializeAssistantConversation).mockResolvedValue({ data: { conversationId: '00000000-0000-4000-8000-000000000001' }, status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'pending' }, status: 200 } as never);
  vi.mocked(api.startAssistantRun).mockImplementation(async (household, body, options) => {
    await api.askAssistant(household, body, options);
    return { data: { runId: body.requestId }, status: 202 } as never;
  });
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'completed', events: [] }, status: 200 } as never);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('does not restore a stale GET response after the conversation was deleted', async () => {
  const user = userEvent.setup();
  const householdId = 'household-1';
  const queryKey = ['household', 'actor-1', householdId, 'assistant-conversation'];
  const previousTranscript = [
    { role: 'user' as const, text: 'Question avant suppression' },
    { role: 'assistant' as const, text: 'Réponse avant suppression' },
  ];
  let resolveStale!: (value: { data: typeof previousTranscript; status: number }) => void;
  let staleSignal: AbortSignal | undefined;
  const staleResponse = new Promise<{ data: typeof previousTranscript; status: number }>((resolve) => {
    resolveStale = resolve;
  });
  vi.mocked(api.getAssistantConversation)
    .mockResolvedValueOnce({ data: previousTranscript, status: 200 } as never)
    .mockImplementationOnce((_household, options) => {
      staleSignal = options?.signal as AbortSignal;
      return staleResponse as never;
    });
  vi.mocked(api.deleteAssistantConversation).mockResolvedValue({ data: undefined, status: 204 } as never);
  vi.stubGlobal('confirm', vi.fn(() => true));

  const signal = new AbortController().signal;
  const actions = {
    user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId],
    refreshSession: vi.fn(async () => undefined),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) {
      return (await operation({ signal })).data;
    },
  } as unknown as ReturnType<typeof useHouseholdActions>;

  function Fixture() {
    const client = useQueryClient();
    return <>
      <button type="button" onClick={() => void client.invalidateQueries({ queryKey })}>Recharger</button>
      <AssistantConversation householdId={householdId} actions={actions} />
    </>;
  }

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><Fixture /></QueryClientProvider>);
  expect(await screen.findByText('Réponse avant suppression')).toBeTruthy();

  await user.click(screen.getByRole('button', { name: 'Recharger' }));
  await waitFor(() => expect(api.getAssistantConversation).toHaveBeenCalledTimes(2));
  await user.click(screen.getByRole('button', { name: 'Supprimer la conversation' }));
  await waitFor(() => expect(api.deleteAssistantConversation).toHaveBeenCalledTimes(1));
  expect(staleSignal?.aborted).toBe(true);
  expect(screen.queryByText('Réponse avant suppression')).toBeNull();

  resolveStale({ data: previousTranscript, status: 200 });
  await waitFor(() => expect(screen.queryByText('Réponse avant suppression')).toBeNull());
});

it.each(['deleted', 'already loaded', 'stale read'] as const)(
  'reconciles a delayed send through the server when history is %s',
  async (scenario) => {
    const user = userEvent.setup();
    const householdId = 'household-1';
    const queryKey = ['household', 'actor-1', householdId, 'assistant-conversation'];
    const previousTranscript = [
      { role: 'user' as const, text: 'Question avant suppression' },
      { role: 'assistant' as const, text: 'Réponse avant suppression' },
    ];
    let resolveSend!: (value: { data: { message: string }; status: number }) => void;
    const delayedSend = new Promise<{ data: { message: string }; status: number }>((resolve) => {
      resolveSend = resolve;
    });
    const savedTranscript = [
      ...previousTranscript,
      { role: 'user' as const, text: 'Réponds lentement' },
      { role: 'assistant' as const, text: 'Réponse retardée' },
    ];
    let serverTranscript = previousTranscript;
    vi.mocked(api.getAssistantConversation).mockImplementation(async () => ({
      data: serverTranscript, status: 200,
    }) as never);
    vi.mocked(api.askAssistant).mockReturnValue(delayedSend as never);
    vi.mocked(api.deleteAssistantConversation).mockImplementation(async () => {
      serverTranscript = [];
      return { data: undefined, status: 204 } as never;
    });
    vi.mocked(api.deleteAssistantConversationGeneration).mockImplementation(async () => {
      serverTranscript = [];
      return { data: undefined, status: 204 } as never;
    });
    vi.stubGlobal('confirm', vi.fn(() => true));

    const signal = new AbortController().signal;
    const actions = {
      user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId],
      refreshSession: vi.fn(async () => undefined),
      async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) {
        return (await operation({ signal })).data;
      },
    } as unknown as ReturnType<typeof useHouseholdActions>;

    function Fixture() {
      const [visible, setVisible] = useState(true);
      return <>
        <button type="button" onClick={() => setVisible((value) => !value)}>Basculer l’assistant</button>
        {visible && <AssistantConversation householdId={householdId} actions={actions} />}
      </>;
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><Fixture /></QueryClientProvider>);
    expect(await screen.findByText('Réponse avant suppression')).toBeTruthy();

    await user.type(screen.getByLabelText('Votre question'), 'Réponds lentement');
    await user.click(screen.getByRole('button', { name: 'Envoyer' }));
    await waitFor(() => expect(api.askAssistant).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: 'Basculer l’assistant' }));
    serverTranscript = savedTranscript;
    let finishStaleRead: (() => void) | undefined;
    let staleSignal: AbortSignal | undefined;
    if (scenario === 'stale read') {
      vi.mocked(api.getAssistantConversation).mockImplementationOnce((_household, options) => {
        staleSignal = options?.signal as AbortSignal;
        return new Promise((resolve) => {
          finishStaleRead = () => resolve({ data: previousTranscript, status: 200 } as never);
        });
      });
    }
    await user.click(screen.getByRole('button', { name: 'Basculer l’assistant' }));
    await waitFor(() => expect(api.getAssistantConversation).toHaveBeenCalledTimes(2));
    if (scenario === 'deleted') {
      await user.click(screen.getByRole('button', { name: 'Supprimer la conversation' }));
      await waitFor(() => expect(screen.queryByText('Réponse avant suppression')).toBeNull());
      // Simulate expiration of inactive query data while the transcript stays mounted.
      client.removeQueries({ queryKey, type: 'inactive' });
    } else if (scenario === 'already loaded') {
      expect(await screen.findByText('Réponse retardée')).toBeTruthy();
    }

    await act(async () => {
      vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'completed' }, status: 200 } as never);
      resolveSend({ data: { message: 'Réponse retardée' }, status: 200 });
    });
    if (finishStaleRead) {
      await act(async () => { finishStaleRead?.(); });
      expect(staleSignal?.aborted).toBe(true);
    }
    expect(client.getQueryData(queryKey)).toEqual(serverTranscript);
    await waitFor(() => {
      expect(screen.queryAllByText('Réponse retardée')).toHaveLength(scenario === 'deleted' ? 0 : 1);
    });
  },
);

it('invalidates only the current household inventory after an assistant message', async () => {
  const user = userEvent.setup();
  const householdId = 'household-1';
  const signal = new AbortController().signal;
  const actions = {
    user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId],
    refreshSession: vi.fn(async () => undefined),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) {
      return (await operation({ signal })).data;
    },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.askAssistant).mockResolvedValue({ data: { message: 'Enregistré' }, status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'completed' }, status: 200 } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const own = ['inventory', 'actor-1', householdId, 'stock'];
  const other = ['inventory', 'actor-1', 'household-2', 'stock'];
  client.setQueryData(own, ['own']);
  client.setQueryData(other, ['other']);
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  const input = await screen.findByLabelText('Votre question') as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  await user.type(input, 'Consomme 1 portion de soupe');
  await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  await waitFor(() => expect(client.getQueryState(own)?.isInvalidated).toBe(true));
  expect(client.getQueryState(other)?.isInvalidated).toBe(false);
});

it('offers a confirmation button bound to the exact server action', async () => {
  const user = userEvent.setup();
  const householdId = 'household-1';
  const actionId = '00000000-0000-4000-8000-000000000001';
  saveLatestAssistantRun(sessionStorage, { actor: 'actor-1', household: householdId }, { conversationId: actionId, requestId: actionId });
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'completed', events: [
    { version: 1, sequence: 1, type: 'confirmation', payload: { actionId, message: 'Confirmer ?' } },
  ] }, status: 200 } as never);
  vi.mocked(api.confirmAssistantAction).mockImplementation(async (_household, _action, body) => ({ data: { runId: body.requestId }, status: 202 }) as never);
  const signal = new AbortController().signal;
  const actions = {
    user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId],
    refreshSession: vi.fn(async () => undefined),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) {
      return (await operation({ signal })).data;
    },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [{ role: 'assistant', text:
    `Confirme cette opération dans les cinq minutes : jeter 1 portion de soupe\nÉcris « confirme ${actionId} » pour continuer, ou « annule action ${actionId} » pour refuser.` }], status: 200 } as never);
  vi.mocked(api.askAssistant).mockResolvedValue({ data: { message: 'Enregistré' }, status: 200 } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Confirmer l’action' }));
  await waitFor(() => expect(api.confirmAssistantAction).toHaveBeenCalledWith(householdId, actionId, expect.objectContaining({ requestId: expect.any(String) }), expect.anything()));
});

it('prepares a clarification without asking the user to type its identifier', async () => {
  const user = userEvent.setup();
  const householdId = 'household-1';
  const clarificationId = '00000000-0000-4000-8000-000000000001';
  saveLatestAssistantRun(sessionStorage, { actor: 'actor-1', household: householdId }, { conversationId: clarificationId, requestId: clarificationId });
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'completed', events: [
    { version: 1, sequence: 1, type: 'clarification', payload: { clarificationId, slots: [2], message: 'Quel emplacement ?' } },
  ] }, status: 200 } as never);
  const signal = new AbortController().signal;
  const actions = {
    user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) {
      return (await operation({ signal })).data;
    },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [{ role: 'assistant', text:
    `Action 2 — consommer soupe. Quel emplacement ?\nÉcris « précise ${clarificationId} 2 : » suivi de cette seule action, avec la référence précisée.` }], status: 200 } as never);
  vi.mocked(api.askAssistant).mockResolvedValue({ data: { message: 'Enregistré' }, status: 200 } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Préciser l’action 2' }));
  const input = screen.getByLabelText('Votre question') as HTMLTextAreaElement;
  expect(input.value).toBe('');
  await user.type(input, 'consomme 1 portion de soupe dans tiroir haut');
  await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  await waitFor(() => expect(api.askAssistant).toHaveBeenCalledWith(householdId, expect.objectContaining({
    message: `précise ${clarificationId} 2 : consomme 1 portion de soupe dans tiroir haut`, requestId: expect.any(String),
  }), expect.anything()));
});

it('clears a selected clarification when the conversation is deleted', async () => {
  const user = userEvent.setup();
  const householdId = 'household-1';
  const id = '00000000-0000-4000-8000-000000000001';
  saveLatestAssistantRun(sessionStorage, { actor: 'actor-1', household: householdId }, { conversationId: id, requestId: id });
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'completed', events: [
    { version: 1, sequence: 1, type: 'clarification', payload: { clarificationId: id, slots: [2], message: 'Quel emplacement ?' } },
  ] }, status: 200 } as never);
  const signal = new AbortController().signal;
  const actions = {
    user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) {
      return (await operation({ signal })).data;
    },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [{ role: 'assistant', text:
    `Action 2 — soupe. Quel emplacement ?\nÉcris « précise ${id} 2 : » suivi de cette seule action, avec la référence précisée.` }], status: 200 } as never);
  vi.mocked(api.deleteAssistantConversation).mockResolvedValue({ data: undefined, status: 204 } as never);
  vi.mocked(api.askAssistant).mockResolvedValue({ data: { message: 'Réponse' }, status: 200 } as never);
  vi.stubGlobal('confirm', vi.fn(() => true));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Préciser l’action 2' }));
  await user.click(screen.getByRole('button', { name: 'Supprimer la conversation' }));
  await waitFor(() => expect(api.deleteAssistantConversation).toHaveBeenCalledOnce());
  await user.type(screen.getByLabelText('Votre question'), 'Que reste-t-il ?');
  await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  await waitFor(() => expect(api.askAssistant).toHaveBeenCalledWith(householdId, expect.objectContaining({ message: 'Que reste-t-il ?', requestId: expect.any(String) }), expect.anything()));
});


it('recovers a lost reply using the same opaque request after a reload', async () => {
  const user = userEvent.setup();
  const householdId = 'household-recovery';
  const signal = new AbortController().signal;
  const actions = {
    user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId],
    refreshSession: vi.fn(async () => undefined),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.askAssistant).mockRejectedValue(new Error('network lost'));
  vi.mocked(api.getAssistantRun).mockRejectedValue(new RequestError(404));
  vi.mocked(api.resumeAssistantRequest).mockResolvedValue({ data: { message: 'Enregistrée.' }, status: 200 } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  const input = await screen.findByLabelText('Votre question') as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  await user.type(input, 'Ajoute 1 portion de soupe dans tiroir haut');
  await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  await waitFor(() => expect(api.askAssistant).toHaveBeenCalledOnce());
  const submitted = vi.mocked(api.askAssistant).mock.calls[0][1];
  expect(submitted.requestId).toBeTruthy();
  expect(submitted.conversationId).toBe('00000000-0000-4000-8000-000000000001');
  expect(Object.values(sessionStorage).join(' ')).not.toContain('soupe');
  view.unmount();
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Reprendre la demande' }));
  await waitFor(() => expect(api.resumeAssistantRequest).toHaveBeenCalledWith(householdId, {
    conversationId: submitted.conversationId, requestId: submitted.requestId,
  }, expect.anything()));
  expect(api.askAssistant).toHaveBeenCalledOnce();
});

it.each(['pending', 'received'] as const)('finalizes a %s request when its stream already reports completion', async (status) => {
  const user = userEvent.setup();
  const householdId = 'household-recovery';
  const scope = { actor: 'actor-1', household: householdId };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  const answer = 'La consommation a été enregistrée.';
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  savePendingRequest(sessionStorage, scope, identity);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status }, status: 200 } as never);
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'completed', events: [
    { version: 1, sequence: 1, type: 'completed', payload: { message: answer } },
  ] }, status: 200 } as never);
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.resumeAssistantRequest).mockImplementation(async () => {
    vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [{ role: 'assistant', text: answer, requestId: identity.requestId }],
      status: 200 } as never);
    return { data: { message: answer }, status: 200 } as never;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);

  await user.click(await screen.findByRole('button', { name: 'Reprendre la demande' }));
  await waitFor(() => expect(api.resumeAssistantRequest).toHaveBeenCalledExactlyOnceWith(householdId, identity, expect.anything()));
  expect((await screen.findByText(answer)).closest('li')).toBeTruthy();
  await waitFor(() => expect(loadPendingRequest(sessionStorage, scope)).toBeNull());
  expect(api.startAssistantRun).not.toHaveBeenCalled();
});


it('refreshes the private inventory after discovering an already completed request', async () => {
  const householdId = 'household-recovery';
  const scope = { actor: 'actor-1', household: householdId };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  savePendingRequest(sessionStorage, scope, identity);
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'completed', answer: 'Enregistrée.' }, status: 200 } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const stock = ['inventory', scope.actor, householdId, 'stock'];
  client.setQueryData(stock, ['old stock']);
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await waitFor(() => expect(client.getQueryState(stock)?.isInvalidated).toBe(true));
  expect(loadPendingRequest(sessionStorage, scope)).toBeNull();
});

it('refreshes an early unknown status after a lost response and allows safe recovery', async () => {
  const user = userEvent.setup();
  const householdId = 'household-recovery';
  const signal = new AbortController().signal;
  const actions = { user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  let rejectSend!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => { rejectSend = reject; });
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValueOnce({ data: { status: 'unknown' }, status: 200 } as never)
    .mockResolvedValue({ data: { status: 'pending' }, status: 200 } as never);
  vi.mocked(api.askAssistant).mockReturnValue(failed as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  const input = await screen.findByLabelText('Votre question') as HTMLTextAreaElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  await user.type(input, 'Ajoute 1 portion de soupe dans tiroir haut');
  await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  await waitFor(() => expect(api.getAssistantRequest).toHaveBeenCalledOnce());
  expect(screen.queryByText('La demande n’a pas encore été retrouvée. Saisissez à nouveau exactement le même message pour la reprendre.')).toBeNull();
  rejectSend(new TypeError('network lost'));
  expect(await screen.findByRole('button', { name: 'Reprendre la demande' })).toBeTruthy();
  expect(api.getAssistantRequest).toHaveBeenCalledTimes(2);
});

it('allows retrying a failed recovery-status lookup without losing the request identity', async () => {
  const user = userEvent.setup();
  const householdId = 'household-recovery';
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  savePendingRequest(sessionStorage, { actor: 'actor-1', household: householdId }, identity);
  const signal = new AbortController().signal;
  const actions = { user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockRejectedValueOnce(new TypeError('network lost'))
    .mockResolvedValue({ data: { status: 'pending' }, status: 200 } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Vérifier la demande' }));
  expect(await screen.findByRole('button', { name: 'Reprendre la demande' })).toBeTruthy();
  expect(loadPendingRequest(sessionStorage, { actor: 'actor-1', household: householdId })).toEqual(identity);
});


it.each([true, false])('only discards a stale recovery after checking its generation (replaced: %s)', async (replaced) => {
  const user = userEvent.setup();
  const householdId = 'household-recovery';
  const scope = { actor: 'actor-1', household: householdId };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  savePendingRequest(sessionStorage, scope, identity);
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [{ role: 'assistant', text: 'Nouvelle conversation' }], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockRejectedValue(new RequestError(404));
  vi.mocked(api.initializeAssistantConversation).mockResolvedValue({ data: { conversationId: replaced
    ? '00000000-0000-4000-8000-000000000003' : identity.conversationId }, status: 200 } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Abandonner cette reprise' }));
  await waitFor(() => expect(api.initializeAssistantConversation).toHaveBeenCalledOnce());
  await waitFor(() => expect(loadPendingRequest(sessionStorage, scope)).toEqual(replaced ? null : identity));
  expect(screen.getByText('Nouvelle conversation')).toBeTruthy();
  expect(api.deleteAssistantConversation).not.toHaveBeenCalled();
});

it('targets the pending generation when deleting a conversation from a stale tab', async () => {
  const user = userEvent.setup();
  const householdId = 'household-recovery';
  const scope = { actor: 'actor-1', household: householdId };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  savePendingRequest(sessionStorage, scope, identity);
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [{ role: 'assistant', text: 'Nouvelle conversation' }], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockRejectedValue(new RequestError(404));
  vi.mocked(api.deleteAssistantConversationGeneration).mockResolvedValue({ data: undefined, status: 404 } as never);
  vi.stubGlobal('confirm', vi.fn(() => true));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Supprimer la conversation' }));
  await waitFor(() => expect(api.deleteAssistantConversationGeneration).toHaveBeenCalledWith(householdId, identity.conversationId, expect.anything()));
  expect(api.deleteAssistantConversation).not.toHaveBeenCalled();
  expect(loadPendingRequest(sessionStorage, scope)).toEqual(identity);
  expect(screen.getByText('Nouvelle conversation')).toBeTruthy();
});

it('replaces an in-flight stale transcript before clearing a completed recovery', async () => {
  const householdId = 'household-recovery';
  const scope = { actor: 'actor-1', household: householdId };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  savePendingRequest(sessionStorage, scope, identity);
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  let finishOld!: (value: { data: never[]; status: number }) => void;
  const old = new Promise<{ data: never[]; status: number }>((resolve) => { finishOld = resolve; });
  vi.mocked(api.getAssistantConversation).mockReturnValueOnce(old as never)
    .mockResolvedValue({ data: [{ role: 'assistant', text: 'Mutation enregistrée' }], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'completed', answer: 'Mutation enregistrée' }, status: 200 } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await waitFor(() => expect(api.getAssistantConversation).toHaveBeenCalledTimes(2));
  finishOld({ data: [], status: 200 });
  expect(await screen.findByText('Mutation enregistrée')).toBeTruthy();
  await waitFor(() => expect(loadPendingRequest(sessionStorage, scope)).toBeNull());
});

it('keeps a completed recovery until its fresh transcript can be loaded', async () => {
  const user = userEvent.setup();
  const householdId = 'household-recovery';
  const scope = { actor: 'actor-1', household: householdId };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  savePendingRequest(sessionStorage, scope, identity);
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  const old = new Promise<never>(() => undefined);
  vi.mocked(api.getAssistantConversation).mockReturnValueOnce(old as never).mockRejectedValueOnce(new TypeError('network lost'))
    .mockResolvedValue({ data: [{ role: 'assistant', text: 'Mutation enregistrée' }], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'completed', answer: 'Mutation enregistrée' }, status: 200 } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  const retry = await screen.findByRole('button', { name: 'Vérifier la demande' });
  expect(loadPendingRequest(sessionStorage, scope)).toEqual(identity);
  await user.click(retry);
  expect(await screen.findByText('Mutation enregistrée')).toBeTruthy();
  await waitFor(() => expect(loadPendingRequest(sessionStorage, scope)).toBeNull());
});

it.each(['send', 'resume'] as const)('retains the recovery after a successful %s when transcript refresh fails', async (operation) => {
  const user = userEvent.setup();
  const householdId = 'household-recovery';
  const scope = { actor: 'actor-1', household: householdId };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  if (operation === 'resume') savePendingRequest(sessionStorage, scope, identity);
  if (operation === 'resume') vi.mocked(api.getAssistantRun).mockRejectedValue(new RequestError(404));
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(request: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await request({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValueOnce({ data: [], status: 200 } as never)
    .mockRejectedValue(new TypeError('network lost'));
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'pending' }, status: 200 } as never);
  const complete = async () => {
    vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'completed' }, status: 200 } as never);
    return { data: { message: 'Enregistrée' }, status: 200 } as never;
  };
  vi.mocked(api.askAssistant).mockImplementation(complete);
  vi.mocked(api.resumeAssistantRequest).mockImplementation(complete);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  if (operation === 'send') {
    const input = await screen.findByLabelText('Votre question');
    await waitFor(() => expect((input as HTMLTextAreaElement).disabled).toBe(false));
    await user.type(input, 'Ajoute une portion');
    await user.click(screen.getByRole('button', { name: 'Envoyer' }));
  } else {
    await user.click(await screen.findByRole('button', { name: 'Reprendre la demande' }));
  }
  await waitFor(() => expect(vi.mocked(api.getAssistantConversation).mock.calls.length).toBeGreaterThanOrEqual(3));
  await waitFor(() => expect(loadPendingRequest(sessionStorage, scope)).not.toBeNull());
  expect((screen.getByLabelText('Votre question') as HTMLTextAreaElement).disabled).toBe(true);
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [{ role: 'assistant', text: 'Mutation enregistrée' }], status: 200 } as never);
  await user.click(await screen.findByRole('button', { name: 'Vérifier la demande' }));
  expect(await screen.findByText('Mutation enregistrée')).toBeTruthy();
  await waitFor(() => expect(loadPendingRequest(sessionStorage, scope)).toBeNull());
});


it('keeps a replacement request and transcript when an earlier deletion response arrives', async () => {
  const user = userEvent.setup();
  const householdId = 'household-recovery';
  const scope = { actor: 'actor-1', household: householdId };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000003', requestId: '00000000-0000-4000-8000-000000000004' };
  let finishDelete!: (response: { data: undefined; status: number }) => void;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [{ role: 'assistant', text: 'Ancien message' }], status: 200 } as never);
  vi.mocked(api.deleteAssistantConversation).mockReturnValue(new Promise((resolve) => { finishDelete = resolve; }) as never);
  vi.stubGlobal('confirm', vi.fn(() => true));
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const key = [...actions.queryKey, 'assistant-conversation'];
  const view = render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Supprimer la conversation' }));
  await waitFor(() => expect(api.deleteAssistantConversation).toHaveBeenCalledOnce());
  view.unmount();
  savePendingRequest(sessionStorage, scope, identity);
  client.setQueryData(key, [{ role: 'assistant', text: 'Nouvelle conversation' }]);
  await act(async () => { finishDelete({ data: undefined, status: 204 }); });
  expect(loadPendingRequest(sessionStorage, scope)).toEqual(identity);
  expect(client.getQueryData(key)).toEqual([{ role: 'assistant', text: 'Nouvelle conversation' }]);
});

it('shows stale recovery controls after a status 404 through real household actions', async () => {
  const householdId = 'household-recovery';
  const scope = { actor: 'actor-1', household: householdId };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  savePendingRequest(sessionStorage, scope, identity);
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockRejectedValue(new RequestError(404));
  function Fixture() {
    const actions = useHouseholdActions(householdId);
    return <AssistantConversation householdId={householdId} actions={actions} />;
  }
  render(<PrivateWorkspace user={{ id: scope.actor } as never} refreshSession={async () => undefined}><Fixture /></PrivateWorkspace>);
  expect(await screen.findByRole('button', { name: 'Abandonner cette reprise' })).toBeTruthy();
  expect(loadPendingRequest(sessionStorage, scope)).toEqual(identity);
});


it('keeps a replacement request when an earlier discard response arrives', async () => {
  const user = userEvent.setup();
  const householdId = 'household-recovery';
  const scope = { actor: 'actor-1', household: householdId };
  const old = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  const replacement = { conversationId: '00000000-0000-4000-8000-000000000003', requestId: '00000000-0000-4000-8000-000000000004' };
  savePendingRequest(sessionStorage, scope, old);
  let finishDiscard!: (value: { data: { conversationId: string }; status: number }) => void;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockRejectedValue(new RequestError(404));
  vi.mocked(api.initializeAssistantConversation).mockReturnValue(new Promise((resolve) => { finishDiscard = resolve; }) as never);
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Abandonner cette reprise' }));
  await waitFor(() => expect(api.initializeAssistantConversation).toHaveBeenCalledOnce());
  view.unmount();
  clearPendingRequest(sessionStorage, scope);
  savePendingRequest(sessionStorage, scope, replacement);
  await act(async () => { finishDiscard({ data: { conversationId: replacement.conversationId }, status: 200 }); });
  expect(loadPendingRequest(sessionStorage, scope)).toEqual(replacement);
});

it('keeps a failed confirmation retryable with the same request identity', async () => {
  const user = userEvent.setup();
  const householdId = 'household-retry';
  const actionId = '00000000-0000-4000-8000-000000000001';
  const source = { conversationId: actionId, requestId: actionId };
  saveLatestAssistantRun(sessionStorage, { actor: 'actor-1', household: householdId }, source);
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'completed', events: [
    { version: 1, sequence: 1, type: 'confirmation', payload: { actionId, message: 'Confirmer ?' } },
  ] }, status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'unknown' }, status: 200 } as never);
  vi.mocked(api.confirmAssistantAction).mockRejectedValueOnce(new TypeError('network lost'))
    .mockImplementation(async (_household, _action, body) => ({ data: { runId: body.requestId }, status: 202 }) as never);
  const signal = new AbortController().signal;
  const actions = { user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  const button = await screen.findByRole('button', { name: 'Confirmer l’action' });
  await user.click(button);
  await waitFor(() => expect(api.confirmAssistantAction).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  view.unmount();
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await user.click(await screen.findByRole('button', { name: 'Confirmer l’action' }));
  await waitFor(() => expect(api.confirmAssistantAction).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.confirmAssistantAction).mock.calls[1][2]).toEqual(vi.mocked(api.confirmAssistantAction).mock.calls[0][2]);
});

it('restores a persisted confirmation before clearing a completed interrupted request', async () => {
  const householdId = 'household-restored';
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  const scope = { actor: 'actor-1', household: householdId };
  savePendingRequest(sessionStorage, scope, identity);
  saveLatestAssistantRun(sessionStorage, scope, { ...identity, requestId: '00000000-0000-4000-8000-000000000003' });
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'completed' }, status: 200 } as never);
  vi.mocked(api.getAssistantRun).mockImplementation(async (_household, runId) => runId !== identity.requestId
    ? ({ data: { status: 'completed', events: [] }, status: 200 } as never)
    : ({ data: { status: 'completed', events: [
    { version: 1, sequence: 1, type: 'confirmation', payload: { actionId: identity.conversationId, message: 'Confirmer la soupe ?' } },
    { version: 1, sequence: 2, type: 'completed', payload: { message: 'Résultat conservé' } },
  ] }, status: 200 } as never));
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  expect(await screen.findByText('Résultat conservé')).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Confirmer l’action' })).toBeTruthy();
  await waitFor(() => expect(loadPendingRequest(sessionStorage, scope)).toBeNull());
});

it('keeps a recovered receipt visible until the transcript contains its own request identity', async () => {
  const householdId = 'household-repeated-receipt';
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  const scope = { actor: 'actor-1', household: householdId };
  const answer = 'La demande a été annulée.';
  const older = { role: 'assistant', text: answer, requestId: '00000000-0000-4000-8000-000000000003' };
  savePendingRequest(sessionStorage, scope, identity);
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [older], status: 200 } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'completed', answer }, status: 200 } as never);
  vi.mocked(api.getAssistantRun).mockResolvedValue({ data: { status: 'completed', events: [
    { version: 1, sequence: 1, type: 'completed', payload: { message: answer } },
  ] }, status: 200 } as never);
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  await waitFor(() => expect(loadPendingRequest(sessionStorage, scope)).toBeNull());
  expect(screen.getAllByText(answer)).toHaveLength(2);
  act(() => client.setQueryData([...actions.queryKey, 'assistant-conversation'], [older, { ...older, requestId: identity.requestId }]));
  await waitFor(() => {
    expect(screen.getAllByText(answer)).toHaveLength(2);
    expect(screen.getAllByText(answer).every((node) => node.closest('li'))).toBe(true);
  });
});

it('discards the older session recovery on the server before unlocking the same conversation', async () => {
  const user = userEvent.setup();
  const householdId = 'household-replaced-session';
  const scope = { actor: 'actor-1', household: householdId };
  const identity = { conversationId: '00000000-0000-4000-8000-000000000001', requestId: '00000000-0000-4000-8000-000000000002' };
  savePendingRequest(sessionStorage, scope, identity);
  saveLatestAssistantRun(sessionStorage, scope, identity);
  vi.mocked(api.getAssistantConversation).mockResolvedValue({
    data: [{ role: 'user', text: 'Question conservée' }], status: 200,
  } as never);
  vi.mocked(api.getAssistantRequest).mockResolvedValue({ data: { status: 'session_replaced' }, status: 200 } as never);
  vi.mocked(api.getAssistantRun).mockRejectedValue(new RequestError(404));
  let releaseDiscard!: () => void;
  vi.mocked(api.discardAssistantRecovery).mockReturnValue(new Promise((resolve) => {
    releaseDiscard = () => resolve({ data: undefined, status: 204 });
  }) as never);
  const signal = new AbortController().signal;
  const actions = { user: { id: scope.actor }, signal, queryKey: ['household', scope.actor, householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T; status: number }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  const input = await screen.findByLabelText('Votre question') as HTMLTextAreaElement;
  expect(input.disabled).toBe(true);
  await user.click(await screen.findByRole('button', { name: 'Abandonner cette reprise' }));
  await waitFor(() => expect(api.discardAssistantRecovery).toHaveBeenCalledWith(householdId, identity, expect.anything()));
  expect(loadPendingRequest(sessionStorage, scope)).toEqual(identity);
  expect(input.disabled).toBe(true);
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [
    { role: 'user', text: 'Question conservée' },
    { role: 'assistant', text: 'Reçu de la session précédente', requestId: identity.requestId },
  ], status: 200 } as never);
  await act(async () => releaseDiscard());
  expect(await screen.findByText('Reçu de la session précédente')).toBeTruthy();
  expect(screen.getByText('Question conservée')).toBeTruthy();
  await waitFor(() => expect(input.disabled).toBe(false));
  expect(loadPendingRequest(sessionStorage, scope)).toBeNull();
  expect(api.resumeAssistantRequest).not.toHaveBeenCalled();
  expect(api.startAssistantRun).not.toHaveBeenCalled();
  expect(api.deleteAssistantConversation).not.toHaveBeenCalled();
});


it('shows the signed-in user’s quota and a threshold warning', async () => {
  const householdId = 'household-1';
  const signal = new AbortController().signal;
  const actions = { user: { id: 'actor-1' }, signal, queryKey: ['household', 'actor-1', householdId], refreshSession: vi.fn(),
    async run<T>(operation: (options: RequestInit) => Promise<{ data: T }>) { return (await operation({ signal })).data; },
  } as unknown as ReturnType<typeof useHouseholdActions>;
  vi.mocked(api.getAssistantConversation).mockResolvedValue({ data: [], status: 200 } as never);
  vi.mocked(api.getAssistantQuota).mockResolvedValue({ status: 200, data: { dailyInteractions: 24, dailyLimit: 30,
    monthlyCostMicros: 500_000, monthlyLimitMicros: 2_000_000 } } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AssistantConversation householdId={householdId} actions={actions} /></QueryClientProvider>);
  expect(await screen.findByText(/atteint 80 %/)).toBeTruthy();
  expect(screen.getByText(/24 \/ 30 interactions/)).toBeTruthy();
  expect(api.getAssistantQuota).toHaveBeenCalledWith(householdId, expect.objectContaining({ signal: expect.any(AbortSignal) }));
});
