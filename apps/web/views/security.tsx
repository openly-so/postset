import { useEffect, useState, type FormEvent } from 'react';
import { request } from '../client.ts';

type Session = { id: string; userAgent?: string; updatedAt: string; expiresAt: string; current: boolean };

export function SecuritySettings() {
  const [sessions, setSessions] = useState<Session[]>();
  const [selected, setSelected] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let current = true;
    request<{ sessions: Session[] }>('/api/v1/sessions')
      .then(result => { if (current) setSessions(result.sessions); })
      .catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [revision]);

  async function change(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await request('/api/auth/change-password', {
        currentPassword: values.get('old-password'), newPassword: values.get('new-password'), revokeOtherSessions: true,
      });
      form.reset();
      setRevision(value => value + 1);
      setNotice('Password updated. Other sessions were signed out.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'The password could not be updated.'); }
    finally { setBusy(false); }
  }

  return <div className="fields">
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert" className="error">{error}</p>}
    <form className="action-form" onSubmit={change}>
      <h3>Change password</h3>
      <label className="field">Current password <input name="old-password" type="password" autoComplete="current-password" required maxLength={128} /></label>
      <label className="field">New password <input name="new-password" type="password" autoComplete="new-password" required minLength={12} maxLength={128} /></label>
      <button className="primary" disabled={busy}>Update password</button>
    </form>
    <p><a href="/forgot-password">Reset your password</a></p>
    <h3>Active sessions</h3>
    {!sessions && <p role="status">Loading sessions…</p>}
    {sessions?.map(session => <div key={session.id} className="account-row">
      <div><strong>{session.current ? 'This device' : 'Signed-in device'}</strong>
        <p>{session.userAgent || 'Browser details unavailable'}</p>
        <p>Updated {new Date(session.updatedAt).toLocaleString()}</p></div>
      {!session.current && (selected === session.id
        ? <div className="action-links"><button className="secondary" onClick={() => setSelected('')}>Cancel</button>
          <button className="primary" disabled={busy} onClick={async () => {
            setBusy(true);
            setError('');
            try { await request(`/api/v1/sessions/${encodeURIComponent(session.id)}/revoke`, {}); setSelected(''); setRevision(value => value + 1); }
            catch (reason) { setError(reason instanceof Error ? reason.message : 'The session could not be signed out.'); }
            finally { setBusy(false); }
          }}>Confirm sign out</button></div>
        : <button className="secondary" onClick={() => setSelected(session.id)}>Sign out device</button>)}
    </div>)}
  </div>;
}
