import { and, arrayContains, desc, eq, gt, inArray, lte, ne, sql } from 'drizzle-orm';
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
import { affordable, consentVersion, costOfDM, numeric } from './x-consent.ts';
import { echoDigest, finishSend, lockUsage } from './x-receipts.ts';

export const retention = 7 * 86400000;
export type Item = typeof items.$inferSelect;
export function context(item: Pick<Item, 'id' | 'organizationId' | 'workspaceId' | 'accountId'>) {
  return `x-chat:${item.organizationId}:${item.workspaceId}:${item.accountId}:${item.id}`;
}
// A queued outbound envelope and the local reply may both need the same provider sequence.
const outboundQueue = 'out:';
const delivery = z.object({ data: z.object({ event_type: z.enum(['chat.received','chat.sent']), event_uuid: z.string().min(1).max(80),
  tag: z.uuid(), filter: z.strictObject({ user_id: z.string().regex(numeric), qualifiers: z.strictObject({ conversation_type: z.literal('direct') }).optional() }),
  created_at: z.iso.datetime({ offset: true }), payload: chatPayload }) });

export async function stageChat(db: Database, config: Config, raw: unknown) {
  const version = consentVersion(config);
  if (!config.social.x) return;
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
    inbound === (payload.sender_id === user) || Math.max(+createdAt, +at) > now + 30000) return;
  await db.transaction(async tx => {
    let origin: typeof xOperations.$inferSelect | undefined;
    if (!inbound && !payload.is_message_request) {
      const digest = await echoDigest(config.xActivity.webhook, payload.conversation_id, payload.encoded_event);
      [origin] = await tx.select().from(xOperations).where(and(eq(xOperations.application, config.social.x.id),
        eq(xOperations.tag, event.tag), eq(xOperations.externalId, user), eq(xOperations.echoDigest, digest),
        eq(xOperations.operation, 'x_send'), inArray(xOperations.status, ['sending','uncertain','sent']))).limit(1);
      if (origin) {
        await lockUsage(tx, origin.organizationId);
        await finishSend(tx, origin.id, 'sent');
      }
    }
    const timely = Math.min(+createdAt, +at) >= now - retention;
    if ((!version || !timely) && !origin) return;
    const targets = !version || !timely ? [] : await tx.select({ ref: xReferences, account: socialAccounts, chat: access }).from(subs)
      .innerJoin(xReferences, eq(xReferences.subscriptionId, subs.id)).innerJoin(access, and(eq(access.accountId, xReferences.accountId), eq(access.period, xReferences.period)))
      .innerJoin(socialAccounts, eq(socialAccounts.id, access.accountId)).innerJoin(workspaces, eq(workspaces.id, access.workspaceId))
      .innerJoin(organizations, eq(organizations.id, access.organizationId)).where(and(eq(subs.tag, event.tag), eq(subs.application, config.social.x.id),
        eq(subs.webhook, config.xActivity.webhook), eq(subs.event, type), eq(subs.desired, true), ne(subs.observed, 'absent'),
        eq(subs.externalId, user), eq(socialAccounts.externalId, user), eq(socialAccounts.provider, 'x'),
        eq(socialAccounts.status, 'connected'), eq(access.state, 'active'), eq(access.consent, version), eq(workspaces.status, 'active'),
        eq(organizations.status, 'active'))).orderBy(access.organizationId, access.accountId).for('share', { of: access });
    if (!targets.length && !origin) return;
    const vault = await createVault(config.encryptionKey);
    const deliveries = new Map<string, boolean>();
    let originalEligible = false;
    for (const { ref, account, chat } of targets) {
      if (Math.min(+createdAt,+at) < Math.max(+ref.since,+chat.since) || !chatScopes.every(scope => account.scopes.includes(scope)) ||
          !(await entitlement(tx, ref.organizationId, config.mode)).xChat) continue;
      if (origin?.accountId === account.id) {
        if (origin.period !== chat.period) continue;
        originalEligible = true;
      }
      if (!deliveries.has(ref.organizationId)) {
        const [fresh] = await tx.insert(xOperations).values({ organizationId: ref.organizationId, externalId: user,
          application: config.social.x.id, operation: 'x_event', messageId: JSON.stringify([config.social.x.id, event.event_uuid]) })
          .onConflictDoNothing().returning({ id: xOperations.id });
        deliveries.set(ref.organizationId, !!fresh);
      }
      if (!deliveries.get(ref.organizationId)) continue;
      const scope = { id: crypto.randomUUID(), organizationId: ref.organizationId, workspaceId: ref.workspaceId, accountId: ref.accountId };
      await tx.insert(items).values({ ...scope, externalId: user, period: chat.period,
        sequence: inbound ? payload.id : outboundQueue + payload.id, conversation: payload.conversation_id,
        request: payload.is_message_request, direction: inbound ? 'inbound' : 'outbound', createdAt, expiresAt: new Date(+createdAt + retention),
        tag: event.tag, targets: origin?.accountId === account.id ? [origin.id] : null,
        status: 'pending', encrypted: await vault.seal(JSON.stringify(payload), context(scope)) }).onConflictDoNothing();
    }
    // Exact authenticated bytes can settle offline. Without an authorized decoder, keep no reply body.
    if (origin) await updateReplyContent(tx, vault, origin.id, 'sent', {
      sequence: payload.id, deadline: originalEligible ? undefined : new Date(0), conversation: payload.conversation_id, period: origin.period,
    });
  });
}

export async function sessionFor(db: Database, account: SocialAccount, services: SocialServices, conversation: string) {
  const { config } = services;
  if (!consentVersion(config) || !directPair(conversation, account.externalId)) return;
  const credential = await credentialFor(db, account, services.adapters.x!, config.social.x, services.vault);
  if (credential.kind !== 'ready' || !chatScopes.every(scope => credential.credential.scopes.includes(scope))) return;
  return { token: credential.credential.accessToken, conversation, user: account.externalId, settings: config.xActivity! };
}

async function chargeReceipt(tx: DatabaseTransaction, services: SocialServices, item: Item, messageId: string) {
  const { organizationId, externalId } = item;
  const [record] = await tx.insert(xOperations).values({ organizationId, externalId, operation: 'x_receive', messageId })
    .onConflictDoNothing().returning();
  if (!record) return false;
  const cost = costOfDM(services.config);
  if (cost === undefined || !await reserveCredits(tx, { id: record.id, organizationId, subjectId: item.id, provider: 'x',
    operation: 'x_receive', cost, policy: services.config.policy?.version ?? 'self-hosted' })) {
    await tx.delete(xOperations).where(eq(xOperations.id, record.id));
    await pauseUnaffordable(tx, organizationId);
    return false;
  }
  if (cost) await settleCredits(tx, record.id, true);
  return true;
}

type Mutation = { edit?: string; deleted?: string[]; text: string; sequence: string; createdAt?: number; expiresAt?: Date };
export async function recordChange(tx: DatabaseTransaction, services: SocialServices, source: Item, change: Mutation, history = false) {
  let targets = change.deleted ?? (change.edit ? [change.edit] : []);
  if (!targets.length || !numeric.test(change.sequence) || !targets.every(value => numeric.test(value))) return;
  const { accountId, workspaceId, organizationId, externalId, period, conversation, direction } = source;
  const scope = and(eq(items.accountId, accountId), eq(items.period, period), eq(items.conversation, conversation));
  const createdAt = new Date(change.createdAt ?? source.createdAt);
  const now = new Date();
  const matches = await tx.select().from(items).where(and(scope, inArray(items.sequence, targets),
    change.edit ? eq(items.direction, direction) : undefined, inArray(items.status, ['received','sent']))).for('update');
  if (history) {
    targets = matches.filter(row => row.expiresAt > now).map(row => row.sequence!);
    if (!targets.length) return;
  }
  const buffered = and(scope, eq(items.status, 'change'), eq(items.request, false),
    sql`${items.targets} && ARRAY[${sql.join(targets.map(value => sql`${value}`), sql`, `)}]::text[]`);
  if (change.deleted) {
    await tx.delete(items).where(and(scope, inArray(items.sequence, targets), ne(items.status, 'change')));
    await tx.delete(items).where(buffered);
  } else {
    const target = matches[0];
    if (target) {
      if (target.expiresAt <= now || BigInt(target.targets?.[0] ?? 0) >= BigInt(change.sequence)) return;
      await tx.delete(items).where(buffered);
      const encrypted = await services.vault.seal(JSON.stringify({ text: change.text }), context(target));
      await tx.update(items).set({ encrypted, targets: [change.sequence] }).where(eq(items.id, target.id));
      return;
    }
    const [newer] = await tx.select({ id: items.id }).from(items).where(and(scope, eq(items.status, 'change'),
      arrayContains(items.targets, targets), sql`(${items.request} or ${items.sequence}::numeric >= ${change.sequence}::numeric)`)).limit(1);
    if (newer) return;
    await tx.delete(items).where(buffered);
  }
  // Only an out-of-order live edit needs a temporary body. Deletions carry no content.
  const expiresAt = new Date(Math.min(+createdAt + (change.deleted ? retention : 300000), change.expiresAt?.getTime() ?? Infinity));
  if (expiresAt <= now) return;
  const entry = { accountId, workspaceId, organizationId, id: crypto.randomUUID() };
  const encrypted = await services.vault.seal(JSON.stringify(change.deleted ? {} : { text: change.text }), context(entry));
  await tx.insert(items).values({ ...entry, externalId, period, conversation, direction, status: 'change', sequence: change.sequence,
    targets, request: !!change.deleted, encrypted, createdAt, expiresAt }).onConflictDoNothing();
}

type Vault = SocialServices['vault'];
async function latestChange(tx: DatabaseTransaction, vault: Vault, item: Item) {
  const [latest] = await tx.select().from(items).where(and(eq(items.accountId, item.accountId), eq(items.period, item.period),
    eq(items.conversation, item.conversation), eq(items.status, 'change'), gt(items.expiresAt, new Date()), arrayContains(items.targets, [item.sequence!]),
    sql`(${items.request} or ${items.direction} = ${item.direction})`))
    .orderBy(desc(items.request), desc(sql`${items.sequence}::numeric`)).limit(1);
  if (!latest) return;
  if (latest.request) return null;
  return { sequence: latest.sequence!, value: JSON.parse(await vault.open(latest.encrypted, context(latest))) as { text: string } };
}

export async function expireChatItem(tx: DatabaseTransaction, vault: Vault, item: Item) {
  const expiresAt = new Date(+item.createdAt + retention);
  if (expiresAt <= new Date() || (!item.sequence && !item.messageId)) {
    await tx.delete(items).where(eq(items.id, item.id));
    return;
  }
  await tx.update(items).set({ status: 'change', encrypted: await vault.seal('{}', context(item)), request: true,
    sequence: item.sequence, targets: item.sequence ? [item.sequence] : null, expiresAt }).where(eq(items.id, item.id));
}

async function mergeReply(tx: DatabaseTransaction, vault: Vault, item: Item, sequence?: string, deadline?: Date) {
  if (item.sequence && sequence && item.sequence !== sequence ||
      !['sending','uncertain','sent'].includes(item.status)) return;
  if (!item.sequence && sequence) {
    const [occupied] = await tx.select({ id: items.id }).from(items).where(and(eq(items.accountId, item.accountId), eq(items.sequence, sequence)));
    if (occupied) return;
    item = { ...item, sequence };
  }
  const expiresAt = deadline && deadline < item.expiresAt ? deadline : item.expiresAt;
  const change = item.sequence ? await latestChange(tx, vault, item) : undefined;
  if (change === null) {
    await tx.delete(items).where(eq(items.id, item.id));
    return;
  }
  if (expiresAt <= new Date()) {
    await expireChatItem(tx, vault, item);
    return;
  }
  const newer = change && BigInt(change.sequence) > BigInt(item.targets?.[0] ?? 0);
  if (change) await tx.delete(items).where(and(eq(items.accountId, item.accountId), eq(items.period, item.period),
    eq(items.conversation, item.conversation), eq(items.status, 'change'), eq(items.request, false), arrayContains(items.targets, [item.sequence!])));
  await tx.update(items).set({ status: 'sent', sequence: item.sequence, expiresAt,
    ...(newer && { targets: [change.sequence], encrypted: await vault.seal(JSON.stringify(change.value), context(item)) }),
  }).where(eq(items.id, item.id));
}

export async function updateReplyContent(tx: DatabaseTransaction, vault: Vault, id: string, outcome: 'sent' | 'failed' | 'uncertain',
  match?: { sequence?: string; deadline?: Date; conversation?: string; period?: string | null }) {
  const [item] = await tx.select().from(items).where(and(eq(items.id, id), eq(items.direction, 'outbound'),
    match?.conversation ? eq(items.conversation, match.conversation) : undefined,
    match?.period ? eq(items.period, match.period) : undefined)).for('update');
  if (!item) return;
  if (outcome === 'sent') await mergeReply(tx, vault, item, match?.sequence, match?.deadline);
  else if (item.status === 'sending' || item.status === 'uncertain') await tx.update(items).set({ status: outcome }).where(eq(items.id, item.id));
}

async function apply(tx: DatabaseTransaction, services: SocialServices, item: Item, decoded: Decoded) {
  const remove = () => tx.delete(items).where(eq(items.id, item.id));
  if (decoded.deleted || decoded.edit) {
    await remove();
    await recordChange(tx, services, item, { ...decoded, sequence: item.sequence! });
    return;
  }
  const expiresAt = decoded.expiresAt && decoded.expiresAt < item.expiresAt ? decoded.expiresAt : item.expiresAt;
  if (decoded.messageId) {
    const [existing] = await tx.select().from(items).where(and(eq(items.accountId, item.accountId), eq(items.direction, item.direction),
      eq(items.messageId, decoded.messageId))).for('update');
    if (existing) {
      await remove();
      if (item.direction === 'outbound' && (!item.targets || item.targets[0] === existing.id) &&
          existing.conversation === item.conversation && existing.period === item.period &&
          (!existing.sequence || existing.sequence === item.sequence)) {
        await finishSend(tx, existing.id, 'sent');
        await mergeReply(tx, services.vault, existing, item.sequence!, expiresAt);
      }
      return;
    }
  }
  // An echo known to be ours must not import the reply again after the original body is purged.
  if (item.targets) { await remove(); return; }
  const change = await latestChange(tx, services.vault, item);
  if (change === null) { await remove(); return; }
  if (expiresAt <= new Date()) {
    await remove();
    await recordChange(tx, services, item, { sequence: item.sequence!, deleted: [item.sequence!], text: '' });
    return;
  }
  // An unrelated signed message must not replace a row already using the provider sequence.
  if (item.direction === 'outbound' && (await tx.select({ id: items.id }).from(items)
    .where(and(eq(items.accountId, item.accountId), eq(items.sequence, item.sequence!))).limit(1)).length) {
    await remove();
    return;
  }
  if (change) await tx.delete(items).where(and(eq(items.accountId, item.accountId), eq(items.period, item.period),
    eq(items.status, 'change'), eq(items.request, false), arrayContains(items.targets, [item.sequence!])));
  await tx.update(items).set({ claim: null, status: item.direction === 'inbound' ? 'received' : 'sent', sequence: item.sequence, messageId: decoded.messageId, expiresAt,
    targets: change ? [change.sequence] : null,
    encrypted: await services.vault.seal(JSON.stringify(change?.value ?? { text: decoded.text, attachment: decoded.attachment }), context(item)) }).where(eq(items.id, item.id));
}

type Group = { org: string; user: string; sequence: string };
async function eligible(tx: DatabaseTransaction, services: SocialServices, group: Group, claim: string) {
  const { config } = services;
  const version = consentVersion(config);
  if (!version || !(await entitlement(tx, group.org, config.mode ?? 'self-hosted')).xChat) return [];
  const now = new Date();
  const rows = await tx.select({ item: items, account: socialAccounts }).from(items)
    .innerJoin(access, and(eq(access.accountId, items.accountId), eq(access.period, items.period)))
    .innerJoin(socialAccounts, eq(socialAccounts.id, items.accountId))
    .innerJoin(workspaces, eq(workspaces.id, items.workspaceId)).innerJoin(organizations, eq(organizations.id, items.organizationId))
    .innerJoin(xReferences, and(eq(xReferences.accountId, items.accountId), eq(xReferences.period, items.period)))
    .innerJoin(subs, and(eq(subs.id, xReferences.subscriptionId), eq(subs.tag, items.tag)))
    .where(and(eq(items.claim, claim), eq(items.status, 'pending'), gt(items.dueAt, now), gt(items.expiresAt, now),
      eq(items.organizationId, group.org), eq(items.externalId, group.user), eq(items.sequence, group.sequence),
      eq(access.state, 'active'), eq(access.consent, version), lte(access.since, items.createdAt), lte(xReferences.since, items.createdAt),
      eq(workspaces.status, 'active'), eq(organizations.status, 'active'), eq(socialAccounts.status, 'connected'),
      eq(socialAccounts.provider, 'x'), eq(socialAccounts.externalId, group.user), eq(subs.externalId, group.user),
      eq(subs.application, config.social.x.id), eq(subs.webhook, config.xActivity!.webhook), eq(subs.desired, true),
      sql`${subs.event} = case when ${items.direction}='inbound' then 'chat.received' else 'chat.sent' end`,
      inArray(subs.observed, ['present','error']), sql`${subs.remoteId} is not null`, gt(subs.expiresAt, now)))
    .orderBy(items.accountId).for('update', { of: access });
  if (rows.length && !await affordable(tx, group.org, costOfDM(config)!)) {
    await pauseUnaffordable(tx, group.org);
    return [];
  }
  return rows.filter(({ account }) => chatScopes.every(scope => account.scopes.includes(scope)));
}

export async function processChat(db: Database, services: SocialServices, chat: Chat = connectedChat()) {
  if (!consentVersion(services.config)) return;
  const pending = await db.selectDistinct({ org: items.organizationId, user: items.externalId, sequence: items.sequence })
    .from(items).where(and(eq(items.status, 'pending'), lte(items.dueAt, new Date()))).limit(25);
  for (const { org, user, sequence } of pending) {
    if (!sequence) continue;
    if (services.config.mode === 'cloud') await accrueMonthlyCredits(db, org);
    const group = { org, user, sequence };
    const claim = crypto.randomUUID();
    const claimed = await db.update(items).set({ claim, dueAt: new Date(Date.now() + 120000) }).where(and(
      eq(items.organizationId, org), eq(items.externalId, user), eq(items.sequence, sequence),
      eq(items.status, 'pending'), lte(items.dueAt, new Date()))).returning({ id: items.id });
    if (!claimed.length) continue;
    // Never hold row locks or a pool connection across refresh or XDK I/O.
    const candidates = () => db.transaction(tx => eligible(tx, services, group, claim));
    let decoded: Decoded | undefined;
    for (const { account, item } of await candidates()) {
      try {
        const session = await sessionFor(db, account, services, item.conversation);
        if (!session || !(await candidates()).some(row => row.item.id === item.id)) continue;
        const payload = chatPayload.parse(JSON.parse(await services.vault.open(item.encrypted, context(item))));
        const beforeRead = async () => {
          if (!(await candidates()).some(row => row.item.id === item.id)) throw new Error('Delivery authorization ended');
        };
        decoded = await chat.decode({ ...session, beforeRead }, payload);
        break;
      } catch { /* Another authorized connection may have a usable grant. */ }
    }
    await db.transaction(async tx => {
      await lockUsage(tx, org);
      const active = await eligible(tx, services, group, claim);
      const owned = and(eq(items.claim, claim), eq(items.status, 'pending'));
      if (!active.length) {
        // An early webhook waits sealed until inventory verifies its tag. Revoked periods are discarded.
        await tx.delete(items).where(and(owned, sql`not exists (select 1 from x_chat_access a where a.account_id=${items.accountId}
          and a.period=${items.period} and a.state='active')`));
        await tx.update(items).set({ claim: null, dueAt: new Date(Date.now() + 30000) }).where(owned);
        return;
      }
      const { item } = active[0];
      if (!decoded) {
        const attempts = item.attempts + 1;
        await tx.update(items).set({ attempts, claim: null, status: attempts >= 5 ? 'failed' : 'pending',
          dueAt: new Date(Date.now() + 30000 * 2 ** attempts * (1 + Math.random() / 4)) }).where(owned);
        return;
      }
      const locked = await tx.select({ id: items.id }).from(items).where(owned).for('update');
      if (!locked.some(row => row.id === item.id)) return;
      const providerSequence = sequence.startsWith(outboundQueue) ? sequence.slice(outboundQueue.length) : sequence;
      if (item.direction === 'inbound' && decoded.expiresAt && decoded.expiresAt <= new Date()) {
        await tx.delete(items).where(owned);
        if (!decoded.edit && !decoded.deleted) for (const row of active) {
          await recordChange(tx, services, row.item, { sequence, deleted: [sequence], text: '' });
        }
        return;
      }
      if (item.direction === 'inbound' && !decoded.edit && !decoded.deleted &&
          (!decoded.messageId || await latestChange(tx, services.vault, item) === null || !await chargeReceipt(tx, services, item, decoded.messageId))) {
        await tx.delete(items).where(owned);
        return;
      }
      for (const row of active) {
        await apply(tx, services, providerSequence === sequence ? row.item : { ...row.item, sequence: providerSequence }, decoded);
        await publishEvent(tx, row.account, 'inbox.x.changed', { accountId: row.account.id });
      }
      await tx.delete(items).where(owned);
    });
  }
}
