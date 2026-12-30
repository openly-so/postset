import { and, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { onlyHuman, requireScope } from '../application/access.ts';
import { adminFor, AppError, mutableWorkspace, requireActiveWorkspace, workspaceAccess, type Human } from '../application/identity.ts';
import { canAccessAccount, type SocialServices } from '../application/social.ts';
import { requireInboxAccess } from '../application/workspace-capabilities.ts';
import { randomToken, tokenHash } from '../auth/secrets.ts';
import { accrueMonthlyCredits, entitlement } from '../billing/service.ts';
import { reserveCredits } from '../billing/usage.ts';
import { pauseUnaffordable } from '../billing/x-pause.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { auditLogs, socialAccounts, socialOAuthAttempts, xChatAccess as access, xChatItems as items, xOperations as operations, xReferences, xSubscriptions as subs } from '../database/schema.ts';
import { credentialSchema } from '../social/provider.ts';
import { publishEvent } from '../publishing/state.ts';
import { chatScopes } from '../social/x.ts';
import { acceptRequest, installKeys, connectedChat, recentChanges, Rejected, type Chat } from '../social/x-chat.ts';
import { chatEvents, consentVersion, costOfDM, mayActivate, verifyActivityApp } from './x-consent.ts';
import { context, recordChange, retention, sessionFor, updateReplyContent } from './x-delivery.ts';
import { echoDigest, finishSend, lockUsage } from './x-receipts.ts';

export const chatAccount = z.object({ workspaceId: z.uuid(), accountId: z.uuid() });
export const chatAction = z.enum(['status','enable','reactivate','disable']);
export const chatReply = z.strictObject({ id: z.uuid(), requestId: z.uuid(), text: z.string().trim().min(1).max(4000), checkOnly: z.literal(true).optional() });
type Ids = z.infer<typeof chatAccount>;
type Action = z.infer<typeof chatAction>;
type Management = { period?: string; state: 'off' | 'pending' | 'active' | 'paused'; sync: 'off' | 'syncing' | 'active' | 'removing' | 'error';
  configured: boolean; cost?: number; consent?: string; url?: string; canManage: boolean; canDisable?: boolean; canReply: boolean };

async function scoped(tx: DatabaseTransaction, human: Human, ids: Ids, action: 'read' | 'compose' | 'manage', services: SocialServices) {
  const workspace = action === 'read' ? await workspaceAccess(tx, human, ids.workspaceId) :
    await mutableWorkspace(tx, human, ids.workspaceId, action === 'manage' && human.delegation ? 'approve' : action);
  requireActiveWorkspace(workspace);
  if (!canAccessAccount(workspace, ids.accountId)) throw new AppError(404, 'Account unavailable.');
  const [account] = await tx.select().from(socialAccounts).where(and(eq(socialAccounts.id, ids.accountId),
    eq(socialAccounts.organizationId, workspace.organizationId), eq(socialAccounts.workspaceId, workspace.id), eq(socialAccounts.provider, 'x'))).for('update');
  if (!account) throw new AppError(404, 'Account unavailable.');
  const [chat] = await tx.select().from(access).where(eq(access.accountId, ids.accountId)).for('update');
  requireInboxAccess(workspace, (await entitlement(tx, workspace.organizationId, services.config.mode ?? 'self-hosted')).inbox);
  const connected = account.status === 'connected';
  return { account, workspace, chat, connected };
}

export async function manageChat(db: Database, human: Human, input: Ids & { action: Action; consent?: string; period?: string }, services: SocialServices): Promise<Management> {
  requireScope(human, 'inbox:x_manage');
  const { config, vault } = services;
  const { workspaceId, accountId, action } = input;
  const version = consentVersion(config);
  const management = await db.transaction<Management>(async tx => {
    const { workspace, account, chat, connected } = await scoped(tx, human, input, action === 'status' ? 'read' : 'manage', services);
    const { organizationId } = workspace;
    const canManage = human.delegation ? workspace.role === 'supervisor' : workspace.role === 'admin';
    const configured = !!version && connected;
    const state = chat?.state ?? 'off';
    const next = state === 'paused' ? 'reactivate' : 'enable';
    const binding = JSON.stringify(['x-chat', next, version, human.id, organizationId, workspaceId, accountId, account.externalId, account.generation, chat?.period]);
    const resources = await tx.select().from(subs).where(and(eq(subs.application, chat?.application ?? config.social.x?.id ?? ''), eq(subs.externalId, account.externalId),
      inArray(subs.event, chatEvents), ne(subs.observed, 'absent')));
    const links = await tx.select().from(xReferences).where(inArray(xReferences.subscriptionId, resources.map(row => row.id)));
    const subscribed = resources.filter(row => row.desired && row.observed === 'present' && row.expiresAt && row.expiresAt > new Date() &&
      row.webhook === config.xActivity?.webhook && links.some(ref => ref.accountId === accountId &&
      ref.period === chat?.period && ref.subscriptionId === row.id)).length === 2;
    const removing = !!chat && resources.some(row => !links.some(ref => ref.subscriptionId === row.id && ref.accountId !== accountId));
    const active = state === 'active' && configured && chat.consent === version && chatScopes.every(scope => account.scopes.includes(scope));
    const response: Management = { configured, canManage, period: chat?.period,
      canReply: !human.delegation && active && subscribed && ['admin','editor','supervisor'].includes(workspace.role),
      state: state === 'active' && !active ? 'off' : state,
      sync: resources.some(row => row.observed === 'error') && (active || removing) ? 'error' : active ? subscribed ? 'active' : 'syncing' : removing ? 'removing' : 'off',
      ...(config.mode === 'cloud' ? { cost: costOfDM(config) } : {}) };
    if (action === 'status') {
      response.canDisable = canManage && state !== 'off';
      if (!human.delegation && canManage && configured && !active) response.consent = await vault.seal(String(Date.now() + 300000), binding);
      return response;
    }
    if (!canManage) throw new AppError(403, 'Only account managers can change this setting.');
    if (action === 'disable') {
      if (!chat || state === 'off') return response;
      if (chat.period !== input.period) throw new AppError(409, 'Authorization changed. Reload this account.');
      await tx.update(access).set({ state: 'off', updatedAt: new Date(), period: crypto.randomUUID() }).where(eq(access.accountId, accountId));
      await tx.delete(xReferences).where(and(eq(xReferences.accountId, accountId), sql`${xReferences.period} is not null`));
      await tx.delete(items).where(and(eq(items.accountId, accountId), ne(items.status, 'sending'), ne(items.status, 'uncertain')));
      await tx.insert(auditLogs).values({ organizationId, actorId: human.id, action: 'x_chat.disabled', subjectId: accountId });
      await publishEvent(tx, account, 'inbox.x.disabled', { accountId });
      return { ...response, state: 'off', canReply: false, sync: removing ? 'removing' : 'off' };
    }
    if (!version || !configured || active || action !== next) throw new AppError(409, 'Reload this account before continuing.');
    if (human.delegation) return { ...response, url: new URL(`/?settings=accounts&workspace=${workspaceId}&xChat=${accountId}`, config.appUrl).href };
    const expiry = input.consent && await vault.open(input.consent, binding).catch(() => '');
    if (!expiry || !(Number(expiry) > Date.now())) throw new AppError(403, 'Review and confirm direct message access again.');
    const cost = await mayActivate(tx, organizationId, config);
    const period = crypto.randomUUID();
    let reusable = false;
    if (account.credentials && chatScopes.every(scope => account.scopes.includes(scope))) {
      const sealed = await vault.open(account.credentials, `social:${workspaceId}:x:${account.externalId}`);
      const credential = credentialSchema.parse(JSON.parse(sealed));
      reusable = chatScopes.every(scope => credential.scopes.includes(scope)) &&
        (!!credential.refreshToken || credential.expiresAt > Date.now() + 120000);
    }
    const accessRow: typeof access.$inferInsert = { accountId, workspaceId, organizationId, period, application: config.social.x.id,
      actor: human.id, state: reusable ? 'active' : 'pending', consent: version, cost, since: new Date(), updatedAt: new Date() };
    await tx.insert(access).values(accessRow).onConflictDoUpdate({ target: access.accountId, set: accessRow });
    await tx.insert(auditLogs).values({ organizationId, actorId: human.id, action: `x_chat.${action}`, subjectId: accountId });
    if (reusable) {
      await publishEvent(tx, account, 'inbox.x.enabled', { accountId });
      return { ...response, period, state: 'active', sync: 'syncing' };
    }
    const stateToken = randomToken(), verifier = randomToken(48);
    const digest = await tokenHash(stateToken);
    await tx.insert(socialOAuthAttempts).values({ workspaceId, organizationId, digest, provider: 'x', userId: human.id,
      verifier: await vault.seal(verifier, `oauth:${digest}`), expiresAt: new Date(Date.now() + 600000),
      chat: { accountId, externalId: account.externalId, generation: account.generation, period, consent: version } });
    const url = services.adapters.x!.authorize(config.social.x, { challenge: Buffer.from(await tokenHash(verifier), 'hex').toString('base64url'),
      state: stateToken, redirect: new URL('/api/v1/social/callback/x', config.appUrl).href, xChat: true });
    return { ...response, period, state: 'pending', url: url.href };
  });
  // Check webhook ownership after authorization, outside the account lock, before offering consent.
  if (config.mode === 'cloud' && (management.consent || (human.delegation && management.url))) {
    const verified = await verifyActivityApp(config, fetch).catch(() => undefined);
    if (!verified) {
      if (management.url) throw new AppError(409, 'X Activity is not configured.');
      delete management.consent;
      management.configured = false;
    }
  }
  return management;
}

async function privateAccess(tx: DatabaseTransaction, human: Human, ids: Ids, services: SocialServices, write: boolean, lastCredit = false) {
  onlyHuman(human);
  const result = await scoped(tx, human, ids, write ? 'compose' : 'read', services);
  const { account, chat, connected } = result;
  if (!connected || !chat || (chat.state !== 'active' && (chat.state !== 'paused' || write && !lastCredit)) || chat.consent !== consentVersion(services.config) ||
    !chatScopes.every(scope => account.scopes.includes(scope))) throw new AppError(403, 'Direct messages are not active.');
  const requireLinks = write && chat.state === 'active';
  const links = requireLinks ? await tx.select({ tag: subs.tag, event: subs.event }).from(xReferences)
    .innerJoin(subs, eq(subs.id, xReferences.subscriptionId)).where(and(eq(xReferences.accountId, account.id),
      eq(xReferences.period, chat.period), eq(subs.application, chat.application), eq(subs.webhook, services.config.xActivity!.webhook),
      eq(subs.externalId, account.externalId), eq(subs.desired, true), eq(subs.observed, 'present'),
      inArray(subs.event, chatEvents), gt(subs.expiresAt, new Date()))).for('share', { of: subs }) : [];
  if (requireLinks && !chatEvents.every(event => links.some(link => link.event === event))) {
    throw new AppError(409, 'Wait for both X subscriptions to synchronize.');
  }
  return { ...result, chat, tag: links.find(link => link.event === 'chat.sent')?.tag };
}

export const conversationFilter = z.strictObject({ period: z.uuid(), filter: z.enum(['request','message']).optional() });
export const messagePage = z.strictObject({ period: z.uuid(), conversation: z.string().regex(/^[0-9]{1,20}-[0-9]{1,20}$/), before: z.uuid().optional() });
function visible(accountId: string, period: string) {
  return and(eq(items.accountId, accountId), eq(items.period, period), gt(items.expiresAt, new Date()),
    ne(items.status, 'pending'), ne(items.status, 'change'));
}

export async function chatConversations(db: Database, human: Human, ids: Ids, services: SocialServices, input: z.infer<typeof conversationFilter>) {
  return db.transaction(async tx => {
    const { chat } = await privateAccess(tx, human, ids, services, false);
    if (chat.period !== input.period) throw new AppError(409, 'Authorization changed.');
    const pending = sql`bool_or(${items.request} and not ${items.accepted} and ${items.direction}='inbound')`;
    const rows = await tx.select({ conversation: items.conversation }).from(items).where(visible(ids.accountId, chat.period))
      .groupBy(items.conversation).having(input.filter ? sql`${pending} = ${input.filter === 'request'}` : undefined)
      .orderBy(desc(sql`max(${items.createdAt})`), items.conversation);
    return rows.map(row => row.conversation);
  });
}

export async function readChat(db: Database, human: Human, ids: Ids, services: SocialServices, page?: z.infer<typeof messagePage>) {
  return db.transaction(async tx => {
    const { chat } = await privateAccess(tx, human, ids, services, false);
    if (page && chat.period !== page.period) throw new AppError(409, 'Authorization changed.');
    const scope = and(visible(ids.accountId, chat.period), page ? eq(items.conversation, page.conversation) : undefined);
    const cursor = page?.before ? sql`(${items.createdAt},${items.id}) < (select created_at,id from x_chat_items
      where id=${page.before} and account_id=${ids.accountId} and period=${chat.period} and conversation=${page.conversation})` : undefined;
    const rows = await tx.select().from(items).where(and(scope, cursor)).orderBy(desc(items.createdAt), desc(items.id)).limit(51);
    return Promise.all(rows.map(async row => {
      const { id, conversation, direction, createdAt, request, accepted, status } = row;
      const value = JSON.parse(await services.vault.open(row.encrypted, context(row)));
      return { id, conversation, direction, createdAt, request, accepted, acceptance: row.acceptance, status,
        text: String(value.text ?? ''), attachment: !!value.attachment };
    }));
  });
}

async function replyTarget(tx: DatabaseTransaction, human: Human, ids: Ids, services: SocialServices, id: string, lastCredit = false) {
  const { account, chat, tag } = await privateAccess(tx, human, ids, services, true, lastCredit);
  const [target] = await tx.select().from(items).where(and(eq(items.id, id), eq(items.accountId, account.id), eq(items.period, chat.period),
    eq(items.status, 'received'), eq(items.direction, 'inbound'), gt(items.expiresAt, new Date())));
  if (!target) throw new AppError(404, 'Incoming message not found.');
  return { account, target, tag };
}

export async function checkHistory(db: Database, human: Human, ids: Ids, id: string, services: SocialServices) {
  const { account, target } = await db.transaction(tx => replyTarget(tx, human, ids, services, id));
  const session = await sessionFor(db, account, services, target.conversation);
  if (!session || target.request && !target.accepted) throw new AppError(409, 'History is unavailable.');
  await db.transaction(tx => replyTarget(tx, human, ids, services, id));
  const beforeRead = async () => { await db.transaction(tx => replyTarget(tx, human, ids, services, id)); };
  const changes = await recentChanges({ ...session, beforeRead }).catch(() => { throw new AppError(502, 'Could not verify recent X history.'); });
  await db.transaction(async tx => {
    const { chat } = await privateAccess(tx, human, ids, services, true);
    if (chat.period !== target.period) throw new AppError(409, 'Authorization changed.');
    for (const change of changes) {
      if (!change.sequence || !change.createdAt || change.createdAt < +chat.since) continue;
      await recordChange(tx, services, { ...target, direction: change.sender === account.externalId ? 'outbound' : 'inbound' },
        { ...change, sequence: change.sequence }, true);
    }
    await publishEvent(tx, account, 'inbox.x.changed', { accountId: account.id });
  });
}

export async function acceptChat(db: Database, human: Human, ids: Ids, id: string, services: SocialServices, send: typeof fetch = fetch) {
  const { account, target } = await db.transaction(tx => replyTarget(tx, human, ids, services, id));
  if (!target.request) throw new AppError(409, 'Not a request.');
  if (target.accepted) return;
  const session = await sessionFor(db, account, services, target.conversation);
  if (!session) throw new AppError(409, 'Reconnect this account.');
  const scope = and(eq(items.accountId, account.id), eq(items.period, target.period), eq(items.conversation, target.conversation),
    eq(items.direction, 'inbound'), eq(items.request, true), eq(items.status, 'received'));
  const step = await db.transaction(async tx => {
    await replyTarget(tx, human, ids, services, id);
    const rows = await tx.select().from(items).where(scope).for('update');
    if (rows.some(row => row.accepted)) return;
    if (rows.some(row => row.acceptance && row.acceptance !== 'needs_keys')) throw new AppError(409, 'Verify acceptance in X.');
    const next = rows.some(row => row.acceptance === 'needs_keys') ? 'installing' : 'accepting';
    await tx.update(items).set({ acceptance: next }).where(scope);
    return next;
  });
  if (!step) return;
  if (step === 'accepting') {
    try { await acceptRequest(session, send); }
    catch (error) {
      await db.update(items).set({ acceptance: error instanceof Rejected ? null : 'unknown' }).where(scope);
      throw new AppError(409, 'Check request acceptance in X.');
    }
    await db.transaction(async tx => {
      await replyTarget(tx, human, ids, services, id);
      await tx.update(items).set({ acceptance: 'installing' }).where(scope);
    });
  }
  let posted = false;
  try {
    const beforeRead = async () => { await db.transaction(tx => replyTarget(tx, human, ids, services, id)); };
    await installKeys({ ...session, beforeRead }, send, async () => {
      await beforeRead();
      posted = true;
    });
  } catch (error) {
    await db.update(items).set({ acceptance: posted && !(error instanceof Rejected) ? 'unknown' : 'needs_keys' }).where(scope);
    throw new AppError(409, 'Request accepted. Check encryption setup before replying.');
  }
  await db.transaction(async tx => {
    await replyTarget(tx, human, ids, services, id);
    await tx.update(items).set({ accepted: true, acceptance: null }).where(scope);
  });
}

type Reply = z.infer<typeof chatReply>;
type ReplyReceipt = { id: string; status: typeof operations.$inferSelect['status'] };
export function replyChat(db: Database, human: Human, ids: Ids, input: Omit<Reply, 'checkOnly'> & { checkOnly?: undefined },
  services: SocialServices, chat?: Chat): Promise<ReplyReceipt>;
export function replyChat(db: Database, human: Human, ids: Ids, input: Reply, services: SocialServices, chat?: Chat):
  Promise<ReplyReceipt | { status: 'not_found' }>;
export async function replyChat(db: Database, human: Human, ids: Ids, input: Reply, services: SocialServices, chat: Chat = connectedChat()) {
  onlyHuman(human);
  const { organizationId } = await workspaceAccess(db, human, ids.workspaceId, 'compose');
  const digest = await tokenHash(JSON.stringify([ids.workspaceId, ids.accountId, input.id, input.text]));
  const start = await db.transaction(async tx => {
    await lockUsage(tx, organizationId);
    const [prior] = await tx.select().from(operations).where(and(eq(operations.organizationId, organizationId),
      eq(operations.operation, 'x_send'), eq(operations.messageId, input.requestId)));
    if (prior || input.checkOnly) {
      const current = await scoped(tx, human, ids, 'compose', services);
      if (!prior) return { prior: { status: 'not_found' as const } };
      if (prior.actor !== human.id || !prior.requestDigest || prior.period !== current.chat?.period ||
        await services.vault.open(prior.requestDigest, `x-request:${organizationId}:${prior.id}`) !== digest) {
        throw new AppError(409, 'This request identifier was used for another reply.');
      }
      return { prior: { id: prior.id, status: prior.status } };
    }
    const { account, target } = await replyTarget(tx, human, ids, services, input.id);
    if (target.request && !target.accepted) throw new AppError(409, 'Accept this request before replying.');
    const id = crypto.randomUUID();
    await tx.insert(operations).values({ ...ids, id, organizationId, operation: 'x_send', externalId: account.externalId,
      messageId: input.requestId, actor: human.id, application: services.config.social.x.id, period: target.period, status: 'preparing',
      requestDigest: await services.vault.seal(digest, `x-request:${organizationId}:${id}`) });
    return { account, target, id };
  });
  if (start.prior) return start.prior;
  const { account, target, id } = start;
  const { conversation, period } = target;
  const { config } = services;
  try {
    if (config.mode === 'cloud') await accrueMonthlyCredits(db, organizationId);
    const session = await sessionFor(db, account, services, conversation);
    if (!session) throw new AppError(409, 'Reconnect this X account.');
    await db.transaction(tx => replyTarget(tx, human, ids, services, input.id));
    const beforeRead = async () => { await db.transaction(tx => replyTarget(tx, human, ids, services, input.id)); };
    const prepared = await chat.prepare({ ...session, beforeRead }, input.text).catch(() => { throw new AppError(409, 'Could not verify encryption for this conversation.'); });
    const reserved = await db.transaction(async tx => {
      await lockUsage(tx, organizationId);
      const { tag, target: current } = await replyTarget(tx, human, ids, services, input.id);
      if (current.period !== period || current.conversation !== conversation || current.request && !current.accepted) throw new AppError(409, 'Reply target changed.');
      const [claimed] = await tx.update(operations).set({ status: 'sending', tag,
        echoDigest: prepared.eventB64 ? await echoDigest(config.xActivity!.webhook, conversation, prepared.eventB64) : null })
        .where(and(eq(operations.id, id), eq(operations.status, 'preparing'))).returning();
      if (!claimed) throw new AppError(409, 'Reply preparation expired.');
      if (!await reserveCredits(tx, { id, organizationId, subjectId: id, operation: 'x_send', provider: 'x',
        cost: costOfDM(config)!, policy: config.policy?.version ?? 'self-hosted' })) {
        await tx.update(operations).set({ status: 'failed' }).where(eq(operations.id, id));
        await pauseUnaffordable(tx, organizationId);
        return false;
      }
      const scope = { ...ids, id, organizationId };
      await tx.insert(items).values({ ...scope, externalId: account.externalId, period, conversation, messageId: prepared.messageId, direction: 'outbound',
        encrypted: await services.vault.seal(JSON.stringify({ text: input.text }), context(scope)), status: 'sending', expiresAt: new Date(Date.now() + retention) });
      const [currentAccess] = await tx.select({ state: access.state }).from(access).where(eq(access.accountId, account.id));
      return { lastCredit: currentAccess.state === 'paused' };
    });
    if (!reserved) throw new AppError(409, 'Insufficient credits.');
    let outcome: 'sent' | 'failed' | 'uncertain' = 'sent';
    let sequence: string | undefined;
    let attempted = false;
    try {
      // Only a pause caused by this reservation can bypass subscription references, never write authorization.
      await db.transaction(async tx => {
        const { target: current } = await replyTarget(tx, human, ids, services, input.id, reserved.lastCredit);
        if (current.period !== period || current.conversation !== conversation || current.request && !current.accepted) throw new Rejected();
        const [claim] = await tx.select({ id: operations.id }).from(operations).where(and(eq(operations.id, id), eq(operations.status, 'sending')));
        if (!claim) throw new Rejected();
      });
      attempted = true;
      sequence = await chat.send(session, prepared);
    } catch (error) { outcome = !attempted || error instanceof Rejected ? 'failed' : 'uncertain'; }
    return await db.transaction(async tx => {
      await lockUsage(tx, organizationId);
      const changed = await finishSend(tx, id, outcome);
      const [receipt] = await tx.select({ status: operations.status }).from(operations).where(eq(operations.id, id));
      if (changed || receipt.status === 'sent' && sequence) {
        const [current] = await tx.select({ state: access.state, period: access.period }).from(access).where(eq(access.accountId, account.id));
        const active = current?.state === 'active' && current.period === period;
        if (receipt.status === 'sent') await updateReplyContent(tx, services.vault, id, 'sent', { sequence, deadline: active ? undefined : new Date(0) });
        else if (receipt.status === 'failed' || receipt.status === 'uncertain') await updateReplyContent(tx, services.vault, id, receipt.status);
        await publishEvent(tx, account, 'inbox.x.changed', { accountId: account.id });
      }
      return { id, status: receipt.status };
    });
  } catch (error) {
    await db.update(operations).set({ status: 'failed' }).where(and(eq(operations.id, id), eq(operations.status, 'preparing')));
    throw error;
  }
}

export const reconciliation = z.strictObject({ id: z.uuid(), outcome: z.enum(['sent','failed']),
  evidence: z.literal('verified_in_x'), confirm: z.literal(true) });

async function originAdmin(tx: DatabaseTransaction, human: Human, ids: Ids | null) {
  onlyHuman(human);
  if (!ids) return (await adminFor(tx, human)).organizationId;
  const workspace = await workspaceAccess(tx, human, ids.workspaceId, 'manage');
  if (workspace.role !== 'admin' || !canAccessAccount(workspace, ids.accountId)) throw new AppError(403, 'An administrator is required.');
  return workspace.organizationId;
}

function originScope(ids: Ids | null, organizationId: string) {
  return and(eq(operations.organizationId, organizationId), eq(operations.operation, 'x_send'),
    ids ? and(eq(operations.workspaceId, ids.workspaceId), eq(operations.accountId, ids.accountId)) : undefined);
}

export function unresolvedSends(db: Database, human: Human, ids: Ids | null) {
  return db.transaction(async tx => {
    const org = await originAdmin(tx, human, ids);
    return tx.select({ id: operations.id, createdAt: operations.createdAt, ...(!ids && { accountId: operations.accountId }) }).from(operations)
      .where(and(originScope(ids, org), eq(operations.status, 'uncertain'))).orderBy(operations.createdAt);
  });
}

export function reconcileSend(db: Database, human: Human, ids: Ids | null, raw: z.infer<typeof reconciliation>) {
  const input = reconciliation.parse(raw);
  return db.transaction(async tx => {
    const organizationId = await originAdmin(tx, human, ids);
    await lockUsage(tx, organizationId);
    const [record] = await tx.select().from(operations).where(and(originScope(ids, organizationId), eq(operations.id, input.id))).for('update');
    if (!record) throw new AppError(404, 'Reply not found.');
    if (record.status === input.outcome) return;
    if (record.status !== 'uncertain') throw new AppError(409, 'Reply is not awaiting reconciliation.');
    await finishSend(tx, record.id, input.outcome);
    await tx.update(items).set({ status: input.outcome }).where(and(eq(items.id, record.id), inArray(items.status, ['sending','uncertain'])));
    await tx.insert(auditLogs).values({ actorId: human.id, organizationId,
      action: `x_chat.${input.evidence}.${input.outcome}`, subjectId: record.id });
    if (ids) await publishEvent(tx, { ...ids, organizationId, id: record.id }, 'inbox.x.changed', { accountId: ids.accountId });
  });
}
