import {
  CalendarDays, Check, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Clock3, Globe2, Inbox,
  LogOut, Plus, Search, Settings2, Sun, X,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { request, type Identity, type Workspace } from '../client.ts';
import { realtimeEvent, useRealtime } from '../realtime.ts';
import { Composer, type Draft } from './composer.tsx';
import { Approvals, dateKey, PublicationDetail, PublicationItem, type Publication } from './publications.tsx';
import { SocialSettings } from './social.tsx';
import { AccountDiscovery } from './account-discovery.tsx';
import { InboxView } from './inbox.tsx';
import { BillingView } from './billing.tsx';
import { LifecycleForm, WorkspaceRecovery } from './workspace-lifecycle.tsx';
import { WebhookSettings } from './webhooks.tsx';
import { SecuritySettings } from './security.tsx';
import { AccessSettings } from './access.tsx';
import { Members } from './members.tsx';
import { Logo, setupIcons } from './auth.tsx';

type Page = 'today' | 'calendar' | 'inbox' | 'approvals' | 'settings';
const nav = [{ id: 'today', title: 'Today', icon: Sun }, { id: 'calendar', title: 'Calendar', icon: CalendarDays }, { id: 'inbox', title: 'Inbox', icon: Inbox }, { id: 'approvals', title: 'Approvals', icon: CheckCircle2 }, { id: 'settings', title: 'Settings', icon: Settings2 }] as const;
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase();
const settingsSections = ['Profile', 'Security', 'API keys', 'Agents', 'Webhooks', 'Billing', 'General', 'Members', 'Accounts', 'Transfers and trash'];
const settingsKey = (name: string) => name.toLowerCase().replaceAll(' ', '-');

function Modal({ title, children, onClose, wide }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  return <dialog ref={ref} className={wide ? 'modal wide' : 'modal'} aria-labelledby="modal-heading" onCancel={event => {
    event.preventDefault();
    onClose();
  }}>
    <header><h2 id="modal-heading">{title}</h2><button className="icon-button" aria-label="Close dialog" onClick={onClose}><X size={20} /></button></header>
    {children}
  </dialog>;
}

function ActionForm({ label, inputs, onSave }: {
  label: string;
  inputs: ReactNode;
  onSave: (data: FormData) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try { await onSave(data); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save your changes.'); }
    finally { setBusy(false); }
  }
  return <form className="fields action-form" onSubmit={submit}>{inputs}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="form-actions"><button className="primary" disabled={busy}>{busy ? 'Saving…' : label}</button></div>
  </form>;
}

export function Dashboard({ identity, rewrite, cloud, webhookDelivery }: { identity: Identity; rewrite: boolean; cloud: boolean; webhookDelivery: boolean }) {
  const [params] = useState(() => new URLSearchParams(location.search));
  const [discovery, setDiscovery] = useState(params.get('discovery') ?? '');
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [selected, setSelected] = useState(params.get('workspace') ?? localStorage.getItem('postset.workspace') ?? '');
  const [page, setPage] = useState<Page>(params.has('settings') ? 'settings' : 'today');
  const [section, setSection] = useState(settingsSections.find(name => settingsKey(name) === params.get('settings')) ?? 'Profile');
  const [publications, setPublications] = useState<Publication[]>([]);
  const [viewing, setViewing] = useState<Publication>();
  const [modal, setModal] = useState<'workspace' | 'invite' | 'draft' | 'archive' | 'publication' | 'trash' | 'transfer' | null>(null);
  const [invite, setInvite] = useState<string>();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [editing, setEditing] = useState<Draft>();
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState(0);
  const [setupState, setSetupState] = useState<{ workspaceId: string; connected: boolean; teammate: boolean; agent: boolean }>();
  const [profileName, setProfileName] = useState(identity.user.name);
  const preferences = `postset.calendar.${identity.user.id}`;
  const [sunday, setSunday] = useState(localStorage.getItem(preferences + '.sunday') === 'true');
  const [hour12, setHour12] = useState(localStorage.getItem(preferences + '.hour12') !== 'false');
  const organizationAdmin = identity.organization?.role === 'admin';
  const workspace = workspaces.find(item => item.id === selected);
  const editable = workspaces.filter(item => item.role !== 'viewer' && item.status === 'active');
  const canWrite = workspace ? editable.some(item => item.id === workspace.id) : editable.length > 0;
  const name = workspace?.name ?? identity.organization?.name ?? 'All workspaces';
  const setupWorkspace = workspace ?? workspaces.find(item => item.status === 'active');
  const setupWorkspaceId = setupWorkspace?.id;
  const setup = setupState?.workspaceId === setupWorkspaceId ? setupState : undefined;
  const setupCount = Number(!!setupWorkspace) + Number(!!setup?.connected) + Number(!!setup?.teammate) + Number(!!setup?.agent);

  useEffect(() => {
    if (!organizationAdmin || !setupWorkspaceId || page !== 'today') return;
    let active = true;
    request<{ connected: boolean; teammate: boolean; agent: boolean }>(`/api/v1/workspaces/${setupWorkspaceId}/setup-progress`)
      .then(result => { if (active) setSetupState({ workspaceId: setupWorkspaceId, ...result }); }).catch(() => undefined);
    return () => { active = false; };
  }, [organizationAdmin, setupWorkspaceId, page, revision]);

  useRealtime();
  useEffect(() => {
    const refresh = () => setRevision(value => value + 1);
    window.addEventListener(realtimeEvent, refresh);
    return () => window.removeEventListener(realtimeEvent, refresh);
  }, []);

  useEffect(() => {
    let current = true;
    Promise.all([
      request<{ workspaces: Workspace[] }>('/api/v1/workspaces'),
      request<{ drafts: Draft[] }>('/api/v1/drafts'),
      request<{ posts: Publication[] }>('/api/v1/publications'),
    ]).then(([space, content, schedule]) => {
      if (current) { setWorkspaces(space.workspaces); setDrafts(content.drafts); setPublications(schedule.posts); }
    }).catch(reason => { if (current) setMessage(reason.message); });
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      request<{ posts: Publication[] }>('/api/v1/publications').then(({ posts }) => {
        if (current) setPublications(posts);
      }).catch(() => undefined);
    }, 20000);
    return () => { current = false; window.clearInterval(timer); };
  }, [revision]);

  function select(id: string) {
    localStorage.setItem('postset.workspace', id);
    setSelected(id);
    setMessage('');
  }

  function settings(next: string) {
    setSection(next);
    setPage('settings');
  }

  function settingsGroup(label: string, sections: string[]) {
    return <nav className="nav-card settings-menu" aria-label={`${label} settings`}>
      <h2>{label}</h2>
      {sections.map(item => <button key={item} className={section === item ? 'settings-active' : ''}
        aria-current={section === item ? 'page' : undefined} onClick={() => settings(item)}>{item}</button>)}
    </nav>;
  }

  function edit(draft?: Draft) {
    setEditing(draft);
    setModal('draft');
  }

  function viewPost(post: Publication) {
    setViewing(post);
    setModal('publication');
  }

  const visiblePosts = publications.filter(post => !workspace || post.workspaceId === workspace.id);
  const reviewEnabled = workspaces.some(item => ['admin', 'supervisor'].includes(item.role));
  const inboxEnabled = workspaces.some(item => item.role !== 'viewer');
  const todayPosts = visiblePosts.filter(post => dateKey(post.scheduledAt, workspace?.timezone ?? zone) === dateKey(new Date(), workspace?.timezone ?? zone));
  const visibleDrafts = drafts.filter(draft => !workspace || draft.workspaceId === workspace.id);
  const role = workspace?.role ?? identity.organization?.role;
  const firstName = profileName.trim().split(/\s+/)[0];
  return <div className="shell">
    <aside className="rail">
      <div className="rail-sections">
      <div className="nav-card">
        <div className="rail-brand"><Logo /><span className="pill">{workspace?.name ?? 'Global'}</span></div>
        {canWrite && <button className="primary new-post" onClick={() => edit()}><Plus size={17} /> New post</button>}
        <nav aria-label="Main navigation">
          {nav.filter(item => (item.id !== 'approvals' || reviewEnabled) && (item.id !== 'inbox' || inboxEnabled)).map(({ id, title, icon: Icon }) => <button key={id} aria-current={page === id ? 'page' : undefined}
            className={page === id ? 'nav-active' : ''} onClick={() => setPage(id)}><Icon size={18} /> {title}</button>)}
        </nav>
      </div>
      {page === 'settings' && <>
        {settingsGroup('Account', ['Profile', 'Security', ...(organizationAdmin ? ['API keys', 'Agents',
          ...(webhookDelivery ? ['Webhooks'] : []), ...(cloud ? ['Billing'] : [])] : [])])}
        {settingsGroup('Workspace', ['General', 'Members', 'Accounts', ...(organizationAdmin ? ['Transfers and trash'] : [])])}
      </>}
      </div>
      <details className="workspace-menu">
        <summary><span className="avatar">{initials(profileName)}</span>
          <span><strong>{profileName}</strong><small>{workspace?.name ?? 'All workspaces'}</small></span><ChevronDown size={16} /></summary>
        <div className="workspace-options">
          <button onClick={() => select('')}><Globe2 size={16} /> All workspaces {!workspace && <Check size={15} />}</button>
          {workspaces.map(item => <button key={item.id} onClick={() => select(item.id)}>{item.name}{item.id === selected && <Check size={15} />}</button>)}
          {organizationAdmin && <button onClick={() => setModal('workspace')}><Plus size={16} /> Create workspace</button>}
          <button onClick={() => settings('Profile')}><Settings2 size={16} /> Account settings</button>
          <button onClick={async () => {
            try { await request('/api/auth/sign-out', {}); location.assign('/login'); }
            catch (reason) { setMessage(reason instanceof Error ? reason.message : 'Could not sign out.'); }
          }}><LogOut size={16} /> Sign out</button>
        </div>
      </details>
    </aside>
    <main className="workspace-main">
      {message && <p className="error page-message" role="alert">{message}</p>}
      {page === 'today' && <>
        <header className="workspace-header">
          <small>{new Intl.DateTimeFormat('en', { weekday: 'long', month: 'long', day: 'numeric', timeZone: workspace?.timezone ?? zone }).format(new Date())}</small>
          <h1>{todayPosts.length ? `Today, ${firstName}` : `Welcome to Postset, ${firstName}`}</h1>
          <div className="subheader"><p>{workspace ? `Activity for ${name}.` : 'See what’s happening across your workspaces.'}</p>{role && <span className="pill capitalize">{role}</span>}</div>
        </header>
        <div className="dashboard-body">
          {organizationAdmin && setupCount < 4 && <section className="panel setup">
            <div className="panel-heading"><div><h2>Set up {setupWorkspace?.name ?? name}</h2><p>Get your workspace ready for the team.</p></div>
              <span className="progress"><progress value={setupCount} max={4} aria-label="Workspace setup progress" />{setupCount} of 4</span></div>
            {[
              { title: 'Create your workspace', done: !!setupWorkspace, text: setupWorkspace ? 'Workspace created' : 'Give your team a place to work', label: setupWorkspace ? '' : 'Create', action: () => setModal('workspace') },
              { title: 'Connect your social accounts', done: !!setup?.connected, text: setup?.connected ? 'A social account is connected' : 'Connect an account to publish', label: setupWorkspace ? 'View accounts' : '', action: () => { if (setupWorkspace) select(setupWorkspace.id); settings('Accounts'); } },
              { title: 'Invite your team', done: !!setup?.teammate, text: setup?.teammate ? 'A teammate joined' : 'Add Supervisors, Editors or Viewers', label: setupWorkspace?.status === 'active' ? 'Invite' : '', action: () => { if (setupWorkspace) select(setupWorkspace.id); setInvite(undefined); setModal('invite'); } },
              { title: 'Connect an agent', done: !!setup?.agent, text: setup?.agent ? 'An agent is authorized' : 'Connect a remote MCP client', label: 'Agents', action: () => settings('Agents') },
            ].map((item, index) => {
              const Icon = setupIcons[index];
              return <div className={`setup-step ${index === 1 ? 'highlight' : ''}`} key={item.title}>
                <span className={item.done ? 'step-done' : 'step-number'}>{item.done ? <Check size={15} /> : index + 1}</span>
                <span className="step-icon"><Icon size={17} /></span><div><strong>{item.title}</strong><p>{item.text}</p></div>
                {item.label && <button className={index === 1 ? 'primary' : 'secondary'} onClick={item.action}>{item.label}</button>}
              </div>;
            })}
          </section>}
          <div className="today-grid">
            <section className="panel"><div className="panel-heading"><h2>Going out today</h2></div>
                {!todayPosts.length && <div className="empty-box"><CalendarDays size={21} /><p>Your scheduled posts will show here.</p></div>}
              {todayPosts.map(post => <PublicationItem key={post.id} post={post} hour12={hour12} chosen={() => viewPost(post)} />)}
            </section>
            <section className="panel"><div className="panel-heading"><h2>Recent drafts</h2></div>
              {!visibleDrafts.length && <div className="empty-box"><Inbox size={21} /><p>No drafts yet.</p></div>}
              {visibleDrafts.slice(0, 5).map(draft => <button key={draft.id} className="draft-row" onClick={() => edit(draft)}>{draft.body || 'Untitled draft'}<ChevronRight size={16} /></button>)}
            </section>
          </div>
        </div>
      </>}
      {page === 'calendar' && <Calendar drafts={visibleDrafts} posts={visiblePosts} edit={edit} viewPost={viewPost}
        timezone={workspace?.timezone ?? zone} sunday={sunday} hour12={hour12} />}
      {page === 'inbox' && <InboxView key={workspace?.id ?? 'global'} workspaceId={workspace?.id} identity={identity} />}
      {page === 'approvals' && <Approvals posts={visiblePosts} select={viewPost} />}
      {page === 'settings' && <>
        <header className="workspace-header"><h1>{section}</h1></header>
        <div className="settings-layout">
          {section === 'Profile' ? <div className="profile-layout">
            <section className="panel profile-banner" aria-label="Account summary">
              <span className="avatar profile-avatar">{initials(profileName)}</span>
              <div><h2>{profileName}</h2><p>{identity.user.email}
                {identity.user.emailVerified && <span className="pill verified"><Check size={12} /> Verified</span>}</p>
              </div>
            </section>
            <section className="panel settings-content">
              <div className="panel-heading"><h2>Personal info</h2></div>
              <ActionForm label="Save changes" inputs={<label className="field">Full name
                <input required name="name" autoComplete="name" defaultValue={profileName} maxLength={100} />
              </label>} onSave={async data => {
                const name = String(data.get('name')).trim();
                if (!name) throw new Error('Enter your name.');
                await request('/api/auth/update-user', { name });
                setProfileName(name);
                setMessage('');
              }} />
            </section>
            <section className="panel settings-content fields">
              <h2>Time &amp; calendar</h2>
              <p className="profile-time"><Clock3 size={15} />{new Intl.DateTimeFormat('en', { timeZone: workspace?.timezone ?? zone,
                hour: 'numeric', minute: '2-digit', hour12, timeZoneName: 'short' }).format(new Date())} · {workspace?.timezone ?? zone}</p>
              <div className="profile-preferences">
                <label className="field">Week starts on <select value={sunday ? 'sunday' : 'monday'} onChange={event => {
                  const value = event.target.value === 'sunday';
                  localStorage.setItem(preferences + '.sunday', String(value)); setSunday(value);
                }}><option value="monday">Monday</option><option value="sunday">Sunday</option></select></label>
                <label className="field">Time format <select value={hour12 ? '12' : '24'} onChange={event => {
                  const value = event.target.value === '12';
                  localStorage.setItem(preferences + '.hour12', String(value)); setHour12(value);
                }}><option value="12">12-hour</option><option value="24">24-hour</option></select></label>
              </div>
            </section>
            <section className="panel settings-content profile-workspaces">
              <div className="panel-heading"><h2>Your workspaces</h2></div>
              {workspaces.map(item => <button key={item.id} className="profile-workspace" onClick={() => { select(item.id); settings('General'); }}>
                <span className="avatar">{initials(item.name)}</span><strong>{item.name}</strong><span className="pill capitalize">{item.role}</span>
              </button>)}
            </section>
          </div> : <section className="panel settings-content">
            {section === 'Billing' && cloud && organizationAdmin && <BillingView />}
            {section === 'Webhooks' && webhookDelivery && organizationAdmin && <WebhookSettings workspaces={workspaces} />}
            {section === 'Security' && <SecuritySettings />}
            {(section === 'Agents' || section === 'API keys') && (organizationAdmin
              ? <AccessSettings key={section} kind={section === 'Agents' ? 'agent' : 'api_key'} workspaces={workspaces} />
              : <p>Ask an organization admin to manage access.</p>)}
            {section === 'General' && (workspace ? <>
              <dl><dt>Name</dt><dd>{workspace.name}</dd><dt>Timezone</dt><dd>{workspace.timezone}</dd><dt>Status</dt><dd className="capitalize">{workspace.status}</dd></dl>
              {organizationAdmin && <div className="action-links">
                <button className="secondary" onClick={() => setModal('archive')}>{workspace.status === 'archived' ? 'Restore workspace' : 'Archive workspace'}</button>
                {workspace.status === 'active' && <button className="secondary" onClick={() => setModal('transfer')}>Transfer workspace</button>}
                <button className="secondary" onClick={() => setModal('trash')}>Move to trash</button>
              </div>}
            </> : <p>Select a workspace to view its settings.</p>)}
            {section === 'Transfers and trash' && organizationAdmin && identity.organization && <WorkspaceRecovery
              organizationId={identity.organization.organizationId} revision={revision} changed={() => setRevision(value => value + 1)} />}
            {section === 'Members' && (!workspace ? <p>Select a workspace to manage invitations.</p>
              : organizationAdmin ? <Members key={workspace.id} workspace={workspace} revision={revision}
                onInvite={() => { setInvite(undefined); setModal('invite'); }} />
                : <p>Ask an organization admin to manage invitations and members.</p>)}
            {section === 'Accounts' && (workspace ? discovery && workspace.id === params.get('workspace')
              ? <AccountDiscovery workspace={workspace.id} discovery={discovery} finish={() => { setDiscovery(''); setRevision(value => value + 1); }} cancel={() => setDiscovery('')} />
              : <SocialSettings key={workspace.id} workspace={workspace} notice={params.get('connection')} />
              : <p>Select a workspace to view its social connections.</p>)}
          </section>}
        </div>
      </>}
    </main>
    {modal && <Modal wide={modal === 'draft'} title={modal === 'workspace' ? 'Create workspace' : modal === 'invite' ? 'Invite a teammate' : modal === 'archive' ? 'Workspace status' : modal === 'publication' ? 'Publication details' : modal === 'trash' ? 'Move workspace to trash' : modal === 'transfer' ? 'Transfer workspace' : editing ? 'Draft' : 'New post'} onClose={() => setModal(null)}>
      {modal === 'workspace' && <ActionForm label="Create workspace" inputs={<label className="field">Workspace name <input name="name" required maxLength={100} /></label>}
        onSave={async data => {
          const result = await request<{ workspace: Workspace }>('/api/v1/workspaces', { name: data.get('name'), timezone: zone });
          select(result.workspace.id);
          setRevision(i => i + 1);
          setModal(null);
        }} />}
      {modal === 'invite' && (invite ? <div className="action-form"><p>Share this one-use link with your teammate.</p>
        <label className="field">Invitation link <input value={invite} readOnly onFocus={event => event.currentTarget.select()} /></label></div>
        : <ActionForm label="Create invitation" inputs={<>
          <label className="field">Teammate email <input name="email" type="email" required autoComplete="email" /></label>
          <label className="field">Role <select name="role"><option value="editor">Editor</option><option value="supervisor">Supervisor</option><option value="viewer">Viewer</option></select></label>
        </>} onSave={async data => {
          const result = await request<{ url: string }>(`/api/v1/workspaces/${workspace?.id}/invitations`, Object.fromEntries(data));
          setInvite(result.url);
          setRevision(i => i + 1);
        }} />)}
      {modal === 'archive' && workspace && <ActionForm
        label={workspace.status === 'archived' ? 'Restore workspace' : 'Archive workspace'}
        inputs={<p>{workspace.status === 'archived' ? 'Members will be able to edit drafts again.' : 'Members can still read this workspace. Drafts and uploads become read-only.'}</p>}
        onSave={async () => {
          await request(`/api/v1/workspaces/${workspace.id}/status`, { archived: workspace.status === 'active' });
          setRevision(i => i + 1);
          setModal(null);
        }} />}
      {modal === 'publication' && viewing && <PublicationDetail post={publications.find(post => post.id === viewing.id) ?? viewing}
        onChange={() => { setModal(null); setRevision(value => value + 1); }} />}
      {(modal === 'trash' || modal === 'transfer') && workspace && <LifecycleForm workspace={workspace} action={modal}
        saved={() => { if (modal === 'trash') select(''); setRevision(value => value + 1); setModal(null); setSection('Transfers and trash'); }} />}
      {modal === 'draft' && <Composer draft={editing} workspaces={editing ? workspaces.filter(item => item.id === editing.workspaceId) : editable}
        selected={selected} rewrite={rewrite} onDraftSaved={draft =>
          setDrafts(previous => [draft, ...previous.filter(item => item.id !== draft.id)])} onSave={() => {
          setRevision(i => i + 1);
          setModal(null);
        }} />}

    </Modal>}
  </div>;
}

function Calendar({ drafts, posts, edit, viewPost, timezone, sunday, hour12 }: {
  drafts: Draft[]; posts: Publication[]; edit: (entry: Draft) => void; viewPost: (publication: Publication) => void; timezone: string;
  sunday: boolean; hour12: boolean;
}) {
  const [view, setView] = useState('Week');
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [chosenDate, setChosenDate] = useState('');
  const [account, setAccount] = useState('');
  const parts = new Intl.DateTimeFormat('en', { timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(new Date());
  const part = (type: 'year' | 'month' | 'day') => Number(parts.find(item => item.type === type)?.value);
  const date = new Date(Date.UTC(part('year'), part('month') - 1, part('day')));
  const anchor = chosenDate ? new Date(chosenDate + 'T00:00:00Z') : date;
  const dayCount = view === 'Day' ? 1 : view === 'Week' ? 7 : 0;
  const period = view === 'Month'
    ? new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + offset, 1))
    : new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate() + offset * dayCount));
  const weekOffset = sunday ? 0 : 6;
  if (view === 'Week') period.setUTCDate(period.getUTCDate() - ((period.getUTCDay() + weekOffset) % 7));
  const monthStart = new Date(period);
  if (view === 'Month') monthStart.setUTCDate(1 - ((period.getUTCDay() + weekOffset) % 7));
  const dates = Array.from({ length: dayCount || 42 }, (_, day) =>
    new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth(), monthStart.getUTCDate() + day)));
  const shown = drafts.filter(entry => entry.body.toLowerCase().includes(search.trim().toLowerCase()));
  const accounts = new Map(posts.flatMap(post => post.targets.map(target => [target.accountId, target.label] as const)));
  const visible = posts.filter(post => post.body.toLowerCase().includes(search.trim().toLowerCase())
    && (!account || post.targets.some(target => target.accountId === account)));
  return <>
    <header className="workspace-header calendar-header">
      <div><h1>Calendar</h1><p>{timezone}</p></div>
      <div className="calendar-controls">
        <label className="calendar-search"><Search size={16} /><input value={search} onChange={event => setSearch(event.target.value)} aria-label="Search posts" placeholder="Search posts" /></label>
        <button className="secondary" onClick={() => { setOffset(0); setChosenDate(''); }}>Today</button>
        <label><span className="sr-only">Calendar view</span><select value={view} onChange={event => { setView(event.target.value); setOffset(0); }}>{['Day', 'Week', 'Month'].map(item => <option key={item}>{item}</option>)}</select></label>
      </div>
    </header>
    <div className="calendar-body">
      <aside className="panel calendar-side">
        {!!accounts.size && <label className="field calendar-accounts">Accounts<select value={account} onChange={event => setAccount(event.target.value)}>
          <option value="">All accounts</option>{Array.from(accounts, ([id, label]) => <option value={id} key={id}>{label}</option>)}</select></label>}
        <h2>Drafts</h2>{shown.length === 0 && <p>No drafts to show.</p>}
        {shown.map(draft => <button key={draft.id} className="draft-row" onClick={() => edit(draft)}>{draft.body || 'Untitled draft'}</button>)}
      </aside>
      <section className="panel calendar-panel">
        <div className="calendar-toolbar"><button className="icon-button" aria-label="Previous period" onClick={() => setOffset(n => n - 1)}><ChevronLeft size={19} /></button>
          <label className="period-picker">
            <h2>{new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC', ...(view === 'Day' ? { day: 'numeric' } : {}) }).format(period)}</h2>
            <input type="date" aria-label="Go to date" value={period.toISOString().slice(0, 10)}
              onChange={event => { if (event.target.value) { setChosenDate(event.target.value); setOffset(0); } }} /></label>
          <button className="icon-button" aria-label="Next period" onClick={() => setOffset(n => n + 1)}><ChevronRight size={19} /></button></div>
        <div className={`calendar-grid ${view.toLowerCase()}`}>{dates.map(day => <div key={day.toISOString()} className={day.getUTCMonth() !== period.getUTCMonth() ? 'out-of-month' : ''}>
          <time dateTime={day.toISOString().slice(0, 10)}>
            <span>{new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: 'UTC' }).format(day)}</span><strong className={day.getTime() === date.getTime() ? 'is-today' : ''}>{day.getUTCDate()}</strong>
          </time>
          {visible.filter(post => dateKey(post.scheduledAt, timezone) === day.toISOString().slice(0, 10))
            .map(post => <PublicationItem key={post.id} post={post} hour12={hour12} chosen={() => viewPost(post)} />)}
        </div>)}</div>
      </section>
    </div>
  </>;
}
