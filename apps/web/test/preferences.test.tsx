// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import '../src/i18n';
import { Preferences } from '../src/features/preferences';
import * as api from '../src/api/generated';

vi.mock('../src/api/generated', () => ({
  listPreferences: vi.fn(), initializeAssistantConversation: vi.fn(), proposePreference: vi.fn(), decidePreference: vi.fn(),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('shows only personal scope to members and asks for confirmation before saving', async () => {
  vi.mocked(api.listPreferences).mockResolvedValue({ data: [], status: 200, headers: new Headers() });
  vi.mocked(api.initializeAssistantConversation).mockResolvedValue({ data: { conversationId: 'conversation' }, status: 200, headers: new Headers() });
  vi.mocked(api.proposePreference).mockResolvedValue({ data: { id: 'proposal' }, status: 201, headers: new Headers() });
  vi.mocked(api.decidePreference).mockResolvedValue({ data: { status: 'CONFIRMED' }, status: 200, headers: new Headers() });
  const actions = { user: { id: 'actor' }, signal: new AbortController().signal, queryKey: ['household', 'actor', 'home'],
    run: async (operation: (options: RequestInit) => Promise<{ data: unknown }>) => (await operation({})).data };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><Preferences householdId="home" owner={false} actions={actions as never} /></QueryClientProvider>);
  expect(await screen.findByLabelText('Habitude')).toBeTruthy();
  expect(screen.queryByRole('option', { name: 'Foyer' })).toBeNull();
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Habitude'), 'Tiroir haut');
  await user.click(screen.getByRole('button', { name: 'Proposer' }));
  expect(await screen.findByText(/Enregistrer « Tiroir haut »/)).toBeTruthy();
  expect(api.decidePreference).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Confirmer l’action' }));
  expect(api.decidePreference).toHaveBeenCalledWith('home', 'proposal', { accepted: true, conversationId: 'conversation' }, expect.anything());
});
