import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import type { AddStockBody, Location, LocationPathSegment, StockQuantity } from '../api/generated';
import { RequestError, requestError, result } from '../api/request';
import { ActionForm, Loading, Notice, Panel } from '../ui/components';
import { privateOptions } from './private-scope';
import type { useHouseholdActions } from './private-scope';

type Actions = ReturnType<typeof useHouseholdActions>;
function formatSegment({ name, ordinal }: LocationPathSegment) {
  // Quoting keeps user-entered path separators and brackets distinct from the ones we add.
  const label = /["\\[\]›]|[^\S ]| {2,}/u.test(name)
    ? JSON.stringify(name).replace(/[^\S ]| {2,}/gu, (spaces) =>
      [...spaces].map((space) => '\\u' + space.charCodeAt(0).toString(16).padStart(4, '0')).join(''))
    : name;
  return ordinal === null ? label : label + ' [' + ordinal + ']';
}

function locationOptions(locations: Location[], freezerLabel: string) {
  const byId = new Map(locations.map((location) => [location.id, location]));
  const counts = new Map<string, number>();
  const siblingKey = (location: Location) => JSON.stringify([location.parentId, location.name]);
  for (const location of locations) {
    const key = siblingKey(location);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  function label(location: Location) {
    if (location.parentId === null) return freezerLabel;
    return formatSegment({
      name: location.name, ordinal: (counts.get(siblingKey(location)) ?? 0) > 1 ? location.position : null,
    });
  }
  return locations.map((location) => {
    const path = [label(location)];
    for (let parent = location.parentId; parent;) {
      const ancestor = byId.get(parent);
      if (!ancestor) break;
      path.unshift(label(ancestor));
      parent = ancestor.parentId;
    }
    return { value: location.id, label: path.join(' › ') };
  });
}

const units = Object.values(api.StockKnownQuantityUnit);
export function Inventory({ householdId, actions }: { householdId: string; actions: Actions }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [selectedFreezer, setSelectedFreezer] = useState('');
  const prefix = ['inventory', actions.user.id, householdId];
  const stock = useQuery({ queryKey: [...prefix, 'stock'], queryFn: ({ signal }) => result(api.listStock(householdId, privateOptions(actions, signal))), refetchOnMount: 'always' });
  const products = useQuery({ queryKey: [...prefix, 'products'], queryFn: ({ signal }) => result(api.listProducts(householdId, privateOptions(actions, signal))) });
  const freezers = useQuery({ queryKey: [...prefix, 'freezers'], queryFn: ({ signal }) => result(api.listFreezers(householdId, privateOptions(actions, signal))) });
  const freezerId = freezers.data?.find((item) => item.id === selectedFreezer)?.id ?? freezers.data?.[0]?.id;
  const freezer = useQuery({ queryKey: [...prefix, 'freezer', freezerId], enabled: Boolean(freezerId), queryFn: ({ signal }) => {
    if (!freezerId) throw new Error('Freezer required');
    return result(api.getFreezer(householdId, freezerId, privateOptions(actions, signal)));
  } });
  const problem = stock.error ?? products.error ?? freezers.error ?? freezer.error;
  useEffect(() => {
    if (!(problem instanceof RequestError)) return;
    if (problem.status === 401) void actions.refreshSession();
    if (problem.status === 403 || problem.status === 404) void actions.refresh();
  }, [problem]);
  if (problem) return <Notice error>{requestError(problem)}</Notice>;
  if (!stock.data || !products.data || !freezers.data) return <Loading />;
  const productNames = new Map(products.data.map((item) => [item.id, item.name]));
  const availableFreezers = freezers.data;
  const freezerLabels = new Map(availableFreezers.map((item) => {
    const sameName = availableFreezers.filter(({ name }) => name === item.name);
    const label = formatSegment({ name: item.name, ordinal: sameName.length > 1 ? sameName.indexOf(item) + 1 : null });
    return [item.id, label];
  }));
  return <div className="panels"><Panel title={t('inventory')}>
    {stock.data.length === 0 ? <p className="muted">{t('emptyInventory')}</p> : <ul>
      {stock.data.map((item) => <li key={item.positionId}>
        <strong>{productNames.get(item.productId) ?? t('unavailable')}</strong>{' · '}
        {item.locationPath?.map(formatSegment).join(' › ') ?? t('unavailable')}{' · '}
        {item.quantity.kind === 'UNKNOWN' ? t('quantityUnknown')
          : `${item.quantity.kind === 'ESTIMATED' ? '≈ ' : ''}${item.quantity.value} ${t(`unit_${item.quantity.unit}`)}`}
      </li>)}
    </ul>}
    {!products.data.length ? <Notice>{t('needProduct')}</Notice>
      : !freezers.data.length ? <Notice>{t('needFreezer')}</Notice>
        : <>
          <label className="field">{t('selectFreezer')}<select value={freezerId} onChange={(event) => setSelectedFreezer(event.target.value)}>
            {freezers.data.map((item) => <option key={item.id} value={item.id}>{freezerLabels.get(item.id)}</option>)}
          </select></label>
          {!freezer.data ? <Loading /> : <ActionForm key={freezer.data.id} fields={[
            { name: 'productId', label: t('selectProduct'), options: products.data.map((item) => ({ value: item.id, label: item.name })), value: products.data[0].id },
            { name: 'locationId', label: t('stockLocation'), options: locationOptions(freezer.data.locations, freezerLabels.get(freezer.data.id) ?? formatSegment({ name: freezer.data.name, ordinal: null })), value: freezer.data.rootLocationId },
            { name: 'kind', label: t('quantityKind'), options: ['UNKNOWN', 'EXACT', 'ESTIMATED'].map((value) => ({ value, label: t(value) })), value: 'UNKNOWN' },
            { name: 'value', label: t('quantityValue'), optional: true },
            { name: 'unit', label: t('quantityUnit'), options: units.map((value) => ({ value, label: t(`unit_${value}`) })), value: 'piece' },
          ]} submit={t('addStock')} onSubmit={async ({ productId, locationId, kind, value, unit }) => {
            const selectedUnit = units.find((item) => item === unit);
            let quantity: StockQuantity;
            if (kind === 'UNKNOWN') {
              quantity = { kind };
            } else {
              if (!selectedUnit) throw new RequestError(400);
              const decimal = value.trim().replace(',', '.').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
              quantity = { kind: kind === 'ESTIMATED' ? kind : 'EXACT', value: decimal, unit: selectedUnit };
            }
            const input = { productId, freezerId: freezer.data.id, locationId, quantity };
            const payload = JSON.stringify(input);
            const pending = actions.pendingStockCommands.get(householdId) ?? new Map<string, string>();
            actions.pendingStockCommands.set(householdId, pending);
            const commandId = pending.get(payload) ?? crypto.randomUUID();
            pending.set(payload, commandId);
            function clearCommand() {
              if (pending.get(payload) === commandId) pending.delete(payload);
            }
            const request: AddStockBody = { ...input, commandId };
            try {
              await actions.run((options) => api.addStock(householdId, request, options), false);
            } catch (error) {
              if (error instanceof RequestError && error.status === 400) clearCommand();
              throw error;
            }
            clearCommand();
            await client.invalidateQueries({ queryKey: [...prefix, 'stock'] });
            actions.signal.throwIfAborted();
          }} />}
        </>}
  </Panel></div>;
}
