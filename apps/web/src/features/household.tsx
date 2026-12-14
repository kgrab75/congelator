import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ArrowLeft, BookOpen, MessageCircle, Package, Settings, Snowflake, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import type { DeletionConfirmation, Household, Invitation, Member } from '../api/generated';
import { RequestError, requestError, result } from '../api/request';
import { ActionForm, ConfirmDialog, Loading, Notice, Panel } from '../ui/components';
import { Equipment } from './equipment';
import { Catalog } from './catalog';
import { Inventory } from './inventory';
import { AssistantConversation } from './assistant';
import { Preferences } from './preferences';
import { useHouseholdList } from './household-home';
import { privateOptions, useHouseholdActions } from './private-scope';

type Actions = ReturnType<typeof useHouseholdActions>;
const sections = { equipment: Snowflake, inventory: Package, assistant: MessageCircle, preferences: Settings, catalog: BookOpen, members: Users, settings: Settings };
type Section = keyof typeof sections;

export function HouseholdScreen({ id, onExit, onSwitch }: {
  id: string;
  onExit(lost: boolean): void;
  onSwitch(id: string): void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const actions = useHouseholdActions(id);
  const households = useHouseholdList();
  const [section, setSection] = useState<Section>('equipment');
  const household = useQuery({
    queryKey: actions.queryKey,
    queryFn: ({ signal }) => result(api.getHousehold(id, privateOptions(actions, signal))),
    refetchOnMount: 'always',
    refetchInterval: 5_000,
  });
  const choices = households.isSuccess && households.isFetchedAfterMount ? households.data : undefined;
  const membership = choices?.find((item) => item.id === id);
  const status = household.error instanceof RequestError ? household.error.status : undefined;
  const lostAccess = (choices !== undefined && !membership) || status === 403 || status === 404;

  function exit(lost: boolean) {
    actions.pendingStockCommands.delete(id);
    for (const resource of ['household', 'members', 'equipment', 'catalog', 'inventory']) {
      client.removeQueries({ queryKey: [resource, actions.user.id, id] });
    }
    const listKey = ['households', actions.user.id];
    // Cancel an older read before removing the revoked entry from the chooser.
    void client.cancelQueries({ queryKey: listKey }).then(() => {
      if (actions.signal.aborted) return;
      client.setQueryData<Household[]>(listKey, (list) => list?.filter((item) => item.id !== id));
      void client.invalidateQueries({ queryKey: listKey });
      onExit(lost);
    });
  }

  useEffect(() => {
    if (status === 401) void actions.refreshSession();
    else if (lostAccess) exit(true);
  }, [status, lostAccess]);
  const role = household.data && membership
    ? household.data.role === 'OWNER' && membership.role === 'OWNER' ? 'OWNER' : 'MEMBER'
    : undefined;
  useEffect(() => {
    if (role === 'MEMBER') client.removeQueries({ queryKey: ['members', actions.user.id, id] });
  }, [client, role, actions.user.id, id]);

  if (lostAccess) return <div className="page"><Notice error>{t('accessLost')}</Notice></div>;
  if (household.isError || households.isError) return <div className="page">
    <Notice error>{requestError(household.error ?? households.error)}</Notice>
    <button className="button button-secondary" type="button" onClick={() => {
      void Promise.all([household.refetch(), households.refetch()]);
    }}>{t('retry')}</button>
  </div>;
  if (!household.data || !household.isFetchedAfterMount || !role) return <div className="page"><Loading /></div>;

  const home: Household = { ...household.data, role };
  const owner = home.role === 'OWNER';
  return <div className="page workspace">
    <Link to="/" className="back-link"><ArrowLeft size={17} aria-hidden="true" />{t('home')}</Link>
    <div className="workspace-heading">
      <div><p>{t('activeHome')}</p><h1>{home.name}</h1><span>{t(owner ? 'owner' : 'member')}</span></div>
      {choices && choices.length > 1 && <label className="field">{t('selectHome')}
        <select value={id} onChange={(event) => onSwitch(event.target.value)}>
          {choices.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>}
    </div>
    <nav className="workspace-nav" aria-label={t('navigation')}>
      {(Object.keys(sections) as Section[]).filter((name) => owner || name !== 'members').map((name) => {
        const Icon = sections[name];
        return <button key={name} type="button" aria-pressed={section === name || (!owner && section === 'members' && name === 'equipment')}
          onClick={() => setSection(name)}><Icon aria-hidden="true" size={18} />{t(name)}</button>;
      })}
    </nav>
    {section === 'inventory' ? <Inventory householdId={id} actions={actions} />
      : section === 'assistant' ? <AssistantConversation householdId={id} actions={actions} onOpenInventory={() => setSection('inventory')} />
      : section === 'preferences' ? <Preferences householdId={id} owner={owner} actions={actions} />
      : section === 'catalog' ? <Catalog householdId={id} actions={actions} />
      : section === 'settings' ? <HouseholdSettings household={home} actions={actions} onExit={() => exit(false)} />
      : section === 'members' && owner ? <HouseholdMembers id={id} actions={actions} />
        : <Equipment householdId={id} actions={actions} />}
  </div>;
}

function HouseholdMembers({ id, actions }: { id: string; actions: Actions }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const key = ['members', actions.user.id, id];
  const roster = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => result(api.listMembers(id, privateOptions(actions, signal))),
    refetchOnMount: 'always',
    refetchInterval: 5_000,
  });
  const [invitation, setInvitation] = useState<Invitation>();
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed'>();
  const [selection, select] = useState('');
  const [confirmation, setConfirmation] = useState<'transfer' | 'removeMember'>();
  const rosterError = roster.error;
  useEffect(() => {
    if (!(rosterError instanceof RequestError)) return;
    if (rosterError.status === 401) void actions.refreshSession();
    if (rosterError.status === 403 || rosterError.status === 404) void actions.refresh();
  }, [rosterError]);
  if (roster.isError) return <Notice error>{requestError(roster.error)}</Notice>;
  if (!roster.isFetchedAfterMount || !roster.data) return <Loading />;
  const members: Member[] = roster.data;
  const eligible = members.filter((member) => member.role === 'MEMBER');
  const names = new Map<string, number>();
  for (const { name } of members) names.set(name, (names.get(name) ?? 0) + 1);
  const hasDuplicateNames = eligible.some(({ name }) => (names.get(name) ?? 0) > 1);
  const label = ({ name, id }: Member) => (names.get(name) ?? 0) > 1 ? `${name} · ${id}` : name;
  const selectedMember = eligible.find((member) => member.id === selection);
  return <div className="panels">
    <Panel title={t('members')}>
      <ul className="member-list">{members.map((member) => <li key={member.id}>
        <strong>{label(member)}</strong><span>{t(member.role === 'OWNER' ? 'owner' : 'member')}</span>
      </li>)}</ul>
      {hasDuplicateNames && <p className="muted">{t('duplicateMemberNames')}</p>}
      {eligible.length > 0 ? <label className="field">{t('memberPicker')}
        <select value={selectedMember?.id ?? ''} onChange={(event) => select(event.target.value)}>
          <option value="">{t('selectMember')}</option>
          {eligible.map((member) => <option key={member.id} value={member.id}>{label(member)}</option>)}
        </select>
      </label> : <p className="muted">{t('noMembers')}</p>}
      {selectedMember && <div className="inline-actions">
        <button type="button" className="button button-secondary" onClick={() => setConfirmation('transfer')}>{t('transfer')}</button>
        <button type="button" className="button button-outline-danger" onClick={() => setConfirmation('removeMember')}>{t('removeMember')}</button>
      </div>}
      {confirmation && selectedMember && <ConfirmDialog
        open title={`${t(confirmation)} · ${selectedMember.name} · ${selectedMember.id}`}
        description={t(confirmation === 'transfer' ? 'transferText' : 'removeMemberText')} label={t(confirmation)}
        onOpenChange={(open) => { if (!open) setConfirmation(undefined); }}
        onConfirm={async () => {
          if (confirmation === 'transfer') {
            await actions.run((options) => api.transferOwnership(id, { recipientUserId: selectedMember.id }, options));
          } else {
            await actions.run((options) => api.removeMember(id, { memberUserId: selectedMember.id }, options));
            await client.invalidateQueries({ queryKey: key });
          }
          select('');
        }} />}
    </Panel>
    <Panel title={t('invite')}>
      <ActionForm fields={[{ name: 'email', label: t('email'), type: 'email', autoComplete: 'off' }]}
        submit={t('createInvite')} onSubmit={async ({ email }) => {
          setCopyStatus(undefined);
          setInvitation(undefined);
          setInvitation(await actions.run((options) => api.issueInvitation(id, { email }, options), false));
        }} />
      {invitation && <div className="invitation">
        <p>{t('inviteReady')}</p><code>{invitation.code}</code>
        <p className="muted">{t('expiresAt', { date: new Intl.DateTimeFormat('fr', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(invitation.expiresAt)) })}</p>
        <button type="button" className="button button-secondary" onClick={async () => {
          try { await navigator.clipboard.writeText(invitation.code); setCopyStatus('copied'); }
          catch { setCopyStatus('failed'); }
        }}>{t('copy')}</button>
        {copyStatus && <Notice error={copyStatus === 'failed'}>{t(copyStatus)}</Notice>}
      </div>}
    </Panel>
  </div>;
}

function HouseholdSettings({ household, actions, onExit }: { household: Household; actions: Actions; onExit(): void }) {
  const { t } = useTranslation();
  const [leave, setLeave] = useState(false);
  const [confirmation, setConfirmation] = useState<DeletionConfirmation>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const owner = household.role === 'OWNER';
  useEffect(() => {
    if (!owner) setConfirmation(undefined);
    else setLeave(false);
  }, [owner]);
  async function prepare() {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      setConfirmation(await actions.run((options) => api.prepareDeletion(household.id, options), false));
    } catch (error) {
      setError(requestError(error));
    } finally {
      setPending(false);
    }
  }
  return <Panel title={t('settings')}>
    {owner ? <>
      <p>{t('ownerLeaveHint')}</p>
      <button type="button" className="button button-outline-danger" aria-disabled={pending} onClick={() => void prepare()}>{t('deleteHome')}</button>
    </> : <button type="button" className="button button-outline-danger" onClick={() => setLeave(true)}>{t('leave')}</button>}
    {error && <Notice error>{error}</Notice>}
    <ConfirmDialog open={!owner && leave} title={t('leave')} description={t('leaveText')} label={t('leave')}
      onOpenChange={setLeave} onConfirm={async () => {
        await actions.run((options) => api.leaveHousehold(household.id, options), false);
        onExit();
      }} />
    {owner && confirmation && <ConfirmDialog open title={t('confirmationTitle', { name: confirmation.name })}
      description={t('deletionText')} label={t('deletionConfirm')}
      onOpenChange={(open) => { if (!open) setConfirmation(undefined); }}
      onConfirm={async () => {
        await actions.run((options) => api.deleteHousehold(household.id, { code: confirmation.code }, options), false);
        onExit();
      }} />}
  </Panel>;
}
