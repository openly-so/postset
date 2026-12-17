import { writeOnce, type Idempotency } from '../application/idempotency.ts';
import { Temporal } from '@js-temporal/polyfill';
import { expectedMedia } from '../media/normalize.ts';
import { reconcileCredits } from '../billing/usage.ts';
import { and, asc, desc, eq, exists, gte, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Vault } from '../auth/secrets.ts';
import type { approvalInput, publicationPageInput, reconcileInput, scheduleInput } from '../contracts/publishing.ts';
import { AppError, listWorkspaces, mutableWorkspace, workspaceAccess, type Access, type Human } from '../application/identity.ts';
import { onlyHuman, requireScope } from '../application/access.ts';
import { canAccessAccount, supportsPublishing, type SocialServices } from '../application/social.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { accessCredentials, auditLogs, mediaAssets, posts, postApprovals, postMedia, postTargets, publishAttempts, scheduledJobs, socialAccounts, users } from '../database/schema.ts';
import { derivedStatus, publishEvent, syncPostState } from './state.ts';

type Post = typeof posts.$inferSelect;
type Target = typeof postTargets.$inferSelect;

export function scheduledInstant(local: string, timezone: string) {
  try {
    const dateTime = Temporal.PlainDateTime.from(local, { overflow: 'reject' });
    return new Date(dateTime.toZonedDateTime(timezone, { disambiguation: 'reject' }).epochMilliseconds);
  } catch {
    throw new AppError(400, 'Choose a valid, unambiguous time in the workspace timezone.', 'invalid_schedule');
  }
}

export function needsReview(access: Access & { requiresApproval: boolean }) {
  return access.role === 'editor' && access.requiresApproval && !access.canSelfApprove;
}

export async function scheduledPost(db: DatabaseTransaction, human: Human, postId: string, operation: 'compose' | 'approve') {
  const [entry] = await db.select({ workspaceId: posts.workspaceId }).from(posts).where(eq(posts.id, postId));
  if (!entry) throw new AppError(404, 'Post not found');
  const workspace = await mutableWorkspace(db, human, entry.workspaceId, operation);
  const [post] = await db.select().from(posts).where(and(eq(posts.id, postId), eq(posts.organizationId, workspace.organizationId))).for('update');
  if (!post) throw new AppError(404, 'Post not found');
  return { post, workspace };
}

export async function getPostMedia(db: Database | DatabaseTransaction, postId: string) {
  const rows = await db.select({ asset: mediaAssets }).from(postMedia).innerJoin(mediaAssets, and(
    eq(postMedia.mediaId, mediaAssets.id), eq(postMedia.workspaceId, mediaAssets.workspaceId),
    eq(postMedia.organizationId, mediaAssets.organizationId),
  )).where(eq(postMedia.postId, postId)).orderBy(postMedia.position);
  return rows.map(({ asset }) => asset);
}

async function enqueue(db: DatabaseTransaction, targets: Pick<Target, 'id' | 'workspaceId' | 'organizationId'>[], dueAt: Date) {
  if (!targets.length) throw new AppError(409, 'This post has no destinations.');
  await db.insert(scheduledJobs).values(targets.map(target => ({
    targetId: target.id, workspaceId: target.workspaceId, organizationId: target.organizationId, dueAt,
  })));
}

export async function schedulePost(db: Database, human: Human, postId: string, request: z.infer<typeof scheduleInput>, services: SocialServices, idempotency?: Idempotency) {
  requireScope(human, request.when.type === 'now' ? 'posts:publish' : 'posts:schedule');
  return db.transaction(async tx => {
    const { workspace, post } = await scheduledPost(tx, human, postId, 'compose');
    const ids = request.destinations.map(target => target.accountId);
    if (ids.some(id => !canAccessAccount(workspace, id))) throw new AppError(403, 'You do not have access to every destination.');
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/publications/${postId.toLowerCase()}/schedule`, idempotency, async () => {
      if (post.status !== 'draft' || post.revision !== request.revision) {
        throw new AppError(409, 'This draft changed. Reopen it before scheduling.', 'revision_conflict');
      }
      const now = new Date();
      const immediate = request.when.type === 'now';
      const dueAt = request.when.type === 'now' ? now : scheduledInstant(request.when.local, workspace.timezone);
      if (!immediate && dueAt <= now) throw new AppError(400, 'Choose a time in the future.', 'invalid_schedule');
      const accounts = await tx.select().from(socialAccounts)
        .where(and(eq(socialAccounts.workspaceId, workspace.id), eq(socialAccounts.organizationId, workspace.organizationId), inArray(socialAccounts.id, ids)));
      const media = await getPostMedia(tx, postId);
      if (media.some(asset => asset.status !== 'ready')) throw new AppError(409, 'Wait for the attachments to finish uploading.');
      const review = needsReview(workspace);
      const status = review ? 'pending_approval' : 'scheduled';
      const inputs = request.destinations.map((target): typeof postTargets.$inferInsert => {
        const account = accounts.find(row => row.id === target.accountId);
        const adapter = account && services.adapters[account.provider];
        const client = account && services.config.social[account.provider];
        if (!account || !adapter || !client || account.status !== 'connected' || !supportsPublishing(adapter, client, account.scopes)) {
          throw new AppError(409, 'Reconnect the selected social accounts before scheduling.', 'account_unavailable');
        }
        const body = (target.body ?? post.body).trim();
        if (account.provider === 'google_business' && human.delegation) {
          throw new AppError(403, 'A signed-in human must submit Google Business Profile updates.');
        }
        if (account.provider === 'tiktok' && human.delegation) throw new AppError(403, 'A signed-in creator must confirm TikTok sharing.');
        if (target.tiktok && account.provider !== 'tiktok') throw new AppError(400, 'TikTok settings apply only to TikTok.');
        if (target.includeMedia && media.length && adapter.providerDownloads && !services.config.appUrl.startsWith('https://')) {
          throw new AppError(409, 'This destination needs an HTTPS Postset origin to retrieve media.');
        }
        if (services.config.mode === 'cloud' && services.config.policy?.costs[account.provider]?.publish === undefined) {
          throw new AppError(409, 'Publishing is unavailable for this destination.');
        }
        if (target.youtube && account.provider !== 'youtube') throw new AppError(400, 'Video settings apply only to YouTube.');
        if (target.youtube && target.youtube.visibility !== 'private' && !client.allowPublicVideo) {
          throw new AppError(409, 'This Google project is configured for private video uploads.');
        }
        const invalid = adapter.validate(body, expectedMedia(account.provider, target.includeMedia ? media : [], !!services.canNormalize),
          account.scopes, target.youtube, target.tiktok, client);
        if (invalid) throw new AppError(400, invalid, 'invalid_destination');
        return {
          postId, accountId: account.id, workspaceId: post.workspaceId, organizationId: post.organizationId,
          body, includeMedia: target.includeMedia, status, accountGeneration: account.generation, youtube: target.youtube, tiktok: target.tiktok,
        };
      });
      const updated = await tx.update(posts).set({
        status, scheduledAt: dueAt, immediate, submittedBy: human.id, reviewedBy: null,
        submittedCredentialId: human.delegation?.id ?? null, submittedFamilyId: human.delegation?.familyId ?? null,
        revision: post.revision + 1, updatedAt: now,
      }).where(eq(posts.id, postId)).returning({ id: posts.id, status: posts.status, scheduledAt: posts.scheduledAt });
      const targets = await tx.insert(postTargets).values(inputs).returning();
      if (!review) await enqueue(tx, targets, dueAt);
      if (human.delegation) await tx.insert(auditLogs).values({
        organizationId: workspace.organizationId, actorId: human.id, credentialId: human.delegation.id,
        action: 'post.scheduled', subjectId: post.id,
      });
      await publishEvent(tx, post, review ? 'post.approval_requested' : 'post.scheduled', { status, scheduledAt: dueAt.toISOString() });
      return updated[0];
    });
  });
}

export async function reviewPost(db: Database, human: Human, postId: string, input: z.infer<typeof approvalInput>, idempotency?: Idempotency) {
  onlyHuman(human);
  return db.transaction(async tx => {
    const { post, workspace } = await scheduledPost(tx, human, postId, 'approve');
    const targets = await tx.select().from(postTargets).where(eq(postTargets.postId, postId));
    if (targets.some(target => !canAccessAccount(workspace, target.accountId))) throw new AppError(403, 'Review requires access to every destination.');
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/publications/${postId.toLowerCase()}/review`, idempotency, async () => {
      if (post.status !== 'pending_approval' || !post.scheduledAt) throw new AppError(409, 'This post is not awaiting approval.');
      const now = new Date();
      const accepted = input.decision === 'approve';
      if (accepted && !post.immediate && post.scheduledAt <= now) {
        throw new AppError(409, 'The planned time has passed. Request changes so the editor can set a new time.', 'schedule_elapsed');
      }
      const dueAt = post.immediate ? now : post.scheduledAt;
      await tx.insert(postApprovals).values({ postId, reviewerId: human.id, decision: input.decision, note: input.note });
      if (accepted) {
        await tx.update(postTargets).set({ status: 'scheduled', updatedAt: now }).where(eq(postTargets.postId, postId));
        await enqueue(tx, targets, dueAt);
      } else {
        await tx.delete(postTargets).where(eq(postTargets.postId, postId));
      }
      const [changed] = await tx.update(posts).set({
        status: accepted ? 'scheduled' : 'draft', scheduledAt: accepted ? dueAt : null,
        reviewedBy: accepted ? human.id : null, submittedBy: accepted ? post.submittedBy : null,
        updatedAt: now, revision: post.revision + 1,
      }).where(eq(posts.id, postId)).returning({ id: posts.id, status: posts.status, scheduledAt: posts.scheduledAt });
      await publishEvent(tx, post, accepted ? 'post.approved' : input.decision === 'reject' ? 'post.rejected' : 'post.changes_requested', { decision: input.decision });
      return changed;
    });
  });
}

function submittedBy(post: Post, human: Human) {
  return post.submittedBy === human.id && post.submittedCredentialId === (human.delegation?.id ?? null);
}

export async function cancelScheduledPost(db: Database, human: Human, postId: string, idempotency?: Idempotency) {
  requireScope(human, 'posts:schedule');
  return db.transaction(async tx => {
    const { post, workspace } = await scheduledPost(tx, human, postId, 'compose');
    const targets = await tx.select().from(postTargets).where(eq(postTargets.postId, postId));
    if (targets.some(target => !canAccessAccount(workspace, target.accountId)) || (workspace.role === 'editor' && !submittedBy(post, human))) {
      throw new AppError(403, 'You do not have permission to cancel this post.');
    }
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/publications/${postId.toLowerCase()}/cancel`, idempotency, async () => {
      const preparing = targets.filter(target => target.status === 'publishing');
      const safeJobs = preparing.length ? await tx.select({ targetId: scheduledJobs.targetId, attemptId: publishAttempts.id })
        .from(scheduledJobs).innerJoin(publishAttempts, eq(publishAttempts.id, scheduledJobs.lease))
        .where(and(inArray(scheduledJobs.targetId, preparing.map(target => target.id)),
          eq(scheduledJobs.status, 'running'), eq(publishAttempts.status, 'started'))) : [];
      const open = targets.filter(target => ['scheduled', 'retrying', 'pending_approval'].includes(target.status) ||
        safeJobs.some(job => job.targetId === target.id));
      if (!open.length) throw new AppError(409, 'This post has no pending destinations to cancel.');
      const ids = open.map(target => target.id);
      const now = new Date();
      await tx.update(scheduledJobs).set({ status: 'canceled', lease: null, leaseUntil: null }).where(and(
        inArray(scheduledJobs.targetId, ids), inArray(scheduledJobs.status, ['pending', 'running'])));
      if (safeJobs.length) await tx.update(publishAttempts).set({ status: 'failed', failure: 'canceled', finishedAt: now })
        .where(inArray(publishAttempts.id, safeJobs.map(job => job.attemptId)));
      await tx.update(postTargets).set({ status: 'canceled', updatedAt: now }).where(inArray(postTargets.id, ids));
      const status = await syncPostState(tx, post);
      await publishEvent(tx, post, 'post.canceled', { status });
      return { id: postId, status };
    });
  });
}

export async function reschedulePost(db: Database, human: Human, postId: string, local: string, idempotency?: Idempotency) {
  requireScope(human, 'posts:schedule');
  return db.transaction(async tx => {
    const { post, workspace } = await scheduledPost(tx, human, postId, 'compose');
    const targets = await tx.select({ accountId: postTargets.accountId, id: postTargets.id }).from(postTargets).where(eq(postTargets.postId, post.id));
    if (targets.some(target => !canAccessAccount(workspace, target.accountId))) throw new AppError(403, 'Rescheduling requires access to every destination.');
    if (workspace.role === 'editor' && (!submittedBy(post, human) || (post.status === 'scheduled' && needsReview(workspace)))) {
      throw new AppError(403, 'Ask a reviewer to reschedule this publication.');
    }
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/publications/${postId.toLowerCase()}/reschedule`, idempotency, async () => {
      if (post.status !== 'scheduled' && post.status !== 'pending_approval') throw new AppError(409, 'This publication can no longer be rescheduled.');
      if (!targets.length) throw new AppError(403, 'Rescheduling requires access to every destination.');
      const now = new Date();
      const dueAt = scheduledInstant(local, workspace.timezone);
      if (dueAt <= now) throw new AppError(400, 'Choose a time in the future.', 'invalid_schedule');
      await tx.update(scheduledJobs).set({ dueAt, dispatchAfter: now }).where(and(eq(scheduledJobs.status, 'pending'),
        inArray(scheduledJobs.targetId, targets.map(target => target.id))));
      await tx.update(posts).set({ scheduledAt: dueAt, immediate: false, updatedAt: now, revision: post.revision + 1 }).where(eq(posts.id, post.id));
      await tx.insert(auditLogs).values({ organizationId: post.organizationId, actorId: human.id, credentialId: human.delegation?.id,
        action: 'post.rescheduled', subjectId: post.id, data: { scheduledAt: dueAt.toISOString() } });
      await publishEvent(tx, post, post.status === 'pending_approval' ? 'post.approval_requested' : 'post.scheduled',
        { status: post.status, scheduledAt: dueAt.toISOString() });
      return { id: post.id, status: post.status, scheduledAt: dueAt };
    });
  });
}

export async function retryTarget(db: Database, human: Human, postId: string, targetId: string, services: SocialServices, idempotency?: Idempotency) {
  onlyHuman(human);
  return db.transaction(async tx => {
    const { post, workspace } = await scheduledPost(tx, human, postId, 'compose');
    const [target] = await tx.select().from(postTargets).where(and(eq(postTargets.id, targetId), eq(postTargets.postId, postId)));
    if (!target || !canAccessAccount(workspace, target.accountId)) throw new AppError(404, 'Destination not found');
    if (needsReview(workspace) || (workspace.role === 'editor' && !submittedBy(post, human))) {
      throw new AppError(403, 'Ask a reviewer to retry this destination.');
    }
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/publications/${postId.toLowerCase()}/targets/${targetId.toLowerCase()}/retry`, idempotency, async () => {
      if (target.status !== 'failed') throw new AppError(409, 'Only a confirmed failure can be retried.', 'retry_unavailable');
      const [account] = await tx.select().from(socialAccounts).where(eq(socialAccounts.id, target.accountId));
      const adapter = account && services.adapters[account.provider];
      const client = account && services.config.social[account.provider];
      if (!account || account.status !== 'connected' || !adapter || !client || !supportsPublishing(adapter, client, account.scopes)) {
        throw new AppError(409, 'Reconnect this account before retrying.');
      }
      const media = target.includeMedia ? await getPostMedia(tx, postId) : [];
      if (services.config.mode === 'cloud' && services.config.policy?.costs[account.provider]?.publish === undefined) {
        throw new AppError(409, 'Publishing is unavailable for this destination.');
      }
      if (account.provider === 'tiktok' && account.generation !== target.accountGeneration) {
        throw new AppError(409, 'Create a new post to confirm sharing with the reconnected TikTok account.');
      }
      const reason = adapter.validate(target.body, expectedMedia(account.provider, media, !!services.canNormalize), account.scopes,
        target.youtube ?? undefined, target.tiktok ?? undefined, client);
      if (reason) throw new AppError(400, reason);
      const [job] = await tx.update(scheduledJobs).set({ status: 'pending', dueAt: new Date(), dispatchAfter: new Date(), retryCount: 0 })
        .where(and(eq(scheduledJobs.targetId, target.id), eq(scheduledJobs.status, 'complete'))).returning({ id: scheduledJobs.id });
      if (!job) throw new AppError(409, 'This destination cannot be retried yet.');
      await tx.update(postTargets).set({
        status: 'retrying', accountGeneration: account.generation, failure: null, externalId: null, updatedAt: new Date(),
      }).where(eq(postTargets.id, target.id));
      if (workspace.role === 'supervisor' || workspace.role === 'admin') {
        await tx.update(posts).set({ reviewedBy: human.id }).where(eq(posts.id, postId));
      }
      const status = await syncPostState(tx, post);
      return { id: post.id, status };
    });
  });
}

const publicationAnchor = z.tuple([z.string(), z.uuid()]);

export async function publicationList(db: Database, human: Human, vault: Vault, workspaceId?: string,
  range: z.infer<typeof publicationPageInput> = { limit: 50 }) {
  requireScope(human, 'posts:read');
  const from = range.from && new Date(range.from);
  const to = range.to && new Date(range.to);
  if (from && to && from >= to) throw new AppError(400, 'The range must start before it ends.');
  const workspaces = workspaceId ? [await workspaceAccess(db, human, workspaceId)] : await listWorkspaces(db, human);
  const context = JSON.stringify(['publications', human.id, human.delegation?.id, workspaceId, from, to,
    workspaces.map(space => [space.id, space.organizationId, space.accountScope?.toSorted()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);
  let anchor: z.infer<typeof publicationAnchor> | undefined;
  if (range.cursor) {
    try { anchor = publicationAnchor.parse(JSON.parse(await vault.open(range.cursor, context))); }
    catch { throw new AppError(400, 'Use a cursor from the same publication listing.', 'invalid_cursor'); }
  }
  const empty = { posts: [], pagination: { next_cursor: null, has_more: false } };
  if (!workspaces.length) return empty;
  const visibleDestination = db.select({ id: postTargets.id }).from(postTargets)
    .innerJoin(socialAccounts, eq(postTargets.accountId, socialAccounts.id))
    .where(and(eq(postTargets.postId, posts.id),
      or(...workspaces.map(space => and(eq(posts.workspaceId, space.id), eq(posts.organizationId, space.organizationId),
        space.accountScope === null ? undefined : inArray(postTargets.accountId, space.accountScope)))),
      human.delegation ? ne(socialAccounts.provider, 'google_business') : undefined));
  const rows = await db.select({ post: posts, anchorTime: sql<string>`${posts.scheduledAt}::text` }).from(posts).where(and(
    inArray(posts.workspaceId, workspaces.map(space => space.id)), ne(posts.status, 'draft'), isNotNull(posts.scheduledAt),
    from ? gte(posts.scheduledAt, from) : undefined, to ? lt(posts.scheduledAt, to) : undefined,
    anchor ? sql`(${posts.scheduledAt}, ${posts.id}) < (${anchor[0]}::timestamptz, ${anchor[1]}::uuid)` : undefined,
    exists(visibleDestination),
  )).orderBy(desc(posts.scheduledAt), desc(posts.id)).limit(range.limit + 1);
  if (!rows.length) return empty;
  const page = rows.slice(0, range.limit);
  const visiblePosts = page.map(row => row.post);
  const last = page.at(-1)!;
  const hasMore = rows.length > range.limit;
  const nextCursor = hasMore ? await vault.seal(JSON.stringify([last.anchorTime, last.post.id]), context) : null;
  const targets = await db.select({
    id: postTargets.id, postId: postTargets.postId, accountId: postTargets.accountId, provider: socialAccounts.provider,
    label: socialAccounts.label, username: socialAccounts.username, body: postTargets.body, status: postTargets.status,
    externalId: postTargets.externalId, failure: postTargets.failure,
  }).from(postTargets).innerJoin(socialAccounts, eq(postTargets.accountId, socialAccounts.id))
    .where(inArray(postTargets.postId, visiblePosts.map(post => post.id)));
  const people = [...new Set(visiblePosts.flatMap(post => [post.createdBy, post.submittedBy ?? post.createdBy]))];
  const agents = [...new Set(visiblePosts.flatMap(post => post.submittedCredentialId ? [post.submittedCredentialId] : []))];
  const [names, agentNames, reviews] = await Promise.all([
    db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, people)),
    agents.length ? db.select({ id: accessCredentials.id, name: accessCredentials.name }).from(accessCredentials)
      .where(inArray(accessCredentials.id, agents)) : [],
    db.select({ postId: postApprovals.postId, decision: postApprovals.decision, note: postApprovals.note, createdAt: postApprovals.createdAt,
      reviewer: users.name }).from(postApprovals).innerJoin(users, eq(postApprovals.reviewerId, users.id))
      .where(inArray(postApprovals.postId, visiblePosts.map(post => post.id))).orderBy(desc(postApprovals.createdAt)),
  ]);
  const nameOf = (id: string) => names.find(person => person.id === id)?.name ?? '';
  const media = await db.select({ postId: postMedia.postId, id: mediaAssets.id, mimeType: mediaAssets.mimeType }).from(postMedia)
    .innerJoin(mediaAssets, eq(postMedia.mediaId, mediaAssets.id)).where(inArray(postMedia.postId, visiblePosts.map(post => post.id)))
    .orderBy(asc(postMedia.position));
  const visible = visiblePosts.flatMap(post => {
    const access = workspaces.find(workspace => workspace.id === post.workspaceId)!;
    const destinations = targets.filter(target => target.postId === post.id);
    const scoped = destinations.filter(target => canAccessAccount(access, target.accountId) &&
      (!human.delegation || target.provider !== 'google_business'));
    if (!scoped.length) return [];
    const allVisible = scoped.length === destinations.length;
    const canManage = access.status === 'active' && (!human.delegation || (allVisible && human.delegation.scopes.includes('posts:schedule'))) &&
      (access.role === 'admin' || access.role === 'supervisor' || (access.role === 'editor' && submittedBy(post, human)));
    return [{
      id: post.id, workspaceId: post.workspaceId, workspaceName: access.name, timezone: access.timezone,
      body: scoped.every(target => target.body === post.body.trim()) ? post.body : scoped[0].body,
      status: derivedStatus(scoped.map(target => target.status)), scheduledAt: post.scheduledAt, campaignId: post.campaignId,
      author: { id: post.submittedBy ?? post.createdBy, name: nameOf(post.submittedBy ?? post.createdBy),
        agent: agentNames.find(agent => agent.id === post.submittedCredentialId)?.name ?? null },
      submittedAt: post.updatedAt, review: reviews.find(review => review.postId === post.id) ?? null,
      media: media.filter(item => item.postId === post.id).map(({ id, mimeType }) => ({ id, mimeType })),
      targets: scoped, canReconcile: !human.delegation && access.role === 'admin',
      canManage,
      canReschedule: canManage && allVisible && (post.status === 'pending_approval' || (post.status === 'scheduled' && !needsReview(access))),
      canReview: !human.delegation && allVisible && post.status === 'pending_approval' && ['admin', 'supervisor'].includes(access.role),
    }];
  });
  return { posts: visible, pagination: { next_cursor: nextCursor, has_more: hasMore } };
}

export async function reconcileTarget(db: Database, human: Human, postId: string, targetId: string, result: z.infer<typeof reconcileInput>) {
  onlyHuman(human);
  return db.transaction(async tx => {
    const [post] = await tx.select().from(posts).where(eq(posts.id, postId));
    if (!post) throw new AppError(404, 'Publication not found.');
    const space = await mutableWorkspace(tx, human, post.workspaceId, 'manage');
    if (space.organizationId !== post.organizationId) throw new AppError(404, 'Publication not found.');
    const delivered = result.outcome === 'published';
    const now = new Date();
    const [target] = await tx.update(postTargets).set({
      status: delivered ? 'published' : 'failed', failure: delivered ? null : 'provider_verified_absent', updatedAt: now,
      externalId: delivered ? result.externalId : null, publishedAt: delivered ? now : null,
    }).where(and(eq(postTargets.postId, post.id), eq(postTargets.id, targetId), eq(postTargets.status, 'outcome_unknown'),
      or(isNull(postTargets.failure), notInArray(postTargets.failure, ['provider_processing', 'provider_inbox_delivered']))))
      .returning({ id: postTargets.id, accountId: postTargets.accountId });
    if (!target) throw new AppError(409, 'This destination does not have an uncertain outcome.');
    await reconcileCredits(tx, space.organizationId, target.id, 'publish', delivered);
    await tx.insert(auditLogs).values({ organizationId: space.organizationId, actorId: human.id, action: 'post.target.reconciled',
      subjectId: targetId, data: { postId, outcome: result.outcome, reason: result.reason } });
    const status = await syncPostState(tx, post);
    await publishEvent(tx, post, 'post.target.changed', { targetId, accountId: target.accountId, status: delivered ? 'published' : 'failed' });
    return { id: post.id, status };
  });
}

export type PublishPost = Post;
