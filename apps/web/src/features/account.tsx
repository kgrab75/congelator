import { useQuery } from '@tanstack/react-query';
import { Snowflake } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as api from '../api/generated';
import { requestError, requestOptions, result } from '../api/request';
import { ActionForm, Notice } from '../ui/components';
import { privateOptions } from './private-scope';
import type { usePrivateScope } from './private-scope';

type AuthMode = 'signin' | 'register' | 'reset' | 'resend';

function authSearch() {
  return new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
}

export async function beginGoogle(scope?: ReturnType<typeof usePrivateScope>) {
  const action = scope ? api.linkGoogle : api.signInGoogle;
  const destinationPath = scope ? '/compte' : '/';
  const { url } = await result(action({
    provider: 'google', disableRedirect: true, callbackURL: destinationPath, errorCallbackURL: `${destinationPath}?oauth=error`,
  }, scope ? privateOptions(scope) : requestOptions()));
  const destination = new URL(url);
  if (destination.origin !== 'https://accounts.google.com') throw new Error('Unexpected Google authorization URL');
  window.location.assign(destination.href);
}

export function useGoogleAvailability() {
  return useQuery({
    queryKey: ['auth-capabilities'],
    queryFn: ({ signal }) => result(api.authCapabilities(requestOptions(signal))),
    staleTime: 60_000,
  }).data?.google === true;
}

export function AuthScreen({ onSessionChange }: { onSessionChange(): Promise<void> }) {
  const { t } = useTranslation();
  const google = useGoogleAvailability();
  const [mode, setMode] = useState<AuthMode>(() => authSearch().has('verified') && !authSearch().has('error') ? 'reset' : 'signin');
  const [notice, setNotice] = useState(() => {
    const params = authSearch();
    if (params.get('oauth') === 'error') return t('googleError');
    if (params.has('error')) return t('invalidLink');
    return params.has('verified') ? t('verified') : '';
  });
  const [error, setError] = useState('');
  const [openingGoogle, setOpeningGoogle] = useState(false);
  const email = { name: 'email', label: t('email'), type: 'email' as const, autoComplete: 'email' };
  function show(next: AuthMode) {
    setNotice('');
    setError('');
    setMode(next);
  }
  async function googleLogin() {
    setOpeningGoogle(true);
    setError('');
    try {
      await beginGoogle();
    } catch (failure) {
      setError(requestError(failure));
      setOpeningGoogle(false);
    }
  }
  return <div className="auth-page">
    <aside className="auth-visual" aria-hidden="true">
      <div className="auth-orbit"><Snowflake strokeWidth={1.15} size={110} /></div>
    </aside>
    <section className="auth-card" aria-labelledby="auth-heading">
      <h1 id="auth-heading">{t('welcome')}</h1>
      <p className="muted">{t('authIntro')}</p>
      {notice && <Notice>{notice}</Notice>}
      {error && <Notice error>{error}</Notice>}
      {mode === 'signin' && <>
        <ActionForm key="signin" fields={[email, {
          name: 'password', label: t('password'), type: 'password', autoComplete: 'current-password',
        }]} submit={t('signIn')} onSubmit={async ({ email, password }) => {
          await result(api.signIn({ email, password }, requestOptions()));
          await onSessionChange();
        }} />
        {google && <button className="button button-secondary" type="button" disabled={openingGoogle}
          onClick={() => void googleLogin()}>{t('google')}</button>}
        <div className="auth-links">
          <button type="button" className="text-button" onClick={() => show('register')}>{t('privateEnrollment')}</button>
          <button type="button" className="text-button" onClick={() => show('reset')}>{t('forgot')}</button>
          <button type="button" className="text-button" onClick={() => show('resend')}>{t('resend')}</button>
        </div>
      </>}
      {mode === 'register' && <>
        <p>{t('enrollmentHint')}</p>
        <ActionForm key="register" fields={[{ name: 'name', label: t('accountName'), autoComplete: 'name' }, email]}
          submit={t('register')} onSubmit={async ({ name, email }) => {
            await result(api.signUp({
              name, email, password: crypto.randomUUID(), callbackURL: '/?verified=1',
            }, requestOptions()));
            setNotice(t('verificationSent'));
          }} />
      </>}
      {mode === 'reset' && <ActionForm key="reset" fields={[email]} submit={t('sendLink')}
        onSubmit={async ({ email }) => {
          await result(api.requestPasswordReset({ email, redirectTo: '/reset-password' }, requestOptions()));
          setNotice(t('resetSent'));
        }} />}
      {mode === 'resend' && <ActionForm key="resend" fields={[email]} submit={t('resend')}
        onSubmit={async ({ email }) => {
          await result(api.resendVerification({ email, callbackURL: '/?verified=1' }, requestOptions()));
          setNotice(t('verificationSent'));
        }} />}
      {mode !== 'signin' && <button type="button" className="text-button" onClick={() => show('signin')}>{t('back')}</button>}
    </section>
  </div>;
}

export function ResetPasswordScreen({ onDone }: { onDone(): void }) {
  const { t } = useTranslation();
  const [token, setToken] = useState(() => authSearch().has('error') ? '' : authSearch().get('token') ?? '');
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (window.location.search) {
      // Capture the token in memory and remove it from the visible URL after navigation.
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }
  }, []);
  return <section className="auth-card standalone">
    <h1>{t('reset')}</h1>
    {done ? <Notice>{t('resetDone')}</Notice> : token
      ? <ActionForm fields={[{ name: 'password', label: t('password'), type: 'password', autoComplete: 'new-password' }]}
        submit={t('save')} onSubmit={async ({ password }) => {
          await result(api.resetPassword({ token, newPassword: password }, requestOptions()));
          setToken('');
          setDone(true);
        }} />
      : <Notice error>{t('invalidLink')}</Notice>}
    <button className="text-button" type="button" onClick={onDone}>{t('back')}</button>
  </section>;
}
