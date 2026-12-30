import { z } from 'zod';
import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { principalForJob, requireScope } from '../application/access.ts';
import { AppError, workspaceAccess } from '../application/identity.ts';
import { canAccessAccount, credentialFor, type SocialServices } from '../application/social.ts';
import { accrueMonthlyCredits, entitlement } from '../billing/service.ts';
import { reserveCredits, settleCredits } from '../billing/usage.ts';
import type { Database } from '../database/index.ts';
import { inboxMessages, inboxSync, inboxThreads, organizations, socialAccounts, users, workspaces } from '../database/schema.ts';
import { publishEvent } from '../publishing/state.ts';
import { ProviderError, type DirectMessage, type InboxSyncInput, type InboundMessage, type PublishResult } from '../social/provider.ts';
import { dmId, providerDmId } from '../social/direct-messages.ts';
import { latestIncoming, removeDirectEcho, storeInbound } from './service.ts';
import { xReferences, xSubscriptions } from '../database/schema.ts';
import { processChat } from './x-delivery.ts';
import { reconcileActivity } from './x-activity.ts';

type Runtime = SocialServices & { mode: 'self-hosted' | 'cloud' };
const refreshInterval = 5 * 60000;

export async function syncXActivity(db: Database, runtime: Runtime) {
  try {
    await reconcileActivity(db, runtime);
    await processChat(db, runtime);
  } catch {
    // Don't log provider bodies, private jobs, ciphertext or SQL parameters.
    console.warn('X Activity processing failed; durable work retained.');
  }
}

export async function expireBusinessReviews(db: Database, now = new Date()) {
  const cutoff = new Date(now.getTime() - 29 * 86400000);
  const expired = db.select({ id: inboxThreads.id }).from(inboxThreads)
    .innerJoin(socialAccounts, eq(socialAccounts.id, inboxThreads.accountId))
    .where(and(eq(socialAccounts.provider, 'google_business'), lte(inboxThreads.updatedAt, cutoff)))
    .orderBy(asc(inboxThreads.updatedAt))
    .limit(100);
  await db.delete(inboxThreads).where(and(inArray(inboxThreads.id, expired), lte(inboxThreads.updatedAt, cutoff)));
}

const streamCursor = z.object({
  newest: z.string().nullish(), pendingNewest: z.string().nullish(), page: z.string().nullish(),
  dueAt: z.number().optional(),
});
type StreamCursor = z.infer<typeof streamCursor>;
const cursorEnvelope = z.object({ publicPage: z.string().nullish(), publicDueAt: z.number().optional(), direct: streamCursor });
// The account's sync row retains public and private cursors independently under one lease.
const envelopePrefix = 'inbox-v1:';

function readEnvelope(page: string | null) {
  if (!page?.startsWith(envelopePrefix)) return;
  try { return cursorEnvelope.parse(JSON.parse(page.slice(envelopePrefix.length))); }
  catch { return; }
}

async function syncStream<Message extends InboundMessage | DirectMessage>(state: StreamCursor, now: Date,
  input: Pick<InboxSyncInput, 'externalId' | 'credential'>, sync: (input: InboxSyncInput) => Promise<{ messages: Message[]; next?: string; newest?: string }>) {
  if (state.dueAt && state.dueAt > now.getTime()) return { state, messages: [], failure: null };
  try {
    const result = await sync({ ...input, newest: state.newest ?? undefined, page: state.page ?? undefined });
    const newest = state.pendingNewest ?? result.newest ?? state.newest;
    return { messages: result.messages, failure: null, state: {
      newest: result.next ? state.newest : newest, pendingNewest: result.next ? newest : null, page: result.next ?? null,
      dueAt: now.getTime() + (result.next ? 5000 : refreshInterval),
    } };
  } catch (error) {
    const reset = error instanceof ProviderError && !error.temporary;
    return { messages: [], failure: 'provider_unavailable', state: {
      ...state, ...(reset ? { page: null, pendingNewest: null } : {}), dueAt: now.getTime() + refreshInterval,
    } };
  }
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
        runtime.config.xActivity?.webhook ? sql`not exists (select 1 from ${xReferences} r join ${xSubscriptions} s on s.id = r.subscription_id
          where r.account_id = ${socialAccounts.id} and r.period is null and s.desired and s.observed = 'present'
          and s.application = ${runtime.config.social.x?.id ?? ''} and s.webhook = ${runtime.config.xActivity.webhook}
          and s.expires_at > now() group by r.account_id having count(*) = 2)` : undefined,
        lte(inboxSync.dueAt, now), or(isNull(inboxSync.lease), lte(inboxSync.leaseUntil, now))))
      .orderBy(asc(inboxSync.dueAt)).limit(1).for('update', { of: inboxSync, skipLocked: true });
    if (!item) return;
    await tx.update(inboxSync).set({ lease, leaseUntil: new Date(now.getTime() + 120000) }).where(eq(inboxSync.accountId, item.account.id));
    return item;
  });
  if (!claimed) return false;
  const { account, sync } = claimed;
  const ownership = and(eq(inboxSync.accountId, account.id), eq(inboxSync.lease, lease));
  async function release(failure: string) {
    await db.update(inboxSync).set({
      lease: null, leaseUntil: null, dueAt: new Date(Date.now() + refreshInterval), failure,
    }).where(ownership);
    return true;
  }
  const enabled = await entitlement(db, account.organizationId, runtime.mode);
  const adapter = runtime.adapters[account.provider];
  const client = runtime.config.social[account.provider];
  if (!enabled.inbox || !client || !adapter || !(adapter.inbox?.permits(account.scopes, client) ||
    adapter.directMessages?.permits(account.scopes, client, 'read'))) return release('inbox_unavailable');
  const credential = await credentialFor(db, account, adapter, client, runtime.vault);
  if (credential.kind !== 'ready') return release(credential.kind);
  const publicInbox = adapter.inbox?.permits(credential.credential.scopes, client) ? adapter.inbox : undefined;
  const directInbox = adapter.directMessages?.permits(credential.credential.scopes, client, 'read') ? adapter.directMessages : undefined;
  if (!publicInbox && !directInbox) return release('inbox_unavailable');

  const envelope = readEnvelope(sync.page);
  const publicState = { newest: sync.newest, pendingNewest: sync.pendingNewest,
    page: envelope ? envelope.publicPage : sync.page?.startsWith(envelopePrefix) ? null : sync.page, dueAt: envelope?.publicDueAt };
  const directState = envelope?.direct ?? {};
  const request = { externalId: account.externalId, credential: credential.credential };
  const [comments, direct] = await Promise.all([
    publicInbox ? syncStream(publicState, now, request, input => publicInbox.sync(input)) : undefined,
    directInbox ? syncStream(directState, now, request, input => directInbox.sync(input)) : undefined,
  ]);
  const publicCursor = comments?.state ?? publicState;
  const dueAt = Math.min(comments?.state.dueAt ?? Infinity, direct?.state.dueAt ?? Infinity);
  const next = direct || envelope ? envelopePrefix + JSON.stringify({
    publicPage: publicCursor.page, publicDueAt: comments?.state.dueAt, direct: direct?.state ?? directState,
  }) : publicCursor.page;
  await db.transaction(async tx => {
    const [workspace] = await tx.select({ id: workspaces.id }).from(workspaces)
      .where(and(eq(workspaces.id, account.workspaceId), eq(workspaces.status, 'active'))).for('update');
    if (!workspace) return;
    const [current] = await tx.select({ id: socialAccounts.id }).from(socialAccounts).where(and(
      eq(socialAccounts.id, account.id), eq(socialAccounts.generation, account.generation), eq(socialAccounts.inboxEnabled, true),
      eq(socialAccounts.status, 'connected'),
    )).for('update');
    if (!current) return;
    const [owned] = await tx.select().from(inboxSync).where(ownership).for('update');
    if (!owned) return;
    const messages = [...(comments?.messages ?? []), ...(direct?.messages ?? [])]
      .sort((first, second) => first.createdAt.getTime() - second.createdAt.getTime());
    for (const item of messages) await storeInbound(tx, account, item);
    await tx.update(inboxSync).set({
      newest: publicCursor.newest, pendingNewest: publicCursor.pendingNewest, page: next,
      lease: null, leaseUntil: null, dueAt: new Date(Number.isFinite(dueAt) ? dueAt : now.getTime() + refreshInterval),
      lastSyncAt: new Date(), failure: comments?.failure ?? direct?.failure ?? null,
    }).where(ownership);
  });
  return true;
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
  const [thread] = await db.select({ kind: inboxThreads.kind }).from(inboxThreads).where(eq(inboxThreads.id, message.threadId));
  const direct = thread?.kind === 'message';

  async function finish(result: PublishResult | { kind: 'failed'; reason: 'reply_unavailable' | 'permission_revoked' | 'insufficient_credits' | 'messaging_window_closed' }) {
    const retry = result.kind === 'retry' && message.attempts < 5;
    const status = retry ? 'pending' : result.kind === 'published' ? 'sent' : result.kind === 'retry' ? 'failed' : result.kind;
    await db.transaction(async tx => {
      const externalId = result.kind === 'published' ? (direct ? dmId(result.externalId) : result.externalId) : undefined;
      if (direct && externalId) {
        const [liveThread] = await tx.select({ id: inboxThreads.id }).from(inboxThreads)
          .where(eq(inboxThreads.id, message.threadId)).for('update');
        if (!liveThread) return;
        const [owned] = await tx.select({ id: inboxMessages.id }).from(inboxMessages).where(ownership).for('update');
        if (!owned) return;
        await removeDirectEcho(tx, message.threadId, externalId);
      }
      const [saved] = await tx.update(inboxMessages).set({
        status, lease: null, leaseUntil: null, startedSending: false,
        failure: 'reason' in result ? result.reason : null,
        dueAt: new Date(Date.now() + (result.kind === 'retry' ? Math.max(result.after ?? 0, 10000 * 2 ** message.attempts) : 0)),
        ...(externalId ? { externalId, sentAt: new Date() } : {}),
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
  const publicInbox = direct ? undefined : adapter?.inbox;
  const directInbox = direct ? adapter?.directMessages : undefined;
  const permitted = (scopes: string[]) => client &&
    (directInbox?.permits(scopes, client, 'send') || publicInbox?.permits(scopes, client));
  if (!account?.inboxEnabled || account.status !== 'connected' || account.generation !== message.generation ||
    !adapter || !client || !permitted(account.scopes) || !message.replyExternalId) {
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
  if (!permitted(token.credential.scopes)) return finish({ kind: 'failed', reason: 'reauthorization_required' });
  if (directInbox?.windowMs) {
    const incomingAt = await latestIncoming(db, message.threadId);
    if (!incomingAt || Date.now() >= incomingAt.getTime() + directInbox.windowMs) return finish({ kind: 'failed', reason: 'messaging_window_closed' });
  }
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
    if (runtime.mode === 'cloud' && cost && policy && !await reserveCredits(tx, { id: lease, organizationId: account.organizationId, subjectId: message.id,
      operation: 'reply', provider: account.provider, policy: policy.version, cost })) return 'insufficient_credits';
    const [mark] = await tx.update(inboxMessages).set({ startedSending: true }).where(ownership).returning({ id: inboxMessages.id });
    return mark ? 'ready' : 'unavailable';
  });
  if (marked !== 'ready') return finish({ kind: 'failed', reason: marked === 'insufficient_credits' ? marked : 'reply_unavailable' });
  const payload = { externalId: account.externalId, text: message.text, credential: token.credential };
  const result = directInbox
    ? await directInbox.send({ ...payload, thread: providerDmId(message.replyExternalId) })
    : await publicInbox!.reply({ ...payload, replyTo: message.replyExternalId });
  return finish(result);
}
