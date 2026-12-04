// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../src/api/generated', () => ({
  getAssistantConversation: vi.fn(),
  deleteAssistantConversation: vi.fn(),
  askAssistant: vi.fn(),
}));

import * as api from '../src/api/generated';
import { AssistantConversation } from '../src/features/assistant';
import type { useHouseholdActions } from '../src/features/private-scope';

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
  await waitFor(() => expect(api.askAssistant).toHaveBeenCalledWith(householdId, { message: `confirme ${actionId}` }, expect.anything()));
});

it('prepares a clarification without asking the user to type its identifier', async () => {
  const user = userEvent.setup();
  const householdId = 'household-1';
  const clarificationId = '00000000-0000-4000-8000-000000000001';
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
  await waitFor(() => expect(api.askAssistant).toHaveBeenCalledWith(householdId, {
    message: `précise ${clarificationId} 2 : consomme 1 portion de soupe dans tiroir haut`,
  }, expect.anything()));
});

it('clears a selected clarification when the conversation is deleted', async () => {
  const user = userEvent.setup();
  const householdId = 'household-1';
  const id = '00000000-0000-4000-8000-000000000001';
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
  await waitFor(() => expect(api.askAssistant).toHaveBeenCalledWith(householdId, { message: 'Que reste-t-il ?' }, expect.anything()));
});
