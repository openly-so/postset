import { Bot, Camera, ChevronLeft, Eye, Fingerprint, KeyRound, Mail, PenLine, Plus, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { request, type Identity, type PublicConfig } from '../client.ts';
import { passkeysSupported, signInWithPasskey } from '../passkey.ts';
import { Avatar, NetworkDot, WorkspaceMark, squareImage } from '../ui.tsx';
import { useAccounts } from './social.tsx';
// A fixed decorative collage of product cards. Static markup without scripts, links or event attributes.
import collage from '../auth-collage.html?raw';

export function Logo() {
  return <img className="wordmark" src="/postset-logo-light.svg" width="480" height="119" alt="Postset" />;
}

const failure = (reason: unknown, fallback = 'Something went wrong.') => reason instanceof Error ? reason.message : fallback;

function Backdrop() {
  return <><div className="au-grid" aria-hidden="true" /><div className="au-grain" aria-hidden="true" /></>;
}

/** Sign-in and sign-up: a centered card over the product collage. */
function AuthCanvas({ children }: { children: ReactNode }) {
  return <main className="au-canvas">
    <Backdrop />
    <div className="au-collage" aria-hidden="true" dangerouslySetInnerHTML={{ __html: collage }} />
    <div className="au-veil" aria-hidden="true" />
    <div className="au-center"><Logo /><section className="au-card">{children}</section></div>
  </main>;
}

/** Onboarding and invitations: the logo top-left and a frosted card. */
function SetupCanvas({ children, step, size }: { children: ReactNode; step?: number; size?: 'wide' | 'invite' }) {
  return <main className="au-canvas setup">
    <Backdrop />
    <header className="au-top"><Logo />
      {step && <span className="au-steps">Step {step} of 3<i aria-hidden="true">{[1, 2, 3].map(n => <b key={n} className={n === step ? 'now' : n < step ? 'done' : ''} />)}</i></span>}</header>
    <div className="au-middle"><section className={`au-card frosted ${size ?? ''}`}>{children}</section></div>
  </main>;
}

function Divider({ children }: { children: ReactNode }) {
  return <div className="au-divider"><span />{children}<span /></div>;
}

function CodeInput({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(true);
  useEffect(() => { input.current?.focus(); }, []);
  return <label className="au-code" onClick={() => input.current?.focus()}>
    <span className="sr-only">Verification code</span>
    <input ref={input} value={value} disabled={disabled} inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="\d{6}" required
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onChange={event => onChange(event.target.value.replace(/\D/g, '').slice(0, 6))} />
    {Array.from({ length: 6 }, (_, index) => {
      const active = focused && index === Math.min(value.length, 5) && value.length < 6;
      return <span aria-hidden="true" key={index} className={active ? 'active' : ''}>{value[index] ?? (active ? <i /> : '')}</span>;
    })}
  </label>;
}

function useCountdown(seconds: number) {
  const [left, setLeft] = useState(seconds);
  useEffect(() => {
    if (left <= 0) return;
    const timer = window.setTimeout(() => setLeft(value => value - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [left]);
  return [left, () => setLeft(seconds)] as const;
}

function CodeStep({ email, signup, back, done }: { email: string; signup: boolean; back: () => void; done: () => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [left, restart] = useCountdown(60);
  async function verify(event?: FormEvent, entered = code) {
    event?.preventDefault();
    if (busy) return;
    if (entered.length !== 6) { setError('Enter the 6-digit code from the email.'); return; }
    setBusy(true); setError('');
    try { await request('/api/auth/sign-in/email-otp', { email, otp: entered }); done(); }
    catch (reason) { setError(failure(reason, 'That code didn’t work.')); setBusy(false); }
  }
  async function resend() {
    setError('');
    try { await request('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' }); restart(); setCode(''); }
    catch (reason) { setError(failure(reason)); }
  }
  return <form className="au-form" onSubmit={verify}>
    <button type="button" className="au-back" onClick={back}><ChevronLeft size={15} />Back</button>
    <div className="au-heading icon"><span className="au-icon"><Mail size={20} /></span>
      <h1>Check your email</h1><p>We sent a 6-digit code to<br /><b>{email}</b></p></div>
    <CodeInput value={code} disabled={busy} onChange={value => { setCode(value); if (value.length === 6) void verify(undefined, value); }} />
    {error && <p className="error" role="alert">{error}</p>}
    <button className="au-btn dark" disabled={busy}>{busy ? 'Checking…' : signup ? 'Verify and continue' : 'Verify and sign in'}</button>
    <div className="au-row">{left > 0 ? <span>Resend code in <b>{Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}</b></span>
      : <button type="button" className="au-link" onClick={() => void resend()}>Resend code</button>}
      <button type="button" className="au-link" onClick={back}>Use another email</button></div>
  </form>;
}

function TwoFactorStep({ back, done }: { back: () => void; done: () => void }) {
  const [code, setCode] = useState('');
  const [backup, setBackup] = useState(false);
  const [trust, setTrust] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function verify(event?: FormEvent, entered = code) {
    event?.preventDefault();
    if (busy) return;
    setBusy(true); setError('');
    try {
      await request(backup ? '/api/auth/two-factor/verify-backup-code' : '/api/auth/two-factor/verify-totp', { code: entered.trim(), trustDevice: trust });
      done();
    } catch (reason) { setError(failure(reason, 'That code didn’t work.')); setBusy(false); }
  }
  return <form className="au-form" onSubmit={verify}>
    <button type="button" className="au-back" onClick={back}><ChevronLeft size={15} />Back</button>
    <div className="au-heading icon"><span className="au-icon"><KeyRound size={20} /></span>
      <h1>Two-factor check</h1><p>{backup ? 'Enter one of the backup codes you saved.' : 'Enter the 6-digit code from your authenticator app.'}</p></div>
    {backup ? <label className="au-field"><span>Backup code</span>
      <input value={code} autoFocus required autoComplete="one-time-code" maxLength={32} onChange={event => setCode(event.target.value)} /></label>
      : <CodeInput value={code} disabled={busy} onChange={value => { setCode(value); if (value.length === 6) void verify(undefined, value); }} />}
    <label className="au-check"><input type="checkbox" checked={trust} onChange={event => setTrust(event.target.checked)} />Trust this device for 30 days</label>
    {error && <p className="error" role="alert">{error}</p>}
    <button className="au-btn dark" disabled={busy}>{busy ? 'Checking…' : 'Verify and sign in'}</button>
    <div className="au-row"><button type="button" className="au-link" onClick={() => { setBackup(!backup); setCode(''); setError(''); }}>
      {backup ? 'Use your authenticator app' : 'Use a backup code'}</button></div>
  </form>;
}

function GoogleButton({ label, continueTo }: { label: string; continueTo: string }) {
  const [busy, setBusy] = useState(false);
  return <button type="button" className="au-btn" disabled={busy} onClick={async () => {
    setBusy(true);
    try {
      const result = await request<{ url?: string }>('/api/auth/sign-in/social', { provider: 'google', callbackURL: continueTo, errorCallbackURL: '/login' });
      if (result.url) location.assign(result.url);
    } catch { setBusy(false); }
  }}><span className="au-g">G</span>{label}</button>;
}

export function AuthView({ config, path, continueTo }: { config: PublicConfig; path: string; continueTo?: string }) {
  const signup = path === '/signup';
  const reset = path === '/reset-password';
  const recover = path === '/forgot-password';
  const invitation = sessionStorage.getItem('postset.invitation');
  const bootstrapping = sessionStorage.getItem('postset.bootstrap');
  const next = continueTo ?? (invitation ? '/invitation' : '/');
  const otp = config.emailVerification;
  const [email, setEmail] = useState(sessionStorage.getItem('postset.verifyEmail') ?? '');
  const [stage, setStage] = useState<'email' | 'code' | 'password' | 'two-factor'>(path === '/verify-email' && email ? 'code' : 'email');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const [notice] = useState(() => sessionStorage.getItem('postset.notice'));
  useEffect(() => { sessionStorage.removeItem('postset.notice'); }, []);

  async function run(action: () => Promise<void>) {
    setBusy(true); setError('');
    try { await action(); } catch (reason) { setError(failure(reason)); } finally { setBusy(false); }
  }
  function submitEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get('email') ?? '').trim();
    setEmail(value);
    if (!otp) { setStage('password'); return; }
    void run(async () => {
      await request('/api/auth/email-otp/send-verification-otp', { email: value, type: 'sign-in' });
      setStage('code');
    });
  }
  function submitPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget).entries());
    void run(async () => {
      if (signup) await request('/api/auth/sign-up/email', { email, name: String(data.name).trim(), password: data.password });
      else {
        const result = await request<{ twoFactorRedirect?: boolean }>('/api/auth/sign-in/email', { email, password: data.password });
        if (result?.twoFactorRedirect) { setStage('two-factor'); return; }
      }
      location.assign(next);
    });
  }

  if (recover || reset) return <AuthCanvas><RecoveryForm config={config} reset={reset} sent={sent} setSent={setSent} /></AuthCanvas>;
  if (stage === 'code') return <AuthCanvas><CodeStep email={email} signup={signup} back={() => { setStage('email'); sessionStorage.removeItem('postset.verifyEmail'); }}
    done={() => { sessionStorage.removeItem('postset.verifyEmail'); location.assign(next); }} /></AuthCanvas>;

  if (stage === 'two-factor') return <AuthCanvas><TwoFactorStep back={() => setStage('password')} done={() => location.assign(next)} /></AuthCanvas>;

  const closed = signup && config.mode === 'self-hosted' && !bootstrapping && !invitation;
  return <AuthCanvas>
    {stage === 'password' && <button type="button" className="au-back" onClick={() => setStage('email')}><ChevronLeft size={15} />Back</button>}
    <div className="au-heading"><h1>{signup ? 'Create your account' : 'Welcome back'}</h1>
      <p>{signup ? 'Your team and your agents, in one calendar.' : stage === 'password' ? <>Signing in as <b>{email}</b></> : 'Sign in to your workspace.'}</p></div>
    {notice && stage === 'email' && <p className="notice" role="status">{notice}</p>}
    {closed && <p className="notice">Open the setup link or invitation from your Postset operator to join a workspace.</p>}
    {stage === 'email' ? <>
      {!signup && passkeysSupported() && <button type="button" className="au-btn dark" disabled={busy}
        onClick={() => void run(async () => { await signInWithPasskey(); location.assign(next); })}><Fingerprint size={17} />Sign in with passkey</button>}
      {config.google && <GoogleButton label={signup ? 'Sign up with Google' : 'Continue with Google'} continueTo={next} />}
      {(config.google || !signup) && <Divider>or with email</Divider>}
      <form className="au-form" onSubmit={submitEmail}>
        <label className="au-field"><span>{signup ? 'Work email' : 'Email'}</span>
          <input name="email" type="email" required autoComplete={signup ? 'email' : 'username webauthn'} placeholder="you@company.com" defaultValue={email} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className={signup ? 'au-btn dark' : 'au-btn'} disabled={busy}>{busy ? 'Sending code…' : signup ? 'Continue' : 'Continue with email'}</button>
      </form>
    </> : <form className="au-form" onSubmit={submitPassword}>
      {signup && <label className="au-field"><span>Full name</span><input name="name" required autoComplete="name" maxLength={100} placeholder="Alex Morgan" /></label>}
      <label className="au-field"><span>Password{!signup && <a href="/forgot-password">Forgot password?</a>}</span>
        <input name="password" type="password" required autoFocus autoComplete={signup ? 'new-password' : 'current-password'} minLength={signup ? 12 : undefined} /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="au-btn dark" disabled={busy}>{busy ? 'Please wait…' : signup ? 'Create account' : 'Sign in'}</button>
    </form>}
    {signup && config.legal && <p className="au-fine">By continuing you agree to the <a href={config.legal.terms} target="_blank" rel="noreferrer">Terms</a> and <a href={config.legal.privacy} target="_blank" rel="noreferrer">Privacy Policy</a>.</p>}
    <p className="au-foot">{signup ? <>Already have an account? <a href="/login">Sign in</a></> : <>New to Postset? <a href="/signup">Create an account</a></>}</p>
  </AuthCanvas>;
}

function RecoveryForm({ config, reset, sent, setSent }: { config: PublicConfig; reset: boolean; sent: boolean; setSent: (value: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const token = sessionStorage.getItem('postset.resetToken') ?? '';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget).entries());
    setBusy(true); setError('');
    try {
      if (!reset) {
        await request('/api/auth/request-password-reset', { email: data.email, redirectTo: `${location.origin}/reset-password` });
        setSent(true);
      } else {
        if (!token) throw new Error('Open the one-time reset link to continue.');
        if (config.emailVerification) await request('/api/auth/reset-password', { token, newPassword: data.password });
        else await request('/api/v1/maintenance/reset', { token, password: data.password });
        sessionStorage.removeItem('postset.resetToken');
        location.assign('/login');
      }
    } catch (reason) { setError(failure(reason)); } finally { setBusy(false); }
  }
  return <>
    <a className="au-back" href="/login"><ChevronLeft size={15} />Back to sign in</a>
    <div className="au-heading"><h1>{reset ? 'Choose a new password' : 'Reset your password'}</h1>
      <p>{reset ? 'Use at least 12 characters.' : 'We’ll email a reset link to your verified address.'}</p></div>
    {sent ? <p role="status" className="notice">If an eligible account exists, we’ll email a reset link.</p>
      : !reset && !config.emailVerification ? <p className="notice">Ask your Postset operator to issue a one-time reset link.</p>
      : <form className="au-form" onSubmit={submit}>
        {reset ? <label className="au-field"><span>New password</span><input name="password" type="password" required minLength={12} autoComplete="new-password" /></label>
          : <label className="au-field"><span>Email</span><input name="email" type="email" required autoComplete="email" placeholder="you@company.com" /></label>}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="au-btn dark" disabled={busy}>{busy ? 'Please wait…' : reset ? 'Save password' : 'Send reset link'}</button>
      </form>}
  </>;
}

function PhotoPicker({ label, image, round, onPick }: { label: string; image?: string | null; round?: boolean; onPick: (data: string | null) => void }) {
  const file = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState('');
  return <div className="au-photo">
    <button type="button" className={round ? 'au-drop round' : 'au-drop'} onClick={() => file.current?.click()} aria-label={`Upload ${label.toLowerCase()}`}>
      {image ? <img src={image} alt="" /> : <Camera size={18} />}</button>
    <span className="au-photo-text"><b>{label}</b>
      <span><button type="button" className="au-mini" onClick={() => file.current?.click()}>{image ? 'Replace' : 'Upload'}</button>
        {image ? <button type="button" className="au-link quiet" onClick={() => onPick(null)}>Remove</button> : <small>Optional · PNG or JPG</small>}</span>
      {problem && <small className="error">{problem}</small>}</span>
    <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={async event => {
      const chosen = event.target.files?.[0];
      event.target.value = '';
      if (!chosen) return;
      try { setProblem(''); onPick(await squareImage(chosen)); } catch { setProblem('Choose a PNG or JPG image.'); }
    }} />
  </div>;
}

const roles = {
  supervisor: [ShieldCheck, 'Approve and schedule posts, and keep the calendar on track for the team.'],
  editor: [PenLine, 'Write posts and reply in the inbox.'],
  viewer: [Eye, 'See the calendar, posts and analytics without changing anything.'],
} as const;

type Preview = { email: string; role: keyof typeof roles; expiresAt: string; workspace: string; workspaceImage: string | null; requiresApproval: boolean; inviter: string; inviterImage: string | null; matches: boolean };

function InvitationCard({ token, identity, onComplete }: { token: string; identity: Identity; onComplete: () => void }) {
  const [preview, setPreview] = useState<Preview>();
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    request<{ invitation: Preview }>('/api/v1/invitations/preview', { token }).then(result => setPreview(result.invitation)).catch(reason => setProblem(failure(reason)));
  }, [token]);
  if (!preview) return <div className="au-heading center">{problem ? <><h1>Invitation unavailable</h1><p className="error" role="alert">{problem}</p>
    <button className="au-btn" onClick={() => { sessionStorage.removeItem('postset.invitation'); onComplete(); }}>Continue</button></> : <p role="status">Loading invitation…</p>}</div>;
  const [Icon, text] = roles[preview.role];
  const days = Math.max(0, Math.ceil((new Date(preview.expiresAt).getTime() - Date.now()) / 86_400_000));
  const role = preview.role[0].toUpperCase() + preview.role.slice(1);
  return <>
    <div className="au-pair"><WorkspaceMark name={preview.workspace} image={preview.workspaceImage} size={64} round={false} />
      <span><Avatar name={preview.inviter} size={44} plain image={preview.inviterImage ?? undefined} /></span></div>
    <div className="au-heading center"><h1>Join {preview.workspace} on Postset</h1><p><b>{preview.inviter}</b> invited you to plan and publish with the team.</p></div>
    <div className="au-box"><span className="au-box-icon"><Icon size={16} /></span>
      <span><b>You’ll join as {role}</b><small>{text}{preview.role === 'editor' && preview.requiresApproval ? ' A Supervisor approves before posts go out.' : ''}</small></span></div>
    {!preview.matches && <p className="error" role="alert">This invitation is for {preview.email}. You’re signed in as {identity.user.email}.</p>}
    {problem && <p className="error" role="alert">{problem}</p>}
    <button className="au-btn dark" disabled={busy || !preview.matches} onClick={async () => {
      setBusy(true); setProblem('');
      try {
        await request('/api/v1/invitations/accept', { token });
        sessionStorage.removeItem('postset.invitation');
        onComplete();
      } catch (reason) { setProblem(failure(reason)); setBusy(false); }
    }}>{busy ? 'Joining…' : 'Accept invitation'}</button>
    <p className="au-fine">Invitation for <b>{preview.email}</b> · expires {days <= 1 ? 'within a day' : `in ${days} days`}</p>
  </>;
}

const order = ['x', 'linkedin', 'instagram', 'threads', 'bluesky', 'facebook', 'youtube', 'tiktok', 'pinterest', 'google_business'];

function ConnectStep({ workspaceId, workspaceName, back, finish }: { workspaceId: string; workspaceName: string; back: () => void; finish: () => void }) {
  const load = useAccounts(workspaceId);
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  const [copied, setCopied] = useState(false);
  const [handle, setHandle] = useState<string | null>(null);
  const providers = [...(load?.result?.providers ?? [])].sort((a, b) => (order.indexOf(a.id) + 99) % 99 - (order.indexOf(b.id) + 99) % 99);
  const prompt = `Connect to Postset at ${location.origin}/mcp and set up ${workspaceName}`;
  async function connect(provider: string, body: Record<string, unknown> = { provider }) {
    setBusy(provider); setProblem('');
    try {
      const path = provider === 'bluesky' ? 'accounts/bluesky/connect' : 'accounts/connect';
      const response = await request<{ url: string }>(`/api/v1/workspaces/${workspaceId}/${path}`, body);
      location.assign(response.url);
    } catch (reason) { setProblem(failure(reason)); setBusy(''); }
  }
  return <>
    <div className="au-heading left"><h1>Connect your first account</h1><p>One is enough to start. You can add the rest anytime.</p></div>
    {load?.error && <p className="error" role="alert">{load.error}</p>}
    {providers.length ? <div className="au-networks">{providers.map(provider => <button type="button" key={provider.id} disabled={!!busy}
      onClick={() => provider.id === 'bluesky' ? setHandle('') : void connect(provider.id)}>
      <NetworkDot provider={provider.id} size={28} />{provider.label}<Plus size={15} /></button>)}</div>
      : load?.result && <p className="notice">No social networks are configured on this Postset server yet. Your operator can add them, or your agent can connect later.</p>}
    {handle !== null && <form className="au-inline" onSubmit={event => { event.preventDefault(); void connect('bluesky', { handle: handle.trim() || undefined }); }}>
      <input className="input" value={handle} onChange={event => setHandle(event.target.value)} placeholder="name.bsky.social (optional)" maxLength={253} autoFocus aria-label="Bluesky handle" />
      <button className="au-mini dark" disabled={!!busy}>Continue to Bluesky</button></form>}
    {problem && <p className="error" role="alert">{problem}</p>}
    <Divider>or</Divider>
    <div className="au-agent">
      <div><span className="au-agent-icon"><Bot size={17} /></span><span><b>Or let your agent set it up</b><small>Paste this into Claude, Cursor or any MCP client.</small></span></div>
      <div className="au-copy"><code>{prompt}</code><button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(prompt); setCopied(true); window.setTimeout(() => setCopied(false), 1600); } catch { setProblem('Copy the text manually.'); }
      }}>{copied ? 'Copied' : 'Copy'}</button></div>
    </div>
    <div className="au-actions"><button type="button" className="au-link quiet big" onClick={finish}>Skip for now</button><span />
      <button type="button" className="au-btn ghost" onClick={back}>Back</button>
      <button type="button" className="au-btn dark" onClick={finish}>Continue</button></div>
  </>;
}

export function Onboarding({ identity, onComplete }: { identity: Identity; onComplete: () => void }) {
  const invitation = sessionStorage.getItem('postset.invitation');
  const created = sessionStorage.getItem('postset.onboardingWorkspace');
  const [step, setStep] = useState(created ? 3 : invitation && identity.user.name.trim() ? 0 : 1);
  const [name, setName] = useState(identity.user.name);
  const [photo, setPhoto] = useState<string | null>(identity.user.image ?? null);
  const [workspace, setWorkspace] = useState('');
  const [logo, setLogo] = useState<string | null>(null);
  const [space, setSpace] = useState<{ id: string; name: string } | null>(created ? JSON.parse(created) : null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  async function saveProfile(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setProblem('');
    try {
      const patch: Record<string, string | null> = {};
      if (name.trim() !== identity.user.name) patch.name = name.trim();
      if (photo !== (identity.user.image ?? null)) patch.image = photo;
      if (Object.keys(patch).length) await request('/api/auth/update-user', patch);
      setStep(invitation ? 0 : 2);
    } catch (reason) { setProblem(failure(reason, 'Could not save your profile.')); } finally { setBusy(false); }
  }
  async function createWorkspace(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setProblem('');
    try {
      const result = await request<{ workspace: { id: string; name: string } }>('/api/v1/onboarding', {
        name: workspace.trim(), image: logo ?? undefined, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        bootstrapToken: sessionStorage.getItem('postset.bootstrap') ?? undefined,
      });
      localStorage.setItem('postset.workspace', result.workspace.id);
      sessionStorage.removeItem('postset.bootstrap');
      const value = { id: result.workspace.id, name: result.workspace.name };
      sessionStorage.setItem('postset.onboardingWorkspace', JSON.stringify(value));
      setSpace(value);
      setStep(3);
    } catch (reason) { setProblem(failure(reason, 'Could not create the workspace.')); } finally { setBusy(false); }
  }
  const finish = () => { sessionStorage.removeItem('postset.onboardingWorkspace'); onComplete(); };

  if (invitation && step === 0) return <SetupCanvas size="invite"><InvitationCard token={invitation} identity={identity} onComplete={finish} /></SetupCanvas>;
  if (step === 3 && space) return <SetupCanvas step={3} size="wide"><ConnectStep workspaceId={space.id} workspaceName={space.name} back={() => setStep(2)} finish={finish} /></SetupCanvas>;
  return <SetupCanvas step={invitation ? undefined : step}>
    {step === 1 ? <form className="au-form roomy" onSubmit={saveProfile}>
      <div className="au-heading left"><h1>What should we call you?</h1><p>This is how your team and your agents will see you.</p></div>
      <PhotoPicker label="Profile photo" image={photo} round onPick={setPhoto} />
      <label className="au-field"><span>Full name</span><input required value={name} onChange={event => setName(event.target.value)} autoComplete="name" maxLength={100} placeholder="Alex Morgan" autoFocus /></label>
      {problem && <p className="error" role="alert">{problem}</p>}
      <div className="au-actions"><span /><button className="au-btn dark" disabled={busy}>{busy ? 'Saving…' : 'Continue'}</button></div>
    </form> : <form className="au-form roomy" onSubmit={createWorkspace}>
      <div className="au-heading left"><h1>Create your workspace</h1><p>A workspace holds your accounts, posts and team. You can add more later.</p></div>
      <PhotoPicker label="Workspace logo" image={logo} onPick={setLogo} />
      <label className="au-field"><span>Workspace name</span><input required value={workspace} onChange={event => setWorkspace(event.target.value)} maxLength={100} placeholder="Acme Studio" autoFocus /></label>
      {problem && <p className="error" role="alert">{problem}</p>}
      <div className="au-actions"><span /><button type="button" className="au-btn ghost" onClick={() => setStep(1)}>Back</button>
        <button className="au-btn dark" disabled={busy}>{busy ? 'Creating…' : 'Continue'}</button></div>
    </form>}
  </SetupCanvas>;
}
