import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import { requestError } from '../api/request';
import { Loading, Notice, Panel } from '../ui/components';
import { privateOptions } from './private-scope';
import type { useHouseholdActions } from './private-scope';

type Actions = ReturnType<typeof useHouseholdActions>;

export function Preferences({ householdId, owner, actions }: { householdId: string; owner: boolean; actions: Actions }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const key = [...actions.queryKey, 'preferences'];
  const preferences = useQuery({ queryKey: key, queryFn: ({ signal }) => actions.run(
    () => api.listPreferences(householdId, privateOptions(actions, signal)), false), refetchOnMount: 'always' });
  const [value, setValue] = useState('');
  const [scope, setScope] = useState<'PERSONAL' | 'HOUSEHOLD'>('PERSONAL');
  const [proposal, setProposal] = useState<{ id: string; conversationId: string; value: string; scope: string } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [edited, setEdited] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState(false);
  useEffect(() => { setProposal(null); setValue(''); setScope('PERSONAL'); setEditing(null); setError(null); }, [householdId, actions.user.id]);
  async function run(work: () => Promise<void>) {
    setError(null); setPending(true);
    try { await work(); await client.invalidateQueries({ queryKey: key }); } catch (reason) { setError(reason); }
    finally { setPending(false); }
  }
  function propose(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const { conversationId } = await actions.run((options) => api.initializeAssistantConversation(householdId, options), false);
      const created = await actions.run((options) => api.proposePreference(householdId, { conversationId, scope, value }, options), false);
      setProposal({ id: created.id, conversationId, value: value.trim(), scope });
    });
  }
  return <Panel title={t('preferences')}>
    <p>{t('preferenceHelp')}</p>
    {(error || preferences.error) && <Notice error>{requestError(error ?? preferences.error)}</Notice>}
    {preferences.isPending ? <Loading /> : <ul>{preferences.data?.map((item) => <li key={item.id}>
      <p>{item.value} · {t(item.scope === 'PERSONAL' ? 'preferencePersonal' : 'preferenceShared')} · {t(item.provenance === 'INFERRED' ? 'preferenceInferred' : 'preferenceDeclared')}</p>
      {(item.scope === 'PERSONAL' || owner) && (editing === item.id ? <form onSubmit={(event) => {
        event.preventDefault(); void run(async () => { await actions.run((options) => api.updatePreference(householdId, item.id, { value: edited }, options), false); setEditing(null); });
      }}><label>{t('preferenceValue')}<input value={edited} onChange={(event) => setEdited(event.target.value)} maxLength={200} required /></label>
        <button disabled={pending}>{t('save')}</button><button type="button" onClick={() => setEditing(null)}>{t('cancel')}</button></form>
        : <><button type="button" disabled={pending} onClick={() => { setEdited(item.value); setEditing(item.id); }}>{t('preferenceEdit')}</button>
          <button type="button" disabled={pending} onClick={() => void run(async () => { await actions.run((options) => api.deletePreference(householdId, item.id, options), false); })}>{t('preferenceDelete')}</button></>)}
    </li>)}</ul>}
    {!proposal ? <form onSubmit={propose}>
      <label>{t('preferenceValue')}<input value={value} onChange={(event) => setValue(event.target.value)} maxLength={200} required /></label>
      <label>{t('preferenceScope')}<select value={scope} onChange={(event) => setScope(event.target.value as typeof scope)}>
        <option value="PERSONAL">{t('preferencePersonal')}</option>{owner && <option value="HOUSEHOLD">{t('preferenceShared')}</option>}
      </select></label><button disabled={pending}>{t('preferencePropose')}</button>
    </form> : <div><p>{t('preferenceConfirm', { value: proposal.value, scope: t(proposal.scope === 'PERSONAL' ? 'preferencePersonal' : 'preferenceShared') })}</p>
      {[true, false].map((accepted) => <button key={String(accepted)} type="button" disabled={pending} onClick={() => void run(async () => {
        const result = await actions.run((options) => api.decidePreference(householdId, proposal.id, { conversationId: proposal.conversationId, accepted }, options), false);
        setProposal(null); if (result.status === 'EXPIRED') throw new Error(t('preferenceExpired')); setValue('');
      })}>{t(accepted ? 'assistantConfirmAction' : 'assistantCancelAction')}</button>)}
    </div>}
  </Panel>;
}
