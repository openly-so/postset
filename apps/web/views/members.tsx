import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { request, type Workspace } from '../client.ts';

type Member = { id: string; name: string; email: string; role: Workspace['role'] };
type Invitation = { id: string; email: string; role: Workspace['role']; expiresAt: string };
type Result = { members: Member[]; invitations: Invitation[] };

export function Members({ workspace, onInvite, revision }: {
  workspace: Workspace; onInvite: () => void; revision: number;
}) {
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  const [updated, setUpdated] = useState(0);
  const [busy, setBusy] = useState('');
  useEffect(() => {
    let current = true;
    request<Result>(`/api/v1/workspaces/${workspace.id}/members`).then(value => {
      if (current) { setResult(value); setError(''); }
    }).catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [workspace.id, revision, updated]);
  async function revoke(id: string) {
    setBusy(id);
    try {
      await request(`/api/v1/workspaces/${workspace.id}/invitations/${id}/revoke`, {});
      setUpdated(n => n + 1);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not revoke the invitation.');
    } finally { setBusy(''); }
  }
  return <div className="fields">
    {error && <p className="error" role="alert">{error}</p>}
    {result ? <>
      <table className="team-table"><thead><tr><th scope="col">Name</th><th scope="col">Role</th></tr></thead>
        <tbody>{result.members.map(member => <tr key={member.id}>
          <td><strong>{member.name}</strong><small>{member.email}</small></td>
          <td><span className="pill capitalize">{member.role}</span></td>
        </tr>)}</tbody>
      </table>
      {!!result.invitations.length && <section>
        <h2>Pending invitations</h2>
        <ul className="invite-list">{result.invitations.map(invite => <li key={invite.id}>
          <span>{invite.email} <span className="pill capitalize">{invite.role}</span></span>
          <button className="secondary" disabled={busy !== ''} onClick={() => void revoke(invite.id)} aria-label={`Revoke invitation for ${invite.email}`}>{busy === invite.id ? 'Revoking…' : 'Revoke'}</button>
        </li>)}</ul>
      </section>}
    </> : !error && <p role="status">Loading members…</p>}
    {workspace.status === 'active' && <div><button className="primary" onClick={onInvite}><Plus size={16} /> Invite member</button></div>}
  </div>;
}
