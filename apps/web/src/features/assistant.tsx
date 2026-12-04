import { useEffect, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import { RequestError, requestError, result } from '../api/request';
import { Notice, Panel } from '../ui/components';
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
  const [input, setInput] = useState('');
  const [clarificationTarget, setClarificationTarget] = useState<{ id: string; slot: string } | null>(null);
  useEffect(() => { setInput(''); setClarificationTarget(null); }, [householdId, actions.user.id]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function sendMessage(value: string) {
    const message = value.trim();
    if (!message || pending || deleting) return;
    setInput('');
    setClarificationTarget(null);
    setError('');
    setPending(true);
    try {
      await result(api.askAssistant(householdId, { message }, privateOptions(actions)));
      actions.signal.throwIfAborted();
      // Discard any read started before the server committed this exchange.
      await queryClient.cancelQueries({ queryKey: conversationKey, exact: true });
      actions.signal.throwIfAborted();
      await queryClient.invalidateQueries({ queryKey: conversationKey, exact: true });
      await Promise.all(['stock', 'totals', 'history', 'equivalences'].map((key) =>
        queryClient.invalidateQueries({ queryKey: ['inventory', actions.user.id, householdId, key] })));
    } catch (reason) {
      if (actions.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) await actions.refreshSession();
      else setError(requestError(reason));
    } finally {
      if (!actions.signal.aborted) setPending(false);
    }
  }

  function send(event: FormEvent) {
    event.preventDefault();
    void sendMessage(clarificationTarget
      ? `précise ${clarificationTarget.id} ${clarificationTarget.slot} : ${input}` : input);
  }

  async function clearConversation() {
    if (!window.confirm(t('assistantDeleteConfirm'))) return;
    setError('');
    setDeleting(true);
    let deleted = false;
    try {
      await queryClient.cancelQueries({ queryKey: conversationKey, exact: true });
      await result(api.deleteAssistantConversation(householdId, privateOptions(actions)));
      actions.signal.throwIfAborted();
      await queryClient.cancelQueries({ queryKey: conversationKey, exact: true });
      actions.signal.throwIfAborted();
      queryClient.setQueryData<Message[]>(conversationKey, []);
      setInput('');
      setClarificationTarget(null);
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
    {messages.length > 0 && <button className="button button-secondary" type="button" disabled={pending || deleting}
      onClick={() => void clearConversation()}>{t('assistantDelete')}</button>}
    <form className="assistant-form" onSubmit={(event) => void send(event)}>
      <label className="field" htmlFor="assistant-message">{t('assistantPrompt')}
        <textarea id="assistant-message" value={input} maxLength={1000} rows={3} disabled={pending || deleting || conversation.isLoading}
          onChange={(event) => setInput(event.target.value)} />
      </label>
      <button className="button" type="submit" disabled={pending || deleting || conversation.isLoading || !input.trim()}>
        {t(pending || deleting || conversation.isLoading ? 'assistantThinking' : 'assistantSend')}
      </button>
    </form>
  </Panel>;
}
