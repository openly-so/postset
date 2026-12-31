import { notifyReconnect } from '../application/notifications.ts';
import { and, asc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { posts, postTargets, publishAttempts, scheduledJobs, socialAccounts, users, workspaces } from '../database/schema.ts';
import { credentialFor, canAccessAccount, deliveryCredential, requirePublishingFormat, socialAccountById, type SocialServices } from '../application/social.ts';
import { capabilityFor, needsReview, principalForJob, requireScope } from '../application/access.ts';
import { AppError, workspaceAccess } from '../application/identity.ts';
import { MediaRejected, mediaForDestination, type MediaEngine, type MediaSource } from '../media/normalize.ts';
import type { Storage } from '../storage/index.ts';
import type { Preparation, PublishResult } from '../social/provider.ts';
import { getPostMedia } from './schedule.ts';
import { publishEvents, syncPostState } from './state.ts';
import { reconcileCredits, reserveCredits, settleCredits } from '../billing/usage.ts';
import { publicationCost } from '../billing/publication.ts';
import { providerMediaUrl } from '../media/provider-link.ts';
import { attachmentFormatFor } from '../contracts/publishing-formats.ts';
import { withDeliveryCache } from '../database/request-cache.ts';
import {
  finishPendingPublishDestinations, finishPublishDestination, markPublishConfirmed, markPublishTxDone, measurePublishStage,
  publishTimingTime, recordPublishStage, recordPublishWait, setPublishComplete, setPublishResult, withPublishDestination,
} from './timing.ts';

type Runtime = SocialServices & {
  storage: Storage; mediaEngine?: MediaEngine;
  publishingEnabled: (organizationId: string) => Promise<boolean>;
};
type Job = typeof scheduledJobs.$inferSelect;
type Result = PublishResult | { kind: 'failed'; reason: 'permission_revoked' | 'workspace_inactive' | 'publishing_disabled' | 'insufficient_credits' };

const leaseMs = 120000;
const dispatchWindow = 90000;
const maximumRetries = 5;
const pendingAtProvider = ['provider_processing', 'provider_inbox_delivered'];

async function lockedJob(tx: DatabaseTransaction, jobId: string) {
  const [row] = await tx.select({ workspace: workspaces, post: posts, job: scheduledJobs, target: postTargets })
    .from(scheduledJobs)
    .innerJoin(postTargets, eq(scheduledJobs.targetId, postTargets.id))
    .innerJoin(posts, eq(postTargets.postId, posts.id))
    .innerJoin(workspaces, eq(scheduledJobs.workspaceId, workspaces.id))
    .where(eq(scheduledJobs.id, jobId))
    .for('update', { of: [workspaces, posts, scheduledJobs] });
  return row;
}

type Locked = NonNullable<Awaited<ReturnType<typeof lockedJob>>>;

async function actorCanPublish(tx: DatabaseTransaction, locked: Locked, memoInTransaction = false) {
  const { post, workspace, target } = locked;
  if (workspace.status !== 'active') return 'workspace_inactive';
  const actor = post.submittedCredentialId
    ? await principalForJob(tx, post.submittedCredentialId, post.submittedFamilyId)
    : (await tx.select().from(users).where(eq(users.id, post.submittedBy ?? post.createdBy)))[0];
  if (!actor) return 'permission_revoked';
  try {
    requireScope(actor, post.immediate ? 'posts:publish' : 'posts:schedule');
    const access = await workspaceAccess(tx, actor, workspace.id, 'compose', { inTransaction: memoInTransaction });
    if (!canAccessAccount(access, target.accountId)) return 'permission_revoked';
    if (post.reviewedBy || needsReview(access)) {
      if (!post.reviewedBy) return 'permission_revoked';
      const [reviewer] = await tx.select().from(users).where(eq(users.id, post.reviewedBy));
      if (!reviewer) return 'permission_revoked';
      const approval = await workspaceAccess(tx, reviewer, workspace.id, 'approve', { inTransaction: memoInTransaction });
      if (!canAccessAccount(approval, target.accountId)) return 'permission_revoked';
    }
    return undefined;
  } catch (error) {
    if (error instanceof AppError) return 'permission_revoked';
    throw error;
  }
}

async function claim(db: Database, jobId: string, now: Date) {
  return db.transaction(async tx => {
    const locked = await lockedJob(tx, jobId);
    if (!locked || locked.job.status !== 'pending' || locked.job.dueAt > now ||
      !['scheduled', 'retrying'].includes(locked.target.status)) return;
    const lease = crypto.randomUUID();
    const [jobs] = await Promise.all([
      tx.update(scheduledJobs).set({
        status: 'running', lease, leaseUntil: new Date(now.getTime() + leaseMs),
        attempts: sql`${scheduledJobs.attempts} + 1`,
      }).where(eq(scheduledJobs.id, jobId)).returning(),
      tx.insert(publishAttempts).values({ id: lease, jobId, sequence: locked.job.attempts + 1, status: 'started' }),
      tx.update(postTargets).set({ status: 'publishing', updatedAt: now, failure: null }).where(eq(postTargets.id, locked.job.targetId)),
    ]);
    const [job] = jobs;
    await syncPostState(tx, locked.post);
    return { ...locked, job, lease };
  });
}

async function finish(tx: DatabaseTransaction, locked: Locked, result: Result, now: Date) {
  const { job, post, target } = locked;
  const retry = result.kind === 'retry' && job.retryCount < maximumRetries;
  const failure = result.kind === 'retry' && !retry && result.reason === 'provider_media_processing'
    ? 'provider_media_timeout' : 'reason' in result ? result.reason ?? null : null;
  const status = retry ? 'retrying' : (result.kind === 'retry' ? 'failed' : result.kind);
  const retryCount = job.retryCount + (retry ? 1 : 0);
  const delay = result.kind === 'retry' ? Math.max(result.after ?? 0, Math.min(300000, 5000 * 2 ** job.retryCount)) : 0;
  await tx.update(scheduledJobs).set({
    status: retry ? 'pending' : 'complete', lease: null, leaseUntil: null, retryCount,
    providerMediaId: retry ? result.providerMediaId ?? job.providerMediaId : null,
    ...(retry ? { dueAt: new Date(now.getTime() + delay), dispatchAfter: now } : {}),
    ...(result.kind === 'outcome_unknown' && result.externalId ? { dispatchAfter: new Date(now.getTime() + 30000) } : {}),
  }).where(eq(scheduledJobs.id, job.id));
  await tx.update(postTargets).set({
    status, failure, updatedAt: now,
    ...(result.kind === 'published' ? { externalId: result.externalId, publishedAt: now } : {}),
    ...(result.kind === 'outcome_unknown' && result.externalId ? { externalId: result.externalId } : {}),
  }).where(eq(postTargets.id, target.id));
  if (job.lease) {
    if (result.kind !== 'outcome_unknown') await settleCredits(tx, job.lease, result.kind === 'published');
    await tx.update(publishAttempts).set({
      status: retry ? 'retry' : (result.kind === 'retry' ? 'failed' : result.kind), failure, finishedAt: now,
    }).where(eq(publishAttempts.id, job.lease));
  }
  if (failure === 'reauthorization_required') {
    await tx.update(socialAccounts).set({
      status: 'reauthorization_required', credentials: null, refreshClaim: null, refreshUntil: null, updatedAt: now,
    }).where(and(
      eq(socialAccounts.id, target.accountId), eq(socialAccounts.generation, target.accountGeneration),
      eq(socialAccounts.status, 'connected'),
    ));
    await notifyReconnect(tx, target.accountId);
  }
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const aggregate = await syncPostState(tx, post, (type, payload) => events.push({ type, payload }));
  events.push({ type: 'post.target.changed', payload: { targetId: target.id, accountId: target.accountId, status, failure } });
  if (aggregate === 'published' || aggregate === 'failed') {
    events.push({ type: aggregate === 'published' ? 'post.published' : 'post.failed', payload: { status: aggregate } });
  }
  await publishEvents(tx, post, events);
}

async function finishClaim(db: Database, job: Job, result: Result) {
  const persistenceStart = publishTimingTime();
  let settled = false;
  try {
    await db.transaction(async tx => {
      const locked = await lockedJob(tx, job.id);
      if (!locked) return;
      const active = locked.job.status === 'running' && locked.job.lease === job.lease;
      // Recovery clears the lease. Only the same attempt can settle an unresolved send.
      const recovered = locked.job.status === 'complete' && locked.target.status === 'outcome_unknown' &&
        locked.job.attempts === job.attempts && (result.kind === 'published' || result.kind === 'failed');
      if (!active && !recovered) return;
      await finish(tx, { ...locked, job: { ...locked.job, lease: job.lease } }, result, new Date());
      settled = true;
    });
    if (settled) {
      markPublishTxDone(job.id);
      setPublishResult(job.id, result.kind, 'reason' in result ? result.reason : undefined);
      setPublishComplete(job.id, true);
    }
  } finally {
    recordPublishStage(job.id, 'persistence', persistenceStart, publishTimingTime());
  }
}

export async function recoverPublishing(db: Database, now = new Date()) {
  const expired = await db.select({ id: scheduledJobs.id }).from(scheduledJobs)
    .where(and(eq(scheduledJobs.status, 'running'), lte(scheduledJobs.leaseUntil, now)))
    .orderBy(asc(scheduledJobs.leaseUntil)).limit(50);
  for (const { id } of expired) {
    await db.transaction(async tx => {
      const locked = await lockedJob(tx, id);
      if (!locked || locked.job.status !== 'running' || !locked.job.lease || !locked.job.leaseUntil || locked.job.leaseUntil > now) return;
      const [attempt] = await tx.select({ status: publishAttempts.status }).from(publishAttempts)
        .where(eq(publishAttempts.id, locked.job.lease));
      const wasSent = attempt?.status !== 'started';
      await finish(tx, locked, wasSent ? { kind: 'outcome_unknown' } : { kind: 'retry', reason: 'provider_unavailable' }, now);
    });
  }
}

/** Claim delivery reservations before notifying transport. Expired reservations are redispatched. */
export async function dispatchPublishing(db: Database, send: (jobId: string, job: { createdAt: Date }) => Promise<unknown>, now = new Date()) {
  await recoverPublishing(db, now);
  const due = await db.transaction(async tx => {
    const rows = await tx.select({ id: scheduledJobs.id, createdAt: scheduledJobs.createdAt }).from(scheduledJobs)
      .where(and(eq(scheduledJobs.status, 'pending'), lte(scheduledJobs.dueAt, now), lte(scheduledJobs.dispatchAfter, now)))
      .orderBy(asc(scheduledJobs.dueAt)).limit(35).for('update', { skipLocked: true });
    if (rows.length) await tx.update(scheduledJobs).set({ dispatchAfter: new Date(now.getTime() + dispatchWindow) })
      .where(inArray(scheduledJobs.id, rows.map(row => row.id)));
    return rows;
  });
  const results = await Promise.allSettled(due.map(job => send(job.id, { createdAt: job.createdAt })));
  return { sent: results.filter(result => result.status === 'fulfilled').length, remaining: results.filter(result => result.status === 'rejected').length };
}

const directWindow = 15000;

function failureCode(error: unknown): string | undefined {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code)) return code;
  return error instanceof Error && error.cause ? failureCode(error.cause) : undefined;
}

/** Jobs that were just created without video are delivered in the request that created them. */
export function deliversDirectly(job: { createdAt: Date; hasVideo: boolean }, now: Date) {
  return !job.hasVideo && now.getTime() - job.createdAt.getTime() <= directWindow;
}

export async function hasVideo(db: Database, jobId: string) {
  const [refs] = await db.select({ postId: postTargets.postId, includeMedia: postTargets.includeMedia }).from(scheduledJobs)
    .innerJoin(postTargets, eq(scheduledJobs.targetId, postTargets.id)).where(eq(scheduledJobs.id, jobId));
  if (!refs?.includeMedia) return false;
  return (await getPostMedia(db, refs.postId)).some(asset => asset.mimeType.startsWith('video/'));
}

/**
 * Deliver fresh text and image jobs directly and hand everything else to the queue.
 * A failed direct delivery falls back to the queue, where claiming is idempotent.
 */
export function dispatchImmediate(
  db: Database, runtimeFor: (jobId: string) => Runtime, send: (jobId: string) => Promise<unknown>, afterClaim?: () => Promise<void>,
  known?: { ids: string[]; createdAt: Date; hasVideo: boolean }, onDirect?: (directIds: string[]) => void,
) {
  return withDeliveryCache(() => dispatchImmediateRun(db, runtimeFor, send, afterClaim, known, onDirect));
}

async function dispatchImmediateRun(
  db: Database, runtimeFor: (jobId: string) => Runtime, send: (jobId: string) => Promise<unknown>, afterClaim?: () => Promise<void>,
  known?: { ids: string[]; createdAt: Date; hasVideo: boolean }, onDirect?: (directIds: string[]) => void,
) {
  const now = new Date();
  const direct: string[] = [];
  let queued = 0;
  if (known) {
    for (const jobId of known.ids) {
      if (deliversDirectly({ createdAt: known.createdAt, hasVideo: known.hasVideo }, now)) {
        direct.push(jobId);
      } else {
        await send(jobId);
        queued++;
      }
    }
  } else {
    const result = await dispatchPublishing(db, async (jobId, job) => {
      try {
        if (deliversDirectly({ createdAt: job.createdAt, hasVideo: false }, now) &&
          deliversDirectly({ createdAt: job.createdAt, hasVideo: await hasVideo(db, jobId) }, now)) {
          direct.push(jobId);
          return;
        }
      } catch {
        // Fall through to the queue when the media lookup fails.
      }
      await send(jobId);
    }, now);
    queued = result.sent - direct.length;
  }
  if (onDirect) {
    try {
      onDirect([...direct]);
    } catch (error) {
      console.error('Postset direct dispatch callback failed', { code: failureCode(error) });
    }
  }
  const fanout = afterClaim ? (async () => {
    const fanoutStart = publishTimingTime();
    try {
      await afterClaim();
    } catch {
      console.error('Postset claim fanout failed');
    } finally {
      const fanoutEnd = publishTimingTime();
      for (const jobId of direct) recordPublishStage(jobId, 'fanout', fanoutStart, fanoutEnd);
    }
  })().catch(error => {
    try {
      console.error('Postset claim fanout failed', { code: failureCode(error) });
    } catch {
      // Fanout logging must never reject dispatch.
    }
  }) : undefined;
  await Promise.allSettled(direct.map(async jobId => {
    try {
      await deliverPublication(db, jobId, runtimeFor(jobId));
    } catch (error) {
      console.error('Postset direct delivery failed', { code: failureCode(error) });
      setPublishResult(jobId, 'error');
      await send(jobId);
      setPublishResult(jobId, 'queued');
    } finally {
      finishPublishDestination(jobId);
    }
  }));
  if (fanout) await fanout;
  finishPendingPublishDestinations('queued');
  return { direct: direct.length, queued };
}

export async function checkProviderPublications(db: Database, runtime: SocialServices, now = new Date()) {
  const pending = await db.transaction(async tx => {
    const jobs = await tx.select({ job: scheduledJobs, target: postTargets, account: socialAccounts }).from(scheduledJobs)
      .innerJoin(postTargets, eq(postTargets.id, scheduledJobs.targetId))
      .innerJoin(socialAccounts, eq(socialAccounts.id, postTargets.accountId))
      .where(and(eq(scheduledJobs.status, 'complete'), lte(scheduledJobs.dispatchAfter, now), eq(postTargets.status, 'outcome_unknown'),
        isNotNull(postTargets.externalId), inArray(postTargets.failure, pendingAtProvider)))
      .orderBy(asc(scheduledJobs.dispatchAfter)).limit(6).for('update', { of: scheduledJobs, skipLocked: true });
    if (jobs.length) await tx.update(scheduledJobs).set({ dispatchAfter: new Date(now.getTime() + 5 * 60000) })
      .where(inArray(scheduledJobs.id, jobs.map(row => row.job.id)));
    return jobs;
  });
  for (const { job, target, account } of pending) {
    let result: Result = { kind: 'outcome_unknown' };
    const adapter = runtime.adapters[account.provider];
    const client = runtime.config.social[account.provider];
    if (adapter?.status && client && target.externalId && target.accountGeneration === account.generation &&
      now.getTime() - target.updatedAt.getTime() < 7 * 86400000) {
      const credential = await credentialFor(db, account, adapter, client, runtime.vault);
      if (credential.kind === 'wait') continue;
      if (credential.kind === 'ready') result = await adapter.status(credential.credential, target.externalId);
    }
    if (result.kind === 'retry') continue;
    if (result.kind === 'outcome_unknown' && result.reason === target.failure) continue;
    await db.transaction(async tx => {
      const locked = await lockedJob(tx, job.id);
      if (!locked || locked.target.status !== 'outcome_unknown' || locked.target.failure !== target.failure ||
        locked.target.externalId !== target.externalId) return;
      // Only a definitive provider report can settle a held publication credit.
      if (result.kind === 'failed' && result.reason !== 'provider_rejected') result = { kind: 'outcome_unknown' };
      const final = result.kind === 'published' || result.kind === 'failed';
      await finish(tx, locked, result, new Date());
      if (final) {
        await reconcileCredits(tx, locked.post.organizationId, target.id, 'publish', result.kind === 'published');
        await tx.update(publishAttempts).set({ status: result.kind, finishedAt: new Date() })
          .where(and(eq(publishAttempts.jobId, job.id), eq(publishAttempts.sequence, job.attempts)));
      }
    });
  }
}

export function deliverPublication(db: Database, jobId: string, runtime: Runtime) {
  return withDeliveryCache(() => deliverPublicationRun(db, jobId, runtime));
}

async function deliverPublicationRun(db: Database, jobId: string, runtime: Runtime) {
  const claimStart = publishTimingTime();
  recordPublishWait(jobId, claimStart);
  const claimed = await claim(db, jobId, new Date());
  recordPublishStage(jobId, 'claim', claimStart, publishTimingTime());
  if (!claimed) {
    setPublishResult(jobId, 'skipped');
    finishPublishDestination(jobId);
    return;
  }
  const accessStart = publishTimingTime();
  const [enabled, access] = await Promise.all([
    runtime.publishingEnabled(claimed.post.organizationId),
    (async (): Promise<{ permission: 'workspace_inactive' | 'permission_revoked' | undefined; account?: typeof socialAccounts.$inferSelect }> => {
      const permission = await db.transaction(tx => actorCanPublish(tx, claimed, true));
      if (permission) return { permission };
      return { permission, account: await socialAccountById(db, claimed.target.accountId) };
    })(),
  ]);
  recordPublishStage(jobId, 'access', accessStart, publishTimingTime());
  if (!enabled) {
    await finishClaim(db, claimed.job, { kind: 'failed', reason: 'publishing_disabled' });
    return;
  }
  if (access.permission) {
    await finishClaim(db, claimed.job, { kind: 'failed', reason: access.permission });
    return;
  }
  const account = access.account;
  const adapter = account && runtime.adapters[account.provider];
  const client = account && runtime.config.social[account.provider];
  if (!account || !client || !adapter || account.generation !== claimed.target.accountGeneration) {
    // The failed target can be retried explicitly against a newly connected account.
    await finishClaim(db, claimed.job, { kind: 'failed', reason: 'reauthorization_required' });
    return;
  }
  if (['google_business', 'tiktok'].includes(account.provider) && claimed.post.submittedCredentialId) {
    await finishClaim(db, claimed.job, { kind: 'failed', reason: 'permission_revoked' });
    return;
  }
  const policy = runtime.config.policy;
  const cost = publicationCost(policy?.costs, account.provider, claimed.target.body);
  if (runtime.config.mode === 'cloud' && cost === undefined) {
    await finishClaim(db, claimed.job, { kind: 'failed', reason: 'publishing_disabled' });
    return;
  }
  // X may refresh OAuth or upload images before sending. Hold the link price first.
  const reserveFirst = account.provider === 'x' && cost !== policy?.costs.x?.publish;
  const authorize = (phase: 'prepare' | 'send') => {
    const reservationStart = publishTimingTime();
    let settled: Result | undefined;
    return db.transaction(async tx => {
      const locked = await lockedJob(tx, jobId);
      const now = new Date();
      if (!locked || locked.job.lease !== claimed.lease || !locked.job.leaseUntil || locked.job.leaseUntil <= now) return false;
      const [denied, current] = await Promise.all([
        actorCanPublish(tx, locked, true),
        socialAccountById(tx, account.id, { inTransaction: true }),
      ]);
      if (denied) {
        settled = { kind: 'failed', reason: denied };
        await finish(tx, locked, settled, now);
        return false;
      }
      if (!current || current.generation !== account.generation || current.status !== 'connected') {
        settled = { kind: 'failed', reason: 'reauthorization_required' };
        await finish(tx, locked, settled, now);
        return false;
      }
      if ((phase === 'prepare' || !reserveFirst) && policy && cost && !await reserveCredits(tx, {
        id: claimed.lease, subjectId: locked.target.id, organizationId: locked.workspace.organizationId,
        operation: 'publish', provider: account.provider, policy: policy.version, cost,
      })) {
        settled = { kind: 'failed', reason: 'insufficient_credits' };
        await finish(tx, locked, settled, now);
        return false;
      }
      if (phase === 'prepare') return true;
      // From this point recovery must assume the provider may have performed the publish.
      await Promise.all([
        tx.update(scheduledJobs).set({ leaseUntil: new Date(Date.now() + leaseMs) }).where(eq(scheduledJobs.id, jobId)),
        tx.update(publishAttempts).set({ status: 'request_sent' }).where(eq(publishAttempts.id, claimed.lease)),
      ]);
      return true;
    }).then(ok => {
      const end = publishTimingTime();
      recordPublishStage(jobId, 'reservation', reservationStart, end);
      if (settled) {
        recordPublishStage(jobId, 'persistence', reservationStart, end);
        setPublishResult(jobId, settled.kind, 'reason' in settled ? settled.reason : undefined);
        setPublishComplete(jobId, true);
        markPublishTxDone(jobId);
      }
      return ok;
    }, error => {
      recordPublishStage(jobId, 'reservation', reservationStart, publishTimingTime());
      throw error;
    });
  };
  if (reserveFirst && !await authorize('prepare')) return;
  const credentialStart = publishTimingTime();
  const token = await (account.provider === 'x'
    ? deliveryCredential(db, account, adapter, client, runtime.vault)
    : credentialFor(db, account, adapter, client, runtime.vault));
  recordPublishStage(jobId, 'credential', credentialStart, publishTimingTime());
  if (token.kind !== 'ready') {
    await finishClaim(db, claimed.job, token.kind === 'wait'
      ? { kind: 'retry', reason: 'provider_unavailable' } : { kind: 'failed', reason: 'reauthorization_required' });
    return;
  }
  const prepare = async (): Promise<{ prepared: Preparation } | { failure: Result }> => {
    const media = claimed.target.includeMedia ? await getPostMedia(db, claimed.post.id) : [];
    if (media.some(asset => asset.status !== 'ready')) {
      return { failure: { kind: 'failed', reason: 'media_unavailable' } };
    }
    const youtube = claimed.target.youtube ?? undefined;
    const tiktok = claimed.target.tiktok ?? undefined;
    const attachmentFormat = attachmentFormatFor(account.provider, media);
    const format = capabilityFor(() => {
      requirePublishingFormat(attachmentFormat, media.length, token.credential.scopes, client, runtime.config, !!runtime.mediaEngine);
    });
    if (!format.allowed) {
      const reason = format.code === 'provider_permission_required' ? 'reauthorization_required' : 'media_unavailable';
      return { failure: { kind: 'failed', reason } };
    }
    if (attachmentFormat && adapter.validate(claimed.target.body, media, token.credential.scopes, youtube, tiktok, client)) {
      return { failure: { kind: 'failed', reason: 'media_unavailable' } };
    }
    let sources: MediaSource[];
    try {
      sources = await mediaForDestination(db, runtime.storage, account.provider, media, runtime.mediaEngine);
      if (adapter.providerDownloads) {
        for (const [index, source] of sources.entries()) source.publicUrl = await providerMediaUrl(
          runtime.config.appUrl, runtime.vault, claimed.target.id, media[index].id, claimed.lease, account.provider === 'tiktok',
        );
      }
    } catch (error) {
      return { failure: { kind: error instanceof MediaRejected ? 'failed' : 'retry', reason: 'media_unavailable' } };
    }
    if ((youtube && youtube.visibility !== 'private' && !client.allowPublicVideo) ||
        adapter.validate(claimed.target.body, sources, token.credential.scopes, youtube, tiktok, client)) {
      return { failure: { kind: 'failed', reason: 'media_unavailable' } };
    }
    return { prepared: await withPublishDestination(jobId, () => adapter.prepare({
      externalId: account.externalId, credential: token.credential, body: claimed.target.body,
      media: sources, youtube, tiktok, client, providerMediaId: claimed.job.providerMediaId ?? undefined,
      accountId: account.id, accountGeneration: account.generation, attempt: claimed.job.attempts,
    })) };
  };
  const preparationStart = publishTimingTime();
  let preparation: { prepared: Preparation } | { failure: Result };
  try {
    preparation = await prepare();
  } finally {
    recordPublishStage(jobId, 'preparation', preparationStart, publishTimingTime());
  }
  if ('failure' in preparation) {
    await finishClaim(db, claimed.job, preparation.failure);
    return;
  }
  const prepared = preparation.prepared;
  if (!('request' in prepared)) {
    await finishClaim(db, claimed.job, prepared);
    return;
  }
  if (!await authorize('send')) return;
  const result = await measurePublishStage(jobId, 'send', () => withPublishDestination(jobId, () => prepared.request()));
  if (result.kind === 'published') markPublishConfirmed(jobId);
  await finishClaim(db, claimed.job, result);
}
