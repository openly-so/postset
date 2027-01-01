import { draftViews } from '../application/drafts.ts';
import { writeOnce, type Idempotency } from '../application/idempotency.ts';
import type { Vault } from '../auth/secrets.ts';
import { Temporal } from '@js-temporal/polyfill';
import { expectedMedia } from '../media/normalize.ts';
import { reconcileCredits } from '../billing/usage.ts';
import { publicationCost } from '../billing/publication.ts';
import { and, asc, desc, eq, exists, gte, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { approvalInput, publicationPageInput, publishPostInput, reconcileInput, scheduleInput } from '../contracts/publishing.ts';
import { AppError, listWorkspaces, mutableWorkspace, requireWorkspaceOperation, workspaceAccess, type Human, type WorkspaceAccess } from '../application/identity.ts';
import { capabilityFor, needsReview, onlyHuman, requireCapability, requireDirectPublication, requireScheduleScope, requireScope } from '../application/access.ts';
import { accountVisible, canAccessAccount, requirePublishingAccount, requirePublishingFormat, type SocialServices } from '../application/social.ts';
import type { Capability } from '../contracts/capabilities.ts';
import { attachmentFormatFor, attachmentFormats, attachmentIssue } from '../contracts/publishing-formats.ts';
import { publishingAvailability } from '../application/workspace-capabilities.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { accessCredentials, auditLogs, mediaAssets, posts, postApprovals, postMedia, postTargets, publishAttempts, scheduledJobs, socialAccounts, users } from '../database/schema.ts';
import { derivedStatus, publishEvent, syncPostState } from './state.ts';
import { remember } from '../database/request-cache.ts';
import { publishTimingTime, registerPublishDestination } from './timing.ts';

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

export async function scheduledPost(db: DatabaseTransaction, human: Human, postId: string, operation: 'compose' | 'approve', workspaceId?: string) {
  const [entry] = await db.select({ workspaceId: posts.workspaceId }).from(posts).where(eq(posts.id, postId));
  if (!entry || (workspaceId && entry.workspaceId !== workspaceId)) throw new AppError(404, 'Post not found', 'not_found');
  const workspace = await mutableWorkspace(db, human, entry.workspaceId, operation);
  const [post] = await db.select().from(posts).where(and(eq(posts.id, postId), eq(posts.organizationId, workspace.organizationId))).for('update');
  if (!post) throw new AppError(404, 'Post not found');
  return { post, workspace };
}

export async function getPostMedia(db: Database | DatabaseTransaction, postId: string) {
  const rows = await db.select({ asset: mediaAssets, alt: postMedia.altText }).from(postMedia).innerJoin(mediaAssets, and(
    eq(postMedia.mediaId, mediaAssets.id), eq(postMedia.workspaceId, mediaAssets.workspaceId),
    eq(postMedia.organizationId, mediaAssets.organizationId),
  )).where(eq(postMedia.postId, postId)).orderBy(postMedia.position);
  return rows.map(({ asset, alt }) => ({ ...asset, alt }));
}

async function enqueue(db: DatabaseTransaction, targets: Pick<Target, 'id' | 'workspaceId' | 'organizationId'>[], dueAt: Date) {
  if (!targets.length) throw new AppError(409, 'This post has no destinations.');
  return db.insert(scheduledJobs).values(targets.map(target => ({
    targetId: target.id, workspaceId: target.workspaceId, organizationId: target.organizationId, dueAt,
  }))).returning({ id: scheduledJobs.id, targetId: scheduledJobs.targetId });
}

type PublicationRequest = { workspaceId?: string; availability: Capability };

export function publishPost(db: Database, human: Human, postId: string, input: z.infer<typeof publishPostInput>,
  services: SocialServices, idempotency: Idempotency, options: PublicationRequest) {
  return schedulePost(db, human, postId, { ...input, when: { type: 'now' } }, services, idempotency,
    { ...options, direct: true });
}

export async function schedulePost(db: Database, human: Human, postId: string, request: z.infer<typeof scheduleInput>,
  services: SocialServices, idempotency?: Idempotency, options?: PublicationRequest & { direct?: boolean }) {
  const validationStart = publishTimingTime();
  requireScheduleScope(human, request.when.type === 'now');
  let created: {
    accounts: (typeof socialAccounts.$inferSelect)[]; preuploadAccounts: (typeof socialAccounts.$inferSelect)[];
    media: Awaited<ReturnType<typeof getPostMedia>>; jobs: { id: string; targetId: string }[]; createdAt: Date; hasVideo: boolean;
    targets: { id: string; accountId: string; includeMedia: boolean }[];
  } | undefined;
  let validationEnd: number | undefined;
  let writeStart: number | undefined;
  const result = await db.transaction(async tx => {
    const { workspace, post } = await scheduledPost(tx, human, postId, 'compose', options?.workspaceId);
    if (options?.direct) requireDirectPublication(workspace);
    if (options) requireCapability(options.availability);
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
        const { account, adapter, client } = requirePublishingAccount(accounts.find(row => row.id === target.accountId), human, services);
        const body = (target.body ?? post.body).trim();
        const attachments = target.includeMedia ? media : [];
        requirePublishingFormat(attachmentFormatFor(account.provider, attachments), attachments.length, account.scopes, client, services.config, !!services.canNormalize);
        if (target.tiktok && account.provider !== 'tiktok') throw new AppError(400, 'TikTok settings apply only to TikTok.');
        if (target.includeMedia && media.length && adapter.providerDownloads && !services.config.appUrl.startsWith('https://')) {
          throw new AppError(409, 'This destination needs an HTTPS Postset origin to retrieve media.');
        }
        if (target.youtube && account.provider !== 'youtube') throw new AppError(400, 'Video settings apply only to YouTube.');
        if (target.youtube && target.youtube.visibility !== 'private' && !client.allowPublicVideo) {
          throw new AppError(409, 'This Google project is configured for private video uploads.');
        }
        const invalid = adapter.validate(body, expectedMedia(account.provider, attachments, !!services.canNormalize),
          account.scopes, target.youtube, target.tiktok, client);
        if (invalid) throw new AppError(400, invalid, 'invalid_destination');
        return {
          postId, accountId: account.id, workspaceId: post.workspaceId, organizationId: post.organizationId,
          body, includeMedia: target.includeMedia, status, accountGeneration: account.generation, youtube: target.youtube, tiktok: target.tiktok,
        };
      });
      validationEnd = publishTimingTime();
      writeStart = validationEnd;
      const updated = await tx.update(posts).set({
        status, scheduledAt: dueAt, immediate, submittedBy: human.id, reviewedBy: null,
        submittedCredentialId: human.delegation?.id ?? null, submittedFamilyId: human.delegation?.familyId ?? null,
        revision: post.revision + 1, updatedAt: now,
      }).where(eq(posts.id, postId)).returning({ id: posts.id, status: posts.status, scheduledAt: posts.scheduledAt });
      const targets = await tx.insert(postTargets).values(inputs).returning();
      const jobs = review ? [] : await enqueue(tx, targets, dueAt);
      const hasVideo = media.some(asset => asset.mimeType.startsWith('video/'));
      const costs = services.config.policy?.costs;
      const preuploadAccounts = request.when.type === 'now' && !review && media.length && !hasVideo
        ? accounts.filter(account => (account.provider === 'bluesky' || account.provider === 'x') &&
          inputs.some(input => input.accountId === account.id && input.includeMedia &&
            (account.provider !== 'x' || publicationCost(costs, 'x', input.body) === costs?.x?.publish)))
        : [];
      created = { accounts, preuploadAccounts, media, jobs, createdAt: now, hasVideo,
        targets: targets.map(({ id, accountId, includeMedia }) => ({ id, accountId, includeMedia })) };
      if (human.delegation) await tx.insert(auditLogs).values({
        organizationId: workspace.organizationId, actorId: human.id, credentialId: human.delegation.id,
        action: 'post.scheduled', subjectId: post.id,
      });
      await publishEvent(tx, post, review ? 'post.approval_requested' : 'post.scheduled', { status, scheduledAt: dueAt.toISOString() });
      return updated[0];
    });
  });
  const writeEnd = publishTimingTime();
  if (created) {
    if (request.when.type === 'now' && created.jobs.length) {
      for (const job of created.jobs) {
        const target = created.targets.find(item => item.id === job.targetId);
        const account = target && created.accounts.find(item => item.id === target.accountId);
        if (!target || !account) continue;
        registerPublishDestination(job.id, { accountId: account.id, provider: account.provider,
          media: target.includeMedia ? created.media : [] }, {
          validation: [validationStart, validationEnd], write: [writeStart, writeEnd],
        });
      }
    }
    for (const account of created.accounts) remember(`social-account:${account.id}`, account);
    remember('scheduled-jobs', { ids: created.jobs.map(job => job.id), createdAt: created.createdAt, hasVideo: created.hasVideo });
    if (created.jobs.length && !created.hasVideo && created.preuploadAccounts.length) {
      remember('direct-publish', { accounts: created.preuploadAccounts, media: created.media, jobId: created.jobs[0].id });
    }
  }
  return result;
}

type Destination = Pick<Target, 'id' | 'accountId' | 'status'>;

function requireEveryDestination(workspace: WorkspaceAccess, targets: Pick<Target, 'accountId'>[]) {
  if (targets.some(target => !canAccessAccount(workspace, target.accountId))) {
    throw new AppError(403, 'You need access to every destination for this action.', 'account_scope_required');
  }
}

function requireAwaitingReview(post: Post) {
  if (post.status !== 'pending_approval' || !post.scheduledAt) {
    throw new AppError(409, 'This post is not awaiting approval.', 'invalid_post_state');
  }
  return post.scheduledAt;
}

function requireApprovalTime(post: Post, time: Date, now: Date) {
  if (!post.immediate && time <= now) {
    throw new AppError(409, 'The planned time has passed. Request changes so the editor can set a new time.', 'schedule_elapsed');
  }
}

function requireOwnSubmission(workspace: WorkspaceAccess, post: Post, human: Human) {
  if (workspace.role === 'editor' && !submittedBy(post, human)) {
    throw new AppError(403, 'Only the submitter or a reviewer can do this.', 'insufficient_role');
  }
}

function requireReschedulable(post: Post) {
  if (post.status !== 'scheduled' && post.status !== 'pending_approval') {
    throw new AppError(409, 'This publication can no longer be rescheduled.', 'invalid_post_state');
  }
}

function requireReschedule(post: Post, workspace: WorkspaceAccess, human: Human) {
  requireOwnSubmission(workspace, post, human);
  if (post.status === 'scheduled' && needsReview(workspace)) {
    throw new AppError(403, 'Ask a reviewer to reschedule this publication.', 'approval_required');
  }
}

function requireFailedTarget(target: Destination) {
  if (target.status !== 'failed') throw new AppError(409, 'Only a confirmed failure can be retried.', 'retry_unavailable');
}

function requireRetry(post: Post, workspace: WorkspaceAccess, human: Human) {
  requireOwnSubmission(workspace, post, human);
  if (needsReview(workspace)) throw new AppError(403, 'Ask a reviewer to retry this destination.', 'approval_required');
}

function requireRetryConnection(target: Pick<Target, 'accountGeneration'>, account: Pick<typeof socialAccounts.$inferSelect, 'provider' | 'generation'>) {
  if (account.provider === 'tiktok' && account.generation !== target.accountGeneration) {
    throw new AppError(409, 'Create a new post to confirm sharing with the reconnected TikTok account.', 'account_unavailable');
  }
}

async function cancelableJobs(db: Database | DatabaseTransaction, targets: Destination[]) {
  const preparing = targets.filter(target => target.status === 'publishing');
  return preparing.length ? db.select({ targetId: scheduledJobs.targetId, attemptId: publishAttempts.id })
    .from(scheduledJobs).innerJoin(publishAttempts, eq(publishAttempts.id, scheduledJobs.lease))
    .where(and(inArray(scheduledJobs.targetId, preparing.map(target => target.id)),
      eq(scheduledJobs.status, 'running'), eq(publishAttempts.status, 'started'))) : [];
}

function cancelableDestinations<T extends Destination>(targets: T[], safeJobs: { targetId: string }[]) {
  const open = targets.filter(target => ['scheduled', 'retrying', 'pending_approval'].includes(target.status) ||
    safeJobs.some(job => job.targetId === target.id));
  if (!open.length) throw new AppError(409, 'This post has no pending destinations to cancel.', 'invalid_post_state');
  return open;
}

const providerManaged = ['provider_processing', 'provider_inbox_delivered'];

export async function reviewPost(db: Database, human: Human, postId: string, input: z.infer<typeof approvalInput>, services: SocialServices, idempotency?: Idempotency) {
  requireScope(human, 'posts:schedule');
  return db.transaction(async tx => {
    const { post, workspace } = await scheduledPost(tx, human, postId, 'approve');
    if (human.delegation && post.submittedCredentialId === human.delegation.id) {
      throw new AppError(403, 'An agent cannot review its own submission.', 'insufficient_role');
    }
    const targets = await tx.select().from(postTargets).where(eq(postTargets.postId, postId));
    requireEveryDestination(workspace, targets);
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/publications/${postId.toLowerCase()}/review`, idempotency, async () => {
      const time = requireAwaitingReview(post);
      const now = new Date();
      const accepted = input.decision === 'approve';
      if (accepted) {
        requireApprovalTime(post, time, now);
        const accountIds = targets.filter(target => target.includeMedia).map(target => target.accountId);
        if (accountIds.length) {
          const accounts = await tx.select().from(socialAccounts)
            .where(and(eq(socialAccounts.workspaceId, workspace.id), inArray(socialAccounts.id, accountIds)));
          const media = await getPostMedia(tx, post.id);
          for (const row of accounts) {
            const format = attachmentFormatFor(row.provider, media);
            if (!format || media.length < attachmentFormats[format].minimum) continue;
            const { account, client } = requirePublishingAccount(row, human, services);
            requirePublishingFormat(format, media.length, account.scopes, client, services.config, !!services.canNormalize);
            if (media.some(asset => asset.status !== 'ready')) throw new AppError(409, 'Wait for the attachments to finish uploading.');
            const reason = attachmentIssue(format, media);
            if (reason) throw new AppError(400, reason, 'invalid_destination');
          }
        }
      }
      const dueAt = post.immediate ? now : time;
      await tx.insert(postApprovals).values({
        postId, reviewerId: human.id, credentialId: human.delegation?.id ?? null, decision: input.decision, note: input.note,
      });
      await tx.insert(auditLogs).values({
        organizationId: workspace.organizationId, actorId: human.id, credentialId: human.delegation?.id ?? null,
        action: 'post.reviewed', subjectId: postId, data: { decision: input.decision },
      });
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

export async function cancelScheduledPost(db: Database, human: Human, postId: string, idempotency?: Idempotency, workspaceId?: string) {
  requireScope(human, 'posts:schedule');
  return db.transaction(async tx => {
    const { post, workspace } = await scheduledPost(tx, human, postId, 'compose', workspaceId);
    const targets = await tx.select().from(postTargets).where(eq(postTargets.postId, postId));
    requireEveryDestination(workspace, targets);
    requireOwnSubmission(workspace, post, human);
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/publications/${postId.toLowerCase()}/cancel`, idempotency, async () => {
      const safeJobs = await cancelableJobs(tx, targets);
      const open = cancelableDestinations(targets, safeJobs);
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
    requireReschedule(post, workspace, human);
    const targets = await tx.select({ accountId: postTargets.accountId, id: postTargets.id }).from(postTargets).where(eq(postTargets.postId, post.id));
    requireEveryDestination(workspace, targets);
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/publications/${postId.toLowerCase()}/reschedule`, idempotency, async () => {
      requireReschedulable(post);
      if (!targets.length) throw new AppError(403, 'This post has no destinations.', 'invalid_post_state');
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

export async function retryTarget(db: Database, human: Human, postId: string, targetId: string, services: SocialServices, idempotency?: Idempotency, options?: PublicationRequest) {
  requireScope(human, 'posts:publish');
  return db.transaction(async tx => {
    const { post, workspace } = await scheduledPost(tx, human, postId, 'compose', options?.workspaceId);
    const [target] = await tx.select().from(postTargets).where(and(eq(postTargets.id, targetId), eq(postTargets.postId, postId)));
    if (!target || !canAccessAccount(workspace, target.accountId)) throw new AppError(404, 'Destination not found');
    requireRetry(post, workspace, human);
    if (options) requireCapability(options.availability);
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/publications/${postId.toLowerCase()}/targets/${targetId.toLowerCase()}/retry`, idempotency, async () => {
      requireFailedTarget(target);
      const [connection] = await tx.select().from(socialAccounts).where(eq(socialAccounts.id, target.accountId));
      const { account, adapter, client } = requirePublishingAccount(connection, human, services);
      const media = target.includeMedia ? await getPostMedia(tx, postId) : [];
      requireRetryConnection(target, account);
      requirePublishingFormat(attachmentFormatFor(account.provider, media), media.length, account.scopes, client, services.config, !!services.canNormalize);
      const reason = adapter.validate(target.body, expectedMedia(account.provider, media, !!services.canNormalize), account.scopes,
        target.youtube ?? undefined, target.tiktok ?? undefined, client);
      if (reason) throw new AppError(400, reason);
      const [job] = await tx.update(scheduledJobs).set({ status: 'pending', dueAt: new Date(), dispatchAfter: new Date(), retryCount: 0, providerMediaId: null })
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
  range: z.infer<typeof publicationPageInput> = { limit: 50 },
  options?: { availability: Capability; services: SocialServices; postId?: string; includeDrafts?: boolean }) {
  requireScope(human, 'posts:read');
  const from = range.from && new Date(range.from);
  const to = range.to && new Date(range.to);
  if (from && to && from >= to) throw new AppError(400, 'The range must start before it ends.');
  const workspaces = workspaceId ? [await workspaceAccess(db, human, workspaceId)] : await listWorkspaces(db, human);
  const includeDrafts = options?.includeDrafts && !from && !to;
  const sortTime = includeDrafts ? sql`coalesce(${posts.scheduledAt}, ${posts.updatedAt})` : posts.scheduledAt;
  const context = JSON.stringify([options?.includeDrafts ? 'posts' : 'publications', human.id, human.delegation?.id, workspaceId, from, to,
    workspaces.map(space => [space.id, space.organizationId, space.accountScope?.toSorted()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);
  let anchor: z.infer<typeof publicationAnchor> | undefined;
  if (range.cursor) {
    try { anchor = publicationAnchor.parse(JSON.parse(await vault.open(range.cursor, context))); }
    catch { throw new AppError(400, 'Use a cursor from the same publication listing.', 'invalid_cursor'); }
  }
  const empty = { posts: [], ...(options?.includeDrafts ? { drafts: [] } : {}), pagination: { next_cursor: null, has_more: false } };
  if (!workspaces.length) return empty;
  const visibleDestination = db.select({ id: postTargets.id }).from(postTargets)
    .innerJoin(socialAccounts, eq(postTargets.accountId, socialAccounts.id))
    .where(and(eq(postTargets.postId, posts.id),
      or(...workspaces.map(space => and(eq(posts.workspaceId, space.id), eq(posts.organizationId, space.organizationId),
        space.accountScope === null ? undefined : inArray(postTargets.accountId, space.accountScope)))),
      human.delegation ? ne(socialAccounts.provider, 'google_business') : undefined));
  const rows = await db.select({ post: posts, anchorTime: sql<string>`${sortTime}::text` }).from(posts).where(and(
    inArray(posts.workspaceId, workspaces.map(space => space.id)), eq(posts.organizationId, workspaces[0].organizationId),
    or(includeDrafts ? eq(posts.status, 'draft') : undefined,
      and(ne(posts.status, 'draft'), isNotNull(posts.scheduledAt), exists(visibleDestination))),
    from ? gte(posts.scheduledAt, from) : undefined, to ? lt(posts.scheduledAt, to) : undefined,
    anchor ? sql`(${sortTime}, ${posts.id}) < (${anchor[0]}::timestamptz, ${anchor[1]}::uuid)` : undefined,
    options?.postId ? eq(posts.id, options.postId) : undefined,
  )).orderBy(desc(sortTime), desc(posts.id)).limit(range.limit + 1);
  if (!rows.length) return empty;
  const page = rows.slice(0, range.limit);
  const pagePosts = page.map(row => row.post);
  const visiblePosts = pagePosts.filter(post => post.status !== 'draft');
  const last = page.at(-1)!;
  const hasMore = rows.length > range.limit;
  const nextCursor = hasMore ? await vault.seal(JSON.stringify([last.anchorTime, last.post.id]), context) : null;
  const pagination = { next_cursor: nextCursor, has_more: hasMore };
  const availability = options?.availability ?? publishingAvailability(true, true);
  const draftPage = options?.includeDrafts
    ? { drafts: await draftViews(db, human, workspaces, pagePosts.filter(post => post.status === 'draft'), availability) }
    : {};
  if (!visiblePosts.length) return { posts: [], ...draftPage, pagination };
  const targets = await db.select({
    id: postTargets.id, postId: postTargets.postId, accountId: postTargets.accountId, provider: socialAccounts.provider,
    label: socialAccounts.label, username: socialAccounts.username, body: postTargets.body, status: postTargets.status,
    externalId: postTargets.externalId, failure: postTargets.failure,
    accountState: { id: socialAccounts.id, status: socialAccounts.status, provider: socialAccounts.provider,
      scopes: socialAccounts.scopes, generation: socialAccounts.generation },
    accountGeneration: postTargets.accountGeneration,
  }).from(postTargets).innerJoin(socialAccounts, eq(postTargets.accountId, socialAccounts.id))
    .where(inArray(postTargets.postId, visiblePosts.map(post => post.id)));
  const people = [...new Set(visiblePosts.flatMap(post => [post.createdBy, post.submittedBy ?? post.createdBy]))];
  const agents = [...new Set(visiblePosts.flatMap(post => post.submittedCredentialId ? [post.submittedCredentialId] : []))];
  const [names, agentNames, reviews] = await Promise.all([
    db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, people)),
    agents.length ? db.select({ id: accessCredentials.id, name: accessCredentials.name }).from(accessCredentials)
      .where(inArray(accessCredentials.id, agents)) : [],
    db.select({ postId: postApprovals.postId, decision: postApprovals.decision, note: postApprovals.note, createdAt: postApprovals.createdAt,
      reviewer: sql<string>`coalesce(${accessCredentials.name}, ${users.name})` }).from(postApprovals)
      .leftJoin(accessCredentials, eq(postApprovals.credentialId, accessCredentials.id))
      .leftJoin(users, eq(postApprovals.reviewerId, users.id))
      .where(inArray(postApprovals.postId, visiblePosts.map(post => post.id))).orderBy(desc(postApprovals.createdAt)),
  ]);
  const nameOf = (id: string) => names.find(person => person.id === id)?.name ?? '';
  const media = await db.select({ postId: postMedia.postId, id: mediaAssets.id, mimeType: mediaAssets.mimeType, alt: postMedia.altText }).from(postMedia)
    .innerJoin(mediaAssets, eq(postMedia.mediaId, mediaAssets.id)).where(inArray(postMedia.postId, visiblePosts.map(post => post.id)))
    .orderBy(asc(postMedia.position));
  const failed = targets.filter(target => target.status === 'failed').map(target => target.id);
  const [safeJobs, completed] = await Promise.all([
    cancelableJobs(db, targets),
    failed.length ? db.select({ id: scheduledJobs.targetId }).from(scheduledJobs)
      .where(and(inArray(scheduledJobs.targetId, failed), eq(scheduledJobs.status, 'complete'))) : [],
  ]);
  const retryable = new Set(completed.map(job => job.id));
  const now = new Date();
  const visible = visiblePosts.flatMap(post => {
    const access = workspaces.find(workspace => workspace.id === post.workspaceId)!;
    const destinations = targets.filter(target => target.postId === post.id);
    const scoped = destinations.filter(target => accountVisible(access, human, target.accountId, target.provider));
    if (!scoped.length) return [];
    function review(approve: boolean) {
      requireScope(human, 'posts:schedule');
      requireWorkspaceOperation(access, 'approve');
      if (human.delegation && post.submittedCredentialId === human.delegation.id) {
        throw new AppError(403, 'An agent cannot review its own submission.', 'insufficient_role');
      }
      const time = requireAwaitingReview(post);
      requireEveryDestination(access, destinations);
      if (approve) {
        requireApprovalTime(post, time, now);
        requireCapability(availability);
      }
    }
    const capabilities = {
      approve: capabilityFor(() => review(true)),
      requestChanges: capabilityFor(() => review(false)),
      cancel: capabilityFor(() => {
        requireScheduleScope(human, false);
        requireWorkspaceOperation(access, 'compose');
        requireEveryDestination(access, destinations);
        requireOwnSubmission(access, post, human);
        cancelableDestinations(destinations, safeJobs);
      }),
      reschedule: capabilityFor(() => {
        requireScheduleScope(human, false);
        requireWorkspaceOperation(access, 'compose');
        requireReschedulable(post);
        requireReschedule(post, access, human);
        requireEveryDestination(access, destinations);
      }),
    };
    const visibleTargets = scoped.map(({ accountState, accountGeneration, ...target }) => ({
      ...target,
      capabilities: {
        retry: capabilityFor(() => {
          requireScope(human, 'posts:publish');
          requireWorkspaceOperation(access, 'compose');
          requireFailedTarget(target);
          requireRetry(post, access, human);
          requireCapability(availability);
          if (options) requirePublishingAccount(accountState, human, options.services);
          requireRetryConnection({ accountGeneration }, accountState);
          if (!retryable.has(target.id)) throw new AppError(409, 'This destination cannot be retried yet.', 'retry_unavailable');
        }),
        reconcile: capabilityFor(() => {
          onlyHuman(human);
          requireWorkspaceOperation(access, 'manage');
          if (target.status !== 'outcome_unknown' || (target.failure && providerManaged.includes(target.failure))) {
            throw new AppError(409, 'This destination does not have an uncertain outcome to resolve manually.', 'invalid_post_state');
          }
        }),
      },
    }));
    return [{
      id: post.id, workspaceId: post.workspaceId, workspaceName: access.name, timezone: access.timezone,
      body: scoped.every(target => target.body === post.body.trim()) ? post.body : scoped[0].body,
      status: derivedStatus(scoped.map(target => target.status)), scheduledAt: post.scheduledAt, campaignId: post.campaignId,
      author: { id: post.submittedBy ?? post.createdBy, name: nameOf(post.submittedBy ?? post.createdBy),
        agent: agentNames.find(agent => agent.id === post.submittedCredentialId)?.name ?? null },
      submittedAt: post.updatedAt, review: reviews.find(review => review.postId === post.id) ?? null,
      media: media.filter(item => item.postId === post.id).map(({ id, mimeType, alt }) => ({ id, mimeType, alt })),
      targets: visibleTargets, capabilities,
      canReconcile: visibleTargets.some(target => target.capabilities.reconcile.allowed),
      canManage: capabilities.cancel.allowed || capabilities.reschedule.allowed || visibleTargets.some(target => target.capabilities.retry.allowed),
      canReschedule: capabilities.reschedule.allowed,
      canReview: capabilities.approve.allowed || capabilities.requestChanges.allowed,
    }];
  });
  return { posts: visible, ...draftPage, pagination };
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
      or(isNull(postTargets.failure), notInArray(postTargets.failure, providerManaged))))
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
