import { and, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { credentialFor, type SocialAccount, type SocialServices } from '../application/social.ts';
import { createVault } from '../auth/secrets.ts';
import { accrueMonthlyCredits, entitlement } from '../billing/service.ts';
import { reserveCredits, settleCredits } from '../billing/usage.ts';
import { pauseUnaffordable } from '../billing/x-pause.ts';
import type { Config } from '../config/index.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { organizations, socialAccounts, workspaces, xChatAccess as access, xChatItems as items, xOperations, xReferences, xSubscriptions as subs } from '../database/schema.ts';
import { publishEvent } from '../publishing/state.ts';
import { chatScopes } from '../social/x.ts';
import { chatPayload, connectedChat, directPair, type Chat, type Decoded } from '../social/x-chat.ts';
import { consentVersion, costOfDM, numeric } from './x-consent.ts';

export const retention = 7 * 86400000;
export type Item = typeof items.$inferSelect;
export function context(item: Pick<Item, 'id' | 'organizationId' | 'workspaceId' | 'accountId'>) {
  return `x-chat:${item.organizationId}:${item.workspaceId}:${item.accountId}:${item.id}`;
}
const delivery = z.object({ data: z.object({ event_type: z.enum(['chat.received','chat.sent']), event_uuid: z.string().min(1).max(80),
  tag: z.uuid(), filter: z.strictObject({ user_id: z.string().regex(numeric), qualifiers: z.strictObject({ conversation_type: z.literal('direct') }).optional() }),
  created_at: z.iso.datetime({ offset: true }), payload: chatPayload }) });

export async function stageChat(db: Database, config: Config, raw: unknown) {
  const version = consentVersion(config);
  if (!version) return;
  const result = delivery.safeParse(raw);
  if (!result.success) return;
  const event = result.data.data;
  const { payload, filter, event_type: type } = event;
  const user = filter.user_id;
  const inbound = type === 'chat.received';
  const createdAt = new Date(payload.created_at);
  const at = new Date(event.created_at);
  const now = Date.now();
  if (!directPair(payload.conversation_id, user) || !payload.conversation_id.split('-').includes(payload.sender_id) ||
    inbound === (payload.sender_id === user) || Math.min(+createdAt, +at) < now - retention || Math.max(+createdAt, +at) > now + 30000) return;
  await db.transaction(async tx => {
    const targets = await tx.select({ ref: xReferences, account: socialAccounts, chat: access }).from(subs)
      .innerJoin(xReferences, eq(xReferences.subscriptionId, subs.id)).innerJoin(access, and(eq(access.accountId, xReferences.accountId), eq(access.period, xReferences.period)))
      .innerJoin(socialAccounts, eq(socialAccounts.id, access.accountId)).innerJoin(workspaces, eq(workspaces.id, access.workspaceId))
      .innerJoin(organizations, eq(organizations.id, access.organizationId)).where(and(eq(subs.tag, event.tag), eq(subs.application, config.social.x.id),
        eq(subs.webhook, config.xActivity.webhook), eq(subs.event, type), eq(subs.desired, true), eq(subs.observed, 'present'),
        gt(subs.expiresAt, new Date()), eq(subs.externalId, user), eq(socialAccounts.externalId, user), eq(socialAccounts.provider, 'x'),
        eq(socialAccounts.status, 'connected'), eq(access.state, 'active'), eq(access.consent, version), eq(workspaces.status, 'active'),
        eq(organizations.status, 'active'))).orderBy(access.organizationId, access.accountId).for('share', { of: access });
    if (!targets.length) return;
    const vault = await createVault(config.encryptionKey);
    for (const { ref, account, chat } of targets) {
      if (Math.min(+createdAt,+at) < Math.max(+ref.since,+chat.since) || !chatScopes.every(scope => account.scopes.includes(scope)) ||
          !(await entitlement(tx, ref.organizationId, config.mode)).inbox) continue;
      const scope = { id: crypto.randomUUID(), organizationId: ref.organizationId, workspaceId: ref.workspaceId, accountId: ref.accountId };
      await tx.insert(items).values({ ...scope, externalId: user, period: chat.period, sequence: payload.id, conversation: payload.conversation_id,
        request: payload.is_message_request, direction: inbound ? 'inbound' : 'outbound', createdAt, expiresAt: new Date(+createdAt + retention),
        status: 'pending', encrypted: await vault.seal(JSON.stringify(payload), context(scope)) }).onConflictDoNothing();
    }
  });
}

export async function sessionFor(db: Database, account: SocialAccount, services: SocialServices, conversation: string) {
  const { config } = services;
  if (!consentVersion(config) || !directPair(conversation, account.externalId)) return;
  const credential = await credentialFor(db, account, services.adapters.x!, config.social.x, services.vault);
  if (credential.kind !== 'ready' || !chatScopes.every(scope => credential.credential.scopes.includes(scope))) return;
  return { token: credential.credential.accessToken, conversation, user: account.externalId, settings: config.xActivity! };
}

export async function debit(tx: DatabaseTransaction, services: SocialServices, organizationId: string, externalId: string,
  operation: 'x_receive' | 'x_send', messageId: string, subjectId: string) {
  const { config } = services;
  const [record] = await tx.insert(xOperations).values({ organizationId, externalId, operation, messageId,
    ...(operation === 'x_send' ? { id: subjectId } : {}) }).onConflictDoNothing().returning();
  if (!record) return 'duplicate';
  const cost = costOfDM(config);
  if (cost === undefined || !await reserveCredits(tx, { id: record.id, organizationId, subjectId, provider: 'x', operation,
    cost, policy: config.policy?.version ?? 'self-hosted' })) {
    await tx.delete(xOperations).where(eq(xOperations.id, record.id));
    await pauseUnaffordable(tx, organizationId);
    return 'insufficient';
  }
  if (operation === 'x_receive' && cost) await settleCredits(tx, record.id, true);
  return 'ok';
}

async function apply(tx: DatabaseTransaction, services: SocialServices, item: Item, decoded: Decoded) {
  const scope = and(eq(items.accountId, item.accountId), eq(items.conversation, item.conversation), eq(items.period, item.period));
  const remove = () => tx.delete(items).where(eq(items.id, item.id));
  if (decoded.deleted || decoded.edit) {
    if (decoded.deleted) await tx.delete(items).where(and(scope, inArray(items.sequence, decoded.deleted)));
    if (decoded.edit) {
      const [target] = await tx.select().from(items).where(and(scope, eq(items.direction, item.direction), eq(items.sequence, decoded.edit)));
      if (target) await tx.update(items).set({ encrypted: await services.vault.seal(JSON.stringify({ text: decoded.text }), context(target)) })
        .where(eq(items.id, target.id));
    }
    await remove();
    return;
  }
  if (decoded.messageId) {
    const [existing] = await tx.select().from(items).where(and(eq(items.accountId, item.accountId), eq(items.direction, item.direction),
      eq(items.messageId, decoded.messageId))).for('update');
    if (existing) {
      await remove();
      if (item.direction === 'outbound' && existing.conversation === item.conversation && existing.period === item.period) {
        await tx.update(items).set({ sequence: item.sequence, status: 'sent' }).where(eq(items.id, existing.id));
        await settleCredits(tx, existing.id, true);
      }
      return;
    }
  }
  const expiresAt = decoded.expiresAt && decoded.expiresAt < item.expiresAt ? decoded.expiresAt : item.expiresAt;
  if (expiresAt <= new Date()) { await remove(); return; }
  await tx.update(items).set({ status: item.direction === 'inbound' ? 'received' : 'sent', messageId: decoded.messageId, expiresAt,
    encrypted: await services.vault.seal(JSON.stringify({ text: decoded.text, attachment: decoded.attachment }), context(item)) }).where(eq(items.id, item.id));
}

export async function processChat(db: Database, services: SocialServices, chat: Chat = connectedChat()) {
  const version = consentVersion(services.config);
  if (!version) return;
  const now = new Date();
  const pending = await db.selectDistinct({ org: items.organizationId, user: items.externalId, sequence: items.sequence })
    .from(items).where(and(eq(items.status, 'pending'), lte(items.dueAt, now))).limit(25);
  for (const { org, user, sequence } of pending) {
    if (!sequence) continue;
    if (services.config.mode === 'cloud') await accrueMonthlyCredits(db, org);
    await db.transaction(async tx => {
      // Do not skip a locked workspace within this group: the last credit buys delivery to every eligible workspace.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${org}, 36))`);
      const group = await tx.select({ item: items, account: socialAccounts, chat: access, workspace: workspaces, org: organizations }).from(items)
        .innerJoin(socialAccounts, eq(socialAccounts.id, items.accountId)).innerJoin(workspaces, eq(workspaces.id, items.workspaceId))
        .innerJoin(organizations, eq(organizations.id, items.organizationId)).innerJoin(access, eq(access.accountId, items.accountId))
        .where(and(eq(items.organizationId, org), eq(items.externalId, user), eq(items.sequence, sequence), eq(items.status, 'pending'),
          lte(items.dueAt, now))).orderBy(items.accountId).for('update', { of: items });
      if (!group.length) return;
      const entitled = (await entitlement(tx, org, services.config.mode ?? 'self-hosted')).inbox;
      const active = group.filter(row => entitled && row.chat.state === 'active' && row.chat.consent === version && row.org.status === 'active' &&
        row.workspace.status === 'active' && row.account.status === 'connected' && row.account.externalId === user && row.chat.period === row.item.period &&
        row.item.createdAt >= row.chat.since && row.item.expiresAt > now && chatScopes.every(scope => row.account.scopes.includes(scope)));
      for (const row of group) if (!active.includes(row)) await tx.delete(items).where(eq(items.id, row.item.id));
      if (!active.length) return;
      const { item, account } = active[0];
      const ids = active.map(row => row.item.id);
      let decoded: Decoded;
      try {
        const session = await sessionFor(db, account, services, item.conversation);
        if (!session) throw new Error('No chat session');
        const payload = chatPayload.parse(JSON.parse(await services.vault.open(item.encrypted, context(item))));
        decoded = await chat.decode(session, payload);
      } catch {
        const attempts = item.attempts + 1;
        await tx.update(items).set({ attempts, status: attempts >= 5 ? 'failed' : 'pending',
          dueAt: new Date(Date.now() + 30000 * 2 ** attempts * (1 + Math.random() / 4)) }).where(inArray(items.id, ids));
        return;
      }
      const current = await tx.select().from(access).where(and(eq(access.state, 'active'), inArray(access.period, active.map(row => row.item.period)))).for('update');
      const deliver = active.filter(row => current.some(connection => connection.period === row.item.period));
      if (!deliver.length) { await tx.delete(items).where(inArray(items.id, ids)); return; }
      if (decoded.expiresAt && decoded.expiresAt <= new Date()) {
        await tx.delete(items).where(inArray(items.id, ids));
        return;
      }
      if (item.direction === 'inbound' && !decoded.edit && !decoded.deleted) {
        const result = await debit(tx, services, org, user, 'x_receive', decoded.messageId ?? sequence, item.id);
        // A replay must not recreate content removed by a deletion or a previous activation.
        if (result !== 'ok') { await tx.delete(items).where(inArray(items.id, ids)); return; }
      }
      for (const row of deliver) {
        await apply(tx, services, row.item, decoded);
        await publishEvent(tx, row.account, 'inbox.x.changed', { accountId: row.account.id });
      }
    });
  }
}
