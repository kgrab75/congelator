import { QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet, RouterProvider, createRootRoute, createRoute, createRouter, useNavigate } from '@tanstack/react-router';
import { ArrowLeft, Download, LogOut, Snowflake, UserRound } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as api from './api/generated';
import { RequestError, requestError, requestOptions, result } from './api/request';
import { AuthScreen, ResetPasswordScreen, beginGoogle, useGoogleAvailability } from './features/account';
import { HouseholdScreen } from './features/household';
import { HouseholdHome } from './features/household-home';
import { PrivateWorkspace, newQueryClient, usePrivateScope } from './features/private-scope';
import { retainPendingRequestsForActor } from './features/assistant-recovery';
import { Loading, Notice } from './ui/components';

const sessionKey = ['session'];
const sessionChannel = 'congelator-session-changed';
const sessionControls = createContext<{ signOut(): Promise<void> } | null>(null);

type InstallPrompt = Event & { prompt(): Promise<unknown> };

function Header({ authenticated }: { authenticated: boolean }) {
  const { t } = useTranslation();
  const [install, setInstall] = useState<InstallPrompt>();
  useEffect(() => {
    function ready(event: Event) {
      event.preventDefault();
      setInstall(event as InstallPrompt);
    }
    function installed() { setInstall(undefined); }
    window.addEventListener('beforeinstallprompt', ready);
    window.addEventListener('appinstalled', installed);
    return () => {
      window.removeEventListener('beforeinstallprompt', ready);
      window.removeEventListener('appinstalled', installed);
    };
  }, []);
  return <header className="site-header"><div className="header-inner">
    <Link to="/" className="brand"><span><Snowflake size={20} aria-hidden="true" /></span>{t('brand')}</Link>
    <nav className="header-nav" aria-label={t('brand')}>
      {install && <button className="header-action" type="button" onClick={async () => {
        setInstall(undefined);
        await install.prompt();
      }}><Download size={18} aria-hidden="true" />{t('install')}</button>}
      {authenticated && <Link to="/compte" className="header-action"><UserRound size={18} aria-hidden="true" />{t('account')}</Link>}
    </nav>
  </div></header>;
}

function AppRoot() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const client = useQueryClient();
  const reset = resetRoute.useMatch({ shouldThrow: false });
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<{ actor: string; message: string }>();
  const [epoch, setEpoch] = useState(0);
  const session = useQuery({
    queryKey: sessionKey,
    queryFn: ({ signal }) => result(api.getSession(requestOptions(signal))),
    refetchInterval: 10_000,
  });

  useEffect(() => {
    if (session.isSuccess) retainPendingRequestsForActor(sessionStorage, session.data?.user?.id);
  }, [session.isSuccess, session.data?.user?.id]);

  const refresh = useCallback(async () => {
    setEpoch((value) => value + 1);
    await client.resetQueries({ queryKey: sessionKey });
  }, [client]);

  useEffect(() => {
    // The event contains no identity or session material.
    const channel = new BroadcastChannel(sessionChannel);
    channel.onmessage = () => { void refresh(); };
    return () => channel.close();
  }, [refresh]);

  function notifySessionChanged() {
    const channel = new BroadcastChannel(sessionChannel);
    channel.postMessage(null);
    channel.close();
  }

  async function signOut(actor: string) {
    setSigningOut(true);
    setSignOutError(undefined);
    try {
      await result(api.signOut(requestOptions(undefined, actor)));
      await navigate({ to: '/', replace: true });
      notifySessionChanged();
      await refresh();
    } catch (error) {
      if (error instanceof RequestError && error.status === 401) await refresh();
      else setSignOutError({ actor, message: requestError(error) });
    } finally {
      setSigningOut(false);
    }
  }

  const user = !signingOut && !signOutError && !session.isError && session.data?.user;
  return <>
    <a className="skip-link" href="#content">{t('skip')}</a>
    <Header authenticated={Boolean(user)} />
    <main id="content" tabIndex={-1}>
      {reset ? <Outlet /> : signingOut || session.isPending ? <div className="page"><Loading /></div>
        : signOutError ? <div className="page"><Notice error>{signOutError.message}</Notice>
          <button type="button" className="button" onClick={() => void signOut(signOutError.actor)}>{t('retry')}</button></div>
          : session.isError ? <div className="page"><Notice error>{requestError(session.error)}</Notice>
            <button type="button" className="button" onClick={() => void refresh()}>{t('retry')}</button></div>
            : user ? <PrivateWorkspace key={`${user.id}:${epoch}`} user={user} refreshSession={refresh}>
              <sessionControls.Provider value={{ signOut: () => signOut(user.id) }}><Outlet /></sessionControls.Provider>
            </PrivateWorkspace>
              : <AuthScreen onSessionChange={async () => { notifySessionChanged(); await refresh(); }} />}
    </main>
  </>;
}

function Home() {
  const navigate = useNavigate();
  const { lost } = homeRoute.useSearch();
  return <HouseholdHome accessLost={lost === true} openHousehold={(householdId) => void navigate({
    to: '/households/$householdId', params: { householdId },
  })} />;
}

function HouseholdPage() {
  const { householdId } = householdRoute.useParams();
  const navigate = useNavigate();
  return <HouseholdScreen key={householdId} id={householdId}
    onExit={(lost) => void navigate({ to: '/', search: { lost }, replace: true })}
    onSwitch={(id) => void navigate({ to: '/households/$householdId', params: { householdId: id } })} />;
}

function Account() {
  const { t } = useTranslation();
  const scope = usePrivateScope();
  const { user } = scope;
  const controls = useContext(sessionControls);
  const google = useGoogleAvailability();
  const [error, setError] = useState(() => new URLSearchParams(window.location.search).get('oauth') === 'error' ? t('googleError') : '');
  const [pending, setPending] = useState(false);
  return <div className="page">
    <Link to="/" className="back-link"><ArrowLeft size={17} aria-hidden="true" />{t('home')}</Link>
    <section className="panel account-panel">
      <h1>{t('account')}</h1>
      <p><strong>{user.name}</strong><br />{user.email}</p>
      <p>{t('accountId')} <code>{user.id}</code></p>
      {error && <Notice error>{error}</Notice>}
      <div className="inline-actions">
        {google && <button className="button button-secondary" type="button" disabled={pending} onClick={async () => {
          setPending(true);
          setError('');
          try { await beginGoogle(scope); }
          catch (error) { setError(requestError(error)); setPending(false); }
        }}>{t('linkGoogle')}</button>}
        <button className="button button-secondary" type="button" onClick={() => void controls?.signOut()}>
          <LogOut aria-hidden="true" size={17} />{t('signOut')}</button>
      </div>
    </section>
  </div>;
}

function Reset() {
  const navigate = useNavigate();
  return <ResetPasswordScreen onDone={() => void navigate({ to: '/', replace: true })} />;
}

function MissingPage() {
  const { t } = useTranslation();
  return <div className="page"><Notice error>{t('unavailable')}</Notice><Link to="/">{t('home')}</Link></div>;
}

const rootRoute = createRootRoute({ component: AppRoot, notFoundComponent: MissingPage });
const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: (search): { lost?: boolean } => ({ lost: search.lost === true ? true : undefined }),
  component: Home,
});
const householdRoute = createRoute({ getParentRoute: () => rootRoute, path: '/households/$householdId', component: HouseholdPage });
const accountRoute = createRoute({ getParentRoute: () => rootRoute, path: '/compte', component: Account });
const resetRoute = createRoute({ getParentRoute: () => rootRoute, path: '/reset-password', component: Reset });
const router = createRouter({ routeTree: rootRoute.addChildren([homeRoute, householdRoute, accountRoute, resetRoute]), defaultPreload: false, scrollRestoration: true });
declare module '@tanstack/react-router' {
  interface Register { router: typeof router }
}

export function App() {
  const [client] = useState(newQueryClient);
  return <QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>;
}
