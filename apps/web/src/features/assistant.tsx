import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import { RequestError, requestError, result } from '../api/request';
import { Notice, Panel } from '../ui/components';
import { privateOptions } from './private-scope';
import type { useHouseholdActions } from './private-scope';

type Actions = ReturnType<typeof useHouseholdActions>;
type Message = { role: 'user' | 'assistant'; text: string };

export function AssistantConversation({ householdId, actions }: { householdId: string; actions: Actions }) {
  const { t } = useTranslation();
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function send(event: FormEvent) {
    event.preventDefault();
    const message = input.trim();
    if (!message || pending) return;
    setInput('');
    setError('');
    setMessages((items) => [...items, { role: 'user', text: message }]);
    setPending(true);
    try {
      const { message: answer } = await result(api.askAssistant(householdId, { message }, privateOptions(actions)));
      actions.signal.throwIfAborted();
      setMessages((items) => [...items, { role: 'assistant', text: answer }]);
    } catch (reason) {
      if (actions.signal.aborted) return;
      if (reason instanceof RequestError && reason.status === 401) await actions.refreshSession();
      else setError(requestError(reason));
    } finally {
      if (!actions.signal.aborted) setPending(false);
    }
  }

  return <Panel title={t('assistant')}>
    <p className="muted">{t('assistantIntro')}</p>
    {messages.length > 0 && <ol className="assistant-messages" aria-live="polite">
      {messages.map((item, index) => <li key={`${index}-${item.role}`} className={`assistant-message assistant-message-${item.role}`}>
        <strong>{t(item.role === 'user' ? 'you' : 'assistant')}</strong>
        <p>{item.text}</p>
      </li>)}
    </ol>}
    {error && <Notice error>{error}</Notice>}
    <form className="assistant-form" onSubmit={(event) => void send(event)}>
      <label className="field" htmlFor="assistant-message">{t('assistantPrompt')}
        <textarea id="assistant-message" value={input} maxLength={1000} rows={3} disabled={pending}
          onChange={(event) => setInput(event.target.value)} />
      </label>
      <button className="button" type="submit" disabled={pending || !input.trim()}>
        {t(pending ? 'assistantThinking' : 'assistantSend')}
      </button>
    </form>
  </Panel>;
}
