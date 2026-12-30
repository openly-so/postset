import { and, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { credentialFor, type SocialServices } from '../application/social.ts';
import { cancellation, rotateCleanup } from '../application/x-cleanup.ts';
import { entitlement } from '../billing/service.ts';
import { pauseUnaffordable } from '../billing/x-pause.ts';
import type { Database } from '../database/index.ts';
import { organizations, socialAccounts, workspaces, xChatAccess, xChatItems, xOperations, xReferences, xSubscriptions as subs } from '../database/schema.ts';
import { credentialSchema, ProviderError } from '../social/provider.ts';
import { chatScopes } from '../social/x.ts';
import { chatEvents, consentVersion, numeric, publicEvents, verifyActivityApp } from './x-consent.ts';
import { expireChatItem, retention } from './x-delivery.ts';

const endpoint = 'https://api.x.com/2/activity/subscriptions';
const hour = 3600000;
type Subscription = typeof subs.$inferSelect;
const remote = z.object({ subscription_id: z.string().regex(numeric), event_type: z.string(), webhook_id: z.string().optional(),
  tag: z.string().optional(), expires_at: z.iso.datetime({ offset: true }).optional(), filter: z.object({ user_id: z.string().optional(),
    qualifiers: z.record(z.string(), z.string()).optional() }).passthrough() });
const page = z.object({ data: z.array(remote), errors: z.array(z.unknown()).max(0).optional(),
  meta: z.object({ next_token: z.string().optional() }).optional(), next_token: z.string().optional() });
class Limited extends Error { constructor(readonly until: number) { super(); } }
class Unauthorized extends Error {}
class Untrusted extends Error {}

async function syncRemote(sub: Subscription, token: string, send: typeof fetch, appToken?: string,
  pinRemoval?: (id: string) => Promise<void>) {
  const direct = chatEvents.includes(sub.event);
  const filter = { user_id: sub.externalId, ...(direct ? { qualifiers: { conversation_type: 'direct' } } : {}) };
  const request = async (path: string, method = 'GET', body?: object, bearer = token) => {
    const response = await send(endpoint + path, { method, headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (response.status === 429) throw new Limited(Number(response.headers.get('x-rate-limit-reset')) * 1000 || Date.now() + 900000);
    if (response.status === 401 || response.status === 403) {
      if (bearer === appToken) throw new Untrusted();
      throw new Unauthorized();
    }
    if (!response.ok && !(method === 'DELETE' && response.status === 404)) throw new Error('Activity request rejected');
    return response;
  };
  async function inventory(bearer = token) {
    let cursor: string | undefined;
    let owned: z.infer<typeof remote> | undefined;
    for (let i = 0; i < 50; i++) {
      const query = new URLSearchParams({ user_id: sub.externalId, max_results: '100' });
      if (cursor) query.set('pagination_token', cursor);
      const result = page.parse(await (await request('?' + query, 'GET', undefined, bearer)).json());
      for (const row of result.data) {
        if (row.event_type !== sub.event || row.filter.user_id !== sub.externalId) {
          if (appToken && (row.tag === sub.tag || row.subscription_id === sub.remoteId)) throw new Untrusted();
          continue;
        }
        if (row.tag !== sub.tag) {
          if (sub.desired || row.subscription_id === sub.remoteId) throw new Untrusted();
          continue;
        }
        const qualifiers = row.filter.qualifiers ?? {};
        const expired = sub.expiresAt && sub.expiresAt <= new Date();
        if (owned || row.webhook_id !== sub.webhook || (sub.remoteId && row.subscription_id !== sub.remoteId && (!expired || (appToken && !sub.desired))) ||
            Object.keys(row.filter).some(key => !['user_id','qualifiers'].includes(key)) ||
            (direct ? qualifiers.conversation_type !== 'direct' || Object.keys(qualifiers).length !== 1 : Object.keys(qualifiers).length)) {
          throw new Untrusted();
        }
        owned = row;
      }
      cursor = result.meta?.next_token ?? result.next_token;
      if (!cursor) {
        if (result.data.length === 100) throw new Error('Incomplete inventory');
        return owned;
      }
    }
    throw new Error('Incomplete inventory');
  }
  let current = await inventory();
  if (!sub.desired) {
    if (current) {
      if (!sub.remoteId) await pinRemoval?.(current.subscription_id);
      await request('/' + current.subscription_id, 'DELETE');
      if (await inventory()) throw new Error('Deletion not confirmed');
    }
    return;
  }
  if (!current || !current.expires_at || Date.parse(current.expires_at) < Date.now() + 24 * hour) {
    if (appToken && (await inventory(appToken))?.subscription_id !== current?.subscription_id) throw new Untrusted();
    await request('', 'POST', { event_type: sub.event, filter, webhook_id: sub.webhook, tag: sub.tag,
      expires_at: new Date(Date.now() + 72 * hour).toISOString() });
    current = await inventory();
  }
  if (!current?.expires_at || Date.parse(current.expires_at) <= Date.now()) throw new Error('Subscription not confirmed');
  // An app unable to inventory this private grant cannot safely take over its removal.
  if (appToken && (await inventory(appToken))?.subscription_id !== current.subscription_id) throw new Untrusted();
  return current;
}

// Commit ownership before any remote work. A lost POST can then be identified by tag.
async function refreshReferences(db: Database, services: SocialServices) {
  const { config, vault } = services;
  const webhook = config.xActivity?.webhook;
  const application = config.social.x.id;
  await db.transaction(async tx => {
    if (!(await tx.execute(sql`select pg_try_advisory_xact_lock(810015, 36) as locked`))[0].locked) return;
    // Cloud keeps public polling. Only track existing public references for retention and last-reference cleanup.
    const cloud = config.mode === 'cloud';
    if (cloud) await tx.update(subs).set({ cleanup: null }).where(and(
      eq(subs.application, application), inArray(subs.event, chatEvents), isNotNull(subs.cleanup)));
    const managed = cloud ? tx.select({ id: xReferences.accountId }).from(xReferences)
      .innerJoin(subs, eq(subs.id, xReferences.subscriptionId)).where(and(eq(subs.application, application), isNull(xReferences.period))) : undefined;
    const accounts = await tx.select({ account: socialAccounts, chat: xChatAccess }).from(socialAccounts)
      .innerJoin(workspaces, eq(workspaces.id, socialAccounts.workspaceId)).innerJoin(organizations, eq(organizations.id, socialAccounts.organizationId))
      .leftJoin(xChatAccess, eq(xChatAccess.accountId, socialAccounts.id)).where(and(eq(socialAccounts.provider, 'x'),
        eq(socialAccounts.status, 'connected'), eq(workspaces.status, 'active'), eq(organizations.status, 'active'),
        or(managed ? inArray(socialAccounts.id, managed) : eq(socialAccounts.inboxEnabled, true), eq(xChatAccess.state, 'active'))))
      .for('share', { of: socialAccounts });
    const wanted = new Map<string, Set<string>>();
    const keepPublic = new Set<string>();
    const checked = new Set<string>();
    for (const { account, chat } of accounts) {
      const { id: accountId, organizationId, workspaceId, externalId } = account;
      const access = await entitlement(tx, organizationId, config.mode ?? 'self-hosted');
      const eligible = webhook && numeric.test(webhook) && numeric.test(externalId) && account.credentials;
      const publicInbox = access.inbox && account.inboxEnabled && account.scopes.includes('tweet.read');
      if (cloud && publicInbox) keepPublic.add(accountId);
      if (chat && chat.application !== application) continue;
      const events = !cloud && eligible && publicInbox ? [...publicEvents] : [];
      if (chat?.state === 'active') {
        const [live] = await tx.select().from(xChatAccess).where(and(eq(xChatAccess.accountId, accountId),
          eq(xChatAccess.period, chat.period), eq(xChatAccess.state, 'active'))).for('update');
        if (!live) continue;
        if (!access.inbox || !eligible || chat.consent !== consentVersion(config) || !chatScopes.every(scope => account.scopes.includes(scope))) {
          await tx.update(xChatAccess).set({ state: 'off', period: crypto.randomUUID(), updatedAt: new Date() }).where(eq(xChatAccess.period, chat.period));
          await tx.delete(xChatItems).where(and(eq(xChatItems.accountId, accountId), eq(xChatItems.period, chat.period),
            ne(xChatItems.status, 'sending'), ne(xChatItems.status, 'uncertain')));
        } else {
          if (!checked.has(organizationId)) await pauseUnaffordable(tx, organizationId);
          checked.add(organizationId);
          const [active] = await tx.select().from(xChatAccess).where(and(eq(xChatAccess.period, chat.period), eq(xChatAccess.state, 'active')));
          if (active) events.push(...chatEvents);
        }
      }
      for (const event of events) {
        const key = { application, webhook: webhook!, externalId, event };
        const [sub] = await tx.insert(subs).values(key).onConflictDoUpdate({ target: [subs.application, subs.externalId, subs.event, subs.webhook],
          set: { desired: true, dueAt: sql`case when ${subs.desired} then ${subs.dueAt} else now() end`,
            observed: sql`case when ${subs.observed} = 'absent' then 'unknown' else ${subs.observed} end`,
            version: sql`${subs.version} + case when ${subs.desired} then 0 else 1 end` } }).returning();
        if (!wanted.has(sub.id)) wanted.set(sub.id, new Set());
        wanted.get(sub.id)!.add(accountId);
        const period = chatEvents.includes(event) ? chat!.period : null;
        await tx.insert(xReferences).values({ accountId, organizationId, workspaceId, period, subscriptionId: sub.id })
          .onConflictDoUpdate({ target: [xReferences.subscriptionId, xReferences.accountId], set: { period, since: new Date() },
            setWhere: sql`${xReferences.period} is distinct from ${period}::uuid` });
        if (cloud && period) continue;
        const previous = sub.cleanup && await vault.open(sub.cleanup, `x-cleanup:${sub.id}`).then(value => cancellation.parse(JSON.parse(value))).catch(() => undefined);
        if (!account.refreshClaim && (!previous || previous.accountId === accountId || !accounts.some(row => row.account.id === previous.accountId &&
          (period ? row.chat?.state === 'active' : row.account.inboxEnabled)))) {
          const value = await vault.open(account.credentials!, `social:${workspaceId}:x:${externalId}`);
          const next = credentialSchema.parse(JSON.parse(value));
          if (!previous || previous.accountId !== accountId || next.accessToken !== previous.accessToken ||
            next.refreshToken !== previous.refreshToken || next.expiresAt !== previous.expiresAt) {
            const cleanup = await vault.seal(JSON.stringify({ ...next, accountId }), `x-cleanup:${sub.id}`);
            await tx.update(subs).set({ cleanup }).where(eq(subs.id, sub.id));
          }
        }
      }
    }
    for (const ref of await tx.select().from(xReferences).where(inArray(xReferences.subscriptionId,
      tx.select({ id: subs.id }).from(subs).where(eq(subs.application, application))))) {
      if (ref.period === null && keepPublic.has(ref.accountId)) continue;
      if (!wanted.get(ref.subscriptionId)?.has(ref.accountId)) await tx.delete(xReferences).where(and(
        eq(xReferences.subscriptionId, ref.subscriptionId), eq(xReferences.accountId, ref.accountId)));
    }
    for (const sub of await tx.select().from(subs).where(and(eq(subs.desired, true), eq(subs.application, application),
      cloud ? inArray(subs.event, chatEvents) : undefined))) {
      if (!wanted.has(sub.id)) await tx.update(subs).set({ desired: false, dueAt: new Date(), pendingAt: new Date(),
        version: sub.version + 1, attempts: 0 }).where(eq(subs.id, sub.id));
    }
  });
}

async function authorized(db: Database, services: SocialServices, sub: Subscription, accountId: string) {
  const [row] = await db.select({ account: socialAccounts, chat: xChatAccess, ref: xReferences }).from(xReferences)
    .innerJoin(socialAccounts, eq(xReferences.accountId, socialAccounts.id))
    .innerJoin(workspaces, eq(workspaces.id, socialAccounts.workspaceId)).innerJoin(organizations, eq(organizations.id, socialAccounts.organizationId))
    .leftJoin(xChatAccess, eq(xChatAccess.accountId, socialAccounts.id))
    .where(and(eq(xReferences.subscriptionId, sub.id), eq(xReferences.accountId, accountId),
      eq(socialAccounts.status, 'connected'), eq(socialAccounts.provider, 'x'), eq(socialAccounts.externalId, sub.externalId),
      eq(organizations.status, 'active'), eq(workspaces.status, 'active')));
  if (!row) return;
  const access = await entitlement(db, row.account.organizationId, services.config.mode ?? 'self-hosted');
  if (!access.inbox) return;
  if (chatEvents.includes(sub.event)) {
    if (row.chat?.state !== 'active' || row.chat.period !== row.ref.period || row.chat.consent !== consentVersion(services.config) ||
      !chatScopes.every(scope => row.account.scopes.includes(scope))) return;
  } else if (!row.account.inboxEnabled || !row.account.scopes.includes('tweet.read')) return;
  return row.account;
}

async function cancellationToken(db: Database, services: SocialServices, sub: Subscription, saved: z.infer<typeof cancellation>) {
  const { config, vault } = services;
  const adapter = services.adapters.x!;
  const scope = chatEvents.includes(sub.event) ? 'dm.read' : 'tweet.read';
  if (!saved.scopes.includes(scope) || saved.rotation) return;
  if (saved.expiresAt > Date.now() + 120000) return saved;
  const refresh = saved.refreshToken;
  if (!refresh) return saved.expiresAt > Date.now() ? saved : undefined;
  const rotation = crypto.randomUUID();
  const source = await db.transaction(async tx => {
    const [account] = await tx.select().from(socialAccounts).where(and(eq(socialAccounts.id, saved.accountId),
      eq(socialAccounts.provider, 'x'), eq(socialAccounts.externalId, sub.externalId), eq(socialAccounts.status, 'connected'))).for('update');
    if (account?.credentials) {
      const current = credentialSchema.parse(JSON.parse(await vault.open(account.credentials, `social:${account.workspaceId}:x:${sub.externalId}`)));
      if (current.refreshToken === refresh) return { account };
    }
    if (await rotateCleanup(tx, vault, sub, rotation, { consume: refresh, cancellation: sub })) return { account: null };
  });
  if (!source) return;
  if (source.account) {
    const live = await credentialFor(db, source.account, adapter, config.social.x, vault);
    if (live.kind === 'ready' && live.credential.scopes.includes(scope)) return live.credential;
    return;
  }
  const next = await adapter.refresh(config.social.x, saved).catch(async error => {
    if (error instanceof ProviderError && error.temporary) {
      await db.transaction(tx => rotateCleanup(tx, vault, sub, rotation, { replace: credentialSchema.parse(saved) }));
      throw new Limited(Date.now() + 900000);
    }
    throw error;
  });
  if (next.refreshToken === refresh) next.refreshToken = undefined;
  await db.transaction(tx => rotateCleanup(tx, vault, sub, rotation, { replace: next }));
  if (next.scopes.includes(scope)) return next;
}

async function synchronize(db: Database, services: SocialServices, row: Subscription, send: typeof fetch) {
  const { config, vault } = services;
  const lease = crypto.randomUUID();
  // All event types share a paginated inventory. A concurrent delete can shift a row
  // past the cursor and falsely confirm removal. Serialize claims, not network I/O in a transaction.
  const sub = await db.transaction(async tx => {
    const inventory = await tx.select({ until: subs.leaseUntil }).from(subs)
      .where(and(eq(subs.application, row.application), eq(subs.externalId, row.externalId))).orderBy(subs.id).for('update');
    const now = new Date();
    if (inventory.some(item => item.until && item.until > now)) return;
    const [claimed] = await tx.update(subs).set({ lease, leaseUntil: new Date(+now + 90000) }).where(and(
      eq(subs.id, row.id), eq(subs.version, row.version), lte(subs.dueAt, now))).returning();
    return claimed;
  });
  if (!sub) return;
  const owned = and(eq(subs.id, sub.id), eq(subs.version, sub.version), eq(subs.lease, lease));
  try {
    const privateCloud = config.mode === 'cloud' && chatEvents.includes(sub.event);
    if (privateCloud && sub.webhook !== config.xActivity?.webhook) throw new Untrusted();
    const appToken = privateCloud ? await verifyActivityApp(config, send, !sub.desired) : undefined;
    const saved = !privateCloud && !sub.desired && sub.cleanup
      ? cancellation.parse(JSON.parse(await vault.open(sub.cleanup, `x-cleanup:${sub.id}`))) : undefined;
    const refs = sub.desired ? await db.select({ accountId: xReferences.accountId }).from(xReferences)
      .where(eq(xReferences.subscriptionId, sub.id)).orderBy(xReferences.accountId) : [{ accountId: undefined }];
    for (const { accountId } of refs) {
      const account = accountId ? await authorized(db, services, sub, accountId) : undefined;
      const result = account && await credentialFor(db, account, services.adapters.x!, config.social.x, vault).catch(() => undefined);
      const token = sub.desired ? (result?.kind === 'ready' ? result.credential.accessToken : undefined)
        : appToken ?? (saved && (await cancellationToken(db, services, sub, saved))?.accessToken);
      if (!token) continue;
      const valid = and(owned, eq(subs.desired, sub.desired), sql`${subs.leaseUntil} > now()`,
        !sub.desired ? sql`not exists (select 1 from ${xReferences} where ${xReferences.subscriptionId}=${sub.id})` : undefined);
      // A lost creation response can leave the ID unknown. Pin it before DELETE and recheck it on confirmation.
      const pinRemoval = privateCloud && !sub.desired && !sub.remoteId ? async (remoteId: string) => {
        const [savedId] = await db.update(subs).set({ remoteId }).where(and(valid, isNull(subs.remoteId))).returning({ id: subs.id });
        if (!savedId) throw new Untrusted();
        sub.remoteId = remoteId;
      } : undefined;
      const guarded: typeof fetch = async (input, init) => {
        if (accountId && !await authorized(db, services, sub, accountId)) throw new Unauthorized();
        const [current] = await db.select({ id: subs.id }).from(subs).where(valid);
        if (!current) throw new Error('Subscription work expired');
        return send(input, init);
      };
      try {
        const observed = await syncRemote(sub, token, guarded, appToken, pinRemoval);
        await db.update(subs).set({ observed: observed ? 'present' : 'absent', attempts: 0, pendingAt: null, updatedAt: new Date(),
          remoteId: observed?.subscription_id ?? null, expiresAt: observed ? new Date(observed.expires_at!) : null,
          cleanup: observed ? undefined : null,
          tag: observed ? sub.tag : crypto.randomUUID(), dueAt: new Date(Date.now() + 6 * hour) }).where(owned);
        if (observed) await db.update(xChatItems).set({ dueAt: new Date() }).where(and(eq(xChatItems.tag, sub.tag),
          eq(xChatItems.status, 'pending'), isNull(xChatItems.claim), eq(xChatItems.attempts, 0)));
        return;
      } catch (error) {
        if (!(error instanceof Unauthorized)) throw error;
        // A rejected grant must not inherit another workspace's still-working subscription.
        if (sub.desired && account?.credentials && chatEvents.includes(sub.event)) {
          // Revoke only the rejected grant, not a newer token or the account's publishing scopes.
          const eligible = db.select({ id: xReferences.accountId }).from(xReferences)
            .innerJoin(subs, eq(subs.id, xReferences.subscriptionId)).where(owned);
          await db.update(socialAccounts).set({
            scopes: sql`array_remove(array_remove(${socialAccounts.scopes},'dm.read'),'dm.write')`, updatedAt: new Date(),
          }).where(and(eq(socialAccounts.id, account.id), eq(socialAccounts.credentials, account.credentials),
            inArray(socialAccounts.id, eligible)));
        }
      }
    }
    throw new Unauthorized();
  } catch (error) {
    const delay = Math.min(6 * hour, 30000 * 2 ** Math.min(sub.attempts, 10)) * (1 + Math.random() / 4);
    await db.update(subs).set({ observed: 'error', attempts: sub.attempts + 1, pendingAt: sub.pendingAt ?? new Date(),
      expiresAt: error instanceof Untrusted || error instanceof Unauthorized ? null : undefined,
      dueAt: new Date(Math.max(Date.now() + delay, error instanceof Limited ? error.until : 0)) }).where(owned);
  } finally {
    await db.update(subs).set({ lease: null, leaseUntil: null }).where(and(eq(subs.id, row.id), eq(subs.lease, lease)));
  }
}

export async function reconcileActivity(db: Database, services: SocialServices, send: typeof fetch = fetch) {
  const cutoff = new Date(Date.now() - 120000);
  const now = new Date();
  const oldest = new Date(+now - retention);
  await db.delete(xOperations).where(and(eq(xOperations.operation, 'x_event'), lte(xOperations.createdAt, oldest)));
  await db.transaction(async tx => {
    // Keep only an identifier for the remaining replay window, including replies awaiting their sequence.
    const expired = await tx.select().from(xChatItems).where(and(lte(xChatItems.expiresAt, now),
      inArray(xChatItems.status, ['received','sent']), gt(xChatItems.createdAt, oldest))).for('update');
    for (const row of expired) await expireChatItem(tx, services.vault, row);
    await tx.delete(xChatItems).where(lte(xChatItems.expiresAt, now));
  });
  await db.update(xChatItems).set({ status: 'uncertain' }).where(and(eq(xChatItems.status, 'sending'), lte(xChatItems.createdAt, cutoff)));
  await db.update(xOperations).set({ status: sql`case when ${xOperations.status}='sending' then 'uncertain' else 'failed' end` })
    .where(and(inArray(xOperations.status, ['preparing','sending']), lte(xOperations.createdAt, cutoff)));
  if (!services.config.social.x) return;
  await refreshReferences(db, services);
  const due = await db.select().from(subs).where(and(eq(subs.application, services.config.social.x.id), lte(subs.dueAt, new Date()),
    services.config.mode === 'cloud' ? or(eq(subs.desired, false), inArray(subs.event, chatEvents)) : undefined,
    or(eq(subs.desired, true), ne(subs.observed, 'absent')))).orderBy(subs.desired, subs.dueAt).limit(12);
  for (const row of due) await synchronize(db, services, row, send);
  const [risk] = await db.execute(sql`select
    (select count(*)::int from x_subscriptions where application=${services.config.social.x.id}
      and ((not desired and observed='error') or attempts>=3 or pending_at<now()-interval '1 hour')) as delayed,
    (select count(*)::int from x_subscriptions s where not desired and observed<>'absent'
      and pending_at<now()-interval '1 hour') as orphans,
    (select count(*)::int from x_chat_operations where status='uncertain' and created_at<now()-interval '1 hour') as unresolved,
    (select count(*)::int from credit_reservations where operation in ('x_send','x_receive') and created_at>now()-interval '1 minute') as volume`);
  if (risk.delayed || risk.orphans || risk.unresolved || Number(risk.volume) > 1000) console.warn('X Activity requires review', {
    delayed: risk.delayed, orphans: risk.orphans, unresolved: risk.unresolved, operationsPerMinute: risk.volume,
  });
}
