import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

type SpeechResult = { isFinal: boolean; 0: { transcript: string } };
type SpeechEvent = { resultIndex: number; results: ArrayLike<SpeechResult> };
type Recognizer = {
  lang: string;
  continuous: boolean;
  onresult: ((event: SpeechEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};
type SpeechWindow = Window & { SpeechRecognition?: new () => Recognizer; webkitSpeechRecognition?: new () => Recognizer };

export function AssistantDictation({ disabled, onText, onActive }: {
  disabled: boolean; onText: (text: string) => void; onActive: (active: boolean) => void;
}) {
  const { t } = useTranslation();
  const current = useRef<Recognizer | null>(null);
  const mainButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState('');
  const speechWindow = window as SpeechWindow;
  const Recognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;

  function cancel() {
    const recognition = current.current;
    if (!recognition) return;
    current.current = null;
    recognition.onresult = null;
    recognition.onerror = null;
    recognition.onend = null;
    recognition.abort();
    setActive(false);
    onActive(false);
    setStatus('dictationCancelled');
  }
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled]);
  useEffect(() => () => {
    const recognition = current.current;
    current.current = null;
    if (recognition) {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      recognition.abort();
    }
  }, []);

  function start() {
    if (!Recognition || current.current) return;
    try {
      const recognition = new Recognition();
      current.current = recognition;
      recognition.lang = 'fr-FR';
      recognition.continuous = true;
      recognition.onresult = (event) => {
        if (current.current !== recognition) return;
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          if (result.isFinal) onText(result[0].transcript);
        }
      };
      recognition.onerror = (event) => {
        if (current.current !== recognition) return;
        setStatus(event.error === 'not-allowed' || event.error === 'service-not-allowed' ? 'dictationDenied' : 'dictationError');
      };
      recognition.onend = () => {
        if (current.current !== recognition) return;
        current.current = null;
        if (document.activeElement === cancelButton.current) mainButton.current?.focus();
        setActive(false);
        onActive(false);
        setStatus((previous) => previous === 'dictationDenied' || previous === 'dictationError' ? previous : 'dictationEnded');
      };
      recognition.start();
      setActive(true);
      onActive(true);
      setStatus('dictationListening');
    } catch {
      current.current = null;
      setActive(false);
      onActive(false);
      setStatus('dictationError');
    }
  }

  return <div>
    <p className="muted">{t('dictationPrivacy')}</p>
    {!Recognition ? <p role="status">{t('dictationUnavailable')}</p> : <>
      <button ref={mainButton} className="button button-secondary" type="button" disabled={disabled}
        onClick={active ? () => current.current?.stop() : start}>{t(active ? 'dictationStop' : 'dictationStart')}</button>
      {active && <button ref={cancelButton} className="button button-secondary" type="button" onClick={() => { cancel(); mainButton.current?.focus(); }}>{t('dictationCancel')}</button>}
      <p role="status" aria-live="polite">{status && t(status)}</p>
    </>}
  </div>;
}
