import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { ActionForm, ConfirmDialog, Notice, Panel } from './components';

function HouseholdActions() {
  const [name, setName] = useState('');
  const [open, setOpen] = useState(false);
  return <Panel title="Foyer">
    <ActionForm fields={[{ name: 'name', label: 'Nom du foyer' }]} submit="Créer" onSubmit={async ({ name }) => setName(name)} />
    {name && <>
      <Notice>{name}</Notice>
      <button type="button" className="button button-outline-danger" onClick={() => setOpen(true)}>Supprimer le foyer</button>
      <ConfirmDialog open={open} onOpenChange={setOpen}
        title={`Supprimer le foyer « ${name} » ?`} description="Les membres perdront l’accès."
        label="Supprimer définitivement" onConfirm={async () => setName('')} />
    </>}
  </Panel>;
}

export default { title: 'Households/Actions', component: HouseholdActions } satisfies Meta<typeof HouseholdActions>;
export const CreateAndConfirm: StoryObj<typeof HouseholdActions> = {};
