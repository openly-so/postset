import type { z } from 'zod';
import type { destinationCapabilities, publicationCapabilities } from '../../../packages/contracts/capabilities.ts';
import { useState } from 'react';
import { request, type Workspace } from '../client.ts';
import { ApprovalsPage } from './approvals.tsx';
import { Network } from './social.tsx';
import { ReconcileForm } from './reconcile.tsx';
import type { PostStatus, TargetStatus } from '../../../packages/contracts/publishing.ts';
import type { Review } from './composer.tsx';

export type Publication = {
  id: string; workspaceId: string; workspaceName: string; timezone: string;
  body: string; status: PostStatus; scheduledAt: string; campaignId: string | null; capabilities: z.infer<typeof publicationCapabilities>;
  author: { id: string; name: string; agent: string | null }; submittedAt: string; review: Review | null; media: { id: string; mimeType: string }[];
  targets: { id: string; accountId: string; label: string; username: string | null; provider: string; body: string; status: TargetStatus; externalId: string | null; capabilities: z.infer<typeof destinationCapabilities>; failure: string | null }[];
};

const failureLabels: Record<string, string> = {
  reauthorization_required: 'Reconnect the account',
  provider_rejected: 'The provider rejected the post',
  provider_rate_limited: 'The provider rate limit was reached',
  provider_unavailable: 'The provider was unavailable',
  provider_processing: 'TikTok is processing this video.',
  provider_media_processing: 'Pinterest is processing this video.',
  provider_media_timeout: 'Pinterest did not finish processing in time. No Pin was created.',
  provider_inbox_delivered: 'Open the TikTok inbox notification to edit and publish the draft.',
  provider_verified_absent: 'An administrator verified that the provider did not publish this post',
  media_unavailable: 'The provider could not prepare the media',
  workspace_inactive: 'The workspace was archived',
  permission_revoked: 'The permission to publish was revoked',
  publishing_disabled: 'Publishing is unavailable for this organization',
  insufficient_credits: 'The organization has insufficient publishing credits',
};
const stateLabels: Record<string, string> = { pending_approval: 'Awaiting approval', outcome_unknown: 'Check the provider', partially_published: 'Partly published' };

function stateForTarget(target: Publication['targets'][number]) {
  if (target.failure === 'provider_processing' || target.failure === 'provider_media_processing') return 'Processing';
  if (target.failure === 'provider_inbox_delivered') return 'Draft sent';
  return stateLabel(target.status);
}
export const stateLabel = (state: string) => stateLabels[state] ?? state.replaceAll('_', ' ').replace(/^./, char => char.toUpperCase());
export const dateKey = (value: string | Date, timezone: string) => new Intl.DateTimeFormat('sv-SE', {
  timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(value));

export function PublicationItem({ post, chosen, hour12 }: { post: Publication; chosen: () => void; hour12?: boolean }) {
  return <button className={`publication-item publication-${post.status}`} onClick={chosen}>
    <span><time dateTime={post.scheduledAt}>{new Intl.DateTimeFormat('en', { timeZone: post.timezone, hour: 'numeric', minute: '2-digit', hour12 }).format(new Date(post.scheduledAt))}</time>
      <span>{stateLabel(post.status)}</span></span>
    <strong>{post.body}</strong>
  </button>;
}

export function PublicationDetail({ post, onChange }: { post: Publication; onChange: () => void }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function act(suffix: string, value: unknown) {
    setBusy(true);
    setError('');
    try { await request(`/api/v1/publications/${post.id}/${suffix}`, value); onChange(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not update this post.'); }
    finally { setBusy(false); }
  }
  return <div className="action-form fields">
    <p>{post.workspaceName} · {new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: post.timezone }).format(new Date(post.scheduledAt))} · {post.timezone}</p>
    <ul className="target-list">{post.targets.map(target => <li className="account-row" key={target.id}>
      <Network provider={target.provider} />
      <div><strong>{target.label}</strong><p>{target.body}</p>
        {target.failure && <p>{failureLabels[target.failure] ?? 'The publication could not be completed.'}</p>}
        {target.status === 'outcome_unknown' && !target.failure && <p>Verify the post on the provider before attempting a new publication.</p>}
        {target.externalId && <p>Provider ID {target.externalId}</p>}
        {target.capabilities.reconcile.allowed && <ReconcileForm busy={busy}
          save={value => void act(`targets/${target.id}/reconcile`, value)} />}</div>
      <span className="pill">{stateForTarget(target)}</span>
      {target.capabilities.retry.allowed && <button className="secondary" disabled={busy}
        onClick={() => void act(`targets/${target.id}/retry`, {})}>Retry</button>}
    </li>)}</ul>
    {error && <p role="alert" className="error">{error}</p>}
    {post.capabilities.requestChanges.allowed && <>
      <label className="field">Review note <textarea rows={3} value={note} maxLength={1000} onChange={event => setNote(event.target.value)} /></label>
      <div className="form-actions">
        <button className="secondary" disabled={busy || !note.trim()} onClick={() => void act('review', { decision: 'reject', note })}>Reject</button>
        <button className="secondary" disabled={busy || !note.trim()} onClick={() => void act('review', { decision: 'request_changes', note })}>Request changes</button>
        <button className="primary" title={post.capabilities.approve.reason ?? undefined} disabled={busy || !post.capabilities.approve.allowed} onClick={() => void act('review', { decision: 'approve', note })}>Approve</button>
      </div>
    </>}
    {post.capabilities.reschedule.allowed && <details className="reconcile">
      <summary>Change scheduled time</summary>
      <form className="fields" onSubmit={event => {
        event.preventDefault();
        void act('reschedule', { local: new FormData(event.currentTarget).get('local') });
      }}>
        <label className="field">Date and time in {post.timezone} <input name="local" type="datetime-local" required /></label>
        <button className="secondary" disabled={busy}>Save new time</button>
      </form>
    </details>}
    {post.capabilities.cancel.allowed &&
      <div><button className="secondary" disabled={busy} onClick={() => void act('cancel', {})}>Cancel pending destinations</button></div>}
  </div>;
}

export function Approvals({ workspace, posts, changed, hour12 }: { workspace: Workspace; posts: Publication[]; changed: () => void; hour12: boolean }) {
  return <ApprovalsPage workspace={workspace} posts={posts} changed={changed} hour12={hour12} />;
}
