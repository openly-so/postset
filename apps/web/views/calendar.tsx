import { ChevronDown, ChevronLeft, ChevronRight, Search, Sparkles } from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { request, type Workspace } from '../client.ts';
import { AccountMark, NetworkDot, Pill, Segmented, networkName } from '../ui.tsx';
import type { Draft } from './composer.tsx';
import { dateKey, type Publication } from './publications.tsx';
import { useAccounts, type SocialAccount } from './social.tsx';
import { PostStatus, title } from './today.tsx';
import { realtimeEvent } from '../realtime.ts';

export type Campaign = { id: string; name: string; color: string; posts: number };
export function useCampaigns(workspaceId: string) {
  const [state, setState] = useState<{ workspaceId: string; list: Campaign[] }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let live = true;
    request<{ campaigns: Campaign[] }>(`/api/v1/workspaces/${workspaceId}/campaigns`)
      .then(result => { if (live) setState({ workspaceId, list: result.campaigns }); }).catch(() => undefined);
    const refresh = () => setRevision(value => value + 1);
    window.addEventListener(realtimeEvent, refresh);
    return () => { live = false; window.removeEventListener(realtimeEvent, refresh); };
  }, [workspaceId, revision]);
  return [state?.workspaceId === workspaceId ? state.list : [], () => setRevision(value => value + 1)] as const;
}

/** Portals content into the left rail beneath the main navigation. */
export function RailSlot({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  useEffect(() => setTarget(document.getElementById('rail-slot')), []);
  return target ? createPortal(children, target) : null;
}

const tints: Record<string, [string, string]> = {
  x: ['#f1f5f9', '#0f172a'], linkedin: ['#e8f1fd', '#0b4f9c'], instagram: ['#fdeef5', '#9b1b55'], threads: ['#f4f4f5', '#3f3f46'],
  bluesky: ['#e6f0fd', '#0b4fb5'], facebook: ['#e9f0fe', '#174ea6'], youtube: ['#fdecec', '#a51b1b'], pinterest: ['#fde8ec', '#9f1239'],
  tiktok: ['#f1f5f9', '#0f172a'], google_business: ['#e8f0fe', '#1a4fb5'],
};
type Item = { kind: 'post'; post: Publication; at: Date; provider: string } | { kind: 'draft'; draft: Draft; at: Date; provider: string };
type View = 'day' | 'week' | 'month';

function zoned(date: Date, timezone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
  }).formatToParts(date).map(part => [part.type, part.value]));
  return { y: +parts.year, m: +parts.month, d: +parts.day, h: +parts.hour, min: +parts.minute };
}
const utcDay = (key: string) => new Date(key + 'T00:00:00Z');
const keyOf = (date: Date) => date.toISOString().slice(0, 10);
const addDays = (date: Date, days: number) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days));
const fmt = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...options });
const pad = (value: number) => String(value).padStart(2, '0');
export function clock(at: Date, timezone: string, hour12: boolean) {
  const { h, min } = zoned(at, timezone);
  if (!hour12) return `${pad(h)}:${pad(min)}`;
  return `${h % 12 || 12}:${pad(min)}${h < 12 ? 'a' : 'p'}`;
}
function firstLine(body: string) { return title(body); }
function secondLine(body: string) {
  const lines = body.split('\n').map(line => line.trim()).filter(Boolean);
  return lines[1] ?? '';
}

export function CalendarPage({ workspace, drafts, posts: allPosts, edit, viewPost, sunday, hour12, newPost, onRange }: {
  onRange: (range: { start: string; days: number }) => void;
  workspace: Workspace; drafts: Draft[]; posts: Publication[]; edit: (draft: Draft) => void; viewPost: (post: Publication) => void;
  sunday: boolean; hour12: boolean; newPost: () => void;
}) {
  const posts = useMemo(() => allPosts.filter(post => post.status !== 'canceled'), [allPosts]);
  const zone = workspace.timezone;
  const todayKey = dateKey(new Date(), zone);
  const [view, setView] = useState<View>(() => (localStorage.getItem('postset.calendar.view') as View | null) ?? 'week');
  const [anchor, setAnchor] = useState(todayKey);
  const [picker, setPicker] = useState(false);
  const [searching, setSearching] = useState(false);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(`postset.hidden.${workspace.id}`) ?? '[]')));
  const [showAll, setShowAll] = useState(false);
  const [campaignFilter, setCampaignFilter] = useState('');
  const [now, setNow] = useState(Date.now());
  const [problem, setProblem] = useState('');
  const accounts = useAccounts(workspace.id)?.result?.accounts ?? [];
  const [campaigns] = useCampaigns(workspace.id);
  const canPlan = workspace.capabilities.createDraft.allowed;

  useEffect(() => { localStorage.setItem('postset.calendar.view', view); }, [view]);
  useEffect(() => { localStorage.setItem(`postset.hidden.${workspace.id}`, JSON.stringify([...hidden])); }, [hidden, workspace.id]);
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer); }, []);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      const typing = (event.target as HTMLElement).closest('input, textarea, select, [contenteditable]');
      if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'g') { event.preventDefault(); setPicker(true); }
      if (event.key === '/') { event.preventDefault(); setSearching(true); }
      if (event.key === 'd') setView('day');
      if (event.key === 'w') setView('week');
      if (event.key === 'm') setView('month');
      if (event.key === 't') setAnchor(todayKey);
    };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, [todayKey]);

  const visibleAccount = (accountId: string) => !hidden.has(accountId);
  const items: Item[] = useMemo(() => [
    ...posts.filter(post => post.targets.some(target => visibleAccount(target.accountId)) && (!campaignFilter || post.campaignId === campaignFilter))
      .map(post => ({ kind: 'post' as const, post, at: new Date(post.scheduledAt), provider: post.targets[0]?.provider ?? 'x' })),
    ...drafts.filter(draft => draft.plannedAt && (!campaignFilter || draft.campaignId === campaignFilter))
      .map(draft => ({ kind: 'draft' as const, draft, at: new Date(draft.plannedAt!), provider: 'draft' })),
  ], [posts, drafts, hidden, campaignFilter]);

  const anchorDate = utcDay(anchor);
  const weekStart = addDays(anchorDate, -((anchorDate.getUTCDay() + (sunday ? 0 : 6)) % 7));
  const days = view === 'day' ? [anchorDate] : view === 'week' ? Array.from({ length: 7 }, (_, index) => addDays(weekStart, index)) : [];
  const monthFirst = new Date(Date.UTC(anchorDate.getUTCFullYear(), anchorDate.getUTCMonth(), 1));
  const gridStart = addDays(monthFirst, -((monthFirst.getUTCDay() + (sunday ? 0 : 6)) % 7));
  const monthDays = Array.from({ length: Math.ceil(((monthFirst.getUTCDay() + (sunday ? 0 : 6)) % 7 + new Date(Date.UTC(anchorDate.getUTCFullYear(), anchorDate.getUTCMonth() + 1, 0)).getUTCDate()) / 7) * 7 },
    (_, index) => addDays(gridStart, index));
  const visibleDays = view === 'month' ? monthDays : days;
  const start = keyOf(visibleDays[0]);
  useEffect(() => { onRange({ start, days: visibleDays.length }); }, [onRange, start, visibleDays.length]);
  const period = view === 'month' ? monthDays.filter(day => day.getUTCMonth() === anchorDate.getUTCMonth()) : days;
  const inPeriod = (item: Item) => period.some(day => keyOf(day) === dateKey(item.at, zone));
  const periodItems = items.filter(inPeriod);
  const queued = periodItems.filter(item => item.kind === 'post' && ['scheduled', 'pending_approval', 'publishing', 'retrying'].includes(item.post.status)).length;
  const draftCount = periodItems.filter(item => item.kind === 'draft').length;
  const step = (direction: number) => {
    const next = view === 'month' ? new Date(Date.UTC(anchorDate.getUTCFullYear(), anchorDate.getUTCMonth() + direction, 1))
      : addDays(anchorDate, direction * (view === 'day' ? 1 : 7));
    setAnchor(keyOf(next));
  };

  let heading: string;
  if (view === 'day') heading = fmt({ weekday: 'long', month: 'short', day: 'numeric' }).format(anchorDate);
  else if (view === 'week') {
    const end = days[6];
    heading = days[0].getUTCMonth() === end.getUTCMonth()
      ? `${fmt({ month: 'short' }).format(days[0])} ${days[0].getUTCDate()} – ${end.getUTCDate()}, ${end.getUTCFullYear()}`
      : `${fmt({ month: 'short', day: 'numeric' }).format(days[0])} – ${fmt({ month: 'short', day: 'numeric' }).format(end)}, ${end.getUTCFullYear()}`;
  } else heading = fmt({ month: 'long', year: 'numeric' }).format(anchorDate);

  async function moveTo(payload: string, day: string, minutes: number) {
    setProblem('');
    const [kind, id] = payload.split(':');
    const local = `${day}T${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
    try {
      if (kind === 'post') await request(`/api/v1/publications/${id}/reschedule`, { local });
      else {
        const draft = drafts.find(item => item.id === id);
        if (!draft) return;
        const instant = localToInstant(local, zone);
        await request(`/api/v1/drafts/${id}`, { revision: draft.revision, body: draft.body, plannedAt: instant.toISOString() });
      }
      window.dispatchEvent(new Event(realtimeEvent));
    } catch (reason) { setProblem(reason instanceof Error ? reason.message : 'Could not move this post.'); }
  }

  const counts = new Map<string, number>();
  for (const item of items) if (item.kind === 'post' && inPeriod(item)) for (const target of item.post.targets) counts.set(target.accountId, (counts.get(target.accountId) ?? 0) + 1);
  const listedAccounts = showAll ? accounts : accounts.slice(0, 6);

  return <>
    <RailSlot>
      {accounts.length > 0 && <AccountFilter accounts={listedAccounts} total={accounts.length} hidden={hidden} counts={counts} label="Posts"
        toggle={id => setHidden(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; })}
        more={accounts.length > 6 && !showAll ? () => setShowAll(true) : undefined} workspace={workspace.name} workspaceId={workspace.id} />}
      {campaigns.length > 0 && <div className="rail-card rail-list">
        <span className="rail-title">Campaigns</span>
        {campaigns.map(campaign => <button key={campaign.id} className={campaignFilter === campaign.id ? 'camp-row active' : 'camp-row'}
          aria-pressed={campaignFilter === campaign.id} onClick={() => setCampaignFilter(value => value === campaign.id ? '' : campaign.id)}>
          <i style={{ background: campaign.color }} /><span className="tr">{campaign.name}</span><span className="count">{campaign.posts}</span></button>)}
      </div>}
    </RailSlot>
    <header className="cal-header">
      <div className="cal-title-wrap">
        <button type="button" className={picker ? 'cal-title open' : 'cal-title'} aria-haspopup="dialog" aria-expanded={picker} aria-label="Go to date" onClick={() => setPicker(value => !value)}>
          <h1>{heading}</h1><ChevronDown size={20} strokeWidth={2.4} />
        </button>
        {picker && <DatePicker value={anchor} today={todayKey} sunday={sunday} marked={new Set(items.map(item => dateKey(item.at, zone)))}
          choose={key => { setAnchor(key); setPicker(false); }} close={() => setPicker(false)} />}
      </div>
      {view === 'day' && anchor === todayKey && <span className="today-tag">Today</span>}
      <div className="cal-nav">
        <button type="button" className="sq-btn" aria-label={`Previous ${view}`} onClick={() => step(-1)}><ChevronLeft size={17} /></button>
        <button type="button" className="sq-btn" aria-label={`Next ${view}`} onClick={() => step(1)}><ChevronRight size={17} /></button>
        {!(view === 'day' && anchor === todayKey) && <button type="button" className="btn" onClick={() => setAnchor(todayKey)}>Today</button>}
      </div>
      <div className="page-spacer" />
      <span className="cal-summary">{queued} queued · {draftCount} draft{draftCount === 1 ? '' : 's'}</span>
      <Segmented label="View" value={view} onChange={setView}
        options={[{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }]} />
      <button type="button" className="sq-btn" aria-label="Search posts" onClick={() => setSearching(true)}><Search size={16} /></button>
    </header>
    {problem && <p className="error page-message" role="alert">{problem}</p>}
    {view === 'month'
      ? <MonthGrid days={monthDays} month={anchorDate.getUTCMonth()} items={items} zone={zone} todayKey={todayKey} hour12={hour12} sunday={sunday}
        campaigns={campaigns} open={item => item.kind === 'post' ? viewPost(item.post) : edit(item.draft)} pick={key => { setAnchor(key); setView('day'); }} />
      : <div className={view === 'day' ? 'cal-day-layout' : 'cal-week-layout'}>
        <TimeGrid days={days} items={items} zone={zone} todayKey={todayKey} hour12={hour12} now={now} campaigns={campaigns} wide={view === 'day'}
          canPlan={canPlan} move={moveTo} open={item => item.kind === 'post' ? viewPost(item.post) : edit(item.draft)} />
        {view === 'day' && <DayPanel day={anchorDate} items={items.filter(item => dateKey(item.at, zone) === anchor)} drafts={drafts.filter(draft => !draft.plannedAt)}
          zone={zone} hour12={hour12} edit={edit} newPost={canPlan ? newPost : undefined} accounts={accounts} />}
      </div>}
    {searching && <SearchDialog posts={posts} drafts={drafts} zone={zone} hour12={hour12} todayKey={todayKey} close={() => setSearching(false)}
      open={item => { setSearching(false); if (item.kind === 'post') viewPost(item.post); else edit(item.draft); }}
      reveal={key => { setSearching(false); setAnchor(key); }} />}
  </>;
}

export function localToInstant(local: string, zone: string) {
  const guess = new Date(local + ':00Z');
  const shown = zoned(guess, zone);
  const shownUtc = Date.UTC(shown.y, shown.m - 1, shown.d, shown.h, shown.min);
  return new Date(guess.getTime() - (shownUtc - guess.getTime()));
}

export function AccountFilter({ accounts, total, hidden, counts, toggle, more, workspace, workspaceId, label, renderCount }: {
  accounts: SocialAccount[]; total: number; hidden: Set<string>; counts: Map<string, number>; toggle: (id: string) => void;
  more?: () => void; workspace: string; workspaceId?: string; label: string; renderCount?: (account: SocialAccount) => ReactNode;
}) {
  return <div className="rail-card rail-list">
    <span className="rail-title">Accounts <em>{total}</em><span className="rail-col">{label}</span></span>
    {accounts.map(account => {
      const reconnect = account.status === 'reauthorization_required';
      return <label key={account.id} className="acct-row">
        <input type="checkbox" checked={!hidden.has(account.id)} onChange={() => toggle(account.id)} />
        <span className="acct-mark"><AccountMark workspaceId={workspaceId} accountId={account.id} name={account.label || workspace} size={32} /><NetworkDot provider={account.provider} size={14} ring /></span>
        <span className="acct-text"><span className="tr">{account.label}</span>
          {reconnect ? <span className="tr reconnect">Reconnect needed</span> : <span className="tr">{account.username ? `@${account.username.replace(/^@/, '')}` : networkName(account.provider)}</span>}</span>
        {reconnect ? <span className="warn-badge" aria-label="Needs attention">!</span> : renderCount ? renderCount(account) : <span className="count">{counts.get(account.id) ?? 0}</span>}
      </label>;
    })}
    {more && <button type="button" className="show-all" onClick={more}>Show all ({total})</button>}
  </div>;
}

function cardStyle(item: Item) {
  if (item.kind === 'draft') return { className: 'ev ev-draft' };
  const status = item.post.status;
  if (['scheduled', 'publishing', 'retrying'].includes(status)) return { className: 'ev ev-queued' };
  if (status === 'pending_approval') return { className: 'ev ev-waiting' };
  if (['failed', 'outcome_unknown'].includes(status)) return { className: 'ev ev-failed' };
  const [bg, fg] = tints[item.provider] ?? tints.x;
  return { className: 'ev', style: { background: bg, color: fg } };
}
const itemText = (item: Item) => item.kind === 'post' ? item.post.body : item.draft.body;
const itemKey = (item: Item) => `${item.kind}:${item.kind === 'post' ? item.post.id : item.draft.id}`;
const stateLabel = (item: Item) => item.kind === 'draft' ? 'Draft' : item.post.status === 'pending_approval' ? 'Waiting'
  : ['scheduled', 'publishing', 'retrying'].includes(item.post.status) ? 'Scheduled' : ['failed', 'outcome_unknown'].includes(item.post.status) ? 'Failed' : '';

function EventCard({ item, zone, hour12, top, height, left, width, draggable, open, wide, now }: {
  item: Item; zone: string; hour12: boolean; top: number; height: number; left: string; width: string; draggable: boolean; open: () => void; wide?: boolean; now: number;
}) {
  const look = cardStyle(item);
  const label = stateLabel(item);
  const provider = item.kind === 'post' ? item.provider : 'x';
  const time = clock(item.at, zone, hour12);
  const target = item.kind === 'post' ? item.post.targets[0] : undefined;
  if (wide) {
    return <button type="button" className={`${look.className} ev-wide`} style={{ ...look.style, top, minHeight: height, left, width }} onClick={open}
      draggable={draggable} onDragStart={event => event.dataTransfer.setData('text/postset', itemKey(item))}>
      <NetworkDot provider={provider} size={30} />
      <span className="ev-wide-text"><span className="tr ev-title">{firstLine(itemText(item))}</span>
        <span className="tr ev-sub">{time} · {networkName(provider)}{target ? ` · ${target.username ? '@' + target.username.replace(/^@/, '') : target.label}` : ''}</span></span>
      {item.kind === 'post' ? <PostStatus status={item.post.status} /> : <Pill>Draft</Pill>}
    </button>;
  }
  const isNow = item.kind === 'post' && ['scheduled', 'publishing'].includes(item.post.status) && Math.abs(item.at.getTime() - now) < 30 * 60_000;
  return <button type="button" className={look.className} style={{ ...look.style, top, height, left, width }} onClick={open}
    draggable={draggable} onDragStart={event => event.dataTransfer.setData('text/postset', itemKey(item))}>
    <span className="ev-top"><NetworkDot provider={provider} size={18} ring={item.kind === 'post' && look.className.includes('queued')} />
      {label && <span className="ev-state">{label}</span>}<span className="ev-time">{time}</span></span>
    <span className="tr ev-title">{firstLine(itemText(item))}</span>
    <span className="tr ev-sub">{secondLine(itemText(item))}</span>
    {isNow && <span className="ev-now">{clock(new Date(now), zone, hour12)}</span>}
  </button>;
}

function TimeGrid({ days, items, zone, todayKey, hour12, now, campaigns, wide, canPlan, move, open }: {
  days: Date[]; items: Item[]; zone: string; todayKey: string; hour12: boolean; now: number; campaigns: Campaign[]; wide: boolean;
  canPlan: boolean; move: (payload: string, day: string, minutes: number) => void; open: (item: Item) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const HOUR = wide ? 56 : 72;
  const keys = days.map(keyOf);
  const shown = items.filter(item => keys.includes(dateKey(item.at, zone)));
  const hoursOf = shown.map(item => zoned(item.at, zone).h);
  const start = Math.min(8, ...hoursOf);
  const end = Math.max(20, ...hoursOf.map(hour => hour + 1));
  const hours = Array.from({ length: end - start + 1 }, (_, index) => start + index);
  const nowParts = zoned(new Date(now), zone);
  const nowTop = ((nowParts.h - start) * 60 + nowParts.min) / 60 * HOUR;
  const columns = `64px repeat(${days.length}, minmax(0, 1fr))`;
  const bars = campaignBars(campaigns, items, zone, keys);

  useEffect(() => {
    if (scroller.current && keys.includes(todayKey)) scroller.current.scrollTop = Math.max(0, nowTop - 180);
  }, [keys.join(), todayKey]);

  function drop(event: DragEvent<HTMLDivElement>, day: string) {
    event.preventDefault();
    const payload = event.dataTransfer.getData('text/postset');
    if (!payload) return;
    const box = event.currentTarget.getBoundingClientRect();
    const minutes = Math.max(0, Math.round(((event.clientY - box.top) / HOUR * 60) / 15) * 15) + start * 60;
    move(payload, day, Math.min(minutes, 23 * 60 + 45));
  }

  return <div className="tg" style={{ '--hour': `${HOUR}px` } as React.CSSProperties}>
    {!wide && <div className="tg-head" style={{ gridTemplateColumns: columns }}>
      <span />
      {days.map(day => {
        const today = keyOf(day) === todayKey;
        return <div key={keyOf(day)} className={today ? 'tg-day today' : 'tg-day'}>
          <span>{fmt({ weekday: 'short' }).format(day)}</span><b>{day.getUTCDate()}</b></div>;
      })}
    </div>}
    {bars.length > 0 && <div className="tg-allday" style={{ gridTemplateColumns: columns }}>
      <span className="tg-allday-label">all-day</span>
      {bars.map(bar => <div key={bar.id} className="camp-bar" style={{ gridColumn: `${bar.from + 2} / span ${bar.span}`, background: tintOf(bar.color), color: inkOf(bar.color) }}>
        {bar.name} campaign{wide && bar.of ? ` · day ${bar.day} of ${bar.of}` : ` · ${bar.count} post${bar.count === 1 ? '' : 's'}`}</div>)}
    </div>}
    <div className="tg-scroll" ref={scroller}>
      <div className="tg-body" style={{ gridTemplateColumns: columns }}>
        <div className="tg-hours">{hours.map(hour => <span key={hour}>{hour12 ? `${hour % 12 || 12}${hour < 12 ? 'am' : 'pm'}` : `${pad(hour)}:00`}</span>)}</div>
        {days.map(day => {
          const key = keyOf(day);
          const dayItems = shown.filter(item => dateKey(item.at, zone) === key).sort((a, b) => a.at.getTime() - b.at.getTime());
          const lanes = layout(dayItems, zone);
          return <div key={key} className={key === todayKey && !wide ? 'tg-col today' : 'tg-col'} style={{ height: hours.length * HOUR }}
            onDragOver={canPlan ? event => event.preventDefault() : undefined} onDrop={canPlan ? event => drop(event, key) : undefined}>
            {dayItems.map(item => {
              const { h, min } = zoned(item.at, zone);
              const lane = lanes.get(item)!;
              return <EventCard key={itemKey(item)} item={item} zone={zone} hour12={hour12} now={now} wide={wide}
                top={((h - start) * 60 + min) / 60 * HOUR + 1} height={HOUR - (wide ? 8 : 9)} left={`calc(${(lane.index / lane.count) * 100}% + 5px)`}
                width={`calc(${100 / lane.count}% - 10px)`} draggable={canPlan && (item.kind === 'draft' || item.post.capabilities.reschedule.allowed)} open={() => open(item)} />;
            })}
            {key === todayKey && nowTop >= 0 && nowTop <= hours.length * HOUR && <div className="now-rule" style={{ top: nowTop }}>
              <i />{wide && <span>{clock(new Date(now), zone, hour12)}</span>}</div>}
          </div>;
        })}
      </div>
    </div>
  </div>;
}

function layout(items: Item[], zone: string) {
  const result = new Map<Item, { index: number; count: number }>();
  let group: Item[] = [];
  const flush = () => { group.forEach((item, index) => result.set(item, { index, count: group.length })); group = []; };
  for (const item of items) {
    const last = group[group.length - 1];
    const minute = (value: Item) => { const { h, min } = zoned(value.at, zone); return h * 60 + min; };
    if (last && minute(item) - minute(group[0]) >= 55) flush();
    group.push(item);
  }
  flush();
  return result;
}

function tintOf(color: string) {
  const value = parseInt(color.slice(1), 16);
  const mix = (shift: number) => Math.round(((value >> shift) & 255) * 0.1 + 255 * 0.9);
  return `rgb(${mix(16)}, ${mix(8)}, ${mix(0)})`;
}
function inkOf(color: string) {
  const value = parseInt(color.slice(1), 16);
  const mix = (shift: number) => Math.round(((value >> shift) & 255) * 0.72);
  return `rgb(${mix(16)}, ${mix(8)}, ${mix(0)})`;
}

function campaignBars(campaigns: Campaign[], items: Item[], zone: string, keys: string[]) {
  return campaigns.flatMap(campaign => {
    const dates = items.filter(item => (item.kind === 'post' ? item.post.campaignId : item.draft.campaignId) === campaign.id)
      .map(item => dateKey(item.at, zone)).sort();
    if (!dates.length) return [];
    const first = dates[0], last = dates[dates.length - 1];
    const visible = keys.filter(key => key >= first && key <= last);
    if (!visible.length) return [];
    const total = Math.round((utcDay(last).getTime() - utcDay(first).getTime()) / 86_400_000) + 1;
    const day = Math.round((utcDay(visible[0]).getTime() - utcDay(first).getTime()) / 86_400_000) + 1;
    return [{ id: campaign.id, name: campaign.name, color: campaign.color, from: keys.indexOf(visible[0]), span: visible.length,
      count: dates.filter(date => keys.includes(date)).length, day, of: total > 1 ? total : 0 }];
  });
}

function MonthGrid({ days, month, items, zone, todayKey, hour12, campaigns, open, pick, sunday }: {
  days: Date[]; month: number; items: Item[]; zone: string; todayKey: string; hour12: boolean; campaigns: Campaign[];
  open: (item: Item) => void; pick: (key: string) => void; sunday: boolean;
}) {
  const weeks = Array.from({ length: days.length / 7 }, (_, index) => days.slice(index * 7, index * 7 + 7));
  const names = Array.from({ length: 7 }, (_, index) => fmt({ weekday: 'short' }).format(addDays(utcDay('2026-11-01'), index + (sunday ? 0 : 1))));
  return <div className="month">
    <div className="month-head">{names.map(name => <span key={name}>{name}</span>)}</div>
    {weeks.map(week => {
      const keys = week.map(keyOf);
      const bars = campaignBars(campaigns, items, zone, keys);
      return <div className="month-week" key={keys[0]}>
        {bars.length > 0 && <div className="month-bars">{bars.map(bar => <div key={bar.id} className="month-bar"
          style={{ gridColumn: `${bar.from + 1} / span ${bar.span}`, background: bar.color }}>{bar.name}</div>)}</div>}
        <div className="month-cells">
          {week.map(day => {
            const key = keyOf(day);
            const dayItems = items.filter(item => dateKey(item.at, zone) === key).sort((a, b) => a.at.getTime() - b.at.getTime());
            const label = day.getUTCDate() === 1 ? `${fmt({ month: 'short' }).format(day)} 1` : String(day.getUTCDate());
            return <div key={key} className={`month-cell${key === todayKey ? ' today' : ''}${day.getUTCMonth() !== month ? ' outside' : ''}`}>
              <button type="button" className="month-date" onClick={() => pick(key)} aria-label={fmt({ dateStyle: 'full' }).format(day)}>{label}</button>
              {dayItems.slice(0, 2).map(item => {
                const look = cardStyle(item);
                const state = stateLabel(item);
                return <button type="button" key={itemKey(item)} className={`${look.className} ev-month`} style={look.style} onClick={() => open(item)}>
                  <span className="ev-top"><NetworkDot provider={item.kind === 'post' ? item.provider : 'x'} size={18} ring={look.className.includes('queued')} />
                    {state && <span className="ev-state">{state}</span>}<span className="ev-time">{clock(item.at, zone, hour12)}</span></span>
                  <span className="tr ev-title">{firstLine(itemText(item))}</span><span className="tr ev-sub">{secondLine(itemText(item))}</span>
                </button>;
              })}
              {dayItems.length > 2 && <button type="button" className="more" onClick={() => pick(key)}>+{dayItems.length - 2} more</button>}
            </div>;
          })}
        </div>
      </div>;
    })}
  </div>;
}

function DayPanel({ day, items, drafts, zone, hour12, edit, newPost, accounts }: {
  day: Date; items: Item[]; drafts: Draft[]; zone: string; hour12: boolean; edit: (draft: Draft) => void; newPost?: () => void; accounts: SocialAccount[];
}) {
  const posts = items.flatMap(item => item.kind === 'post' ? [item.post] : []);
  const published = posts.filter(post => ['published', 'partially_published'].includes(post.status)).length;
  const scheduled = posts.filter(post => ['scheduled', 'pending_approval', 'publishing'].includes(post.status)).length;
  const planned = items.filter(item => item.kind === 'draft').length;
  const providers = [...new Set(accounts.map(account => account.provider))];
  return <aside className="day-panel">
    <h2>{fmt({ weekday: 'long' }).format(day)} at a glance</h2>
    <div className="glance">{[[published, 'Published'], [scheduled, 'Scheduled'], [planned, 'Draft']].map(([value, label]) =>
      <div key={label}><b>{value}</b><span>{label}</span></div>)}</div>
    {providers.length > 0 && <div className="side-card"><h3>Channels today</h3>
      {providers.map(provider => {
        const mine = items.filter(item => item.kind === 'post' ? item.post.targets.some(target => target.provider === provider) : false);
        const next = mine.find(item => item.kind === 'post' && ['scheduled', 'pending_approval'].includes(item.post.status));
        const done = mine.some(item => item.kind === 'post' && item.post.status === 'published');
        return <div className="channel-row" key={provider}><NetworkDot provider={provider} size={22} /><span>{networkName(provider)}</span>
          {next ? <span className="chip-outline">{next.kind === 'post' && next.post.status === 'pending_approval' ? 'Waiting' : 'Queued'} {clock(next.at, zone, hour12)}</span>
            : done ? <Pill tone="green">Posted</Pill> : <span className="chip-muted">Nothing</span>}</div>;
      })}</div>}
    <div className="side-card"><h3>Ideas for today</h3>
      {drafts.slice(0, 4).map(draft => <button type="button" className="idea" key={draft.id} draggable={!!newPost}
        onDragStart={event => event.dataTransfer.setData('text/postset', `draft:${draft.id}`)} onClick={() => edit(draft)}>{firstLine(draft.body)}</button>)}
      {!drafts.length && newPost && <button type="button" className="idea add" onClick={newPost}><Sparkles size={14} />Write an idea</button>}
      <p className="side-hint">{drafts.length ? 'Drag an idea onto a time slot to schedule it.' : 'Unscheduled drafts show up here.'}</p>
    </div>
  </aside>;
}

function DatePicker({ value, today, sunday, marked, choose, close }: {
  value: string; today: string; sunday: boolean; marked: Set<string>; choose: (key: string) => void; close: () => void;
}) {
  const [month, setMonth] = useState(() => { const date = utcDay(value); return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)); });
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const outside = (event: MouseEvent) => { if (ref.current && !ref.current.parentElement?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', escape); };
  }, [close]);
  const offset = (month.getUTCDay() + (sunday ? 0 : 6)) % 7;
  const cells = Array.from({ length: 42 }, (_, index) => addDays(month, index - offset));
  const letters = sunday ? ['S', 'M', 'T', 'W', 'T', 'F', 'S'] : ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
  const selected = utcDay(value);
  const weekOf = (date: Date) => keyOf(addDays(date, -((date.getUTCDay() + (sunday ? 0 : 6)) % 7)));
  return <div className="date-pop" role="dialog" aria-label="Choose a date" ref={ref}>
    <div className="dp-head"><b>{fmt({ month: 'long', year: 'numeric' }).format(month)}</b>
      <span><button type="button" className="sq-btn sm" aria-label="Previous month" onClick={() => setMonth(new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - 1, 1)))}><ChevronLeft size={15} /></button>
        <button type="button" className="sq-btn sm" aria-label="Next month" onClick={() => setMonth(new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 1)))}><ChevronRight size={15} /></button></span></div>
    <div className="dp-grid">
      {letters.map((letter, index) => <span key={index} className="dp-letter">{letter}</span>)}
      {Array.from({ length: 6 }, (_, row) => {
        const week = cells.slice(row * 7, row * 7 + 7);
        const current = weekOf(week[0]) === weekOf(selected);
        return <Fragment key={row}>{week.map((date, index) => {
          const key = keyOf(date);
          return <button type="button" key={key} className={`dp-day${current ? ' wk' : ''}${current && index === 0 ? ' wk-start' : ''}${current && index === 6 ? ' wk-end' : ''}${date.getUTCMonth() !== month.getUTCMonth() ? ' out' : ''}${key === today ? ' today' : ''}`}
            onClick={() => choose(key)}>{date.getUTCDate()}{marked.has(key) && <i />}</button>;
        })}</Fragment>;
      })}
    </div>
    <div className="dp-quick">
      <button type="button" className="chip warm" onClick={() => choose(today)}>Today</button>
      <button type="button" className="chip" onClick={() => choose(keyOf(addDays(utcDay(today), 7)))}>Next week</button>
      <button type="button" className="chip" onClick={() => { const date = utcDay(today); choose(keyOf(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)))); }}>Next month</button>
    </div>
    <p className="dp-hint">Press <kbd>G</kbd> to open from anywhere</p>
  </div>;
}

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const parts = text.split(new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'));
  return <>{parts.map((part, index) => part.toLowerCase() === query.toLowerCase() ? <mark key={index}>{part}</mark> : part)}</>;
}

function SearchDialog({ posts, drafts, zone, hour12, todayKey, close, open, reveal }: {
  posts: Publication[]; drafts: Draft[]; zone: string; hour12: boolean; todayKey: string; close: () => void; open: (item: Item) => void; reveal: (key: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<'all' | 'scheduled' | 'published' | 'drafts'>('all');
  const [networks, setNetworks] = useState<Set<string>>(new Set());
  const [range, setRange] = useState('any');
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  const term = query.trim().toLowerCase();
  const providers = [...new Set(posts.flatMap(post => post.targets.map(target => target.provider)))];
  const within = (at: Date) => range === 'any' || Math.abs(Date.now() - at.getTime()) <= Number(range) * 86_400_000;
  const all: Item[] = [
    ...posts.map(post => ({ kind: 'post' as const, post, at: new Date(post.scheduledAt), provider: post.targets[0]?.provider ?? 'x' })),
    ...drafts.map(draft => ({ kind: 'draft' as const, draft, at: new Date(draft.plannedAt ?? draft.updatedAt), provider: 'x' })),
  ].filter(item => (!term || itemText(item).toLowerCase().includes(term)) && within(item.at)
    && (!networks.size || (item.kind === 'post' && item.post.targets.some(target => networks.has(target.provider))))
    && (kind === 'all' || (kind === 'drafts' ? item.kind === 'draft' : item.kind === 'post' && (kind === 'published'
      ? ['published', 'partially_published'].includes(item.post.status) : ['scheduled', 'pending_approval', 'publishing'].includes(item.post.status)))));
  const undated = (item: Item) => item.kind === 'draft' && !item.draft.plannedAt;
  const upcoming = all.filter(item => item.kind === 'draft' || !['published', 'partially_published', 'failed'].includes(item.post.status))
    .sort((a, b) => Number(undated(a)) - Number(undated(b)) || a.at.getTime() - b.at.getTime());
  const done = all.filter(item => !upcoming.includes(item)).sort((a, b) => b.at.getTime() - a.at.getTime());
  const ordered = [...upcoming, ...done];
  const when = (item: Item) => {
    if (undated(item)) return 'No date';
    const at = item.at;
    const key = dateKey(at, zone);
    const day = key === todayKey ? 'Today' : fmt({ weekday: 'short', day: 'numeric' }).format(utcDay(key));
    return `${day} · ${clock(at, zone, hour12)}`;
  };
  function keys(event: React.KeyboardEvent) {
    if (event.key === 'ArrowDown') { event.preventDefault(); setActive(value => Math.min(ordered.length - 1, value + 1)); }
    if (event.key === 'ArrowUp') { event.preventDefault(); setActive(value => Math.max(0, value - 1)); }
    const item = ordered[active];
    if (event.key === 'Enter' && item) { event.preventDefault(); if (event.metaKey || event.ctrlKey) open(item); else reveal(dateKey(item.at, zone)); }
  }
  const row = (item: Item) => {
    const index = ordered.indexOf(item);
    const text = itemText(item);
    return <button type="button" key={itemKey(item)} className={index === active ? 'sr-row active' : 'sr-row'} onMouseEnter={() => setActive(index)}
      onClick={() => open(item)}>
      <NetworkDot provider={item.kind === 'post' ? item.provider : 'x'} size={32} />
      <span className="sr-text"><span className="tr strong"><Highlight text={firstLine(text)} query={term} /></span><span className="tr muted">{secondLine(text)}</span></span>
      {item.kind === 'draft' ? <span className="chip-outline">Draft</span> : item.post.status === 'scheduled' ? <Pill tone="dark">Scheduled</Pill> : <PostStatus status={item.post.status} />}
      <span className="sr-when">{when(item)}</span>
    </button>;
  };
  return <dialog ref={ref} className="search-modal" aria-label="Search posts" onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === ref.current) close(); }}>
    <div className="sr-input"><Search size={20} /><input autoFocus value={query} placeholder="Search posts" aria-label="Search posts" onKeyDown={keys}
      onChange={event => { setQuery(event.target.value); setActive(0); }} /><span className="sr-count">{ordered.length} result{ordered.length === 1 ? '' : 's'}</span><kbd>esc</kbd></div>
    <div className="sr-filters">
      {(['all', 'scheduled', 'published', 'drafts'] as const).map(value => <button type="button" key={value} className={kind === value ? 'chip dark' : 'chip'}
        aria-pressed={kind === value} onClick={() => setKind(value)}>{value[0].toUpperCase() + value.slice(1)}</button>)}
      {providers.length > 0 && <span className="sr-sep" />}
      {providers.map(provider => <button type="button" key={provider} className={networks.size && !networks.has(provider) ? 'net-toggle off' : 'net-toggle'}
        aria-pressed={networks.has(provider)} aria-label={networkName(provider)} onClick={() => setNetworks(previous => {
          const next = new Set(previous); if (next.has(provider)) next.delete(provider); else next.add(provider); return next;
        })}><NetworkDot provider={provider} size={28} /></button>)}
      <span className="page-spacer" />
      <select className="chip-select" value={range} onChange={event => setRange(event.target.value)} aria-label="Time range">
        <option value="any">Any time</option><option value="7">Past or next 7 days</option><option value="30">Past or next 30 days</option><option value="90">Past or next 90 days</option>
      </select>
    </div>
    <div className="sr-results">
      {upcoming.length > 0 && <><span className="sr-group">UPCOMING</span>{upcoming.map(row)}</>}
      {done.length > 0 && <><span className="sr-group">PUBLISHED</span>{done.map(row)}</>}
      {!ordered.length && <p className="sr-empty">No posts match “{query}”.</p>}
    </div>
    <div className="sr-foot"><span><kbd>↑↓</kbd>Navigate</span><span><kbd>↵</kbd>Open in calendar</span><span><kbd>{/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl'}↵</kbd>Edit post</span></div>
  </dialog>;
}
