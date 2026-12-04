import { ImagePlus, Sparkles, X } from 'lucide-react';
import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from 'react';
import { request, type Workspace } from '../client.ts';
import { Network, useAccounts } from './social.tsx';
import type { TiktokOptions, YoutubeOptions } from '../../../packages/social/provider.ts';
import { TiktokFields } from './tiktok.tsx';

type Destination = { body?: string; includeMedia: boolean; youtube?: YoutubeOptions;
  confirmation?: { options: TiktokOptions; caption: string; video?: string } };

const privateVideo: YoutubeOptions = { title: '', visibility: 'private', madeForKids: false };

export type Attachment = { id: string; filename: string; mimeType: string };
export type Draft = { id: string; workspaceId: string; body: string; revision: number; updatedAt: string; media: Attachment[] };

const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'video/mp4']);
const mediaPath = (id: string) => `/api/v1/media/${id}/content`;

async function attach(workspaceId: string, file: File) {
  if (!file.size || file.size > 25 * 1024 * 1024 || !allowedTypes.has(file.type)) {
    throw new Error('Choose a PNG, JPEG, WebP or MP4 file up to 25 MB.');
  }
  const bytes = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  const intent = await request<{ id: string; uploadUrl: string }>('/api/v1/media/intents', {
    workspaceId, filename: file.name, size: file.size, mimeType: file.type, sha256,
  });
  const result = await fetch(intent.uploadUrl, { method: 'PUT', body: bytes, headers: { 'Content-Type': file.type } });
  if (!result.ok) throw new Error('Postset could not store this file.');
  await request(`/api/v1/media/${intent.id}/complete`, {});
  return { id: intent.id, filename: file.name, mimeType: file.type };
}

export function Composer({ draft, workspaces, selected, onSave, onDraftSaved, rewrite }: {
  draft?: Draft; workspaces: Workspace[]; selected: string; onSave: () => void; onDraftSaved: (draft: Draft) => void; rewrite: boolean;
}) {
  const preferred = workspaces.find(item => item.id === selected);
  const [workspaceId, setWorkspaceId] = useState(draft?.workspaceId ?? preferred?.id ?? workspaces[0]?.id ?? '');
  const [body, setBody] = useState(draft?.body ?? '');
  const [media, setMedia] = useState(draft?.media ?? []);
  const [error, setError] = useState('');
  const [activity, setActivity] = useState('');
  const [persisted, setPersisted] = useState(draft);
  const completed = useRef<{ workspaceId: string; body: string; mediaIds: string[]; draft: Draft } | undefined>(draft
    ? { workspaceId: draft.workspaceId, body: draft.body, mediaIds: draft.media.map(item => item.id), draft } : undefined);
  const saving = useRef<Promise<Draft> | null>(null);
  const lock = useRef(false);
  const [destinations, setDestinations] = useState<Record<string, Destination>>({});
  const [previewId, setPreviewId] = useState('');
  const [localDate, setLocalDate] = useState('');
  const load = useAccounts(workspaceId);
  const available = load?.result?.accounts.filter(account => account.canPublish) ?? [];
  const active = available.filter(account => destinations[account.id]);
  const preview = active.find(account => account.id === previewId) ?? active[0];
  const previewBody = (preview ? destinations[preview.id]?.body : undefined) ?? body;
  const showMedia = !preview || destinations[preview.id].includeMedia;
  const workspace = workspaces.find(item => item.id === workspaceId);
  const readonly = !workspace || workspace.role === 'viewer' || workspace.status !== 'active';
  const review = workspace?.role === 'editor' && workspace.requiresApproval && !workspace.canSelfApprove;
  const video = media.length === 1 && media[0].mimeType === 'video/mp4' ? mediaPath(media[0].id) : undefined;
  const confirmed = active.filter(account => account.provider === 'tiktok').every(account => {
    const destination = destinations[account.id];
    return !!destination.confirmation && destination.confirmation.video === video && destination.confirmation.caption === (destination.body ?? body);
  });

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
    const mediaIds = media.map(item => item.id);
    if (saving.current) await saving.current;
    const previous = completed.current;
    if (previous?.workspaceId === workspaceId && previous.body === body &&
      previous.mediaIds.join(',') === mediaIds.join(',')) return previous.draft;
    const path = previous ? `/api/v1/drafts/${previous.draft.id}` : '/api/v1/drafts';
    const pending = request<{ draft: Draft }>(path, previous
      ? { body, mediaIds, revision: previous.draft.revision }
      : { workspaceId, body, mediaIds }).then(({ draft: latest }) => {
      completed.current = { body, workspaceId, mediaIds, draft: latest };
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
    if (readonly || (!persisted && !body.trim() && !media.length) || activity || error) return;
    const handle = window.setTimeout(autosave, 1400);
    return () => window.clearTimeout(handle);
  }, [body, media, workspaceId, readonly, activity, error, persisted]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (activity || readonly) return;
    void run('Saving draft…', async () => { await save(); onSave(); });
  }

  function publish(type: 'now' | 'scheduled') {
    if (!confirmed || !active.length || (type === 'scheduled' && !localDate)) return;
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
      onSave();
    });
  }

  return <form className="composer" onSubmit={submit}>
    <div className="composer-editor">
      <label className="field">Workspace
        <select value={workspaceId} onChange={event => { setWorkspaceId(event.target.value); setDestinations({}); setPreviewId(''); }} disabled={readonly || !!persisted || !!media.length || !!activity}>
          {workspaces.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
      </label>
      {!readonly && !!available.length && load?.result?.canSchedule && <fieldset className="destination-picker">
        <legend>Post to</legend>
        {available.map(account => <button key={account.id} className="destination-option" type="button" aria-pressed={!!destinations[account.id]}
          title={account.label} aria-label={`Post to ${account.label}`} onClick={() => {
            const next = { ...destinations };
            if (next[account.id]) delete next[account.id];
            else next[account.id] = { includeMedia: account.provider !== 'linkedin', ...(account.provider === 'youtube' ? { youtube: privateVideo } : {}) };
            setDestinations(next);
            setPreviewId(account.id);
          }}><Network provider={account.provider} /></button>)}
      </fieldset>}
      <div className="composer-box">
        <label className="field">Content
          <textarea value={body} readOnly={readonly} disabled={!!activity} maxLength={20000} onChange={event => setBody(event.target.value)} placeholder="What are you sharing?" rows={8} />
        </label>
        <div className="attachment-list">
          {media.map(item => <div key={item.id} className="attachment">
            <a href={mediaPath(item.id)}>{item.mimeType.startsWith('image/') ? <img src={mediaPath(item.id)} alt={item.filename} /> : item.filename}</a>
            {!readonly && <button className="icon-button" disabled={!!activity} type="button" aria-label={`Remove ${item.filename}`}
              onClick={() => setMedia(list => list.filter(entry => entry.id !== item.id))}><X size={15} /></button>}
          </div>)}
          {!readonly && media.length < 4 && <label className="secondary attachment-picker">
            <ImagePlus size={17} /> Add media
            <input type="file" className="sr-only" aria-label="Add media" accept="image/png,image/jpeg,image/webp,video/mp4" disabled={!!activity}
              onChange={event => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void run('Uploading media…', async () => {
                  const uploaded = await attach(workspaceId, file);
                  setMedia(list => [...list, uploaded]);
                });
              }} />
          </label>}
        </div>
        {rewrite && !readonly && <div className="composer-tools">
          <button className="secondary" type="button" disabled={!!activity || !body.trim()} onClick={() => void run('Rewriting…', async () => {
            const result = await request<{ content: string }>(`/api/v1/workspaces/${workspaceId}/rewrite`, { content: body });
            setBody(result.content);
          })}><Sparkles size={16} /> Rewrite with AI</button>
        </div>}
      </div>
      {!!active.length && <div className="fields">
        {active.map(account => <details className="destination-detail" key={account.id} open={account.provider === 'tiktok' || undefined}>
          <summary>{account.label} settings</summary>
          <label className="field">Custom text for {account.label}
            <textarea rows={3} value={destinations[account.id]?.body ?? ''} maxLength={20000} placeholder="Use the main content"
              onChange={event => setDestinations(previous => ({ ...previous, [account.id]: {
                ...previous[account.id], body: event.target.value || undefined,
              } }))} />
          </label>
          {!['linkedin', 'youtube', 'tiktok'].includes(account.provider) && <label className="check-field"><input type="checkbox" checked={destinations[account.id].includeMedia}
            onChange={event => setDestinations(previous => ({ ...previous, [account.id]: {
              ...previous[account.id], includeMedia: event.target.checked,
            } }))} /> Include media</label>}
          {account.provider === 'youtube' && <div className="fields">
            <label className="field">Video title <input maxLength={100} value={destinations[account.id].youtube?.title ?? ''}
              onChange={event => setDestinations(previous => ({ ...previous, [account.id]: {
                ...previous[account.id], youtube: { ...previous[account.id].youtube ?? privateVideo, title: event.target.value },
              } }))} /></label>
            <label className="field">Visibility <select value={destinations[account.id].youtube?.visibility ?? 'private'}
              onChange={event => {
                const visibility = event.target.value as YoutubeOptions['visibility'];
                setDestinations(previous => ({ ...previous, [account.id]: {
                  ...previous[account.id], youtube: { ...previous[account.id].youtube ?? privateVideo, visibility },
                } }));
              }}>
              <option value="private">Private</option>
              {account.publicVideo && <><option value="unlisted">Unlisted</option><option value="public">Public</option></>}
            </select></label>
            <label className="check-field"><input type="checkbox" checked={destinations[account.id].youtube?.madeForKids ?? false}
              onChange={event => setDestinations(previous => ({ ...previous, [account.id]: {
                ...previous[account.id], youtube: { ...previous[account.id].youtube ?? privateVideo, madeForKids: event.target.checked },
              } }))} /> This video is made for kids</label>
          </div>}
          {account.provider === 'tiktok' && <TiktokFields workspace={workspaceId} account={account.id} label={account.label}
            video={video} caption={destinations[account.id].body ?? body} onConfirm={options => setDestinations(previous => ({
              ...previous, [account.id]: { ...previous[account.id], confirmation: options ? {
                options, caption: previous[account.id].body ?? body, video,
              } : undefined },
            }))} />}
        </details>)}
        <label className="field">Scheduled time · {workspace?.timezone}
          <input type="datetime-local" value={localDate} onChange={event => setLocalDate(event.target.value)} /></label>
      </div>}
      {error && <p className="error" role="alert">{error}</p>}
      {activity && <p role="status">{activity}</p>}
    </div>
    <aside className="composer-preview" aria-label="Preview">
      <div className="preview-heading"><h3>Preview</h3>
        <div className="preview-select">{active.map(account => <button type="button" aria-label={`Preview for ${account.label}`}
          aria-pressed={preview?.id === account.id} className="destination-option" key={account.id} onClick={() => setPreviewId(account.id)}><Network provider={account.provider} /></button>)}</div></div>
      <article><header><span className="avatar">{workspace?.name.slice(0, 1).toUpperCase() ?? 'P'}</span><strong>{preview?.label ?? workspace?.name ?? 'Postset'}</strong></header>
        <p>{previewBody || 'Your draft will appear here.'}</p>
        {showMedia && !!media.length && <div className="preview-media">{media.map(item => item.mimeType.startsWith('image/')
          ? <img src={mediaPath(item.id)} alt={item.filename} key={item.id} />
          : <a href={mediaPath(item.id)} key={item.id}>{item.filename}</a>)}</div>}
      </article>
    </aside>
    {!readonly && <footer><button className={active.length ? 'secondary' : 'primary'} disabled={!!activity}>Save draft</button>
      {!!active.length && <><button type="button" className="secondary" disabled={!!activity || !confirmed} onClick={() => publish('now')}>
        {review ? 'Request review' : 'Post now'}</button>
        <button type="button" className="primary schedule-button" disabled={!!activity || !localDate || !confirmed} onClick={() => publish('scheduled')}>
          {review ? 'Request scheduled review' : 'Schedule'}</button></>}
    </footer>}
  </form>;
}
