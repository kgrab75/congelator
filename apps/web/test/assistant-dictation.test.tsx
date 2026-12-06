// @vitest-environment jsdom
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import '../src/i18n';
import { AssistantDictation } from '../src/features/assistant-dictation';

class FakeRecognition {
  static last: FakeRecognition;
  lang = '';
  continuous = false;
  onresult: ((event: { resultIndex: number; results: { isFinal: boolean; 0: { transcript: string } }[] }) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn();
  constructor() { FakeRecognition.last = this; }
}
function setup() {
  Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: FakeRecognition });
  function Form() {
    const [text, setText] = useState('');
    const [active, setActive] = useState(false);
    return <><label>Texte<textarea value={text} onChange={(e) => setText(e.target.value)} /></label>
      <AssistantDictation disabled={false} onActive={setActive} onText={(value) => setText((old) => old + value)} />
      <button disabled={active}>Envoyer</button></>;
  }
  return render(<Form />);
}
afterEach(() => { cleanup(); delete (window as Window & { SpeechRecognition?: unknown }).SpeechRecognition; });
it('keeps text input available without browser recognition', () => {
  render(<AssistantDictation disabled={false} onActive={vi.fn()} onText={vi.fn()} />);
  expect(screen.getByRole('status').textContent).toContain('indisponible');
});
it('dictates, stops and allows editing before sending using the keyboard', async () => {
  const user = userEvent.setup(); setup();
  await user.tab(); await user.tab(); await user.keyboard('{Enter}');
  const recognition = FakeRecognition.last;
  expect(recognition.start).toHaveBeenCalledOnce();
  expect((screen.getByText('Envoyer') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Texte'), { target: { value: 'Bonjour ' } });
  recognition.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'soupe' } }] });
  await screen.findByDisplayValue('Bonjour soupe');
  await user.click(screen.getByText('Arrêter la dictée'));
  expect(recognition.stop).toHaveBeenCalledOnce();
  fireEvent.click(document.body); // flush recognition's asynchronous completion separately
  recognition.onend?.();
  await screen.findByText(/Dictée terminée/);
  await user.type(screen.getByLabelText('Texte'), '!');
  expect((screen.getByLabelText('Texte') as HTMLTextAreaElement).value).toBe('Bonjour soupe!');
});
it('aborts on cancellation and unmount and announces denied permission', async () => {
  const user = userEvent.setup(); const view = setup();
  await user.click(screen.getByText('Démarrer la dictée'));
  const first = FakeRecognition.last;
  first.onerror?.({ error: 'not-allowed' }); first.onend?.();
  await screen.findByText(/Accès au microphone refusé/);
  await user.click(screen.getByText('Démarrer la dictée'));
  const second = FakeRecognition.last;
  await user.click(screen.getByText('Annuler la dictée'));
  expect(second.abort).toHaveBeenCalledOnce();
  await user.click(screen.getByText('Démarrer la dictée'));
  const third = FakeRecognition.last;
  view.unmount();
  expect(third.abort).toHaveBeenCalledOnce();
});
