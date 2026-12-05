import { Check, Fingerprint, KeyRound, Laptop, LockKeyhole, MoreHorizontal, Plus, ShieldAlert, ShieldCheck, Smartphone, Tablet } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { renderSVG } from 'uqr';
import { request } from '../client.ts';
import { passkeysSupported, registerPasskey } from '../passkey.ts';
import { PageHeader } from '../ui.tsx';
import { Modal } from './dashboard.tsx';

type Summary = {
  passkeys: { id: string; name: string; provider: string; createdAt: string; lastUsedAt: string | null }[];
  password: { set: boolean; changedAt: string | null };
  twoFactor: { enabled: boolean; backupCodesLeft: number };
  google: { available: boolean; connected: boolean; email: string | null };
  sessions: number;
  lastChange: string | null;
};
type Session = { id: string; userAgent?: string | null; updatedAt: string; current: boolean; location: string | null; ipAddress: string | null };
type Dialog = 'password' | 'two-factor' | 'codes' | 'google' | { rename: Summary['passkeys'][number] } | null;

const day = (iso: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(iso));
function since(iso: string, now = Date.now()) {
  const minutes = Math.round((now - new Date(iso).getTime()) / 60000);
  if (minutes < 5) return 'just now';
  const format = new Intl.RelativeTimeFormat('en-US', { numeric: 'auto' });
  if (minutes < 60) return format.format(-minutes, 'minute');
  if (minutes < 24 * 60) return format.format(-Math.round(minutes / 60), 'hour');
  if (minutes < 30 * 24 * 60) return format.format(-Math.round(minutes / 1440), 'day');
  if (minutes < 365 * 24 * 60) return format.format(-Math.round(minutes / 43200), 'month');
  return format.format(-Math.round(minutes / 525600), 'year');
}
function used(iso: string | null) {
  if (!iso) return 'Not used yet';
  const date = new Date(iso);
  if (date.toDateString() === new Date().toDateString() && Date.now() - date.getTime() > 3 * 3600_000) return 'Used today';
  return `Used ${since(iso)}`;
}

/** A readable device name from the browser's user agent, like "Mac · Chrome". */
export function device(agent?: string | null) {
  const value = agent ?? '';
  const system = /iPhone/.test(value) ? 'iPhone' : /iPad/.test(value) ? 'iPad' : /Android/.test(value) ? (/Mobile/.test(value) ? 'Android phone' : 'Android tablet')
    : /CrOS/.test(value) ? 'Chromebook' : /Mac OS X|Macintosh/.test(value) ? 'Mac' : /Windows/.test(value) ? 'Windows PC' : /Linux/.test(value) ? 'Linux' : '';
  const browser = /Edg\//.test(value) ? 'Edge' : /OPR\//.test(value) ? 'Opera' : /Firefox\//.test(value) ? 'Firefox' : /Chrome\//.test(value) ? 'Chrome'
    : /Safari\//.test(value) ? 'Safari' : '';
  const kind = /iPhone|Android.*Mobile/.test(value) ? 'phone' : /iPad|Android/.test(value) ? 'tablet' : 'computer';
  return { name: [system, browser].filter(Boolean).join(' · ') || 'Unknown device', kind };
}

const fail = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;

function Method({ icon, title, text, status, children }: { icon: ReactNode; title: string; text: string; status: ReactNode; children: ReactNode }) {
  return <div className="sec-method"><div className="sec-method-top"><span className="sec-icon">{icon}</span>{status}</div>
    <div className="sec-method-text"><b>{title}</b><span>{text}</span></div><div className="sec-method-action">{children}</div></div>;
}

export function SecuritySettings() {
  const [summary, setSummary] = useState<Summary>();
  const [sessions, setSessions] = useState<Session[]>();
  const [revision, setRevision] = useState(0);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [menu, setMenu] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const refresh = () => setRevision(value => value + 1);

  useEffect(() => {
    let live = true;
    Promise.all([request<Summary>('/api/v1/security'), request<{ sessions: Session[] }>('/api/v1/sessions')])
      .then(([next, list]) => { if (live) { setSummary(next); setSessions(list.sessions); } })
      .catch(reason => { if (live) setError(fail(reason, 'Could not load your security settings.')); });
    return () => { live = false; };
  }, [revision]);

  async function run(key: string, action: () => Promise<unknown>, done?: string) {
    setBusy(key); setError(''); setNotice('');
    try { await action(); if (done) setNotice(done); refresh(); } catch (reason) { setError(fail(reason, 'Something went wrong. Try again.')); }
    finally { setBusy(''); }
  }

  if (!summary || !sessions) return <><PageHeader title="Security" /><div className="page-body">{error && <p className="error" role="alert">{error}</p>}</div></>;
  const keys = summary.passkeys.length;
  const protectedWell = keys > 0 && summary.twoFactor.enabled;
  const others = sessions.filter(session => !session.current).length;
  const heading = protectedWell ? 'Your account is well protected' : keys > 0 || summary.twoFactor.enabled ? 'Your account is protected' : 'Add a passkey to protect your account';
  const detail = protectedWell ? 'Passkeys and two-factor are on.' : keys > 0 ? 'Passkeys are on. Turn on two-factor for password sign-ins too.'
    : summary.twoFactor.enabled ? 'Two-factor is on. A passkey makes signing in faster and safer.' : 'Passkeys can’t be phished and work with Face ID, Touch ID or your device PIN.';

  return <>
    <PageHeader title="Security" />
    <div className="page-body sec">
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      <section className="sec-hero">
        <span className={`sec-shield ${protectedWell ? '' : 'weak'}`}>{protectedWell || keys ? <ShieldCheck size={26} /> : <ShieldAlert size={26} />}
          <i>{protectedWell ? <Check size={12} strokeWidth={3.5} /> : '!'}</i></span>
        <div className="sec-hero-text"><b>{heading}</b>
          <span>{detail}{summary.lastChange && ` Last security change on ${day(summary.lastChange)}.`}</span></div>
        <div className="sec-stats">
          <div><b>{keys}</b><span>{keys === 1 ? 'Passkey' : 'Passkeys'}</span></div>
          <div><b>{summary.twoFactor.enabled ? 'On' : 'Off'}</b><span>Two-factor</span></div>
          <div><b>{summary.sessions}</b><span>Active {summary.sessions === 1 ? 'session' : 'sessions'}</span></div>
        </div>
      </section>

      <section className="sec-card">
        <div className="sec-card-head"><span className="sec-icon"><Fingerprint size={19} /></span>
          <div><span className="sec-title"><b>Passkeys</b><span className="pill">Recommended</span></span>
            <span className="sec-sub">Sign in with Face ID, Touch ID or your device PIN. Faster than a password and can’t be phished.</span></div>
          {passkeysSupported() && <button type="button" className="btn btn-dark tall" disabled={busy === 'passkey'}
            onClick={() => void run('passkey', () => registerPasskey(device(navigator.userAgent).name), 'Passkey added.')}>
            <Plus size={15} />{busy === 'passkey' ? 'Waiting for your device…' : 'Add passkey'}</button>}</div>
        {keys > 0 ? <div className="sec-list">{summary.passkeys.map(key => <div className="sec-key" key={key.id}>
          <span className="sec-icon light"><Fingerprint size={17} /></span>
          <span className="sec-key-text"><b>{key.name}</b><span>{key.provider} · added {day(key.createdAt)}</span></span>
          <span className="sec-used">{used(key.lastUsedAt)}</span>
          <span className="sec-menu-wrap">
            <button type="button" className="sec-more" aria-label={`Options for ${key.name}`} aria-expanded={menu === key.id} onClick={() => setMenu(menu === key.id ? '' : key.id)}>
              <MoreHorizontal size={16} /></button>
            {menu === key.id && <span className="sec-menu" role="menu">
              <button type="button" role="menuitem" onClick={() => { setMenu(''); setDialog({ rename: key }); }}>Rename</button>
              <button type="button" role="menuitem" className="danger" onClick={() => {
                setMenu('');
                if (window.confirm(`Remove “${key.name}”? You won’t be able to sign in with it anymore.`)) {
                  void run('remove', () => request('/api/auth/passkey/delete-passkey', { id: key.id }), 'Passkey removed.');
                }
              }}>Remove</button></span>}
          </span></div>)}</div>
          : <p className="sec-empty">{passkeysSupported() ? 'No passkeys yet. Add one from this device to sign in without a password.' : 'This browser can’t create passkeys. Try Chrome, Safari, Edge or Firefox.'}</p>}
      </section>

      <div className="sec-label"><b>Other sign-in methods</b><span>Used when a passkey isn’t available.</span></div>
      <div className={`sec-methods ${summary.google.available || summary.google.connected ? '' : 'two'}`}>
        <Method icon={<LockKeyhole size={18} />} title="Password" status={<span className="pill">{summary.password.set ? 'Set' : 'Not set'}</span>}
          text={summary.password.set ? summary.password.changedAt ? `Last changed ${since(summary.password.changedAt)}` : 'Set' : 'Add one to confirm sensitive changes'}>
          <button type="button" className="btn sec-wide" onClick={() => setDialog('password')}>{summary.password.set ? 'Change password' : 'Add password'}</button>
        </Method>
        <Method icon={<KeyRound size={18} />} title="Authenticator app"
          status={summary.twoFactor.enabled ? <span className="pill pill-green"><Check size={12} strokeWidth={3} />Enabled</span> : <span className="pill">Off</span>}
          text={summary.twoFactor.enabled ? `Two-factor · ${summary.twoFactor.backupCodesLeft} of 10 backup codes left` : 'Ask for a code after your password'}>
          <button type="button" className="btn sec-wide" onClick={() => setDialog(summary.twoFactor.enabled ? 'codes' : 'two-factor')}>
            {summary.twoFactor.enabled ? 'View backup codes' : 'Set up'}</button>
        </Method>
        {(summary.google.available || summary.google.connected) && <Method icon={<b className="sec-g">G</b>} title="Google"
          status={summary.google.connected ? <span className="pill pill-green"><Check size={12} strokeWidth={3} />Connected</span> : <span className="pill">Not connected</span>}
          text={summary.google.connected ? summary.google.email ?? 'Connected' : 'Sign in with your Google account'}>
          {summary.google.connected ? <button type="button" className="btn sec-wide" onClick={() => setDialog('google')}>Manage</button>
            : <button type="button" className="btn sec-wide" disabled={busy === 'google'} onClick={() => void run('google', async () => {
              const result = await request<{ url?: string }>('/api/auth/link-social', { provider: 'google', callbackURL: `${location.origin}/settings/security` });
              if (result.url) location.assign(result.url);
            })}>Connect Google</button>}
        </Method>}
      </div>

      <section className="sec-card sec-sessions">
        <div className="sec-card-head"><div><b className="sec-h">Active sessions</b><span className="sec-sub">Devices signed in to your account.</span></div>
          {others > 0 && <button type="button" className="btn btn-danger-outline" disabled={busy === 'others'}
            onClick={() => void run('others', () => request('/api/auth/revoke-other-sessions', {}), 'Other devices were signed out.')}>Sign out all others</button>}</div>
        {[...sessions].sort((a, b) => Number(b.current) - Number(a.current)).map(session => {
          const { name, kind } = device(session.userAgent);
          return <div className="sec-session" key={session.id}>
            <span className="sec-device"><span className="sec-icon light sm">{kind === 'phone' ? <Smartphone size={16} /> : kind === 'tablet' ? <Tablet size={16} /> : <Laptop size={16} />}</span>
              <b>{name}</b></span>
            <span className="sec-where">{session.location ?? session.ipAddress ?? 'Location unavailable'}</span>
            <span className="sec-where">{session.current ? 'Active now' : since(session.updatedAt).replace(/^./, letter => letter.toUpperCase())}</span>
            <span className="sec-end">{session.current ? <span className="sec-this"><i />This device</span>
              : <button type="button" className="btn btn-sm" disabled={busy === session.id}
                onClick={() => void run(session.id, () => request(`/api/v1/sessions/${encodeURIComponent(session.id)}/revoke`, {}), 'Device signed out.')}>Sign out</button>}</span>
          </div>;
        })}
      </section>
    </div>

    {dialog === 'password' && <PasswordDialog hasPassword={summary.password.set} close={() => setDialog(null)} done={message => { setDialog(null); setNotice(message); refresh(); }} />}
    {dialog === 'two-factor' && <TwoFactorSetup hasPassword={summary.password.set} close={() => { setDialog(null); refresh(); }} />}
    {dialog === 'codes' && <BackupCodes hasPassword={summary.password.set} close={() => { setDialog(null); refresh(); }} />}
    {dialog === 'google' && <Modal title="Google" onClose={() => setDialog(null)}><div className="sec-dialog">
      <p>You can sign in with <b>{summary.google.email}</b>. Disconnecting keeps your Postset account and its other sign-in methods.</p>
      {keys === 0 && !summary.password.set && <p className="notice">Add a passkey or a password first, so you can still sign in.</p>}
      <div className="sec-dialog-actions"><button type="button" className="btn" onClick={() => setDialog(null)}>Cancel</button>
        <button type="button" className="btn btn-danger" disabled={keys === 0 && !summary.password.set || busy === 'unlink'} onClick={() => void run('unlink', async () => {
          await request('/api/auth/unlink-account', { providerId: 'google' }); setDialog(null);
        }, 'Google was disconnected.')}>Disconnect Google</button></div></div></Modal>}
    {dialog && typeof dialog === 'object' && <RenameDialog passkey={dialog.rename} close={() => setDialog(null)} done={() => { setDialog(null); refresh(); }} />}
  </>;
}

function Form({ submit, children, label, danger }: { submit: (data: FormData) => Promise<void>; children: ReactNode; label: string; danger?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true); setError('');
    try { await submit(new FormData(event.currentTarget)); } catch (reason) { setError(fail(reason, 'That didn’t work. Try again.')); } finally { setBusy(false); }
  }
  return <form className="sec-dialog" onSubmit={send}>{children}{error && <p className="error" role="alert">{error}</p>}
    <div className="sec-dialog-actions"><button className={`btn ${danger ? 'btn-danger' : 'btn-dark'}`} disabled={busy}>{busy ? 'Please wait…' : label}</button></div></form>;
}

function PasswordDialog({ hasPassword, close, done }: { hasPassword: boolean; close: () => void; done: (message: string) => void }) {
  return <Modal title={hasPassword ? 'Change password' : 'Add a password'} onClose={close}>
    <Form label={hasPassword ? 'Update password' : 'Add password'} submit={async data => {
      if (data.get('new') !== data.get('confirm')) throw new Error('The new passwords don’t match.');
      if (hasPassword) {
        await request('/api/auth/change-password', { currentPassword: data.get('current'), newPassword: data.get('new'), revokeOtherSessions: true });
        done('Password updated. Other devices were signed out.');
      } else {
        await request('/api/v1/security/password', { newPassword: data.get('new') });
        done('Password added.');
      }
    }}>
      {hasPassword && <label className="field">Current password<input className="input" name="current" type="password" autoComplete="current-password" required maxLength={128} /></label>}
      <label className="field">New password<input className="input" name="new" type="password" autoComplete="new-password" required minLength={12} maxLength={128} /></label>
      <label className="field">Repeat new password<input className="input" name="confirm" type="password" autoComplete="new-password" required minLength={12} maxLength={128} /></label>
      <p className="muted small">At least 12 characters.{hasPassword && ' Other devices will be signed out.'}{' '}<a href="/forgot-password">Forgot your password?</a></p>
    </Form>
  </Modal>;
}

function CodeList({ codes }: { codes: string[] }) {
  const [copied, setCopied] = useState(false);
  return <>
    <ol className="sec-codes">{codes.map(code => <li key={code}>{code}</li>)}</ol>
    <div className="sec-dialog-actions start">
      <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(codes.join('\n')).then(() => setCopied(true))}>{copied ? 'Copied' : 'Copy codes'}</button>
      <a className="btn" download="postset-backup-codes.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(codes.join('\n'))}`}>Download</a></div>
  </>;
}

function TwoFactorSetup({ hasPassword, close }: { hasPassword: boolean; close: () => void }) {
  const [setup, setSetup] = useState<{ totpURI: string; backupCodes: string[] }>();
  const [finished, setFinished] = useState(false);
  const secret = setup && new URL(setup.totpURI).searchParams.get('secret');
  return <Modal title="Set up an authenticator app" onClose={close}>
    {!setup ? <Form key="password" label="Continue" submit={async data => {
      setSetup(await request('/api/auth/two-factor/enable', hasPassword ? { password: data.get('password') } : {}));
    }}>
      <p>Use an app like 1Password, Google Authenticator or Authy. Postset will ask for a code after you sign in with your password.</p>
      {hasPassword && <label className="field">Your password<input className="input" name="password" type="password" autoComplete="current-password" required maxLength={128} autoFocus /></label>}
    </Form> : !finished ? <Form key="verify" label="Turn on two-factor" submit={async data => {
      await request('/api/auth/two-factor/verify-totp', { code: String(data.get('code')).replace(/\s/g, '') });
      setFinished(true);
    }}>
      <div className="sec-qr"><span dangerouslySetInnerHTML={{ __html: renderSVG(setup.totpURI, { border: 1 }) }} />
        <div><p>Scan this code with your authenticator app, then enter the 6-digit code it shows.</p>
          {secret && <p className="muted small">Can’t scan? Enter this key: <code className="sec-secret">{secret.match(/.{1,4}/g)!.join(' ')}</code></p>}</div></div>
      <label className="field">Code from the app<input className="input" name="code" inputMode="numeric" autoComplete="one-time-code" required pattern="\d{3}\s?\d{3}" maxLength={7} autoFocus /></label>
    </Form> : <div className="sec-dialog">
      <p><b>Two-factor is on.</b> Save these backup codes somewhere safe. Each one works once if you lose your phone.</p>
      <CodeList codes={setup.backupCodes} />
      <div className="sec-dialog-actions"><button type="button" className="btn btn-dark" onClick={close}>Done</button></div></div>}
  </Modal>;
}

function BackupCodes({ hasPassword, close }: { hasPassword: boolean; close: () => void }) {
  const [codes, setCodes] = useState<string[]>();
  const [turningOff, setTurningOff] = useState(false);
  const [renewing, setRenewing] = useState(false);
  const load = async (password?: FormDataEntryValue | null) => setCodes((await request<{ codes: string[] }>('/api/v1/security/backup-codes', password ? { password } : {})).codes);
  useEffect(() => { if (!hasPassword) void load().catch(() => undefined); }, [hasPassword]);
  return <Modal title={turningOff ? 'Turn off two-factor' : renewing ? 'Make new backup codes' : 'Backup codes'} onClose={close}>
    {renewing ? <Form key="renew" label="Make new codes" submit={async data => {
      const result = await request<{ backupCodes: string[] }>('/api/auth/two-factor/generate-backup-codes', hasPassword ? { password: data.get('password') } : {});
      setCodes(result.backupCodes); setRenewing(false);
    }}>
      <p>Your current backup codes will stop working.</p>
      {hasPassword && <label className="field">Your password<input className="input" name="password" type="password" autoComplete="current-password" required maxLength={128} autoFocus /></label>}
    </Form> : turningOff ? <Form key="off" label="Turn off two-factor" danger submit={async data => {
      await request('/api/auth/two-factor/disable', hasPassword ? { password: data.get('password') } : {}); close();
    }}>
      <p>Postset will stop asking for a code after your password. Your backup codes stop working.</p>
      {hasPassword && <label className="field">Your password<input className="input" name="password" type="password" autoComplete="current-password" required maxLength={128} autoFocus /></label>}
    </Form> : !codes ? (hasPassword ? <Form key="show" label="Show codes" submit={async data => { await load(data.get('password')); }}>
      <p>Enter your password to see your backup codes.</p>
      <label className="field">Your password<input className="input" name="password" type="password" autoComplete="current-password" required maxLength={128} autoFocus /></label>
    </Form> : <div className="sec-dialog"><p>Loading…</p></div>) : <div className="sec-dialog">
      <p>{codes.length ? `${codes.length} of 10 codes left. Each one works once.` : 'You’ve used all your backup codes. Make new ones below.'}</p>
      {codes.length > 0 && <CodeList codes={codes} />}
      <div className="sec-dialog-actions">
        <button type="button" className="btn btn-danger-outline" onClick={() => setTurningOff(true)}>Turn off two-factor</button>
        <span className="page-spacer" />
        <button type="button" className="btn" onClick={() => setRenewing(true)}>Make new codes</button>
        <button type="button" className="btn btn-dark" onClick={close}>Done</button></div></div>}
  </Modal>;
}

function RenameDialog({ passkey, close, done }: { passkey: Summary['passkeys'][number]; close: () => void; done: () => void }) {
  return <Modal title="Rename passkey" onClose={close}>
    <Form label="Save" submit={async data => { await request('/api/auth/passkey/update-passkey', { id: passkey.id, name: String(data.get('name')).trim() }); done(); }}>
      <label className="field">Name<input className="input" name="name" required maxLength={60} defaultValue={passkey.name} autoFocus /></label>
    </Form>
  </Modal>;
}
