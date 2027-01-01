import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { incomingSocial } from '../apps/api/incoming-social.ts';
import { beginConnection, disconnectAccount, finishConnection, listAccounts } from '../packages/application/social.ts';
import { storeSubscription } from '../packages/billing/service.ts';
import { purgeTrash, trashWorkspace } from '../packages/application/workspace-lifecycle.ts';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { rotateStoredSecrets } from '../packages/auth/rotate-secrets.ts';
import { reserveCredits, settleCredits } from '../packages/billing/usage.ts';
import { Rejected } from '../packages/social/x-chat.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { billingCustomers, billingSubscriptions, creditBuckets, creditReservations, organizations, organizationMemberships, planPrices,
  auditLogs, creditLedger, inboxMessages, inboxThreads, socialAccounts, users, workspaces, xChatAccess, xChatItems, xOperations, xReferences, xSubscriptions } from '../packages/database/schema.ts';
import { acceptChat, chatConversations, manageChat, readChat, replyChat, reconcileSend, unresolvedSends } from '../packages/inbox/x-chat.ts';
import { reconcileActivity } from '../packages/inbox/x-activity.ts';
import { context, processChat, recordChange } from '../packages/inbox/x-delivery.ts';
import { xAdapter } from '../packages/social/x.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
test('X: signed events bill each organization once, isolate periods and reconcile a lost deletion', { skip: !database }, async t => {
  const name = 'chat_' + crypto.randomUUID().replaceAll('-', '');
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 8);
  const migrationsFolder = 'packages/database/migrations';
  try {
    await migrate(db, { migrationsFolder });
    const local = postgres(url.href, { max: 1 });
    try {
      for (const migration of ['0039_account_avatars','0038_post_media_alt_text','0037_x_delivery','0036_x_inbox']) {
        await local.unsafe(await readFile(`${migrationsFolder}/rollback/${migration}.sql`, 'utf8'));
      }
    }
    finally { await local.end(); }
    await migrate(db, { migrationsFolder });
    const [owner, other] = await db.insert(users).values(['manager','another'].map(id => ({
      id, name: id, email: `${id}@fixture.invalid`, emailVerified: true,
    }))).returning();
    const key = randomToken();
    const vault = await createVault(key);
    const appGrant = { clientId: 'fixture', appId: '12', webhookId: '55', bearerToken: 'app-only' };
    let validWebhook = true;
    const webhook = () => Response.json({ data: [{ id: '55', url: 'http://localhost:3000/webhooks/x', valid: validWebhook }] });
    t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
      assert.equal(new URL(input).pathname, '/2/webhooks');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer app-only');
      return webhook();
    });
    const config = { ...loadConfig({ APP_URL: 'http://localhost:3000', AUTH_SECRET: randomToken(), POSTSET_ENCRYPTION_KEY: key,
      X_CLIENT_ID: 'fixture', X_CLIENT_SECRET: 'test-signing', X_ACTIVITY_WEBHOOK_ID: '55', X_CHAT_ENABLED: 'true',
      X_ACTIVITY_APP_CREDENTIAL: JSON.stringify(appGrant),
      DATABASE_URL: url.href, X_CHAT_CLIENT_APP_ID: '12', X_CHAT_OWNER_USER_ID: '44', X_CHAT_OWNER_SIGNING_KEY_VERSION: '1', X_CHAT_OWNER_KEYS_BASE64: 'Zml4dHVyZQ==' }, 'node'),
      mode: 'cloud' as const, policy: { version: 'example', costs: { x: { publish: 3, publishWithLink: 11, reply: 1 } } } };
    const scopes = 'tweet.read users.read tweet.write offline.access media.write dm.read dm.write';
    let granted = scopes;
    let identity = '88';
    const adapter = xAdapter(async input => String(input).endsWith('/token') ? Response.json({ access_token: 'fixture', scope: granted, expires_in: 3600 })
      : Response.json({ data: { id: identity, username: 'example', name: 'Example' } }));
    const runtime = { config, vault, adapters: { x: adapter } };
    await db.insert(planPrices).values([
      { plan: 'pro', interval: 'month', stripePriceId: 'price_chat', currency: 'usd', amount: 1900 },
      { plan: 'starter', interval: 'month', stripePriceId: 'price_starter', currency: 'usd', amount: 900 },
      { plan: 'agency', interval: 'month', stripePriceId: 'price_agency', currency: 'usd', amount: 4900 },
    ]);
    const start = Math.floor(Date.now() / 1000) - 60;
    async function tenant(slug: string, balance: number, manager: typeof owner) {
      const [org] = await db.insert(organizations).values({ slug, name: slug, createdBy: manager.id }).returning();
      await db.insert(organizationMemberships).values({ organizationId: org.id, userId: manager.id, role: 'admin' });
      await db.insert(billingCustomers).values({ organizationId: org.id, stripeCustomerId: `cus_${slug}` });
      const dates = { organizationId: org.id, startsAt: new Date(start * 1000) };
      const end = new Date(Date.now() + 86400000);
      await db.insert(billingSubscriptions).values({ ...dates, id: slug, stripePriceId: 'price_chat', status: 'active', endsAt: end });
      await db.insert(creditBuckets).values({ ...dates, key: `monthly:${slug}:${dates.startsAt.toISOString()}`,
        kind: 'standard', granted: balance, available: balance, expiresAt: end });
      return org.id;
    }
    const first = await tenant('first', 3, owner), second = await tenant('second', 15, other);
    async function account(organizationId: string, slug: string) {
      const [space] = await db.insert(workspaces).values({ organizationId, name: slug, slug, timezone: 'UTC',
        createdBy: organizationId === first ? owner.id : other.id }).returning();
      const [row] = await db.insert(socialAccounts).values({ workspaceId: space.id, organizationId, provider: 'x', externalId: '88',
        label: 'Example', credentials: await vault.seal('{}', `social:${space.id}:x:88`), scopes: scopes.split(' ').slice(0, 5) }).returning();
      return { workspaceId: space.id, accountId: row.id };
    }
    const a = await account(first, 'alpha'), b = await account(first, 'beta'), c = await account(second, 'gamma');
    const publishing = await account(first, 'publishing');
    const off = { ...runtime, config: { ...config, xActivity: undefined, xActivityApp: undefined } };
    const manageable = async (ids: typeof a) => {
      const result = await listAccounts(db, owner, ids.workspaceId, off);
      assert.equal(result.xChatAvailable, false);
      return result.accounts.find(row => row.id === ids.accountId)!.capabilities.manageXChat.allowed;
    };
    await t.test('Cloud without X Chat exposes only outstanding work for the originating account', async () => {
      assert.equal(await manageable(a), false);
      const origin = { ...a, organizationId: first };
      const [grant] = await db.insert(xChatAccess).values({ ...origin, state: 'pending', consent: 'example',
        application: 'fixture', cost: 3, actor: owner.id }).returning();
      assert.equal(await manageable(a), true);
      assert.equal(await manageable(b), false);
      await db.update(xChatAccess).set({ state: 'paused' }).where(eq(xChatAccess.accountId, a.accountId));
      assert.equal(await manageable(a), true);
      await manageChat(db, owner, { ...a, action: 'disable', period: grant.period }, off);
      assert.equal(await manageable(a), false);
      const [receipt] = await db.insert(xOperations).values({ ...origin, operation: 'x_send', externalId: '88',
        messageId: crypto.randomUUID(), status: 'uncertain' }).returning();
      assert.equal(await manageable(a), true);
      assert.equal(await manageable(b), false);
      await reconcileSend(db, owner, a, { id: receipt.id, outcome: 'failed', evidence: 'verified_in_x', confirm: true });
      assert.equal(await manageable(a), false);
      await db.delete(xOperations).where(eq(xOperations.id, receipt.id));
      await db.delete(xChatAccess).where(eq(xChatAccess.accountId, a.accountId));
    });
    await db.update(socialAccounts).set({ scopes: scopes.split(' ').slice(0, 4) }).where(eq(socialAccounts.id, publishing.accountId));
    const legacy = (await listAccounts(db, owner, publishing.workspaceId, runtime)).accounts[0];
    assert.ok(legacy.canPublish && legacy.needsMediaReconnect && legacy.capabilities.publish.allowed);
    const withoutPrice = await listAccounts(db, owner, publishing.workspaceId,
      { ...runtime, config: { ...config, policy: { version: 'example', costs: {} } } });
    assert.equal(withoutPrice.accounts[0].canPublish, true);
    assert.equal(withoutPrice.accounts[0].capabilities.publish.code, 'publishing_disabled');
    const login = new URL(await beginConnection(db, owner, publishing.workspaceId, 'x', runtime));
    granted = scopes.split(' dm.read')[0];
    assert.equal(login.searchParams.get('scope'), granted);
    const reconnected = await finishConnection(db, owner, 'x', login.searchParams.get('state')!, 'example', runtime);
    assert.equal(reconnected.accountId, publishing.accountId);
    const updated = (await listAccounts(db, owner, publishing.workspaceId, runtime)).accounts[0];
    assert.equal(updated.needsMediaReconnect, false);
    assert.equal(updated.capabilities.publish.allowed, true);
    assert.equal((await manageChat(db, owner, { ...publishing, action: 'status' }, runtime)).state, 'off');
    granted = scopes;
    const manage = async (ids: typeof a, action: 'status' | 'enable' | 'disable' | 'reactivate', consent?: string) => {
      const actor = ids === c ? other : owner;
      const current = action === 'disable' ? await manageChat(db, actor, { ...ids, action: 'status' }, runtime) : undefined;
      return manageChat(db, actor, { ...ids, action, consent, period: current?.period }, runtime);
    };
    async function authorize(ids: typeof a) {
      const status = await manage(ids, 'status');
      assert.equal(status.cost, 3);
      const result = await manage(ids, status.state === 'paused' ? 'reactivate' : 'enable', status.consent);
      if (!result.url) {
        assert.equal(result.state, 'active');
        assert.equal(result.url, undefined);
        await assert.rejects(manage(ids, 'enable', status.consent));
        return;
      }
      const url = new URL(result.url!);
      assert.equal(url.searchParams.get('scope'), scopes);
      const state = url.searchParams.get('state')!;
      const manager = ids === c ? other : owner;
      await finishConnection(db, manager, 'x', state, 'example', runtime);
      await assert.rejects(finishConnection(db, manager, 'x', state, 'example', runtime));
      await assert.rejects(manage(ids, 'enable', status.consent));
    }
    for (const xActivityApp of [undefined, { ...appGrant, clientId: 'other' }, { ...appGrant, appId: '99' }, { ...appGrant, webhookId: '56' }]) {
      const wrong = { ...runtime, config: { ...config, xActivityApp } };
      const status = await manageChat(db, owner, { ...a, action: 'status' }, wrong);
      assert.equal(status.configured, false);
      assert.equal(status.consent, undefined);
    }
    validWebhook = false;
    assert.equal((await manage(a, 'status')).consent, undefined);
    validWebhook = true;
    await assert.rejects(manage(a, 'enable', (await manage(b, 'status')).consent));
    identity = '99';
    await assert.rejects(authorize(a));
    identity = '88';
    for (const variant of [scopes, scopes.replace('media.write', 'media')]) {
      granted = variant.replace(' dm.write', '');
      await assert.rejects(authorize(a), /permissions/);
    }
    granted = scopes;
    await db.update(billingSubscriptions).set({ stripePriceId: 'price_agency' }).where(eq(billingSubscriptions.organizationId, second));
    for (const ids of [a,b,c]) await authorize(ids);
    assert.ok((await db.select().from(socialAccounts)).every(row => row.generation === (row.id === publishing.accountId ? 2 : 1)));
    const inventory = new Map<string, Record<string, unknown>>();
    let deleted = 0, serial = 0;
    const api: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const auth = new Headers(init?.headers).get('authorization');
      if (url.pathname === '/2/webhooks') {
        assert.equal(auth, 'Bearer app-only');
        return webhook();
      }
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        assert.notEqual(auth, 'Bearer app-only');
        assert.deepEqual(body.filter, body.event_type.startsWith('chat.')
          ? { user_id: '88', qualifiers: { conversation_type: 'direct' } } : { user_id: '88' });
        assert.equal(body.webhook_id, '55');
        const subscription_id = String(++serial);
        const subscription = { ...body, subscription_id };
        inventory.set(subscription_id, subscription);
        if (serial === 1) throw new Error('lost create');
        return Response.json({ data: { subscription } }, { status: 201 });
      }
      if (init?.method === 'DELETE') {
        const id = url.pathname.split('/').pop()!;
        if (auth !== 'Bearer cleanup-only') assert.equal(auth === 'Bearer app-only', String(inventory.get(id)?.event_type).startsWith('chat.'));
        inventory.delete(id);
        if (++deleted === 1) throw new Error('lost delete');
        return new Response(null, { status: 204 });
      }
      const rows = Array.from(inventory.values());
      return Response.json(rows.length > 1 && !url.searchParams.has('pagination_token')
        ? { data: rows.slice(0, 1), meta: { next_token: 'second' } }
        : { data: url.searchParams.has('pagination_token') ? rows.slice(1) : rows });
    };
    async function reconcile() {
      await reconcileActivity(db, runtime, api);
      await db.update(xSubscriptions).set({ dueAt: new Date(0) });
      await reconcileActivity(db, runtime, api);
    }
    await Promise.all([reconcileActivity(db, runtime, api), reconcileActivity(db, runtime, api)]);
    await reconcile();
    assert.equal(serial, 2);
    const switchPlan = (price: string) => db.transaction(tx => storeSubscription(tx, first, {
      id: 'first', customer: 'cus_first', livemode: false, status: 'active', cancel_at_period_end: false,
      trial_start: null, trial_end: null, items: { data: [{ price: { id: price }, current_period_start: start,
        current_period_end: Math.floor(Date.now() / 1000) + 86400 }] },
    }));
    assert.ok((await db.select().from(xSubscriptions)).every(row => row.cleanup === null));
    const originalPeriod = (await manage(a, 'status')).period;
    const sharedPeriod = (await manage(c, 'status')).period;
    const pendingLogin = await manage(publishing, 'enable', (await manage(publishing, 'status')).consent);
    const pendingState = new URL(pendingLogin.url!).searchParams.get('state')!;
    assert.equal((await db.select().from(xReferences).where(eq(xReferences.organizationId, first))).length, 4);
    await switchPlan('price_starter');
    assert.equal((await db.select().from(xReferences).where(eq(xReferences.organizationId, first))).length, 0);
    await assert.rejects(manage(a, 'status'), { code: 'inbox_unavailable' });
    await assert.rejects(finishConnection(db, owner, 'x', pendingState, 'example', runtime), { code: 'inbox_unavailable' });
    await assert.rejects(readChat(db, owner, a, runtime), { code: 'inbox_unavailable' });
    await assert.rejects(replyChat(db, owner, a, { id: crypto.randomUUID(), requestId: crypto.randomUUID(), text: 'blocked' }, runtime),
      { code: 'inbox_unavailable' });
    await reconcile();
    assert.equal(deleted, 0);
    assert.equal(serial, 2);
    assert.equal((await manage(c, 'status')).sync, 'active');
    assert.deepEqual((await db.select().from(xReferences)).map(row => [row.accountId, row.period]),
      [[c.accountId, sharedPeriod], [c.accountId, sharedPeriod]]);
    assert.equal((await db.select().from(xReferences).where(eq(xReferences.accountId, publishing.accountId))).length, 0);
    const app = incomingSocial(db, config);
    const signed = (body: string) => {
      const signature = createHmac('sha256', 'test-signing').update(body).digest('base64');
      return app.request('/webhooks/x', { method: 'POST', body, headers: { 'x-twitter-webhooks-signature-oauth2': `sha256=${signature}` } });
    };
    const send = async (id: string, event = 'chat.received', foreign = false, time = new Date(), request = false, uuid = id) => {
      const tag = Array.from(inventory.values()).find(row => row.event_type === event)?.tag;
      const created_at = time.toISOString();
      const body = JSON.stringify({ data: { event_type: event, created_at, event_uuid: uuid, tag: foreign ? crypto.randomUUID() : tag,
        filter: { user_id: '88', qualifiers: { conversation_type: 'direct' } }, payload: { id, created_at, sender_id: event === 'chat.sent' ? '88' : request ? '66' : '77',
          conversation_id: request ? '66-88' : '77-88', is_message_request: request, encoded_event: 'synthetic-private' } } });
      return signed(body);
    };
    const messageId = crypto.randomUUID();
    const chat = { decode: async () => ({ text: 'synthetic-private example.com', messageId }), prepare: async () => ({ messageId, requestBody: {} }),
      send: async () => '102' };
    await send('98');
    assert.deepEqual((await db.select().from(xChatItems)).map(row => row.accountId), [c.accountId]);
    await processChat(db, runtime, { ...chat, decode: async () => ({ text: 'missing signed id' }) });
    await switchPlan('price_chat');
    assert.equal((await manage(a, 'status')).state, 'off');
    assert.notEqual((await manage(a, 'status')).period, originalPeriod);
    await authorize(a);
    await authorize(b);
    await reconcile();
    assert.equal(serial, 2);
    await send('100', 'chat.received', true);
    await send('99', 'chat.received', false, new Date(Date.now() - 60000));
    assert.equal((await db.select().from(xChatItems)).length, 0);
    await Promise.all([send('101'), send('101')]);
    await Promise.all([processChat(db, runtime, chat), processChat(db, runtime, chat)]);
    const rows = await db.select().from(xChatItems);
    assert.equal(rows.length, 3);
    assert.ok(rows.every(row => row.accountId !== publishing.accountId));
    await assert.rejects(readChat(db, owner, publishing, runtime));
    assert.ok(!JSON.stringify(rows).includes('synthetic-private'));
    await send('901', 'chat.received', false, new Date(), false, '101');
    assert.equal((await db.select().from(xChatItems).where(eq(xChatItems.sequence, '901'))).length, 0);
    await send('902');
    await processChat(db, runtime, chat);
    assert.equal((await db.select().from(xChatItems).where(eq(xChatItems.sequence, '902'))).length, 0);
    await send('903');
    await processChat(db, runtime, { ...chat, decode: async () => ({ text: 'missing signed id' }) });
    assert.equal((await readChat(db, other, c, runtime)).length, 1);
    assert.equal((await db.select().from(creditReservations)).length, 2);
    assert.equal((await manage(a, 'status')).state, 'paused');
    assert.equal((await manage(b, 'status')).state, 'paused');
    await assert.rejects(readChat(db, owner, c, runtime));
    const [item] = await readChat(db, other, c, runtime);
    assert.equal(item.text, 'synthetic-private example.com');
    await replyChat(db, other, c, { id: item.id, text: 'private-reply https://example.com', requestId: crypto.randomUUID() }, runtime, {
      ...chat, send: async () => {
        await send('102', 'chat.sent');
        await processChat(db, runtime, chat);
        throw new Error('lost response after echo');
      },
    });
    await send('102', 'chat.sent');
    await processChat(db, runtime, chat);
    const charges = await db.select().from(creditReservations);
    assert.equal(charges.length, 3);
    assert.ok(charges.every(row => row.cost === 3 && row.status === 'captured'));
    assert.equal((await readChat(db, other, c, runtime)).length, 2);
    await db.update(creditBuckets).set({ available: 3 }).where(eq(creditBuckets.organizationId, first));
    assert.equal((await manage(a, 'status')).state, 'paused');
    await send('103', 'chat.received');
    await processChat(db, runtime, { ...chat, decode: async () => ({ text: 'synthetic-only', messageId: crypto.randomUUID() }) });
    assert.equal((await readChat(db, owner, a, runtime)).length, 1);
    assert.equal((await readChat(db, other, c, runtime)).length, 3);
    const refused = await replyChat(db, other, c, { id: item.id, text: 'example', requestId: crypto.randomUUID() }, runtime, {
      ...chat, prepare: async () => ({ messageId: crypto.randomUUID(), requestBody: {} }), send: async () => { throw new Rejected(); },
    });
    assert.equal(refused.status, 'failed');
    assert.equal((await db.select().from(creditReservations).where(eq(creditReservations.id, refused.id)))[0].status, 'released');
    const outgoing = { id: item.id, text: 'uncertain-example', requestId: crypto.randomUUID() };
    const ambiguous = { ...chat, prepare: async () => ({ messageId: crypto.randomUUID(), requestBody: {} }),
      send: async () => { throw new Error('connection lost'); } };
    assert.equal((await replyChat(db, other, c, outgoing, runtime, ambiguous)).status, 'uncertain');
    const offline = { ...ambiguous, prepare: async () => { assert.fail('must not prepare again'); } };
    assert.equal((await replyChat(db, other, c, outgoing, runtime, offline)).status, 'uncertain');
    assert.equal((await replyChat(db, other, c, { ...outgoing, checkOnly: true }, runtime, offline)).status, 'uncertain');
    assert.deepEqual(await replyChat(db, other, c, { ...outgoing, requestId: crypto.randomUUID(), checkOnly: true }, runtime, offline), { status: 'not_found' });
    await assert.rejects(replyChat(db, other, c, { ...outgoing, text: 'different' }, runtime, offline), /another reply/);
    const [unknown] = await unresolvedSends(db, other, c);
    await assert.rejects(unresolvedSends(db, owner, c));
    await db.update(xChatItems).set({ expiresAt: new Date(0) }).where(eq(xChatItems.id, unknown.id));
    await reconcile();
    const evidence = { id: unknown.id, outcome: 'sent' as const, evidence: 'verified_in_x' as const, confirm: true as const };
    await assert.rejects(reconcileSend(db, owner, c, evidence));
    await reconcileSend(db, other, c, evidence);
    await reconcileSend(db, other, c, evidence);
    await assert.rejects(reconcileSend(db, other, c, { ...evidence, outcome: 'failed' }));
    assert.equal((await db.select().from(creditReservations).where(eq(creditReservations.id, unknown.id)))[0].status, 'captured');
    assert.equal((await unresolvedSends(db, other, c)).length, 0);
    config.encryptionKey = randomToken();
    const rotated = await createVault(config.encryptionKey, key);
    await rotateStoredSecrets(db, rotated);
    runtime.vault = rotated;
    assert.equal((await readChat(db, other, c, runtime)).find(row => row.id === item.id)?.text, 'synthetic-private example.com');
    await manage(a, 'disable');
    await reconcile();
    assert.equal(deleted, 0);
    const oldPeriod = (await manage(c, 'status')).period;
    await manage(c, 'disable');
    await reconcile();
    assert.equal(deleted, 2);
    assert.equal(inventory.size, 0);
    assert.equal((await manage(c, 'status')).sync, 'off');

    await authorize(b);
    await reconcile();
    assert.equal(inventory.size, 2);
    await switchPlan('price_starter');
    assert.ok((await db.select().from(xSubscriptions)).every(row => !row.desired && row.observed === 'present'));
    await reconcile();
    assert.equal(inventory.size, 0);
    assert.ok((await db.select().from(xSubscriptions)).every(row => row.observed === 'absent' && !row.cleanup));
    await switchPlan('price_chat');
    const gap = new Date(Date.now() - 1000);
    await authorize(b);
    await reconcile();
    await send('104', 'chat.received', false, gap);
    let calls = 0;
    const requestChat = { ...chat, decode: async () => { calls++; return { text: 'new request', messageId: crypto.randomUUID() }; } };
    await processChat(db, runtime, requestChat);
    assert.equal(calls, 0);
    const publish = crypto.randomUUID();
    await db.transaction(async tx => {
      assert.equal(await reserveCredits(tx, { id: publish, organizationId: first, subjectId: crypto.randomUUID(),
        operation: 'publish', provider: 'x', policy: 'example', cost: 3 }), true);
      await settleCredits(tx, publish, true);
    });
    assert.equal((await manage(b, 'status')).state, 'paused');
    await send('105');
    await processChat(db, runtime, requestChat);
    assert.equal(calls, 0);
    await reconcile();
    assert.equal(inventory.size, 0);

    await db.update(creditBuckets).set({ available: 9 }).where(eq(creditBuckets.organizationId, second));
    await authorize(c);
    await reconcile();
    await send('106', 'chat.received', false, new Date(), true);
    await processChat(db, runtime, requestChat);
    await assert.rejects(manageChat(db, other, { ...c, action: 'disable', period: oldPeriod }, runtime));
    const [request] = await readChat(db, other, c, runtime);
    assert.equal(request.request, true);
    await assert.rejects(replyChat(db, other, c, { id: request.id, text: 'no', requestId: crypto.randomUUID() }, runtime, chat), /Accept this request/);
    const period = (await manage(c, 'status')).period!;
    assert.deepEqual(await chatConversations(db, other, c, runtime, { period, filter: 'request' }), ['66-88']);
    let accepted = 0;
    const partial: typeof fetch = async input => {
      if (String(input).endsWith('/accept')) { accepted++; return new Response(null, { status: 204 }); }
      throw new Error('Keys unavailable');
    };
    await assert.rejects(acceptChat(db, other, c, request.id, runtime, partial), /encryption setup/);
    await assert.rejects(acceptChat(db, other, c, request.id, runtime, partial), /encryption setup/);
    assert.equal(accepted, 1);
    await send('107');
    await processChat(db, runtime, requestChat);
    const [normal] = await readChat(db, other, c, runtime);
    const echo = 'c3ludGhldGlj';
    const originalTag = Array.from(inventory.values()).find(row => row.event_type === 'chat.sent')!.tag;
    const created_at = new Date().toISOString();
    const late = JSON.stringify({ data: { event_type: 'chat.sent', created_at, event_uuid: '108', tag: originalTag,
      filter: { user_id: '88' }, payload: { id: '108', created_at, sender_id: '88', conversation_id: '77-88', encoded_event: echo } } });
    const final = await replyChat(db, other, c, { ...outgoing, id: normal.id, requestId: crypto.randomUUID() }, runtime,
      { ...ambiguous, prepare: async () => ({ messageId: crypto.randomUUID(), eventB64: echo, requestBody: {} }) });
    assert.equal((await manage(c, 'status')).state, 'paused');
    await db.update(xChatItems).set({ expiresAt: new Date(0) }).where(eq(xChatItems.id, final.id));
    await reconcile();
    await signed(late.replace(String(originalTag), crypto.randomUUID()));
    assert.equal((await unresolvedSends(db, other, c)).length, 1);
    await Promise.all([signed(late), signed(late)]);
    assert.equal((await db.select().from(creditReservations).where(eq(creditReservations.id, final.id)))[0].status, 'captured');
    assert.equal((await manage(c, 'status')).state, 'paused');
    await db.update(creditBuckets).set({ available: 12 }).where(eq(creditBuckets.organizationId, second));
    await authorize(c);
    await reconcile();
    await send('109');
    await processChat(db, runtime, requestChat);
    const [replyTo] = await readChat(db, other, c, runtime);
    const delayedTag = Array.from(inventory.values()).find(row => row.event_type === 'chat.sent')!.tag;
    const pending = await replyChat(db, other, c, { ...outgoing, id: replyTo.id, requestId: crypto.randomUUID() }, runtime,
      { ...ambiguous, prepare: async () => ({ messageId: crypto.randomUUID(), eventB64: echo, requestBody: {} }) });
    const missing = await replyChat(db, other, c, { ...outgoing, id: replyTo.id, requestId: crypto.randomUUID() }, runtime, ambiguous);
    await db.update(billingSubscriptions).set({ status: 'canceled' }).where(eq(billingSubscriptions.organizationId, second));
    await assert.rejects(readChat(db, other, c, runtime));
    await assert.rejects(manage(c, 'status'), { code: 'inbox_unavailable' });
    await send('111');
    assert.equal((await db.select().from(xChatItems).where(eq(xChatItems.sequence, '111'))).length, 0);
    await reconcile();
    assert.equal((await db.select().from(xChatAccess).where(eq(xChatAccess.accountId, c.accountId)))[0].state, 'off');
    await assert.rejects(readChat(db, other, c, runtime));
    assert.equal(inventory.size, 0);
    await db.update(socialAccounts).set({ status: 'disconnected', credentials: null }).where(eq(socialAccounts.id, c.accountId));
    await trashWorkspace(db, other, c.workspaceId, 'gamma');
    await assert.rejects(unresolvedSends(db, other, c));
    assert.equal((await unresolvedSends(db, other, null)).length, 2);
    assert.ok(await purgeTrash(db, { async get() { return null; }, async put() {}, async delete() {} }, new Date(Date.now() + 31 * 86400000)));
    const detached = await unresolvedSends(db, other, null);
    assert.equal(detached.length, 2);
    assert.deepEqual(Object.keys(detached[0]).sort(), ['accountId','createdAt','id']);
    assert.deepEqual(await unresolvedSends(db, owner, null), []);
    const confirmed = { ...evidence, id: pending.id };
    await assert.rejects(reconcileSend(db, owner, null, confirmed));
    await Promise.all([reconcileSend(db, other, null, confirmed), reconcileSend(db, other, null, confirmed)]);
    await reconcileSend(db, other, null, { ...evidence, id: missing.id, outcome: 'failed' });
    await signed(late.replace(String(originalTag), String(delayedTag)).replace('"108"', '"110"'));
    assert.equal((await db.select().from(auditLogs).where(eq(auditLogs.subjectId, pending.id))).length, 1);
    assert.equal((await db.select().from(creditReservations).where(eq(creditReservations.id, pending.id)))[0].status, 'captured');
    assert.equal((await db.select().from(creditReservations).where(eq(creditReservations.id, missing.id)))[0].status, 'released');
    assert.deepEqual(await unresolvedSends(db, other, null), []);

    await db.update(socialAccounts).set({ inboxEnabled: true }).where(eq(socialAccounts.id, b.accountId));
    const before = serial;
    await reconcile();
    assert.equal(serial, before);
    // Seed existing managed public subscriptions using the self-hosted enrollment path.
    await reconcileActivity(db, { ...runtime, config: { ...config, mode: 'self-hosted' } }, api);
    const existing = Array.from(inventory.keys());
    assert.deepEqual(Array.from(inventory.values(), row => row.event_type).sort(), ['post.mention.create', 'post.reply.create']);
    await reconcile();
    assert.deepEqual(Array.from(inventory.keys()), existing);
    for (const { event_type, tag } of inventory.values()) {
      const created_at = new Date().toISOString();
      const id = event_type === 'post.mention.create' ? '201' : '202';
      const body = JSON.stringify({ data: { event_type, tag, created_at, filter: { user_id: '88' },
        payload: { id, conversation_id: id, author_id: '66', created_at, text: 'public' } } });
      assert.equal((await signed(body)).status, 204);
      assert.equal((await signed(body)).status, 204);
    }
    assert.deepEqual((await db.select().from(inboxThreads)).map(row => row.kind).sort(), ['comment', 'mention']);
    assert.deepEqual((await db.select().from(inboxMessages)).map(row => row.text), ['public', 'public']);
    const replyTag = Array.from(inventory.values()).find(row => row.event_type === 'post.reply.create')!.tag;
    const stamp = new Date().toISOString();
    await signed(JSON.stringify({ data: { event_type: 'post.reply.create', tag: replyTag, created_at: stamp, filter: { user_id: '88' },
      payload: { id: '201', conversation_id: '201', in_reply_to_tweet_id: '199', author_id: '66', created_at: stamp, text: 'public' } } }));
    const [nested] = await db.select().from(inboxMessages).where(eq(inboxMessages.externalId, '201'));
    assert.equal(nested.replyExternalId, '199');
    assert.equal((await db.select().from(inboxThreads).where(eq(inboxThreads.id, nested.threadId)))[0].externalId, '201');
    assert.ok((await db.select().from(inboxThreads)).every(row => row.kind === 'comment'));
    assert.equal((await db.select().from(inboxMessages)).length, 2);
    await db.update(workspaces).set({ status: 'archived' }).where(eq(workspaces.id, b.workspaceId));
    await reconcile();
    assert.equal(inventory.size, 0);

    await db.update(workspaces).set({ status: 'active' }).where(eq(workspaces.id, b.workspaceId));
    await db.update(socialAccounts).set({ inboxEnabled: false }).where(eq(socialAccounts.id, b.accountId));
    await db.update(creditBuckets).set({ available: 3 }).where(eq(creditBuckets.organizationId, first));
    await authorize(a);
    await authorize(b);
    await reconcile();
    const [bad, good] = [a,b].sort((x,y) => x.accountId.localeCompare(y.accountId));
    const expired = await rotated.seal(JSON.stringify({ accessToken: 'expired', expiresAt: 1, scopes: scopes.split(' ') }), `social:${bad.workspaceId}:x:88`);
    await db.update(socialAccounts).set({ credentials: expired }).where(eq(socialAccounts.id, bad.accountId));
    await send('305');
    await processChat(db, runtime, requestChat);
    assert.equal((await db.select().from(socialAccounts).where(eq(socialAccounts.id, bad.accountId)))[0].status, 'reauthorization_required');
    assert.equal((await readChat(db, owner, good, runtime)).length, 1);
    assert.equal((await manage(good, 'status')).state, 'paused');
    assert.ok((await db.select().from(xSubscriptions)).every(row => !row.desired));
    await reconcileActivity(db, runtime, async () => new Response(null, { status: 403 }));
    assert.equal((await manage(good, 'status')).sync, 'error');
    await reconcile();
    assert.equal(inventory.size, 0);

    await db.update(creditBuckets).set({ available: 3 }).where(eq(creditBuckets.organizationId, first));
    await authorize(good);
    await reconcile();
    const since = Math.ceil(Date.now() / 1000) + 60;
    await db.update(xSubscriptions).set({ dueAt: new Date(0) });
    await reconcileActivity(db, runtime, async input => new URL(String(input)).pathname === '/2/webhooks' ? webhook()
      : new Response(null, { status: 429, headers: { 'x-rate-limit-reset': String(since) } }));
    const delayed = (await db.select().from(xSubscriptions)).filter(row => row.desired);
    assert.ok(delayed.every(row => +row.dueAt >= since * 1000 && row.observed === 'error'));
    await send('306');
    await processChat(db, runtime, { ...chat, decode: async () => {
      await manage(good, 'disable');
      return { text: 'no longer authorized', messageId: crypto.randomUUID() };
    } });
    assert.equal((await db.select().from(creditBuckets).where(eq(creditBuckets.organizationId, first)))[0].available, 3);
    await reconcile();
    assert.equal(inventory.size, 0);

    await authorize(good);
    await reconcile();
    const apply = async (id: string, value: { text: string; edit?: string; deleted?: string[]; expiresAt?: Date }, time = new Date()) => {
      await send(id, 'chat.received', false, time);
      await processChat(db, runtime, { ...chat, decode: async () => ({ ...value, messageId: crypto.randomUUID() }) });
    };
    await apply('320', { text: 'latest', edit: '310' });
    await apply('319', { text: 'older', edit: '310' });
    await apply('321', { text: '', deleted: ['311'] });
    await apply('311', { text: 'removed' });
    await apply('310', { text: 'original' });
    assert.ok(!(await db.select().from(xChatItems)).some(row => row.status === 'change' && !row.request));
    assert.deepEqual((await readChat(db, owner, good, runtime)).map(row => row.text), ['latest']);
    await reconcile();
    assert.equal(inventory.size, 0);

    await db.update(creditBuckets).set({ available: 3 }).where(eq(creditBuckets.organizationId, first));
    await authorize(good);
    await reconcile();
    await db.update(creditBuckets).set({ granted: 12, available: 12 }).where(eq(creditBuckets.organizationId, first));
    const deadline = new Date(Date.now() + 60000);
    await apply('401', { text: 'expiring', expiresAt: deadline });
    await apply('402', { text: 'replacement', edit: '401' });
    const [live] = await db.select().from(xChatItems).where(eq(xChatItems.sequence, '401'));
    assert.equal(+live.expiresAt, +deadline);
    assert.equal((await readChat(db, owner, good, runtime))[0].text, 'replacement');
    await db.transaction(tx => recordChange(tx, runtime, live, { sequence: '403', text: 'unretained', edit: '999', createdAt: Date.now() }, true));
    assert.equal((await db.select().from(xChatItems).where(eq(xChatItems.sequence, '403'))).length, 0);
    await db.update(xChatItems).set({ expiresAt: new Date(0) }).where(eq(xChatItems.id, live.id));
    await reconcile();
    await apply('404', { text: 'late edit', edit: '401' });
    assert.ok(!(await db.select().from(xChatItems)).some(row => row.sequence === '404' || row.status === 'received'));
    await apply('405', { text: 'buffered', edit: '406' });
    const [buffered] = await db.select().from(xChatItems).where(eq(xChatItems.sequence, '405'));
    assert.ok(+buffered.expiresAt - +buffered.createdAt <= 300000);
    await apply('407', { text: '', deleted: ['406'] });
    await apply('406', { text: 'deleted' });
    assert.ok(!(await db.select().from(xChatItems)).some(row => row.sequence === '405' || row.status === 'received'));
    const active = await manage(good, 'status');
    const beforeExpiry = new Set(inventory.keys());
    inventory.clear();
    await db.update(xSubscriptions).set({ expiresAt: new Date(0), dueAt: new Date(0) });
    await reconcile();
    assert.equal((await manage(good, 'status')).sync, 'active');
    assert.equal(inventory.size, 2);
    assert.ok(Array.from(inventory.keys()).every(key => !beforeExpiry.has(key)));

    // More than two pages of simultaneous activity in one conversation cannot hide a quieter one.
    const sameTime = new Date();
    const pageRows = await Promise.all(Array.from({ length: 104 }, async (_, i) => {
      const row = { ...good, id: crypto.randomUUID(), organizationId: first, period: active.period!,
        conversation: i ? '77-88' : '33-88', externalId: '88', status: 'received' as const, direction: 'inbound' as const,
        createdAt: sameTime, expiresAt: new Date(+sameTime + 600000) };
      return { ...row, encrypted: await rotated.seal(JSON.stringify({ text: `example ${i}` }), context(row)) };
    }));
    await db.insert(xChatItems).values(pageRows);
    assert.deepEqual(await chatConversations(db, owner, good, runtime, { period: active.period! }), ['33-88','77-88']);
    const page = { period: active.period!, conversation: '77-88' };
    const recent = await readChat(db, owner, good, runtime, page);
    const older = await readChat(db, owner, good, runtime, { ...page, before: recent[49].id });
    assert.equal(older[0].id, recent[50].id);
    assert.equal(new Set([...recent.slice(0, 50), ...older].map(row => row.id)).size, 101);

    for (const [sequence, order] of [['501','http'], ['502','queued'], ['503','echo'], ['504','no-sequence']] as const) {
      await t.test(`local reply retains the shortest verified TTL (${order})`, async () => {
        await db.update(creditBuckets).set({ available: 12 }).where(eq(creditBuckets.organizationId, first));
        const signedId = crypto.randomUUID();
        const encoded = `signed-${sequence}`;
        const prepare = async () => ({ messageId: signedId, eventB64: encoded, requestBody: {} });
        const deadline = new Date(Date.now() + 30000);
        const echoTag = Array.from(inventory.values()).find(row => row.event_type === 'chat.sent')!.tag;
        const created_at = new Date().toISOString();
        const echo = (event_uuid: string = sequence, encoded_event = encoded) => signed(JSON.stringify({ data: {
          event_type: 'chat.sent', event_uuid, tag: echoTag, created_at, filter: { user_id: '88' },
          payload: { id: sequence, created_at, sender_id: '88', conversation_id: '77-88', encoded_event },
        } }));
        const decode = async () => ({ messageId: signedId, text: 'synthetic local reply', expiresAt: deadline });
        const receipt = await replyChat(db, owner, good, { id: recent[0].id, requestId: crypto.randomUUID(), text: 'synthetic local reply' }, runtime, {
          prepare, decode, send: async () => {
            if (order === 'queued' || order === 'echo') await echo();
            if (order === 'echo') await processChat(db, runtime, { ...chat, decode });
            return order === 'no-sequence' ? undefined : sequence;
          },
        });
        assert.equal(receipt.status, 'sent');
        if (order === 'http') await echo();
        if (order === 'no-sequence') await echo(sequence, 'rewrapped');
        await processChat(db, runtime, { ...chat, decode });
        const [local] = await db.select().from(xChatItems).where(eq(xChatItems.id, receipt.id));
        assert.equal(local.sequence, sequence);
        assert.equal(+local.expiresAt, +deadline);

        await echo(crypto.randomUUID());
        await processChat(db, runtime, { ...chat, decode: async () => ({ ...await decode(), expiresAt: new Date(+deadline + 60000) }) });
        assert.equal(+(await db.select().from(xChatItems).where(eq(xChatItems.id, receipt.id)))[0].expiresAt, +deadline);
        await send(String(Number(sequence) + 20), 'chat.sent');
        await processChat(db, runtime, { ...chat, decode: async () => ({ text: 'edited local reply', edit: sequence }) });
        assert.equal((await readChat(db, owner, good, runtime)).find(row => row.id === receipt.id)?.text, 'edited local reply');
        if (order === 'http') {
          await echo(crypto.randomUUID());
          await processChat(db, runtime, { ...chat, decode: async () => ({ ...await decode(), expiresAt: new Date(0) }) });
          const [marker] = await db.select().from(xChatItems).where(eq(xChatItems.id, receipt.id));
          assert.equal(marker.status, 'change');
          assert.equal(await rotated.open(marker.encrypted, context(marker)), '{}');
          assert.ok(!(await readChat(db, owner, good, runtime)).some(row => row.id === receipt.id));
        }
        await apply(String(Number(sequence) + 10), { text: '', deleted: [sequence] });
        await echo(crypto.randomUUID());
        await processChat(db, runtime, { ...chat, decode });
        assert.ok(!(await readChat(db, owner, good, runtime)).some(row => row.id === receipt.id || row.text === 'synthetic local reply'));
        const [reservation] = await db.select().from(creditReservations).where(eq(creditReservations.id, receipt.id));
        assert.equal(reservation.status, 'captured');
        const ledger = await db.select().from(creditLedger).where(sql`${creditLedger.operation} like ${`%:${receipt.id}:%`}`);
        assert.deepEqual(ledger.map(row => row.amount).sort(), [-3, 0]);
        assert.equal((await db.select().from(creditBuckets).where(eq(creditBuckets.organizationId, first)))[0].available, 9);
      });
    }

    await t.test('X Chat accepts the media scope alias for consent, receive, and send', async () => {
      const mediaScopes = scopes.replace('media.write', 'media');
      await manage(good, 'disable');
      await reconcile();
      granted = mediaScopes;
      await authorize(good);
      assert.equal((await manage(good, 'status')).state, 'active');
      await reconcile();
      await send('490', 'chat.received');
      await processChat(db, runtime, { ...chat, decode: async () => ({ text: 'media alias', messageId: crypto.randomUUID() }) });
      const [incoming] = (await readChat(db, owner, good, runtime)).filter(row => row.text === 'media alias');
      assert.ok(incoming);
      const receipt = await replyChat(db, owner, good, { id: incoming.id, requestId: crypto.randomUUID(), text: 'media alias reply' }, runtime, {
        ...chat, prepare: async () => ({ messageId: crypto.randomUUID(), requestBody: {} }), send: async () => '491',
      });
      assert.equal(receipt.status, 'sent');
      assert.equal((await manage(good, 'status')).state, 'active');
      await db.update(creditBuckets).set({ available: 12 }).where(eq(creditBuckets.organizationId, first));
      granted = scopes;
    });

    for (const [sequence, change] of [['520','valid'], ['521','deleted'], ['522','expired']] as const) {
      await t.test(`last-credit reply checks its target after reservation (${change})`, async () => {
        await db.update(creditBuckets).set({ available: 12 }).where(eq(creditBuckets.organizationId, first));
        if ((await manage(good, 'status')).state === 'paused') { await reconcile(); await authorize(good); await reconcile(); }
        const ready = await manage(good, 'status');
        assert.equal(ready.canReply, true);
        const target = { ...good, id: crypto.randomUUID(), organizationId: first, period: ready.period!,
          conversation: '77-88', externalId: '88', status: 'received' as const, direction: 'inbound' as const,
          sequence, expiresAt: new Date(Date.now() + 600000) };
        await db.insert(xChatItems).values({ ...target, encrypted: await rotated.seal('{"text":"last-credit target"}', context(target)) });
        if (change !== 'valid') {
          const mutation = change === 'deleted' ? sql`DELETE FROM x_chat_items WHERE sequence = TG_ARGV[0];`
            : sql`UPDATE x_chat_items SET expires_at = now() WHERE sequence = TG_ARGV[0];`;
          await db.execute(sql`CREATE OR REPLACE FUNCTION fixture_invalidate_target() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF NEW.status = 'sending' THEN ${mutation} END IF; RETURN NEW; END $$`);
          await db.execute(sql`CREATE TRIGGER fixture_invalidate_target BEFORE INSERT ON x_chat_items
            FOR EACH ROW EXECUTE FUNCTION fixture_invalidate_target('${sql.raw(sequence)}')`);
        }
        try {
          await db.update(creditBuckets).set({ available: 3 }).where(eq(creditBuckets.organizationId, first));
          let sends = 0;
          let privateReads = 0;
          const echoTag = Array.from(inventory.values()).find(row => row.event_type === 'chat.sent')!.tag;
          const created_at = new Date().toISOString();
          const receipt = await replyChat(db, owner, good, { id: target.id, requestId: crypto.randomUUID(), text: 'last credit' }, runtime, {
            ...chat, prepare: async () => ({ messageId: crypto.randomUUID(), eventB64: 'last-credit-event', requestBody: {} }),
            send: async () => {
              sends++;
              await signed(JSON.stringify({ data: { event_type: 'chat.sent', event_uuid: '529', tag: echoTag, created_at, filter: { user_id: '88' },
                payload: { id: '529', created_at, sender_id: '88', conversation_id: '77-88', encoded_event: 'last-credit-event' } } }));
              await processChat(db, runtime, { ...chat, decode: async () => { privateReads++; return { text: 'last credit' }; } });
              return '529';
            },
          });
          assert.equal(privateReads, 0);
          if (change === 'valid') assert.ok(!(await readChat(db, owner, good, runtime)).some(row => row.id === receipt.id));
          assert.equal((await manage(good, 'status')).state, 'paused');
          assert.equal(sends, change === 'valid' ? 1 : 0);
          assert.equal(receipt.status, change === 'valid' ? 'sent' : 'failed');
          assert.equal((await db.select().from(creditReservations).where(eq(creditReservations.id, receipt.id)))[0].status,
            change === 'valid' ? 'captured' : 'released');
          assert.equal((await db.select().from(creditBuckets).where(eq(creditBuckets.organizationId, first)))[0].available,
            change === 'valid' ? 0 : 3);
        } finally {
          if (change !== 'valid') await db.execute(sql`DROP TRIGGER fixture_invalidate_target ON x_chat_items`);
        }
      });
    }
    await reconcile();
    await db.update(creditBuckets).set({ available: 9 }).where(eq(creditBuckets.organizationId, first));
    if ((await manage(good, 'status')).state === 'paused') { await authorize(good); await reconcile(); }
    await db.update(xSubscriptions).set({ dueAt: new Date(0) });
    await reconcileActivity(db, runtime, async input => new URL(String(input)).pathname === '/2/webhooks' ? webhook()
      : new Response(null, { status: 401 }));
    assert.equal((await manage(good, 'status')).state, 'off');
    assert.ok((await db.select().from(xSubscriptions)).filter(row => row.event.startsWith('chat.')).every(row => !row.desired && row.observed !== 'absent'));
    const [remaining] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, good.accountId));
    assert.ok(remaining.scopes.includes('tweet.write') && !remaining.scopes.includes('dm.read'));
    await reconcile();
    assert.equal(inventory.size, 0);

    // Invalidate a provisional create between its list and POST. No stale worker may mutate X.
    await authorize(good);
    let canceled = false;
    let stalePosts = 0;
    await reconcileActivity(db, runtime, async (input, init) => {
      if (!canceled && new URL(String(input)).pathname !== '/2/webhooks') { canceled = true; await manage(good, 'disable'); }
      if (init?.method === 'POST') stalePosts++;
      return api(input, init);
    });
    assert.equal(canceled, true);
    assert.equal(stalePosts, 0);
    await reconcile();
    assert.equal(inventory.size, 0);

    await authorize(good);
    await reconcile();
    await send('430', 'chat.received', false, new Date(), true);
    await processChat(db, runtime, requestChat);
    const [interrupted] = await readChat(db, owner, good, runtime);
    const paths: string[] = [];
    await assert.rejects(acceptChat(db, owner, good, interrupted.id, runtime, async input => {
      paths.push(new URL(String(input)).pathname);
      await manage(good, 'disable');
      return new Response(null, { status: 204 });
    }));
    assert.deepEqual(paths, ['/2/chat/message_requests/66-88/accept']);
    await reconcile();
    assert.equal(inventory.size, 0);

    // Exercise the existing detached refresh path only for self-hosted installations.
    const hosted = { ...runtime, config: { ...config, mode: 'self-hosted' as const, xActivityApp: undefined } };
    const hostedStatus = await manageChat(db, owner, { ...good, action: 'status' }, hosted);
    const enabled = await manageChat(db, owner, { ...good, action: 'enable', consent: hostedStatus.consent }, hosted);
    assert.equal(enabled.state, 'active');
    await reconcileActivity(db, hosted, api);
    const accountContext = `social:${good.workspaceId}:x:88`;
    const access = { accessToken: 'retired', refreshToken: 'single-use', expiresAt: 1, scopes: scopes.split(' ') };
    await db.update(socialAccounts).set({ credentials: await rotated.seal(JSON.stringify(access), accountContext) })
      .where(eq(socialAccounts.id, good.accountId));
    await reconcileActivity(db, hosted, api);
    await disconnectAccount(db, owner, good.workspaceId, good.accountId);
    const base = { accessToken: 'public-only', scopes: access.scopes.slice(0, 5), expiresAt: Date.now() + 3600000 };
    await db.update(socialAccounts).set({ status: 'connected', scopes: base.scopes,
      credentials: await rotated.seal(JSON.stringify(base), accountContext) }).where(eq(socialAccounts.id, good.accountId));
    let rotations = 0, lost = false, wrongGrant = false, stablePage = false;
    const cleanupRuntime = { ...hosted, adapters: { x: xAdapter(async (_, init) => {
      rotations++;
      assert.equal(new URLSearchParams(String(init?.body)).get('refresh_token'), 'single-use');
      return Response.json({ access_token: 'cleanup-only', refresh_token: 'rotated', scope: scopes, expires_in: 3600 });
    }) } };
    const clean: typeof fetch = async (input, init) => {
      if (new Headers(init?.headers).get('authorization') !== 'Bearer cleanup-only') wrongGrant = true;
      const response = await api(input, init);
      if (!stablePage && init?.method === 'GET' && inventory.size === 2) {
        const firstPage = Array.from(inventory.keys());
        await reconcileActivity(db, cleanupRuntime, api);
        stablePage = firstPage.every(id => inventory.has(id));
      }
      if (!lost && init?.method === 'DELETE') { lost = true; throw new Error('lost'); }
      return response;
    };
    await Promise.all([reconcileActivity(db, cleanupRuntime, clean), reconcileActivity(db, cleanupRuntime, clean)]);
    await db.update(xSubscriptions).set({ dueAt: new Date(0) });
    await reconcileActivity(db, cleanupRuntime, clean);
    assert.equal(rotations, 1);
    assert.equal(stablePage, true);
    assert.equal(wrongGrant, false);
    assert.equal(lost, true);
    assert.equal(inventory.size, 0);
    assert.ok((await db.select().from(xSubscriptions)).every(row => row.observed === 'absent' && !row.cleanup));
    assert.equal((await manage(good, 'status')).state, 'off');

    await authorize(good);
    await reconcile();
    await disconnectAccount(db, owner, good.workspaceId, good.accountId);
    assert.ok(await manageable(good));
    assert.equal((await manageChat(db, owner, { ...good, action: 'status' }, off)).sync, 'removing');
    await db.update(xSubscriptions).set({ observed: 'error' }).where(eq(xSubscriptions.event, 'chat.sent'));
    assert.ok(await manageable(good));
    assert.equal((await manageChat(db, owner, { ...good, action: 'status' }, off)).sync, 'error');
    const [disconnected] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, good.accountId));
    assert.equal(disconnected.credentials, null);
    assert.deepEqual(disconnected.scopes, []);
    assert.ok((await db.select().from(xSubscriptions)).every(row => row.cleanup === null));
    await trashWorkspace(db, owner, good.workspaceId, good === a ? 'alpha' : 'beta');
    assert.ok(await purgeTrash(db, { async get() { return null; }, async put() {}, async delete() {} }, new Date(Date.now() + 31 * 86400000)));
    const alerts: { delayed: number }[] = [];
    t.mock.method(console, 'warn', (_label: string, counts: { delayed: number }) => { alerts.push(counts); });
    const disabled = { ...runtime, config: { ...config, xActivity: { ...config.xActivity, enabled: false } } };
    let userRequests = 0;
    const revoked = { ...disabled, adapters: { x: xAdapter(async () => { userRequests++; throw new Error('revoked'); }) } };
    const retry = async (send: typeof fetch) => {
      await db.update(xSubscriptions).set({ dueAt: new Date(0), expiresAt: new Date(0) });
      await reconcileActivity(db, revoked, send);
    };
    const methods: string[] = [];
    await db.update(xSubscriptions).set({ dueAt: new Date(0) });
    await reconcileActivity(db, { ...revoked, config: { ...disabled.config, xActivityApp: undefined } }, async () => {
      methods.push('unexpected'); throw new Error('Missing app identity');
    });
    assert.equal(methods.length, 0);
    assert.ok((await db.select().from(xSubscriptions)).filter(row => row.event.startsWith('chat.'))
      .every(row => row.observed === 'error' && !row.cleanup));
    for (const status of [401, 403, 500]) await retry(async (input, init) => {
      methods.push(init?.method ?? 'GET');
      if (new URL(String(input)).pathname === '/2/webhooks') return webhook();
      return new Response(null, { status });
    });
    assert.ok(methods.length > 0);
    assert.equal(userRequests, 0);
    assert.equal(inventory.size, 2);
    assert.ok(alerts.some(counts => counts.delayed >= 2));
    assert.ok(!JSON.stringify(alerts).includes('single-use'));
    assert.ok((await db.select().from(xSubscriptions)).filter(row => row.event.startsWith('chat.'))
      .every(row => !row.desired && row.observed === 'error' && row.pendingAt && row.dueAt > new Date()));
    const privateRows = [...inventory.values()];
    for (const change of [{ webhook_id: '99' }, { subscription_id: '9999' }, { tag: crypto.randomUUID() },
      { filter: { user_id: '99', qualifiers: { conversation_type: 'direct' } } }, { event_type: 'other' }]) {
      await retry(async (input, init) => {
        if (new URL(String(input)).pathname === '/2/webhooks') return webhook();
        methods.push(init?.method ?? 'GET');
        return Response.json({ data: privateRows.map(row => ({ ...row, ...change })) });
      });
      assert.ok((await db.select().from(xSubscriptions)).filter(row => row.event.startsWith('chat.'))
        .every(row => row.observed === 'error' && row.remoteId && !row.cleanup));
    }
    assert.ok(methods.every(method => method === 'GET'));
    const appCalls: string[] = [];
    // A created subscription can lose its response before its remote ID was committed.
    await db.update(xSubscriptions).set({ remoteId: null }).where(eq(xSubscriptions.event, 'chat.sent'));
    await retry(async (input, init) => {
      appCalls.push(new Headers(init?.headers).get('authorization') ?? '');
      if (init?.method === 'DELETE') return new Response(null, { status: 403 });
      return api(input, init);
    });
    assert.equal(inventory.size, 2);
    assert.ok((await db.select().from(xSubscriptions)).filter(row => row.event.startsWith('chat.'))
      .every(row => row.observed === 'error' && row.remoteId && !row.cleanup));
    const [recovered] = await db.select().from(xSubscriptions).where(eq(xSubscriptions.event, 'chat.sent'));
    assert.equal(inventory.get(recovered.remoteId!)?.tag, recovered.tag);
    const remove: typeof fetch = async (input, init) => {
      appCalls.push(new Headers(init?.headers).get('authorization') ?? '');
      return api(input, init);
    };
    await retry(remove);
    assert.equal(inventory.size, 0);
    assert.ok(appCalls.length && appCalls.every(value => value === 'Bearer app-only'));
    assert.equal(userRequests, 0);
    assert.ok((await db.select().from(xSubscriptions)).every(row => row.observed === 'absent' && !row.cleanup));
  } finally {
    await close();
    await admin.unsafe(`drop database "${name}" with (force)`);
    await admin.end();
  }
});
