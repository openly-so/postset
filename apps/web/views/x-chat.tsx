import { useEffect, useRef, useState } from 'react';
import { request } from '../client.ts';
import { realtimeEvent } from '../realtime.ts';
import { Modal } from './dashboard.tsx';
import type { SocialAccount } from './social.tsx';

type Status = { state: 'active' | 'off' | 'pending' | 'paused'; sync: 'off' | 'removing' | 'error' | 'active' | 'syncing';
  configured: boolean; cost?: number; canManage: boolean; canReply: boolean; consent?: string; url?: string };
type Message = { id: string; conversation: string; direction: string; status: string; text: string; request: boolean; accepted: boolean;
  attachment: boolean; createdAt: string };

export function XChat({ workspaceId, account, inbox }: { workspaceId: string; account: SocialAccount; inbox?: boolean }) {
  const base = `/api/v1/workspaces/${workspaceId}/accounts/${account.id}/x-chat`;
  const [open, setOpen] = useState(() => !inbox && new URLSearchParams(location.search).get('xChat') === account.id);
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState<Status>();
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversation, setConversation] = useState('');
  const [text, setText] = useState('');
  const requestId = useRef(crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    window.addEventListener(realtimeEvent, refresh);
    const timer = window.setInterval(() => { if (open && document.visibilityState === 'visible') refresh(); }, 15000);
    return () => { window.removeEventListener(realtimeEvent, refresh); window.clearInterval(timer); };
  }, [open]);
  useEffect(() => {
    let live = true;
    void request<Status>(base).then(async next => {
      if (!live) return;
      setStatus(next);
      if (!open || !inbox || !['active','paused'].includes(next.state)) { setMessages([]); return; }
      const rows = await request<Message[]>(base + '/messages');
      if (live) setMessages(rows);
    }).catch(() => { if (live) { setMessages([]); setStatus(undefined); setError('Could not load X direct messages. Check your workspace access.'); } });
    return () => { live = false; };
  }, [base, open, inbox, revision]);
  async function act(path: string, body: object) {
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await request<Status | undefined>(base + path, body);
      if (result?.url) { location.assign(result.url); return; }
      if (path === '/reply') { setText(''); requestId.current = crypto.randomUUID(); }
      if (path === '/history') setNotice('Checked recent activity. Older messages may be unavailable.');
      refresh();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not update direct messages.'); }
    finally { setBusy(false); }
  }
  const paused = status?.state === 'paused';
  const current = status?.state === 'active';
  const label = status?.sync === 'error' ? 'Sync error' : status?.sync === 'removing' ? 'Removal pending' : paused ? 'Paused' :
    current ? status.sync === 'active' ? 'On' : 'Syncing' : status?.state === 'pending' ? 'Authorize' : 'Off';
  const choices = [...new Set(messages.map(row => row.conversation))];
  const selected = choices.includes(conversation) ? conversation : choices[0];
  const rows = messages.filter(row => row.conversation === selected);
  const incoming = rows.find(row => row.direction === 'inbound' && row.status === 'received');
  const pending = incoming?.request && !incoming.accepted;
  const close = () => { setOpen(false); setMessages([]); setText(''); setNotice(''); setError(''); };
  return <>
    <button className="btn btn-sm x-chat-button" type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      {inbox ? `${account.label} · ` : ''}X DMs · {status ? label : error ? 'Unavailable' : '…'}</button>
    {open && <Modal title={`X direct messages · ${account.label}`} onClose={close} className="x-chat">
      <div className="sec-dialog">
        {error && <p className="error" role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {status && <>
          <p role="status"><strong>{label}</strong>{paused && status.cost !== undefined && ' · Add credits, then reactivate. Messages during the pause won’t be imported.'}</p>
          {status.sync === 'removing' && <p>Access is off here. Postset is verifying removal with X.</p>}
          {status.sync === 'error' && <p>Postset couldn’t confirm the subscription with X. It will retry automatically.</p>}
          {!status.configured && <p>Direct messages aren’t available for this connection. Check your X authorization and server settings.</p>}
          {!current && status.configured && status.canManage && <>
            <p>Allow Postset to read and reply to new one-to-one messages for this account. Workspace members with Inbox access can read them. Requests may arrive unencrypted from X.</p>
            {status.cost !== undefined && <p><strong>{status.cost} credits per received DM, even without a reply, and {status.cost} per DM sent from Postset.</strong> Each costs the same as an X post. Your organization pays once per received message across workspaces.</p>}
            <button type="button" className="btn btn-dark" disabled={busy || !status.consent}
              onClick={() => void act('', { action: paused ? 'reactivate' : 'enable', consent: status.consent })}>
              {paused ? 'Confirm and reactivate on X' : 'Confirm and authorize on X'}</button>
          </>}
          {inbox && (current || paused) && <>
            {!choices.length ? <p>No direct messages in this activation period.</p> : <>
              <label className="field">Conversation<select className="input select" value={selected} onChange={event => {
                setConversation(event.target.value); setText(''); requestId.current = crypto.randomUUID();
              }}>{choices.map(id => <option key={id}>{id}</option>)}</select></label>
              <div className="x-chat-log">{rows.toReversed().map(row => <article key={row.id}>
                <small>{row.direction === 'outbound' ? 'You' : 'Received'} · {new Date(row.createdAt).toLocaleString()} · {row.status}</small>
                {row.request && <p><b>Request · Unencrypted at source</b></p>}
                <p dir="auto">{row.text}</p>{row.attachment && <p>Open X to view this attachment.</p>}
                {row.status === 'uncertain' && <p>Check X before sending another reply. Postset won’t resend this message.</p>}
              </article>)}</div>
              {incoming && status.canReply && (pending ? <button className="btn" disabled={busy} onClick={() => {
                if (confirm('Accept this message request on X? This moves it to your main inbox.')) void act('/accept', { id: incoming.id, confirm: true });
              }}>Accept request on X</button> : <form onSubmit={event => {
                event.preventDefault(); void act('/reply', { id: incoming.id, text, requestId: requestId.current });
              }}><label className="field">Reply<textarea className="input" maxLength={4000} required value={text} onChange={event => setText(event.target.value)} /></label>
                <button className="btn btn-dark" disabled={busy || !text.trim()}>Send encrypted reply{status.cost !== undefined ? ` · ${status.cost} credits` : ''}</button></form>)}
              {incoming && current && !pending && <button className="btn" disabled={busy} onClick={() => {
                if (confirm('Check recent history on X for changes? X may mark messages as delivered. Older messages may not decrypt. This won’t fill gaps from a pause.')) void act('/history', { id: incoming.id, confirm: true });
              }}>Check recent history</button>}
            </>}
          </>}
          {status.canManage && status.state !== 'off' && <button type="button" className="btn" disabled={busy} onClick={() => {
            if (confirm('Turn off direct messages and remove local history for this account? This won’t delete messages on X.')) void act('', { action: 'disable' });
          }}>Turn off direct messages</button>}
        </>}
      </div>
    </Modal>}
  </>;
}
