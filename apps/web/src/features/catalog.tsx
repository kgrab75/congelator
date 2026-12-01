import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import { RequestError, requestError, result } from '../api/request';
import { ActionForm, Loading, Notice, Panel } from '../ui/components';
import { privateOptions } from './private-scope';
import type { useHouseholdActions } from './private-scope';

type Actions = ReturnType<typeof useHouseholdActions>;
export function Catalog({ householdId, actions }: { householdId: string; actions: Actions }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [search, setSearch] = useState('');
  const key = ['catalog', actions.user.id, householdId];
  const products = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => result(api.listProducts(householdId, privateOptions(actions, signal))),
    refetchOnMount: 'always',
  });
  useEffect(() => {
    if (!(products.error instanceof RequestError)) return;
    if (products.error.status === 401) void actions.refreshSession();
    if (products.error.status === 403 || products.error.status === 404) void actions.refresh();
  }, [products.error]);
  async function refresh() { await client.invalidateQueries({ queryKey: key }); actions.signal.throwIfAborted(); }
  const matches = products.data?.filter((product) => product.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  return <div className="panels"><Panel title={t('catalog')}>
    <label className="field">{t('searchProducts')}<input value={search} onChange={(event) => setSearch(event.target.value)} /></label>
    {products.isPending ? <Loading /> : products.isError ? <Notice error>{requestError(products.error)}</Notice>
      : matches?.length === 0 ? <p className="muted">{t('noProducts')}</p>
        : <ul>{matches?.map((product) => <li key={product.id}><details><summary>{product.name}</summary>
          <ActionForm key={product.name} fields={[{ name: 'name', label: t('productName'), value: product.name }]}
            submit={t('save')} secondary onSubmit={async ({ name }) => {
              await actions.run((options) => api.renameProduct(householdId, product.id, { name }, options), false);
              await refresh();
            }} />
        </details></li>)}</ul>}
    {products.data && !products.isError && <ActionForm fields={[{ name: 'name', label: t('productName') }]} submit={t('createProduct')}
      onSubmit={async ({ name }) => {
        await actions.run((options) => api.createProduct(householdId, { name }, options), false);
        await refresh();
      }} />}
  </Panel></div>;
}
