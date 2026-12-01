// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { RequestError } from '../src/api/request';
import { ActionForm, ConfirmDialog } from '../src/ui/components';

afterEach(cleanup);

it('submits keyboard input and renders localized server rejection', async () => {
  const user = userEvent.setup();
  const submit = vi.fn(async () => { throw new RequestError(403); });
  render(<ActionForm fields={[{ name: 'name', label: 'Nom du foyer' }]} submit="Créer" onSubmit={submit} />);
  await user.tab();
  expect(document.activeElement).toBe(screen.getByLabelText('Nom du foyer'));
  await user.keyboard('Maison{Enter}');
  expect(submit).toHaveBeenCalledWith({ name: 'Maison' });
  expect((await screen.findByRole('alert')).textContent).toContain('Vous n’avez pas accès à cette action.');
  expect((screen.getByLabelText('Nom du foyer') as HTMLInputElement).value).toBe('Maison');
});

it('focuses cancel and dismisses a confirmation with Escape', async () => {
  const user = userEvent.setup();
  const confirm = vi.fn(async () => undefined);
  function Fixture() {
    const [open, setOpen] = useState(false);
    return <>
      <button type="button" onClick={() => setOpen(true)}>Ouvrir</button>
      <ConfirmDialog title="Supprimer le foyer" description="Cette action retire l’accès." label="Supprimer"
        open={open} onOpenChange={setOpen} onConfirm={confirm} />
    </>;
  }
  render(<Fixture />);
  await user.tab();
  await user.keyboard('{Enter}');
  const dialog = screen.getByRole('alertdialog', { name: 'Supprimer le foyer' });
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Annuler' }));
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(confirm).not.toHaveBeenCalled();
});
