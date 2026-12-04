import { Check, ChevronRight, CircleCheck, Plug, Users, Workflow } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { request, type Identity, type PublicConfig } from '../client.ts';

export function Logo() {
  return <span className="wordmark" role="img" aria-label="Postset">po<span className="logodot">s</span>tset</span>;
}

const cards = [
  { cls: 'one visual', label: 'INSTAGRAM · FRI 10:00', title: 'The week in photos', color: '#ffd9df' },
  { cls: 'two', label: 'MONDAY · 09:00', title: 'A new week of ideas' },
  { cls: 'three chip', label: '', title: 'Published to 2 accounts' },
  { cls: 'four', label: 'THIS WEEK', title: '24  25  26  27  28' },
  { cls: 'five', label: 'POST IMPRESSIONS', title: '42.8k  ↗', color: '#ffe1d1' },
  { cls: 'six visual', label: 'LINKEDIN · TUE 12:30', title: 'Meet the team', color: '#dddafa' },
  { cls: 'seven', label: 'WAITING FOR APPROVAL', title: 'Product announcement' },
  { cls: 'eight', label: 'THURSDAY · 10:00', title: 'A look behind the scenes' },
  { cls: 'nine', label: 'NEW FOLLOWERS', title: '+528  ↗' },
  { cls: 'ten', label: 'INBOX', title: 'When is the next release?' },
  { cls: 'eleven', label: 'TEAM', title: 'AM    JL    RN' },
  { cls: 'twelve visual', label: 'SATURDAY · 10:00', title: 'Thanks for being here', color: '#cef7ed' },
  { cls: 'thirteen', label: 'SCHEDULED', title: 'Ready for Friday' },
  { cls: 'fourteen visual', label: 'FRIDAY · 08:00', title: 'A fresh start', color: '#ffe7a4' },
];

function Canvas({ children, step, collage = false }: { children: ReactNode; step?: number; collage?: boolean }) {
  return <main className={collage ? 'auth-canvas collage' : 'auth-canvas'}>
    {collage && <div className="collage-items" aria-hidden="true">
      {cards.map(card => <div className={`float-card ${card.cls}`} key={card.cls}>
        {card.color && <div className="float-image" style={{ backgroundColor: card.color }} />}
        <div className="float-body">{card.cls.includes('chip') ? <CircleCheck size={16} /> : <small>{card.label}</small>}<strong>{card.title}</strong></div>
      </div>)}
    </div>}
    {step && <header className="onboard-header"><Logo /><span>Step {step} of 3 <i className="steps" aria-hidden="true">{[1, 2, 3].map(n => <b className={n === step ? 'current' : n < step ? 'complete' : ''} key={n} />)}</i></span></header>}
    <div className="auth-container">
      {collage && <Logo />}
      <section className={collage ? 'auth-card' : 'auth-card wizard'}>{children}</section>
    </div>
  </main>;
}

function Field({ label, type = 'text', name, autoComplete, placeholder, initial, minLength }: {
  label: string; type?: string; name: string; autoComplete?: string; placeholder?: string; initial?: string; minLength?: number;
}) {
  return <label className="field">{label}
    <input required name={name} type={type} autoComplete={autoComplete} placeholder={placeholder} defaultValue={initial} minLength={minLength} />
  </label>;
}

export function AuthView({ config, path, continueTo }: { config: PublicConfig; path: string; continueTo?: string }) {
  const signup = path === '/signup';
  const reset = path === '/reset-password';
  const recover = path === '/forgot-password';
  const verify = path === '/verify-email';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const email = sessionStorage.getItem('postset.verifyEmail') ?? '';
  const token = sessionStorage.getItem('postset.resetToken') ?? '';
  const invitation = sessionStorage.getItem('postset.invitation');
  const bootstrapping = sessionStorage.getItem('postset.bootstrap');
  const title = signup ? 'Create your account' : verify ? 'Check your email' : reset ? 'Choose a new password' : recover ? 'Reset your password' : 'Welcome back';
  const detail = signup ? 'Get your workspace ready to publish.' : verify ? 'Enter the verification code sent to your email.' : reset ? 'Use at least 12 characters for your new password.' : recover ? 'We’ll send a reset link to your verified email.' : 'Sign in to your workspace.';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget).entries());
    setBusy(true);
    setError('');
    try {
      if (verify) {
        await request('/api/auth/email-otp/verify-email', { email: data.email, otp: data.otp });
        sessionStorage.removeItem('postset.verifyEmail');
        location.assign('/login');
      } else if (recover) {
        await request('/api/auth/request-password-reset', { email: data.email, redirectTo: `${location.origin}/reset-password` });
        setSent(true);
      } else if (reset) {
        if (!token) throw new Error('Open the one-time reset link to continue.');
        if (config.emailVerification) {
          await request('/api/auth/reset-password', { token, newPassword: data.password });
        } else {
          await request('/api/v1/maintenance/reset', { token, password: data.password });
        }
        sessionStorage.removeItem('postset.resetToken');
        location.assign('/login');
      } else {
        const route = signup ? 'sign-up' : 'sign-in';
        await request(`/api/auth/${route}/email`, data);
        if (signup && config.emailVerification) {
          sessionStorage.setItem('postset.verifyEmail', String(data.email));
          location.assign('/verify-email');
        } else {
          location.assign(continueTo ?? (invitation ? '/invitation' : '/'));
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  return <Canvas collage>
    <div className="auth-heading"><h1>{title}</h1><p>{detail}</p></div>
    {signup && config.mode === 'self-hosted' && !bootstrapping && !invitation && <p className="notice">Use the setup link or invitation from your Postset operator to join a workspace.</p>}
    {sent ? <p role="status" className="notice">If an eligible account exists, we’ll email a reset link.</p>
      : recover && !config.emailVerification ? <p className="notice">Ask your Postset operator to issue a one-time reset link.</p>
      : <form onSubmit={submit} className="fields">
        {signup && <Field label="Full name" name="name" autoComplete="name" placeholder="Your name" />}
        {!reset && <Field label="Email" name="email" type="email" autoComplete="email" placeholder="you@company.com" initial={email} />}
        {verify ? <Field label="Verification code" name="otp" autoComplete="one-time-code" placeholder="000000" />
          : !recover && <Field label="Password" name="password" type="password" autoComplete={signup || reset ? 'new-password' : 'current-password'} minLength={signup || reset ? 12 : undefined} />}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary full" disabled={busy}>{busy ? 'Please wait…' : signup ? 'Create account' : verify ? 'Verify email' : reset ? 'Save password' : recover ? 'Send reset link' : 'Sign in'}</button>
      </form>}
    {!verify && !reset && !signup && !recover && <p className="auth-foot"><a href="/forgot-password">Forgot your password?</a></p>}
    <p className="auth-foot">{path === '/login' ? <>New to Postset? <a href="/signup">Create an account</a></> : <a href="/login">Back to sign in</a>}</p>
  </Canvas>;
}

export function Onboarding({ identity, onComplete }: { identity: Identity; onComplete: () => void }) {
  const [step, setStep] = useState(1);
  const [name, setName] = useState(identity.user.name);
  const [workspace, setWorkspace] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const invitation = sessionStorage.getItem('postset.invitation');

  async function complete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (step === 1 && !invitation) { setStep(2); return; }
    setBusy(true);
    setProblem('');
    try {
      if (invitation) {
        await request('/api/v1/invitations/accept', { token: invitation });
        sessionStorage.removeItem('postset.invitation');
        onComplete();
        return;
      }
      if (name.trim() !== identity.user.name) await request('/api/auth/update-user', { name: name.trim() });
      const result = await request<{ workspace: { id: string } }>('/api/v1/onboarding', {
        name: workspace, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        bootstrapToken: sessionStorage.getItem('postset.bootstrap') ?? undefined,
      });
      localStorage.setItem('postset.workspace', result.workspace.id);
      sessionStorage.removeItem('postset.bootstrap');
      setStep(3);
    } catch (reason) {
      setProblem(reason instanceof Error ? reason.message : 'Could not finish setup.');
    } finally {
      setBusy(false);
    }
  }

  return <Canvas step={invitation ? undefined : step}>
    {step === 3 ? <>
      <h1>Your workspace is ready</h1><p>Open your workspace to manage accounts and team access.</p>
      <div className="wizard-options"><div><Plug size={18} /><span>Social accounts</span></div><div><Users size={18} /><span>Team members</span></div></div>
      <button className="primary full" onClick={onComplete}>Open workspace <ChevronRight size={17} /></button>
    </> : <form onSubmit={complete} className="fields">
      <div><h1>{invitation ? 'Accept your invitation' : step === 1 ? 'What should we call you?' : 'Create your workspace'}</h1>
        <p>{invitation ? `You’re signed in as ${identity.user.email}.` : step === 1 ? 'Your teammates will see this name.' : 'A workspace holds your accounts, posts and team. You can add more later.'}</p></div>
      {!invitation && (step === 1
        ? <label className="field">Full name <input required value={name} onChange={event => setName(event.target.value)} autoComplete="name" maxLength={100} /></label>
        : <label className="field">Workspace name <input required value={workspace} onChange={event => setWorkspace(event.target.value)} placeholder="Your studio" maxLength={100} /></label>)}
      {problem && <p className="error" role="alert">{problem}</p>}
      <div className="form-actions">
        {step === 2 && <button type="button" className="secondary" onClick={() => setStep(1)}>Back</button>}
        <button className="primary" disabled={busy}>{busy ? 'Please wait…' : invitation ? 'Join workspace' : 'Continue'}</button>
      </div>
    </form>}
  </Canvas>;
}

export const setupIcons = [Check, Plug, Users, Workflow];
