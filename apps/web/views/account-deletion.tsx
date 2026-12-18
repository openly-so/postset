import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Trash2, UserX, X } from 'lucide-react';
import { request, RequestError } from '../client.ts';
import { Modal } from './dashboard.tsx';

type Preview = { scope: 'none' | 'sole' | 'shared'; blocked: boolean };
type Failure = { message: string; action?: 'sign-in' | 'members' };

const blocked = 'Make another member an Admin before deleting your account.';

async function signOutTo(path: string) {
  await request('/api/auth/sign-out', {}).catch(() => undefined);
  location.assign(path);
}

/** The danger panel at the end of Profile. */
export function DeleteAccountPanel({ email, cloud, openMembers }: { email: string; cloud: boolean; openMembers: () => void }) {
  const [open, setOpen] = useState(false);
  return <section className="panel danger account-delete">
    <div className="panel-head"><div><h3>Delete account</h3><span>Permanently delete your account and personal data. This can’t be undone.</span></div>
      <button type="button" className="btn btn-danger-outline" onClick={() => setOpen(true)}>Delete account…</button></div>
    {open && <DeleteAccountDialog email={email} cloud={cloud} close={() => setOpen(false)} openMembers={() => { setOpen(false); openMembers(); }} />}
  </section>;
}

function DeleteAccountDialog({ email, cloud, close, openMembers }: { email: string; cloud: boolean; close: () => void; openMembers: () => void }) {
  const [preview, setPreview] = useState<Preview>();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  const field = useRef<HTMLInputElement>(null);
  // Runs after the dialog opens, which would otherwise focus its close button.
  useEffect(() => { field.current?.focus(); }, []);
  useEffect(() => {
    let current = true;
    request<Preview>('/api/v1/me/deletion').then(value => {
      if (!current) return;
      setPreview(value);
      if (value.blocked) setFailure({ message: blocked, action: 'members' });
    }).catch(reason => { if (current) setFailure({ message: reason instanceof Error ? reason.message : 'Could not load your account.' }); });
    return () => { current = false; };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setFailure(undefined);
    try {
      await request('/api/v1/me/delete', { email: typed.trim() });
      sessionStorage.setItem('postset.notice', 'Your account was deleted.');
      localStorage.removeItem('postset.workspace');
      location.assign('/login');
    } catch (reason) {
      const status = reason instanceof RequestError ? reason.status : 0;
      const message = reason instanceof Error ? reason.message : 'Your account could not be deleted.';
      setFailure({ message, action: status === 403 ? 'sign-in' : status === 409 && reason instanceof RequestError && reason.code === 'sole_admin' ? 'members' : undefined });
      setBusy(false);
    }
  }

  const ready = !!preview && !preview.blocked && typed.trim().toLowerCase() === email.toLowerCase();
  const dismiss = () => { if (!busy) close(); };
  return <Modal onClose={dismiss} dismissOnBackdrop className="iv-modal lc-modal">
    <header className="iv-head lc-head"><span className="lc-icon danger"><UserX size={17} /></span>
      <div><h2 id="modal-heading">Delete your account?</h2>
        <p>Your account and personal data are deleted right away. This can’t be undone.</p></div>
      <button type="button" className="sq-btn" aria-label="Close dialog" onClick={dismiss}><X size={16} /></button></header>
    <form onSubmit={submit}>
      <div className="lc-body">
        <div className="lc-impact"><b className="lc-label">What happens</b>
          {preview ? <ul className="account-delete-impact">
            <li><span>Your name, email, photo, sign-in methods, sessions and preferences are deleted.</span></li>
            {preview.scope === 'sole' && <li><span>You’re the only member of your organization, so all its workspaces, posts, media and connected accounts are deleted
              {cloud ? ' and your subscription is canceled' : ''}.</span></li>}
            {preview.scope === 'shared' && <li><span>You leave your organization. Your team keeps its workspaces, posts and connected accounts.</span></li>}
          </ul> : <p role="status">Checking your organization…</p>}</div>
        <label className="iv-field"><span>Type <b>{email}</b> to confirm</span>
          <input ref={field} className="input" type="email" required maxLength={320} value={typed} onChange={event => setTyped(event.target.value)}
            autoComplete="off" spellCheck={false} disabled={preview?.blocked} /></label>
        {failure && <div className="error account-delete-error" role="alert"><span>{failure.message}</span>
          {failure.action === 'sign-in' && <button type="button" className="btn btn-sm" onClick={() => void signOutTo('/login')}>Sign in again</button>}
          {failure.action === 'members' && <button type="button" className="btn btn-sm" onClick={openMembers}>Go to Members</button>}</div>}
      </div>
      <footer className="iv-foot"><span className="page-spacer" />
        <button type="button" className="btn btn-lg" onClick={dismiss} disabled={busy}>Cancel</button>
        <button className="btn btn-lg btn-danger" disabled={busy || !ready}><Trash2 size={15} />{busy ? 'Deleting…' : 'Delete account'}</button></footer>
    </form>
  </Modal>;
}
