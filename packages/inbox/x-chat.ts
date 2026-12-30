import { and, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { onlyHuman, requireScope } from '../application/access.ts';
import { AppError, mutableWorkspace, requireActiveWorkspace, workspaceAccess, type Human } from '../application/identity.ts';
import { canAccessAccount, type SocialServices } from '../application/social.ts';
import { requireInboxAccess } from '../application/workspace-capabilities.ts';
import { randomToken, tokenHash } from '../auth/secrets.ts';
import { accrueMonthlyCredits, entitlement } from '../billing/service.ts';
import { settleCredits } from '../billing/usage.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { auditLogs, socialAccounts, socialOAuthAttempts, xChatAccess as access, xChatItems as items, xReferences, xSubscriptions as subs } from '../database/schema.ts';
import { publishEvent } from '../publishing/state.ts';
import { chatScopes } from '../social/x.ts';
import { acceptRequest, connectedChat, recentChanges, Rejected, type Chat } from '../social/x-chat.ts';
import { chatEvents, consentVersion, costOfDM, mayActivate } from './x-consent.ts';
import { context, debit, retention, sessionFor } from './x-delivery.ts';

export const chatAccount = z.object({ workspaceId: z.uuid(), accountId: z.uuid() });
export const chatAction = z.enum(['status','enable','reactivate','disable']);
export const chatReply = z.strictObject({ id: z.uuid(), requestId: z.uuid(), text: z.string().trim().min(1).max(4000) });
type Ids = z.infer<typeof chatAccount>;
type Action = z.infer<typeof chatAction>;
type Management = { state: 'off' | 'pending' | 'active' | 'paused'; sync: 'off' | 'syncing' | 'active' | 'removing' | 'error';
  configured: boolean; cost?: number; consent?: string; url?: string; canManage: boolean; canReply: boolean };

async function scoped(tx: DatabaseTransaction, human: Human, ids: Ids, action: 'read' | 'compose' | 'manage', services: SocialServices) {
  const workspace = action === 'read' ? await workspaceAccess(tx, human, ids.workspaceId) :
    await mutableWorkspace(tx, human, ids.workspaceId, action === 'manage' && human.delegation ? 'approve' : action);
  requireActiveWorkspace(workspace);
  if (!canAccessAccount(workspace, ids.accountId)) throw new AppError(404, 'Account unavailable.');
  const [account] = await tx.select().from(socialAccounts).where(and(eq(socialAccounts.id, ids.accountId),
    eq(socialAccounts.organizationId, workspace.organizationId), eq(socialAccounts.workspaceId, workspace.id), eq(socialAccounts.provider, 'x'))).for('update');
  if (!account) throw new AppError(404, 'Account unavailable.');
  const [chat] = await tx.select().from(access).where(eq(access.accountId, ids.accountId)).for('update');
  const entitled = (await entitlement(tx, workspace.organizationId, services.config.mode ?? 'self-hosted')).inbox;
  if (action !== 'manage' && workspace.role !== 'admin') requireInboxAccess(workspace, entitled);
  const connected = account.status === 'connected' && entitled;
  return { account, workspace, chat, connected };
}

export async function manageChat(db: Database, human: Human, input: Ids & { action: Action; consent?: string }, services: SocialServices): Promise<Management> {
  requireScope(human, 'inbox:x_manage');
  const { config, vault } = services;
  const { workspaceId, accountId, action } = input;
  const version = consentVersion(config);
  return db.transaction(async tx => {
    const { workspace, account, chat, connected } = await scoped(tx, human, input, action === 'status' ? 'read' : 'manage', services);
    const { organizationId } = workspace;
    const canManage = human.delegation ? workspace.role === 'supervisor' : workspace.role === 'admin';
    const configured = !!version && connected;
    const state = chat?.state ?? 'off';
    const next = state === 'paused' ? 'reactivate' : 'enable';
    const binding = JSON.stringify(['x-chat', next, version, human.id, organizationId, workspaceId, accountId, account.externalId, account.generation, chat?.period]);
    const resources = await tx.select().from(subs).where(and(eq(subs.application, config.social.x?.id ?? ''), eq(subs.externalId, account.externalId),
      inArray(subs.event, chatEvents), ne(subs.observed, 'absent')));
    const links = await tx.select().from(xReferences).where(inArray(xReferences.subscriptionId, resources.map(row => row.id)));
    const subscribed = resources.filter(row => row.desired && row.observed === 'present' && row.expiresAt && row.expiresAt > new Date() &&
      row.webhook === config.xActivity?.webhook && links.some(ref => ref.accountId === accountId &&
      ref.period === chat?.period && ref.subscriptionId === row.id)).length === 2;
    const removing = !!chat && resources.some(row => !links.some(ref => ref.subscriptionId === row.id && ref.accountId !== accountId));
    const active = state === 'active' && configured && chat.consent === version && chatScopes.every(scope => account.scopes.includes(scope));
    const response: Management = { configured, canManage, canReply: !human.delegation && active && subscribed && ['admin','editor','supervisor'].includes(workspace.role),
      state: state === 'active' && !active ? 'off' : state,
      sync: resources.some(row => row.observed === 'error') && (active || removing) ? 'error' : active ? subscribed ? 'active' : 'syncing' : removing ? 'removing' : 'off',
      ...(config.mode === 'cloud' ? { cost: costOfDM(config) } : {}) };
    if (action === 'status') {
      if (!human.delegation && canManage && configured && !active) response.consent = await vault.seal(String(Date.now() + 300000), binding);
      return response;
    }
    if (!canManage) throw new AppError(403, 'Only account managers can change this setting.');
    if (action === 'disable') {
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
    const accessRow = { accountId, workspaceId, organizationId, period, application: config.social.x.id, actor: human.id, state: 'pending' as const,
      consent: version, cost, updatedAt: new Date() };
    await tx.insert(access).values(accessRow).onConflictDoUpdate({ target: access.accountId, set: accessRow });
    const stateToken = randomToken(), verifier = randomToken(48);
    const digest = await tokenHash(stateToken);
    await tx.insert(socialOAuthAttempts).values({ workspaceId, organizationId, digest, provider: 'x', userId: human.id,
      verifier: await vault.seal(verifier, `oauth:${digest}`), expiresAt: new Date(Date.now() + 600000),
      chat: { accountId, externalId: account.externalId, generation: account.generation, period, consent: version } });
    await tx.insert(auditLogs).values({ organizationId, actorId: human.id, action: `x_chat.${action}`, subjectId: accountId });
    const url = services.adapters.x!.authorize(config.social.x, { challenge: Buffer.from(await tokenHash(verifier), 'hex').toString('base64url'),
      state: stateToken, redirect: new URL('/api/v1/social/callback/x', config.appUrl).href, xChat: true });
    return { ...response, state: 'pending', url: url.href };
  });
}

async function privateAccess(tx: DatabaseTransaction, human: Human, ids: Ids, services: SocialServices, write: boolean) {
  onlyHuman(human);
  const result = await scoped(tx, human, ids, write ? 'compose' : 'read', services);
  const { account, chat, connected } = result;
  if (!connected || !chat || (chat.state !== 'active' && (write || chat.state !== 'paused')) || chat.consent !== consentVersion(services.config) ||
    !chatScopes.every(scope => account.scopes.includes(scope))) throw new AppError(403, 'Direct messages are not active.');
  return result;
}

export async function readChat(db: Database, human: Human, ids: Ids, services: SocialServices) {
  return db.transaction(async tx => {
    const { chat } = await privateAccess(tx, human, ids, services, false);
    const rows = await tx.select().from(items).where(and(eq(items.accountId, ids.accountId), eq(items.period, chat.period),
      gt(items.expiresAt, new Date()), ne(items.status, 'pending'))).orderBy(desc(items.createdAt)).limit(100);
    return Promise.all(rows.map(async row => {
      const { id, conversation, direction, createdAt, request, accepted, status } = row;
      const value = JSON.parse(await services.vault.open(row.encrypted, context(row)));
      return { id, conversation, direction, createdAt, request, accepted, status, text: String(value.text ?? ''), attachment: !!value.attachment };
    }));
  });
}

async function replyTarget(tx: DatabaseTransaction, human: Human, ids: Ids, services: SocialServices, id: string) {
  const { account, chat } = await privateAccess(tx, human, ids, services, true);
  const [target] = await tx.select().from(items).where(and(eq(items.id, id), eq(items.accountId, account.id), eq(items.period, chat.period),
    eq(items.status, 'received'), eq(items.direction, 'inbound'), gt(items.expiresAt, new Date())));
  if (!target) throw new AppError(404, 'Incoming message not found.');
  return { account, target };
}

export async function checkHistory(db: Database, human: Human, ids: Ids, id: string, services: SocialServices) {
  const { account, target } = await db.transaction(tx => replyTarget(tx, human, ids, services, id));
  const session = await sessionFor(db, account, services, target.conversation);
  if (!session || target.request && !target.accepted) throw new AppError(409, 'History is unavailable.');
  const changes = await recentChanges(session).catch(() => { throw new AppError(502, 'Could not verify recent X history.'); });
  await db.transaction(async tx => {
    const { chat } = await privateAccess(tx, human, ids, services, true);
    if (chat.period !== target.period) throw new AppError(409, 'Authorization changed.');
    const scope = and(eq(items.accountId, ids.accountId), eq(items.period, target.period), eq(items.conversation, target.conversation));
    for (const change of changes) {
      if (change.deleted) await tx.delete(items).where(and(scope, inArray(items.sequence, change.deleted)));
      if (change.edit) {
        const [row] = await tx.select().from(items).where(and(scope, eq(items.sequence, change.edit),
          eq(items.direction, change.sender === account.externalId ? 'outbound' : 'inbound')));
        if (row) await tx.update(items).set({ encrypted: await services.vault.seal(JSON.stringify({ text: change.text }), context(row)) }).where(eq(items.id, row.id));
      }
    }
    await publishEvent(tx, account, 'inbox.x.changed', { accountId: account.id });
  });
}

export async function acceptChat(db: Database, human: Human, ids: Ids, id: string, services: SocialServices) {
  const { account, target } = await db.transaction(tx => replyTarget(tx, human, ids, services, id));
  const session = await sessionFor(db, account, services, target.conversation);
  if (!session || !target.request || target.accepted) throw new AppError(409, 'This request cannot be accepted.');
  try { await acceptRequest(session); }
  catch { throw new AppError(409, 'Check the request and encryption status in X before replying.'); }
  await db.update(items).set({ accepted: true }).where(and(eq(items.accountId, account.id), eq(items.period, target.period), eq(items.conversation, target.conversation)));
}

export async function replyChat(db: Database, human: Human, ids: Ids, input: z.infer<typeof chatReply>, services: SocialServices, chat: Chat = connectedChat()) {
  const { account, target } = await db.transaction(tx => replyTarget(tx, human, ids, services, input.id));
  if (target.request && !target.accepted) throw new AppError(409, 'Accept this request before replying.');
  const { conversation, period } = target;
  if (services.config.mode === 'cloud') await accrueMonthlyCredits(db, account.organizationId);
  const session = await sessionFor(db, account, services, conversation);
  if (!session) throw new AppError(409, 'Reconnect this X account.');
  const prepared = await chat.prepare(session, input.text).catch(() => { throw new AppError(409, 'Could not verify encryption for this conversation.'); });
  const id = crypto.randomUUID();
  const { organizationId, externalId } = account;
  const outcome = await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${organizationId}, 36))`);
    await replyTarget(tx, human, ids, services, input.id);
    const result = await debit(tx, services, organizationId, externalId, 'x_send', input.requestId, id);
    if (result !== 'ok') return result;
    const scope = { ...ids, id, organizationId };
    await tx.insert(items).values({ ...scope, externalId, period, conversation, messageId: prepared.messageId, direction: 'outbound',
      encrypted: await services.vault.seal(JSON.stringify({ text: input.text }), context(scope)), status: 'sending', expiresAt: new Date(Date.now() + retention) });
    return result;
  });
  if (outcome !== 'ok') throw new AppError(409, outcome === 'duplicate' ? 'Reply already submitted.' : 'Insufficient credits.');
  let status: 'sent' | 'failed' | 'uncertain' = 'sent';
  let sequence: string | undefined;
  try { sequence = await chat.send(session, prepared); }
  catch (error) { status = error instanceof Rejected ? 'failed' : 'uncertain'; }
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${organizationId}, 36))`);
    const [existing] = await tx.select().from(items).where(eq(items.id, id)).for('update');
    if (existing?.status === 'sent') { status = 'sent'; return; }
    if (status !== 'uncertain') await settleCredits(tx, id, status === 'sent');
    if (!existing) return;
    if (sequence) await tx.delete(items).where(and(eq(items.accountId, account.id), eq(items.sequence, sequence), eq(items.direction, 'outbound'), ne(items.id, id)));
    await tx.update(items).set({ status, sequence }).where(eq(items.id, id));
    await publishEvent(tx, account, 'inbox.x.changed', { accountId: account.id });
  });
  return { id, status };
}
