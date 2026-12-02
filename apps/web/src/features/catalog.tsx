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
  const [globalSearch, setGlobalSearch] = useState('');
  const key = ['catalog', actions.user.id, householdId];
  const products = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => result(api.listProducts(householdId, undefined, privateOptions(actions, signal))),
    refetchOnMount: 'always',
  });
  const globals = useQuery({
    queryKey: [...key, 'global', globalSearch.trim()],
    enabled: Boolean(globalSearch.trim()),
    queryFn: ({ signal }) => result(api.searchGlobalProducts(householdId, { q: globalSearch.trim() }, privateOptions(actions, signal))),
    refetchOnMount: 'always',
  });
  const problem = products.error ?? globals.error;
  useEffect(() => {
    if (!(problem instanceof RequestError)) return;
    if (problem.status === 401) void actions.refreshSession();
    if (problem.status === 403 || problem.status === 404) void actions.refresh();
  }, [problem]);
  async function refresh() {
    await Promise.all([
      client.invalidateQueries({ queryKey: key }),
      client.invalidateQueries({ queryKey: ['inventory', actions.user.id, householdId, 'products'] }),
    ]);
    actions.signal.throwIfAborted();
  }
  const term = search.trim().toLocaleLowerCase();
  const productLabel = (product: api.Product) => (products.data ?? []).filter((item) => item.name === product.name).length > 1
    ? `${product.name} · ${product.id}` : product.name;
  const matches = products.data?.filter((product) => [product.name, ...product.aliases].some((value) => value.toLocaleLowerCase().includes(term)));
  return <div className="panels"><Panel title={t('catalog')}>
    <label className="field">{t('searchProducts')}<input value={search} onChange={(event) => setSearch(event.target.value)} /></label>
    {products.isPending ? <Loading /> : products.isError ? <Notice error>{requestError(products.error)}</Notice>
      : matches?.length === 0 ? <p className="muted">{t('noProducts')}</p>
        : <ul>{matches?.map((product) => <li key={product.id}><details><summary>{productLabel(product)}</summary>
          {product.globalProductId && <p>{t('globalReference')}</p>}
          <ActionForm key={JSON.stringify([product.name, product.aliases])} fields={[
            { name: 'name', label: t('productName'), value: product.name },
            { name: 'aliases', label: t('productAliases'), value: product.aliases.join(', '), optional: true },
          ]} submit={t('save')} secondary onSubmit={async ({ name, aliases }) => {
            await actions.run((options) => api.renameProduct(householdId, product.id, {
              name, aliases: aliases.split(',').map((alias) => alias.trim()).filter(Boolean),
            }, options), false);
            await refresh();
          }} />
        </details></li>)}</ul>}
    {products.data && !products.isError && <ActionForm fields={[{ name: 'name', label: t('productName') }]} submit={t('createProduct')}
      onSubmit={async ({ name }) => {
        await actions.run((options) => api.createProduct(householdId, { name }, options), false);
        await refresh();
      }} />}
  </Panel>
  <Panel title={t('globalCatalog')}>
    <label className="field">{t('searchGlobalProducts')}<input value={globalSearch} onChange={(event) => setGlobalSearch(event.target.value)} /></label>
    {globalSearch.trim() && (globals.isPending ? <Loading /> : globals.isError ? <Notice error>{requestError(globals.error)}</Notice>
      : globals.data?.length === 0 ? <p className="muted">{t('noGlobalProducts')}</p>
        : <ul>{globals.data?.map((product) => {
          const linked = products.data?.some((local) => local.globalProductId === product.id);
          const unlinked = products.data?.filter((local) => !local.globalProductId) ?? [];
          return <li key={product.id}><details><summary>{product.name}</summary>
            {product.brand && <p>{t('globalBrand')} : {product.brand}</p>}
            {product.barcode && <p>{t('globalBarcode')} : {product.barcode}</p>}
            {linked && <p>{t('globalLinked')}</p>}
            {products.data && <>
              {!linked && <ActionForm fields={[]} submit={t('useGlobalProduct')} onSubmit={async () => {
                await actions.run((options) => api.linkGlobalProduct(householdId, product.id, {}, options), false);
                await refresh();
              }} />}
              {unlinked.length > 0 && <ActionForm fields={[{ name: 'productId', label: t('chooseLocalProduct'), value: '',
                options: [{ value: '', label: t('stockChoose') }, ...unlinked.map((local) => ({ value: local.id, label: productLabel(local) }))] }]}
                submit={t('linkExistingProduct')} secondary onSubmit={async ({ productId }) => {
                  if (!unlinked.some((local) => local.id === productId)) throw new RequestError(400);
                  await actions.run((options) => api.linkGlobalProduct(householdId, product.id, { productId }, options), false);
                  await refresh();
                }} />}
            </>}
          </details></li>;
        })}</ul>)}
  </Panel></div>;
}
