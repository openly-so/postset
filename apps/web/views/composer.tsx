import type { z } from 'zod';
import type * as Pricing from '../../../packages/billing/publication.ts';
import type { draftCapabilities } from '../../../packages/contracts/capabilities.ts';
import { attachmentFormatFor, attachmentFormats, attachmentIssue, maximumDraftAttachments } from '../../../packages/contracts/publishing-formats.ts';
import { CalendarDays, Check, ChevronDown, Clock3, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type FormEvent } from 'react';
import { request, type Workspace } from '../client.ts';
import { AccountMark, NetworkDot, networkColor, networkName } from '../ui.tsx';
import { useAccounts, type SocialAccount } from './social.tsx';
import { localToInstant, useCampaigns } from './calendar.tsx';
import type { TiktokOptions, YoutubeOptions } from '../../../packages/social/provider.ts';
import { TiktokFields } from './tiktok.tsx';
import { acceptedFiles, rejectedFileMessage, validFile } from './composer-files.ts';

type Destination = { body?: string; includeMedia: boolean; youtube?: YoutubeOptions;
  confirmation?: { options: TiktokOptions; caption: string; video?: string } };

const privateVideo: YoutubeOptions = { title: '', visibility: 'private', madeForKids: false };

export type Attachment = { id: string; filename: string; mimeType: string; size: number };
/** An attachment in the composer: a local file may still be uploading and previews from its object URL. */
type Item = Attachment & { preview?: string; uploading?: boolean };
export type Review = { decision: 'approve' | 'reject' | 'request_changes'; note: string | null; createdAt: string; reviewer: string };
export type Draft = { id: string; workspaceId: string; body: string; revision: number; updatedAt: string; media: Attachment[]; createdBy?: string; review?: Review | null; campaignId?: string | null; plannedAt?: string | null; capabilities?: z.infer<typeof draftCapabilities> };

const mediaPath = (id: string) => `/api/v1/media/${id}/content`;
/** Character limits each network enforces on a post's text. */
const limits: Record<string, number> = { x: 280, bluesky: 300, threads: 500, pinterest: 800, google_business: 1500, instagram: 2200, tiktok: 2200, linkedin: 3000, youtube: 5000, facebook: 63206 };
const actions: Record<string, string[]> = {
  x: ['Reply', 'Repost', 'Like', 'Share'], bluesky: ['Reply', 'Repost', 'Like', 'Share'], threads: ['Like', 'Reply', 'Repost', 'Share'],
  linkedin: ['Like', 'Comment', 'Repost', 'Send'], instagram: ['Like', 'Comment', 'Share', 'Save'], facebook: ['Like', 'Comment', 'Share'],
};
const thumbs = ['linear-gradient(135deg,#ffe3d6,#ffd0e0)', 'linear-gradient(135deg,#dbe7ff,#e6dcff)', 'linear-gradient(135deg,#cdf5e6,#e0f2fe)', 'linear-gradient(135deg,#fde68a,#fed7aa)'];
const slots = [[6, 9], [9, 12], [12, 15], [15, 18], [18, 21], [21, 24]];
const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const pad = (value: number) => String(value).padStart(2, '0');

async function attach(workspaceId: string, file: File) {
  if (!validFile(file)) throw new Error(rejectedFileMessage);
  const bytes = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  const intent = await request<{ id: string; uploadUrl: string }>('/api/v1/media/intents', {
    workspaceId, filename: file.name, size: file.size, mimeType: file.type, sha256,
  });
  const result = await fetch(intent.uploadUrl, { method: 'PUT', body: bytes, headers: { 'Content-Type': file.type } });
  if (!result.ok) throw new Error('Postset could not store this file.');
  await request(`/api/v1/media/${intent.id}/complete`, {});
  return { id: intent.id, filename: file.name, mimeType: file.type, size: file.size };
}

/** The wall-clock value of an instant in a time zone, as a datetime-local string. */
function zonedLocal(iso: string, zone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(iso)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}
function describe(local: string, zone: string) {
  if (!local) return '';
  const [date, time] = local.split('T');
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(date + 'T12:00:00Z'));
  const abbreviation = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' }).formatToParts(localToInstant(local, zone))
    .find(part => part.type === 'timeZoneName')?.value ?? '';
  return { day, time, abbreviation };
}
const weekdayOf = (local: string) => (new Date(local.slice(0, 10) + 'T12:00:00Z').getUTCDay() + 6) % 7;

function useBestTimes(workspaceId: string) {
  const [grid, setGrid] = useState<number[][]>();
  useEffect(() => {
    let live = true;
    request<{ bestTimes: number[][] }>(`/api/v1/workspaces/${workspaceId}/analytics?days=90`).then(result => { if (live) setGrid(result.bestTimes); }).catch(() => undefined);
    return () => { live = false; };
  }, [workspaceId]);
  return grid;
}

function Preview({ account, workspace, workspaceId, body, media }: { account?: SocialAccount; workspace: string; workspaceId?: string; body: string; media: Item[] }) {
  const provider = account?.provider;
  return <article className="cp-card">
    <header><AccountMark workspaceId={workspaceId} accountId={account?.id} name={account?.label || workspace} size={40}
      fallback={<span className="cp-avatar">{(account?.label || workspace).slice(0, 1).toUpperCase()}</span>} />
      <span className="cp-who"><b>{account?.label || workspace}</b><small>{account?.username ? `@${account.username.replace(/^@/, '')} · ` : ''}now</small></span>
      {provider && <NetworkDot provider={provider} size={24} />}</header>
    <p>{body || <span className="muted">Your post will appear here.</span>}</p>
    {!!media.length && <div className={`cp-media n${Math.min(media.length, 4)}`}>{media.slice(0, 4).map((item, index) => item.mimeType.startsWith('image/')
      ? <img key={item.id} src={item.preview ?? mediaPath(item.id)} alt={item.filename} />
      : <video key={item.id} src={item.preview ?? mediaPath(item.id)} muted style={{ background: thumbs[index % 4] }} />)}</div>}
    {media.length > 4 && <p className="muted small">{media.length - 4} more attachments</p>}
    <footer aria-hidden="true">{(actions[provider ?? ''] ?? ['Like', 'Comment', 'Share']).map(label => <span key={label}>{label}</span>)}</footer>
  </article>;
}

export function Composer({ draft, workspaces, selected, onSave, onDraftSaved, rewrite, close, connect, dismissRef }: {
  draft?: Draft; workspaces: Workspace[]; selected: string; onSave: (published: boolean) => void; onDraftSaved: (draft: Draft) => void; rewrite: boolean;
  close?: () => void; connect?: () => void; dismissRef?: { current: (() => void) | null };
}) {
  const preferred = workspaces.find(item => item.id === selected);
  const [workspaceId, setWorkspaceId] = useState(draft?.workspaceId ?? preferred?.id ?? workspaces[0]?.id ?? '');
  const workspace = workspaces.find(item => item.id === workspaceId);
  const zone = workspace?.timezone ?? 'UTC';
  const [body, setBody] = useState(draft?.body ?? '');
  const [media, setMedia] = useState<Item[]>(draft?.media ?? []);
  const [campaignId, setCampaignId] = useState<string | null>(draft?.campaignId ?? null);
  const [localDate, setLocalDate] = useState(draft?.plannedAt ? zonedLocal(draft.plannedAt, zone) : '');
  const [error, setError] = useState('');
  const [activity, setActivity] = useState('');
  const [persisted, setPersisted] = useState(draft);
  const [mode, setMode] = useState<'same' | 'custom'>('same');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  type Snapshot = { workspaceId: string; body: string; mediaIds: string[]; campaignId: string | null; plannedAt: string | null; draft: Draft };
  const completed = useRef<Snapshot | undefined>(draft ? {
    workspaceId: draft.workspaceId, body: draft.body, mediaIds: draft.media.map(item => item.id),
    campaignId: draft.campaignId ?? null, plannedAt: draft.plannedAt ?? null, draft,
  } : undefined);
  const saving = useRef<Promise<Draft> | null>(null);
  const lock = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const previews = useRef(new Set<string>());
  const dragDepth = useRef(0);
  const [dropping, setDropping] = useState(false);
  const [destinations, setDestinations] = useState<Record<string, Destination>>({});
  const [focusId, setFocusId] = useState('');
  const load = useAccounts(workspaceId);
  const [campaigns] = useCampaigns(workspaceId);
  const best = useBestTimes(workspaceId);
  const uploading = media.some(item => item.uploading);
  const available = load?.result?.accounts.filter(account => account.canPublish) ?? [];
  const active = available.filter(account => destinations[account.id]);
  const costs = load?.result?.publicationCosts;
  const priced = active.some(account => costs?.[account.provider]);
  const [pricing, setPricing] = useState<typeof Pricing | null>();
  useEffect(() => {
    if (priced && pricing === undefined) void import('../../../packages/billing/publication.ts').then(setPricing, () => setPricing(null));
  }, [priced, pricing]);
  const credits = priced && pricing ? active.reduce((sum, account) => sum +
    (pricing.publicationCost(costs, account.provider, (destinations[account.id].body ?? body).trim()) ?? 0), 0) : 0;
  const focus = active.find(account => account.id === focusId) ?? active[0];
  const focusedFormat = focus && attachmentFormatFor(focus.provider, media);
  const focusBody = (focus ? destinations[focus.id]?.body : undefined) ?? body;
  const previewMedia = !focus || destinations[focus.id].includeMedia ? media : [];
  const mediaProblems = active.flatMap(account => {
    if (!destinations[account.id].includeMedia) return [];
    const format = attachmentFormatFor(account.provider, media);
    if (!format || media.length < attachmentFormats[format].minimum) return [];
    const reason = attachmentIssue(format, media) ?? account.publishingFormats?.[format]?.reason;
    return reason ? [{ id: account.id, label: account.label, reason }] : [];
  });
  const createDraft = workspace?.capabilities.createDraft;
  const readonly = !(draft?.capabilities?.edit ?? createDraft)?.allowed;
  const scheduling = draft?.capabilities ?? workspace?.capabilities;
  const review = scheduling?.requestApproval.allowed;
  const ready = active.length > 0 && (!priced || !!pricing);
  const canPostNow = ready && active.every(account => account.capabilities.publish.allowed || account.capabilities.requestApproval.allowed);
  const canSchedule = ready && active.every(account => account.capabilities.schedule.allowed);
  const scheduleReason = scheduling?.schedule.reason ?? active.find(account => !account.capabilities.schedule.allowed)?.capabilities.schedule.reason;
  const video = media.length === 1 && media[0].mimeType === 'video/mp4' ? mediaPath(media[0].id) : undefined;
  const confirmed = active.filter(account => account.provider === 'tiktok').every(account => {
    const destination = destinations[account.id];
    return !!destination.confirmation && destination.confirmation.video === video && destination.confirmation.caption === (destination.body ?? body);
  });
  const plannedAt = localDate ? localToInstant(localDate, zone).toISOString() : null;
  const strictest = active.reduce<SocialAccount | undefined>((current, account) => (limits[account.provider] ?? Infinity) < (limits[current?.provider ?? ''] ?? Infinity) ? account : current, undefined);
  const counted = mode === 'custom' && focus ? focus : strictest;
  const countedText = mode === 'custom' && focus ? focusBody : (counted ? destinations[counted.id]?.body ?? body : body);
  const limit = counted ? limits[counted.provider] : undefined;
  const length = Array.from(countedText).length;
  const when = describe(localDate, zone);
  const peak = best ? Math.max(0, ...best.flat()) : 0;
  const bestSlot = (() => {
    if (!best || !peak) return null;
    const row = localDate ? weekdayOf(localDate) : best.findIndex(cells => cells.includes(peak));
    const values = best[row] ?? [];
    const column = values.indexOf(Math.max(...values));
    if (column < 0 || !values[column]) return null;
    return { row, start: slots[column][0], end: slots[column][1] };
  })();

  async function run(label: string, action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setError('');
    setActivity(label);
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Something went wrong.'); }
    finally { lock.current = false; setActivity(''); }
  }

  async function save(): Promise<Draft> {
    const mediaIds = media.filter(item => !item.uploading).map(item => item.id);
    if (saving.current) await saving.current;
    const previous = completed.current;
    if (previous?.workspaceId === workspaceId && previous.body === body && previous.mediaIds.join(',') === mediaIds.join(',')
      && previous.campaignId === campaignId && previous.plannedAt === plannedAt) return previous.draft;
    const path = previous ? `/api/v1/drafts/${previous.draft.id}` : '/api/v1/drafts';
    const pending = request<{ draft: Draft }>(path, previous
      ? { body, mediaIds, campaignId, plannedAt, revision: previous.draft.revision }
      : { workspaceId, body, mediaIds, campaignId, plannedAt }).then(({ draft: latest }) => {
      completed.current = { body, workspaceId, mediaIds, campaignId, plannedAt, draft: latest };
      setPersisted(latest);
      onDraftSaved(latest);
      return latest;
    });
    saving.current = pending;
    try { return await pending; }
    finally { if (saving.current === pending) saving.current = null; }
  }

  const autosave = useEffectEvent(() => {
    void save().catch(reason => setError(reason instanceof Error ? reason.message : 'Draft autosave failed.'));
  });
  useEffect(() => {
    if (readonly || (!persisted && !body.trim() && !media.length) || activity || error || uploading) return;
    const handle = window.setTimeout(autosave, 1400);
    return () => window.clearTimeout(handle);
  }, [body, media, workspaceId, campaignId, plannedAt, readonly, activity, error, persisted, uploading]);

  useEffect(() => {
    const urls = previews.current;
    return () => { for (const url of urls) URL.revokeObjectURL(url); urls.clear(); };
  }, []);

  function discardPreview(item: Item) {
    if (!item.preview) return;
    URL.revokeObjectURL(item.preview);
    previews.current.delete(item.preview);
  }

  /** Shows each file right away and uploads them in parallel while the rest of the composer stays usable. */
  function addFiles(files: File[]) {
    if (readonly || !files.length) return;
    const { accepted, invalid, overflow } = acceptedFiles(files, maximumDraftAttachments - media.length);
    setError(invalid.length ? rejectedFileMessage : overflow.length ? attachmentLimitMessage : '');
    const items = accepted.map<Item>(file => {
      const preview = URL.createObjectURL(file);
      previews.current.add(preview);
      return { id: 'local-' + crypto.randomUUID(), filename: file.name, mimeType: file.type, size: file.size, preview, uploading: true };
    });
    if (!items.length) return;
    setMedia(list => [...list, ...items]);
    accepted.forEach((file, index) => {
      const local = items[index];
      attach(workspaceId, file).then(uploaded => {
        setMedia(list => list.some(item => item.id === local.id) ? list.map(item => item.id === local.id ? { ...uploaded, preview: local.preview } : item) : list);
      }, reason => {
        discardPreview(local);
        setMedia(list => list.filter(item => item.id !== local.id));
        setError(reason instanceof Error ? reason.message : 'Something went wrong.');
      });
    });
  }

  const attachmentLimitMessage = `You can attach up to ${maximumDraftAttachments} files.`;
  const canDrop = !readonly && !activity && media.length < maximumDraftAttachments;
  const carriesFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');
  function dragEnter(event: DragEvent) {
    if (!canDrop || !carriesFiles(event)) return;
    dragDepth.current++;
    setDropping(true);
  }
  function dragOver(event: DragEvent) {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = canDrop ? 'copy' : 'none';
  }
  function dragLeave(event: DragEvent) {
    if (!carriesFiles(event)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (!dragDepth.current) setDropping(false);
  }
  function drop(event: DragEvent) {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDropping(false);
    if (readonly || activity) return;
    if (media.length >= maximumDraftAttachments) { setError(attachmentLimitMessage); return; }
    addFiles(Array.from(event.dataTransfer.files));
  }
  function paste(event: ClipboardEvent) {
    const files = Array.from(event.clipboardData.files);
    if (!files.length) return;
    event.preventDefault();
    addFiles(files);
  }

  function finish() {
    if (uploading) { setError('Wait for the uploads to finish.'); return; }
    if (readonly || (!persisted && !body.trim() && !media.some(item => !item.uploading))) { close?.(); return; }
    void run('Saving draft…', async () => { await save(); onSave(false); });
  }
  function dismiss() {
    if (!activity) finish();
  }
  if (dismissRef) dismissRef.current = dismiss;
  function submit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); finish(); }

  function publish(type: 'now' | 'scheduled') {
    if (uploading || !confirmed || !active.length || mediaProblems.length || (type === 'scheduled' && !localDate)) return;
    void run('Submitting post…', async () => {
      const current = await save();
      await request(`/api/v1/publications/${current.id}/schedule`, {
        revision: current.revision,
        when: type === 'now' ? { type } : { type, local: localDate },
        destinations: active.map(account => {
          const { confirmation, ...settings } = destinations[account.id];
          return { accountId: account.id, ...settings, ...(confirmation ? { tiktok: confirmation.options } : {}) };
        }),
      });
      onSave(true);
    });
  }

  function toggle(account: SocialAccount) {
    const next = { ...destinations };
    if (next[account.id]) delete next[account.id];
    else next[account.id] = { includeMedia: account.provider !== 'linkedin', ...(account.provider === 'youtube' ? { youtube: privateVideo } : {}) };
    setDestinations(next);
    setFocusId(account.id);
    if (!Object.keys(next).length) setMode('same');
  }
  const update = (id: string, patch: Partial<Destination>) => setDestinations(previous => ({ ...previous, [id]: { ...previous[id], ...patch } }));
  const editing = mode === 'custom' && focus;
  const text = editing ? destinations[focus.id]?.body ?? body : body;

  return <form className="cp" onSubmit={submit}>
    <header className="cp-head">
      <h2 id="modal-heading">{draft ? 'Edit post' : 'New post'}</h2>
      {!readonly && <span className={`cp-status ${persisted ? 'saved' : ''}`}><i />{activity === 'Saving draft…' ? 'Saving…' : persisted ? 'Draft · autosaved' : 'New draft'}</span>}
      {workspaces.length > 1 && !persisted && !media.length && <label className="cp-space"><span className="sr-only">Workspace</span>
        <select value={workspaceId} disabled={!!activity} onChange={event => { setWorkspaceId(event.target.value); setDestinations({}); setFocusId(''); setCampaignId(null); }}>
          {workspaces.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select><ChevronDown size={14} /></label>}
      <span className="page-spacer" />
      <button type="button" className="sq-btn" aria-label="Close" onClick={finish}><X size={17} /></button>
    </header>
    <div className="cp-body">
      <div className={dropping ? 'cp-left cp-dropping' : 'cp-left'} onDragEnter={dragEnter} onDragOver={dragOver} onDragLeave={dragLeave} onDrop={drop}>
        {!readonly && <div className="cp-group"><span className="cp-label">Post to</span>
          <div className="cp-accounts">
            {available.map(account => {
              const on = !!destinations[account.id];
              return <button key={account.id} type="button" className={on ? 'cp-acct on' : 'cp-acct'} aria-pressed={on} disabled={!account.capabilities.schedule.allowed && !account.capabilities.publish.allowed && !account.capabilities.requestApproval.allowed}
                title={`${account.label} · ${networkName(account.provider)}`} aria-label={`Post to ${account.label} on ${networkName(account.provider)}`} style={{ '--net-ring': networkColor(account.provider) } as CSSProperties} onClick={() => toggle(account)}>
                <NetworkDot provider={account.provider} size={42} />{on && <i><Check size={9} strokeWidth={3.5} /></i>}</button>;
            })}
            {connect && workspace?.capabilities.connectAccount.allowed && <button type="button" className="cp-acct add" aria-label="Connect another account" title="Connect another account" onClick={connect}><Plus size={16} /></button>}
          </div>
          {load?.result && !available.length && <p className="muted small">No connected accounts can publish yet. {connect && workspace?.capabilities.connectAccount.allowed ? 'Connect one to schedule this post.' : 'Ask an Admin to connect one.'}</p>}
          {available.length > 0 && scheduleReason && <p className="muted small">{scheduleReason}</p>}
        </div>}
        <div className="cp-box">
          <div className="cp-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={mode === 'same'} onClick={() => setMode('same')}>Same text everywhere</button>
            <button type="button" role="tab" aria-selected={mode === 'custom'} disabled={!active.length} title={active.length ? undefined : 'Choose networks first'}
              onClick={() => setMode('custom')}>Customize per network</button>
            {mode === 'custom' && <span className="cp-nets">{active.map(account => <button type="button" key={account.id} aria-pressed={focus?.id === account.id}
              aria-label={`Edit text for ${account.label} on ${networkName(account.provider)}`} onClick={() => setFocusId(account.id)}>
              <NetworkDot provider={account.provider} size={22} />{destinations[account.id]?.body !== undefined && <i />}</button>)}</span>}
          </div>
          <textarea value={text} readOnly={readonly} disabled={!!activity} maxLength={20000} rows={6} aria-label={editing ? `Text for ${focus.label}` : 'Post text'}
            placeholder={editing ? 'Uses the shared text until you change it' : 'What are you sharing?'}
            onPaste={paste} onChange={event => editing ? update(focus.id, { body: event.target.value === body ? undefined : event.target.value }) : setBody(event.target.value)} />
          {editing && destinations[focus.id]?.body !== undefined && <button type="button" className="cp-reset" onClick={() => update(focus.id, { body: undefined })}>Use shared text for {networkName(focus.provider)}</button>}
          <div className="cp-attachments">
            {media.map((item, index) => <div key={item.id} className="cp-thumb" style={{ background: thumbs[index % 4] }} aria-busy={item.uploading ? 'true' : undefined}>
              {item.mimeType.startsWith('image/') ? <img src={item.preview ?? mediaPath(item.id)} alt={item.filename} /> : <span>{item.filename}</span>}
              {item.uploading && <span className="cp-uploading">Uploading…</span>}
              {!readonly && <button type="button" disabled={!!activity} aria-label={`Remove ${item.filename}`} onClick={() => {
                discardPreview(item);
                setMedia(list => list.filter(entry => entry.id !== item.id));
              }}><X size={12} /></button>}
            </div>)}
            {!readonly && media.length < maximumDraftAttachments && <label className="cp-thumb add">+ Media
              <input type="file" multiple className="sr-only" accept="image/png,image/jpeg,image/webp,video/mp4" disabled={!!activity}
                onChange={event => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = '';
                  addFiles(files);
                }} /></label>}
          </div>
          <div className="cp-tools">
            {rewrite && !readonly && ([['clarity', 'Rewrite with AI'], ['shorter', 'Shorter'], ['hashtags', 'Add hashtags'], ['thread', 'Thread it']] as const).map(([style, label], index) =>
              <button key={style} type="button" className={index ? 'chip' : 'chip dark'} disabled={!!activity || !text.trim()} onClick={() => void run('Rewriting…', async () => {
                const result = await request<{ content: string }>(`/api/v1/workspaces/${workspaceId}/rewrite`, { content: text, style });
                if (editing) update(focus.id, { body: result.content }); else setBody(result.content);
              })}>{!index && <Sparkles size={13} />}{label}</button>)}
            <span className="page-spacer" />
            <span className={limit && length > limit ? 'cp-count over' : 'cp-count'}>{limit ? `${length} / ${limit} · ${networkName(counted!.provider)}` : `${length} characters`}</span>
          </div>
        </div>
        {editing && ((!['linkedin', 'youtube', 'tiktok'].includes(focus.provider) && media.length > 0) || focus.provider === 'youtube' || focus.provider === 'tiktok') && <div className="cp-extra">
          {!['linkedin', 'youtube', 'tiktok'].includes(focus.provider) && media.length > 0 && <label className="check-field"><input type="checkbox" checked={destinations[focus.id].includeMedia}
            onChange={event => update(focus.id, { includeMedia: event.target.checked })} /> Include media on {networkName(focus.provider)}</label>}
          {focusedFormat && focus.publishingFormats?.[focusedFormat]?.allowed && destinations[focus.id].includeMedia &&
            !mediaProblems.some(problem => problem.id === focus.id) && <small className="muted">{attachmentFormats[focusedFormat].hint}</small>}
          {focus.provider === 'youtube' && <div className="two-col">
            <label className="fld"><span>Video title</span><input className="input" maxLength={100} value={destinations[focus.id].youtube?.title ?? ''}
              onChange={event => update(focus.id, { youtube: { ...destinations[focus.id].youtube ?? privateVideo, title: event.target.value } })} /></label>
            <label className="fld"><span>Visibility</span><select className="input select" value={destinations[focus.id].youtube?.visibility ?? 'private'}
              onChange={event => update(focus.id, { youtube: { ...destinations[focus.id].youtube ?? privateVideo, visibility: event.target.value as YoutubeOptions['visibility'] } })}>
              <option value="private">Private</option>
              {focus.publicVideo && <><option value="unlisted">Unlisted</option><option value="public">Public</option></>}
            </select></label>
            <label className="check-field"><input type="checkbox" checked={destinations[focus.id].youtube?.madeForKids ?? false}
              onChange={event => update(focus.id, { youtube: { ...destinations[focus.id].youtube ?? privateVideo, madeForKids: event.target.checked } })} /> This video is made for kids</label>
          </div>}
          {focus.provider === 'tiktok' && <TiktokFields workspace={workspaceId} account={focus.id} label={focus.label}
            video={video} caption={destinations[focus.id].body ?? body} onConfirm={options => update(focus.id, { confirmation: options ? {
              options, caption: destinations[focus.id].body ?? body, video,
            } : undefined })} />}
        </div>}
        {!confirmed && mode === 'same' && <p className="muted small">TikTok needs its posting options. Open <button type="button" className="link-action" onClick={() => {
          setMode('custom'); setFocusId(active.find(account => account.provider === 'tiktok')?.id ?? '');
        }}>Customize per network</button> to confirm them.</p>}
        {!readonly && <div className="cp-row">
          <div className="cp-field"><span id="cp-when-label">When</span>
            <span className={localDate ? 'cp-input cp-when' : 'cp-input cp-when empty'}>
              <button type="button" className="cp-when-btn" disabled={!!activity} aria-labelledby="cp-when-label cp-when-value"
                onClick={() => { try { picker.current?.showPicker(); } catch { picker.current?.focus(); } }}>
                <CalendarDays size={16} /><span id="cp-when-value">{when ? `${when.day} · ${when.time}` : 'Pick a date and time'}</span></button>
              <input ref={picker} type="datetime-local" className="cp-when-native" tabIndex={-1} aria-hidden="true" value={localDate} onChange={event => setLocalDate(event.target.value)} />
              {localDate && <button type="button" className="cp-clear" aria-label="Clear date and time" onClick={() => setLocalDate('')}><X size={13} /></button>}</span></div>
          <label className="cp-field"><span>Campaign</span>
            <span className="cp-input"><i className="cp-dot" style={{ background: campaigns.find(item => item.id === campaignId)?.color ?? '#cbd5e1' }} />
              <select value={campaignId ?? ''} disabled={!!activity} onChange={event => setCampaignId(event.target.value || null)}>
                <option value="">No campaign</option>{campaigns.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select><ChevronDown size={15} /></span></label>
        </div>}
        {!readonly && bestSlot && <button type="button" className="cp-best" onClick={() => {
          const today = new Date();
          const date = localDate ? localDate.slice(0, 10) : (() => {
            const shift = (bestSlot.row - (today.getDay() + 6) % 7 + 7) % 7 || 7;
            const target = new Date(today.getFullYear(), today.getMonth(), today.getDate() + shift);
            return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`;
          })();
          setLocalDate(`${date}T${pad(bestSlot.start)}:00`);
        }}><Clock3 size={13} />Best time for this audience: {localDate ? '' : `${weekdays[bestSlot.row]} `}{pad(bestSlot.start)}:00–{pad(bestSlot.end % 24)}:00</button>}
        <div aria-live="polite" style={{ display: 'contents' }}>
          {mediaProblems.map(problem => <p className="error" key={problem.id}>{problem.label} · {problem.reason}</p>)}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        {activity && activity !== 'Saving draft…' && <p role="status" className="muted small">{activity}</p>}
      </div>
      <aside className="cp-right" aria-label="Preview">
        <div className="cp-preview-head"><span className="cp-label">Preview</span><span className="page-spacer" />
          {active.map(account => <button type="button" key={account.id} aria-label={`Preview on ${account.label}, ${networkName(account.provider)}`}
            aria-pressed={focus?.id === account.id} className="cp-pv" onClick={() => setFocusId(account.id)}><NetworkDot provider={account.provider} size={30} /></button>)}</div>
        <Preview account={focus} workspace={workspace?.name ?? 'Postset'} workspaceId={workspace?.id} body={focusBody} media={previewMedia} />
        <p className="cp-note">Approximate preview. Each network may crop media and truncate long text differently.</p>
      </aside>
    </div>
    {!readonly && <footer className="cp-foot">
      {persisted && (persisted.capabilities?.delete.allowed ?? true) && (confirmDiscard
        ? <span className="cp-confirm">Discard this draft? <button type="button" className="btn btn-danger" disabled={!!activity} onClick={() => void run('Discarding…', async () => {
          await request(`/api/v1/drafts/${persisted.id}/delete`, {});
          onSave(true);
        })}>Discard</button><button type="button" className="btn" onClick={() => setConfirmDiscard(false)}>Keep</button></span>
        : <button type="button" className="cp-discard" onClick={() => setConfirmDiscard(true)}><Trash2 size={15} />Discard</button>)}
      <span className="page-spacer" />
      {priced && <span className="cp-summary" role="status">{pricing
        ? `Post cost: ${credits} ${credits === 1 ? 'credit' : 'credits'}`
        : pricing === null ? 'Could not load the post cost. Reload to try again.' : 'Calculating post cost…'}</span>}
      <span className="cp-summary">{active.length ? `${active.length} ${active.length === 1 ? 'network' : 'networks'}` : 'No networks selected'}
        {when ? ` · ${when.day} · ${when.time} ${when.abbreviation}` : ''}</span>
      {!active.length && <button type="submit" className="btn tall" disabled={!!activity || uploading}>Save draft</button>}
      <button type="button" className="btn tall" disabled={!!activity || uploading || !canPostNow || !confirmed || !!mediaProblems.length} onClick={() => publish('now')}>{review ? 'Request review' : 'Post now'}</button>
      <button type="button" className="btn btn-accent tall" disabled={!!activity || uploading || !canSchedule || !localDate || !confirmed || !!mediaProblems.length} onClick={() => publish('scheduled')}>
        {review ? 'Request scheduled review' : 'Schedule'}</button>
    </footer>}
  </form>;
}
