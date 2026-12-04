import { Inbox as InboxIcon, Search } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { request, type Identity } from '../client.ts';
import { realtimeEvent } from '../realtime.ts';
import { Network } from './social.tsx';
import { ReconcileForm } from './reconcile.tsx';

type Thread = {
  id: string; accountId: string; workspaceId: string; externalId: string; author: string; snippet: string; provider: string;
  account: string; updatedAt: string; resolvedAt: string | null; assignedTo: string | null; unread?: boolean;
};
type Message = {
  id: string; author: string; text: string; direction: 'inbound' | 'outbound';
  status: string; failure: string | null; createdAt: string;
};
type Detail = {
  conversation: Thread; messages: Message[];
  canReply: boolean; canAssign: boolean; canResolve: boolean; canReconcile: boolean;
};

const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });
function externalLabel(message: Message) {
  if (message.status === 'outcome_unknown') return 'Check the provider';
  if (message.status === 'pending' || message.status === 'sending') return 'Sending';
  if (message.status === 'failed') return 'Send failed';
  return message.status === 'sent' ? 'Sent' : '';
}

export function InboxView({ workspaceId, identity }: { workspaceId?: string; identity: Identity }) {
  const [threads, setThreads] = useState<Thread[]>();
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('open');
  const [assignment, setAssignment] = useState('all');
  const [sort, setSort] = useState('latest');
  const [account, setAccount] = useState('');
  const [activeId, setActiveId] = useState('');
  const [detail, setDetail] = useState<Detail>();
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  const [revision, setRevision] = useState(0);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(crypto.randomUUID());
  const open = threads?.filter(thread => !thread.resolvedAt).length ?? 0;
  const accounts = new Map(threads?.map(thread => [thread.accountId, thread.account]));
  const allVisible = (threads ?? []).filter(thread => (!account || thread.accountId === account) &&
    (assignment === 'all' || (assignment === 'mine' ? thread.assignedTo === identity.user.id : !thread.assignedTo)));
  const active = allVisible.find(thread => thread.id === activeId) ?? allVisible[0];
  const shown = detail?.conversation.id === active?.id ? detail : undefined;
  const inbound = [...(shown?.messages ?? [])].reverse().find(message => message.direction === 'inbound');

  useEffect(() => {
    const refresh = () => setRevision(value => value + 1);
    window.addEventListener(realtimeEvent, refresh);
    return () => window.removeEventListener(realtimeEvent, refresh);
  }, []);

  useEffect(() => {
    let current = true;
    const search = new URLSearchParams({ status, sort, ...(workspaceId ? { workspaceId } : {}), ...(query ? { query } : {}) });
    const load = () => request<{ threads: Thread[] }>(`/api/v1/inbox?${search}`).then(result => {
      if (current) { setThreads(result.threads); setError(''); }
    }).catch(reason => { if (current) setError(reason.message); });
    const debounce = window.setTimeout(load, 220);
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 15000);
    return () => { current = false; window.clearTimeout(debounce); window.clearInterval(timer); };
  }, [workspaceId, status, sort, query, revision]);

  useEffect(() => {
    const id = active?.id;
    if (!id) return;
    let current = true;
    const load = () => request<Detail>(`/api/v1/inbox/${id}`).then(result => {
      if (current) setDetail(result);
      if (result.canAssign && current) {
        return request<{ members: typeof people }>(`/api/v1/inbox/${id}/assignees`).then(({ members }) => { if (current) setPeople(members); });
      }
    }).catch(reason => { if (current) setError(reason.message); });
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 12000);
    return () => { current = false; window.clearInterval(timer); };
  }, [active?.id, revision]);

  async function act(suffix: string, value: unknown, sent = false) {
    if (!active || busy) return;
    setBusy(true);
    setError('');
    try {
      await request(`/api/v1/inbox/${active.id}/${suffix}`, value);
      if (sent) { setReply(''); requestId.current = crypto.randomUUID(); }
      setRevision(value => value + 1);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not update this conversation.'); }
    finally { setBusy(false); }
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!inbound || !reply.trim()) return;
    void act('reply', { replyTo: inbound.id, text: reply, requestId: requestId.current }, true);
  }

  return <section className="inbox-layout">
    <aside className="inbox-list">
      <header><h1>Inbox</h1><span>{open} open</span></header>
      <label className="calendar-search"><Search size={16} /><input value={query} onChange={event => {
        setQuery(event.target.value); setReply('');
      }} aria-label="Search conversations" placeholder="Search people and words…" /></label>
      <div className="inbox-filters">
        <label className="field">View<select value={status} onChange={event => setStatus(event.target.value)}>
          <option value="open">Open</option><option value="resolved">Done</option><option value="all">All</option></select></label>
        <label className="field">Order<select value={sort} onChange={event => setSort(event.target.value)}><option value="latest">Newest</option><option value="oldest">Oldest</option></select></label>
        <label className="field">Accounts<select value={account} onChange={event => setAccount(event.target.value)}>
          <option value="">All accounts</option>{Array.from(accounts, ([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label>
        <label className="field">Assigned<select value={assignment} onChange={event => setAssignment(event.target.value)}>
          <option value="all">Everyone</option><option value="mine">Me</option><option value="unassigned">Unassigned</option></select></label>
      </div>
      {allVisible.map(thread => <button key={thread.id} className={`inbox-row ${active?.id === thread.id ? 'chosen' : ''}`}
        aria-pressed={active?.id === thread.id} onClick={() => {
          setActiveId(thread.id); setReply(''); requestId.current = crypto.randomUUID();
          if (thread.unread) void request(`/api/v1/inbox/${thread.id}/read`, {}).then(() => setRevision(value => value + 1))
            .catch(reason => setError(reason.message));
        }}><Network provider={thread.provider} /><span><strong>{thread.author}</strong><small>{thread.snippet}</small></span>
        {thread.unread && <><span className="inbox-unread" aria-hidden="true" /><span className="sr-only">Unread</span></>}</button>)}
      {!allVisible.length && threads && <p className="inbox-empty">No conversations in this view.</p>}
    </aside>
    <div className="inbox-detail">
      {error && <p role="alert" className="error">{error}</p>}
      {shown ? <>
        <header><Network provider={active?.provider ?? 'x'} /><div><h2>{shown.conversation.author}</h2><p>{active?.account} · {active?.provider === 'google_business' ? 'Review' : 'Mention'}</p></div>
          {shown.canAssign && <label className="field">Assignee <select value={shown.conversation.assignedTo ?? ''} disabled={busy}
            onChange={event => void act('assign', { userId: event.target.value || null })}>
            <option value="">Unassigned</option>{people.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>}
          {shown.canResolve && <button className="primary" disabled={busy} onClick={() => void act('resolve', { resolved: !shown.conversation.resolvedAt })}>
            {shown.conversation.resolvedAt ? 'Reopen' : 'Mark done'}</button>}</header>
        <div className="inbox-messages">
          {inbound && <article className="panel inbox-source"><strong>{inbound.author}</strong><p>{inbound.text}</p>
            {active?.provider === 'x' && <a href={`https://x.com/i/web/status/${shown.conversation.externalId}`} target="_blank" rel="noopener noreferrer">Open conversation on X</a>}</article>}
          {shown.messages.filter(message => message.id !== inbound?.id).map(message =>
            <article key={message.id} className={`message-bubble ${message.direction}`}><strong>{message.author}</strong>
              <p>{message.text}</p><small>{date.format(new Date(message.createdAt))} {externalLabel(message)}</small>
              {shown.canReconcile && message.status === 'outcome_unknown' && <ReconcileForm busy={busy}
                save={value => void act(`replies/${message.id}/reconcile`, value)} />}</article>)}
        </div>
        {shown.canReply && inbound && <form className="inbox-composer fields" onSubmit={send}>
          <label className="field">Reply to {inbound.author}<textarea maxLength={2000} rows={3}
            value={reply} onChange={event => setReply(event.target.value)} placeholder="Write a reply…" /></label>
          <div className="form-actions"><button className="primary schedule-button" disabled={busy || !reply.trim()}>Send reply</button></div>
        </form>}
      </> : <div className="empty-box"><InboxIcon size={28} /><p>{active ? 'Loading conversation…' : 'Select a conversation to view it.'}</p></div>}
    </div>
  </section>;
}
