import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import { RequestError, requestError, result } from '../api/request';
import { Notice, Panel } from '../ui/components';
import { clearPendingRequest, loadPendingRequest, savePendingRequest } from './assistant-recovery';
import type { PendingAssistantRequest } from './assistant-recovery';
import { privateOptions } from './private-scope';
import type { useHouseholdActions } from './private-scope';

type Actions = ReturnType<typeof useHouseholdActions>;
type Message = { role: 'user' | 'assistant'; text: string };
const actionPrompt = /^Écris « confirme ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) » pour continuer, ou « annule action \1 » pour refuser\.$/imu;
const cancelClarificationPrompt = /^Pour abandonner les actions restantes, écris « annule action ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) »\.$/imu;
const clarificationPrompt = /^Écris « précise ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) ([1-9][0-9]?) : » suivi de cette seule action, avec la référence précisée\.$/gimu;

export function AssistantConversation({ householdId, actions }: { householdId: string; actions: Actions }) {
  const { t } = useTranslation();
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
  const [clarificationTarget, setClarificationTarget] = useState<{ id: string; slot: string } | null>(null);
  useEffect(() => {
    setInput('');
    setClarificationTarget(null);
    setRecoveryIdentity(loadPendingRequest(sessionStorage, { actor: actions.user.id, household: householdId }));
  }, [householdId, actions.user.id]);
  const [completedRefresh, setCompletedRefresh] = useState(0);
  const [completedSyncError, setCompletedSyncError] = useState(false);
  useEffect(() => {
    if (!recoveryIdentity || recoveryStatus.data?.status !== 'completed' || deleting) return;
    let cancelled = false;
    async function synchronizeCompleted() {
      try {
        setCompletedSyncError(false);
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
    const requestKey = [...conversationKey, 'request', identity.requestId];
    await queryClient.cancelQueries({ queryKey: requestKey, exact: true });
    await queryClient.fetchQuery({
      queryKey: requestKey,
      queryFn: ({ signal }) => actions.run((options) => api.getAssistantRequest(householdId, identity.requestId,
        { conversationId: identity.conversationId }, privateOptions(actions, signal ?? options.signal)), false, true),
      retry: false,
    });
  }

  async function sendMessage(value: string) {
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
      await result(api.askAssistant(householdId, { message, ...identity }, privateOptions(actions)));
      actions.signal.throwIfAborted();
      await markRequestCompleted(identity);
    } catch (reason) {
      if (actions.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) await actions.refreshSession();
      else setError(requestError(reason));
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
      await result(api.resumeAssistantRequest(householdId, recoveryIdentity, privateOptions(actions)));
      actions.signal.throwIfAborted();
      await markRequestCompleted(recoveryIdentity);
    } catch (reason) {
      if (actions.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) await actions.refreshSession();
      else setError(requestError(reason));
      void recoveryStatus.refetch();
    } finally {
      if (!actions.signal.aborted) setPending(false);
    }
  }

  function send(event: FormEvent) {
    event.preventDefault();
    void sendMessage(clarificationTarget
      ? `précise ${clarificationTarget.id} ${clarificationTarget.slot} : ${input}` : input);
  }

  async function discardStaleRecovery() {
    if (!recoveryIdentity || pending || deleting) return;
    setError('');
    setPending(true);
    try {
      const current = await result(api.initializeAssistantConversation(householdId, privateOptions(actions)));
      actions.signal.throwIfAborted();
      const stored = loadPendingRequest(sessionStorage, recoveryScope);
      if (!mounted.current || stored?.requestId !== recoveryIdentity.requestId
        || stored.conversationId !== recoveryIdentity.conversationId) return;
      if (current.conversationId !== recoveryIdentity.conversationId) {
        clearPendingRequest(sessionStorage, recoveryScope);
        setRecoveryIdentity(null);
        await queryClient.invalidateQueries({ queryKey: conversationKey, exact: true });
      } else {
        setError(t('unavailable'));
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
      setClarificationTarget(null);
      clearPendingRequest(sessionStorage, recoveryScope);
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
    {messages.length > 0 && <ol className="assistant-messages" aria-live="polite">
      {messages.map((item, index) => {
        const active = item.role === 'assistant' && index === messages.length - 1;
        const action = active ? actionPrompt.exec(item.text) : null;
        const clarifications = active ? [...item.text.matchAll(clarificationPrompt)] : [];
        const cancelClarification = active ? cancelClarificationPrompt.exec(item.text) : null;
        const content = item.text.replace(actionPrompt, t('assistantActionPrompt'))
          .replace(clarificationPrompt, t('assistantClarificationPrompt'))
          .replace(cancelClarificationPrompt, t('assistantCancelClarificationPrompt'))
          .replace(/^précise [0-9a-f-]{36} [1-9][0-9]? : /iu, '')
          .replace(/^confirme [0-9a-f-]{36}$/iu, t('assistantConfirmationSent'))
          .replace(/^annule action [0-9a-f-]{36}$/iu, t('assistantCancellationSent'));
        return <li key={`${index}-${item.role}`} className={`assistant-message assistant-message-${item.role}`}>
          <strong>{t(item.role === 'user' ? 'you' : 'assistant')}</strong>
          <p>{content}</p>
          {action && <div>
            <button type="button" className="button" disabled={pending || deleting}
              onClick={() => void sendMessage(`confirme ${action[1]}`)}>{t('assistantConfirmAction')}</button>
            <button type="button" className="button button-secondary" disabled={pending || deleting}
              onClick={() => void sendMessage(`annule action ${action[1]}`)}>{t('assistantCancelAction')}</button>
          </div>}
          {clarifications.map((match) => <button key={`${match[1]}-${match[2]}`} type="button"
            className="button button-secondary" disabled={pending || deleting}
            onClick={() => { setInput(''); setClarificationTarget({ id: match[1], slot: match[2] }); }}>
            {t('assistantClarifyAction', { number: match[2] })}</button>)}
          {cancelClarification && <button type="button" className="button button-secondary" disabled={pending || deleting}
            onClick={() => void sendMessage(`annule action ${cancelClarification[1]}`)}>{t('assistantCancelRemaining')}</button>}
        </li>;
      })}
    </ol>}
    {conversation.isError && <Notice error>{requestError(conversation.error)}</Notice>}
    {error && <Notice error>{error}</Notice>}
    {recoveryIdentity && recoveryStatus.data?.status === 'unknown' && <Notice>{t('assistantRetryOriginal')}</Notice>}
    {recoveryIdentity && (recoveryStatus.isError || recoveryStatus.data?.status === 'unknown')
      && <button className="button button-secondary" type="button" disabled={pending || deleting || recoveryStatus.isFetching}
        onClick={() => void recoveryStatus.refetch()}>{t('assistantCheckRequest')}</button>}
    {recoveryIdentity && recoveryStatus.data && recoveryStatus.data.status !== 'unknown' && recoveryStatus.data.status !== 'completed'
      && <button className="button button-secondary" type="button" disabled={pending || deleting}
        onClick={() => void resumeRequest()}>{t('assistantResumeRequest')}</button>}
    {recoveryStatus.isError && <Notice error>{requestError(recoveryStatus.error)}</Notice>}
    {recoveryIdentity && completedSyncError && <button className="button button-secondary" type="button" disabled={pending || deleting}
      onClick={() => setCompletedRefresh((value) => value + 1)}>{t('assistantCheckRequest')}</button>}
    {recoveryIdentity && recoveryStatus.error instanceof RequestError && recoveryStatus.error.status === 404
      && <button className="button button-secondary" type="button" disabled={pending || deleting}
        onClick={() => void discardStaleRecovery()}>{t('assistantDiscardStaleRecovery')}</button>}
    {(messages.length > 0 || recoveryIdentity) && <button className="button button-secondary" type="button" disabled={pending || deleting}
      onClick={() => void clearConversation()}>{t('assistantDelete')}</button>}
    <form className="assistant-form" onSubmit={(event) => void send(event)}>
      <label className="field" htmlFor="assistant-message">{t('assistantPrompt')}
        <textarea id="assistant-message" value={input} maxLength={1000} rows={3} disabled={pending || deleting || conversation.isLoading || Boolean(recoveryIdentity && recoveryStatus.data?.status !== 'unknown')}
          onChange={(event) => setInput(event.target.value)} />
      </label>
      <button className="button" type="submit" disabled={pending || deleting || conversation.isLoading || !input.trim() || Boolean(recoveryIdentity && recoveryStatus.data?.status !== 'unknown')}>
        {t(pending || deleting || conversation.isLoading ? 'assistantThinking' : 'assistantSend')}
      </button>
    </form>
  </Panel>;
}
