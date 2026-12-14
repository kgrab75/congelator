import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import { RequestError, requestError, result } from '../api/request';
import { Notice, Panel } from '../ui/components';
import { clearLatestAssistantRun, clearPendingRequest, loadLatestAssistantRun, loadPendingRequest, saveLatestAssistantRun, savePendingRequest } from './assistant-recovery';
import type { PendingAssistantRequest } from './assistant-recovery';
import { AssistantInteraction, AssistantInventory } from './assistant-components';
import { AssistantDictation } from './assistant-dictation';
import type { AssistantInteractionData } from './assistant-components';
import { AssistantStreamFailure, attachAssistantStream, eventSequence } from './assistant-stream';
import { privateOptions } from './private-scope';
import type { useHouseholdActions } from './private-scope';

type Actions = ReturnType<typeof useHouseholdActions>;
type Message = api.GetAssistantConversation200Item;

export function AssistantConversation({ householdId, actions, onOpenInventory }: { householdId: string; actions: Actions; onOpenInventory?: () => void }) {
  const { t } = useTranslation();
  const assistantError = (reason: unknown) => reason instanceof RequestError && reason.assistantCause === 'quota_configuration'
    ? t('assistantQuotaConfigurationUnavailable') : reason instanceof RequestError && reason.assistantCause === 'provider_outcome_unknown'
      ? t('assistantProviderOutcomeUnknown') : reason instanceof RequestError && reason.assistantCause === 'provider_result_unavailable'
        ? t('assistantProviderResultUnavailable') : reason instanceof AssistantStreamFailure && reason.code === 'provider_outcome_unknown'
    ? t('assistantProviderOutcomeUnknown') : reason instanceof AssistantStreamFailure && reason.code === 'provider_result_unavailable'
      ? t('assistantProviderResultUnavailable') : reason instanceof AssistantStreamFailure && reason.code === 'busy'
        ? t('assistantBusy') : reason instanceof AssistantStreamFailure || !(reason instanceof RequestError)
          ? t('assistantInterrupted') : reason.status === 409 ? t('assistantBusy')
            : reason.status >= 500 ? t('assistantInterrupted') : requestError(reason);
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const conversationKey = [...actions.queryKey, 'assistant-conversation'];
  const [deleting, setDeleting] = useState(false);
  const conversation = useQuery({
    queryKey: conversationKey,
    enabled: !deleting,
    queryFn: ({ signal }) => actions.run(
      (options) => api.getAssistantConversation(householdId, privateOptions(actions, signal ?? options.signal)), false,
    ),
  });
  const quotaKey = [...actions.queryKey, 'assistant-quota'];
  const quota = useQuery({
    queryKey: quotaKey,
    queryFn: ({ signal }) => actions.run(
      (options) => api.getAssistantQuota(householdId, privateOptions(actions, signal ?? options.signal)), false,
    ),
    retry: false,
  });
  const quotaRatio = quota.data ? Math.max(quota.data.dailyInteractions / quota.data.dailyLimit,
    quota.data.monthlyCostMicros / quota.data.monthlyLimitMicros) : 0;
  const quotaAlert = quotaRatio >= 1 ? 100 : quotaRatio >= 0.8 ? 80 : quotaRatio >= 0.5 ? 50 : 0;
  const messages = conversation.data ?? [];
  const recoveryScope = { actor: actions.user.id, household: householdId };
  const [recoveryIdentity, setRecoveryIdentity] = useState<PendingAssistantRequest | null>(() => loadPendingRequest(sessionStorage, recoveryScope));
  const recoveryStatus = useQuery({
    queryKey: [...conversationKey, 'request', recoveryIdentity?.requestId],
    enabled: recoveryIdentity !== null && !deleting,
    queryFn: ({ signal }) => actions.run((options) => api.getAssistantRequest(householdId, recoveryIdentity!.requestId,
      { conversationId: recoveryIdentity!.conversationId }, privateOptions(actions, signal ?? options.signal)), false, true),
  });
  const [input, setInput] = useState('');
  const [dictating, setDictating] = useState(false);
  const [interaction, setInteraction] = useState<AssistantInteractionData | null>(null);
  const [streamText, setStreamText] = useState('');
  const [inventoryCount, setInventoryCount] = useState<number | null>(null);
  const [recoveredMessage, setRecoveredMessage] = useState<{ requestId: string; text: string } | null>(null);
  const [clarificationTarget, setClarificationTarget] = useState<{ id: string; slot: number } | null>(null);
  useEffect(() => {
    setInput('');
    setDictating(false);
    setInteraction(null);
    setStreamText('');
    setInventoryCount(null);
    setRecoveredMessage(null);
    setClarificationTarget(null);
    setRecoveryIdentity(loadPendingRequest(sessionStorage, { actor: actions.user.id, household: householdId }));
  }, [householdId, actions.user.id]);
  useEffect(() => {
    let active = true;
    const identity = loadLatestAssistantRun(sessionStorage, { actor: actions.user.id, household: householdId });
    if (!identity) return;
    void (async () => {
      let attaching = false;
      try {
        const snapshot = await result(api.getAssistantRun(householdId, identity.requestId,
          { conversationId: identity.conversationId }, privateOptions(actions)));
        const accept = eventSequence((event) => {
          const current = loadLatestAssistantRun(sessionStorage, { actor: actions.user.id, household: householdId });
          if (!active || current?.requestId !== identity.requestId || current.conversationId !== identity.conversationId) return;
          if (event.type === 'confirmation') setInteraction({ kind: 'confirmation', ...event.payload });
          if (event.type === 'clarification') setInteraction({ kind: 'clarification', ...event.payload });
          if (event.type === 'component' && event.payload.kind === 'inventory') setInventoryCount(event.payload.count);
          if (event.type === 'text.delta') setStreamText((text) => text + event.payload.delta);
          if (event.type === 'error') setError(assistantError(new AssistantStreamFailure(event.payload.code)));
          if (event.type === 'completed') { setError(''); setStreamText(''); setRecoveredMessage({ requestId: identity.requestId, text: event.payload.message }); }
        });
        for (const event of snapshot.events) accept({ id: String(event.sequence), type: event.type, data: JSON.stringify(event) });
        if (active && snapshot.status === 'running') {
          attaching = true;
          setPending(true);
          setStreamText('');
          try { await followRun(identity); } finally { if (active) setPending(false); }
        }
      } catch (reason) {
        if (active && (attaching || reason instanceof AssistantStreamFailure)) setError(assistantError(reason));
        // A missing or inaccessible run must never restore a stale action.
      }
    })();
    return () => { active = false; };
  }, [actions.user.id, householdId]);
  const [completedRefresh, setCompletedRefresh] = useState(0);
  const [completedSyncError, setCompletedSyncError] = useState(false);
  useEffect(() => {
    if (!recoveryIdentity || recoveryStatus.data?.status !== 'completed' || deleting) return;
    let cancelled = false;
    async function synchronizeCompleted() {
      try {
        setCompletedSyncError(false);
        const latest = loadLatestAssistantRun(sessionStorage, { actor: actions.user.id, household: householdId });
        let snapshot: Awaited<ReturnType<typeof api.getAssistantRun>>['data'] | null = null;
        try {
          snapshot = await result(api.getAssistantRun(householdId, recoveryIdentity!.requestId,
            { conversationId: recoveryIdentity!.conversationId }, privateOptions(actions)));
        } catch (reason) {
          if (latest || !(reason instanceof RequestError && reason.status === 404)) throw reason;
        }
        if (snapshot) {
          if (snapshot.status !== 'completed') throw new Error('Run result unavailable');
          const accept = eventSequence((event) => {
            if (cancelled || actions.signal.aborted) return;
            if (event.type === 'confirmation') setInteraction({ kind: 'confirmation', ...event.payload });
            if (event.type === 'clarification') setInteraction({ kind: 'clarification', ...event.payload });
            if (event.type === 'component' && event.payload.kind === 'inventory') setInventoryCount(event.payload.count);
            if (event.type === 'completed') { setStreamText(''); setRecoveredMessage({ requestId: recoveryIdentity!.requestId, text: event.payload.message }); }
          });
          for (const event of snapshot.events) accept({ id: String(event.sequence), type: event.type, data: JSON.stringify(event) });
          if (cancelled || actions.signal.aborted) return;
          saveLatestAssistantRun(sessionStorage, { actor: actions.user.id, household: householdId }, recoveryIdentity!);
        }
        // A read already in flight may have taken its snapshot before completion.
        await queryClient.cancelQueries({ queryKey: conversationKey, exact: true });
        if (cancelled) return;
        await queryClient.fetchQuery({
          queryKey: conversationKey,
          queryFn: ({ signal }) => actions.run(
            (options) => api.getAssistantConversation(householdId, privateOptions(actions, signal ?? options.signal)), false,
          ),
          staleTime: 0,
        });
        if (cancelled || actions.signal.aborted) return;
        clearPendingRequest(sessionStorage, { actor: actions.user.id, household: householdId });
        setRecoveryIdentity(null);
        void Promise.all(['stock', 'totals', 'history', 'equivalences'].map((key) =>
          queryClient.invalidateQueries({ queryKey: ['inventory', actions.user.id, householdId, key] })));
      } catch {
        if (!cancelled && !actions.signal.aborted) setCompletedSyncError(true);
      }
    }
    void synchronizeCompleted();
    return () => { cancelled = true; };
  }, [recoveryIdentity, recoveryStatus.data?.status, actions.user.id, householdId, queryClient, deleting, completedRefresh]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function markRequestCompleted(identity: PendingAssistantRequest) {
    void queryClient.invalidateQueries({ queryKey: quotaKey, exact: true });
    const requestKey = [...conversationKey, 'request', identity.requestId];
    // Do not let an earlier status read overwrite this confirmed completion.
    await queryClient.cancelQueries({ queryKey: requestKey, exact: true });
    await queryClient.cancelQueries({ queryKey: conversationKey, exact: true });
    actions.signal.throwIfAborted();
    // Refresh even if this component was unmounted while the POST was in flight.
    try {
      await queryClient.fetchQuery({
        queryKey: conversationKey,
        queryFn: ({ signal }) => actions.run(
          (options) => api.getAssistantConversation(householdId, privateOptions(actions, signal ?? options.signal)), false,
        ),
        staleTime: 0,
      });
    } catch {
      // The completed state keeps the identity and lets the mounted view retry.
    }
    actions.signal.throwIfAborted();
    const stored = loadPendingRequest(sessionStorage, recoveryScope);
    if (stored?.requestId === identity.requestId && stored.conversationId === identity.conversationId) {
      await queryClient.cancelQueries({ queryKey: requestKey, exact: true });
      actions.signal.throwIfAborted();
      queryClient.setQueryData(requestKey, { status: 'completed' });
    }
  }

  async function refreshRecoveryStatus(identity: PendingAssistantRequest) {
    void queryClient.invalidateQueries({ queryKey: quotaKey, exact: true });
    const requestKey = [...conversationKey, 'request', identity.requestId];
    await queryClient.cancelQueries({ queryKey: requestKey, exact: true });
    return queryClient.fetchQuery({
      queryKey: requestKey,
      queryFn: ({ signal }) => actions.run((options) => api.getAssistantRequest(householdId, identity.requestId,
        { conversationId: identity.conversationId }, privateOptions(actions, signal ?? options.signal)), false, true),
      retry: false,
      staleTime: 0,
    });
  }

  async function followRun(identity: PendingAssistantRequest) {
    let completed = false;
    await attachAssistantStream(api.getStreamAssistantRunUrl(householdId, identity.requestId,
      { conversationId: identity.conversationId }), privateOptions(actions), (event) => {
      if (event.type === 'text.delta') setStreamText((text) => text + event.payload.delta);
      if (event.type === 'confirmation') setInteraction({ kind: 'confirmation', ...event.payload });
      if (event.type === 'clarification') setInteraction({ kind: 'clarification', ...event.payload });
      if (event.type === 'component' && event.payload.kind === 'inventory') setInventoryCount(event.payload.count);
      if (event.type === 'completed') {
        completed = true;
        setStreamText('');
        setRecoveredMessage({ requestId: identity.requestId, text: event.payload.message });
      }
    });
    if (!completed) throw new Error('Run did not complete');
    // A terminal stream can show the committed receipt before the transcript is saved.
    const status = await refreshRecoveryStatus(identity);
    if (status.status === 'completed') await markRequestCompleted(identity);
    setStreamText('');
  }

  async function sendMessage(value: string, decision?: { actionId: string; kind: 'confirm' | 'cancel' }) {
    const message = value.trim();
    if (!message || pending || deleting || (recoveryIdentity && recoveryStatus.data?.status !== 'unknown')) return;
    setError('');
    setPending(true);
    let identity = recoveryIdentity;
    try {
      if (!identity) {
        const generation = await result(api.initializeAssistantConversation(householdId, privateOptions(actions)));
        actions.signal.throwIfAborted();
        identity = { conversationId: generation.conversationId, requestId: crypto.randomUUID() };
        savePendingRequest(sessionStorage, recoveryScope, identity);
        setRecoveryIdentity(identity);
      }
      setInput('');
      setClarificationTarget(null);
      const started = decision
        ? await result(decision.kind === 'confirm'
          ? api.confirmAssistantAction(householdId, decision.actionId, identity, privateOptions(actions))
          : api.cancelAssistantAction(householdId, decision.actionId, identity, privateOptions(actions)))
        : await result(api.startAssistantRun(householdId, { message, ...identity }, privateOptions(actions)));
      if (started.runId !== identity.requestId) throw new Error('Run identity mismatch');
      saveLatestAssistantRun(sessionStorage, recoveryScope, identity);
      setInteraction(null);
      setStreamText('');
      setInventoryCount(null);
      setRecoveredMessage(null);
      actions.signal.throwIfAborted();
      await followRun(identity);
    } catch (reason) {
      if (actions.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) await actions.refreshSession();
      else setError(assistantError(reason));
      if (identity) await refreshRecoveryStatus(identity).catch(() => undefined);
    } finally {
      if (!actions.signal.aborted) setPending(false);
    }
  }

  async function resumeRequest() {
    if (!recoveryIdentity || pending || deleting) return;
    setError('');
    setPending(true);
    try {
      let snapshot: Awaited<ReturnType<typeof api.getAssistantRun>>['data'] | null = null;
      try {
        snapshot = await result(api.getAssistantRun(householdId, recoveryIdentity.requestId,
          { conversationId: recoveryIdentity.conversationId }, privateOptions(actions)));
      } catch (reason) {
        if (!(reason instanceof RequestError && reason.status === 404)) throw reason;
      }
      if (snapshot?.status === 'running') {
        saveLatestAssistantRun(sessionStorage, recoveryScope, recoveryIdentity);
        setStreamText('');
        await followRun(recoveryIdentity);
        return;
      }
      // The durable resume API also finalizes a receipt exposed by an expired stream.
      await result(api.resumeAssistantRequest(householdId, recoveryIdentity, privateOptions(actions)));
      actions.signal.throwIfAborted();
      await markRequestCompleted(recoveryIdentity);
    } catch (reason) {
      if (actions.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) await actions.refreshSession();
      else setError(assistantError(reason));
      void recoveryStatus.refetch();
    } finally {
      if (!actions.signal.aborted) setPending(false);
    }
  }

  function send(event: FormEvent) {
    event.preventDefault();
    if (dictating) return;
    void sendMessage(clarificationTarget ? `précise ${clarificationTarget.id} ${clarificationTarget.slot} : ${input}` : input);
  }

  async function discardStaleRecovery() {
    if (!recoveryIdentity || pending || deleting) return;
    setError('');
    setPending(true);
    try {
      const sessionReplaced = recoveryStatus.data?.status === 'session_replaced';
      if (sessionReplaced) {
        await result(api.discardAssistantRecovery(householdId, recoveryIdentity, privateOptions(actions)));
        actions.signal.throwIfAborted();
        await queryClient.cancelQueries({ queryKey: conversationKey, exact: true });
        await queryClient.fetchQuery({
          queryKey: conversationKey,
          queryFn: ({ signal }) => actions.run(
            (options) => api.getAssistantConversation(householdId, privateOptions(actions, signal ?? options.signal)), false,
          ),
          staleTime: 0,
        });
      } else {
        const current = await result(api.initializeAssistantConversation(householdId, privateOptions(actions)));
        if (current.conversationId === recoveryIdentity.conversationId) {
          setError(t('unavailable'));
          return;
        }
      }
      actions.signal.throwIfAborted();
      const stored = loadPendingRequest(sessionStorage, recoveryScope);
      if (!mounted.current || stored?.requestId !== recoveryIdentity.requestId
        || stored.conversationId !== recoveryIdentity.conversationId) return;
      const latest = loadLatestAssistantRun(sessionStorage, recoveryScope);
      if (latest?.conversationId === recoveryIdentity.conversationId) clearLatestAssistantRun(sessionStorage, recoveryScope);
      clearPendingRequest(sessionStorage, recoveryScope);
      setRecoveryIdentity(null);
      if (sessionReplaced) {
        setInteraction(null);
        setStreamText('');
        setInventoryCount(null);
        setRecoveredMessage(null);
        setClarificationTarget(null);
        void Promise.all(['stock', 'totals', 'history', 'equivalences'].map((key) =>
          queryClient.invalidateQueries({ queryKey: ['inventory', actions.user.id, householdId, key] })));
      } else {
        await queryClient.invalidateQueries({ queryKey: conversationKey, exact: true });
      }
    } catch (reason) {
      if (actions.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) await actions.refreshSession();
      else setError(requestError(reason));
    } finally {
      if (!actions.signal.aborted) setPending(false);
    }
  }

  async function clearConversation() {
    if (!window.confirm(t('assistantDeleteConfirm'))) return;
    setError('');
    setDeleting(true);
    let deleted = false;
    try {
      await queryClient.cancelQueries({ queryKey: conversationKey, exact: true });
      if (recoveryIdentity) {
        await result(api.deleteAssistantConversationGeneration(householdId, recoveryIdentity.conversationId, privateOptions(actions)));
      } else {
        await result(api.deleteAssistantConversation(householdId, privateOptions(actions)));
      }
      actions.signal.throwIfAborted();
      const stored = loadPendingRequest(sessionStorage, recoveryScope);
      const sameRequest = stored?.requestId === recoveryIdentity?.requestId
        && stored?.conversationId === recoveryIdentity?.conversationId;
      if (!mounted.current || !sameRequest) {
        void queryClient.invalidateQueries({ queryKey: conversationKey, exact: true });
        return;
      }
      await queryClient.cancelQueries({ queryKey: conversationKey, exact: true });
      actions.signal.throwIfAborted();
      queryClient.setQueryData<Message[]>(conversationKey, []);
      setInput('');
      setInteraction(null);
      setStreamText('');
      setInventoryCount(null);
      setRecoveredMessage(null);
      setClarificationTarget(null);
      clearPendingRequest(sessionStorage, recoveryScope);
      clearLatestAssistantRun(sessionStorage, recoveryScope);
      setRecoveryIdentity(null);
      deleted = true;
    } catch (reason) {
      if (actions.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) await actions.refreshSession();
      else setError(requestError(reason));
    } finally {
      setDeleting(false);
      if (!deleted && !actions.signal.aborted) {
        void queryClient.invalidateQueries({ queryKey: conversationKey, exact: true });
      }
    }
  }

  return <Panel title={t('assistant')}>
    <p className="muted">{t('assistantIntro')}</p>
    {onOpenInventory && <button className="button button-secondary" type="button" onClick={onOpenInventory}>{t('assistantOpenInventory')}</button>}
    {quota.data && <p className="muted">{t('assistantQuotaStatus', { interactions: quota.data.dailyInteractions,
      dailyLimit: quota.data.dailyLimit, cost: new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(quota.data.monthlyCostMicros / 1_000_000),
      limit: new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(quota.data.monthlyLimitMicros / 1_000_000) })}</p>}
    {quotaAlert > 0 && <Notice>{t('assistantQuotaAlert', { threshold: quotaAlert })}</Notice>}
    {messages.length > 0 && <ol className="assistant-messages" aria-live="polite">
      {messages.map((item, index) => {
        return <li key={`${index}-${item.role}`} className={`assistant-message assistant-message-${item.role}`}>
          <strong>{t(item.role === 'user' ? 'you' : 'assistant')}</strong>
          <p>{item.text}</p>
        </li>;
      })}
    </ol>}
    {streamText && <p aria-live="polite">{streamText}</p>}
    {recoveredMessage && !streamText && !messages.some((item) => item.role === 'assistant' && item.requestId === recoveredMessage.requestId)
      && <p>{recoveredMessage.text}</p>}
    {inventoryCount !== null && <AssistantInventory count={inventoryCount} />}
    {interaction && <AssistantInteraction interaction={interaction} disabled={pending || deleting || Boolean(recoveryIdentity && recoveryStatus.data?.status !== 'unknown')}
      onClarify={(id, slot) => { setInput(''); setClarificationTarget({ id, slot }); }}
      onDecision={(actionId, kind) => void sendMessage(kind === 'confirm' ? 'Confirmation' : 'Annulation', { actionId, kind })} />}
    {conversation.isError && <Notice error>{requestError(conversation.error)}</Notice>}
    {error && <Notice error>{error}</Notice>}
    {recoveryIdentity && !pending && recoveryStatus.data?.status === 'unknown' && <Notice>{t('assistantRetryOriginal')}</Notice>}
    {recoveryIdentity && (recoveryStatus.isError || recoveryStatus.data?.status === 'unknown')
      && <button className="button button-secondary" type="button" disabled={pending || deleting || recoveryStatus.isFetching}
        onClick={() => void recoveryStatus.refetch()}>{t('assistantCheckRequest')}</button>}
    {recoveryIdentity && (recoveryStatus.data?.status === 'pending' || recoveryStatus.data?.status === 'received')
      && <button className="button button-secondary" type="button" disabled={pending || deleting}
        onClick={() => void resumeRequest()}>{t('assistantResumeRequest')}</button>}
    {recoveryStatus.isError && <Notice error>{requestError(recoveryStatus.error)}</Notice>}
    {recoveryIdentity && completedSyncError && <button className="button button-secondary" type="button" disabled={pending || deleting}
      onClick={() => setCompletedRefresh((value) => value + 1)}>{t('assistantCheckRequest')}</button>}
    {recoveryIdentity && recoveryStatus.data?.status === 'session_replaced' && <Notice>{t('assistantSessionReplaced')}</Notice>}
    {recoveryIdentity && (recoveryStatus.data?.status === 'session_replaced'
      || (recoveryStatus.error instanceof RequestError && recoveryStatus.error.status === 404))
      && <button className="button button-secondary" type="button" disabled={pending || deleting}
        onClick={() => void discardStaleRecovery()}>{t('assistantDiscardStaleRecovery')}</button>}
    {(messages.length > 0 || recoveryIdentity) && <button className="button button-secondary" type="button" disabled={pending || deleting}
      onClick={() => void clearConversation()}>{t('assistantDelete')}</button>}
    <form className="assistant-form" onSubmit={(event) => void send(event)}>
      <label className="field" htmlFor="assistant-message">{t('assistantPrompt')}
        <textarea id="assistant-message" value={input} maxLength={1000} rows={3} disabled={pending || deleting || conversation.isLoading || Boolean(recoveryIdentity && recoveryStatus.data?.status !== 'unknown')}
          onChange={(event) => setInput(event.target.value)} />
      </label>
      <AssistantDictation key={`${actions.user.id}:${householdId}`} disabled={pending || deleting || conversation.isLoading || Boolean(recoveryIdentity && recoveryStatus.data?.status !== 'unknown')}
        onActive={setDictating} onText={(text) => setInput((value) => `${value}${value && !/\s$/.test(value) ? ' ' : ''}${text}`.slice(0, 1000))} />
      <button className="button" type="submit" disabled={dictating || pending || deleting || conversation.isLoading || !input.trim() || Boolean(recoveryIdentity && recoveryStatus.data?.status !== 'unknown')}>
        {t(pending || deleting || conversation.isLoading ? 'assistantThinking' : 'assistantSend')}
      </button>
    </form>
  </Panel>;
}
