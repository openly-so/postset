import { ChevronDown, Info, Link2, MoreHorizontal, Plus, Search, X } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { request, type Identity, type Workspace } from '../client.ts';
import { PageHeader } from '../ui.tsx';
import { ago } from './access.tsx';
import { Modal } from './dashboard.tsx';
import { Toggle } from './workspace-general.tsx';

type Role = 'admin' | 'supervisor' | 'editor' | 'viewer';
type Member = { id: string; name: string; email: string; image: string | null; role: Role; accountScope: string[] | null; canSelfApprove: boolean; lastActive: string | null };
type Invitation = { id: string; email: string; name: string | null; role: Exclude<Role, 'admin'>; expiresAt: string; createdAt: string; invitedBy: string | null; accountScope: string[] | null };
type Account = { id: string; label: string; provider: string; username: string | null };
type Result = { members: Member[]; invitations: Invitation[]; accounts: Account[] };

const roleNames: Record<Role, string> = { admin: 'Admin', supervisor: 'Supervisor', editor: 'Editor', viewer: 'Viewer' };
const roleHelp: Record<Exclude<Role, 'admin'>, string> = {
  supervisor: 'Approves and publishes posts, and manages the inbox.',
  editor: 'Can create and schedule posts. Needs approval if enabled.',
  viewer: 'Sees the calendar and analytics. Can’t change anything.',
};
const tones = ['#e2e8f0', '#dbeafe', '#fde2d4', '#dcfce7', '#f3e8ff', '#fef3c7'];
const tone = (name: string) => tones[[...name].reduce((sum, character) => sum + character.charCodeAt(0), 0) % tones.length];
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toUpperCase() || '?';
const fail = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;

export function Person({ name, email, image, you, size = 36 }: { name: string; email: string; image?: string | null; you?: boolean; size?: number }) {
  return <span className="mb-person">
    {image ? <img src={image} alt="" style={{ width: size, height: size }} className="mb-avatar" />
      : <span className="mb-avatar" style={{ width: size, height: size, background: tone(name) }}>{initials(name)}</span>}
    <span className="mb-who"><b>{name}{you && <span> (you)</span>}</b><small>{email}</small></span></span>;
}

/** A dropdown with checkboxes that picks every account or a few of them. */
export function AccountPicker({ accounts, value, change, disabled, className = 'select-btn' }: {
  accounts: Account[]; value: string[] | null; change: (value: string[] | null) => void; disabled?: boolean; className?: string;
}) {
  const [open, setOpen] = useState(false);
  const total = accounts.length;
  const label = value === null ? (total ? `All ${total} account${total === 1 ? '' : 's'}` : 'All accounts') : `${value.length} account${value.length === 1 ? '' : 's'}`;
  return <span className="sec-menu-wrap"><button type="button" className={`${className} mb-picker`} disabled={disabled} aria-expanded={open} onClick={() => setOpen(!open)}>
    {label}{className.includes('select-btn') && <ChevronDown size={14} />}</button>
    {open && <span className="sec-menu oc-accounts">
      <label><input type="checkbox" checked={value === null} onChange={event => change(event.target.checked ? null : [])} /><b>All accounts</b></label>
      {accounts.map(account => <label key={account.id}><input type="checkbox" checked={value === null || value.includes(account.id)} onChange={event => {
        const next = new Set(value ?? accounts.map(item => item.id));
        if (event.target.checked) next.add(account.id); else next.delete(account.id);
        change(next.size === total ? null : [...next]);
      }} />{account.label}<small>{account.username ? `@${account.username.replace(/^@/, '')}` : account.provider}</small></label>)}
      <button type="button" className="btn btn-sm" disabled={value?.length === 0} onClick={() => setOpen(false)}>Done</button></span>}</span>;
}

function Menu({ label, items }: { label: string; items: { text: string; danger?: boolean; run: () => void }[] }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return <span />;
  return <span className="sec-menu-wrap"><button type="button" className="sec-more" aria-label={`Options for ${label}`} aria-expanded={open} onClick={() => setOpen(!open)}><MoreHorizontal size={16} /></button>
    {open && <span className="sec-menu" role="menu">{items.map(item => <button key={item.text} type="button" role="menuitem" className={item.danger ? 'danger' : ''}
      onClick={() => { setOpen(false); item.run(); }}>{item.text}</button>)}</span>}</span>;
}

export function Members({ workspace, identity, onInvite, revision, cloud }: { cloud: boolean; workspace: Workspace; identity: Identity; onInvite: () => void; revision: number }) {
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [updated, setUpdated] = useState(0);
  const [tab, setTab] = useState<'members' | 'invites'>('members');
  const [query, setQuery] = useState('');
  const refresh = () => setUpdated(value => value + 1);
  useEffect(() => {
    let current = true;
    request<Result>(`/api/v1/workspaces/${workspace.id}/members`).then(value => { if (current) { setResult(value); setError(''); } })
      .catch(reason => { if (current) setError(reason.message); });
    return () => { current = false; };
  }, [workspace.id, revision, updated]);

  async function save(member: Member, patch: Partial<Pick<Member, 'role' | 'accountScope' | 'canSelfApprove'>>) {
    const next = { role: member.role, accountScope: member.accountScope, canSelfApprove: member.canSelfApprove, ...patch };
    if (next.role !== 'editor') next.canSelfApprove = false;
    if (next.role === 'admin' && member.role !== 'admin' && !window.confirm(`Make ${member.name} an Admin? Admins manage ${cloud ? 'billing, ' : ''}members and every workspace in your organization.`)) return;
    setError(''); setNotice('');
    setResult(previous => previous && { ...previous, members: previous.members.map(item => item.id === member.id ? { ...item, ...next } : item) });
    try { await request(`/api/v1/workspaces/${workspace.id}/members/${encodeURIComponent(member.id)}`, next); }
    catch (reason) { setError(fail(reason, 'Could not update the member.')); }
    refresh();
  }
  async function act(path: string, value: unknown, done: string) {
    setError(''); setNotice('');
    try { await request(path, value); setNotice(done); refresh(); } catch (reason) { setError(fail(reason, 'Something went wrong.')); }
  }

  const words = query.trim().toLowerCase();
  const match = (text: string) => !words || text.toLowerCase().includes(words);
  const members = (result?.members ?? []).filter(member => match(`${member.name} ${member.email}`));
  const invites = (result?.invitations ?? []).filter(invite => match(`${invite.name ?? ''} ${invite.email}`));
  const accounts = result?.accounts ?? [];
  return <>
    <PageHeader title="Members">{workspace.status === 'active' && <button type="button" className="btn btn-dark tall" onClick={onInvite}><Plus size={15} />Invite members</button>}</PageHeader>
    <div className="page-body">
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}
      <div className="mb-bar">
        <div className="segmented" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'members'} aria-pressed={tab === 'members'} onClick={() => setTab('members')}>Members <em>{result?.members.length ?? ''}</em></button>
          <button type="button" role="tab" aria-selected={tab === 'invites'} aria-pressed={tab === 'invites'} onClick={() => setTab('invites')}>Pending invites <em>{result?.invitations.length ?? ''}</em></button></div>
        <span className="page-spacer" />
        <label className="mb-search"><Search size={14} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search members…" aria-label="Search members" /></label>
      </div>
      {!result && !error && <p className="muted" role="status">Loading members…</p>}
      {result && tab === 'members' && <section className="panel ac-table-card">
        <div className="ac-table" role="table" aria-label="Members">
          <div className="ac-row ac-head mb-cols" role="row"><span role="columnheader">MEMBER</span><span role="columnheader">ROLE</span><span role="columnheader">ACCOUNTS</span>
            <span role="columnheader">AUTO-APPROVE</span><span role="columnheader">LAST ACTIVE</span><span role="columnheader" /></div>
          {members.map(member => {
            const you = member.id === identity.user.id;
            return <div className="ac-row mb-cols" role="row" key={member.id}>
              <span role="cell"><Person name={member.name} email={member.email} image={member.image} you={you} /></span>
              <span role="cell"><label className="select-btn mb-role"><span className="sr-only">Role for {member.name}</span>
                <select value={member.role} disabled={you && member.role === 'admin'} onChange={event => void save(member, { role: event.target.value as Role })}>
                  {(Object.keys(roleNames) as Role[]).map(role => <option key={role} value={role}>{roleNames[role]}</option>)}</select><ChevronDown size={14} /></label></span>
              <span role="cell">{member.role === 'admin' ? <span className="select-btn mb-static">{accounts.length ? `All ${accounts.length} accounts` : 'All accounts'}</span>
                : <AccountPicker accounts={accounts} value={member.accountScope} change={accountScope => { if (accountScope?.length !== 0) void save(member, { accountScope }); }} />}</span>
              <span role="cell">{member.role === 'editor' ? <Toggle on={member.canSelfApprove} label={`Auto-approve posts by ${member.name}`} onChange={canSelfApprove => void save(member, { canSelfApprove })} />
                : <span className="ac-muted">–</span>}</span>
              <span role="cell" className="ac-muted">{you ? 'Now' : member.lastActive ? ago(member.lastActive).replace(/^Just now$/, 'Now') : 'Not yet'}</span>
              <span role="cell"><Menu label={member.name} items={member.role === 'admin' || you ? [] : [{ text: 'Remove from workspace', danger: true, run: () => {
                if (window.confirm(`Remove ${member.name} from ${workspace.name}? They keep their Postset account.`)) {
                  void act(`/api/v1/workspaces/${workspace.id}/members/${encodeURIComponent(member.id)}/remove`, {}, `${member.name} was removed.`);
                }
              } }]} /></span>
            </div>;
          })}
          {!members.length && <p className="ac-empty">No members match your search.</p>}
        </div>
      </section>}
      {result && tab === 'invites' && <section className="panel ac-table-card">
        <div className="ac-table" role="table" aria-label="Pending invites">
          <div className="ac-row ac-head mb-invite-cols" role="row"><span role="columnheader">PERSON</span><span role="columnheader">ROLE</span><span role="columnheader">INVITED</span>
            <span role="columnheader">EXPIRES</span><span role="columnheader" /></div>
          {invites.map(invite => <div className="ac-row mb-invite-cols" role="row" key={invite.id}>
            <span role="cell"><Person name={invite.name || invite.email.split('@')[0]} email={invite.email} /></span>
            <span role="cell"><span className="pill">{roleNames[invite.role]}</span></span>
            <span role="cell" className="ac-muted">{ago(invite.createdAt)}{invite.invitedBy ? ` by ${invite.invitedBy}` : ''}</span>
            <span role="cell" className="ac-muted">{new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(invite.expiresAt))}</span>
            <span role="cell"><Menu label={invite.email} items={[
              { text: 'Send a new link', run: async () => {
                try {
                  const sent = await request<{ invitations: { url: string }[]; emailed: boolean }>(`/api/v1/workspaces/${workspace.id}/invitations/batch`, {
                    people: [{ email: invite.email, name: invite.name ?? undefined }], role: invite.role, accountScope: invite.accountScope, canSelfApprove: false, send: true,
                  });
                  if (!sent.emailed) await navigator.clipboard.writeText(sent.invitations[0].url);
                  setNotice(sent.emailed ? `A new invitation was emailed to ${invite.email}.` : 'A new invitation link was copied. The old link no longer works.');
                  refresh();
                } catch (reason) { setError(fail(reason, 'Could not create a new link.')); }
              } },
              { text: 'Revoke invite', danger: true, run: () => void act(`/api/v1/workspaces/${workspace.id}/invitations/${invite.id}/revoke`, {}, `The invitation for ${invite.email} was revoked.`) },
            ]} /></span>
          </div>)}
          {!invites.length && <p className="ac-empty">{query ? 'No invites match your search.' : 'No pending invites.'}</p>}
        </div>
      </section>}
      {result && tab === 'members' && <p className="mb-note"><Info size={15} /><span><b>Auto-approve</b> applies to Editors. Admins and Supervisors can always publish and approve.</span></p>}
    </div>
  </>;
}

type Row = { name: string; email: string };

/** Invites one or more people to a workspace. In workspace setup it shows Skip and Back instead of Cancel. */
export function InviteForm({ workspace, identity, email, close, done, setup }: {
  workspace: Workspace; identity: Identity; email: boolean; close: () => void; done: () => void;
  setup?: { back: () => void; skip: () => void };
}) {
  const [rows, setRows] = useState<Row[]>([{ name: '', email: '' }, { name: '', email: '' }]);
  const [role, setRole] = useState<Exclude<Role, 'admin'>>('editor');
  const [scope, setScope] = useState<string[] | null>(null);
  const [team, setTeam] = useState<Result>();
  const [links, setLinks] = useState<{ email: string; url: string }[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let live = true;
    request<Result>(`/api/v1/workspaces/${workspace.id}/members`).then(value => { if (live) setTeam(value); }).catch(() => undefined);
    return () => { live = false; };
  }, [workspace.id]);
  const people = rows.filter(row => row.email.trim());
  const valid = people.every(row => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email.trim()));

  async function invite(send: boolean) {
    if (!people.length) { setError('Add at least one email.'); return null; }
    if (!valid) { setError('Check the email addresses.'); return null; }
    setBusy(true); setError('');
    try {
      const result = await request<{ invitations: { email: string; url: string }[]; emailed: boolean }>(`/api/v1/workspaces/${workspace.id}/invitations/batch`, {
        people: people.map(row => ({ email: row.email.trim(), name: row.name.trim() || undefined })), role, accountScope: scope, canSelfApprove: false, send,
      });
      return result;
    } catch (reason) { setError(fail(reason, 'Could not create the invitations.')); return null; }
    finally { setBusy(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (setup && !people.length) { done(); return; }
    const result = await invite(email);
    if (!result) return;
    if (result.emailed) done(); else setLinks(result.invitations);
  }
  async function copyLink() {
    const result = await invite(false);
    if (!result) return;
    await navigator.clipboard.writeText(result.invitations.map(item => people.length > 1 ? `${item.email}: ${item.url}` : item.url).join('\n'));
    setCopied(true); setLinks(result.invitations);
  }

  if (links) return <div className="iv-body">
    <p>{copied ? 'Copied. ' : ''}Share each link with the person it’s for. A link works once, for that email, for 7 days.</p>
    <div className="iv-links">{links.map(link => <label key={link.email} className="field">{link.email}<input className="input" readOnly value={link.url} onFocus={event => event.currentTarget.select()} /></label>)}</div>
    <footer className="iv-foot"><span className="page-spacer" /><button type="button" className="btn btn-lg btn-accent" onClick={done}>{setup ? 'Finish setup' : 'Done'}</button></footer>
  </div>;

  const count = people.length;
  return <form className="iv-body" onSubmit={submit}>
    <div className="iv-people">
      <div className="iv-row iv-labels"><span>Name</span><span>Email</span><span /></div>
      {rows.map((row, index) => <div className="iv-row" key={index}>
        <input className="input" value={row.name} maxLength={100} placeholder="Jordan Lee" aria-label={`Name ${index + 1}`} onChange={event => setRows(rows.map((item, at) => at === index ? { ...item, name: event.target.value } : item))} />
        <input className="input" type="email" value={row.email} placeholder="jordan@company.com" aria-label={`Email ${index + 1}`} onChange={event => setRows(rows.map((item, at) => at === index ? { ...item, email: event.target.value } : item))} />
        <button type="button" className="iv-remove" aria-label={`Remove person ${index + 1}`} disabled={rows.length === 1} onClick={() => setRows(rows.filter((_, at) => at !== index))}><X size={13} /></button>
      </div>)}
      {rows.length < 20 && <button type="button" className="link-action iv-add" onClick={() => setRows([...rows, { name: '', email: '' }])}><Plus size={14} />Add another person</button>}
    </div>
    <div className="iv-grid">
      <label className="iv-field"><b>Role</b><select className="input select" value={role} onChange={event => setRole(event.target.value as typeof role)}>
        <option value="editor">Editor</option><option value="supervisor">Supervisor</option><option value="viewer">Viewer</option></select>
        <span>{roleHelp[role]}</span></label>
      <div className="iv-field"><b>Access to accounts</b>
        {team ? <AccountPicker accounts={team.accounts} value={scope} change={value => setScope(value?.length === 0 ? scope : value)} className="input select iv-picker" />
          : <span className="input select iv-picker">All accounts</span>}
        <span>Limit to specific accounts if needed.</span></div>
    </div>
    {team && <div className="iv-team"><span className="acc-label">IN THIS WORKSPACE · {team.members.length}</span>
      {team.members.slice(0, 5).map(member => <div key={member.id} className="iv-member"><Person name={member.name} email={member.email} image={member.image} you={member.id === identity.user.id} size={34} />
        <b>{roleNames[member.role]}</b></div>)}
      {team.members.length > 5 && <span className="muted small">and {team.members.length - 5} more</span>}</div>}
    {error && <p className="error" role="alert">{error}</p>}
    <footer className="iv-foot">
      <button type="button" className="ib-link iv-copy" disabled={busy || !count} onClick={() => void copyLink()}><Link2 size={14} />{copied ? 'Copied' : count > 1 ? 'Copy invite links' : 'Copy invite link'}</button>
      <span className="page-spacer" />
      {setup ? <><button type="button" className="btn btn-lg ghost" onClick={setup.skip}>Skip for now</button><button type="button" className="btn btn-lg" onClick={setup.back}>Back</button></>
        : <button type="button" className="btn btn-lg" onClick={close}>Cancel</button>}
      <button className="btn btn-lg btn-accent" disabled={busy}>{busy ? 'Sending…' : setup ? 'Finish setup' : !email ? `Create ${count > 1 ? `${count} invites` : 'invite'}` : `Send ${count > 1 ? `${count} invites` : 'invite'}`}</button>
    </footer>
  </form>;
}

export function DialogHead({ title, subtitle, close }: { title: string; subtitle: ReactNode; close: () => void }) {
  return <header className="iv-head"><div><h2 id="modal-heading">{title}</h2><p>{subtitle}</p></div>
    <button type="button" className="sq-btn" aria-label="Close dialog" onClick={close}><X size={16} /></button></header>;
}

export function InviteDialog({ workspace, identity, email, close, cloud }: { cloud: boolean; workspace: Workspace; identity: Identity; email: boolean; close: () => void }) {
  return <Modal onClose={close} className="iv-modal">
    <DialogHead title={`Invite members to ${workspace.name}`} subtitle={cloud ? 'No per-seat pricing: invite your whole team.' : 'Invite your whole team.'} close={close} />
    <InviteForm workspace={workspace} identity={identity} email={email} close={close} done={close} />
  </Modal>;
}
