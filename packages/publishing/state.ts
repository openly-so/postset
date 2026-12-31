import { eventNotice } from '../application/notifications.ts';
import { eq, sql } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/index.ts';
import { outboxEvents, posts, postTargets } from '../database/schema.ts';
import type { PostStatus, TargetStatus } from '../contracts/publishing.ts';

export function derivedStatus(states: readonly TargetStatus[]): PostStatus {
  if (!states.length) return 'draft';
  if (states.some(state => state === 'pending_approval')) return 'pending_approval';
  if (states.every(state => state === 'published')) return 'published';
  if (states.every(state => state === 'canceled')) return 'canceled';
  if (states.every(state => state === 'scheduled')) return 'scheduled';
  if (states.some(state => state === 'scheduled' || state === 'publishing' || state === 'retrying')) return 'publishing';
  if (states.includes('outcome_unknown')) return 'outcome_unknown';
  if (states.includes('published')) return 'partially_published';
  return 'failed';
}

type PostScope = { id: string; workspaceId: string; organizationId: string };

export type PostEvent = { type: string; payload?: Record<string, unknown> };

function eventSignal(post: PostScope, type: string, payload: Record<string, unknown>) {
  return JSON.stringify({ workspaceId: post.workspaceId, organizationId: post.organizationId,
    accountId: payload.accountId, inbox: type.startsWith('inbox.') });
}

export async function publishEvents(tx: DatabaseTransaction, post: PostScope, events: PostEvent[]) {
  if (!events.length) return;
  const primary = events.find(event => typeof event.payload?.accountId === 'string') ?? events[0];
  const signal = eventSignal(post, primary.type, primary.payload ?? {});
  await Promise.all([
    tx.insert(outboxEvents).values(events.map(event => ({
      workspaceId: post.workspaceId, organizationId: post.organizationId, subjectId: post.id,
      type: event.type, payload: event.payload ?? {},
    }))),
    tx.execute(sql`select pg_notify('postset_events', ${signal})`),
  ]);
  for (const event of events) await eventNotice(tx, post, event.type, event.payload ?? {});
}

export async function publishEvent(tx: DatabaseTransaction, post: PostScope, type: string, payload: Record<string, unknown> = {}) {
  await publishEvents(tx, post, [{ type, payload }]);
}

export async function syncPostState(tx: DatabaseTransaction, post: PostScope, collect?: (type: string, payload: Record<string, unknown>) => void) {
  const targets = await tx.select({ status: postTargets.status }).from(postTargets).where(eq(postTargets.postId, post.id));
  const status = derivedStatus(targets.map(target => target.status));
  const [changed] = await tx.update(posts).set({ status, updatedAt: new Date() })
    .where(eq(posts.id, post.id)).returning({ id: posts.id });
  if (changed) {
    if (collect) collect('post.changed', { status });
    else await publishEvent(tx, post, 'post.changed', { status });
  }
  return status;
}
