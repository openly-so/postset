import { notifyReconnect } from '../application/notifications.ts';
import { and, asc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { posts, postTargets, publishAttempts, scheduledJobs, socialAccounts, users, workspaces } from '../database/schema.ts';
import { credentialFor, canAccessAccount, requirePublishingFormat, type SocialServices } from '../application/social.ts';
import { capabilityFor, needsReview, principalForJob, requireScope } from '../application/access.ts';
import { AppError, workspaceAccess } from '../application/identity.ts';
import { MediaRejected, mediaForDestination, type MediaEngine, type MediaSource } from '../media/normalize.ts';
import type { Storage } from '../storage/index.ts';
import type { PublishResult } from '../social/provider.ts';
import { getPostMedia } from './schedule.ts';
import { publishEvent, syncPostState } from './state.ts';
import { reconcileCredits, reserveCredits, settleCredits } from '../billing/usage.ts';
import { providerMediaUrl } from '../media/provider-link.ts';
import { attachmentFormatFor } from '../contracts/publishing-formats.ts';

type Runtime = SocialServices & {
  storage: Storage; mediaEngine?: MediaEngine; hyperdrive?: boolean;
  publishingEnabled: (organizationId: string) => Promise<boolean>;
};
type Job = typeof scheduledJobs.$inferSelect;
type Result = PublishResult | { kind: 'failed'; reason: 'permission_revoked' | 'workspace_inactive' | 'publishing_disabled' | 'insufficient_credits' };

const leaseMs = 120000;
const dispatchWindow = 90000;
const maximumRetries = 5;
const pendingAtProvider = ['provider_processing', 'provider_inbox_delivered'];

type TimingStep = { name: string; ms: number };

function elapsedMs(start: number) {
  return Math.round((performance.now() - start) * 10) / 10;
}

function statementName(query: unknown) {
  try {
    const compiled = (query as { toSQL?: () => { sql?: string } | string }).toSQL?.();
    const text = typeof compiled === 'string' ? compiled : compiled?.sql;
    if (!text) return '';
    const normalized = text.replace(/\s+/g, ' ').trim();
    const operation = /^(select|insert|update|delete)\b/i.exec(normalized)?.[1]?.toLowerCase();
    if (!operation) return normalized.split(' ').slice(0, 2).join(' ').slice(0, 40);
    if (operation === 'insert') {
      const table = /\binto\s+"?([a-z0-9_]+)"?/i.exec(normalized)?.[1];
      return table ? `insert ${table}` : 'insert';
    }
    if (operation === 'update') {
      const table = /\bupdate\s+"?([a-z0-9_]+)"?/i.exec(normalized)?.[1];
      return table ? `update ${table}` : 'update';
    }
    if (operation === 'delete') {
      const table = /\bfrom\s+"?([a-z0-9_]+)"?/i.exec(normalized)?.[1];
      return table ? `delete ${table}` : 'delete';
    }
    const table = /\bfrom\s+"?([a-z0-9_]+)"?/i.exec(normalized)?.[1];
    if (table) return `select ${table}`;
    const fn = /^select\s+([a-z0-9_]+)\s*\(/i.exec(normalized)?.[1];
    return fn ? `select ${fn}` : 'select';
  } catch {
    return '';
  }
}

function timedQuery(query: unknown, start: number, fallback: string, record: (name: string, ms: number) => void): unknown {
  if (!query || (typeof query !== 'object' && typeof query !== 'function') ||
      typeof (query as { then?: unknown }).then !== 'function') return query;
  return new Proxy(query as object, {
    get(target, property) {
      if (property === 'then') {
        return (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
          const name = statementName(target) || fallback || 'query';
          return (target as PromiseLike<unknown>).then(
            value => { record(name, elapsedMs(start)); return onFulfilled ? onFulfilled(value) : value; },
            error => { record(name, elapsedMs(start)); if (onRejected) return onRejected(error); throw error; },
          );
        };
      }
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => timedQuery(value.apply(target, args), start, fallback, record);
    },
  });
}

function instrumentTransaction(tx: DatabaseTransaction, steps: TimingStep[]): DatabaseTransaction {
  const record = (name: string, ms: number) => { steps.push({ name, ms }); };
  return new Proxy(tx, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const start = performance.now();
        const result = value.apply(target, args);
        return timedQuery(result, start, typeof property === 'string' ? property : 'query', record);
      };
    },
  }) as DatabaseTransaction;
}

async function timedTransaction<T>(db: Database, phase: 'claim' | 'finish' | 'reserve',
  run: (tx: DatabaseTransaction) => Promise<T>) {
  const steps: TimingStep[] = [];
  try {
    return await db.transaction(tx => run(instrumentTransaction(tx, steps)));
  } finally {
    console.log('Postset db timing', { phase, steps });
  }
}

async function lockedJob(tx: DatabaseTransaction, jobId: string) {
  const [refs] = await tx.select({ workspaceId: scheduledJobs.workspaceId, postId: postTargets.postId })
    .from(scheduledJobs).innerJoin(postTargets, eq(scheduledJobs.targetId, postTargets.id)).where(eq(scheduledJobs.id, jobId));
  if (!refs) return;
  const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, refs.workspaceId)).for('update');
  const [post] = await tx.select().from(posts).where(eq(posts.id, refs.postId)).for('update');
  const [job] = await tx.select().from(scheduledJobs).where(eq(scheduledJobs.id, jobId)).for('update');
  if (!workspace || !post || !job) return;
  const [target] = await tx.select().from(postTargets).where(eq(postTargets.id, job.targetId));
  return target ? { workspace, post, job, target } : undefined;
}

type Locked = NonNullable<Awaited<ReturnType<typeof lockedJob>>>;

async function actorCanPublish(tx: DatabaseTransaction, locked: Locked) {
  const { post, workspace, target } = locked;
  if (workspace.status !== 'active') return 'workspace_inactive';
  const actor = post.submittedCredentialId
    ? await principalForJob(tx, post.submittedCredentialId, post.submittedFamilyId)
    : (await tx.select().from(users).where(eq(users.id, post.submittedBy ?? post.createdBy)))[0];
  if (!actor) return 'permission_revoked';
  try {
    requireScope(actor, post.immediate ? 'posts:publish' : 'posts:schedule');
    const access = await workspaceAccess(tx, actor, workspace.id, 'compose');
    if (!canAccessAccount(access, target.accountId)) return 'permission_revoked';
    if (post.reviewedBy || needsReview(access)) {
      if (!post.reviewedBy) return 'permission_revoked';
      const [reviewer] = await tx.select().from(users).where(eq(users.id, post.reviewedBy));
      if (!reviewer) return 'permission_revoked';
      const approval = await workspaceAccess(tx, reviewer, workspace.id, 'approve');
      if (!canAccessAccount(approval, target.accountId)) return 'permission_revoked';
    }
    return undefined;
  } catch (error) {
    if (error instanceof AppError) return 'permission_revoked';
    throw error;
  }
}

async function claim(db: Database, jobId: string, now: Date) {
  return timedTransaction(db, 'claim', async tx => {
    const locked = await lockedJob(tx, jobId);
    if (!locked || locked.job.status !== 'pending' || locked.job.dueAt > now ||
      !['scheduled', 'retrying'].includes(locked.target.status)) return;
    const lease = crypto.randomUUID();
    const [job] = await tx.update(scheduledJobs).set({
      status: 'running', lease, leaseUntil: new Date(now.getTime() + leaseMs),
      attempts: sql`${scheduledJobs.attempts} + 1`,
    }).where(eq(scheduledJobs.id, jobId)).returning();
    await tx.insert(publishAttempts).values({ id: lease, jobId, sequence: job.attempts, status: 'started' });
    await tx.update(postTargets).set({ status: 'publishing', updatedAt: now, failure: null }).where(eq(postTargets.id, job.targetId));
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
  const aggregate = await syncPostState(tx, post);
  await publishEvent(tx, post, 'post.target.changed', { targetId: target.id, accountId: target.accountId, status, failure });
  if (aggregate === 'published' || aggregate === 'failed') {
    await publishEvent(tx, post, aggregate === 'published' ? 'post.published' : 'post.failed', { status: aggregate });
  }
}

async function finishClaim(db: Database, job: Job, result: Result) {
  await timedTransaction(db, 'finish', async tx => {
    const locked = await lockedJob(tx, job.id);
    if (!locked) return;
    const active = locked.job.status === 'running' && locked.job.lease === job.lease;
    // Recovery clears the lease. Only the same attempt can settle an unresolved send.
    const recovered = locked.job.status === 'complete' && locked.target.status === 'outcome_unknown' &&
      locked.job.attempts === job.attempts && (result.kind === 'published' || result.kind === 'failed');
    if (!active && !recovered) return;
    await finish(tx, { ...locked, job: { ...locked.job, lease: job.lease } }, result, new Date());
  });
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
export async function dispatchImmediate(
  db: Database, runtimeFor: (jobId: string) => Runtime, send: (jobId: string) => Promise<unknown>, afterClaim?: () => Promise<void>,
) {
  const now = new Date();
  const direct: string[] = [];
  const queued = await dispatchPublishing(db, async (jobId, job) => {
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
  if (afterClaim) await afterClaim().catch(() => console.error('Postset claim fanout failed'));
  await Promise.allSettled(direct.map(async jobId => {
    try {
      await deliverPublication(db, jobId, runtimeFor(jobId));
    } catch (error) {
      console.error('Postset direct delivery failed', { code: failureCode(error) });
      await send(jobId);
    }
  }));
  return { direct: direct.length, queued: queued.sent - direct.length };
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

export async function deliverPublication(db: Database, jobId: string, runtime: Runtime) {
  const started = Date.now();
  const rttStart = performance.now();
  await db.execute(sql`select 1`);
  const rttMs = Math.round(elapsedMs(rttStart));
  const claimed = await claim(db, jobId, new Date());
  if (!claimed) return;
  const claimedAt = Date.now();
  const [enabledResult, accessResult] = await Promise.all([
    (async () => {
      const start = Date.now();
      const enabled = await runtime.publishingEnabled(claimed.post.organizationId);
      return { enabled, enabledMs: Date.now() - start };
    })(),
    (async (): Promise<{
      permission: 'workspace_inactive' | 'permission_revoked' | undefined;
      account?: typeof socialAccounts.$inferSelect; permissionMs: number;
    }> => {
      const start = Date.now();
      const permission = await db.transaction(tx => actorCanPublish(tx, claimed));
      if (permission) return { permission, permissionMs: Date.now() - start };
      const [account] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, claimed.target.accountId));
      return { permission, account, permissionMs: Date.now() - start };
    })(),
  ]);
  const enabledMs = enabledResult.enabledMs;
  const permissionMs = accessResult.permissionMs;
  if (!enabledResult.enabled) {
    await finishClaim(db, claimed.job, { kind: 'failed', reason: 'publishing_disabled' });
    return;
  }
  if (accessResult.permission) {
    await finishClaim(db, claimed.job, { kind: 'failed', reason: accessResult.permission });
    return;
  }
  const account = accessResult.account;
  const adapter = account && runtime.adapters[account.provider];
  const client = account && runtime.config.social[account.provider];
  if (!account || !client || !adapter || account.generation !== claimed.target.accountGeneration) {
    // The failed target can be retried explicitly against a newly connected account.
    await finishClaim(db, claimed.job, { kind: 'failed', reason: 'reauthorization_required' });
    return;
  }
  const marks: {
    rttMs?: number; enabledMs?: number; permissionMs?: number; credentialMs?: number; mediaMs?: number;
    prepareMs?: number; reserveMs?: number; providerMs?: number; finishMs?: number;
  } = { rttMs, enabledMs, permissionMs };
  const settle = async (result: Result | { kind: 'not_sent' }) => {
    if (result.kind !== 'not_sent') {
      const finishStart = Date.now();
      await finishClaim(db, claimed.job, result);
      marks.finishMs = Date.now() - finishStart;
    }
    console.log('Postset publish timing', {
      provider: account.provider, claimMs: claimedAt - started, rttMs: marks.rttMs ?? 0,
      hyperdrive: runtime.hyperdrive ?? false, enabledMs: marks.enabledMs ?? 0,
      permissionMs: marks.permissionMs ?? 0, credentialMs: marks.credentialMs ?? 0, mediaMs: marks.mediaMs ?? 0,
      prepareMs: marks.prepareMs ?? 0, reserveMs: marks.reserveMs ?? 0, providerMs: marks.providerMs ?? 0,
      finishMs: marks.finishMs ?? 0, totalMs: Date.now() - started, result: result.kind,
    });
  };
  if (['google_business', 'tiktok'].includes(account.provider) && claimed.post.submittedCredentialId) {
    await settle({ kind: 'failed', reason: 'permission_revoked' });
    return;
  }
  const policy = runtime.config.policy;
  const cost = policy?.costs[account.provider]?.publish;
  if (runtime.config.mode === 'cloud' && cost === undefined) {
    await settle({ kind: 'failed', reason: 'publishing_disabled' });
    return;
  }
  const credentialStart = Date.now();
  const token = await credentialFor(db, account, adapter, client, runtime.vault);
  marks.credentialMs = Date.now() - credentialStart;
  if (token.kind !== 'ready') {
    await settle(token.kind === 'wait'
      ? { kind: 'retry', reason: 'provider_unavailable' } : { kind: 'failed', reason: 'reauthorization_required' });
    return;
  }
  const media = claimed.target.includeMedia ? await getPostMedia(db, claimed.post.id) : [];
  if (media.some(asset => asset.status !== 'ready')) {
    await settle({ kind: 'failed', reason: 'media_unavailable' });
    return;
  }
  const youtube = claimed.target.youtube ?? undefined;
  const tiktok = claimed.target.tiktok ?? undefined;
  const attachmentFormat = attachmentFormatFor(account.provider, media);
  const format = capabilityFor(() => {
    requirePublishingFormat(attachmentFormat, media.length, token.credential.scopes, client, runtime.config, !!runtime.mediaEngine);
  });
  if (!format.allowed) {
    const reason = format.code === 'provider_permission_required' ? 'reauthorization_required' : 'media_unavailable';
    await settle({ kind: 'failed', reason });
    return;
  }
  if (attachmentFormat && adapter.validate(claimed.target.body, media, token.credential.scopes, youtube, tiktok, client)) {
    await settle({ kind: 'failed', reason: 'media_unavailable' });
    return;
  }
  let sources: MediaSource[];
  const mediaStart = Date.now();
  try {
    sources = await mediaForDestination(db, runtime.storage, account.provider, media, runtime.mediaEngine);
    marks.mediaMs = Date.now() - mediaStart;
    if (adapter.providerDownloads) {
      for (const [index, source] of sources.entries()) source.publicUrl = await providerMediaUrl(
        runtime.config.appUrl, runtime.vault, claimed.target.id, media[index].id, claimed.lease, account.provider === 'tiktok',
      );
    }
  } catch (error) {
    marks.mediaMs = Date.now() - mediaStart;
    await settle({ kind: error instanceof MediaRejected ? 'failed' : 'retry', reason: 'media_unavailable' });
    return;
  }
  if ((youtube && youtube.visibility !== 'private' && !client.allowPublicVideo) ||
      adapter.validate(claimed.target.body, sources, token.credential.scopes, youtube, tiktok, client)) {
    await settle({ kind: 'failed', reason: 'media_unavailable' });
    return;
  }
  const prepareStart = Date.now();
  const prepared = await adapter.prepare({
    externalId: account.externalId, credential: token.credential, body: claimed.target.body,
    media: sources, youtube, tiktok, client, providerMediaId: claimed.job.providerMediaId ?? undefined,
  });
  marks.prepareMs = Date.now() - prepareStart;
  if (!('request' in prepared)) {
    await settle(prepared);
    return;
  }
  const reserveStart = Date.now();
  const allowed = await timedTransaction(db, 'reserve', async tx => {
    const locked = await lockedJob(tx, jobId);
    const now = new Date();
    if (!locked || locked.job.lease !== claimed.lease || !locked.job.leaseUntil || locked.job.leaseUntil <= now) return false;
    const denied = await actorCanPublish(tx, locked);
    if (denied) {
      await finish(tx, locked, { kind: 'failed', reason: denied }, now);
      return false;
    }
    const [current] = await tx.select({ id: socialAccounts.id }).from(socialAccounts).where(and(
      eq(socialAccounts.id, account.id), eq(socialAccounts.generation, account.generation), eq(socialAccounts.status, 'connected'),
    ));
    if (!current) {
      await finish(tx, locked, { kind: 'failed', reason: 'reauthorization_required' }, now);
      return false;
    }
    if (policy && cost && !await reserveCredits(tx, {
      id: claimed.lease, subjectId: locked.target.id, organizationId: locked.workspace.organizationId,
      operation: 'publish', provider: account.provider, policy: policy.version, cost,
    })) {
      await finish(tx, locked, { kind: 'failed', reason: 'insufficient_credits' }, now);
      return false;
    }
    // From this point recovery must assume the provider may have performed the publish.
    await tx.update(scheduledJobs).set({ leaseUntil: new Date(Date.now() + leaseMs) }).where(eq(scheduledJobs.id, jobId));
    await tx.update(publishAttempts).set({ status: 'request_sent' }).where(eq(publishAttempts.id, claimed.lease));
    return true;
  });
  marks.reserveMs = Date.now() - reserveStart;
  if (!allowed) {
    await settle({ kind: 'not_sent' });
    return;
  }
  const requestStart = Date.now();
  const result = await prepared.request();
  marks.providerMs = Date.now() - requestStart;
  await settle(result);
}
