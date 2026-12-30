import type { z } from 'zod';
import type { inboxCapabilities } from '../../../packages/contracts/capabilities.ts';
import { ArrowDownWideNarrow, ArrowUpNarrowWide, Bookmark, Bot, Inbox as InboxIcon, Link2, Search, Sparkles, Trash2, X } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import { request, type Identity, type Workspace } from '../client.ts';
import { realtimeEvent } from '../realtime.ts';
import { Avatar, NetworkDot, networkName } from '../ui.tsx';
import { AccountFilter, RailSlot } from './calendar.tsx';
import { useAccounts } from './social.tsx';
import { ReconcileForm } from './reconcile.tsx';
import { XChat } from './x-chat.tsx';

type Label = 'question' | 'lead' | 'praise' | 'complaint';
type Kind = 'comment' | 'mention' | 'message' | 'review';
type View = 'open' | 'mine' | 'unassigned' | 'leads' | 'done';
type Thread = {
  id: string; accountId: string; workspaceId: string; externalId: string; author: string; snippet: string; provider: string;
  account: string; updatedAt: string; resolvedAt: string | null; assignedTo: string | null; assignedAgentId: string | null; unread?: boolean; kind: Kind; label: Label | null;
};
type Counts = Record<View, number> & { unread: number };
type Message = { id: string; author: string; text: string; direction: 'inbound' | 'outbound'; status: string; failure: string | null; createdAt: string };
type Detail = {
  conversation: Thread & { assignee: string | null; authorThreads: number };
  post: { id: string; body: string; externalId: string | null; publishedAt: string | null; account: string; username: string | null; provider: string; media: { id: string; mimeType: string }[] } | null;
  messages: Message[]; capabilities: z.infer<typeof inboxCapabilities>; canSuggest: boolean;
};
type Saved = { id: string; title: string; body: string };
type Assignee = { id: string; name: string; type: 'member' | 'agent' };

const views: [View, string][] = [['open', 'All open'], ['mine', 'Assigned to me'], ['unassigned', 'Unassigned'], ['leads', 'Leads'], ['done', 'Done']];
const labels: [Label, string][] = [['question', 'Question'], ['lead', 'Lead'], ['praise', 'Praise'], ['complaint', 'Complaint']];
const kinds: Record<Kind, string> = { comment: 'Comment', mention: 'Mention', message: 'DM', review: 'Review' };
const tones = ['#ffe7d6', '#dbe7ff', '#f3e8ff', '#dcfce7', '#fef3c7', '#fce7f3'];
const tone = (name: string) => tones[[...name].reduce((sum, character) => sum + character.charCodeAt(0), 0) % tones.length];
const initials = (name: string) => name.replace(/^@/, '').split(/[\s._-]+/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toUpperCase() || '?';
const postUrl = (provider: string, externalId: string | null) => provider === 'x' && externalId ? `https://x.com/i/web/status/${externalId}` : null;

function ago(iso: string) {
  const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)}h`;
  if (minutes < 48 * 60) return 'Yesterday';
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(iso));
}
function sentLabel(message: Message, provider: string) {
  if (message.status === 'outcome_unknown') return 'Check the provider';
  if (message.status === 'pending' || message.status === 'sending') return 'Sending…';
  if (message.status === 'failed') return message.failure ? `Not sent · ${message.failure}` : 'Not sent';
  return `Sent on ${networkName(provider)}`;
}

function Person({ name, provider, size = 40 }: { name: string; provider: string; size?: number }) {
  return <span className="ib-person" style={{ width: size, height: size }}>
    <span className="ib-initials" style={{ background: tone(name), fontSize: size >= 40 ? 13 : 11 }}>{initials(name)}</span>
    <NetworkDot provider={provider} size={size >= 40 ? 15 : 13} ring /></span>;
}

function LabelPill({ label }: { label: Label | null }) {
  if (!label) return null;
  return <span className={`ib-label ${label}`}>{labels.find(([value]) => value === label)![1]}</span>;
}

export function XDirectInbox({ workspace }: { workspace: Workspace }) {
  const load = useAccounts(workspace.id);
  const accounts = load?.result?.accounts.filter(account => account.provider === 'x' && account.status !== 'disconnected');
  return <section className="ib-list card">
    <header><h1>X direct messages</h1></header>
    <div className="ib-rows">
      {load?.error ? <p className="error" role="alert">{load.error}</p> :
        !accounts ? <p role="status">Loading accounts…</p> :
        !accounts.length ? <p className="ib-empty">Connect an X account in Settings → Accounts to use direct messages.</p> :
        accounts.map(account => <XChat key={account.id} account={account} workspaceId={workspace.id} inbox />)}
    </div>
  </section>;
}

export function InboxView({ workspace, identity, openPost }: { workspace: Workspace; identity: Identity; openPost?: (postId: string) => void }) {
  const [threads, setThreads] = useState<Thread[]>();
  const [counts, setCounts] = useState<Counts>();
  const [unreadByAccount, setUnreadByAccount] = useState<Record<string, number>>({});
  const [view, setView] = useState<View>('open');
  const [kind, setKind] = useState<'' | 'mention' | 'comment' | 'message' | 'request'>('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'latest' | 'oldest'>('latest');
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [activeId, setActiveId] = useState('');
  const [detail, setDetail] = useState<Detail>();
  const [people, setPeople] = useState<Assignee[]>([]);
  const [revision, setRevision] = useState(0);
  const [reply, setReply] = useState('');
  const [suggested, setSuggested] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [linking, setLinking] = useState(false);
  const [link, setLink] = useState('');
  const [library, setLibrary] = useState(false);
  const [saved, setSaved] = useState<Saved[]>([]);
  const [naming, setNaming] = useState<string | null>(null);
  const requestId = useRef(crypto.randomUUID());
  const asked = useRef(new Set<string>());
  const box = useRef<HTMLTextAreaElement>(null);
  const accounts = (useAccounts(workspace.id)?.result?.accounts ?? []).filter(account => account.status !== 'disconnected');
  const listed = (threads ?? []).filter(thread => !hidden.has(thread.accountId) && (!kind || thread.kind === kind));
  const active = listed.find(thread => thread.id === activeId) ?? listed[0];
  const shown = detail?.conversation.id === active?.id ? detail : undefined;
  const inbound = [...(shown?.messages ?? [])].reverse().find(message => message.direction === 'inbound');
  const last = shown?.messages.at(-1);
  const provider = shown?.conversation.provider ?? active?.provider ?? 'x';
  const direct = shown?.conversation.kind === 'message';
  const replyTo = inbound?.author ?? shown?.conversation.author;
  const external = shown && !direct && postUrl(provider, shown.post?.externalId ?? shown.conversation.externalId);
  const members = people.filter(person => person.type !== 'agent');
  const agents = people.filter(person => person.type === 'agent');
  const assignedValue = shown?.conversation.assignedTo ? `user:${shown.conversation.assignedTo}`
    : shown?.conversation.assignedAgentId ? `agent:${shown.conversation.assignedAgentId}` : '';
  const assigneeBadge = !shown?.conversation.assignee ? null : shown.conversation.assignedAgentId
    ? <span aria-hidden="true" className="ib-assign-bot"><Bot size={13} /></span>
    : <Avatar name={shown.conversation.assignee} size={20} plain />;
  const assignBody = (value: string) => value.startsWith('agent:') ? { agentId: value.slice(6) }
    : value.startsWith('user:') ? { userId: value.slice(5) } : { userId: null };

  useEffect(() => {
    const refresh = () => setRevision(value => value + 1);
    window.addEventListener(realtimeEvent, refresh);
    return () => window.removeEventListener(realtimeEvent, refresh);
  }, []);

  useEffect(() => {
    let current = true;
    if (kind === 'request') { setThreads([]); return; }
    const search = new URLSearchParams({ workspaceId: workspace.id, view, sort, ...(kind ? { kind } : {}), ...(query ? { query } : {}) });
    const load = () => request<{ threads: Thread[]; counts: Counts; accounts: Record<string, number> }>(`/api/v1/inbox?${search}`).then(result => {
      if (!current) return;
      setThreads(result.threads); setCounts(result.counts); setUnreadByAccount(result.accounts); setError('');
    }).catch(reason => { if (current) setError(reason.message); });
    const debounce = window.setTimeout(load, query ? 220 : 0);
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 15000);
    return () => { current = false; window.clearTimeout(debounce); window.clearInterval(timer); };
  }, [workspace.id, view, sort, query, revision, kind]);

  useEffect(() => {
    let live = true;
    request<{ replies: Saved[] }>(`/api/v1/workspaces/${workspace.id}/saved-replies`).then(result => { if (live) setSaved(result.replies); }).catch(() => undefined);
    return () => { live = false; };
  }, [workspace.id]);

  useEffect(() => {
    const id = active?.id;
    if (!id) return;
    let current = true;
    const load = () => request<Detail>(`/api/v1/inbox/${id}`).then(result => {
      if (current) setDetail(result);
      if (result.capabilities.assign.allowed && current) {
        return request<{ members: typeof people }>(`/api/v1/inbox/${id}/assignees`).then(({ members }) => { if (current) setPeople(members); });
      }
    }).catch(reason => { if (current) setError(reason.message); });
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 12000);
    return () => { current = false; window.clearInterval(timer); };
  }, [active?.id, revision]);

  // Draft a suggestion once for each new incoming message, when the deployment has an assistant.
  const autoSuggest = useEffectEvent(() => {
    if (!shown?.canSuggest || !shown.capabilities.reply.allowed || !last || last.direction !== 'inbound' || reply || asked.current.has(last.id)) return;
    asked.current.add(last.id);
    void suggest('draft');
  });
  useEffect(() => { autoSuggest(); }, [shown?.conversation.id, last?.id]);
  const current = useRef('');
  current.current = active?.id ?? '';

  // Opening a conversation, by choice or as the first in the list, marks it read.
  const markRead = useEffectEvent(() => {
    if (!active?.unread) return;
    void request(`/api/v1/inbox/${active.id}/read`, {}).then(() => setRevision(value => value + 1)).catch(reason => setError(reason.message));
  });
  useEffect(() => { markRead(); }, [active?.id, active?.updatedAt]);

  function choose(thread: Thread) {
    setActiveId(thread.id); setReply(''); setSuggested(false); setLinking(false); setLibrary(false); requestId.current = crypto.randomUUID();
  }

  async function act(suffix: string, value: unknown, sent = false) {
    if (!active || busy) return;
    setBusy(true); setError('');
    try {
      await request(`/api/v1/inbox/${active.id}/${suffix}`, value);
      if (sent) { setReply(''); setSuggested(false); requestId.current = crypto.randomUUID(); }
      setRevision(value => value + 1);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not update this conversation.'); }
    finally { setBusy(false); }
  }

  async function suggest(style: 'draft' | 'friendlier' | 'shorter') {
    if (!active) return;
    const id = active.id;
    setThinking(true); setError('');
    try {
      const result = await request<{ reply: string; label: Label | null }>(`/api/v1/inbox/${id}/suggest`, { style, ...(style === 'draft' ? {} : { text: reply }) });
      if (current.current !== id) return;
      setReply(result.reply); setSuggested(true);
      if (result.label) setRevision(value => value + 1);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not suggest a reply.'); }
    finally { setThinking(false); }
  }

  function insert(text: string) {
    const field = box.current;
    if (reply.includes('[LINK]') && /^https?:/.test(text)) { setReply(reply.replace('[LINK]', text)); return; }
    const start = field?.selectionStart ?? reply.length, end = field?.selectionEnd ?? reply.length;
    const before = reply.slice(0, start), after = reply.slice(end);
    const spacer = before && !/\s$/.test(before) ? ' ' : '';
    setReply(before + spacer + text + after);
    window.setTimeout(() => field?.focus());
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if ((!inbound && !direct) || !reply.trim()) return;
    void act('reply', { ...(!direct && inbound ? { replyTo: inbound.id } : {}), text: reply, requestId: requestId.current }, true);
  }

  const toggleAccount = (id: string) => setHidden(previous => { const next = new Set(previous); if (next.has(id)) next.delete(id); else next.add(id); return next; });

  return <section className="ib">
    <RailSlot>
      <div className="rail-card rail-list ib-views"><span className="rail-title">Views</span>
        {views.map(([value, label]) => <button type="button" key={value} aria-pressed={view === value} onClick={() => { setView(value); setActiveId(''); }}>
          <span>{label}</span><em>{counts?.[value] ?? ''}</em></button>)}</div>
      {accounts.length > 0 && <AccountFilter accounts={accounts} total={accounts.length} hidden={hidden} counts={new Map()} label="Unread" workspace={workspace.name}
        toggle={toggleAccount} renderCount={account => unreadByAccount[account.id] ? <span className="ib-unread-badge">{unreadByAccount[account.id]}</span> : <span className="count">0</span>} />}
    </RailSlot>
    <aside className="ib-list card">
      <header><h1>Inbox</h1><span>{counts ? `${counts.open} open · ${counts.unread} unread` : ''}</span></header>
      <select className="input select" aria-label="Conversation type" value={kind}
        onChange={event => { setKind(event.target.value as typeof kind); setActiveId(''); setReply(''); setQuery(''); }}>
        <option value="">All conversations</option><option value="mention">Mentions</option>
        <option value="comment">Public replies</option><option value="message">Direct messages</option>
        <option value="request">X message requests</option>
      </select>
      <div className="ib-search"><Search size={15} />
        <input disabled={kind === 'request'} value={query} onChange={event => setQuery(event.target.value)} aria-label="Search non-X-DM conversations" placeholder="Search excludes X DMs" />
        <button type="button" className="ib-sort" aria-label={sort === 'latest' ? 'Newest first. Show oldest first' : 'Oldest first. Show newest first'}
          title={sort === 'latest' ? 'Newest first' : 'Oldest first'} onClick={() => setSort(sort === 'latest' ? 'oldest' : 'latest')}>
          {sort === 'latest' ? <ArrowDownWideNarrow size={15} /> : <ArrowUpNarrowWide size={15} />}</button></div>
      <div className="ib-rows">
        {!query && (!kind || kind === 'message' || kind === 'request') && accounts.filter(account => account.provider === 'x' && !hidden.has(account.id)).map(account =>
          <XChat key={`${workspace.id}:${account.id}:${kind}`} account={account} workspaceId={workspace.id} inbox filter={kind || undefined} />)}
        {listed.map(thread => <button key={thread.id} type="button" className={`ib-row ${active?.id === thread.id ? 'chosen' : ''} ${thread.unread ? 'unread' : ''}`}
          aria-current={active?.id === thread.id || undefined} onClick={() => choose(thread)}>
          <Person name={thread.author} provider={thread.provider} />
          <span className="ib-row-text">
            <span className="ib-row-top"><b>{thread.author}</b><small>{ago(thread.updatedAt)}</small></span>
            <span className="ib-snippet">{thread.snippet}</span>
            <span className="ib-row-tags"><span>{kinds[thread.kind]}</span><LabelPill label={thread.label} />{thread.unread && <span className="sr-only">Unread</span>}</span>
          </span></button>)}
        {threads && !listed.length && <p className="ib-empty">{query ? 'No conversations match your search.' : view === 'done' ? 'Nothing marked done yet.' : 'You’re all caught up.'}</p>}
      </div>
    </aside>
    <div className="ib-detail card">
      {error && <p role="alert" className="error ib-error">{error}</p>}
      {shown && active ? <>
        <header className="ib-head">
          <Person name={shown.conversation.author} provider={provider} />
          <div className="ib-who"><span><b>{shown.conversation.author}</b>
            <label className={`ib-label-select ${shown.conversation.label ?? 'none'}`}><span className="sr-only">Label</span>
              <select value={shown.conversation.label ?? ''} disabled={busy || !shown.capabilities.resolve.allowed} onChange={event => void act('label', { label: event.target.value || null })}>
                <option value="">Add label</option>{labels.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label></span>
            <small>{kinds[shown.conversation.kind]} on {networkName(provider)} · {active.account} · {shown.conversation.authorThreads} {shown.conversation.authorThreads === 1 ? 'conversation' : 'conversations'}</small></div>
          <span className="page-spacer" />
          {shown.capabilities.assign.allowed ? <label className="ib-assign">{assigneeBadge}
            <span className="sr-only">Assignee</span>
            <select value={assignedValue} disabled={busy} onChange={event => void act('assign', assignBody(event.target.value))}>
              <option value="">Unassigned</option>
              <optgroup label="People">{members.map(member => <option key={member.id} value={`user:${member.id}`}>{member.id === identity.user.id ? 'Assigned to me' : member.name}</option>)}</optgroup>
              {agents.length > 0 && <optgroup label="Agents">{agents.map(agent => <option key={agent.id} value={`agent:${agent.id}`}>{agent.name}</option>)}</optgroup>}</select></label>
            : shown.conversation.assignee && <span className="ib-assign static">{assigneeBadge}
              {shown.conversation.assignedTo === identity.user.id ? 'Assigned to me' : shown.conversation.assignee}</span>}
          {shown.capabilities.resolve.allowed && <button type="button" className="btn btn-dark tall" disabled={busy} onClick={() => void act('resolve', { resolved: !shown.conversation.resolvedAt })}>
            {shown.conversation.resolvedAt ? 'Reopen' : 'Mark done'}</button>}
        </header>
        <div className="ib-scroll">
          {shown.post && <article className="ib-post">
            <header><span className="cp-avatar">{shown.post.account.slice(0, 1).toUpperCase()}</span>
              <span className="cp-who"><b>{shown.post.account}</b><small>{shown.post.username ? `@${shown.post.username.replace(/^@/, '')} · ` : ''}
                {shown.post.publishedAt ? new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(shown.post.publishedAt)) : ''}</small></span>
              <NetworkDot provider={shown.post.provider} size={24} /></header>
            <p>{shown.post.body}</p>
            {shown.post.media[0]?.mimeType.startsWith('image/') && <img className="ib-post-media" src={`/api/v1/media/${shown.post.media[0].id}/content`} alt="" />}
            <footer><span>{shown.messages.length} {shown.messages.length === 1 ? 'reply' : 'replies'} in this thread</span><span className="page-spacer" />
              {openPost && <button type="button" className="ib-link" onClick={() => openPost(shown.post!.id)}>Open in calendar</button>}
              {external && <a className="ib-link" href={external} target="_blank" rel="noopener noreferrer">View on {networkName(provider)}</a>}</footer>
          </article>}
          {!shown.post && external && <p className="ib-context"><a className="ib-link" href={external} target="_blank" rel="noopener noreferrer">View conversation on {networkName(provider)}</a></p>}
          <div className="ib-thread">{shown.messages.map(message => <div key={message.id} className={`ib-msg ${message.direction}`}>
            <p>{message.text}</p>
            <small>{message.author} · {message.direction === 'inbound' ? ago(message.createdAt) : sentLabel(message, provider)}</small>
            {shown.capabilities.reconcile.allowed && message.status === 'outcome_unknown' && <ReconcileForm busy={busy} save={value => void act(`replies/${message.id}/reconcile`, value)} />}
          </div>)}</div>
        </div>
        {shown.capabilities.reply.allowed && (inbound || direct) ? <form className="ib-reply" onSubmit={send}>
          {(suggested || thinking) && <span className="ib-suggested"><Sparkles size={13} />{thinking ? 'Drafting a reply…' : <><b>Suggested reply</b> in your brand voice</>}</span>}
          <div className="ib-box">
            <textarea ref={box} maxLength={2000} rows={3} value={reply} disabled={thinking} aria-label={`Reply to ${replyTo}`} placeholder={`Reply to ${replyTo}…`}
              onChange={event => { setReply(event.target.value); if (!event.target.value) setSuggested(false); }} />
            {linking && <div className="ib-inline"><input className="input" type="url" value={link} autoFocus placeholder="https://" aria-label="Link to insert"
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); if (link) { insert(link); setLink(''); setLinking(false); } } if (event.key === 'Escape') setLinking(false); }}
              onChange={event => setLink(event.target.value)} />
              <button type="button" className="btn" disabled={!/^https?:\/\/\S+$/.test(link)} onClick={() => { insert(link); setLink(''); setLinking(false); }}>Insert</button>
              <button type="button" className="sq-btn" aria-label="Cancel" onClick={() => setLinking(false)}><X size={14} /></button></div>}
            {library && <div className="ib-library" role="dialog" aria-label="Saved replies">
              {saved.map(item => <div key={item.id} className="ib-saved">
                <button type="button" onClick={() => { setReply(item.body); setSuggested(false); setLibrary(false); }}><b>{item.title}</b><span>{item.body}</span></button>
                <button type="button" className="sq-btn" aria-label={`Delete saved reply ${item.title}`} onClick={async () => {
                  try { await request(`/api/v1/workspaces/${workspace.id}/saved-replies/${item.id}/delete`, {}); setSaved(list => list.filter(entry => entry.id !== item.id)); }
                  catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not delete the saved reply.'); }
                }}><Trash2 size={13} /></button></div>)}
              {!saved.length && <p className="muted small">No saved replies yet.</p>}
              {naming === null ? <button type="button" className="link-action" disabled={!reply.trim()} onClick={() => setNaming('')}><Bookmark size={13} /> Save this reply</button>
                : <div className="ib-inline"><input className="input" value={naming} autoFocus maxLength={80} placeholder="Name, like Pricing" aria-label="Saved reply name" onChange={event => setNaming(event.target.value)} />
                  <button type="button" className="btn" disabled={!naming.trim()} onClick={async () => {
                    try {
                      const result = await request<{ reply: Saved }>(`/api/v1/workspaces/${workspace.id}/saved-replies`, { title: naming, body: reply });
                      setSaved(list => [...list, result.reply].sort((a, b) => a.title.localeCompare(b.title))); setNaming(null);
                    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save the reply.'); }
                  }}>Save</button></div>}
            </div>}
            <div className="ib-tools">
              {shown.canSuggest && <>
                <button type="button" className="chip" disabled={thinking || !reply.trim()} onClick={() => void suggest('friendlier')}>Friendlier</button>
                <button type="button" className="chip" disabled={thinking || !reply.trim()} onClick={() => void suggest('shorter')}>Shorter</button></>}
              <button type="button" className="chip" aria-expanded={linking} onClick={() => { setLinking(!linking); setLibrary(false); }}><Link2 size={13} />Add link</button>
              <button type="button" className="chip" aria-expanded={library} onClick={() => { setLibrary(!library); setLinking(false); setNaming(null); }}>Saved replies</button>
              <span className="page-spacer" />
              <button className="btn btn-accent tall" disabled={busy || thinking || !reply.trim()}>{busy ? 'Sending…' : direct ? 'Send message' : 'Send reply'}</button>
            </div>
          </div>
        </form> : shown.conversation.resolvedAt ? <p className="ib-closed">Marked done. Reopen it to reply.</p>
          : !shown.capabilities.reply.allowed && <p className="ib-closed">{shown.capabilities.reply.reason}</p>}
      </> : <div className="ib-blank"><InboxIcon size={28} /><p>{active ? 'Loading conversation…' : threads ? 'Select a conversation to view it.' : 'Loading…'}</p></div>}
    </div>
  </section>;
}
