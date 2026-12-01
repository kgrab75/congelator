import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Container, Folder, Snowflake } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import type { FreezerDetail, FreezerTemplate, Location } from '../api/generated';
import { RequestError, requestError, result } from '../api/request';
import { ActionForm, ConfirmDialog, Loading, Notice, Panel } from '../ui/components';
import { privateOptions } from './private-scope';
import type { useHouseholdActions } from './private-scope';

type Actions = ReturnType<typeof useHouseholdActions>;
const templates: FreezerTemplate[] = ['custom', 'upright', 'chest', 'fridge-compartment'];

export function LocationList({
  freezer, selected, onSelect,
}: { freezer: FreezerDetail; selected?: string; onSelect(id: string): void }) {
  const { t } = useTranslation();
  const children = new Map<string | null, Location[]>();
  for (const location of freezer.locations) {
    const siblings = children.get(location.parentId) ?? [];
    siblings.push(location);
    children.set(location.parentId, siblings);
  }
  function branch(parent: string | null) {
    const nodes = children.get(parent);
    if (!nodes?.length) return null;
    return <ul className="locations">{nodes.map((location) => <li key={location.id}>
      <button type="button" className="location" aria-pressed={selected === location.id} onClick={() => onSelect(location.id)}>
        {location.parentId === null
          ? <Snowflake size={17} aria-hidden="true" />
          : <Folder size={17} aria-hidden="true" />}
        <span>{location.name}</span>
        {location.parentId === null && <small>{t('root')}</small>}
      </button>
      {branch(location.id)}
    </li>)}</ul>;
  }
  return branch(null);
}

export function Equipment({ householdId, actions }: { householdId: string; actions: Actions }) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const [selected, setSelected] = useState('');
  const prefix = ['equipment', actions.user.id, householdId];
  const list = useQuery({
    queryKey: [...prefix, 'list'],
    queryFn: ({ signal }) => result(api.listFreezers(householdId, privateOptions(actions, signal))),
  });
  const freezerId = list.isError ? undefined : list.data?.find(({ id }) => id === selected)?.id ?? list.data?.[0]?.id;
  const detail = useQuery({
    queryKey: [...prefix, 'detail', freezerId],
    enabled: Boolean(freezerId),
    queryFn: ({ signal }) => {
      if (!freezerId) throw new Error('Provide a freezer');
      return result(api.getFreezer(householdId, freezerId, privateOptions(actions, signal)));
    },
  });
  const problem = list.error ?? detail.error;
  useEffect(() => {
    if (!(problem instanceof RequestError)) return;
    if (problem.status === 401) void actions.refreshSession();
    if (problem.status === 403 || problem.status === 404) void actions.refresh();
  // A failure only requires one membership check per observed response.
  }, [problem]);

  async function refresh() {
    await cache.invalidateQueries({ queryKey: prefix });
    actions.signal.throwIfAborted();
  }

  return <div className="equipment-grid">
    <Panel title={t('freezers')}>
      {list.isPending ? <Loading /> : list.isError ? <Notice error>{requestError(list.error)}</Notice>
        : list.data.length === 0 ? <p className="muted">{t('noFreezers')}</p>
          : <ul className="equipment-list">{list.data.map((freezer) => <li key={freezer.id}>
            <button type="button" className="equipment-button" aria-pressed={freezerId === freezer.id}
              onClick={() => setSelected(freezer.id)}>
              <Container size={20} aria-hidden="true" />
              <span><strong>{freezer.name}</strong><small>{t(freezer.template)}</small></span>
              <ChevronRight size={17} aria-hidden="true" />
            </button>
          </li>)}</ul>}
      <ActionForm fields={[
        { name: 'name', label: t('freezerName') },
        { name: 'template', label: t('template'), value: 'custom', options: templates.map((value) => ({ value, label: t(value) })) },
      ]} submit={t('createFreezer')} onSubmit={async ({ name, template }) => {
        const selected = templates.find((value) => value === template);
        const created = await actions.run((options) => api.createFreezer(householdId, { name, template: selected }, options), false);
        await refresh();
        setSelected(created.id);
      }} />
    </Panel>
    {freezerId && (detail.isPending ? <Loading /> : detail.isError
      ? <Notice error>{requestError(detail.error)}</Notice>
      : <EquipmentDetail key={freezerId} householdId={householdId} freezer={detail.data} actions={actions} refresh={refresh} />)}
  </div>;
}

function EquipmentDetail({
  freezer, householdId, actions, refresh,
}: { freezer: FreezerDetail; householdId: string; actions: Actions; refresh(): Promise<void> }) {
  const { t } = useTranslation();
  const [chosenLocation, chooseLocation] = useState(freezer.rootLocationId);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [notice, setNotice] = useState('');
  const selected = freezer.locations.find(({ id }) => id === chosenLocation);
  const parents = freezer.locations.map(({ id, name }) => ({ value: id, label: name }));
  async function changed() {
    await refresh();
    setNotice(t('success'));
  }
  return <Panel title={freezer.name}>
    {notice && <Notice>{notice}</Notice>}
    <div className="structure-layout">
      <section>
        <h3>{t('locations')}</h3>
        <LocationList freezer={freezer} selected={chosenLocation} onSelect={chooseLocation} />
      </section>
      <div className="structure-actions">
        <details><summary>{t('renameFreezer')}</summary>
          <ActionForm key={freezer.name} fields={[{ name: 'name', label: t('freezerName'), value: freezer.name }]}
            submit={t('renameFreezer')} secondary onSubmit={async ({ name }) => {
              await actions.run((options) => api.renameFreezer(householdId, freezer.id, { name }, options), false);
              await changed();
            }} />
        </details>
        <details><summary>{t('addLocation')}</summary>
          <ActionForm key={chosenLocation} fields={[
            { name: 'name', label: t('locationName') },
            { name: 'parentId', label: t('parent'), value: selected?.id ?? freezer.rootLocationId, options: parents },
          ]} submit={t('addLocation')} onSubmit={async ({ name, parentId }) => {
            const location = await actions.run((options) => api.addLocation(householdId, freezer.id, { name, parentId }, options), false);
            await changed();
            chooseLocation(location.id);
          }} />
        </details>
        {selected && selected.parentId !== null && <div key={selected.id} className="structure-selected">
          <h3>{selected.name}</h3>
          <details><summary>{t('renameLocation')}</summary>
            <ActionForm key={selected.name} fields={[{ name: 'name', label: t('locationName'), value: selected.name }]}
              submit={t('renameLocation')} secondary onSubmit={async ({ name }) => {
                await actions.run((options) => api.editLocation(householdId, freezer.id, selected.id, { name }, options), false);
                await changed();
              }} />
          </details>
          <details><summary>{t('moveLocation')}</summary>
            <ActionForm key={selected.parentId} fields={[{
              name: 'parentId', label: t('parent'), value: selected.parentId,
              options: parents.filter(({ value }) => value !== selected.id),
            }]} submit={t('moveLocation')} secondary onSubmit={async ({ parentId }) => {
              await actions.run((options) => api.editLocation(householdId, freezer.id, selected.id, { parentId }, options), false);
              await changed();
            }} />
          </details>
          {!freezer.locations.some(({ parentId }) => parentId === selected.id) &&
            <button type="button" className="button button-outline-danger" onClick={() => setConfirmRemoval(true)}>{t('removeLocation')}</button>}
          <ConfirmDialog title={t('removeLocation')} description={t('removeLocationText')} label={t('removeLocation')}
            open={confirmRemoval} onOpenChange={setConfirmRemoval} onConfirm={async () => {
              await actions.run((options) => api.removeLocation(householdId, freezer.id, selected.id, options), false);
              setConfirmRemoval(false);
              await changed();
              chooseLocation(freezer.rootLocationId);
            }} />
        </div>}
      </div>
    </div>
  </Panel>;
}
