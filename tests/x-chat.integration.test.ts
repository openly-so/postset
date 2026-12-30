import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { incomingSocial } from '../apps/api/incoming-social.ts';
import { finishConnection } from '../packages/application/social.ts';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { rotateStoredSecrets } from '../packages/auth/rotate-secrets.ts';
import { reserveCredits, settleCredits } from '../packages/billing/usage.ts';
import { Rejected } from '../packages/social/x-chat.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { billingCustomers, billingSubscriptions, creditBuckets, creditReservations, organizations, organizationMemberships, planPrices,
  inboxMessages, inboxThreads, socialAccounts, users, workspaces, xChatItems, xSubscriptions } from '../packages/database/schema.ts';
import { manageChat, readChat, replyChat } from '../packages/inbox/x-chat.ts';
import { reconcileActivity } from '../packages/inbox/x-activity.ts';
import { processChat } from '../packages/inbox/x-delivery.ts';
import { xAdapter } from '../packages/social/x.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
test('X: signed events bill each organization once, isolate periods and reconcile a lost deletion', { skip: !database }, async () => {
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
    try { await local.unsafe(await readFile(`${migrationsFolder}/rollback/0036_x_inbox.sql`, 'utf8')); }
    finally { await local.end(); }
    await migrate(db, { migrationsFolder });
    const [owner, other] = await db.insert(users).values(['manager','another'].map(id => ({
      id, name: id, email: `${id}@fixture.invalid`, emailVerified: true,
    }))).returning();
    const key = randomToken();
    const vault = await createVault(key);
    const config = { ...loadConfig({ APP_URL: 'http://localhost:3000', AUTH_SECRET: randomToken(), POSTSET_ENCRYPTION_KEY: key,
      X_CLIENT_ID: 'fixture', X_CLIENT_SECRET: 'test-signing', X_ACTIVITY_WEBHOOK_ID: '55', X_CHAT_ENABLED: 'true',
      DATABASE_URL: url.href, X_CHAT_CLIENT_APP_ID: '12', X_CHAT_OWNER_USER_ID: '44', X_CHAT_OWNER_SIGNING_KEY_VERSION: '1', X_CHAT_OWNER_KEYS_BASE64: 'Zml4dHVyZQ==' }, 'node'),
      mode: 'cloud' as const, policy: { version: 'example', costs: { x: { publish: 3, reply: 1 } } } };
    const scopes = 'tweet.read users.read tweet.write offline.access media.write dm.read dm.write';
    let granted = scopes;
    let identity = '88';
    const adapter = xAdapter(async input => String(input).endsWith('/token') ? Response.json({ access_token: 'fixture', scope: granted, expires_in: 3600 })
      : Response.json({ data: { id: identity, username: 'example', name: 'Example' } }));
    const runtime = { config, vault, adapters: { x: adapter } };
    await db.insert(planPrices).values({ plan: 'pro', interval: 'month', stripePriceId: 'price_chat', currency: 'usd', amount: 1900 });
    async function tenant(slug: string, balance: number, manager: typeof owner) {
      const [org] = await db.insert(organizations).values({ slug, name: slug, createdBy: manager.id }).returning();
      await db.insert(organizationMemberships).values({ organizationId: org.id, userId: manager.id, role: 'admin' });
      await db.insert(billingCustomers).values({ organizationId: org.id, stripeCustomerId: `cus_${slug}` });
      const dates = { organizationId: org.id, startsAt: new Date(Date.now() - 60000) };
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
    const manage = (ids: typeof a, action: 'status' | 'enable' | 'disable' | 'reactivate', consent?: string) =>
      manageChat(db, ids === c ? other : owner, { ...ids, action, consent }, runtime);
    async function authorize(ids: typeof a) {
      const status = await manage(ids, 'status');
      assert.equal(status.cost, 3);
      const url = new URL((await manage(ids, status.state === 'paused' ? 'reactivate' : 'enable', status.consent)).url!);
      assert.equal(url.searchParams.get('scope'), scopes);
      const state = url.searchParams.get('state')!;
      const manager = ids === c ? other : owner;
      await finishConnection(db, manager, 'x', state, 'example', runtime);
      await assert.rejects(finishConnection(db, manager, 'x', state, 'example', runtime));
      await assert.rejects(manage(ids, 'enable', status.consent));
    }
    await assert.rejects(manage(a, 'enable', (await manage(b, 'status')).consent));
    identity = '99';
    await assert.rejects(authorize(a));
    identity = '88';
    granted = scopes.replace(' dm.write', '');
    await assert.rejects(authorize(a), /permissions/);
    granted = scopes;
    for (const ids of [a,b,c]) await authorize(ids);
    assert.ok((await db.select().from(socialAccounts)).every(row => row.generation === 1));
    const inventory = new Map<string, Record<string, unknown>>();
    let deleted = 0, serial = 0;
    const api: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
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
        inventory.delete(url.pathname.split('/').pop()!);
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
    await reconcile();
    assert.equal(serial, 2);
    const app = incomingSocial(db, config);
    const signed = (body: string) => {
      const signature = createHmac('sha256', 'test-signing').update(body).digest('base64');
      return app.request('/webhooks/x', { method: 'POST', body, headers: { 'x-twitter-webhooks-signature-oauth2': `sha256=${signature}` } });
    };
    const send = async (id: string, event = 'chat.received', foreign = false, time = new Date(), request = false) => {
      const tag = Array.from(inventory.values()).find(row => row.event_type === event)?.tag;
      const created_at = time.toISOString();
      const body = JSON.stringify({ data: { event_type: event, created_at, event_uuid: id, tag: foreign ? crypto.randomUUID() : tag,
        filter: { user_id: '88', qualifiers: { conversation_type: 'direct' } }, payload: { id, created_at, sender_id: event === 'chat.sent' ? '88' : request ? '66' : '77',
          conversation_id: request ? '66-88' : '77-88', is_message_request: request, encoded_event: 'synthetic-private' } } });
      return signed(body);
    };
    const messageId = crypto.randomUUID();
    const chat = { decode: async () => ({ text: 'synthetic-private', messageId }), prepare: async () => ({ messageId, requestBody: {} }),
      send: async () => '102' };
    await send('100', 'chat.received', true);
    await send('99', 'chat.received', false, new Date(Date.now() - 60000));
    assert.equal((await db.select().from(xChatItems)).length, 0);
    await Promise.all([send('101'), send('101')]);
    await Promise.all([processChat(db, runtime, chat), processChat(db, runtime, chat)]);
    const rows = await db.select().from(xChatItems);
    assert.equal(rows.length, 3);
    assert.ok(!JSON.stringify(rows).includes('synthetic-private'));
    assert.equal((await db.select().from(creditReservations)).length, 2);
    assert.equal((await manage(a, 'status')).state, 'paused');
    assert.equal((await manage(b, 'status')).state, 'paused');
    await assert.rejects(readChat(db, owner, c, runtime));
    const [item] = await readChat(db, other, c, runtime);
    assert.equal(item.text, 'synthetic-private');
    await replyChat(db, other, c, { id: item.id, text: 'private-reply', requestId: crypto.randomUUID() }, runtime, {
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
    await assert.rejects(replyChat(db, other, c, outgoing, runtime, ambiguous), /already submitted/);
    config.encryptionKey = randomToken();
    const rotated = await createVault(config.encryptionKey, key);
    await rotateStoredSecrets(db, rotated);
    runtime.vault = rotated;
    assert.equal((await readChat(db, other, c, runtime)).find(row => row.id === item.id)?.text, 'synthetic-private');
    await manage(a, 'disable');
    await reconcile();
    assert.equal(deleted, 0);
    await manage(c, 'disable');
    await reconcile();
    assert.equal(deleted, 2);
    assert.equal(inventory.size, 0);
    assert.equal((await manage(c, 'status')).sync, 'off');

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
    const [request] = await readChat(db, other, c, runtime);
    assert.equal(request.request, true);
    await assert.rejects(replyChat(db, other, c, { id: request.id, text: 'no', requestId: crypto.randomUUID() }, runtime, chat), /Accept this request/);
    await db.update(billingSubscriptions).set({ status: 'canceled' }).where(eq(billingSubscriptions.organizationId, second));
    await reconcile();
    assert.equal((await manage(c, 'status')).state, 'off');
    await assert.rejects(readChat(db, other, c, runtime));
    assert.equal(inventory.size, 0);

    await db.update(socialAccounts).set({ inboxEnabled: true }).where(eq(socialAccounts.id, b.accountId));
    await reconcile();
    assert.deepEqual(Array.from(inventory.values(), row => row.event_type).sort(), ['post.mention.create', 'post.reply.create']);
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
    await db.update(workspaces).set({ status: 'archived' }).where(eq(workspaces.id, b.workspaceId));
    await reconcile();
    assert.equal(inventory.size, 0);
  } finally {
    await close();
    await admin.unsafe(`drop database "${name}" with (force)`);
    await admin.end();
  }
});
