import { ArrowUpRight, Copy, MoreHorizontal, Plus, Shield } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { scopes as allScopes, type Scope } from '../../../packages/contracts/access.ts';
import { request, type Workspace } from '../client.ts';
import { PageHeader, WorkspaceMark } from '../ui.tsx';
import { Logo } from './auth.tsx';
import { Modal } from './dashboard.tsx';
import { Toggle } from './workspace-general.tsx';

type Grant = { workspaceId: string; workspace: string; image: string | null; role: 'viewer' | 'editor' | 'supervisor'; canSelfApprove: boolean; accounts: number | null };
type Credential = {
  id: string; name: string; clientId: string | null; kind: 'agent' | 'api_key'; scopes: string[]; revokedAt: string | null; redirectUri: string | null;
  createdAt: string; hint: string | null; lastUsedAt: string | null; createdBy: string | null; workspaces: Grant[]; lastActivity: { text: string; at: string } | null;
};
type Issued = { id: string; name: string; clientId: string | null; key: string | null };

const readScopes: Scope[] = ['workspaces:read', 'social_accounts:read', 'posts:read', 'media:read', 'inbox:read'];
const writes = (scopes: string[]) => scopes.some(scope => !scope.endsWith(':read'));
const roleName = (role: string) => role[0].toUpperCase() + role.slice(1);
const shortDate = (iso: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(iso));
const tones = ['#f59e0b', '#0f172a', '#7c3aed', '#0d9488', '#2563eb', '#db2777'];
const tone = (name: string) => tones[[...name].reduce((sum, character) => sum + character.charCodeAt(0), 0) % tones.length];
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toUpperCase() || '?';

export function ago(iso: string | null) {
  if (!iso) return 'Never';
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) { const hours = Math.round(minutes / 60); return `${hours} hour${hours === 1 ? '' : 's'} ago`; }
  if (minutes < 48 * 60) return 'Yesterday';
  return shortDate(iso);
}
const agoInline = (iso: string | null) => { const value = ago(iso); return /^[A-Z][a-z]{2} \d/.test(value) ? value : value.toLowerCase(); };
function clientHost(credential: Pick<Credential, 'clientId' | 'redirectUri'>) {
  for (const value of [credential.clientId, credential.redirectUri]) {
    try { if (value?.startsWith('http')) return new URL(value).hostname.replace(/^www\./, ''); } catch { /* not a URL */ }
  }
  return 'OAuth client';
}

export function CopyButton({ value, label = 'Copy', className = 'btn' }: { value: string; label?: ReactNode; className?: string }) {
  const [copied, setCopied] = useState(false);
  return <button type="button" className={className} aria-label={typeof label === 'string' ? undefined : 'Copy'}
    onClick={() => void navigator.clipboard.writeText(value).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1600); })}>
    {copied ? 'Copied' : label}</button>;
}

function Marks({ grants }: { grants: Grant[] }) {
  return <span className="ac-marks">{grants.slice(0, 3).map(grant => <WorkspaceMark key={grant.workspaceId} name={grant.workspace} image={grant.image} size={20} />)}</span>;
}

function RowMenu({ label, revoke }: { label: string; revoke: () => void }) {
  const [open, setOpen] = useState(false);
  return <span className="sec-menu-wrap"><button type="button" className="sec-more" aria-label={`Options for ${label}`} aria-expanded={open} onClick={() => setOpen(!open)}>
    <MoreHorizontal size={16} /></button>
    {open && <span className="sec-menu" role="menu"><button type="button" role="menuitem" className="danger" onClick={() => { setOpen(false); revoke(); }}>Revoke access</button></span>}
  </span>;
}

function useCredentials() {
  const [credentials, setCredentials] = useState<Credential[]>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    request<{ credentials: Credential[] }>('/api/v1/access').then(result => { if (live) setCredentials(result.credentials); })
      .catch(reason => { if (live) setError(reason.message); });
    return () => { live = false; };
  }, [revision]);
  const revoke = async (credential: Credential) => {
    if (!window.confirm(`Revoke ${credential.name}? Its access ends immediately.`)) return;
    try { await request(`/api/v1/access/${credential.id}/revoke`, {}); setRevision(value => value + 1); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not revoke access.'); }
  };
  return { credentials, error, setError, refresh: () => setRevision(value => value + 1), revoke };
}

export function ApiSettings({ workspaces, admin, webhooks }: { workspaces: Workspace[]; admin: boolean; webhooks: ReactNode }) {
  const { credentials, error, refresh, revoke } = useCredentials();
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState<Issued>();
  const base = `${location.origin}/api/v1`;
  const tokens = (credentials ?? []).filter(credential => credential.kind === 'api_key' && !credential.revokedAt);
  const sample = tokens[0]?.hint ? `psk_••••••••${tokens[0].hint}` : 'psk_••••••••';
  return <>
    <PageHeader title="API">{admin && <button type="button" className="btn btn-dark tall" onClick={() => setCreating(true)}><Plus size={15} />Create token</button>}</PageHeader>
    <div className="page-body">
      {error && <p className="error" role="alert">{error}</p>}
      <section className="panel">
        <div className="panel-head"><div><h3>Base URL</h3><span>Authenticate every request with a bearer token.</span></div>
          <a className="btn" href={`${base}/openapi.json`} target="_blank" rel="noopener noreferrer">API docs <ArrowUpRight size={14} /></a></div>
        <div className="ac-url"><code>{base}</code><CopyButton value={base} className="sq-btn sm" label={<Copy size={14} />} /></div>
        <div className="ac-code"><span className="ac-code-tools"><span>cURL</span>
          <CopyButton value={`curl ${base}/publications \\\n  -H "Authorization: Bearer YOUR_TOKEN"`} className="ac-code-copy" label={<Copy size={12} />} /></span>
          <pre><span className="k">curl</span> {base}/publications \{'\n'}  -H <span className="s">"Authorization: Bearer {sample}"</span> \{'\n'}  -H <span className="s">"Content-Type: application/json"</span></pre></div>
      </section>
      {admin ? <section className="panel ac-table-card">
        <div className="panel-head"><div><h3>Tokens</h3><span>A token can access one or more workspaces. Treat it like a password.</span></div></div>
        {issued?.key && <div className="ac-issued" role="status"><div><b>Copy {issued.name} now</b><span>Postset shows a token once. Store it in your password manager.</span></div>
          <code>{issued.key}</code><CopyButton value={issued.key} className="btn btn-dark" /><button type="button" className="btn" onClick={() => setIssued(undefined)}>Done</button></div>}
        <div className="ac-table" role="table" aria-label="API tokens">
          <div className="ac-row ac-head tokens" role="row"><span role="columnheader">NAME</span><span role="columnheader">TOKEN</span><span role="columnheader">WORKSPACES</span>
            <span role="columnheader">ACCESS</span><span role="columnheader">LAST USED</span><span role="columnheader" /></div>
          {tokens.map(token => <div className="ac-row tokens" role="row" key={token.id}>
            <span role="cell" className="ac-name"><b>{token.name}</b><small>Created {shortDate(token.createdAt)}{token.createdBy ? ` by ${token.createdBy}` : ''}</small></span>
            <span role="cell"><code className="ac-token">psk_••••{token.hint ?? '····'}</code></span>
            <span role="cell" className="ac-spaces"><Marks grants={token.workspaces} /><span>{token.workspaces[0]?.workspace}{token.workspaces.length > 1 ? ` +${token.workspaces.length - 1}` : ''}</span></span>
            <span role="cell"><span className={`ac-access ${writes(token.scopes) ? 'write' : ''}`}>{writes(token.scopes) ? 'Read & write' : 'Read only'}</span></span>
            <span role="cell" className="ac-muted">{ago(token.lastUsedAt)}</span>
            <span role="cell"><RowMenu label={token.name} revoke={() => void revoke(token)} /></span>
          </div>)}
          {credentials && !tokens.length && <p className="ac-empty">No tokens yet. Create one to connect a script, Zapier or your own app.</p>}
        </div>
      </section> : <section className="panel"><p className="muted">Ask an organization admin to create API tokens.</p></section>}
      {webhooks}
    </div>
    {creating && <CreateToken workspaces={workspaces} close={() => setCreating(false)} done={value => { setIssued(value); setCreating(false); refresh(); }} />}
  </>;
}

function WorkspacePicker({ workspaces, chosen, toggle }: { workspaces: Workspace[]; chosen: Set<string>; toggle: (id: string) => void }) {
  return <div className="ac-pick">{workspaces.map(workspace => <label key={workspace.id} className={chosen.has(workspace.id) ? 'on' : ''}>
    <input type="checkbox" checked={chosen.has(workspace.id)} onChange={() => toggle(workspace.id)} />
    <WorkspaceMark name={workspace.name} image={workspace.image} size={26} /><b>{workspace.name}</b></label>)}</div>;
}

function CreateToken({ workspaces, close, done }: { workspaces: Workspace[]; close: () => void; done: (issued: Issued) => void }) {
  const usable = workspaces.filter(workspace => workspace.status === 'active');
  const [chosen, setChosen] = useState(new Set(usable.slice(0, 1).map(workspace => workspace.id)));
  const [access, setAccess] = useState<'read' | 'write'>('write');
  const [review, setReview] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!chosen.size) { setError('Choose at least one workspace.'); return; }
    setBusy(true); setError('');
    try {
      done(await request<Issued>('/api/v1/access', {
        kind: 'api_key', name: new FormData(event.currentTarget).get('name'), scopes: access === 'read' ? readScopes : allScopes.filter(scope => scope !== 'inbox:x_manage'),
        workspaces: [...chosen].map(workspaceId => ({ workspaceId, role: access === 'read' ? 'viewer' : 'editor', accountScope: null, canSelfApprove: access === 'write' && !review })),
      }));
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not create the token.'); setBusy(false); }
  }
  return <Modal title="Create token" onClose={close}><form className="sec-dialog" onSubmit={submit}>
    <label className="field">Name<input className="input" name="name" required maxLength={100} autoFocus placeholder="Website blog sync" /></label>
    <div className="field">Workspaces<WorkspacePicker workspaces={usable} chosen={chosen} toggle={id => setChosen(previous => {
      const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next;
    })} /></div>
    <div className="field">Access<div className="segmented ac-seg">
      <button type="button" aria-pressed={access === 'read'} onClick={() => setAccess('read')}>Read only</button>
      <button type="button" aria-pressed={access === 'write'} onClick={() => setAccess('write')}>Read & write</button></div>
      <span className="muted small">{access === 'read' ? 'Reads accounts, posts, media and the inbox. Can’t change anything.' : 'Works like an Editor: drafts, schedules, uploads media and replies in the inbox.'}</span></div>
    {access === 'write' && <div className="ac-toggle-row"><div><b>Posts need approval</b><span>A Supervisor or Admin approves what the token schedules.</span></div>
      <Toggle on={review} label="Posts need approval" onChange={setReview} /></div>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="sec-dialog-actions"><button type="button" className="btn" onClick={close}>Cancel</button>
      <button className="btn btn-dark" disabled={busy}>{busy ? 'Creating…' : 'Create token'}</button></div>
  </form></Modal>;
}

export function McpSettings({ workspaces, admin }: { workspaces: Workspace[]; admin: boolean }) {
  const { credentials, error, refresh, revoke } = useCredentials();
  const [registering, setRegistering] = useState(false);
  const [issued, setIssued] = useState<Issued>();
  const url = `${location.origin}/mcp`;
  const prompt = `Connect to the Postset MCP server at ${url} and sign in. When the authorization page opens, I will choose the workspaces, role and accounts you can use.`;
  const agents = (credentials ?? []).filter(credential => credential.kind === 'agent' && !credential.revokedAt).reverse();
  return <>
    <PageHeader title="MCP" />
    <div className="page-body">
      <p className="ac-intro">Connect AI agents to Postset. Each agent joins as a teammate with its own role and account access in every workspace you authorize. Only admins can authorize agents.</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="ac-mcp">
        <section className="panel"><h3 className="ac-h">MCP server URL</h3>
          <div className="ac-mcp-url"><code>{url}</code><CopyButton value={url} /></div>
          <span className="muted small">Works with any MCP client: Claude, Cursor, OpenClaw, Hermes and others.</span>
          {admin && <button type="button" className="link-action ac-manual" onClick={() => setRegistering(true)}>Client without metadata? Register it manually</button>}</section>
        <section className="panel"><h3 className="ac-h">Quick setup prompt <span>Paste it into your agent</span></h3>
          <div className="ac-prompt"><p>{prompt}</p><CopyButton value={prompt} className="btn btn-sm" /></div></section>
      </div>
      {issued?.clientId && <div className="ac-issued" role="status"><div><b>{issued.name} is registered</b><span>Use this client ID in the agent’s OAuth settings.</span></div>
        <code>{issued.clientId}</code><CopyButton value={issued.clientId} className="btn btn-dark" /><button type="button" className="btn" onClick={() => setIssued(undefined)}>Done</button></div>}
      <span className="ac-section">CONNECTED AGENTS · {agents.length}</span>
      <section className="panel ac-table-card">
        <div className="ac-table" role="table" aria-label="Connected agents">
          <div className="ac-row ac-head agents" role="row"><span role="columnheader">AGENT</span><span role="columnheader">WORKSPACES · ROLE</span>
            <span role="columnheader">LAST ACTIVITY</span><span role="columnheader" /></div>
          {agents.map(agent => <div className="ac-row agents" role="row" key={agent.id}>
            <span role="cell" className="ac-agent"><span className="ac-avatar" style={{ background: tone(agent.name) }}>{initials(agent.name)}</span>
              <span className="ac-name"><b>{agent.name}</b><small>{clientHost(agent)} · authorized {shortDate(agent.createdAt)}</small></span></span>
            <span role="cell" className="ac-grants">{agent.workspaces.map(grant => <span key={grant.workspaceId} className="ac-grant">
              <WorkspaceMark name={grant.workspace} image={grant.image} size={20} /><b>{grant.workspace}</b>· {roleName(grant.role)}
              {grant.canSelfApprove && <em>Auto</em>}</span>)}</span>
            <span role="cell" className="ac-muted">{agent.lastActivity ? `${agent.lastActivity.text} · ${agoInline(agent.lastActivity.at)}`
              : agent.lastUsedAt ? `Connected · ${agoInline(agent.lastUsedAt)}` : 'No activity yet'}</span>
            <span role="cell">{admin && <RowMenu label={agent.name} revoke={() => void revoke(agent)} />}</span>
          </div>)}
          {credentials && !agents.length && <p className="ac-empty">No agents yet. Paste the setup prompt into Claude, Cursor or another MCP client to connect one.</p>}
        </div>
      </section>
    </div>
    {registering && <RegisterAgent workspaces={workspaces} close={() => setRegistering(false)} done={value => { setIssued(value); setRegistering(false); refresh(); }} />}
  </>;
}

function RegisterAgent({ workspaces, close, done }: { workspaces: Workspace[]; close: () => void; done: (issued: Issued) => void }) {
  const usable = workspaces.filter(workspace => workspace.status === 'active');
  const [chosen, setChosen] = useState(new Set(usable.slice(0, 1).map(workspace => workspace.id)));
  const [role, setRole] = useState<Grant['role']>('editor');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!chosen.size) { setError('Choose at least one workspace.'); return; }
    const form = new FormData(event.currentTarget);
    setBusy(true); setError('');
    try {
      done(await request<Issued>('/api/v1/access', {
        kind: 'agent', name: form.get('name'), redirectUri: form.get('redirect'), scopes: role === 'viewer' ? readScopes :
          allScopes.filter(scope => scope !== 'inbox:x_manage' || role === 'supervisor' && form.has('xManage')),
        workspaces: [...chosen].map(workspaceId => ({ workspaceId, role, accountScope: null, canSelfApprove: false })),
      }));
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not register the agent.'); setBusy(false); }
  }
  return <Modal title="Register an agent" onClose={close}><form className="sec-dialog" onSubmit={submit}>
    <p className="muted small">Most MCP clients publish their own metadata and join from the authorization page. Register a client here only if it asks for a client ID.</p>
    <label className="field">Name<input className="input" name="name" required maxLength={100} autoFocus /></label>
    <label className="field">Exact redirect URL<input className="input" name="redirect" type="url" required placeholder="https://client.example/callback" /></label>
    <div className="field">Workspaces<WorkspacePicker workspaces={usable} chosen={chosen} toggle={id => setChosen(previous => {
      const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next;
    })} /></div>
    <label className="field">Role<select className="input select" value={role} onChange={event => setRole(event.target.value as Grant['role'])}>
      <option value="editor">Editor</option><option value="supervisor">Supervisor</option><option value="viewer">Viewer</option></select></label>
    {role === 'supervisor' && usable.some(workspace => workspace.capabilities.inbox.allowed) &&
      <label><input type="checkbox" name="xManage" /> Manage X direct message settings only. Activation still requires an admin.</label>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="sec-dialog-actions"><button type="button" className="btn" onClick={close}>Cancel</button>
      <button className="btn btn-dark" disabled={busy}>{busy ? 'Registering…' : 'Register agent'}</button></div>
  </form></Modal>;
}

type Available = { id: string; name: string; image: string | null; accounts: { id: string; label: string; provider: string; username: string | null }[] };
type Consent = {
  registration: boolean; nonce: string; name: string; clientId: string; redirectUri: string; scopes: string[]; authorizer: { name: string; email: string } | null;
  available?: Available[];
  workspaces: { workspace: string; image?: string | null; role: string; status: string; accounts: string[] | null; canSelfApprove: boolean }[];
};
type Choice = { on: boolean; role: Grant['role']; accounts: Set<string> | null; auto: boolean };

const roleText: Record<Grant['role'], (name: string) => string> = {
  viewer: name => `As a Viewer, ${name} can read the calendar, inbox and analytics. It can’t change anything.`,
  editor: name => `As an Editor, ${name} can read the calendar and inbox, create drafts, schedule posts and reply to comments. Posts without auto-approve wait for a Supervisor or Admin.`,
  supervisor: name => `As a Supervisor, ${name} can do everything an Editor can, and approve or publish posts from other teammates.`,
};

function AccountChooser({ space, choice, change }: { space: Available; choice: Choice; change: (accounts: Set<string> | null) => void }) {
  const [open, setOpen] = useState(false);
  const total = space.accounts.length;
  const label = choice.accounts === null ? `All ${total} account${total === 1 ? '' : 's'}` : `${choice.accounts.size} of ${total} accounts`;
  return <span className="sec-menu-wrap"><button type="button" className="input select oc-select" aria-expanded={open} onClick={() => setOpen(!open)}>{label}</button>
    {open && <span className="sec-menu oc-accounts">
      <label><input type="checkbox" checked={choice.accounts === null} onChange={event => change(event.target.checked ? null : new Set())} /><b>All accounts</b></label>
      {space.accounts.map(account => <label key={account.id}><input type="checkbox" checked={choice.accounts === null || choice.accounts.has(account.id)}
        onChange={event => {
          const next = new Set(choice.accounts ?? space.accounts.map(item => item.id));
          if (event.target.checked) next.add(account.id); else next.delete(account.id);
          change(next.size === total ? null : next);
        }} />{account.label}<small>{account.username ? `@${account.username.replace(/^@/, '')}` : account.provider}</small></label>)}
      <button type="button" className="btn btn-sm" onClick={() => setOpen(false)}>Done</button></span>}</span>;
}

export function OAuthConsent() {
  const pending = useRef<Promise<Consent> | null>(null);
  const [consent, setConsent] = useState<Consent>();
  const [name, setName] = useState('');
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    pending.current ??= request<Consent>('/api/v1/agents/consent', Object.fromEntries(new URLSearchParams(location.search)));
    let current = true;
    pending.current.then(value => {
      if (!current) return;
      setConsent(value); setName(value.name);
      setChoices(Object.fromEntries((value.available ?? []).map((space, index) => [space.id, { on: index === 0, role: 'editor', accounts: null, auto: false }])));
    }).catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, []);
  const chosen = Object.entries(choices).filter(([, choice]) => choice.on);
  const firstRole = chosen[0]?.[1].role ?? (consent?.workspaces[0]?.role as Grant['role'] | undefined) ?? 'editor';
  async function decide(approved: boolean) {
    if (!consent || busy) return;
    if (approved && consent.registration && (!chosen.length || !name.trim())) { setError(name.trim() ? 'Choose at least one workspace.' : 'Give the agent a name.'); return; }
    if (approved && chosen.some(([, choice]) => choice.accounts?.size === 0)) { setError('Choose at least one account in each workspace.'); return; }
    setBusy(true); setError('');
    try {
      const registration = consent.registration && approved ? {
        name: name.trim(),
        workspaces: chosen.map(([workspaceId, choice]) => ({ workspaceId, role: choice.role, accountScope: choice.accounts ? [...choice.accounts] : null, canSelfApprove: choice.role === 'editor' && choice.auto })),
      } : undefined;
      const result = await request<{ url: string }>('/api/v1/agents/consent/decision', { nonce: consent.nonce, approved, registration });
      location.assign(result.url);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not complete authorization.'); setBusy(false); }
  }
  const update = (id: string, patch: Partial<Choice>) => setChoices(previous => ({ ...previous, [id]: { ...previous[id], ...patch } }));
  return <main className="oc-page">
    <Logo />
    <article className="oc-card">
      <div className="oc-body">
        <div className="oc-heading"><h1>{consent ? `${consent.name} wants to join your team` : 'Authorize an agent'}</h1>
          <p>It will act as its own teammate with the role you choose. Its actions are logged under its name.</p>
          {consent?.authorizer && <span className="oc-as">Authorizing as {consent.authorizer.name} · {consent.authorizer.email}</span>}</div>
        {!consent && !error && <p role="status" className="muted">Loading the authorization request…</p>}
        {consent?.registration && <>
          <label className="oc-field"><b>Agent name in Postset</b><input className="input" value={name} maxLength={100} onChange={event => setName(event.target.value)} /></label>
          <div className="oc-field"><b>Workspaces <span>Only workspaces where you’re an admin are shown</span></b>
            <div className="oc-spaces">{(consent.available ?? []).map(space => {
              const choice = choices[space.id];
              if (!choice) return null;
              return <div key={space.id} className={`oc-space ${choice.on ? 'on' : ''}`}>
                <label className="oc-space-head"><input type="checkbox" checked={choice.on} onChange={event => update(space.id, { on: event.target.checked })} />
                  <WorkspaceMark name={space.name} image={space.image} size={34} /><b>{space.name}</b>{!choice.on && <span className="oc-off">Not included</span>}</label>
                {choice.on && <div className="oc-grid">
                  <label><span>Role</span><select className="input select oc-select" value={choice.role} onChange={event => update(space.id, { role: event.target.value as Grant['role'] })}>
                    <option value="editor">Editor</option><option value="supervisor">Supervisor</option><option value="viewer">Viewer</option></select></label>
                  <div><span>Accounts</span><AccountChooser space={space} choice={choice} change={accounts => update(space.id, { accounts })} /></div>
                  <div><span>Auto-approve posts</span><span className="oc-auto">
                    <Toggle on={choice.role === 'editor' && choice.auto} disabled={choice.role !== 'editor'} label={`Auto-approve posts in ${space.name}`} onChange={auto => update(space.id, { auto })} />
                    {choice.role === 'editor' ? choice.auto ? 'On' : 'Needs approval' : 'Not needed'}</span></div>
                </div>}
              </div>;
            })}</div></div>
        </>}
        {consent && !consent.registration && <div className="oc-field"><b>Access</b><div className="oc-spaces">{consent.workspaces.map(workspace => <div key={workspace.workspace} className="oc-space on">
          <div className="oc-space-head"><WorkspaceMark name={workspace.workspace} image={workspace.image} size={34} /><b>{workspace.workspace}</b>
            <span className="oc-off">{roleName(workspace.role)}{workspace.status !== 'active' ? ' · Read only' : workspace.canSelfApprove ? ' · Auto-approve' : ''}
              {' · '}{workspace.accounts ? `${workspace.accounts.length} account${workspace.accounts.length === 1 ? '' : 's'}` : 'All accounts'}</span></div></div>)}</div></div>}
        {consent && <p className="oc-note"><Shield size={15} /><span>{roleText[firstRole](consent.name)}</span></p>}
        {consent?.scopes.includes('inbox:x_manage') && <p className="oc-note">This agent can check or disable X direct messages. It cannot read them, reply, or approve activation.</p>}
        {error && <p role="alert" className="error">{error}</p>}
      </div>
      {consent && <footer className="oc-foot"><span>You can change or revoke access anytime in Settings › MCP.</span>
        <button type="button" className="btn btn-lg" disabled={busy} onClick={() => void decide(false)}>Cancel</button>
        <button type="button" className="btn btn-lg btn-accent" disabled={busy} onClick={() => void decide(true)}>{busy ? 'Authorizing…' : 'Authorize'}</button></footer>}
    </article>
  </main>;
}
