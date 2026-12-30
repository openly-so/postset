import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeftRight, Copy, Download, Info, Trash2, X } from 'lucide-react';
import { request, type Workspace } from '../client.ts';
import { CopyButton } from './access.tsx';
import { Modal } from './dashboard.tsx';
import { Reconciliation } from './x-chat.tsx';

type Impact = { posts: number; files: number; conversations: number; members: number; people: number; grants: number; agents: number; accounts: { id: string; label: string }[] };
type Transfer = { id: string; name: string; fromOrganizationId: string; toOrganizationId: string; expiresAt: string };
type Trash = { id: string; name: string; restoreBefore: string };
const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });

/** Delete and transfer confirmations. Both need the person's password, so a stolen session alone can't remove a workspace. */
export function LifecycleForm({ workspace, action, close, saved }: { workspace: Workspace; action: 'trash' | 'transfer'; close: () => void; saved: () => void }) {
  const [impact, setImpact] = useState<Impact>();
  const [hasPassword, setHasPassword] = useState<boolean>();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    request<Impact>(`/api/v1/workspaces/${workspace.id}/lifecycle`)
      .then(value => { if (current) setImpact(value); }).catch(reason => { if (current) setError(reason.message); });
    request<{ password: { set: boolean } }>('/api/v1/security').then(value => { if (current) setHasPassword(value.password.set); }).catch(() => {});
    return () => { current = false; };
  }, [workspace.id]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await request(`/api/v1/workspaces/${workspace.id}/${action}`, action === 'trash' ? { name, password } : { email: email.trim(), password });
      saved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The workspace could not be updated.');
    } finally { setBusy(false); }
  }
  const trash = action === 'trash';
  const ready = !!impact && hasPassword !== false && !!password && (trash ? name === workspace.name : !!email.trim());
  const passwordField = hasPassword === false
    ? <p className="lc-hint"><Info size={14} />Add a password in Security first. Postset asks for it before removing or moving a workspace.</p>
    : <label className="iv-field"><b>Your password</b>
      <input className="input" type="password" required maxLength={128} autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} /></label>;
  return <Modal onClose={close} className="iv-modal lc-modal">
    <header className="iv-head lc-head"><span className={`lc-icon ${trash ? 'danger' : ''}`}>{trash ? <Trash2 size={17} /> : <ArrowLeftRight size={17} />}</span>
      <div><h2 id="modal-heading">{trash ? `Delete ${workspace.name}?` : 'Transfer ownership'}</h2>
        <p>{trash ? 'Everyone in the workspace loses access immediately. An Admin can restore it from the trash for 30 days.'
          : `Move ${workspace.name} to an Admin of another Postset organization, such as a client taking over their brand.`}</p></div>
      <button type="button" className="sq-btn" aria-label="Close dialog" onClick={close}><X size={16} /></button></header>
    <form onSubmit={submit}>
      <div className="lc-body">
        {trash ? <>
          <div className="lc-impact"><b className="lc-label">This will remove</b>
            {impact ? <ul>
              <li><b>{impact.posts}</b><span>scheduled posts and drafts will be deleted</span></li>
              <li><b>{impact.accounts.length}</b><span>connected account{impact.accounts.length === 1 ? '' : 's'} will be disconnected</span></li>
              <li><b>{impact.people}</b><span>{impact.people === 1 ? 'person' : 'people'}{impact.agents ? ` and ${impact.agents} agent${impact.agents === 1 ? '' : 's'}` : ''} will lose access</span></li>
              <li><b>All</b><span>inbox history and analytics will be erased</span></li>
            </ul> : <p role="status">Counting…</p>}</div>
          <div className="lc-export"><Download size={15} /><span>Download your posts and analytics before deleting.</span><span className="page-spacer" />
            <a className="btn btn-sm" href={`/api/v1/workspaces/${workspace.id}/export`}>Export data</a></div>
          <label className="iv-field"><span className="lc-confirm"><span>Type <b>{workspace.name}</b> to confirm</span>
            <CopyButton value={workspace.name} label={<Copy size={13} />} className="sq-btn lc-copy" /></span>
            <input className="input" required maxLength={100} value={name} onChange={event => setName(event.target.value)} autoComplete="off" autoFocus /></label>
        </> : <>
          <label className="iv-field"><b>New owner’s email</b>
            <input className="input" type="email" required autoComplete="off" value={email} onChange={event => setEmail(event.target.value)} placeholder="admin@client.com" autoFocus />
            <span>They must be an Admin of their own Postset organization.</span></label>
          <p className="lc-hint"><Info size={14} /><span>They have 7 days to accept. {workspace.name} arrives archived{impact?.accounts.length
            ? ` and its ${impact.accounts.length} account${impact.accounts.length === 1 ? '' : 's'} need reconnecting` : ''}. Your team{impact?.agents ? ' and agents' : ''} lose access when they accept.</span></p>
        </>}
        {passwordField}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
      <footer className="iv-foot"><span className="page-spacer" />
        <button type="button" className="btn btn-lg" onClick={close}>Cancel</button>
        <button className={`btn btn-lg ${trash ? 'btn-danger' : 'btn-dark'}`} disabled={busy || !ready}>
          {busy ? (trash ? 'Deleting…' : 'Sending…') : trash ? 'Delete workspace' : 'Request transfer'}</button></footer>
    </form>
  </Modal>;
}

export function WorkspaceRecovery({ organizationId, revision, changed }: { organizationId: string; revision: number; changed: () => void }) {
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [trash, setTrash] = useState<Trash[]>([]);
  const [choice, setChoice] = useState<{ transferId: string; decision: 'accept' | 'reject' | 'cancel' }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    Promise.all([request<{ transfers: Transfer[] }>('/api/v1/workspace-transfers'), request<{ workspaces: Trash[] }>('/api/v1/workspace-trash')])
      .then(([incoming, archived]) => { if (active) { setTransfers(incoming.transfers); setTrash(archived.workspaces); } })
      .catch(reason => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [revision]);

  async function update(path: string, data: unknown) {
    setError('');
    setBusy(true);
    try {
      await request(path, data);
      setChoice(undefined);
      changed();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The workspace could not be updated.');
    } finally { setBusy(false); }
  }
  return <div className="workspace-recovery">
    <h3>Workspace transfers</h3>
    {!transfers.length && <p>No pending transfers.</p>}
    {transfers.map(transfer => <div key={transfer.id} className="workspace-recovery-row">
      <div><strong>{transfer.name}</strong><p>{transfer.fromOrganizationId === organizationId ? 'Outgoing' : 'Incoming'} · Expires {date.format(new Date(transfer.expiresAt))}</p></div>
      {transfer.fromOrganizationId === organizationId
        ? <button className="secondary" onClick={() => setChoice({ transferId: transfer.id, decision: 'cancel' })}>Cancel transfer</button>
        : <div className="action-links">
          <button className="secondary" onClick={() => setChoice({ transferId: transfer.id, decision: 'reject' })}>Decline</button>
          <button className="primary" onClick={() => setChoice({ transferId: transfer.id, decision: 'accept' })}>Accept</button>
        </div>}
      {choice?.transferId === transfer.id && <form className="action-form" onSubmit={event => {
        event.preventDefault();
        void update(`/api/v1/workspace-transfers/${choice.transferId}`, {
          decision: choice.decision, password: new FormData(event.currentTarget).get('password'),
        });
      }}>
        <label className="field">Confirm your password <input type="password" autoComplete="current-password" name="password" required maxLength={128} /></label>
        <button className="primary" disabled={busy}>Confirm {choice.decision === 'accept' ? 'acceptance' : choice.decision === 'reject' ? 'decline' : 'cancellation'}</button>
      </form>}
    </div>)}
    <Reconciliation key={organizationId} base="/api/v1/organization/x-chat" revision={revision} busy={busy}
      act={(path, body) => update('/api/v1/organization/x-chat' + path, body)} />
    <h3>Trash</h3>
    {!trash.length && <p>No workspaces in trash.</p>}
    {trash.map(item => <div key={item.id} className="workspace-recovery-row"><div><strong>{item.name}</strong>
      <p>Recover before {date.format(new Date(item.restoreBefore))}</p></div>
      <button className="secondary" disabled={busy} onClick={() => void update(`/api/v1/workspaces/${item.id}/recover`, {})}>Recover as archived</button>
    </div>)}
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}
