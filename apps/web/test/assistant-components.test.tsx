// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import '../src/i18n';
import { AssistantInteraction } from '../src/features/assistant-components';

afterEach(cleanup);

it('renders server confirmation as accessible buttons and sends the chosen action', async () => {
  const user = userEvent.setup();
  const onDecision = vi.fn();
  render(<AssistantInteraction interaction={{ kind: 'confirmation', actionId: '00000000-0000-4000-8000-000000000001', message: '<b>Confirmer ?</b>' }} disabled={false} onDecision={onDecision} />);
  expect(screen.getByText('<b>Confirmer ?</b>')).toBeTruthy();
  await user.tab();
  await user.keyboard('{Enter}');
  expect(onDecision).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001', 'confirm');
});

it('renders inventory events through the local component registry', async () => {
  const { AssistantInventory } = await import('../src/features/assistant-components');
  render(<AssistantInventory count={3} />);
  expect(screen.getByText(/3/)).toBeTruthy();
});
