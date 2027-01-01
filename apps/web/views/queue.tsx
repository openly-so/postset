import { FileText, ListOrdered, MoreHorizontal, PenLine, Play, Plus, Send } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { request, type Workspace } from '../client.ts';
import { EmptyState, NetworkStack, PageHeader, Segmented, networkName, relativeTime } from '../ui.tsx';
import { AccountFilter, RailSlot, clock } from './calendar.tsx';
import type { Draft } from './composer.tsx';
import { Modal } from './dashboard.tsx';
import { dateKey, type Publication } from './publications.tsx';
import { dayLabel, groupByDay, splitQueue } from './queue-groups.ts';
import { useAccounts } from './social.tsx';
import { PostStatus, title } from './today.tsx';

type Tab = 'queue' | 'drafts' | 'sent';
type Action = { kind: 'reschedule' | 'cancel'; post: Publication } | { kind: 'delete'; draft: Draft };
type MenuItem = { label: string; danger?: boolean; run: () => void };
const sentStep = 50;

export function QueuePage({ workspace, posts, drafts, hour12, edit, viewPost, newPost, changed }: {
  workspace: Workspace; posts: Publication[]; drafts: Draft[]; hour12: boolean; edit: (draft: Draft) => void;
  viewPost: (post: Publication) => void; newPost?: () => void; changed: () => void;
}) {
  const zone = workspace.timezone;
  const [tab, setTab] = useState<Tab>('queue');
  const [limit, setLimit] = useState(sentStep);
  const [menu, setMenu] = useState<string>();
  const [action, setAction] = useState<Action>();
  const trigger = useRef<HTMLElement | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(`postset.hidden.${workspace.id}`) ?? '[]')));
  const [showAll, setShowAll] = useState(false);
  const accounts = useAccounts(workspace.id)?.result?.accounts ?? [];
  useEffect(() => { localStorage.setItem(`postset.hidden.${workspace.id}`, JSON.stringify([...hidden])); }, [hidden, workspace.id]);
  const now = new Date();
  const todayKey = dateKey(now, zone);
  const all = splitQueue(posts, now);
  const { queued, attention, sent } = splitQueue(posts.filter(post => !post.targets.length || post.targets.some(target => !hidden.has(target.accountId))), now);
  // Counted before filtering, so an unchecked account still shows how many posts it has in this tab.
  const counts = new Map<string, number>();
  for (const post of tab === 'sent' ? all.sent : [...all.queued, ...all.attention]) {
    for (const id of new Set(post.targets.map(target => target.accountId))) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const sortedDrafts = [...drafts].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const shortDate = (value: string) => new Intl.DateTimeFormat('en-US', {
    timeZone: zone, month: 'short', day: 'numeric', year: dateKey(value, zone).slice(0, 4) === todayKey.slice(0, 4) ? undefined : 'numeric',
  }).format(new Date(value));
  const time = (value: string) => clock(new Date(value), zone, hour12);

  /** The menu button takes focus back when the dialog it opened closes. */
  function ask(next: Action) {
    trigger.current = document.activeElement as HTMLElement | null;
    setAction(next);
  }
  function toggleAccount(id: string) {
    setHidden(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; });
    setLimit(sentStep);
    setMenu(undefined);
  }
  function close() {
    setAction(undefined);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  const menuFor = (id: string, label: string, items: MenuItem[]) => items.length > 0 && <RowMenu label={label} items={items}
    open={menu === id} setOpen={open => setMenu(current => open ? id : current === id ? undefined : current)} />;

  const postRow = (post: Publication, dated?: boolean) => {
    const name = title(post.body);
    const items: MenuItem[] = [{ label: 'Open', run: () => viewPost(post) }];
    if (post.capabilities.reschedule.allowed) items.push({ label: 'Change time', run: () => ask({ kind: 'reschedule', post }) });
    if (post.capabilities.cancel.allowed) items.push({ label: 'Cancel post', danger: true, run: () => ask({ kind: 'cancel', post }) });
    const providers = [...new Set(post.targets.map(target => target.provider))];
    return <Row key={post.id} name={name} media={post.media} open={() => viewPost(post)} menu={menuFor(post.id, name, items)}
      when={<>{dated && <span className="q-date">{shortDate(post.scheduledAt)}</span>}<span>{time(post.scheduledAt)}</span></>}
      meta={<><NetworkStack providers={providers} /><span className="sr-only">{providers.map(networkName).join(', ')}</span>
        <PostStatus status={post.status} /></>} />;
  };

  const draftRow = (draft: Draft) => {
    const name = title(draft.body);
    const items: MenuItem[] = [];
    if (!draft.capabilities || draft.capabilities.edit.allowed) items.push({ label: 'Edit', run: () => edit(draft) });
    if (draft.capabilities?.delete.allowed) items.push({ label: 'Delete', danger: true, run: () => ask({ kind: 'delete', draft }) });
    return <Row key={draft.id} name={name} media={draft.media} open={() => edit(draft)} menu={menuFor(draft.id, name, items)}
      when={<span>{relativeTime(draft.updatedAt)}</span>}
      meta={draft.plannedAt ? <span className="q-planned">Planned {shortDate(draft.plannedAt)}</span> : undefined} />;
  };

  const days = (list: Publication[]) => groupByDay(list, value => dateKey(value, zone))
    .map(group => <Group key={group.key} heading={dayLabel(group.key, todayKey)}>{group.posts.map(post => postRow(post))}</Group>);
  const empty = (icon: ReactNode, heading: string, text: string) => <div className="q-empty"><EmptyState icon={icon} title={heading} text={text} /></div>;
  const filtered = (icon: ReactNode) => empty(icon, 'No posts for these accounts', 'Turn on more accounts in the sidebar to see their posts.');
  const queueEmpty = () => {
    if (queued.length) return null;
    if (!attention.length && (all.queued.length || all.attention.length)) return filtered(<ListOrdered size={17} />);
    // Needs attention is on screen and only the filter emptied the days below it.
    if (attention.length && all.queued.length) return null;
    return empty(<ListOrdered size={17} />, 'Nothing in the queue', 'Scheduled posts show up here, day by day.');
  };

  return <>
    <RailSlot>{accounts.length > 0 && <AccountFilter accounts={showAll ? accounts : accounts.slice(0, 6)} total={accounts.length} hidden={hidden}
      counts={counts} label="Posts" workspace={workspace.name} workspaceId={workspace.id} toggle={toggleAccount}
      more={accounts.length > 6 && !showAll ? () => setShowAll(true) : undefined} />}</RailSlot>
    <PageHeader title="Queue" subtitle={`Times in ${zone}`}>
      <div className="q-actions">
        <Segmented<Tab> label="Queue view" value={tab} onChange={next => { setMenu(undefined); setTab(next); }} options={[
          { value: 'queue', label: <>Queue <em>{queued.length}</em></> },
          { value: 'drafts', label: <>Drafts <em>{drafts.length}</em></> },
          { value: 'sent', label: 'Sent' },
        ]} />
        {newPost && <button type="button" className="btn btn-dark" onClick={newPost}><Plus size={15} strokeWidth={2.4} />New post</button>}
      </div>
    </PageHeader>
    <div className="page-body q-body">
      {tab === 'queue' && <>
        {attention.length > 0 && <Group heading="Needs attention">{attention.map(post => postRow(post, true))}</Group>}
        {days(queued)}
        {queueEmpty()}
      </>}
      {tab === 'drafts' && (sortedDrafts.length ? <ul className="q-list" aria-label="Drafts">{sortedDrafts.map(draftRow)}</ul>
        : empty(<PenLine size={17} />, 'No drafts', 'Ideas you save without a date show up here.'))}
      {tab === 'sent' && <>
        {days(sent.slice(0, limit))}
        {!sent.length && (all.sent.length ? filtered(<Send size={17} />) : empty(<Send size={17} />, 'Nothing sent yet', 'Published posts show up here.'))}
        {sent.length > limit && <button type="button" className="btn q-more" onClick={() => setLimit(value => value + sentStep)}>Show more</button>}
      </>}
    </div>
    {action?.kind === 'reschedule' && <ActionDialog heading="Change time" submit="Save new time" close={close} changed={changed}
      send={data => request(`/api/v1/publications/${action.post.id}/reschedule`, { local: data.get('local') })}>
      <label className="field">Date and time in {zone}
        <input name="local" type="datetime-local" required
          defaultValue={`${dateKey(action.post.scheduledAt, zone)}T${clock(new Date(action.post.scheduledAt), zone, false)}`} /></label>
    </ActionDialog>}
    {action?.kind === 'cancel' && <ActionDialog heading="Cancel this post?" keep="Keep post" submit="Cancel post" danger close={close} changed={changed}
      send={() => request(`/api/v1/publications/${action.post.id}/cancel`, {})}>
      <p>“{title(action.post.body)}” will not be published to its pending accounts.</p>
    </ActionDialog>}
    {action?.kind === 'delete' && <ActionDialog heading="Delete this draft?" keep="Keep draft" submit="Delete draft" danger close={close} changed={changed}
      send={() => request(`/api/v1/drafts/${action.draft.id}/delete`, {})}>
      <p>“{title(action.draft.body)}” will be deleted. You can’t undo this.</p>
    </ActionDialog>}
  </>;
}

function Group({ heading, children }: { heading: string; children: ReactNode }) {
  const id = useId();
  return <section className="q-group" aria-labelledby={id}>
    <h2 id={id}>{heading}</h2>
    <ul className="q-list">{children}</ul>
  </section>;
}

function Thumbnail({ media }: { media: { id: string; mimeType: string }[] }) {
  const image = media.find(item => item.mimeType.startsWith('image/'));
  if (image) return <img className="q-thumb" src={`/api/v1/media/${image.id}/content`} alt="" loading="lazy" />;
  const Icon = media.some(item => item.mimeType.startsWith('video/')) ? Play : FileText;
  return <span className="q-thumb" aria-hidden="true"><Icon size={17} /></span>;
}

function Row({ name, when, media, meta, menu, open }: {
  name: string; when: ReactNode; media: { id: string; mimeType: string }[]; meta?: ReactNode; menu: ReactNode; open: () => void;
}) {
  const id = useId();
  return <li className="q-row">
    <div className="q-when" id={`${id}-when`}>{when}</div>
    <div className="q-card">
      <button type="button" className="q-open" aria-labelledby={`${id}-title ${id}-when`} aria-describedby={meta ? `${id}-meta` : undefined} onClick={open}>
        <Thumbnail media={media} />
        <span className="q-text">
          <span className="tr strong q-title" id={`${id}-title`}>{name}</span>
          {meta && <span className="q-meta" id={`${id}-meta`}>{meta}</span>}
        </span>
      </button>
      {menu}
    </div>
  </li>;
}

function RowMenu({ label, items, open, setOpen }: { label: string; items: MenuItem[]; open: boolean; setOpen: (open: boolean) => void }) {
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  return <span className="sec-menu-wrap q-menu" ref={wrap}>
    <button type="button" ref={button} className="sec-more" aria-label={`Options for ${label}`} aria-expanded={open} aria-haspopup="menu"
      onClick={() => setOpen(!open)}><MoreHorizontal size={16} /></button>
    {open && <MenuList wrap={wrap} button={button} close={() => setOpen(false)}>
      {items.map(item => <button type="button" role="menuitem" key={item.label} className={item.danger ? 'danger' : undefined} onClick={() => {
        setOpen(false);
        button.current?.focus();
        item.run();
      }}>{item.label}</button>)}
    </MenuList>}
  </span>;
}

function MenuList({ wrap, button, close, children }: {
  wrap: React.RefObject<HTMLSpanElement | null>; button: React.RefObject<HTMLButtonElement | null>; close: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [up, setUp] = useState(false);
  useEffect(() => {
    const outside = (event: MouseEvent) => { if (!wrap.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (wrap.current?.contains(document.activeElement)) button.current?.focus();
      close();
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', escape); };
  }, [wrap, button, close]);
  // Near the bottom of the list the menu opens upwards, so the scroll area does not cut it off.
  useLayoutEffect(() => {
    const menu = ref.current, anchor = button.current;
    if (!menu || !anchor) return;
    const area = anchor.closest('.page-body')?.getBoundingClientRect();
    const box = menu.getBoundingClientRect();
    if (box.bottom <= Math.min(window.innerHeight, area?.bottom ?? window.innerHeight)) return;
    if (anchor.getBoundingClientRect().top - box.height - 4 >= Math.max(0, area?.top ?? 0)) setUp(true);
    else menu.scrollIntoView({ block: 'nearest' });
  }, [button]);
  return <span className={up ? 'sec-menu q-up' : 'sec-menu'} role="menu" ref={ref}>{children}</span>;
}

function ActionDialog({ heading, children, keep, submit, danger, send, close, changed }: {
  heading: string; children: ReactNode; keep?: string; submit: string; danger?: boolean;
  send: (data: FormData) => Promise<unknown>; close: () => void; changed: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Closing mid-request would hide its error, so the dialog stays until the request settles.
  const dismiss = () => { if (!busy) close(); };
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await send(data);
      close();
      changed();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save your changes.');
      setBusy(false);
    }
  }
  return <Modal title={heading} onClose={dismiss}>
    <form className="fields action-form q-dialog" onSubmit={save}>
      {children}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="form-actions">
        {keep && <button type="button" className="btn" disabled={busy} onClick={close}>{keep}</button>}
        <button className={danger ? 'btn btn-danger' : 'btn btn-dark'} disabled={busy}>{submit}</button>
      </div>
    </form>
  </Modal>;
}
