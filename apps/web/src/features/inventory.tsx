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

function normalizeDecimal(value: string) {
  return value.trim().replace(',', '.').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

function stockLabels(stock: StockEntry[], format: (quantity: StockQuantity) => string, fallback: string,
  lotLabel: (number: number) => string,
) {
  const groups = new Map<string, StockEntry[]>();
  const labels = new Map<string, string>();
  for (const item of stock) {
    const path = item.locationPath?.map(formatSegment).join(' › ') ?? fallback;
    const label = `${path} · ${format(item.quantity)}`;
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
  const prefix = ['inventory', actions.user.id, householdId];
  const pendingKey = [...prefix, 'pending-change'];
  const { data: pending } = useQuery<PendingStockChange | null>({
    queryKey: pendingKey, initialData: null, enabled: false, gcTime: Infinity,
  });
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
  const stockLabel = stockLabels(stock.data, (quantity) => quantity.kind === 'UNKNOWN' ? t('quantityUnknown')
    : `${quantity.kind === 'ESTIMATED' ? '≈ ' : ''}${quantity.value} ${t(`unit_${quantity.unit}`)}`,
  t('unavailable'), (number) => t('stockLotNumber', { number }));
  async function refreshStock() {
    await client.invalidateQueries({ queryKey: [...prefix, 'stock'] });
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
  return <div className="panels"><Panel title={t('inventory')}>
    {stock.data.length === 0 ? <p className="muted">{t('emptyInventory')}</p> : <ul>
      {stock.data.map((item) => <li key={item.positionId}>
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
    <StockChanges householdId={householdId} actions={actions} stock={stock.data} labels={stockLabel}
      products={products.data} freezers={availableFreezers} freezerLabels={freezerLabels}
      submit={(input, label) => sendChange({ ...input, commandId: crypto.randomUUID() }, label, false)}
      pending={pending} retry={(command) => sendChange(command.request, command.sourceLabel, true)} />
  </div>;
}

const operations = [...Object.values(api.StockWithdrawalInputOperation), api.StockMoveInputOperation.MOVE];
const amountModes = [api.StockOtherWithdrawalKind.ALL, api.StockMeasuredWithdrawalKind.MEASURED, api.StockOtherWithdrawalKind.UNMEASURED];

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
  const modes = source.quantity.kind === 'UNKNOWN' ? amountModes : amountModes.filter((mode) => mode !== 'UNMEASURED');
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
      {mode && <ActionForm key={`${operation}:${mode}`} disabled={busy}
        fields={mode !== 'MEASURED' ? [] : [
          { name: 'value', label: source.quantity.kind === 'UNKNOWN' ? t('stockWithdrawalValue')
            : t('stockWithdrawalValueWithUnit', { unit: t(`unit_${source.quantity.unit}`) }) },
          ...(source.quantity.kind === 'UNKNOWN' ? [{
            name: 'unit', label: t('quantityUnit'), options: [prompt, ...units.map((value) => ({ value, label: t(`unit_${value}`) }))],
          }] : []),
        ]} submit={t(operation)} onSubmit={async ({ value, unit }) => {
          if (mode !== 'MEASURED') {
            await save({ operation, amount: { kind: mode } });
            return;
          }
          const knownUnit = source.quantity.kind === 'UNKNOWN' ? units.find((item) => item === unit) : source.quantity.unit;
          if (!knownUnit) throw new RequestError(400);
          await save({ operation, amount: { kind: mode, value: normalizeDecimal(value), unit: knownUnit } });
        }} />}
    </>}
  </>;
}
