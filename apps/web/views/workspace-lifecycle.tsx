import { useEffect, useState, type FormEvent } from 'react';
import { request, type Workspace } from '../client.ts';

type Impact = { posts: number; files: number; conversations: number; members: number; grants: number; accounts: { id: string; label: string }[] };
type Transfer = { id: string; name: string; fromOrganizationId: string; toOrganizationId: string; expiresAt: string };
type Trash = { id: string; name: string; restoreBefore: string };
const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium' });

export function LifecycleForm({ workspace, action, saved }: { workspace: Workspace; action: 'trash' | 'transfer'; saved: () => void }) {
  const [impact, setImpact] = useState<Impact>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    request<Impact>(`/api/v1/workspaces/${workspace.id}/lifecycle`)
      .then(value => { if (current) setImpact(value); }).catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [workspace.id]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await request(`/api/v1/workspaces/${workspace.id}/${action}`, Object.fromEntries(new FormData(event.currentTarget)));
      saved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The workspace could not be updated.');
    } finally { setBusy(false); }
  }
  return <form className="action-form" onSubmit={submit}>
    <p>{action === 'trash'
      ? 'Scheduled activity stops immediately and access is removed. An admin can recover the workspace for 30 days.'
      : 'The receiving administrator has seven days to accept. The workspace arrives archived so they can reconnect accounts and review planned posts.'}</p>
    {impact && <ul>
      <li>{impact.posts} posts, {impact.conversations} conversations and {impact.files} files</li>
      <li>{impact.members} member assignments and {impact.grants} active API and agent grants are removed.</li>
      {!!impact.accounts.length && <li>Accounts to reconnect. {impact.accounts.map(account => account.label).join(', ')}</li>}
    </ul>}
    {action === 'trash'
      ? <><a href={`/api/v1/workspaces/${workspace.id}/export`}>Download workspace data</a>
        <label className="field">Type {workspace.name} to continue <input name="name" required maxLength={100} /></label></>
      : <label className="field">Receiving administrator’s email <input name="email" type="email" required autoComplete="email" /></label>}
    <label className="field">Your password <input name="password" type="password" required autoComplete="current-password" maxLength={128} /></label>
    {error && <p className="error" role="alert">{error}</p>}
    <button className="primary" disabled={busy || !impact}>{action === 'trash' ? 'Move to trash' : 'Request transfer'}</button>
  </form>;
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
    <h3>Trash</h3>
    {!trash.length && <p>No workspaces in trash.</p>}
    {trash.map(item => <div key={item.id} className="workspace-recovery-row"><div><strong>{item.name}</strong>
      <p>Recover before {date.format(new Date(item.restoreBefore))}</p></div>
      <button className="secondary" disabled={busy} onClick={() => void update(`/api/v1/workspaces/${item.id}/recover`, {})}>Recover as archived</button>
    </div>)}
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}
