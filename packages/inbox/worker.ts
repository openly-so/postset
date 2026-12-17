import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { principalForJob, requireScope } from '../application/access.ts';
import { AppError, workspaceAccess } from '../application/identity.ts';
import { canAccessAccount, credentialFor, type SocialServices } from '../application/social.ts';
import { accrueMonthlyCredits, entitlement } from '../billing/service.ts';
import { reserveCredits, settleCredits } from '../billing/usage.ts';
import type { Database } from '../database/index.ts';
import { inboxMessages, inboxSync, inboxThreads, organizations, socialAccounts, users, workspaces } from '../database/schema.ts';
import { publishEvent } from '../publishing/state.ts';
import { ProviderError, type PublishResult } from '../social/provider.ts';
import { storeInbound } from './service.ts';

type Runtime = SocialServices & { mode: 'self-hosted' | 'cloud' };
const refreshInterval = 5 * 60000;

export async function expireBusinessReviews(db: Database, now = new Date()) {
  const cutoff = new Date(now.getTime() - 29 * 86400000);
  const expired = db.select({ id: inboxThreads.id }).from(inboxThreads)
    .innerJoin(socialAccounts, eq(socialAccounts.id, inboxThreads.accountId))
    .where(and(eq(socialAccounts.provider, 'google_business'), lte(inboxThreads.updatedAt, cutoff)))
    .orderBy(asc(inboxThreads.updatedAt))
    .limit(100);
  await db.delete(inboxThreads).where(and(inArray(inboxThreads.id, expired), lte(inboxThreads.updatedAt, cutoff)));
}

export async function syncInbox(db: Database, runtime: Runtime) {
  const now = new Date();
  const lease = crypto.randomUUID();
  const claimed = await db.transaction(async tx => {
    const [item] = await tx.select({ sync: inboxSync, account: socialAccounts, workspace: workspaces })
      .from(inboxSync).innerJoin(socialAccounts, eq(inboxSync.accountId, socialAccounts.id))
      .innerJoin(workspaces, eq(socialAccounts.workspaceId, workspaces.id))
      .innerJoin(organizations, eq(workspaces.organizationId, organizations.id))
      .where(and(eq(socialAccounts.inboxEnabled, true), eq(socialAccounts.status, 'connected'), eq(workspaces.status, 'active'),
        eq(organizations.status, 'active'),
        lte(inboxSync.dueAt, now), or(isNull(inboxSync.lease), lte(inboxSync.leaseUntil, now))))
      .orderBy(asc(inboxSync.dueAt)).limit(1).for('update', { of: inboxSync, skipLocked: true });
    if (!item) return;
    await tx.update(inboxSync).set({ lease, leaseUntil: new Date(now.getTime() + 120000) }).where(eq(inboxSync.accountId, item.account.id));
    return item;
  });
  if (!claimed) return false;
  const { account, sync } = claimed;
  const ownership = and(eq(inboxSync.accountId, account.id), eq(inboxSync.lease, lease));
  async function release(failure: string, delay: number, resetPage = false) {
    await db.update(inboxSync).set({
      lease: null, leaseUntil: null, dueAt: new Date(Date.now() + delay), failure,
      ...(resetPage ? { page: null, pendingNewest: null } : {}),
    }).where(ownership);
    return true;
  }
  const enabled = await entitlement(db, account.organizationId, runtime.mode);
  const adapter = runtime.adapters[account.provider];
  const client = runtime.config.social[account.provider];
  if (!enabled.inbox || !client || !adapter?.inbox?.permits(account.scopes, client)) return release('inbox_unavailable', refreshInterval);
  const credential = await credentialFor(db, account, adapter, client, runtime.vault);
  if (credential.kind !== 'ready') return release(credential.kind, refreshInterval);
  if (!adapter.inbox.permits(credential.credential.scopes, client)) return release('inbox_unavailable', refreshInterval);
  try {
    const result = await adapter.inbox.sync({
      externalId: account.externalId, credential: credential.credential, newest: sync.newest ?? undefined, page: sync.page ?? undefined,
    });
    await db.transaction(async tx => {
      const [workspace] = await tx.select({ id: workspaces.id }).from(workspaces)
        .where(and(eq(workspaces.id, account.workspaceId), eq(workspaces.status, 'active'))).for('update');
      if (!workspace) return;
      const [current] = await tx.select({ id: socialAccounts.id }).from(socialAccounts).where(and(
        eq(socialAccounts.id, account.id), eq(socialAccounts.generation, account.generation), eq(socialAccounts.inboxEnabled, true),
      )).for('update');
      if (!current) return;
      const [owned] = await tx.select().from(inboxSync).where(ownership).for('update');
      if (!owned) return;
      const messages = result.messages.sort((first, second) => first.createdAt.getTime() - second.createdAt.getTime());
      for (const item of messages) await storeInbound(tx, account, item);
      const newest = sync.pendingNewest ?? result.newest ?? sync.newest;
      await tx.update(inboxSync).set({
        newest: result.next ? sync.newest : newest, pendingNewest: result.next ? newest : null, page: result.next ?? null,
        lease: null, leaseUntil: null, dueAt: new Date(Date.now() + (result.next ? 5000 : refreshInterval)),
        lastSyncAt: new Date(), failure: null,
      }).where(ownership);
    });
    return true;
  } catch (error) {
    return release('provider_unavailable', refreshInterval, error instanceof ProviderError && !error.temporary);
  }
}

export async function deliverReply(db: Database, runtime: Runtime) {
  const lease = crypto.randomUUID();
  const now = new Date();
  const claimed = await db.transaction(async tx => {
    const [candidate] = await tx.select().from(inboxMessages).where(or(
      and(eq(inboxMessages.status, 'pending'), lte(inboxMessages.dueAt, now)),
      and(eq(inboxMessages.status, 'sending'), lte(inboxMessages.leaseUntil, now)),
    )).orderBy(asc(inboxMessages.dueAt)).limit(1).for('update', { skipLocked: true });
    if (!candidate) return;
    if (candidate.startedSending) {
      await tx.update(inboxMessages).set({ status: 'outcome_unknown', lease: null, leaseUntil: null }).where(eq(inboxMessages.id, candidate.id));
      return;
    }
    const [claimed] = await tx.update(inboxMessages).set({
      status: 'sending', lease, leaseUntil: new Date(now.getTime() + 120000), attempts: sql`${inboxMessages.attempts} + 1`,
    }).where(eq(inboxMessages.id, candidate.id)).returning();
    return claimed;
  });
  if (!claimed) return false;
  const message = claimed;
  const ownership = and(eq(inboxMessages.id, message.id), eq(inboxMessages.lease, lease));

  async function finish(result: PublishResult | { kind: 'failed'; reason: 'reply_unavailable' | 'permission_revoked' | 'insufficient_credits' }) {
    const retry = result.kind === 'retry' && message.attempts < 5;
    const status = retry ? 'pending' : result.kind === 'published' ? 'sent' : result.kind === 'retry' ? 'failed' : result.kind;
    await db.transaction(async tx => {
      const [saved] = await tx.update(inboxMessages).set({
        status, lease: null, leaseUntil: null, startedSending: false,
        failure: 'reason' in result ? result.reason : null,
        dueAt: new Date(Date.now() + (result.kind === 'retry' ? Math.max(result.after ?? 0, 10000 * 2 ** message.attempts) : 0)),
        ...(result.kind === 'published' ? { externalId: result.externalId, sentAt: new Date() } : {}),
      }).where(ownership).returning({ id: inboxMessages.id });
      if (saved && result.kind !== 'outcome_unknown') await settleCredits(tx, lease, result.kind === 'published');
      if (saved && result.kind === 'published') {
        await publishEvent(tx, { id: message.id, workspaceId: message.workspaceId, organizationId: message.organizationId },
          'inbox.reply.sent', { conversationId: message.threadId, accountId: message.accountId });
      }
    });
    return true;
  }

  const actor = message.credentialId ? await principalForJob(db, message.credentialId, message.familyId)
    : (await db.select().from(users).where(eq(users.id, message.createdBy ?? '')))[0];
  if (!actor) return finish({ kind: 'failed', reason: 'permission_revoked' });
  try {
    requireScope(actor, 'inbox:reply');
    const space = await workspaceAccess(db, actor, message.workspaceId, 'compose');
    if (!canAccessAccount(space, message.accountId)) return finish({ kind: 'failed', reason: 'permission_revoked' });
  } catch (error) {
    if (error instanceof AppError) return finish({ kind: 'failed', reason: 'permission_revoked' });
    throw error;
  }
  const [account] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, message.accountId));
  const adapter = account && runtime.adapters[account.provider];
  const client = account && runtime.config.social[account.provider];
  if (!account?.inboxEnabled || account.status !== 'connected' || account.generation !== message.generation ||
    !client || !adapter?.inbox?.permits(account.scopes, client) || !message.replyExternalId) {
    return finish({ kind: 'failed', reason: 'reauthorization_required' });
  }
  const policy = runtime.config.policy;
  const cost = policy?.costs[account.provider]?.reply;
  if (runtime.mode === 'cloud' && (cost === undefined || !(await entitlement(db, account.organizationId, runtime.mode, !!policy)).inbox)) {
    return finish({ kind: 'failed', reason: 'reply_unavailable' });
  }
  if (runtime.mode === 'cloud' && cost) await accrueMonthlyCredits(db, account.organizationId);
  const token = await credentialFor(db, account, adapter, client, runtime.vault);
  if (token.kind !== 'ready') return token.kind === 'wait'
    ? finish({ kind: 'retry', reason: 'provider_unavailable' }) : finish({ kind: 'failed', reason: 'reauthorization_required' });
  if (!adapter.inbox.permits(token.credential.scopes, client)) return finish({ kind: 'failed', reason: 'reauthorization_required' });
  const marked = await db.transaction(async tx => {
    const [workspace] = await tx.select({ id: workspaces.id }).from(workspaces).where(and(eq(workspaces.id, message.workspaceId),
      eq(workspaces.status, 'active'))).for('update');
    const [thread] = await tx.select({ id: inboxThreads.id }).from(inboxThreads).where(and(eq(inboxThreads.id, message.threadId),
      isNull(inboxThreads.resolvedAt)));
    const [live] = await tx.select({ id: socialAccounts.id }).from(socialAccounts).where(and(eq(socialAccounts.id, account.id),
      eq(socialAccounts.generation, account.generation), eq(socialAccounts.inboxEnabled, true), eq(socialAccounts.status, 'connected')));
    if (!workspace || !thread || !live) return 'unavailable';
    const [claimed] = await tx.select({ id: inboxMessages.id }).from(inboxMessages).where(ownership).for('update');
    if (!claimed) return 'unavailable';
    if (cost && policy && !await reserveCredits(tx, { id: lease, organizationId: account.organizationId, subjectId: message.id,
      operation: 'reply', provider: account.provider, policy: policy.version, cost })) return 'insufficient_credits';
    const [mark] = await tx.update(inboxMessages).set({ startedSending: true }).where(ownership).returning({ id: inboxMessages.id });
    return mark ? 'ready' : 'unavailable';
  });
  if (marked !== 'ready') return finish({ kind: 'failed', reason: marked === 'insufficient_credits' ? marked : 'reply_unavailable' });
  const result = await adapter.inbox.reply({ externalId: account.externalId, text: message.text, replyTo: message.replyExternalId, credential: token.credential });
  return finish(result);
}
