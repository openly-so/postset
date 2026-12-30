import { and, eq, inArray, lte, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { credentialFor, type SocialServices } from '../application/social.ts';
import { entitlement } from '../billing/service.ts';
import { pauseUnaffordable } from '../billing/x-pause.ts';
import type { Database } from '../database/index.ts';
import { organizations, socialAccounts, workspaces, xChatAccess, xChatItems, xReferences, xSubscriptions as subs } from '../database/schema.ts';
import { credentialSchema } from '../social/provider.ts';
import { chatScopes } from '../social/x.ts';
import { chatEvents, consentVersion, numeric, publicEvents } from './x-consent.ts';

const endpoint = 'https://api.x.com/2/activity/subscriptions';
const hour = 3600000;
type Subscription = typeof subs.$inferSelect;
const cancellation = credentialSchema.extend({ accountId: z.uuid() });
const remote = z.object({ subscription_id: z.string().regex(numeric), event_type: z.string(), webhook_id: z.string().optional(),
  tag: z.string().optional(), expires_at: z.iso.datetime({ offset: true }).optional(), filter: z.object({ user_id: z.string().optional(),
    qualifiers: z.record(z.string(), z.string()).optional() }).passthrough() });
const page = z.object({ data: z.array(remote), errors: z.array(z.unknown()).max(0).optional(),
  meta: z.object({ next_token: z.string().optional() }).optional(), next_token: z.string().optional() });
class Limited extends Error { constructor(readonly until: number) { super(); } }

async function syncRemote(sub: Subscription, token: string, send: typeof fetch) {
  const direct = chatEvents.includes(sub.event);
  const filter = { user_id: sub.externalId, ...(direct ? { qualifiers: { conversation_type: 'direct' } } : {}) };
  const request = async (path: string, method = 'GET', body?: object) => {
    const response = await send(endpoint + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (response.status === 429) throw new Limited(Number(response.headers.get('x-rate-limit-reset')) * 1000 || Date.now() + 900000);
    if (!response.ok && !(method === 'DELETE' && response.status === 404)) throw new Error('Activity request rejected');
    return response;
  };
  async function inventory() {
    let cursor: string | undefined;
    let owned: z.infer<typeof remote> | undefined;
    for (let i = 0; i < 50; i++) {
      const query = new URLSearchParams({ user_id: sub.externalId, max_results: '100' });
      if (cursor) query.set('pagination_token', cursor);
      const result = page.parse(await (await request('?' + query)).json());
      for (const row of result.data) {
        if (row.event_type !== sub.event || row.filter.user_id !== sub.externalId) continue;
        if (row.tag !== sub.tag) {
          if (sub.desired || row.subscription_id === sub.remoteId) throw new Error('Unmanaged subscription');
          continue;
        }
        const qualifiers = row.filter.qualifiers ?? {};
        if (owned || row.webhook_id !== sub.webhook || (sub.remoteId && row.subscription_id !== sub.remoteId) ||
            Object.keys(row.filter).some(key => !['user_id','qualifiers'].includes(key)) ||
            (direct ? qualifiers.conversation_type !== 'direct' || Object.keys(qualifiers).length !== 1 : Object.keys(qualifiers).length)) {
          throw new Error('Subscription mismatch');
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
      await request('/' + current.subscription_id, 'DELETE');
      if (await inventory()) throw new Error('Deletion not confirmed');
    }
    return;
  }
  if (!current || !current.expires_at || Date.parse(current.expires_at) < Date.now() + 24 * hour) {
    await request('', 'POST', { event_type: sub.event, filter, webhook_id: sub.webhook, tag: sub.tag,
      expires_at: new Date(Date.now() + 72 * hour).toISOString() });
    current = await inventory();
  }
  if (!current?.expires_at || Date.parse(current.expires_at) <= Date.now()) throw new Error('Subscription not confirmed');
  return current;
}

// Commit ownership and a cancellation credential before doing any remote work. A lost POST can then be identified by tag.
async function refreshReferences(db: Database, services: SocialServices) {
  const { config, vault } = services;
  const webhook = config.xActivity?.webhook;
  const application = config.social.x.id;
  await db.transaction(async tx => {
    if (!(await tx.execute(sql`select pg_try_advisory_xact_lock(810015, 36) as locked`))[0].locked) return;
    const accounts = await tx.select({ account: socialAccounts, chat: xChatAccess }).from(socialAccounts)
      .innerJoin(workspaces, eq(workspaces.id, socialAccounts.workspaceId)).innerJoin(organizations, eq(organizations.id, socialAccounts.organizationId))
      .leftJoin(xChatAccess, eq(xChatAccess.accountId, socialAccounts.id)).where(and(eq(socialAccounts.provider, 'x'),
        eq(socialAccounts.status, 'connected'), eq(workspaces.status, 'active'), eq(organizations.status, 'active'),
        or(eq(socialAccounts.inboxEnabled, true), eq(xChatAccess.state, 'active'))));
    const wanted = new Map<string, Set<string>>();
    const checked = new Set<string>();
    for (const { account, chat } of accounts) {
      const { id: accountId, organizationId, workspaceId, externalId } = account;
      if (chat && chat.application !== application) continue;
      const entitled = (await entitlement(tx, organizationId, config.mode ?? 'self-hosted')).inbox;
      const eligible = entitled && webhook && numeric.test(webhook) && numeric.test(externalId) && account.credentials;
      const events = eligible && account.inboxEnabled && account.scopes.includes('tweet.read') ? [...publicEvents] : [];
      if (chat?.state === 'active') {
        if (!eligible || chat.consent !== consentVersion(config) || !chatScopes.every(scope => account.scopes.includes(scope))) {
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
        if (!sub.cleanup) {
          const value = await vault.open(account.credentials!, `social:${workspaceId}:x:${externalId}`);
          const snapshot = JSON.stringify({ ...JSON.parse(value), accountId });
          await tx.update(subs).set({ cleanup: await vault.seal(snapshot, `x-cleanup:${sub.id}`) }).where(eq(subs.id, sub.id));
        }
      }
    }
    for (const ref of await tx.select().from(xReferences).where(inArray(xReferences.subscriptionId,
      tx.select({ id: subs.id }).from(subs).where(eq(subs.application, application))))) {
      if (!wanted.get(ref.subscriptionId)?.has(ref.accountId)) await tx.delete(xReferences).where(and(
        eq(xReferences.subscriptionId, ref.subscriptionId), eq(xReferences.accountId, ref.accountId)));
    }
    for (const sub of await tx.select().from(subs).where(and(eq(subs.desired, true), eq(subs.application, application)))) {
      if (!wanted.has(sub.id)) await tx.update(subs).set({ desired: false, dueAt: new Date(), pendingAt: new Date(),
        version: sub.version + 1, attempts: 0 }).where(eq(subs.id, sub.id));
    }
  });
}

export async function reconcileActivity(db: Database, services: SocialServices, send: typeof fetch = fetch) {
  const { config, vault } = services;
  await db.delete(xChatItems).where(lte(xChatItems.expiresAt, new Date()));
  await db.update(xChatItems).set({ status: 'uncertain' }).where(and(eq(xChatItems.status, 'sending'),
    lte(xChatItems.createdAt, new Date(Date.now() - 120000))));
  if (!config.social.x) return;
  await refreshReferences(db, services);
  const due = await db.select().from(subs).where(and(eq(subs.application, config.social.x.id), lte(subs.dueAt, new Date()),
    or(eq(subs.desired, true), ne(subs.observed, 'absent')))).orderBy(subs.desired, subs.dueAt).limit(12);
  for (const row of due) {
    let auth: z.infer<typeof cancellation> | undefined;
    try {
      const snapshot = !row.desired && row.cleanup ? cancellation.parse(JSON.parse(await vault.open(row.cleanup, `x-cleanup:${row.id}`))) : undefined;
      const [account] = await db.select().from(socialAccounts).where(and(eq(socialAccounts.provider, 'x'),
        eq(socialAccounts.externalId, row.externalId), eq(socialAccounts.status, 'connected'),
        snapshot ? eq(socialAccounts.id, snapshot.accountId) : inArray(socialAccounts.id, db.select({ id: xReferences.accountId })
          .from(xReferences).where(eq(xReferences.subscriptionId, row.id))))).limit(1);
      const credential = account && await credentialFor(db, account, services.adapters.x!, config.social.x, vault);
      auth = credential?.kind === 'ready' ? { ...credential.credential, accountId: account.id } : snapshot;
    } catch { /* Missing or unusable credentials must never count as a successful removal. */ }
    await db.transaction(async tx => {
      const [sub] = await tx.select().from(subs).where(and(eq(subs.id, row.id), eq(subs.version, row.version), lte(subs.dueAt, new Date())))
        .for('update', { skipLocked: true });
      if (!sub) return;
      try {
        if (!auth || (sub.desired && chatEvents.includes(sub.event) && !chatScopes.every(scope => auth!.scopes.includes(scope)))) {
          throw new Error('Authorization unavailable');
        }
        const observed = await syncRemote(sub, auth.accessToken, send);
        await tx.update(subs).set({ observed: observed ? 'present' : 'absent', attempts: 0, pendingAt: null, updatedAt: new Date(),
          remoteId: observed?.subscription_id ?? null, expiresAt: observed ? new Date(observed.expires_at!) : null,
          cleanup: observed ? await vault.seal(JSON.stringify(auth), `x-cleanup:${sub.id}`) : null,
          tag: observed ? sub.tag : crypto.randomUUID(), dueAt: new Date(Date.now() + 6 * hour) }).where(eq(subs.id, sub.id));
      } catch (error) {
        const age = Date.now() - (sub.pendingAt ?? sub.updatedAt).getTime();
        const delay = Math.min(6 * hour, 30000 * 2 ** Math.min(sub.attempts, 10)) * (1 + Math.random() / 4);
        if (age >= hour || sub.attempts >= 3) console.warn('X Activity reconciliation delayed', { age, attempts: sub.attempts, removal: !sub.desired });
        await tx.update(subs).set({ observed: 'error', attempts: sub.attempts + 1, pendingAt: sub.pendingAt ?? new Date(),
          dueAt: new Date(Math.max(Date.now() + delay, error instanceof Limited ? error.until : 0)) }).where(eq(subs.id, sub.id));
      }
    });
  }
}
