import { setPushKey } from './push.ts';
import { loadGtm } from './gtm.ts';
import '@fontsource-variable/manrope';
import './style.css';
import './app.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { request, RequestError, type Identity, type PublicConfig } from './client.ts';
import { AuthView, Logo, Onboarding } from './views/auth.tsx';
import { OAuthConsent } from './views/access.tsx';
import { Dashboard } from './views/dashboard.tsx';
import { DataDeletion } from './views/data-deletion.tsx';

const fragment = new URLSearchParams(location.hash.slice(1));
const query = new URLSearchParams(location.search);
const token = fragment.get('token') ?? query.get('token');
if (token && /^[A-Za-z0-9_-]+$/.test(token)) {
  const key = location.pathname === '/signup' ? 'bootstrap' : location.pathname === '/invitation' ? 'invitation'
    : location.pathname === '/reset-password' ? 'resetToken' : undefined;
  if (key) {
    sessionStorage.setItem(`postset.${key}`, token);
    history.replaceState(null, '', location.pathname);
  }
}

function App() {
  const [revision, setRevision] = useState(0);
  const [config, setConfig] = useState<PublicConfig>();
  const [identity, setIdentity] = useState<Identity | null>();
  const [error, setError] = useState('');
  const path = location.pathname;

  useEffect(() => {
    let current = true;
    Promise.all([
      request<PublicConfig>('/api/config'),
      request<Identity>('/api/v1/me').catch(reason => {
        if (reason instanceof RequestError && reason.status === 401) return null;
        throw reason;
      }),
    ]).then(([settings, human]) => {
      if (current) { if (settings.gtm) loadGtm(settings.gtm); setPushKey(settings.pushKey ?? null); setConfig(settings); setIdentity(human); setError(''); }
    }).catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [revision]);

  if (error || !config || identity === undefined) {
    return <main className="waiting"><Logo /><p role={error ? 'alert' : 'status'}>{error || 'Loading Postset…'}</p>
      {error && <button className="secondary" onClick={() => setRevision(value => value + 1)}>Try again</button>}</main>;
  }
  if (!identity || path === '/reset-password' || path === '/forgot-password') {
    const authPath = ['/signup', '/forgot-password', '/reset-password', '/verify-email'].includes(path) ? path : '/login';
    return <AuthView config={config} path={authPath} continueTo={path === '/oauth/authorize' ? path + location.search : undefined} />;
  }
  if (path === '/oauth/authorize' && identity.organization) return <OAuthConsent />;
  if (!identity.organization || (path === '/invitation' && sessionStorage.getItem('postset.invitation'))) {
    return <Onboarding identity={identity} onComplete={() => {
      history.replaceState(null, '', '/');
      setRevision(value => value + 1);
    }} />;
  }
  return <Dashboard identity={identity} rewrite={config.rewrite} cloud={config.mode === 'cloud'} webhookDelivery={config.webhookDelivery} email={config.emailVerification} />;
}

// Public pages render without a session.
const page = location.pathname === '/data-deletion' ? <DataDeletion /> : <App />;
createRoot(document.getElementById('root')!).render(<StrictMode>{page}</StrictMode>);
