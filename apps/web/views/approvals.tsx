import { CalendarDays, Check, ChevronDown, Clock3, Search } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { request, type Workspace } from '../client.ts';
import { AccountMark, Avatar, NetworkDot, NetworkStack, Pill, Segmented, relativeTime } from '../ui.tsx';
import { realtimeEvent } from '../realtime.ts';
import { useAccounts } from './social.tsx';
import { AccountFilter, RailSlot, useCampaigns } from './calendar.tsx';
import { dateKey, type Publication } from './publications.tsx';
import { title } from './today.tsx';
import type { Draft } from './composer.tsx';

type Tab = 'waiting' | 'changes' | 'approved';
const gradients: Record<string, [string, string]> = {
  x: ['#e2e8f0', '#f1f5f9'], linkedin: ['#dbe7ff', '#e6dcff'], instagram: ['#ffe3d6', '#ffd0e0'], threads: ['#e4e4e7', '#f4f4f5'],
  bluesky: ['#d9ecff', '#e0f2fe'], facebook: ['#dbe7ff', '#e0f2fe'],
};
const thumb = (provider: string) => { const [from, to] = gradients[provider] ?? ['#fde68a', '#fed7aa']; return `linear-gradient(135deg, ${from}, ${to})`; };
const mediaUrl = (id: string) => `/api/v1/media/${id}/content`;

function due(at: string, zone: string, hour12: boolean) {
  const hours = (new Date(at).getTime() - Date.now()) / 3_600_000;
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hour12 }).format(new Date(at));
  if (hours > 0 && dateKey(at, zone) === dateKey(new Date(), zone)) return { text: `Publishes in ${Math.max(1, Math.round(hours))}h`, urgent: true };
  if (dateKey(at, zone) === dateKey(new Date(Date.now() + 86_400_000), zone)) return { text: `Tomorrow, ${time}`, urgent: false };
  if (hours < 0) return { text: 'Time has passed', urgent: true };
  return { text: `${new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: zone }).format(new Date(at))}, ${time}`, urgent: false };
}

export function ApprovalsPage({ workspace, posts, changed, hour12 }: { workspace: Workspace; posts: Publication[]; changed: () => void; hour12: boolean }) {
  const zone = workspace.timezone;
  const [tab, setTab] = useState<Tab>('waiting');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'soonest' | 'newest'>('soonest');
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [chosen, setChosen] = useState('');
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const accounts = useAccounts(workspace.id)?.result?.accounts ?? [];
  const [campaigns] = useCampaigns(workspace.id);

  useEffect(() => {
    let live = true;
    const load = () => request<{ drafts: Draft[] }>('/api/v1/drafts').then(result => { if (live) setDrafts(result.drafts.filter(draft => draft.workspaceId === workspace.id)); }).catch(() => undefined);
    void load();
    window.addEventListener(realtimeEvent, load);
    return () => { live = false; window.removeEventListener(realtimeEvent, load); };
  }, [workspace.id]);

  const visible = (post: Publication) => post.targets.some(target => !hidden.has(target.accountId)) && post.body.toLowerCase().includes(query.trim().toLowerCase());
  const waiting = posts.filter(post => post.status === 'pending_approval' && post.capabilities.requestChanges.allowed);
  const approved = posts.filter(post => post.review?.decision === 'approve' && new Date(post.scheduledAt).getTime() > Date.now() - 86_400_000);
  const sentBack = drafts.filter(draft => draft.review && draft.review.decision !== 'approve');
  const list = useMemo(() => (tab === 'waiting' ? waiting : approved).filter(visible).sort((a, b) => sort === 'soonest'
    ? a.scheduledAt.localeCompare(b.scheduledAt) : b.submittedAt.localeCompare(a.submittedAt)), [tab, posts, hidden, query, sort]);
  const current = list.find(post => post.id === chosen) ?? list[0];
  const today = waiting.filter(post => dateKey(post.scheduledAt, zone) === dateKey(new Date(), zone)).length;
  const counts = new Map<string, number>();
  for (const post of waiting) for (const target of post.targets) counts.set(target.accountId, (counts.get(target.accountId) ?? 0) + 1);

  async function decide(decision: 'approve' | 'reject' | 'request_changes') {
    if (!current) return;
    if (decision !== 'approve' && !note.trim()) { setProblem('Add a note so the writer knows what to change.'); return; }
    setBusy(true); setProblem('');
    try { await request(`/api/v1/publications/${current.id}/review`, { decision, note: note.trim() || undefined }); setNote(''); changed(); }
    catch (reason) { setProblem(reason instanceof Error ? reason.message : 'Could not save your review.'); }
    finally { setBusy(false); }
  }

  return <>
    <RailSlot>{accounts.length > 0 && <AccountFilter accounts={accounts.slice(0, 6)} total={accounts.length} hidden={hidden} counts={counts} label="Posts"
      workspace={workspace.name} workspaceId={workspace.id} toggle={id => setHidden(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; })} />}</RailSlot>
    <header className="split-header">
      <div className="page-title"><h1>Approvals</h1><span className="page-sub">{waiting.length} post{waiting.length === 1 ? '' : 's'} waiting{today > 0 && <> · <b className="warm-text">{today} publish today</b></>}</span></div>
      <div className="page-spacer" />
      <Segmented label="Status" value={tab} onChange={value => { setTab(value); setChosen(''); }} options={[
        { value: 'waiting', label: <>Waiting <em>{waiting.length}</em></> },
        { value: 'changes', label: <>Changes requested <em>{sentBack.length}</em></> },
        { value: 'approved', label: 'Approved' },
      ]} />
    </header>
    <div className="approvals">
      <section className="ap-list">
        <div className="ap-tools">
          <label className="search-box"><Search size={15} /><span className="sr-only">Search posts</span><input type="search" placeholder="Search posts…" value={query} onChange={event => setQuery(event.target.value)} /></label>
          <label className="select-btn"><select value={sort} onChange={event => setSort(event.target.value as typeof sort)} aria-label="Sort">
            <option value="soonest">Soonest first</option><option value="newest">Newest first</option></select><ChevronDown size={14} /></label>
        </div>
        <div className="ap-scroll">
          {tab === 'changes' ? sentBack.filter(draft => draft.body.toLowerCase().includes(query.trim().toLowerCase())).map(draft =>
            <div key={draft.id} className="ap-card">
              <span className="ap-thumb" style={{ background: thumb('x') }}>{draft.media[0] && /^image/.test(draft.media[0].mimeType) && <img src={mediaUrl(draft.media[0].id)} alt="" />}</span>
              <span className="ap-text"><span className="tr strong">{title(draft.body)}</span><span className="tr muted">“{draft.review?.note}”</span>
                <span className="ap-meta"><Avatar name={draft.review?.reviewer ?? ''} size={18} /><span>{draft.review?.reviewer}</span><span className="ap-due">{relativeTime(draft.review!.createdAt)}</span></span></span>
            </div>)
            : list.map(post => {
              const when = due(post.scheduledAt, zone, hour12);
              const image = post.media.find(item => item.mimeType.startsWith('image/'));
              return <button type="button" key={post.id} className={post.id === current?.id ? 'ap-card active' : 'ap-card'} onClick={() => { setChosen(post.id); setProblem(''); }}>
                <span className="ap-thumb" style={{ background: thumb(post.targets[0]?.provider ?? 'x') }}>{image && <img src={mediaUrl(image.id)} alt="" />}</span>
                <span className="ap-text"><span className="tr strong">{title(post.body)}</span><span className="tr muted">{post.body.split('\n').slice(1).join(' ').trim() || post.body}</span>
                  <span className="ap-meta"><NetworkStack providers={post.targets.map(target => target.provider)} size={18} />
                    <Avatar name={post.author.agent ?? post.author.name} size={18} /><span className="tr">{post.author.agent ?? post.author.name}</span>
                    <span className={when.urgent ? 'ap-due urgent' : 'ap-due'}><Clock3 size={12} />{when.text}</span></span></span>
              </button>;
            })}
          {tab !== 'changes' && !list.length && <p className="ap-empty">{tab === 'waiting' ? 'Nothing is waiting for review.' : 'No approved posts yet.'}</p>}
          {tab === 'changes' && !sentBack.length && <p className="ap-empty">No posts were sent back.</p>}
        </div>
      </section>
      {current && tab !== 'changes' ? <section className="ap-detail">
        <div className="ap-who"><Avatar name={current.author.agent ?? current.author.name} size={36} />
          <div><span><b>{current.author.agent ?? current.author.name}</b> submitted for approval</span>
            <span className="muted">{current.author.agent ? 'Agent' : 'Editor'} · {relativeTime(current.submittedAt)}{/\d/.test(relativeTime(current.submittedAt)) ? ' ago' : ''}
              {campaigns.find(item => item.id === current.campaignId) && ` · ${campaigns.find(item => item.id === current.campaignId)!.name}`}</span></div>
          <span className="page-spacer" />
          {(() => { const when = due(current.scheduledAt, zone, hour12); return <Pill tone={when.urgent ? 'red' : 'slate'} icon={<Clock3 size={11} />}>{when.text}</Pill>; })()}
        </div>
        <div className="ap-body">
          <article className="preview-card">
            <header><span className="avatar-badge"><AccountMark workspaceId={workspace.id} accountId={current.targets[0]?.accountId} name={current.targets[0]?.label ?? workspace.name} size={40} /><NetworkDot provider={current.targets[0]?.provider ?? 'x'} size={16} ring /></span>
              <div><b>{current.targets[0]?.label}</b><span>{current.targets[0]?.username ? '@' + current.targets[0].username.replace(/^@/, '') : ''}</span></div>
              <span className="page-spacer" /><span className="net-switch">{current.targets.map(target => <NetworkDot key={target.id} provider={target.provider} size={18} />)}</span></header>
            <p className="preview-text">{current.body}</p>
            {current.media.length > 0 && <div className="preview-media">{current.media.map(item => item.mimeType.startsWith('image/')
              ? <img key={item.id} src={mediaUrl(item.id)} alt="" /> : <video key={item.id} src={mediaUrl(item.id)} controls />)}</div>}
          </article>
          <div className="ap-facts">
            <div className="fact"><span className="fact-label">POSTING TO</span><div className="target-chips">{current.targets.map(target =>
              <span key={target.id} className="target-chip"><NetworkDot provider={target.provider} size={20} />{target.label}</span>)}</div></div>
            <div className="fact"><span className="fact-label">SCHEDULED</span><span className="fact-value"><CalendarDays size={15} />
              {new Intl.DateTimeFormat('en', { weekday: 'short', month: 'short', day: 'numeric', timeZone: zone }).format(new Date(current.scheduledAt))} · {new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12, timeZone: zone }).format(new Date(current.scheduledAt))}</span></div>
          </div>
          {current.review && <><span className="fact-label">ACTIVITY</span>
            <div className="ap-activity"><Avatar name={current.review.reviewer} size={28} /><div className="bubble"><span><b>{current.review.reviewer}</b> · {relativeTime(current.review.createdAt)}</span><p>{current.review.note || current.review.decision.replace('_', ' ')}</p></div></div></>}
        </div>
        {current.capabilities.requestChanges.allowed && <div className="ap-actions">
          <input className="input" placeholder={`Leave a note for ${(current.author.agent ?? current.author.name).split(' ')[0]}…`} value={note} maxLength={1000} onChange={event => setNote(event.target.value)} />
          {problem && <p className="error" role="alert">{problem}</p>}
          <div className="ap-buttons"><button type="button" className="text-danger" disabled={busy} onClick={() => void decide('reject')}>Reject</button>
            <span className="page-spacer" />
            <button type="button" className="btn btn-lg" disabled={busy} onClick={() => void decide('request_changes')}>Request changes</button>
            <button type="button" className="btn btn-dark btn-lg" title={current.capabilities.approve.reason ?? undefined} disabled={busy || !current.capabilities.approve.allowed} onClick={() => void decide('approve')}><Check size={16} strokeWidth={2.6} />Approve</button></div>
        </div>}
      </section> : <section className="ap-detail ap-none"><p>{tab === 'changes' ? 'Writers see your notes on their Today page and in the post.' : 'Select a post to review it.'}</p></section>}
    </div>
  </>;
}
