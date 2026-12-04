import { Bot, KeyRound, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { scopes, type Scope } from '../../../packages/contracts/access.ts';
import { request, type Workspace } from '../client.ts';
import { Logo } from './auth.tsx';
import { useAccounts } from './social.tsx';

type Credential = { id: string; name: string; clientId: string | null; kind: 'agent' | 'api_key'; scopes: string[]; revokedAt: string | null; redirectUri: string | null };
type Issued = { id: string; name: string; clientId: string | null; key: string | null };

export function AccessSettings({ kind, workspaces }: { kind: 'agent' | 'api_key'; workspaces: Workspace[] }) {
  const [credentials, setCredentials] = useState<Credential[]>();
  const [revision, setRevision] = useState(0);
  const [creating, setCreating] = useState(false);
  const [confirmation, setConfirmation] = useState<Credential>();
  const [issued, setIssued] = useState<Issued>();
  const [selected, setSelected] = useState('');
  const [chooseAccounts, setChooseAccounts] = useState(false);
  const [role, setRole] = useState('editor');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const accounts = useAccounts(chooseAccounts ? selected : undefined)?.result?.accounts ?? [];
  const usable = workspaces.filter(workspace => workspace.status === 'active');
  const agent = kind === 'agent';
  const Icon = agent ? Bot : KeyRound;
  useEffect(() => {
    let current = true;
    request<{ credentials: Credential[] }>('/api/v1/access').then(result => {
      if (current) setCredentials(result.credentials);
    }).catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [revision]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const accountScope = chooseAccounts ? form.getAll('accounts').map(String) : null;
      if (chooseAccounts && !accountScope?.length) throw new Error('Select at least one social account.');
      const access = accountScope ? [selected] : form.getAll('workspace').map(String);
      if (!access.length) throw new Error('Select at least one workspace.');
      const issued = await request<Issued>('/api/v1/access', {
        kind, name: form.get('name'), scopes: form.getAll('scope'),
        workspaces: access.map(workspaceId => ({
          workspaceId, role, accountScope,
          canSelfApprove: role === 'editor' && form.has('autoapprove'),
        })),
        ...(agent ? { redirectUri: form.get('redirect'), clientId: form.get('client') || undefined } : {}),
      });
      setIssued(issued);
      setCreating(false);
      setRevision(value => value + 1);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not create the credential.'); }
    finally { setBusy(false); }
  }

  return <div className="fields">
    {agent && <label className="field">Remote MCP URL
      <input readOnly value={location.origin + '/mcp'} onFocus={event => event.currentTarget.select()} /></label>}
    {error && <p className="error" role="alert">{error}</p>}
    {issued && <div className="panel fields" role="status">
      <label className="field">{issued.key ? 'Copy the API key now. Postset shows it once.' : 'OAuth client ID'}
        <input readOnly value={issued.key ?? issued.clientId ?? ''} onFocus={event => event.currentTarget.select()} /></label>
      <div><button className="secondary" onClick={() => setIssued(undefined)}>Done</button></div>
    </div>}
    {!credentials && !error && <p role="status">Loading credentials…</p>}
    {credentials?.filter(credential => credential.kind === kind).map(credential => <div className="account-row" key={credential.id}>
      <Icon size={20} /><div><strong>{credential.name}</strong>
        <p>{credential.revokedAt ? 'Revoked' : credential.clientId ?? credential.scopes.join(', ')}</p></div>
      {!credential.revokedAt && <button className="secondary" onClick={() => setConfirmation(credential)}>Revoke</button>}
    </div>)}
    {confirmation && <section className="panel fields" aria-label="Confirm revocation">
      <p>Revoke {confirmation.name}? Its access ends immediately.</p>
      <div className="form-actions"><button className="secondary" onClick={() => setConfirmation(undefined)}>Keep access</button>
        <button className="primary" disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            await request(`/api/v1/access/${confirmation.id}/revoke`, {});
            setConfirmation(undefined);
            setRevision(value => value + 1);
          } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not revoke access.'); }
          finally { setBusy(false); }
        }}>Revoke access</button></div>
    </section>}
    {!creating && <div><button className="primary" onClick={() => {
      setError(''); setSelected(usable[0]?.id ?? ''); setCreating(true);
    }} disabled={!usable.length}><Plus size={16} /> {agent ? 'Register agent' : 'Create API key'}</button></div>}
    {creating && <form className="fields panel" onSubmit={submit}>
      <label className="field">Name <input name="name" required maxLength={100} /></label>
      {agent && <>
        <label className="field">Exact redirect URL <input name="redirect" type="url" required placeholder="https://client.example/callback" /></label>
        <label className="field">Client metadata URL <input name="client" type="url" placeholder="Optional" /></label>
      </>}
      <label className="field">Workspace role
        <select value={role} onChange={event => setRole(event.target.value)}><option value="editor">Editor</option>
          <option value="viewer">Viewer</option><option value="supervisor">Supervisor</option></select></label>
      {role === 'editor' && <label className="check-field"><input name="autoapprove" type="checkbox" /> Allow publishing without review</label>}
      <label className="check-field"><input type="checkbox" checked={chooseAccounts} onChange={event => setChooseAccounts(event.target.checked)} /> Restrict to selected social accounts</label>
      {chooseAccounts ? <>
        <label className="field">Workspace <select value={selected} onChange={event => setSelected(event.target.value)}>
          {usable.map(workspace => <option value={workspace.id} key={workspace.id}>{workspace.name}</option>)}</select></label>
        <fieldset className="field grant-options" key={selected}><legend>Social accounts</legend>
          {accounts.map(account => <label key={account.id} className="check-field"><input name="accounts" value={account.id} type="checkbox" />{account.label}</label>)}
          {!accounts.length && <p>No accounts available.</p>}
        </fieldset>
      </> : <fieldset className="field grant-options"><legend>Workspaces</legend>
        {usable.map(workspace => <label key={workspace.id} className="check-field"><input name="workspace" value={workspace.id} type="checkbox" />{workspace.name}</label>)}
      </fieldset>}
      <fieldset className="field grant-options"><legend>Scopes</legend>
        {scopes.map((scope: Scope) => <label key={scope} className="check-field">
          <input name="scope" value={scope} type="checkbox" defaultChecked={scope === 'workspaces:read'} />{scope}</label>)}
      </fieldset>
      <div className="form-actions"><button type="button" className="secondary" onClick={() => setCreating(false)}>Cancel</button>
        <button className="primary" disabled={busy}>{agent ? 'Register agent' : 'Create API key'}</button></div>
    </form>}
  </div>;
}

type Consent = {
  nonce: string; name: string; clientId: string; redirectUri: string; scopes: string[];
  workspaces: { workspace: string; role: string; status: string; accounts: string[] | null; canSelfApprove: boolean }[];
};

export function OAuthConsent() {
  const pending = useRef<Promise<Consent> | null>(null);
  const [consent, setConsent] = useState<Consent>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    pending.current ??= request<Consent>('/api/v1/agents/consent', Object.fromEntries(new URLSearchParams(location.search)));
    let current = true;
    pending.current.then(value => { if (current) setConsent(value); }).catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, []);
  async function decide(approved: boolean) {
    if (!consent || busy) return;
    setBusy(true);
    try {
      const result = await request<{ url: string }>('/api/v1/agents/consent/decision', { nonce: consent.nonce, approved });
      location.assign(result.url);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not complete authorization.');
      setBusy(false);
    }
  }
  return <main className="consent-page">
    <Logo />
    <article className="panel fields">
      <h1>{consent ? `Connect ${consent.name} to Postset` : 'Authorize an agent'}</h1>
      {error && <p role="alert" className="error">{error}</p>}
      {!consent && !error && <p role="status">Loading the authorization request…</p>}
      {consent && <>
        <dl><dt>OAuth client</dt><dd>{consent.clientId}</dd><dt>Redirect URL</dt><dd>{consent.redirectUri}</dd></dl>
        <section><h2>Workspaces</h2><ul>{consent.workspaces.map(workspace => <li key={workspace.workspace}>
          <strong>{workspace.workspace}</strong> · {workspace.role}
          {workspace.status !== 'active' ? ' · Read only' : workspace.canSelfApprove ? ' · Can publish without review' : ''}
          <div>{workspace.accounts?.join(', ') || (workspace.accounts ? 'No social accounts' : 'All social accounts')}</div>
        </li>)}</ul></section>
        <section><h2>Requested scopes</h2><ul>{consent.scopes.map(scope => <li key={scope}>{scope}</li>)}</ul></section>
        <div className="form-actions"><button className="secondary" disabled={busy} onClick={() => void decide(false)}>Deny</button>
          <button className="primary" disabled={busy} onClick={() => void decide(true)}>Authorize</button></div>
      </>}
    </article>
  </main>;
}
