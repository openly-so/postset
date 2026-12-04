import { CheckCircle2 } from 'lucide-react';
import { useState } from 'react';
import { request } from '../client.ts';
import { Network } from './social.tsx';
import { ReconcileForm } from './reconcile.tsx';
import type { PostStatus, TargetStatus } from '../../../packages/contracts/publishing.ts';

export type Publication = {
  id: string; workspaceId: string; workspaceName: string; timezone: string;
  body: string; status: PostStatus; scheduledAt: string; canReview: boolean; canManage: boolean; canReconcile: boolean; canReschedule: boolean;
  targets: { id: string; accountId: string; label: string; provider: string; body: string; status: TargetStatus; externalId: string | null; failure: string | null }[];
};

const failureLabels: Record<string, string> = {
  reauthorization_required: 'Reconnect the account',
  provider_rejected: 'The provider rejected the post',
  provider_rate_limited: 'The provider rate limit was reached',
  provider_unavailable: 'The provider was unavailable',
  provider_processing: 'TikTok is processing this video.',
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
  if (target.failure === 'provider_processing') return 'Processing';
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
        {post.canReconcile && target.status === 'outcome_unknown' && !target.failure && <ReconcileForm busy={busy}
          save={value => void act(`targets/${target.id}/reconcile`, value)} />}</div>
      <span className="pill">{stateForTarget(target)}</span>
      {post.canManage && target.status === 'failed' && <button className="secondary" disabled={busy}
        onClick={() => void act(`targets/${target.id}/retry`, {})}>Retry</button>}
    </li>)}</ul>
    {error && <p role="alert" className="error">{error}</p>}
    {post.canReview && <>
      <label className="field">Review note <textarea rows={3} value={note} maxLength={1000} onChange={event => setNote(event.target.value)} /></label>
      <div className="form-actions">
        <button className="secondary" disabled={busy || !note.trim()} onClick={() => void act('review', { decision: 'reject', note })}>Reject</button>
        <button className="secondary" disabled={busy || !note.trim()} onClick={() => void act('review', { decision: 'request_changes', note })}>Request changes</button>
        <button className="primary" disabled={busy} onClick={() => void act('review', { decision: 'approve', note })}>Approve</button>
      </div>
    </>}
    {post.canReschedule && <details className="reconcile">
      <summary>Change scheduled time</summary>
      <form className="fields" onSubmit={event => {
        event.preventDefault();
        void act('reschedule', { local: new FormData(event.currentTarget).get('local') });
      }}>
        <label className="field">Date and time in {post.timezone} <input name="local" type="datetime-local" required /></label>
        <button className="secondary" disabled={busy}>Save new time</button>
      </form>
    </details>}
    {post.canManage && post.targets.some(target => ['scheduled', 'retrying', 'pending_approval', 'publishing'].includes(target.status)) &&
      <div><button className="secondary" disabled={busy} onClick={() => void act('cancel', {})}>Cancel pending destinations</button></div>}
  </div>;
}

export function Approvals({ posts, select }: { posts: Publication[]; select: (post: Publication) => void }) {
  const [query, setQuery] = useState('');
  const pending = posts.filter(post => post.status === 'pending_approval' && post.canReview);
  return <>
    <header className="workspace-header"><h1>Approvals</h1></header>
    <div className="dashboard-body">
      <section className="panel fields"><label className="field">Search pending posts<input value={query} onChange={event => setQuery(event.target.value)} /></label>
        {pending.filter(post => post.body.toLowerCase().includes(query.toLowerCase())).map(post =>
          <PublicationItem key={post.id} post={post} chosen={() => select(post)} />)}
        {!pending.length && <div className="empty-box"><CheckCircle2 size={22} /><p>No posts are waiting for your review.</p></div>}
      </section>
    </div>
  </>;
}
