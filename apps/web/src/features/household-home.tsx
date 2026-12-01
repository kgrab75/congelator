import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowUpRight, House, Plus, Ticket } from 'lucide-react';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import { RequestError, requestError, result } from '../api/request';
import { ActionForm, Loading, Notice, Panel } from '../ui/components';
import { privateOptions, usePrivateScope } from './private-scope';

export function useHouseholdList() {
  const scope = usePrivateScope();
  const query = useQuery({
    queryKey: ['households', scope.user.id],
    queryFn: ({ signal }) => result(api.listHouseholds(privateOptions(scope, signal))),
    refetchOnMount: 'always',
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
  });
  useEffect(() => {
    if (query.error instanceof RequestError && query.error.status === 401) void scope.refreshSession();
  }, [query.error, scope.refreshSession]);
  return query;
}

export function HouseholdHome({ openHousehold, accessLost }: { openHousehold(id: string): void; accessLost: boolean }) {
  const { t } = useTranslation();
  const scope = usePrivateScope();
  const client = useQueryClient();
  const households = useHouseholdList();
  async function change<T>(response: Promise<{ data: T; status: number }>) {
    try {
      return await result(response);
    } catch (error) {
      if (error instanceof RequestError && error.status === 401) await scope.refreshSession();
      throw error;
    }
  }
  async function open(id: string) {
    scope.signal.throwIfAborted();
    await client.invalidateQueries({ queryKey: ['households', scope.user.id] });
    scope.signal.throwIfAborted();
    openHousehold(id);
  }
  return <div className="page home-page">
    <div className="page-heading"><h1>{t('home')}</h1></div>
    {accessLost && <Notice error>{t('accessLost')}</Notice>}
    {households.isPending || !households.isFetchedAfterMount ? <Loading /> : households.isError
      ? <Notice error>{requestError(households.error)}</Notice>
      : households.data.length === 0 ? <p className="empty">{t('noHomes')}</p>
        : <ul className="household-grid">
          {households.data.map((household) => <li key={household.id}>
            <Link to="/households/$householdId" params={{ householdId: household.id }} className="household-card">
              <span className="card-icon"><House aria-hidden="true" size={23} /></span>
              <span><strong>{household.name}</strong><small>{t(household.role === 'OWNER' ? 'owner' : 'member')}</small></span>
              <ArrowUpRight aria-hidden="true" size={18} />
            </Link>
          </li>)}
        </ul>}
    <div className="panels">
      <Panel title={t('createHome')}>
        <Plus className="panel-icon" aria-hidden="true" size={21} />
        <ActionForm fields={[{ name: 'name', label: t('houseName') }]} submit={t('createHome')}
          onSubmit={async ({ name }) => {
            const household = await change(api.createHousehold({ name }, privateOptions(scope)));
            await open(household.id);
          }} />
      </Panel>
      <Panel title={t('joinHome')}>
        <Ticket className="panel-icon" aria-hidden="true" size={21} />
        <ActionForm fields={[{ name: 'code', label: t('inviteCode'), autoComplete: 'off' }]} submit={t('join')} secondary
          onSubmit={async ({ code }) => {
            const joined = await change(api.acceptInvitation({ code: code.trim() }, privateOptions(scope)));
            await open(joined.householdId);
          }} />
      </Panel>
    </div>
  </div>;
}
