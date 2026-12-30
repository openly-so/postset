import { Temporal } from '@js-temporal/polyfill';
import {
  CalendarDays, ChartColumn, Check, ChevronsUpDown, CircleCheck, Inbox, ListOrdered, LogOut, Plus, Search, SlidersVertical, Sun,
  User, UserPlus, X,
} from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { request, type Identity, type Workspace } from '../client.ts';
import { realtimeEvent, useRealtime } from '../realtime.ts';
import { Avatar, WorkspaceMark } from '../ui.tsx';
import { Composer, type Draft } from './composer.tsx';
import { outsideRect } from './modal-dismiss.ts';
import { Approvals, dateKey, PublicationDetail, type Publication } from './publications.tsx';
import { Logo } from './auth.tsx';
import { Today, type Go } from './today.tsx';
import { CalendarPage } from './calendar.tsx';
import { InboxView, XDirectInbox } from './inbox.tsx';
import { InboxLocked } from './inbox-locked.tsx';
import { WorkspaceSetup } from './workspace-setup.tsx';
import { WorkspaceRecovery } from './workspace-lifecycle.tsx';
import { InviteDialog } from './members.tsx';
import { setupKey } from './accounts.tsx';
import { Settings, settingsSections, type Section } from './settings.tsx';
import { LifecycleForm } from './workspace-lifecycle.tsx';
import { AnalyticsPage } from './analytics-page.tsx';
import { QueuePage } from './queue.tsx';
import { splitQueue } from './queue-groups.ts';

type Page = 'today' | 'calendar' | 'queue' | 'inbox' | 'approvals' | 'analytics' | 'settings';
const sectionKey = (name: string) => name.toLowerCase().replaceAll(' ', '-');

export function Modal({ title, children, onClose, onDismiss = onClose, dismissOnBackdrop, wide, className = '' }: {
  title?: ReactNode; children: ReactNode; onClose: () => void; onDismiss?: () => void; dismissOnBackdrop?: boolean; wide?: boolean; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressed = useRef(false);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  // A text selection that starts inside and ends outside must not close the dialog.
  const outside = (event: { clientX: number; clientY: number }) =>
    !!ref.current && outsideRect(ref.current.getBoundingClientRect(), event.clientX, event.clientY);
  return <dialog ref={ref} className={`modal ${wide ? 'wide' : ''} ${className}`} aria-labelledby="modal-heading" onCancel={event => {
    event.preventDefault();
    onDismiss();
  }} onPointerDown={dismissOnBackdrop ? event => { pressed.current = outside(event); } : undefined}
  onClick={dismissOnBackdrop ? event => {
    const start = pressed.current;
    pressed.current = false;
    if (start && outside(event)) onDismiss();
  } : undefined}>
    {title !== undefined && <header><h2 id="modal-heading">{title}</h2><button className="icon-btn" aria-label="Close dialog" onClick={onClose}><X size={18} /></button></header>}
    {children}
  </dialog>;
}

export function ActionForm({ label, inputs, onSave, danger }: { label: string; inputs: ReactNode; onSave: (data: FormData) => Promise<void>; danger?: boolean }) {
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
    <div className="form-actions"><button className={danger ? 'btn btn-danger' : 'btn btn-dark'} disabled={busy}>{busy ? 'Saving…' : label}</button></div>
  </form>;
}

type Counts = { accounts: Record<string, { total: number; reconnect: number }>; unread: number };

function usePublications(query: string, revision: number, onError: (message: string) => void) {
  const [result, setResult] = useState<{ query: string; posts: Publication[] }>();
  useEffect(() => {
    if (!query) return;
    let current = true;
    const load = async () => {
      const params = new URLSearchParams(query);
      params.set('limit', '100');
      const posts: Publication[] = [];
      while (current) {
        const page = await request<{ posts: Publication[]; pagination: { next_cursor: string | null } }>('/api/v1/publications?' + params);
        posts.push(...page.posts);
        if (!page.pagination.next_cursor) {
          if (current) setResult({ query, posts });
          return;
        }
        params.set('cursor', page.pagination.next_cursor);
      }
    };
    load().catch(reason => { if (current) onError(reason.message); });
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') load().catch(() => undefined);
    }, 20000);
    return () => { current = false; window.clearInterval(timer); };
  }, [query, revision, onError]);
  return result?.query === query ? result.posts : [];
}

export function Dashboard({ identity, rewrite, cloud, webhookDelivery, email }: { identity: Identity; rewrite: boolean; cloud: boolean; webhookDelivery: boolean; email: boolean }) {
  const [params] = useState(() => new URLSearchParams(location.search));
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [selected, setSelected] = useState(params.get('workspace') ?? localStorage.getItem('postset.workspace') ?? '');
  const requested = settingsSections.flatMap(group => group.items).find(name => sectionKey(name) === params.get('settings'));
  const initialSection = requested === 'Billing' && !cloud ? 'Profile' : requested;
  const linked = (['today', 'calendar', 'queue', 'inbox', 'approvals', 'analytics'] as const).find(name => name === params.get('view'));
  const [page, setPage] = useState<Page>(initialSection ? 'settings' : linked ?? 'today');
  const [section, setSection] = useState<Section>(initialSection ?? 'Profile');
  const [calendarRange, setCalendarRange] = useState<{ start: string; days: number }>();
  const [viewing, setViewing] = useState<Publication>();
  const [modal, setModal] = useState<'workspace' | 'invite' | 'draft' | 'publication' | 'trash' | 'transfer' | null>(() =>
    sessionStorage.getItem(setupKey) && params.get('settings') === 'accounts' && params.get('workspace') === sessionStorage.getItem(setupKey) ? 'workspace' : null);
  const [resume, setResume] = useState<{ workspaceId: string; discovery: string | null; notice: string | null } | undefined>(() => {
    const pending = sessionStorage.getItem(setupKey);
    return pending && params.get('settings') === 'accounts' && params.get('workspace') === pending
      ? { workspaceId: pending, discovery: params.get('discovery'), notice: params.get('connection') } : undefined;
  });
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [editing, setEditing] = useState<Draft>();
  const [resumeId, setResumeId] = useState<string>();
  const composerDismiss = useRef<(() => void) | null>(null);
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState(0);
  const [menu, setMenu] = useState(false);
  const [profileName, setProfileName] = useState(identity.user.name);
  const [counts, setCounts] = useState<Counts>({ accounts: {}, unread: 0 });
  const preferences = `postset.calendar.${identity.user.id}`;
  const [sunday, setSunday] = useState(localStorage.getItem(preferences + '.sunday') === 'true');
  const [hour12, setHour12] = useState(localStorage.getItem(preferences + '.hour12') === 'true');
  const organizationAdmin = identity.organization?.role === 'admin';
  const [loaded, setLoaded] = useState(false);
  const workspace = workspaces.find(item => item.id === selected) ?? workspaces.find(item => item.status === 'active') ?? workspaces[0];
  const canWrite = workspace?.capabilities.createDraft.allowed ?? false;
  const inbox = workspace?.capabilities.inbox.allowed ?? false;
  const directOnly = !inbox && workspace?.capabilities.xChat?.allowed;
  const me = { ...identity, user: { ...identity.user, name: profileName } };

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
    ]).then(([space, content]) => {
      if (current) { setWorkspaces(space.workspaces); setDrafts(content.drafts); setLoaded(true); }
    }).catch(reason => { if (current) setMessage(reason.message); });
    return () => { current = false; };
  }, [revision]);

  useEffect(() => {
    if (!workspaces.length) return;
    let current = true;
    Promise.all(workspaces.map(item => request<{ accounts: { status: string }[] }>(`/api/v1/workspaces/${item.id}/accounts`)
      .then(result => [item.id, { total: result.accounts.length, reconnect: result.accounts.filter(account => account.status === 'reauthorization_required').length }] as const)
      .catch(() => [item.id, { total: 0, reconnect: 0 }] as const)))
      .then(entries => { if (current) setCounts(previous => ({ ...previous, accounts: Object.fromEntries(entries) })); });
    return () => { current = false; };
  }, [workspaces, revision]);

  useEffect(() => {
    if (!workspace || !inbox) return;
    let current = true;
    const load = () => request<{ counts: { open: number } }>(`/api/v1/inbox?view=open&workspaceId=${workspace.id}`)
      .then(result => { if (current) setCounts(previous => ({ ...previous, unread: result.counts.open })); })
      .catch(() => undefined);
    void load();
    window.addEventListener(realtimeEvent, load);
    return () => { current = false; window.removeEventListener(realtimeEvent, load); };
  }, [workspace, revision, inbox]);

  useEffect(() => {
    const switcher = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !/^[1-9]$/.test(event.key)) return;
      const target = workspaces[Number(event.key) - 1];
      if (target) { event.preventDefault(); select(target.id); }
    };
    window.addEventListener('keydown', switcher);
    return () => window.removeEventListener('keydown', switcher);
  }, [workspaces]);

  function select(id: string) {
    localStorage.setItem('postset.workspace', id);
    setSelected(id);
    setMessage('');
    setMenu(false);
  }
  const go: Go = (next, nextSection) => {
    setPage(next);
    if (nextSection) setSection(nextSection as Section);
    setMenu(false);
  };
  function edit(draft?: Draft) { setEditing(draft); setModal('draft'); }
  function resumable() { return drafts.find(item => item.id === resumeId && item.workspaceId === workspace?.id); }
  function viewPost(post: Publication) { setViewing(post); setModal('publication'); }
  function openInvite() { setModal('invite'); setMenu(false); }

  // Keep recent posts for approvals and search even when browsing another period.
  const query = workspace ? 'workspace=' + workspace.id : '';
  const recent = usePublications(query, revision, setMessage);
  const range = page === 'today' && workspace ? { start: dateKey(new Date(), workspace.timezone), days: 1 }
    : page === 'calendar' ? calendarRange : undefined;
  let period = '';
  if (range && workspace) {
    const start = Temporal.PlainDate.from(range.start);
    const from = start.toZonedDateTime(workspace.timezone).toInstant().toString();
    const to = start.add({ days: range.days }).toZonedDateTime(workspace.timezone).toInstant().toString();
    period = query + '&' + new URLSearchParams({ from, to });
  }
  const inRange = usePublications(period, revision, setMessage);
  const publications = [...new Map([...recent, ...inRange].map(post => [post.id, post])).values()]
    .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
  const visibleDrafts = drafts.filter(draft => draft.workspaceId === workspace?.id);
  const reviewCount = publications.filter(post => post.capabilities.requestChanges.allowed).length;
  const nav = [
    { id: 'today', title: 'Today', icon: Sun },
    { id: 'calendar', title: 'Calendar', icon: CalendarDays },
    { id: 'queue', title: 'Queue', icon: ListOrdered, badge: splitQueue(publications, new Date()).queued.length, quiet: true },
    ...(inbox || directOnly ? [{ id: 'inbox', title: 'Inbox', icon: Inbox, badge: inbox ? counts.unread : 0 }] : []),
    ...(workspace?.capabilities.reviewPosts.allowed ? [{ id: 'approvals', title: 'Approvals', icon: CircleCheck, badge: reviewCount }] : []),
    { id: 'analytics', title: 'Analytics', icon: ChartColumn },
    { id: 'settings', title: 'Settings', icon: SlidersVertical },
  ] as { id: Page; title: string; icon: typeof Sun; badge?: number; quiet?: boolean }[];

  if (!workspace) {
    if (loaded && organizationAdmin && identity.organization) return <main className="waiting"><Logo />
      <WorkspaceRecovery organizationId={identity.organization.organizationId} revision={revision} changed={() => setRevision(value => value + 1)} />
    </main>;
    return <main className="waiting"><Logo /><p role={message ? 'alert' : 'status'}>{message || 'Loading your workspace…'}</p></main>;
  }
  const shortName = workspace.name.split(/\s+/)[0];

  return <div className="shell">
    <aside className="rail">
      <div className="rail-scroll">
        <div className="rail-card rail-main">
          <div className="rail-brand"><Logo /><span className="ws-pill">{shortName}</span></div>
          {canWrite && <button className="new-post" onClick={() => edit(resumable())}><Plus size={16} strokeWidth={2.4} />New post</button>}
          <nav aria-label="Main" className="main-nav">
            {nav.map(({ id, title, icon: Icon, badge, quiet }) => <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => go(id)}>
              <Icon size={18} strokeWidth={2} />{title}{!!badge && <span className={quiet ? 'nav-badge quiet' : 'nav-badge'}>{badge}</span>}
            </button>)}
          </nav>
        </div>
        {page === 'settings' && settingsSections.map(group => {
          const items = group.items.filter(item => visibleSection(item));
          return items.length ? <nav className="rail-card settings-nav" key={group.label} aria-label={`${group.label} settings`}>
            <span className="rail-label">{group.label.toUpperCase()}</span>
            {items.map(item => <button key={item} aria-current={section === item ? 'page' : undefined} onClick={() => setSection(item)}>{item}</button>)}
          </nav> : null;
        })}
        <div id="rail-slot" />
      </div>
      <div className="user-menu-wrap">
        {menu && <UserMenu identity={me} workspaces={workspaces} current={workspace} counts={counts.accounts} close={() => setMenu(false)}
          select={select} create={() => { setModal('workspace'); setMenu(false); }} go={go} invite={openInvite} admin={organizationAdmin}
          signOut={async () => {
            try { await request('/api/auth/sign-out', {}); location.assign('/login'); }
            catch (reason) { setMessage(reason instanceof Error ? reason.message : 'Could not sign out.'); }
          }} />}
        <button className="user-button" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(value => !value)}>
          <span className="user-avatar"><Avatar name={profileName} plain image={identity.user.image} /><WorkspaceMark name={workspace.name} image={workspace.image} size={18} style={{ border: '2px solid #fff' }} /></span>
          <span className="user-text"><span className="tr">{profileName}</span><span className="tr">{workspace.name}</span></span>
          <ChevronsUpDown size={16} />
        </button>
      </div>
    </aside>
    <main className={`main main-${page}`}>
      {message && <p className="error page-message" role="alert">{message}</p>}
      {page === 'today' && <Today key={workspace.id} identity={me} workspace={workspace} posts={publications} drafts={visibleDrafts} hour12={hour12}
        organizationAdmin={organizationAdmin} inbox={inbox} go={go} newPost={() => edit(resumable())} edit={edit} viewPost={viewPost} invite={openInvite} />}
      {page === 'calendar' && <CalendarPage key={workspace.id} onRange={setCalendarRange} workspace={workspace} drafts={visibleDrafts} posts={publications} edit={edit}
        viewPost={viewPost} sunday={sunday} hour12={hour12} newPost={() => edit(resumable())} />}
      {page === 'queue' && <QueuePage key={workspace.id} workspace={workspace} posts={publications} drafts={visibleDrafts} hour12={hour12} edit={edit}
        viewPost={viewPost} newPost={canWrite ? () => edit(resumable()) : undefined} changed={() => setRevision(value => value + 1)} />}
      {page === 'inbox' && directOnly && <XDirectInbox key={workspace.id} workspace={workspace} />}
      {page === 'inbox' && !inbox && !directOnly && (cloud && workspace.capabilities.inbox.code === 'inbox_unavailable'
        ? <InboxLocked key={workspace.id} workspace={workspace} identity={me} go={go} />
        : <p className="notice page-message">{workspace.capabilities.inbox.reason}</p>)}
      {page === 'inbox' && inbox && <InboxView key={workspace.id} workspace={workspace} identity={me} openPost={id => {
        const post = publications.find(item => item.id === id);
        if (post) { go('calendar'); viewPost(post); }
      }} />}
      {page === 'approvals' && <Approvals key={workspace.id} workspace={workspace} posts={publications} changed={() => setRevision(value => value + 1)} hour12={hour12} />}
      {page === 'analytics' && <AnalyticsPage key={workspace.id} workspace={workspace} />}
      {page === 'settings' && <Settings section={section} identity={me} workspace={workspace} workspaces={workspaces} cloud={cloud}
        webhookDelivery={webhookDelivery} organizationAdmin={organizationAdmin} revision={revision} changed={() => setRevision(value => value + 1)}
        counts={counts.accounts} select={id => select(id)} go={go} params={params}
        profile={{ name: profileName, rename: setProfileName }}
        calendar={{ sunday, hour12, setSunday: value => { localStorage.setItem(preferences + '.sunday', String(value)); setSunday(value); },
          setHour12: value => { localStorage.setItem(preferences + '.hour12', String(value)); setHour12(value); } }}
        invite={openInvite} lifecycle={action => setModal(action)} />}
    </main>
    {modal === 'workspace' && <WorkspaceSetup cloud={cloud} identity={me} workspaces={workspaces} email={email} resume={resume} close={() => { setModal(null); setResume(undefined); setRevision(i => i + 1); }}
      created={created => { select(created.id); setRevision(i => i + 1); }} />}
    {modal === 'invite' && <InviteDialog cloud={cloud} workspace={workspace} identity={me} email={email} close={() => { setModal(null); setRevision(i => i + 1); }} />}
    {(modal === 'trash' || modal === 'transfer') && <LifecycleForm workspace={workspace} action={modal} close={() => setModal(null)}
      saved={() => { if (modal === 'trash') select(''); setRevision(value => value + 1); setModal(null); }} />}
    {modal && modal !== 'workspace' && modal !== 'invite' && modal !== 'trash' && modal !== 'transfer' && <Modal wide={modal === 'draft'} className={modal === 'draft' ? 'composer-modal' : ''}
      title={modal === 'draft' ? undefined
        : 'Publication details'}
      onClose={() => setModal(null)} dismissOnBackdrop={modal === 'draft'}
      onDismiss={modal === 'draft' ? () => composerDismiss.current ? composerDismiss.current() : setModal(null) : undefined}>
      {modal === 'publication' && viewing && <PublicationDetail post={publications.find(post => post.id === viewing.id) ?? viewing}
        onChange={() => { setModal(null); setRevision(value => value + 1); }} />}
      {modal === 'draft' && <Composer draft={editing} workspaces={editing ? workspaces.filter(item => item.id === editing.workspaceId) : workspaces.filter(item => item.capabilities.createDraft.allowed)}
        selected={workspace.id} rewrite={rewrite} close={() => setModal(null)} connect={() => { setModal(null); go('settings', 'Accounts'); }} dismissRef={composerDismiss} onDraftSaved={draft => {
          if (!editing) setResumeId(draft.id);
          setDrafts(previous => [draft, ...previous.filter(item => item.id !== draft.id)]);
        }} onSave={published => {
          if (published) setResumeId(undefined);
          setRevision(i => i + 1);
          setModal(null);
        }} />}
    </Modal>}
  </div>;

  function visibleSection(item: Section) {
    if (item === 'Billing') return cloud && organizationAdmin;
    if (item === 'API' || item === 'MCP') return organizationAdmin;
    return true;
  }
}

function UserMenu({ identity, workspaces, current, counts, close, select, create, go, invite, admin, signOut }: {
  identity: Identity; workspaces: Workspace[]; current: Workspace; counts: Counts['accounts']; close: () => void; select: (id: string) => void;
  create: () => void; go: Go; invite: () => void; admin: boolean; signOut: () => void;
}) {
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const outside = (event: MouseEvent) => {
      if (ref.current && !ref.current.parentElement?.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', escape); };
  }, [close]);
  const shown = workspaces.filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  return <div className="user-menu" role="menu" aria-label="Account and workspace" ref={ref}>
    <div className="um-who"><span>{identity.user.name}</span><span>{identity.user.email}</span></div>
    <div className="um-sep" />
    <div className="um-label">WORKSPACES</div>
    <label className="um-search"><Search size={15} /><span className="sr-only">Find workspace</span>
      <input type="search" placeholder="Find workspace…" value={query} onChange={event => setQuery(event.target.value)} autoFocus /></label>
    {shown.map(item => {
      const count = counts[item.id];
      const index = workspaces.indexOf(item);
      return <button role="menuitem" key={item.id} className={item.id === current.id ? 'um-ws active' : 'um-ws'} onClick={() => select(item.id)}>
        <span className="um-mark"><WorkspaceMark name={item.name} image={item.image} />{!!count?.reconnect && <i className="um-alert" />}</span>
        <span className="um-ws-text"><span className="tr">{item.name}</span>
          <span className="tr">{count ? `${count.total} account${count.total === 1 ? '' : 's'}` : item.role}
            {!!count?.reconnect && <b> · {count.reconnect} need{count.reconnect === 1 ? 's' : ''} reconnect</b>}</span></span>
        {item.id === current.id && <Check size={16} className="um-check" />}
        {index < 9 && <kbd>{mac ? '⌘' : 'Ctrl '}{index + 1}</kbd>}
      </button>;
    })}
    {admin && <button role="menuitem" className="um-item um-create" onClick={create}><Plus size={16} />Create workspace</button>}
    <div className="um-sep" />
    <button role="menuitem" className="um-item" onClick={() => go('settings', 'Profile')}><User size={16} />Profile</button>
    <button role="menuitem" className="um-item" onClick={() => go('settings', 'General')}><SlidersVertical size={16} />Workspace settings</button>
    {admin && current.status === 'active' && <button role="menuitem" className="um-item" onClick={invite}><UserPlus size={16} />Invite members</button>}
    <button role="menuitem" className="um-item um-danger" onClick={signOut}><LogOut size={16} />Log out</button>
  </div>;
}
