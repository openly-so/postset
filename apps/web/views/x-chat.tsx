import { useEffect, useRef, useState } from 'react';
import { RequestError, request } from '../client.ts';
import { realtimeEvent } from '../realtime.ts';
import { Modal } from './dashboard.tsx';
import type { SocialAccount } from './social.tsx';

type Status = { state: 'active' | 'off' | 'pending' | 'paused'; sync: 'off' | 'removing' | 'error' | 'active' | 'syncing';
  period?: string; configured: boolean; cost?: number; canManage: boolean; canDisable: boolean; canReply: boolean; consent?: string; url?: string };
type Message = { id: string; direction: string; status: string; text: string; request: boolean; accepted: boolean;
  acceptance: string | null; attachment: boolean; createdAt: string };
type Props = { workspaceId: string; account: SocialAccount; inbox?: boolean; managementOnly?: boolean; filter?: 'request' | 'message' };
type Action = (path: string, body: object) => Promise<boolean>;
type Attempt = { id: string; requestId: string; state: 'checking' | 'failed' | 'unknown' | 'preparing' | 'sending' | 'uncertain' | 'not_found' };
type ReplyResult = { status: Attempt['state'] | 'sent' };
type Perform = <T>(path: string, body: object) => Promise<{ value?: T; error?: unknown } | undefined>;

export function XChat(props: Props) {
  const base = `/api/v1/workspaces/${props.workspaceId}/accounts/${props.account.id}/x-chat`;
  return <AccountChat key={base} {...props} base={base} />;
}

function AccountChat({ base, account, inbox, filter, managementOnly }: Props & { base: string }) {
  const [open, setOpen] = useState(() => !inbox && new URLSearchParams(location.search).get('xChat') === account.id);
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    window.addEventListener(realtimeEvent, refresh);
    const timer = window.setInterval(() => { if (open && document.visibilityState === 'visible') refresh(); }, 15000);
    return () => { window.removeEventListener(realtimeEvent, refresh); window.clearInterval(timer); };
  }, [open]);
  useEffect(() => {
    let live = true;
    void request<Status>(base).then(next => {
      if (!live) return;
      if (next.period !== status?.period || next.state === 'off' && status?.state !== 'off') {
        epoch.current++; setBusy(false); setError('');
      }
      setStatus(next);
    }).catch(() => {
      if (!live) return;
      epoch.current++; setBusy(false); setStatus(undefined); setError('Could not load X direct messages. Check your workspace access.');
    });
    return () => { live = false; };
  }, [base, open, revision]);
  useEffect(() => () => { epoch.current++; }, []);
  const perform: Perform = async <T,>(path: string, body: object) => {
    const action = ++epoch.current;
    setBusy(true); setError('');
    try {
      const value = await request<T>(base + path, body);
      if (epoch.current === action) { refresh(); return { value }; }
    } catch (error) {
      if (epoch.current === action) return { error };
    } finally { if (epoch.current === action) setBusy(false); }
  };
  const act: Action = async (path, body) => {
    const result = await perform<Status>(path, body);
    if (!result) return false;
    if (result.error) {
      setError(result.error instanceof Error ? result.error.message : 'Could not update direct messages.');
      return false;
    }
    if (result.value?.url) { location.assign(result.value.url); return false; }
    return true;
  };
  const paused = status?.state === 'paused';
  const current = status?.state === 'active';
  const label = paused ? 'Paused' : status?.sync === 'error' ? 'Sync error' : status?.sync === 'removing' ? 'Removal pending' :
    current ? status.sync === 'active' ? 'On' : 'Syncing' : status?.state === 'pending' ? 'Authorization pending' :
    managementOnly ? 'Manage' : 'Off';
  const close = () => { epoch.current++; setOpen(false); setBusy(false); setError(''); };
  return <>
    <button className="btn btn-sm x-chat-button" type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      {inbox || account.status === 'disconnected' ? `${account.label} · ` : ''}{filter === 'request' ? 'X requests' : 'X DMs'} · {status ? label : error ? 'Unavailable' : '…'}</button>
    {open && <Modal title={`X direct messages · ${account.label}`} onClose={close} className="x-chat">
      <div className="sec-dialog">
        {error && <p className="error" role="alert">{error}</p>}
        {status && <>
          <p role="status"><strong>{label}</strong>{paused && status.cost !== undefined && ' · Add credits, then reactivate. Messages during the pause won’t be imported.'}</p>
          {status.sync === 'removing' && <p>Access is off here. Postset is verifying removal with X.</p>}
          {status.sync === 'error' && <p>Postset couldn’t confirm the subscription with X. It will retry automatically.</p>}
          {!status.configured && !managementOnly && <p>Direct messages aren’t available for this connection. Check your X authorization and server settings.</p>}
          {!current && status.configured && status.canManage && <>
            <p>Before enabling DMs, set up X Chat and enter your PIN in X. Postset never asks for your PIN.</p>
            <p>Allow Postset to receive one-to-one messages, store them encrypted for up to seven days and send manual replies. Workspace members with Inbox access can read them. Requests may arrive unencrypted from X.</p>
            {status.cost !== undefined && <p><strong>{status.cost} credits per received DM, even without a reply, and {status.cost} per DM sent from Postset.</strong> Each costs the same as an X post. Your organization pays once per received message across workspaces.</p>}
            <button type="button" className="btn btn-dark" disabled={busy || !status.consent}
              onClick={() => void act('', { action: paused ? 'reactivate' : 'enable', consent: status.consent })}>
              {paused ? 'I agree · Reactivate' : 'I agree · Enable direct messages'}</button>
          </>}
          {inbox && !managementOnly && (current || paused) && <Conversations key={status.period} {...{ base, status, busy, act, perform, revision, filter }} />}
          {status.canManage && <Reconciliation {...{ base, revision, busy, act }} />}
          {status.canDisable && <button type="button" className="btn" disabled={busy} onClick={() => {
            if (confirm('Turn off direct messages and remove local history for this account? This won’t delete messages on X.')) void act('', { action: 'disable', period: status.period });
          }}>Turn off direct messages</button>}
        </>}
      </div>
    </Modal>}
  </>;
}

type Controls = { base: string; busy: boolean; act: Action; revision: number };
export function Reconciliation({ base, revision, busy, act }: Omit<Controls, 'act'> & { act: (path: string, body: object) => Promise<unknown> }) {
  const [pending, setPending] = useState<{ id: string; createdAt: string; accountId?: string }[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void request<typeof pending>(base + '/unresolved').then(rows => {
      if (live) { setFailed(false); setPending(rows); }
    }).catch(() => { if (live) { setPending([]); setFailed(true); } });
    return () => { live = false; };
  }, [base, revision]);
  if (failed) return <p role="alert">Could not load unconfirmed X replies. Reload to try again.</p>;
  return pending.map(row => <fieldset key={row.id} disabled={busy}><legend>Unconfirmed X reply · {new Date(row.createdAt).toLocaleString()}</legend>
    {row.accountId && <p>Connection {row.accountId.slice(-8)} · Operation <code>{row.id}</code></p>}
    <p>Check this send in X first. This decision is final and never resends the reply.</p>
    {(['sent','failed'] as const).map(outcome => <button key={outcome} className="btn" onClick={() => {
      if (confirm(`I verified in X that this reply ${outcome === 'sent' ? 'was sent' : 'was not sent'}. Record this outcome?`)) {
        void act('/reconcile', { id: row.id, outcome, confirm: true, evidence: 'verified_in_x' });
      }
    }}>{outcome === 'sent' ? 'Confirm sent' : 'Confirm not sent'}</button>)}
  </fieldset>);
}

function Conversations(props: Controls & { status: Status; perform: Perform; filter?: Props['filter'] }) {
  const { base, status, busy, filter } = props;
  const [choices, setChoices] = useState<string[]>();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    void request<string[]>(base + '/conversations', { period: status.period, filter }).then(next => {
      if (!live) return;
      setError(false); setChoices(next);
      // Only the first load selects a default. Never transfer an existing draft to the newest sender.
      setSelected(previous => previous === undefined ? next[0] : next.includes(previous) ? previous : '');
    }).catch(() => { if (live) { setChoices([]); setSelected(''); setError(true); } });
    return () => { live = false; };
  }, [base, status, filter]);
  if (error) return <p role="alert">Could not load conversations.</p>;
  if (!choices) return <p role="status">Loading conversations…</p>;
  if (!choices.length) return <p>{filter === 'request' ? 'No pending requests.' : 'No messages in this activation period.'}</p>;
  return <><label className="field">Conversation<select className="input select" value={selected ?? ''} disabled={busy}
    onChange={event => setSelected(event.target.value)}><option disabled value="">Choose a conversation</option>
    {choices.map(id => <option key={id}>{id}</option>)}</select></label>
    {selected && choices.includes(selected) && <Conversation key={selected} {...props} conversation={selected} />}</>;
}

function Conversation({ base, busy, act, perform, status, conversation }: Controls & { status: Status; conversation: string; perform: Perform }) {
  const [rows, setRows] = useState<Message[]>([]);
  const [before, setBefore] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [notice, setNotice] = useState('');
  const [attempt, setAttempt] = useState<Attempt>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    void request<Message[]>(base + '/messages', { conversation, period: status.period, before: before.at(-1) }).then(next => {
      if (live) { setError(false); setRows(next); }
    }).catch(() => { if (live) { setRows([]); setError(true); } });
    return () => { live = false; };
  }, [base, status, conversation, before]);
  const page = rows.slice(0, 50);
  const incoming = page.find(row => row.direction === 'inbound' && row.status === 'received');
  const pending = incoming?.request && !incoming.accepted;
  const checking = !!attempt && !['failed','not_found'].includes(attempt.state);
  const send = async (checkOnly: boolean) => {
    const id = attempt?.id ?? incoming?.id;
    if (busy || !id || !text.trim() || !checkOnly && !status.canReply) return;
    const requestId = !attempt || !checkOnly && attempt.state === 'failed' ? crypto.randomUUID() : attempt.requestId;
    setAttempt({ id, requestId, state: 'checking' });
    setNotice('');
    const result = await perform<ReplyResult>('/reply', { id, requestId, text, ...(checkOnly && { checkOnly: true }) });
    if (!result) return;
    switch (result.value?.status) {
      case 'sent':
        setText(''); setAttempt(undefined); setNotice('Encrypted reply sent.'); return;
      case 'preparing':
      case 'sending':
        setNotice('Postset is still processing this reply. Check its status before trying again.'); break;
      case 'uncertain':
        setNotice('Postset could not confirm delivery. Check X before sending another reply.'); break;
      case 'failed':
        setNotice('The reply was not sent. Your draft is still here.'); break;
      case 'not_found':
        setNotice('Postset has no record of this attempt. You can retry the original reply.'); break;
      default:
        if (!checkOnly && result.error instanceof RequestError && result.error.status >= 400 && result.error.status < 500) {
          setAttempt({ id, requestId, state: 'failed' });
          setNotice(result.error.message); return;
        }
        setNotice('Could not confirm the reply. Check its status before trying again.');
    }
    setAttempt({ id, requestId, state: result.value?.status ?? 'unknown' });
  };
  return <>
    {error && <p role="alert">Conversation unavailable.</p>}
    <div role="status">{notice && <p>{notice}</p>}</div>
    <div className="x-chat-log">{page.reverse().map(row => <article key={row.id}>
      <small>{row.direction === 'outbound' ? 'You' : 'Received'} · {new Date(row.createdAt).toLocaleString()} · {row.status}</small>
      {row.request && <p><b>Request · Unencrypted at source</b></p>}
      <p dir="auto">{row.text}</p>{row.attachment && <p>Open X to view this attachment.</p>}
      {row.status === 'uncertain' && <p>Check X before sending another reply. Postset won’t resend this message.</p>}
    </article>)}</div>
    {!!before.length && <button className="btn" disabled={busy} onClick={() => { setRows([]); setBefore(before.slice(0,-1)); }}>Newer messages</button>}
    {rows.length > 50 && <button className="btn" disabled={busy} onClick={() => { setBefore([...before, rows[49].id]); setRows([]); }}>Older messages</button>}
    {incoming && status.canReply && pending && !attempt && <button className="btn" disabled={busy || !!incoming.acceptance && incoming.acceptance !== 'needs_keys'} onClick={() => {
      if (confirm('Accept this request and enable encrypted replies? This moves it to your main inbox on X.')) void act('/accept', { id: incoming.id, confirm: true });
    }}>{incoming.acceptance === 'needs_keys' ? 'Finish encryption setup' : incoming.acceptance ? 'Check acceptance in X' : 'Accept request on X'}</button>}
    {(attempt || incoming && !pending && status.canReply) && <form onSubmit={event => { event.preventDefault(); void send(checking); }}>
      <label className="field">Reply to {conversation}<textarea className="input" disabled={busy} readOnly={checking || attempt?.state === 'not_found' || !status.canReply}
        maxLength={4000} required value={text} onChange={event => setText(event.target.value)} /></label>
      {checking ? <button className="btn" disabled={busy}>Check reply status</button> : status.canReply &&
        <button className="btn btn-dark" disabled={busy || !text.trim()}>{attempt ? 'Retry encrypted reply' : 'Send encrypted reply'}{status.cost !== undefined ? ` · ${status.cost} credits` : ''}</button>}
    </form>}
    {incoming && status.canReply && !pending && <button className="btn" disabled={busy} onClick={() => {
      if (confirm('Check recent history on X for changes? This may incur X API usage and mark messages delivered. Older messages may not decrypt. This won’t fill gaps from a pause.')) {
        void act('/history', { id: incoming.id, confirm: true }).then(done => { if (done) setNotice('Checked recent changes to retained messages.'); });
      }
    }}>Check recent history</button>}
  </>;
}
