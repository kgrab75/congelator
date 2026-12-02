import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import type { AddStockBody, Freezer, Location, LocationPathSegment, Product, StockEntry, StockMoveInput, StockQuantity, StockWithdrawalInput } from '../api/generated';
import { RequestError, requestError, result } from '../api/request';
import { ActionForm, Loading, Notice, Panel } from '../ui/components';
import { privateOptions } from './private-scope';
import type { useHouseholdActions } from './private-scope';

type Actions = ReturnType<typeof useHouseholdActions>;
type StockEquivalence = api.StockEquivalence;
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
type StockChangeRequest = StockMoveInput | StockWithdrawalInput;
type StockChange = Omit<StockMoveInput, 'commandId'> | Omit<StockWithdrawalInput, 'commandId'>;
type StockAction = Pick<StockMoveInput, 'operation' | 'freezerId' | 'locationId'>
  | Pick<StockWithdrawalInput, 'operation' | 'amount'>;
interface PendingStockChange {
  request: StockChangeRequest;
  sourceLabel: string;
  status: 'sending' | 'retry';
  error?: string;
}
interface PendingSplit {
  request: api.SplitStockInput;
  sourceLabel: string;
  status: 'sending' | 'retry';
  error?: string;
}
interface PendingCorrection {
  request: api.CorrectStockInput;
  sourceLabel: string;
  status: 'sending' | 'retry';
  error?: string;
}
interface PendingUndo {
  request: api.UndoStockInput;
  label: string;
  status: 'sending' | 'retry';
  error?: string;
}
interface PendingReconcile {
  request: api.ReconcileMissingInput;
  label: string;
  status: 'sending' | 'retry';
  error?: string;
}

function normalizeDecimal(value: string) {
  return value.trim().replace(',', '.').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

function stockLabels(stock: StockEntry[], format: (quantity: StockQuantity) => string, fallback: string,
  lotLabel: (number: number) => string, containerLabel: (id: string) => string,
) {
  const groups = new Map<string, StockEntry[]>();
  const labels = new Map<string, string>();
  for (const item of stock) {
    const path = item.locationPath?.map(formatSegment).join(' › ') ?? fallback;
    const label = `${path} · ${format(item.quantity)}${item.individualContainer ? ` · ${containerLabel(item.positionId)}` : ''}`;
    labels.set(item.positionId, label);
    const key = JSON.stringify([item.productId, label]);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.length > 1) group.forEach(({ positionId }, index) => {
      labels.set(positionId, `${labels.get(positionId)} · ${lotLabel(index + 1)}`);
    });
  }
  return labels;
}

export function Inventory({ householdId, actions }: { householdId: string; actions: Actions }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [selectedFreezer, setSelectedFreezer] = useState('');
  const [stockSearch, setStockSearch] = useState('');
  const [stockFreezer, setStockFreezer] = useState('');
  useEffect(() => { setStockSearch(''); setStockFreezer(''); }, [householdId, actions.user.id]);
  const prefix = ['inventory', actions.user.id, householdId];
  const pendingKey = [...prefix, 'pending-change'];
  const pendingSplitKey = [...prefix, 'pending-split'];
  const pendingCorrectionKey = [...prefix, 'pending-correction'];
  const pendingUndoKey = [...prefix, 'pending-undo'];
  const pendingReconcileKey = [...prefix, 'pending-reconcile'];
  const { data: pending } = useQuery<PendingStockChange | null>({
    queryKey: pendingKey, initialData: null, enabled: false, gcTime: Infinity,
  });
  const { data: pendingSplit } = useQuery<PendingSplit | null>({
    queryKey: pendingSplitKey, initialData: null, enabled: false, gcTime: Infinity,
  });
  const { data: pendingCorrection } = useQuery<PendingCorrection | null>({
    queryKey: pendingCorrectionKey, initialData: null, enabled: false, gcTime: Infinity,
  });
  const { data: pendingUndo } = useQuery<PendingUndo | null>({
    queryKey: pendingUndoKey, initialData: null, enabled: false, gcTime: Infinity,
  });
  const { data: pendingReconcile } = useQuery<PendingReconcile | null>({
    queryKey: pendingReconcileKey, initialData: null, enabled: false, gcTime: Infinity,
  });
  const stock = useQuery({ queryKey: [...prefix, 'stock'], queryFn: ({ signal }) => result(api.listStock(householdId, privateOptions(actions, signal))), refetchOnMount: 'always' });
  const totals = useQuery({ queryKey: [...prefix, 'totals'], queryFn: ({ signal }) => result(api.listStockTotals(householdId, privateOptions(actions, signal))), refetchOnMount: 'always' });
  const history = useQuery({ queryKey: [...prefix, 'history'], queryFn: ({ signal }) => result(api.listStockHistory(householdId, privateOptions(actions, signal))), refetchOnMount: 'always' });
  const equivalences = useQuery({ queryKey: [...prefix, 'equivalences'], queryFn: ({ signal }) => result(api.listStockEquivalences(householdId, privateOptions(actions, signal))), refetchOnMount: 'always' });
  const products = useQuery({ queryKey: [...prefix, 'products'], queryFn: ({ signal }) => result(api.listProducts(householdId, undefined, privateOptions(actions, signal))) });
  const freezers = useQuery({ queryKey: [...prefix, 'freezers'], queryFn: ({ signal }) => result(api.listFreezers(householdId, privateOptions(actions, signal))) });
  const freezerId = freezers.data?.find((item) => item.id === selectedFreezer)?.id ?? freezers.data?.[0]?.id;
  const freezer = useQuery({ queryKey: [...prefix, 'freezer', freezerId], enabled: Boolean(freezerId), queryFn: ({ signal }) => {
    if (!freezerId) throw new Error('Freezer required');
    return result(api.getFreezer(householdId, freezerId, privateOptions(actions, signal)));
  } });
  const problem = stock.error ?? totals.error ?? history.error ?? equivalences.error ?? products.error ?? freezers.error ?? freezer.error;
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
  const formatQuantity = (quantity: StockQuantity) => quantity.kind === 'UNKNOWN' ? t('quantityUnknown')
    : `${quantity.kind === 'ESTIMATED' ? '≈ ' : ''}${quantity.value} ${t(`unit_${quantity.unit}`)}`;
  const stockLabel = stockLabels(stock.data, formatQuantity, t('unavailable'), (number) => t('stockLotNumber', { number }),
    (id) => t('stockContainerId', { id }));
  const searchTerm = stockSearch.trim().toLocaleLowerCase();
  const visibleStock = stock.data.filter((item) => {
    const product = products.data.find(({ id }) => id === item.productId);
    return (!stockFreezer || item.freezerId === stockFreezer)
      && (!searchTerm || [product?.name ?? '', ...(product?.aliases ?? []), stockLabel.get(item.positionId) ?? '']
        .some((value) => value.toLocaleLowerCase().includes(searchTerm)));
  });
  async function refreshStock() {
    await Promise.all(['stock', 'totals', 'history', 'equivalences'].map((key) => client.invalidateQueries({ queryKey: [...prefix, key] })));
    actions.signal.throwIfAborted();
  }
  async function addStock(input: Omit<AddStockBody, 'commandId'>) {
    const payload = JSON.stringify(input);
    const pending = actions.pendingStockCommands.get(householdId) ?? new Map<string, string>();
    actions.pendingStockCommands.set(householdId, pending);
    const commandId = pending.get(payload) ?? crypto.randomUUID();
    pending.set(payload, commandId);
    function clearCommand() {
      if (pending.get(payload) === commandId) pending.delete(payload);
    }
    try {
      await actions.run((options) => api.addStock(householdId, { ...input, commandId }, options), false);
    } catch (error) {
      if (error instanceof RequestError && error.status === 400) clearCommand();
      throw error;
    }
    clearCommand();
    await refreshStock();
  }
  async function sendChange(request: StockChangeRequest, sourceLabel: string, retry: boolean) {
    const current = client.getQueryData<PendingStockChange | null>(pendingKey);
    if (retry ? current?.status !== 'retry' || current.request.commandId !== request.commandId : !!current) {
      throw new RequestError(409);
    }
    client.setQueryData<PendingStockChange>(pendingKey, { request, sourceLabel, status: 'sending' });
    function updatePending(value: PendingStockChange | null) {
      const current = client.getQueryData<PendingStockChange | null>(pendingKey);
      if (current?.request.commandId === request.commandId) client.setQueryData(pendingKey, value);
    }
    try {
      await actions.run((options) => api.changeStock(householdId, request, options), false);
    } catch (error) {
      const rejected = error instanceof RequestError && [400, 404, 409].includes(error.status);
      updatePending(rejected ? null : { request, sourceLabel, status: 'retry', error: requestError(error) });
      throw error;
    }
    try {
      await refreshStock();
    } finally {
      updatePending(null);
    }
  }
  async function sendSplit(request: api.SplitStockInput, sourceLabel: string, retry: boolean) {
    const current = client.getQueryData<PendingSplit | null>(pendingSplitKey);
    if (retry ? current?.status !== 'retry' || current.request.commandId !== request.commandId : !!current) {
      throw new RequestError(409);
    }
    client.setQueryData<PendingSplit>(pendingSplitKey, { request, sourceLabel, status: 'sending' });
    function updatePending(value: PendingSplit | null) {
      const current = client.getQueryData<PendingSplit | null>(pendingSplitKey);
      if (current?.request.commandId === request.commandId) client.setQueryData(pendingSplitKey, value);
    }
    try {
      await actions.run((options) => api.splitStock(householdId, request, options), false);
    } catch (error) {
      const rejected = error instanceof RequestError && [400, 404, 409].includes(error.status);
      updatePending(rejected ? null : { request, sourceLabel, status: 'retry', error: requestError(error) });
      throw error;
    }
    try { await refreshStock(); } finally { updatePending(null); }
  }
  async function sendCorrection(request: api.CorrectStockInput, sourceLabel: string, retry: boolean) {
    const current = client.getQueryData<PendingCorrection | null>(pendingCorrectionKey);
    if (retry ? current?.status !== 'retry' || current.request.commandId !== request.commandId : !!current) throw new RequestError(409);
    client.setQueryData<PendingCorrection>(pendingCorrectionKey, { request, sourceLabel, status: 'sending' });
    function updatePending(value: PendingCorrection | null) {
      const current = client.getQueryData<PendingCorrection | null>(pendingCorrectionKey);
      if (current?.request.commandId === request.commandId) client.setQueryData(pendingCorrectionKey, value);
    }
    try {
      await actions.run((options) => api.correctStock(householdId, request, options), false);
    } catch (error) {
      const rejected = error instanceof RequestError && [400, 404, 409].includes(error.status);
      updatePending(rejected ? null : { request, sourceLabel, status: 'retry', error: requestError(error) });
      if (rejected && error instanceof RequestError && error.status === 409) await refreshStock();
      throw error;
    }
    try { await refreshStock(); } finally { updatePending(null); }
  }
  async function sendUndo(request: api.UndoStockInput, label: string, retry: boolean) {
    const current = client.getQueryData<PendingUndo | null>(pendingUndoKey);
    if (retry ? current?.status !== 'retry' || current.request.commandId !== request.commandId : !!current) throw new RequestError(409);
    client.setQueryData<PendingUndo>(pendingUndoKey, { request, label, status: 'sending' });
    function updatePending(value: PendingUndo | null) {
      const current = client.getQueryData<PendingUndo | null>(pendingUndoKey);
      if (current?.request.commandId === request.commandId) client.setQueryData(pendingUndoKey, value);
    }
    try {
      await actions.run((options) => api.undoStock(householdId, request, options), false);
    } catch (error) {
      const rejected = error instanceof RequestError && [400, 404, 409].includes(error.status);
      updatePending(rejected ? null : { request, label, status: 'retry', error: requestError(error) });
      if (rejected && error instanceof RequestError && error.status === 409) await refreshStock();
      throw error;
    }
    try { await refreshStock(); } finally { updatePending(null); }
  }
  async function sendReconcile(request: api.ReconcileMissingInput, label: string, retry: boolean) {
    const current = client.getQueryData<PendingReconcile | null>(pendingReconcileKey);
    if (retry ? current?.status !== 'retry' || current.request.commandId !== request.commandId : !!current) throw new RequestError(409);
    client.setQueryData<PendingReconcile>(pendingReconcileKey, { request, label, status: 'sending' });
    function updatePending(value: PendingReconcile | null) {
      const current = client.getQueryData<PendingReconcile | null>(pendingReconcileKey);
      if (current?.request.commandId === request.commandId) client.setQueryData(pendingReconcileKey, value);
    }
    try { await actions.run((options) => api.reconcileMissingStock(householdId, request, options), false); }
    catch (error) {
      const rejected = error instanceof RequestError && [400, 404, 409].includes(error.status);
      updatePending(rejected ? null : { request, label, status: 'retry', error: requestError(error) });
      if (rejected && error instanceof RequestError && error.status === 409) await refreshStock();
      throw error;
    }
    try { await refreshStock(); } finally { updatePending(null); }
  }
  return <div className="panels"><Panel title={t('inventory')}>
    <label className="field">{t('searchStock')}<input value={stockSearch} onChange={(event) => setStockSearch(event.target.value)} /></label>
    <label className="field">{t('filterStockFreezer')}<select value={stockFreezer} onChange={(event) => setStockFreezer(event.target.value)}>
      <option value="">{t('allStockFreezers')}</option>
      {availableFreezers.map((item) => <option key={item.id} value={item.id}>{freezerLabels.get(item.id)}</option>)}
    </select></label>
    {stock.data.length === 0 ? <p className="muted">{t('emptyInventory')}</p> : visibleStock.length === 0
      ? <p className="muted">{t('noMatchingStock')}</p> : <ul>
      {visibleStock.map((item) => <li key={item.positionId}>
        <strong>{productNames.get(item.productId) ?? t('unavailable')}</strong>{' · '}
        {stockLabel.get(item.positionId)}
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
              const decimal = normalizeDecimal(value);
              quantity = { kind: kind === 'ESTIMATED' ? kind : 'EXACT', value: decimal, unit: selectedUnit };
            }
            await addStock({ productId, freezerId: freezer.data.id, locationId, quantity });
          }} />}
        </>}
  </Panel>
    {!!totals.data?.length && <Panel title={t('stockTotals')}>
      <p className="muted">{t('stockTotalsScope')}</p>
      <dl>
        {totals.data.map(({ productId, quantities, hasUnknown }) => <div key={productId}>
          <dt><strong>{productNames.get(productId) ?? t('unavailable')}</strong></dt>
          <dd>{[
            ...quantities.map(formatQuantity),
            ...(hasUnknown ? [t(quantities.length ? 'stockPartialUnknown' : 'quantityUnknown')] : []),
          ].join(' · ')}</dd>
        </div>)}
      </dl>
    </Panel>}
    <StockChanges householdId={householdId} actions={actions} stock={stock.data} labels={stockLabel}
      products={products.data} freezers={availableFreezers} freezerLabels={freezerLabels}
      submit={(input, label) => sendChange({ ...input, commandId: crypto.randomUUID() }, label, false)}
      pending={pending} retry={(command) => sendChange(command.request, command.sourceLabel, true)} />
    <SplitContainers stock={stock.data} products={products.data} labels={stockLabel} pending={pendingSplit}
      save={(source, quantities) => sendSplit({ positionId: source.positionId, sourceFreezerId: source.freezerId,
        sourceLocationId: source.locationId, quantities, commandId: crypto.randomUUID() },
      [productNames.get(source.productId), stockLabel.get(source.positionId)].filter(Boolean).join(' · '), false)}
      retry={(command) => sendSplit(command.request, command.sourceLabel, true)} />
    <CorrectStock stock={stock.data} products={products.data} labels={stockLabel} pending={pendingCorrection}
      save={(source, quantity) => sendCorrection({ positionId: source.positionId, expectedVersion: source.version,
        quantity, commandId: crypto.randomUUID() }, [productNames.get(source.productId), stockLabel.get(source.positionId)].filter(Boolean).join(' · '), false)}
      retry={(command) => sendCorrection(command.request, command.sourceLabel, true)} />
    {history.data && <StockHistory entries={history.data} products={products.data} stock={stock.data} format={formatQuantity}
      householdId={householdId} actions={actions} freezers={availableFreezers} freezerLabels={freezerLabels}
      pending={pendingUndo} undo={(movementId, label) => sendUndo({ movementId, commandId: crypto.randomUUID() }, label, false)}
      retry={(command) => sendUndo(command.request, command.label, true)} pendingReconcile={pendingReconcile}
      reconcile={(input, label) => sendReconcile({ ...input, commandId: crypto.randomUUID() }, label, false)}
      retryReconcile={(command) => sendReconcile(command.request, command.label, true)} />}
    {products.data.length > 0 && equivalences.data && <StockEquivalences
      products={products.data} stock={stock.data} labels={stockLabel} rules={equivalences.data}
      save={async (scope, target, rule) => {
        if (rule) await actions.run((options) => api.setStockEquivalence(householdId, scope, target, rule, options), false);
        else await actions.run((options) => api.clearStockEquivalence(householdId, scope, target, options), false);
        await refreshStock();
      }} />}
  </div>;
}

function CorrectStock({ stock, products, labels, save, pending, retry }: {
  stock: StockEntry[]; products: Product[]; labels: Map<string, string>; pending: PendingCorrection | null;
  save(source: StockEntry, quantity: StockQuantity | null): Promise<void>; retry(command: PendingCorrection): Promise<void>;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<StockEntry | null>(null);
  const [retryError, setRetryError] = useState('');
  const [saved, setSaved] = useState(false);
  const names = new Map(products.map(({ id, name }) => [id, name]));
  const present = selected && stock.some((item) => item.positionId === selected.positionId);
  if (!stock.length && !pending && !retryError && !saved) return null;
  return <Panel title={t('stockCorrection')}>
    <p>{t('stockCorrectionHelp')}</p>
    {saved && <Notice>{t('success')}</Notice>}
    {pending && <><p>{t('stockCorrectionPending', { source: pending.sourceLabel })}</p>
      {pending.status === 'retry' && <><Notice error>{pending.error}</Notice>
        <button type="button" className="button" onClick={() => {
          setRetryError('');
          void retry(pending).then(() => { setSelected(null); setSaved(true); }).catch((error: unknown) => setRetryError(requestError(error)));
        }}>{t('stockRetry')}</button></>}
      {pending.status === 'sending' && <Loading />}
    </>}
    {!pending && retryError && <Notice error>{retryError}</Notice>}
    <label className="field">{t('stockSource')}<select value={present ? selected.positionId : ''} disabled={Boolean(pending)} onChange={(event) => {
      setSelected(stock.find((item) => item.positionId === event.target.value) ?? null);
      setRetryError(''); setSaved(false);
    }}>
      <option value="">{t('stockChoose')}</option>
      {stock.map((item) => <option key={item.positionId} value={item.positionId}>{names.get(item.productId) ?? t('unavailable')} · {labels.get(item.positionId)}</option>)}
    </select></label>
    {selected && <div hidden={Boolean(pending)}><ActionForm key={`${selected.positionId}:${selected.version}`} disabled={Boolean(pending)}
      submit={t('stockCorrectionSave')} fields={[
        { name: 'kind', label: t('quantityKind'), value: selected.quantity.kind,
          options: ['UNKNOWN', 'EXACT', 'ESTIMATED', 'ABSENT'].map((value) => ({ value, label: t(value) })) },
        { name: 'value', label: t('quantityValue'), optional: true, value: selected.quantity.kind === 'UNKNOWN' ? '' : selected.quantity.value },
        { name: 'unit', label: t('quantityUnit'), value: selected.quantity.kind === 'UNKNOWN' ? 'piece' : selected.quantity.unit,
          options: units.map((value) => ({ value, label: t(`unit_${value}`) })) },
      ]} onSubmit={async ({ kind, value, unit }) => {
        const selectedUnit = units.find((item) => item === unit);
        if (!selectedUnit) throw new RequestError(400);
        const observed: StockQuantity | null = kind === 'ABSENT' ? null : kind === 'UNKNOWN' ? { kind }
          : { kind: kind === 'ESTIMATED' ? kind : 'EXACT', value: normalizeDecimal(value), unit: selectedUnit };
        setSaved(false); setRetryError('');
        try {
          await save(selected, observed);
          setSelected(null); setSaved(true);
        } catch (error) {
          setRetryError(requestError(error));
          throw error;
        }
      }} /></div>}
  </Panel>;
}

function StockHistory({ entries, products, stock, format, pending, undo, retry, householdId, actions,
  freezers, freezerLabels, pendingReconcile, reconcile, retryReconcile }: {
  entries: api.StockHistoryEntry[]; products: Product[]; stock: StockEntry[]; format(quantity: StockQuantity): string;
  pending: PendingUndo | null; undo(movementId: string, label: string): Promise<void>; retry(command: PendingUndo): Promise<void>;
  householdId: string; actions: Actions; freezers: Freezer[]; freezerLabels: Map<string, string>; pendingReconcile: PendingReconcile | null;
  reconcile(input: Omit<api.ReconcileMissingInput, 'commandId'>, label: string): Promise<void>; retryReconcile(command: PendingReconcile): Promise<void>;
}) {
  const { t } = useTranslation();
  const [undoError, setUndoError] = useState('');
  const [done, setDone] = useState(false);
  const [selectedMissing, setSelectedMissing] = useState<api.StockHistoryEntry | null>(null);
  const errorMessage = (error: unknown) => error instanceof RequestError && error.status === 409 ? t('undoConflict') : requestError(error);
  const names = new Map(products.map(({ id, name }) => [id, name]));
  const undone = new Set(entries.flatMap((entry) => entry.reverseOf ? [entry.reverseOf] : []));
  const reconciled = new Set(entries.flatMap((entry) => entry.reconciles && !undone.has(entry.id) ? [entry.reconciles] : []));
  const describe = (state: api.StockHistoryState | null) => {
    if (!state) return t('historyAbsent');
    const path = stock.find((item) => item.locationId === state.locationId && item.freezerId === state.freezerId)?.locationPath;
    const name = path?.map(formatSegment).join(' › ');
    return `${format(state.quantity)} · ${name ? t('historyCurrentPath', { name }) + ' · ' : ''}${t('historyLocation', { id: state.locationId, freezer: state.freezerId })}`;
  };
  function amount(value: api.StockWithdrawalAmount) {
    if (value.kind === 'MEASURED') return `${value.value} ${t(`unit_${value.unit}`)}`;
    if (value.kind === 'FRACTION') return `${value.numerator}/${value.denominator} · ${t(value.basis)}`;
    return t(value.kind);
  }
  return <Panel title={t('stockHistory')}>
    <p>{t('undoHelp')}</p>
    {done && <Notice>{t('success')}</Notice>}
    {pending && <><p>{t('undoPending', { label: pending.label })}</p>
      {pending.status === 'retry' && <><Notice error>{undoError || pending.error}</Notice>
        <button type="button" className="button" onClick={() => {
          setUndoError(''); setDone(false);
          void retry(pending).then(() => setDone(true)).catch((error: unknown) => setUndoError(errorMessage(error)));
        }}>{t('stockRetry')}</button></>}
      {pending.status === 'sending' && <Loading />}
    </>}
    {!pending && undoError && <Notice error>{undoError}</Notice>}
    {!entries.length ? <p>{t('historyEmpty')}</p> : <ol>{entries.map((entry) => <li key={entry.id}>
      <strong>{t(`historyOperation_${entry.operation}`)}</strong>{' · '}{new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(entry.occurredAt))}
      {' · '}{names.get(entry.productId) ?? t('unavailable')} · {t('historyActor', { id: entry.actorId })} · {t('historyManual')}
      <div>{t('historyPosition', { id: entry.positionId })}</div>
      <div>{t('historyBefore')}: {describe(entry.before)} · {t('historyAfter')}: {describe(entry.after)}</div>
      {entry.amount && <div>{t('historyAmount')}: {amount(entry.amount)}</div>}
      {entry.children.map((child) => <div key={child.positionId}>{t('stockContainerId', { id: child.positionId })}: {describe(child)}</div>)}
      {entry.removedChildren.map((child) => <div key={child.positionId}>{t('undoRemovedContainer', { id: child.positionId })}: {describe(child)}</div>)}
      {entry.reverseOf && <div>{t('undoOriginal', { id: entry.reverseOf })}</div>}
      {entry.reconciles && <div>{t('reconcileOriginal', { id: entry.reconciles })}</div>}
      {undone.has(entry.id) && <div>{t('undoAlreadyApplied')}</div>}
      {entry.operation !== 'UNDO' && !undone.has(entry.id) && <button type="button" className="button button-secondary"
        disabled={Boolean(pending)} onClick={() => {
          setUndoError(''); setDone(false);
          const label = `${t(`historyOperation_${entry.operation}`)} · ${names.get(entry.productId) ?? t('unavailable')}`;
          void undo(entry.id, label).then(() => setDone(true)).catch((error: unknown) => setUndoError(errorMessage(error)));
        }}>{t('undoAction')}</button>}
      {!entry.positionPresent && entry.after === null && ['CONSUME', 'DISCARD', 'THAW', 'CORRECT'].includes(entry.operation)
        && !undone.has(entry.id) && !reconciled.has(entry.id) && <button type="button" className="button button-secondary"
          disabled={Boolean(pendingReconcile)} onClick={() => setSelectedMissing(entry)}>{t('reconcileSelect')}</button>}
    </li>)}</ol>}
    <ReconcileMissing householdId={householdId} actions={actions} selected={selectedMissing} products={products}
      freezers={freezers} freezerLabels={freezerLabels} pending={pendingReconcile} save={reconcile} retry={retryReconcile}
      close={() => setSelectedMissing(null)} />
  </Panel>;
}

function ReconcileMissing({ householdId, actions, selected, products, freezers, freezerLabels, pending, save, retry, close }: {
  householdId: string; actions: Actions; selected: api.StockHistoryEntry | null; products: Product[]; freezers: Freezer[];
  freezerLabels: Map<string, string>; pending: PendingReconcile | null;
  save(input: Omit<api.ReconcileMissingInput, 'commandId'>, label: string): Promise<void>;
  retry(command: PendingReconcile): Promise<void>; close(): void;
}) {
  const { t } = useTranslation();
  const [freezerId, setFreezerId] = useState('');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const freezer = freezers.find((item) => item.id === freezerId);
  const details = useQuery({ queryKey: ['inventory', actions.user.id, householdId, 'freezer', freezer?.id],
    enabled: Boolean(freezer), queryFn: ({ signal }) => {
      if (!freezer) throw new Error('Freezer required');
      return result(api.getFreezer(householdId, freezer.id, privateOptions(actions, signal)));
    } });
  if (!selected && !pending && !error && !saved) return null;
  const label = selected ? [products.find((item) => item.id === selected.productId)?.name, selected.positionId].filter(Boolean).join(' · ') : '';
  return <div className="form">
    <h3>{t('reconcileTitle')}</h3>
    <p>{t('reconcileHelp')}</p>
    {saved && <Notice>{t('success')}</Notice>}
    {pending && <><p>{t('reconcilePending', { label: pending.label })}</p>
      {pending.status === 'retry' && <><Notice error>{error || pending.error}</Notice>
        <button type="button" className="button" onClick={() => {
          setError(''); setSaved(false);
          void retry(pending).then(() => { close(); setSaved(true); }).catch((failure: unknown) => setError(requestError(failure)));
        }}>{t('stockRetry')}</button></>}
      {pending.status === 'sending' && <Loading />}
    </>}
    {!pending && error && <Notice error>{error}</Notice>}
    {selected && <>
      <p>{label}</p>
      <label className="field">{t('selectFreezer')}<select value={freezer?.id ?? ''} disabled={Boolean(pending)} onChange={(event) => setFreezerId(event.target.value)}>
        <option value="">{t('stockChoose')}</option>
        {freezers.map((item) => <option key={item.id} value={item.id}>{freezerLabels.get(item.id)}</option>)}
      </select></label>
      {freezer && (details.error ? <Notice error>{requestError(details.error)}</Notice> : !details.data ? <Loading />
        : <div hidden={Boolean(pending)}><ActionForm key={`${selected.id}:${selected.lotVersion}:${freezer.id}`} disabled={Boolean(pending)}
          submit={t('stockCorrectionSave')} fields={[
            { name: 'locationId', label: t('stockLocation'), options: locationOptions(details.data.locations, freezerLabels.get(freezer.id) ?? freezer.name), value: details.data.rootLocationId },
            { name: 'kind', label: t('quantityKind'), options: ['UNKNOWN', 'EXACT', 'ESTIMATED'].map((value) => ({ value, label: t(value) })), value: 'UNKNOWN' },
            { name: 'value', label: t('quantityValue'), optional: true },
            { name: 'unit', label: t('quantityUnit'), options: units.map((value) => ({ value, label: t(`unit_${value}`) })), value: 'piece' },
            { name: 'container', label: t('reconcileTracking'), options: [{ value: 'false', label: t('reconcileUntracked') }, { value: 'true', label: t('reconcileContainer') }], value: 'false' },
          ]} onSubmit={async ({ locationId, kind, value, unit, container }) => {
            const selectedUnit = units.find((item) => item === unit);
            if (!selectedUnit) throw new RequestError(400);
            const quantity: StockQuantity = kind === 'UNKNOWN' ? { kind } : { kind: kind === 'ESTIMATED' ? kind : 'EXACT', value: normalizeDecimal(value), unit: selectedUnit };
            setError(''); setSaved(false);
            try {
              await save({ movementId: selected.id, expectedVersion: selected.lotVersion, freezerId: freezer.id,
                locationId, quantity, individualContainer: container === 'true' }, label);
              close(); setSaved(true);
            } catch (failure) { setError(requestError(failure)); throw failure; }
          }} /></div>)}
      {!pending && <button type="button" className="button button-secondary" onClick={() => { close(); setError(''); }}>{t('cancel')}</button>}
    </>}
  </div>;
}

function SplitContainers({ stock, products, labels, save, pending, retry }: {
  stock: StockEntry[]; products: Product[]; labels: Map<string, string>;
  save(source: StockEntry, quantities: string[]): Promise<void>;
  pending: PendingSplit | null;
  retry(command: PendingSplit): Promise<void>;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState('');
  const [retryError, setRetryError] = useState('');
  const candidates = stock.filter((item) => !item.individualContainer && item.quantity.kind !== 'UNKNOWN');
  const source = candidates.find((item) => item.positionId === selected);
  if (!candidates.length && !pending && !retryError) return null;
  return <Panel title={t('splitStock')}>
    <p>{t('splitStockHelp')}</p>
    {pending && <>
      <p>{t('splitStockPending', { source: pending.sourceLabel })}</p>
      {pending.status === 'retry' && <><Notice error>{pending.error}</Notice>
        <button type="button" className="button" onClick={() => {
          setRetryError('');
          void retry(pending).catch((error: unknown) => setRetryError(requestError(error)));
        }}>{t('stockRetry')}</button></>}
      {pending.status === 'sending' && <Loading />}
    </>}
    {!pending && retryError && <Notice error>{retryError}</Notice>}
    <label className="field">{t('stockSource')}<select value={source?.positionId ?? ''} disabled={Boolean(pending)} onChange={(event) => setSelected(event.target.value)}>
      <option value="">{t('stockChoose')}</option>
      {candidates.map((item) => <option key={item.positionId} value={item.positionId}>
        {products.find((product) => product.id === item.productId)?.name} · {labels.get(item.positionId)}
      </option>)}
    </select></label>
    {source && <div hidden={Boolean(pending)}><ActionForm key={source.positionId} disabled={Boolean(pending)} submit={t('splitStock')} fields={[
      { name: 'quantities', label: t('splitStockQuantities') },
    ]} onSubmit={async ({ quantities }) => {
      const values = quantities.split(';').map(normalizeDecimal);
      if (values.length < 2 || values.some((value) => !value)) throw new RequestError(400);
      await save(source, values);
      setSelected('');
    }} /></div>}
  </Panel>;
}

const operations = [...Object.values(api.StockWithdrawalInputOperation), api.StockMoveInputOperation.MOVE];
const amountModes = [api.StockOtherWithdrawalKind.ALL, api.StockMeasuredWithdrawalKind.MEASURED,
  api.StockFractionWithdrawalKind.FRACTION, api.StockOtherWithdrawalKind.UNMEASURED];

function StockEquivalences({ products, stock, labels, rules, save }: {
  products: Product[]; stock: StockEntry[]; labels: Map<string, string>; rules: api.ScopedStockEquivalence[];
  save(scope: api.ScopedStockEquivalenceScope, target: string, rule: StockEquivalence | null): Promise<void>;
}) {
  const { t } = useTranslation();
  const [scope, setScope] = useState<api.ScopedStockEquivalenceScope>('PRODUCT');
  const [target, setTarget] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const names = new Map(products.map(({ id, name }) => [id, name]));
  const targets = scope === 'PRODUCT' ? products.map(({ id, name }) => ({ id, label: name }))
    : stock.map(({ positionId, productId }) => ({
      id: positionId, label: `${names.get(productId) ?? t('unavailable')} · ${labels.get(positionId)}`,
    }));
  const selected = targets.find(({ id }) => id === target);
  const rule = rules.find((item) => item.scope === scope && item.targetId === selected?.id)?.rule;
  const unitOptions = [{ value: '', label: t('stockChoose') }, ...units.map((value) => ({ value, label: t(`unit_${value}`) }))];
  async function submit(rule: StockEquivalence | null) {
    if (!selected) return;
    setBusy(true);
    setSaved(false);
    try {
      await save(scope, selected.id, rule);
      setSaved(true);
    } finally {
      setBusy(false);
    }
  }
  return <Panel title={t('stockEquivalences')}>
    {saved && <Notice>{t('success')}</Notice>}
    <label className="field">{t('stockEquivalenceScope')}<select value={scope} disabled={busy} onChange={(event) => {
      setScope(event.target.value === 'POSITION' ? 'POSITION' : 'PRODUCT');
      setTarget('');
      setSaved(false);
    }}>
      <option value="PRODUCT">{t('stockEquivalenceProduct')}</option>
      <option value="POSITION">{t('stockEquivalencePosition')}</option>
    </select></label>
    <label className="field">{t('stockEquivalenceTarget')}<select value={selected?.id ?? ''} disabled={busy} onChange={(event) => {
      setTarget(event.target.value);
      setSaved(false);
    }}>
      <option value="">{t('stockChoose')}</option>
      {targets.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    {selected && <>
      {rule && <p>{t('stockEquivalenceCurrent', {
        from: t(`unit_${rule.fromUnit}`), to: t(`unit_${rule.toUnit}`), value: rule.value,
      })}</p>}
      <ActionForm key={JSON.stringify([scope, selected.id, rule])} disabled={busy} submit={t('stockEquivalenceSave')} fields={[
        { name: 'from', label: t('stockEquivalenceFrom'), value: rule?.fromUnit, options: unitOptions },
        { name: 'value', label: t('stockEquivalenceValue'), value: rule?.value },
        { name: 'to', label: t('stockEquivalenceTo'), value: rule?.toUnit, options: unitOptions },
      ]} onSubmit={async ({ from, value, to }) => {
        const fromUnit = units.find((unit) => unit === from);
        const toUnit = units.find((unit) => unit === to);
        if (!fromUnit || !toUnit) throw new RequestError(400);
        await submit({ fromUnit, toUnit, value: normalizeDecimal(value) });
      }} />
      {rule && <ActionForm key={selected.id} fields={[]} secondary disabled={busy} submit={t('stockEquivalenceClear')}
        onSubmit={() => submit(null)} />}
    </>}
  </Panel>;
}

function StockChanges({ householdId, actions, stock, labels, products, freezers, freezerLabels, submit, pending, retry }: {
  householdId: string; actions: Actions; stock: StockEntry[]; labels: Map<string, string>;
  products: Product[]; freezers: Freezer[]; freezerLabels: Map<string, string>;
  submit(input: StockChange, label: string): Promise<void>;
  pending: PendingStockChange | null;
  retry(command: PendingStockChange): Promise<void>;
}) {
  const { t } = useTranslation();
  const [productId, setProductId] = useState('');
  const [selectedPosition, setSelectedPosition] = useState('');
  const [saved, setSaved] = useState(false);
  const [retryError, setRetryError] = useState('');
  const [draftVersion, setDraftVersion] = useState(0);
  const stockedProducts = products.filter((product) => stock.some((item) => item.productId === product.id));
  const product = stockedProducts.find((item) => item.id === productId) ?? (stockedProducts.length === 1 ? stockedProducts[0] : undefined);
  const matches = stock.filter((item) => item.productId === product?.id);
  const source = matches.length === 1 ? matches[0] : matches.find((item) => item.positionId === selectedPosition);

  function markSaved() {
    setSelectedPosition('');
    setDraftVersion((version) => version + 1);
    setSaved(true);
  }
  async function save(source: StockEntry, input: StockAction) {
    setRetryError('');
    setSaved(false);
    const label = [product?.name, labels.get(source.positionId)].filter(Boolean).join(' · ');
    await submit({ ...input, positionId: source.positionId, sourceFreezerId: source.freezerId, sourceLocationId: source.locationId }, label);
    markSaved();
  }
  async function retryChange(command: PendingStockChange) {
    setRetryError('');
    try {
      await retry(command);
      markSaved();
    } catch (error) {
      if (!actions.signal.aborted) setRetryError(requestError(error));
    }
  }

  if (!stockedProducts.length && !saved && !pending && !retryError) return null;
  return <Panel title={t('changeStock')}>
    {saved && <Notice>{t('success')}</Notice>}
    {pending && <>
      <p>{t('stockPendingChange', { action: t(pending.request.operation), source: pending.sourceLabel })}</p>
      {pending.status === 'retry' && <>
        <Notice error>{retryError || pending.error}</Notice>
        <button type="button" className="button" onClick={() => void retryChange(pending)}>{t('stockRetry')}</button>
      </>}
      {pending.status === 'sending' && <Loading />}
    </>}
    {!pending && retryError && <Notice error>{retryError}</Notice>}
    {pending?.status !== 'retry' && stockedProducts.length > 0 && <div className="form">
      <label className="field">{t('stockProduct')}<select value={product?.id ?? ''} disabled={pending?.status === 'sending'} onChange={(event) => {
        setProductId(event.target.value);
        setSelectedPosition('');
      }}>
        <option value="">{t('stockChoose')}</option>
        {stockedProducts.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select></label>
      {product && <label className="field">{t('stockSource')}<select value={source?.positionId ?? ''} disabled={pending?.status === 'sending'}
        onChange={(event) => setSelectedPosition(event.target.value)}>
        <option value="">{t('stockChoose')}</option>
        {matches.map(({ positionId }) => <option key={positionId} value={positionId}>{labels.get(positionId)}</option>)}
      </select></label>}
      {source && <StockChangeDraft
        key={JSON.stringify([source.positionId, source.freezerId, source.locationId, source.quantity, draftVersion])}
        householdId={householdId} actions={actions} source={source} freezers={freezers} busy={pending?.status === 'sending'}
        freezerLabels={freezerLabels} save={(input) => save(source, input)} />}
    </div>}
  </Panel>;
}

function StockChangeDraft({ householdId, actions, source, freezers, freezerLabels, save, busy }: {
  householdId: string; actions: Actions; source: StockEntry; freezers: Freezer[];
  freezerLabels: Map<string, string>; busy: boolean; save(input: StockAction): Promise<void>;
}) {
  const { t } = useTranslation();
  const [operation, setOperation] = useState<StockChange['operation'] | ''>('');
  const [amountMode, setAmountMode] = useState<(typeof amountModes)[number] | ''>('');
  const [destinationId, setDestinationId] = useState('');
  const modes = amountModes.filter((mode) => source.quantity.kind === 'UNKNOWN' ? mode !== 'FRACTION' : mode !== 'UNMEASURED');
  const mode = modes.find((candidate) => candidate === amountMode);
  const destination = freezers.find((item) => item.id === destinationId);
  const destinationDetails = useQuery({
    queryKey: ['inventory', actions.user.id, householdId, 'freezer', destination?.id],
    enabled: Boolean(destination && operation === 'MOVE'),
    queryFn: ({ signal }) => {
      if (!destination) throw new Error('Freezer required');
      return result(api.getFreezer(householdId, destination.id, privateOptions(actions, signal)));
    },
  });
  const targets = destinationDetails.data
    ? locationOptions(destinationDetails.data.locations, freezerLabels.get(destinationDetails.data.id) ?? destinationDetails.data.name)
      .filter(({ value }) => destination?.id !== source.freezerId || value !== source.locationId)
    : [];
  const prompt = { label: t('stockChoose'), value: '' };
  return <>
    <label className="field">{t('stockAction')}<select value={operation} disabled={busy} onChange={(event) => {
      setOperation(operations.find((value) => value === event.target.value) ?? '');
      setAmountMode('');
      setDestinationId('');
    }}>
      <option value="">{t('stockChoose')}</option>
      {operations.map((value) => <option key={value} value={value}>{t(value)}</option>)}
    </select></label>
    {operation === 'MOVE' && <>
      <label className="field">{t('stockDestinationFreezer')}<select value={destination?.id ?? ''} disabled={busy}
        onChange={(event) => setDestinationId(event.target.value)}>
        <option value="">{t('stockChoose')}</option>
        {freezers.map(({ id }) => <option key={id} value={id}>{freezerLabels.get(id)}</option>)}
      </select></label>
      {destination && (destinationDetails.error ? <Notice error>{requestError(destinationDetails.error)}</Notice>
        : !destinationDetails.data ? <Loading /> : <ActionForm key={`${source.positionId}:${destination.id}`}
          fields={[{ name: 'locationId', label: t('stockDestination'), options: [prompt, ...targets] }]}
          disabled={busy || !targets.length} submit={t('MOVE')} onSubmit={async ({ locationId }) => {
            if (!targets.some((target) => target.value === locationId)) throw new RequestError(400);
            await save({ operation, freezerId: destination.id, locationId });
          }} />)}
    </>}
    {operation && operation !== 'MOVE' && <>
      <label className="field">{t('stockAmountMode')}<select value={mode ?? ''} disabled={busy}
        onChange={(event) => setAmountMode(modes.find((value) => value === event.target.value) ?? '')}>
        <option value="">{t('stockChoose')}</option>
        {modes.map((value) => <option key={value} value={value}>{t(value)}</option>)}
      </select></label>
      {mode === 'FRACTION' && <p>{t('stockFractionExact')}</p>}
      {mode && <ActionForm key={`${operation}:${mode}`} disabled={busy}
        fields={mode === 'FRACTION' ? [
          { name: 'basis', label: t('stockFractionBasis'), value: 'REMAINING',
            options: Object.values(api.StockFractionWithdrawalBasis).map((value) => ({ value, label: t(value) })) },
          { name: 'numerator', label: t('stockFractionNumerator'), value: '1' },
          { name: 'denominator', label: t('stockFractionDenominator'), value: '2' },
        ] : mode === 'MEASURED' ? [
          { name: 'value', label: t('stockWithdrawalValue') },
          { name: 'unit', label: t('quantityUnit'), value: source.quantity.kind === 'UNKNOWN' ? '' : source.quantity.unit,
            options: [prompt, ...units.map((value) => ({ value, label: t(`unit_${value}`) }))] },
        ] : []} submit={t(operation)} onSubmit={async ({ value, unit, basis, numerator, denominator }) => {
          if (mode === 'FRACTION') {
            const top = Number(numerator);
            const bottom = Number(denominator);
            if ((basis !== 'INITIAL' && basis !== 'REMAINING') || !/^\d+$/.test(numerator.trim())
              || !/^\d+$/.test(denominator.trim()) || !Number.isSafeInteger(top) || !Number.isSafeInteger(bottom)
              || top < 1 || top > bottom) throw new RequestError(400);
            await save({ operation, amount: { kind: mode, basis, numerator: top, denominator: bottom } });
            return;
          }
          if (mode !== 'MEASURED') {
            await save({ operation, amount: { kind: mode } });
            return;
          }
          const knownUnit = units.find((item) => item === unit);
          if (!knownUnit) throw new RequestError(400);
          await save({ operation, amount: { kind: mode, value: normalizeDecimal(value), unit: knownUnit } });
        }} />}
    </>}
  </>;
}
