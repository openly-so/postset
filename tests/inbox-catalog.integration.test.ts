import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { createVault, randomToken, tokenHash } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { billingCustomers, billingSubscriptions, creditBuckets, inboxMessages, inboxSync, inboxThreads, organizationMemberships,
  organizations, planPrices, socialAccounts, users, workspaceMemberships, xChatItems, xReferences, xSubscriptions } from '../packages/database/schema.ts';
import { reserveCredits, settleCredits } from '../packages/billing/usage.ts';
import { stageChat } from '../packages/inbox/x-delivery.ts';
import { storeInbound } from '../packages/inbox/service.ts';
import { deliverReply, syncInbox } from '../packages/inbox/worker.ts';
import { blueskyChatScopes } from '../packages/social/bluesky-chat.ts';
import { blueskyImageScope } from '../packages/social/bluesky-config.ts';
import { blueskyMetadata, blueskyProvider } from '../packages/social/bluesky.ts';
import { metaAdapter } from '../packages/social/meta.ts';
import { chatScopes, xAdapter } from '../packages/social/x.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const api = '/api/v1';

test('workspace Inbox catalog delivers private messages and enforces REST and MCP boundaries', { skip: !database }, async t => {
  const name = `postset_inbox_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  t.after(async () => {
    await close();
    try { await admin.unsafe(`drop database "${name}"`); } finally { await admin.end(); }
  });
  await migrate(db, { migrationsFolder: 'packages/database/migrations' });
  const vault = await createVault(randomToken());
  const environment = { APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href,
    META_APP_ID: 'fixture', META_APP_SECRET: 'fixture', META_INBOX_PERMISSIONS: 'true',
    X_CLIENT_ID: 'fixture', X_CLIENT_SECRET: 'fixture' };
  const config = loadConfig({ ...environment, META_MESSAGING_PERMISSIONS: 'true', X_ACTIVITY_WEBHOOK_ID: '55', X_CHAT_ENABLED: 'true',
    X_CHAT_CLIENT_APP_ID: '12', X_CHAT_OWNER_USER_ID: '44', X_CHAT_OWNER_SIGNING_KEY_VERSION: '1', X_CHAT_OWNER_KEYS_BASE64: 'Zml4dHVyZQ==' }, 'node');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const now = new Date(Date.now() - 60000);
  const updated_time = now.toISOString();
  const from = { id: '200', name: 'Guest' };
  const page = { id: '100', name: 'Studio' };
  const participants = { data: [page, from] };
  let messages = [
    { id: 'recent', from, message: 'A private hello', created_time: updated_time },
    { id: 'old', from, message: 'Earlier private message', created_time: new Date(now.getTime() - 1000).toISOString() },
  ];
  let publicCalls = 0;
  let directPages = 0;
  let writes = 0;
  let echoDuringSend: (() => Promise<void>) | undefined;
  let uncertain = false;
  const facebook = metaAdapter('facebook', async (input, init) => {
    const target = new URL(String(input));
    assert.equal(target.origin, 'https://graph.facebook.com');
    const endpoint = target.pathname.replace('/v27.0', '');
    if (endpoint === '/100/posts') {
      publicCalls++;
      return Response.json({ data: [] });
    }
    if (endpoint === '/100/conversations') {
      assert.equal(target.searchParams.get('platform'), 'messenger');
      return Response.json({ data: [{ id: 'thread', updated_time: messages[0].created_time, participants }] });
    }
    if (endpoint === '/thread/messages') {
      directPages++;
      const after = target.searchParams.get('after');
      return Response.json(after ? { data: messages.slice(1) } : {
        data: messages.slice(0, 1),
        paging: { next: 'https://never-follow.fixture.invalid', cursors: { after: 'older' } },
      });
    }
    if (endpoint === '/thread') return Response.json({ participants });
    assert.equal(endpoint, '/100/messages');
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.recipient, { id: '200' });
    assert.equal(body.messaging_type, 'RESPONSE');
    writes++;
    if (uncertain) return new Response(null, { status: 500 });
    await echoDuringSend?.();
    return Response.json({ message_id: 'outgoing' });
  });
  const x = xAdapter(async () => { throw new Error('Unexpected public reply network request'); });
  const social = { facebook, x };
  const services = { config, vault, adapters: social, mode: config.mode };
  const app = makeApp(db, config, vault, undefined, social);
  type Actor = { cookie: string } | { token: string };
  async function call(path: string, actor?: Actor, body?: unknown, key: string | null = crypto.randomUUID(), instance = app) {
    const headers = new Headers({ origin, 'x-postset-client-ip': '192.0.2.6' });
    if (actor && 'cookie' in actor) headers.set('cookie', actor.cookie);
    if (actor && 'token' in actor) headers.set('authorization', 'Bearer ' + actor.token);
    if (body !== undefined) headers.set('content-type', 'application/json');
    if (key !== null) headers.set('idempotency-key', key);
    return instance.request(origin + path, { method: body === undefined ? 'GET' : 'POST',
      headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function expect(response: Response | Promise<Response>, status = 200) {
    const ready = await response;
    const body = status !== 204 ? await ready.json() : undefined;
    assert.equal(ready.status, status, JSON.stringify(body?.error));
    return body;
  }
  async function user(name: string) {
    const response = await call('/api/auth/sign-up/email', undefined, {
      name, email: `${name.toLowerCase()}@inbox.fixture.invalid`, password: 'a long fixture password',
    });
    assert.equal(response.status, 200);
    const { user } = await response.json();
    return { id: user.id as string, cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') };
  }
  const owner = await user('Owner');
  const viewer = await user('Viewer');
  const rival = await user('Rival');
  const { workspace } = await expect(call(api + '/onboarding', owner,
    { name: 'Studio', timezone: 'UTC', bootstrapToken: await issueMaintenanceToken(db, 'bootstrap') }), 201);
  const { workspace: other } = await expect(call(api + '/workspaces', owner, { name: 'Other', timezone: 'UTC' }), 201);
  const [outside] = await db.insert(organizations).values({ name: 'Rival', slug: 'rival', createdBy: rival.id }).returning();
  await db.insert(organizationMemberships).values([
    { userId: viewer.id, organizationId: workspace.organizationId, role: 'member' },
    { userId: rival.id, organizationId: outside.id, role: 'admin' },
  ]);
  await db.insert(workspaceMemberships).values({ userId: viewer.id, organizationId: workspace.organizationId,
    workspaceId: workspace.id, role: 'viewer' });
  const path = `${api}/workspaces/${workspace.id}`;
  const conversations = path + '/conversations';
  async function account(provider: 'facebook' | 'x' | 'bluesky', externalId: string, space = workspace, scopes?: string[]) {
    const granted = scopes ?? (provider === 'facebook' ? [...new Set([
      ...facebook.directMessages!.requiredScopes.send, ...facebook.inbox!.requiredScopes!,
    ])] : ['tweet.read', 'tweet.write', 'users.read']);
    const [row] = await db.insert(socialAccounts).values({
      provider, externalId, label: 'Fixture ' + externalId, scopes: granted,
      organizationId: space.organizationId, workspaceId: space.id,
      credentials: await vault.seal(JSON.stringify({ accessToken: 'fixture', scopes: granted, expiresAt: Date.now() + 3600000 }),
        `social:${space.id}:${provider}:${externalId}`), status: 'connected',
    }).returning();
    return row;
  }
  const messenger = await account('facebook', '100');
  const withoutGrant = await account('facebook', '101', workspace, facebook.inbox!.requiredScopes);
  const publicAccount = await account('x', '300');
  await db.update(socialAccounts).set({ inboxEnabled: true }).where(eq(socialAccounts.id, publicAccount.id));
  const otherAccount = await account('x', '301', other);
  const scopes = ['inbox:read', 'inbox:reply', 'inbox:assign', 'inbox:resolve', 'social_accounts:read'];
  function grant(role = 'supervisor', accountScope: string[] | null = null, allowed = scopes) {
    return { name: 'Inbox integration', scopes: allowed, workspaces: [{ workspaceId: workspace.id, role, accountScope }] };
  }
  async function key(...args: Parameters<typeof grant>) {
    return { token: (await expect(call(api + '/api-keys', owner, grant(...args)), 201)).key as string };
  }
  const operator = await key();
  const restricted = await key('editor', [messenger.id], ['inbox:read', 'inbox:assign']);
  const noRead = await key('editor', [messenger.id], ['inbox:reply']);
  await expect(call(path + '/accounts/' + messenger.id + '/inbox', owner, { enabled: true }));
  await db.update(inboxSync).set({ dueAt: new Date() }).where(eq(inboxSync.accountId, messenger.id));
  assert.equal(await syncInbox(db, services), true);
  const nextDirectPage = async () => {
    t.mock.timers.tick(5001);
    assert.equal(await syncInbox(db, services), true);
  };
  await nextDirectPage();
  assert.equal(publicCalls, 1);
  assert.equal(directPages, 2);
  assert.equal(await db.$count(inboxMessages), 2);
  t.mock.timers.tick(300001);
  assert.equal(await syncInbox(db, services), true);
  await nextDirectPage();
  assert.equal(await db.$count(inboxMessages), 2);
  await db.transaction(async tx => {
    await storeInbound(tx, publicAccount, { id: 'post', thread: 'thread', author: 'Public', body: 'A public reply', createdAt: now });
    await storeInbound(tx, otherAccount, { id: 'post', thread: 'thread', author: 'Hidden', body: 'Other workspace', createdAt: now });
  });
  const [dm] = await db.select().from(inboxThreads).where(eq(inboxThreads.kind, 'message'));
  const [publicThread] = await db.select().from(inboxThreads).where(eq(inboxThreads.accountId, publicAccount.id));
  const [publicMessage] = await db.select().from(inboxMessages).where(eq(inboxMessages.threadId, publicThread.id));
  const [otherThread] = await db.select().from(inboxThreads).where(eq(inboxThreads.accountId, otherAccount.id));
  const dmPath = conversations + '/' + dm.id;

  await t.test('reads page by workspace, principal, filter and conversation', async () => {
    await expect(call(conversations, viewer), 403);
    await expect(call(conversations, noRead), 403);
    await expect(call(dmPath, rival), 404);
    await expect(call(dmPath + '/messages', rival, { text: 'Cross-organization' }), 404);
    await expect(call(`${api}/workspaces/${other.id}/conversations/${dm.id}/resolve`, owner, { resolved: true }), 404);
    await expect(call(`${api}/workspaces/${other.id}/conversations/${dm.id}`, owner), 404);
    await expect(call(conversations + '/' + otherThread.id + '/messages', operator), 404);
    await expect(call(conversations + '/' + publicThread.id, restricted), 404);
    const first = await expect(call(conversations + '?limit=1', operator));
    const cursor = first.pagination.next_cursor;
    assert.ok(cursor);
    const second = await expect(call(conversations + '?cursor=' + cursor, operator));
    assert.equal(second.conversations.length, 1);
    assert.deepEqual(new Set([first.conversations[0].type, second.conversations[0].type]), new Set(['direct_message', 'reply_thread']));
    await expect(call(conversations + '?cursor=' + cursor, restricted), 400);
    await expect(call(conversations + '?type=direct_message&cursor=' + cursor, operator), 400);
    assert.deepEqual((await expect(call(conversations, restricted))).conversations.map((item: { id: string }) => item.id), [dm.id]);
    const detail = await expect(call(dmPath, operator));
    assert.equal(detail.conversation.type, 'direct_message');
    assert.equal(detail.capabilities.reply.allowed, true);
    assert.ok(!JSON.stringify(detail).includes('dm:thread'));
    const newest = await expect(call(dmPath + '/messages?limit=1', operator));
    assert.equal(newest.messages[0].text, 'A private hello');
    const older = await expect(call(dmPath + '/messages?cursor=' + newest.pagination.next_cursor, operator));
    assert.equal(older.messages[0].text, 'Earlier private message');
    await expect(call(conversations + '/' + publicThread.id + '/messages?cursor=' + newest.pagination.next_cursor, operator), 400);
    const caps = async (id: string) => expect(call(path + '/social-accounts/' + id + '/capabilities', operator));
    const unsupported = (await caps(publicAccount.id)).capabilities.sendDirectMessages;
    assert.equal(unsupported.code, 'provider_unsupported');
    assert.ok(unsupported.reason);
    const denied = await caps(withoutGrant.id);
    assert.equal(denied.providerCapabilities.readDirectMessages.state, 'requires_scope');
    assert.match(denied.capabilities.readDirectMessages.reason, /grant direct messaging permissions/);
    assert.equal((await caps(messenger.id)).capabilities.sendDirectMessages.allowed, true);
    assert.equal((await expect(call(dmPath, restricted))).capabilities.reply.code, 'insufficient_scope');
  });

  await t.test('Meta keeps comment access and denies DMs when the installation has opted out', async () => {
    const disabled = loadConfig(environment, 'node');
    const withoutMessaging = makeApp(db, disabled, vault, undefined, social);
    for (const id of [messenger.id, withoutGrant.id]) {
      const snapshot = await expect(call(path + '/social-accounts/' + id + '/capabilities', operator, undefined, null, withoutMessaging));
      for (const action of ['readDirectMessages', 'sendDirectMessages']) {
        assert.deepEqual(snapshot.capabilities[action], {
          allowed: false, code: 'provider_access_unavailable', reason: 'Direct messaging access is disabled on this installation.',
        });
      }
      assert.equal(snapshot.providerCapabilities.inbox.state, 'available');
    }
    const rejected = await expect(call(dmPath + '/messages', operator, { text: 'Disabled' }, 'disabled', withoutMessaging), 409);
    assert.equal(rejected.error.code, 'provider_access_unavailable');
    assert.equal(writes, 0);
    const previous = { public: publicCalls, direct: directPages };
    t.mock.timers.tick(300001);
    assert.equal(await syncInbox(db, { ...services, config: disabled }), true);
    assert.equal(publicCalls, previous.public + 1);
    assert.equal(directPages, previous.direct);
  });

  await t.test('Bluesky OAuth enables image and Chat scopes independently', async () => {
    const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = { ...await crypto.subtle.exportKey('jwk', privateKey), alg: 'ES256', kid: 'fixture-key' };
    const env = { ...environment, APP_URL: 'https://postset.fixture.invalid', BLUESKY_PRIVATE_JWK: JSON.stringify(jwk) };
    const issuer = 'https://bsky.social';
    const requested: string[] = [];
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const endpoint = new URL(request.url);
      assert.equal(endpoint.origin, issuer);
      if (endpoint.pathname === '/.well-known/oauth-protected-resource') return new Response(null, { status: 404 });
      if (endpoint.pathname === '/.well-known/oauth-authorization-server') return Response.json({
        issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        pushed_authorization_request_endpoint: issuer + '/par', require_pushed_authorization_requests: true,
        token_endpoint_auth_methods_supported: ['private_key_jwt'], token_endpoint_auth_signing_alg_values_supported: ['ES256'],
        code_challenge_methods_supported: ['S256'], dpop_signing_alg_values_supported: ['ES256'],
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
      });
      assert.equal(endpoint.pathname, '/par');
      assert.equal(request.method, 'POST');
      const body = new URLSearchParams(await request.text());
      requested.push(body.get('scope')!);
      return Response.json({ request_uri: 'urn:ietf:params:oauth:request_uri:fixture', expires_in: 60 }, { status: 201 });
    };
    const [actor] = await db.select({ id: users.id, email: users.email, name: users.name, emailVerified: users.emailVerified })
      .from(users).where(eq(users.id, owner.id));
    const publishingScopes = ['atproto', 'repo:app.bsky.feed.post?action=create'];
    const allScopes = [...publishingScopes, ...blueskyChatScopes];
    const chatAccount = await account('bluesky', 'did:plc:fixture', workspace, allScopes);
    await db.update(socialAccounts).set({ inboxEnabled: true }).where(eq(socialAccounts.id, chatAccount.id));
    for (const setting of [undefined, 'false', 'true']) {
      const local = loadConfig({ ...env, BLUESKY_MESSAGING_PERMISSIONS: setting }, 'node');
      assert.ok(local.bluesky);
      const enabled = setting === 'true';
      assert.deepEqual(blueskyMetadata(local.bluesky).scope?.split(' '), allScopes);
      const provider = blueskyProvider(db, vault, local.bluesky, send);
      assert.equal(provider.adapter.directMessages?.permits(allScopes, local.social.bluesky, 'send'), enabled);
      const redirect = new URL(await provider.begin(actor, workspace.id));
      assert.equal(redirect.pathname, '/authorize');
      assert.deepEqual(requested.pop()?.split(' '), enabled ? allScopes : publishingScopes);
      const instance = makeApp(db, local, vault, undefined, social);
      const snapshot = await expect(call(path + '/social-accounts/' + chatAccount.id + '/capabilities', operator, undefined, null, instance));
      for (const action of ['readDirectMessages', 'sendDirectMessages']) {
        assert.equal(snapshot.capabilities[action].allowed, enabled);
        if (!enabled) {
          assert.equal(snapshot.capabilities[action].code, 'provider_access_unavailable');
          assert.match(snapshot.capabilities[action].reason, /disabled on this installation/);
        }
      }
    }
    const images = loadConfig({ ...env, BLUESKY_IMAGE_PERMISSIONS: 'true' }, 'node');
    assert.ok(images.bluesky);
    assert.ok(blueskyMetadata(images.bluesky).scope?.split(' ').includes(blueskyImageScope));
    await blueskyProvider(db, vault, images.bluesky, send).begin(actor, workspace.id);
    assert.deepEqual(requested.pop()?.split(' '), [...publishingScopes, blueskyImageScope]);
  });

  await t.test('REST queues once, delivers once, merges a concurrent provider echo and reuses triage', async () => {
    const send = (text: string, idempotency: string | null = 'dm-send') => call(dmPath + '/messages', operator, { text }, idempotency);
    await expect(send('A private answer', null), 400);
    await expect(call(dmPath + '/messages', restricted, { text: 'Denied' }), 403);
    await expect(call(dmPath + '/assign', restricted, { userId: owner.id }), 403);
    await expect(call(dmPath + '/assign', operator, { userId: viewer.id }), 409);
    await expect(call(dmPath + '/assign', operator, { userId: owner.id }, 'assignment'), 204);
    await expect(call(dmPath + '/assign', operator, { userId: owner.id }, 'assignment'), 204);
    await expect(call(dmPath + '/assign', operator, { userId: null }, 'assignment'), 409);
    await expect(call(dmPath + '/resolve', operator, { resolved: true }, null), 400);
    await expect(call(dmPath + '/resolve', operator, { resolved: true }, 'resolve'), 204);
    assert.equal((await expect(call(dmPath, operator))).capabilities.reply.code, 'conversation_closed');
    await expect(send('A private answer'), 409);
    await expect(call(dmPath + '/resolve', operator, { resolved: false }), 204);

    const copies = await Promise.all([expect(send('A private answer'), 202), expect(send('A private answer'), 202)]);
    assert.deepEqual(copies[0], copies[1]);
    assert.equal((await expect(send('Different answer'), 409)).error.code, 'idempotency_key_conflict');
    assert.equal(writes, 0);
    echoDuringSend = async () => {
      messages = [{ id: 'outgoing', from: page, message: 'A private answer', created_time: new Date().toISOString() }, ...messages];
      t.mock.timers.tick(300001);
      assert.equal(await syncInbox(db, services), true);
      assert.equal(await db.$count(inboxMessages, eq(inboxMessages.externalId, 'dm:outgoing')), 1);
    };
    assert.equal(await deliverReply(db, services), true);
    echoDuringSend = undefined;
    assert.equal(writes, 1);
    const outbound = await db.select().from(inboxMessages).where(and(eq(inboxMessages.threadId, dm.id), eq(inboxMessages.direction, 'outbound')));
    assert.deepEqual(outbound.map(row => [row.id, row.status, row.externalId]), [[copies[0].id, 'sent', 'dm:outgoing']]);
    assert.equal(await deliverReply(db, services), false);
    await expect(call(path + '/saved-replies', owner, { title: 'Follow up', body: 'Can we help?' }), 201);
    assert.equal((await expect(call(path + '/saved-replies', owner))).replies.length, 1);
  });

  await t.test('ambiguous delivery requires reconciliation and messaging windows deny with a reason', async () => {
    uncertain = true;
    const queued = await expect(call(dmPath + '/messages', operator, { text: 'A second answer' }), 202);
    await deliverReply(db, services);
    assert.equal(writes, 2);
    assert.equal(await deliverReply(db, services), false);
    const [item] = await db.select().from(inboxMessages).where(eq(inboxMessages.id, queued.id));
    assert.equal(item.status, 'outcome_unknown');
    await expect(call(api + '/inbox/' + dm.id + '/replies/' + queued.id + '/reconcile',
      owner, { outcome: 'published', externalId: 'verified', reason: 'Verified in the provider conversation' }), 204);
    const [checked] = await db.select().from(inboxMessages).where(eq(inboxMessages.id, item.id));
    assert.equal(checked.externalId, 'dm:verified');
    const pending = await expect(call(dmPath + '/messages', operator, { text: 'This will expire before delivery' }), 202);
    await db.update(inboxMessages).set({ createdAt: new Date(0) }).where(and(
      eq(inboxMessages.threadId, dm.id), eq(inboxMessages.direction, 'inbound')));
    const detail = await expect(call(dmPath, operator));
    assert.equal(detail.capabilities.reply.code, 'messaging_window_closed');
    assert.match(detail.capabilities.reply.reason, /new incoming message/);
    await expect(call(dmPath + '/messages', operator, { text: 'Too late' }), 409);
    await deliverReply(db, services);
    assert.equal(writes, 2);
    const [expired] = await db.select().from(inboxMessages).where(eq(inboxMessages.id, pending.id));
    assert.equal(expired.failure, 'messaging_window_closed');
    await db.update(inboxMessages).set({ createdAt: now }).where(and(
      eq(inboxMessages.threadId, dm.id), eq(inboxMessages.direction, 'inbound')));
  });

  await t.test('REST write quota leaves capability reads available', async () => {
    const rateActor = await key();
    const limited = makeApp(db, { ...config, rateLimit: { ...config.rateLimit, inbox: 1, workspaceMultiplier: 100, organizationMultiplier: 100 } }, vault, undefined, social);
    const request = (route: string, body?: unknown) => call(route, rateActor, body, crypto.randomUUID(), limited);
    await expect(request(dmPath));
    await expect(request(dmPath + '/resolve', { resolved: false }), 204);
    const response = await request(dmPath + '/resolve', { resolved: true });
    assert.equal(response.status, 429);
    assert.ok(response.headers.get('Retry-After'));
    assert.equal((await expect(request(dmPath))).capabilities.reply.allowed, true);
    assert.equal((await expect(request(path + '/social-accounts/' + messenger.id + '/capabilities'))).capabilities.sendDirectMessages.allowed, true);
    assert.equal((await expect(request(dmPath))).conversation.resolvedAt, null);
  });

  await t.test('MCP catalog uses OAuth grants and Inbox write quota', async () => {
    const redirect = 'http://127.0.0.1:8390/callback';
    const resource = origin + '/mcp';
    const agent = await expect(call(api + '/agents', owner, { ...grant('supervisor', [messenger.id, publicAccount.id]), redirectUri: redirect }), 201);
    const verifier = randomToken(48);
    const { nonce } = await expect(call(api + '/agents/consent', owner, {
      response_type: 'code', client_id: agent.clientId, redirect_uri: redirect, resource, code_challenge_method: 'S256',
      code_challenge: Buffer.from(await tokenHash(verifier), 'hex').toString('base64url'), scope: scopes.join(' '),
    }));
    const consent = await expect(call(api + '/agents/' + agent.id + '/authorize', owner, { nonce }));
    const token = await expect(app.request(origin + '/oauth/token', { method: 'POST', body: new URLSearchParams({
      client_id: agent.clientId, redirect_uri: redirect, resource, grant_type: 'authorization_code', code_verifier: verifier,
      code: new URL(consent.url).searchParams.get('code')!,
    }) }));
    let instance = app;
    const external = new Client({ name: 'inbox-fixture', version: '1.0.0' });
    await external.connect(new StreamableHTTPClientTransport(new URL(resource), {
      async fetch(input, init) {
        const headers = new Headers(init?.headers);
        headers.set('authorization', 'Bearer ' + token.access_token);
        return instance.fetch(new Request(input, { ...init, headers }));
      },
    }));
    try {
      const expected = ['list_conversations', 'get_conversation', 'list_messages', 'send_message', 'reply_to_comment',
        'assign_conversation', 'resolve_conversation'].map(name => 'postset.' + name);
      const tools = (await external.listTools()).tools;
      assert.deepEqual(new Set(tools.map(tool => tool.name).filter(name => expected.includes(name))), new Set(expected));
      const thread = { workspaceId: workspace.id, conversationId: dm.id };
      const publicArgs = { ...thread, conversationId: publicThread.id };
      async function tool(name: string, args: Record<string, unknown>, error?: string) {
        const result = await external.callTool({ name: 'postset.' + name, arguments: args });
        assert.ok(Array.isArray(result.content));
        const first = result.content[0];
        assert.equal(first.type, 'text');
        const value = JSON.parse(first.text);
        assert.equal(!!result.isError, !!error, JSON.stringify(value));
        if (error) assert.equal(value.error, error);
        return value;
      }
      const listing = await tool('list_conversations', { workspaceId: workspace.id, limit: 1 });
      assert.ok(listing.pagination.next_cursor);
      await tool('get_conversation', { ...thread, workspaceId: other.id }, 'request_failed');
      await tool('list_messages', { ...thread, cursor: listing.pagination.next_cursor }, 'invalid_cursor');
      assert.equal((await tool('get_conversation', thread)).conversation.type, 'direct_message');
      assert.ok((await tool('list_messages', { ...thread, limit: 1 })).pagination.next_cursor);
      await tool('send_message', { ...publicArgs, text: 'No', idempotencyKey: 'not-dm' }, 'conversation_type_unsupported');
      await tool('reply_to_comment', { ...thread, replyTo: publicMessage.id, text: 'No', idempotencyKey: 'not-public' }, 'conversation_type_unsupported');
      const reply = { ...publicArgs, replyTo: publicMessage.id, text: 'Public answer', idempotencyKey: 'reply' };
      assert.deepEqual(await tool('reply_to_comment', reply), await tool('reply_to_comment', reply));
      const message = { ...thread, text: 'MCP answer', idempotencyKey: 'dm' };
      assert.deepEqual(await tool('send_message', message), await tool('send_message', message));
      await tool('send_message', { ...message, text: 'Changed' }, 'idempotency_key_conflict');
      await tool('assign_conversation', { ...thread, userId: owner.id, idempotencyKey: 'assign' });
      await tool('resolve_conversation', { ...thread, resolved: true, idempotencyKey: 'resolve' });
      instance = makeApp(db, { ...config, rateLimit: { ...config.rateLimit, inbox: 1 } }, vault, undefined, social);
      await tool('resolve_conversation', { ...thread, resolved: false, idempotencyKey: 'reopen' }, 'rate_limited');
      assert.equal((await tool('get_conversation', thread)).capabilities.reply.code, 'conversation_closed');
    } finally { await external.close(); }
  });

  await t.test('conversations are assigned to members or authorized agents, and "mine" means the caller', async () => {
    const redirect = 'http://127.0.0.1:8391/callback';
    const resource = origin + '/mcp';
    type Grant = { workspaceId: string; role: string; accountScope: string[] | null };
    async function agent(name: string, workspaces: Grant[], allowed = scopes) {
      return expect(call(api + '/agents', owner, { name, scopes: allowed, workspaces, redirectUri: redirect }), 201) as Promise<
        { id: string; clientId: string; name: string }>;
    }
    const studio = (role = 'supervisor', accountScope: string[] | null = null) => [{ workspaceId: workspace.id, role, accountScope }];
    async function connectAgent(registered: { id: string; clientId: string }, allowed = scopes, instance = app) {
      const verifier = randomToken(48);
      const { nonce } = await expect(call(api + '/agents/consent', owner, {
        response_type: 'code', client_id: registered.clientId, redirect_uri: redirect, resource, code_challenge_method: 'S256',
        code_challenge: Buffer.from(await tokenHash(verifier), 'hex').toString('base64url'), scope: allowed.join(' '),
      }));
      const consent = await expect(call(api + '/agents/' + registered.id + '/authorize', owner, { nonce }));
      const token = await expect(app.request(origin + '/oauth/token', { method: 'POST', body: new URLSearchParams({
        client_id: registered.clientId, redirect_uri: redirect, resource, grant_type: 'authorization_code', code_verifier: verifier,
        code: new URL(consent.url).searchParams.get('code')!,
      }) }));
      const client = new Client({ name: 'assign-fixture', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
        async fetch(input, init) {
          const headers = new Headers(init?.headers);
          headers.set('authorization', 'Bearer ' + token.access_token);
          return instance.fetch(new Request(input, { ...init, headers }));
        },
      }));
      async function tool(name: string, args: Record<string, unknown>, error?: string) {
        const result = await client.callTool({ name: 'postset.' + name, arguments: args });
        assert.ok(Array.isArray(result.content));
        const first = result.content[0];
        assert.equal(first.type, 'text');
        const value = JSON.parse(first.text);
        assert.equal(!!result.isError, !!error, JSON.stringify(value));
        if (error) assert.equal(value.error, error);
        return value;
      }
      return { tool, close: () => client.close() };
    }
    const thread = async (id = dm.id) => (await db.select().from(inboxThreads).where(eq(inboxThreads.id, id)))[0];
    const publicPath = conversations + '/' + publicThread.id;
    await expect(call(dmPath + '/resolve', owner, { resolved: false }), 204);

    const management = ['inbox:x_manage'];
    const settings = await connectAgent(await agent('Settings only', studio('supervisor', [publicAccount.id]), management), management);
    try {
      const ids = { workspaceId: workspace.id, accountId: publicAccount.id };
      const path = `${api}/workspaces/${workspace.id}/accounts/${publicAccount.id}/x-chat`;
      const interactive = await expect(call(path, owner));
      assert.ok(interactive.consent);
      assert.equal(interactive.cost, undefined);
      const state = await settings.tool('manage_x_chat', { ...ids, action: 'status' });
      assert.equal(state.state, 'off');
      assert.ok(!('consent' in state) && !('cost' in state));
      const requested = await settings.tool('manage_x_chat', { ...ids, action: 'enable' });
      assert.equal(new URL(requested.url).origin, origin);
      assert.equal(new URL(requested.url).searchParams.get('xChat'), publicAccount.id);
      assert.equal((await expect(call(path, owner))).state, 'off');
      await settings.tool('list_inbox_threads', { workspaceId: workspace.id }, 'insufficient_scope');
      await expect(call(path + '/messages', owner), 403);
      assert.equal((await settings.tool('manage_x_chat', { ...ids, action: 'disable' })).state, 'off');
      // An existing grant still needs fresh human consent. Management alone cannot read or send.
      await db.update(socialAccounts).set({ scopes: chatScopes, credentials: await vault.seal(JSON.stringify({
        accessToken: 'fixture', scopes: chatScopes, expiresAt: Date.now() + 3600000,
      }), `social:${workspace.id}:x:300`) }).where(eq(socialAccounts.id, publicAccount.id));
      const active = await expect(call(path, owner, { action: 'enable', consent: interactive.consent }));
      assert.equal(active.state, 'active');
      assert.equal(active.cost, undefined);
      assert.equal(active.url, undefined);
      assert.deepEqual(await expect(call(path + '/conversations', owner, { period: active.period })), []);
      const current = await settings.tool('manage_x_chat', { ...ids, action: 'status' });
      assert.equal(current.period, active.period);
      assert.equal(current.canReply, false);
      assert.equal(current.sync, 'syncing');
      await expect(call(path + '/messages', viewer), 403);
      assert.deepEqual(await expect(call(path + '/messages', owner, { period: current.period, conversation: '11-22' })), []);
      await expect(call(path + '/reply', owner, { id: crypto.randomUUID(), requestId: crypto.randomUUID(), text: 'not sent' }), 409);
      await expect(call(path + '/accept', owner, { id: crypto.randomUUID(), confirm: true }), 409);
      await expect(call(path + '/history', owner, { id: crypto.randomUUID(), confirm: true }), 409);
      await expect(call(path, owner, { action: 'enable', consent: interactive.consent }), 409);
      const disable = { ...ids, action: 'disable', period: current.period };
      assert.equal((await settings.tool('manage_x_chat', disable)).state, 'off');
      assert.equal((await settings.tool('manage_x_chat', disable)).state, 'off');
      await expect(call(path + '/messages', owner), 403);
      const fresh = await expect(call(path, owner));
      await expect(call(path, owner, { action: 'enable', consent: fresh.consent }));
      await expect(call(path, owner, { action: 'disable', period: current.period }), 409);
      assert.equal((await settings.tool('manage_x_chat', { ...ids, action: 'status' })).state, 'active');
      await db.update(socialAccounts).set({ status: 'disconnected', credentials: null }).where(eq(socialAccounts.id, publicAccount.id));
      assert.equal((await settings.tool('manage_x_chat', { ...ids, action: 'status' })).state, 'off');
      await db.update(socialAccounts).set({ status: 'connected', scopes: publicAccount.scopes, credentials: publicAccount.credentials }).where(eq(socialAccounts.id, publicAccount.id));
    } finally { await settings.close(); }

    const cloud = { ...config, mode: 'cloud' as const, encryptionKey: randomToken(), policy: { version: 'test', costs: { x: { publish: 3 } } },
      xActivityApp: { clientId: 'fixture', appId: '12', webhookId: '55', bearerToken: 'app-only' } };
    t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
      assert.equal(new URL(input).pathname, '/2/webhooks');
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer app-only');
      return Response.json({ data: [{ id: '55', url: origin + '/webhooks/x', valid: true }] });
    });
    const storage = { async put() {}, async delete() {}, async get() { return null; } };
    const cloudApp = makeApp(db, cloud, vault, storage, social);
    const organizationId = workspace.organizationId;
    const startsAt = new Date(Date.now() - 60000), endsAt = new Date(Date.now() + 86400000);
    await db.insert(planPrices).values([
      { plan: 'starter', interval: 'month', currency: 'usd', amount: 900, stripePriceId: 'price_fixture' },
      { plan: 'pro', interval: 'month', currency: 'usd', amount: 1900, stripePriceId: 'price_pro' },
    ]);
    await db.insert(billingCustomers).values({ organizationId, stripeCustomerId: 'cus_fixture' });
    await db.insert(billingSubscriptions).values({ organizationId, id: 'sub_fixture', status: 'active', stripePriceId: 'price_fixture', startsAt, endsAt });
    await db.insert(creditBuckets).values({ organizationId, startsAt, expiresAt: endsAt, granted: 3, available: 3, kind: 'standard', key: 'initial' });
    const connection = await account('x', '302', workspace, chatScopes);
    const ids = { workspaceId: workspace.id, accountId: connection.id };
    const endpoint = `${path}/accounts/${ids.accountId}/x-chat`;
    const web = (body?: unknown, status = 200) => expect(call(endpoint, owner, body, crypto.randomUUID(), cloudApp), status);
    const manager = await connectAgent(await agent('Cloud settings', studio('supervisor', [connection.id]), management), management, cloudApp);
    try {
      const viaMcp = (action: string) => manager.tool('manage_x_chat', { ...ids, action });
      const get = (url: string, status = 200) => expect(call(url, owner, undefined, crypto.randomUUID(), cloudApp), status);
      const space = (await get(path)).workspace;
      assert.equal(space.capabilities.inbox.allowed, false);
      assert.ok(!('xChat' in space.capabilities));
      await get(`${api}/inbox?workspaceId=${workspace.id}`, 403);
      await web(undefined, 403);
      await get(`${endpoint}/messages`, 403);
      await expect(call(`${endpoint}/reply`, owner, { checkOnly: true, requestId: crypto.randomUUID(), id: crypto.randomUUID(), text: 'blocked' },
        crypto.randomUUID(), cloudApp), 403);
      for (const action of ['enable', 'reactivate']) {
        await web({ action }, 403);
        await manager.tool('manage_x_chat', { ...ids, action }, 'inbox_unavailable');
      }
      await manager.tool('manage_x_chat', { ...ids, action: 'status' }, 'inbox_unavailable');
      const textOnly = await account('x', '303');
      const caps = `${path}/social-accounts/${textOnly.id}/capabilities`;
      const starter = await get(caps);
      assert.equal(starter.capabilities.manageXChat.code, 'inbox_unavailable');
      assert.ok(starter.capabilities.publish.allowed && starter.capabilities.schedule.allowed);
      const unpriced = makeApp(db, { ...cloud, policy: { version: 'test', costs: {} } }, vault, storage, social);
      const blocked = await expect(call(caps, owner, undefined, crypto.randomUUID(), unpriced));
      assert.equal(blocked.capabilities.publish.code, 'publishing_disabled');
      assert.equal(blocked.capabilities.schedule.code, 'publishing_disabled');
      assert.equal(blocked.capabilities.requestApproval.code, 'approval_not_required');
      await db.update(billingSubscriptions).set({ endsAt: startsAt, stripePriceId: 'price_pro' }).where(eq(billingSubscriptions.organizationId, organizationId));
      await web(undefined, 403);
      await web({ action: 'enable' }, 403);
      await db.update(billingSubscriptions).set({ endsAt, status: 'trialing' }).where(eq(billingSubscriptions.organizationId, organizationId));
      assert.ok((await get(path)).workspace.capabilities.inbox.allowed);
      assert.ok((await get(caps)).capabilities.manageXChat.allowed);
      assert.equal((await get(`${path}/accounts`)).xChatAvailable, true);
      const unconfigured = loadConfig(environment, 'node');
      const offline = makeApp(db, { ...cloud, xActivity: unconfigured.xActivity, xActivityApp: undefined }, vault, storage, social);
      const off = (url: string) => expect(call(url, owner, undefined, crypto.randomUUID(), offline));
      assert.equal((await off(`${path}/accounts`)).xChatAvailable, false);
      const hidden = await off(caps);
      assert.equal(hidden.capabilities.manageXChat.code, 'x_chat_unavailable');
      assert.ok(hidden.capabilities.publish.allowed && hidden.capabilities.schedule.allowed);
      const self = makeApp(db, unconfigured, vault, storage, social);
      assert.equal((await expect(call(`${path}/accounts`, owner, undefined, crypto.randomUUID(), self))).xChatAvailable, true);
      assert.ok((await expect(call(caps, owner, undefined, crypto.randomUUID(), self))).capabilities.manageXChat.allowed);
      assert.equal((await expect(call(endpoint, owner, undefined, crypto.randomUUID(), self))).configured, false);
      const managerScopes = [...management, 'social_accounts:read'];
      const disabledManager = await connectAgent(await agent('Offline settings', studio('supervisor', [connection.id]), managerScopes), managerScopes, offline);
      try {
        const snapshot = await disabledManager.tool('get_social_capabilities', ids);
        assert.equal(snapshot.capabilities.manageXChat.code, 'x_chat_unavailable');
        const list = await disabledManager.tool('list_social_accounts', { workspaceId: workspace.id });
        assert.deepEqual(list.accounts.map((row: { id: string }) => row.id), [connection.id]);
        assert.deepEqual(list.accounts[0].capabilities.manageXChat, snapshot.capabilities.manageXChat);
      } finally { await disabledManager.close(); }
      const initial = await web();
      assert.equal(initial.cost, 3);
      const enabled = await web({ action: 'enable', consent: initial.consent });
      assert.equal((await viaMcp('status')).state, 'active');
      const offlineActive = await off(endpoint);
      assert.equal(offlineActive.configured, false);
      assert.equal(offlineActive.canDisable, true);
      assert.equal(offlineActive.canReply, false);
      assert.equal(offlineActive.consent, undefined);
      assert.equal((await off(caps)).capabilities.manageXChat.allowed, false);
      assert.ok((await off(`${path}/social-accounts/${connection.id}/capabilities`)).capabilities.manageXChat.allowed);
      await expect(call(endpoint, viewer, { action: 'disable', period: enabled.period }, crypto.randomUUID(), offline), 403);
      await db.transaction(async tx => {
        const id = crypto.randomUUID();
        assert.ok(await reserveCredits(tx, { id, organizationId, subjectId: id, operation: 'publish', provider: 'x', policy: 'test', cost: 3 }));
        await settleCredits(tx, id, true);
      });
      const paused = await viaMcp('status');
      assert.equal(paused.state, 'paused');
      assert.equal(paused.cost, 3);
      const gap = new Date().toISOString();
      await web({ action: 'reactivate', consent: (await web()).consent }, 409);
      await db.insert(creditBuckets).values({ organizationId, startsAt, expiresAt: endsAt, granted: 3, available: 3, kind: 'standard', key: 'refill' });
      assert.equal((await viaMcp('status')).state, 'paused');
      const link = await viaMcp('reactivate');
      assert.equal(new URL(link.url).searchParams.get('xChat'), connection.id);
      assert.equal(new URL(link.url).origin, origin);
      assert.ok(!link.consent && !link.canReply);
      const fresh = await web();
      assert.equal(fresh.state, 'paused');
      await web({ action: 'reactivate', consent: initial.consent }, 403);
      await expect(call(endpoint, viewer, { action: 'reactivate', consent: fresh.consent }, crypto.randomUUID(), cloudApp), 403);
      t.mock.timers.tick(1000);
      const resumed = await web({ action: 'reactivate', consent: fresh.consent });
      assert.notEqual(resumed.period, enabled.period);
      assert.equal((await viaMcp('status')).period, resumed.period);
      assert.equal((await viaMcp('status')).state, 'active');
      await web({ action: 'reactivate', consent: fresh.consent }, 409);
      await web({ action: 'disable', period: enabled.period }, 409);
      const [sub] = await db.insert(xSubscriptions).values({ application: 'fixture', externalId: '302', webhook: '55', event: 'chat.received' }).returning();
      await db.insert(xReferences).values({ ...ids, organizationId, subscriptionId: sub.id, period: resumed.period, since: new Date() });
      await stageChat(db, cloud, { data: { event_type: 'chat.received', tag: sub.tag, event_uuid: 'gap', filter: { user_id: '302' },
        created_at: gap, payload: { id: '601', sender_id: '100', conversation_id: '100-302', encoded_event: 'synthetic', created_at: gap } } });
      assert.equal((await db.select().from(xChatItems).where(eq(xChatItems.accountId, ids.accountId))).length, 0);
      await expect(call(api + '/organization/x-chat/unresolved', viewer), 403);
      assert.deepEqual(await expect(call(api + '/organization/x-chat/unresolved', owner)), []);
      await web({ action: 'disable', period: resumed.period });
      assert.equal((await viaMcp('status')).state, 'off');
    } finally { await manager.close(); }

    const triage = await agent('Triage bot', studio());
    const editorBot = await agent('Editor bot', studio('editor'));
    const revoked = await agent('Revoked bot', studio());
    const viewerBot = await agent('Viewer bot', studio('viewer'), ['inbox:read']);
    const elsewhere = await agent('Elsewhere bot', [{ workspaceId: other.id, role: 'supervisor', accountScope: null }]);
    const scoped = await agent('Scoped bot', studio('editor', [publicAccount.id]));
    const blind = await agent('Blind bot', studio('supervisor'), ['inbox:assign', 'inbox:resolve']);
    await expect(call(api + '/agents/' + revoked.id + '/revoke', owner, {}), 204);

    const listed = await expect(call(dmPath + '/assignees', operator));
    const agentNames = listed.assignees.filter((item: { type: string }) => item.type === 'agent').map((item: { name: string }) => item.name);
    // The agent from the MCP catalog test is also granted this workspace and both accounts.
    assert.deepEqual(agentNames, ['Editor bot', 'Inbox integration', 'Triage bot']);
    assert.deepEqual(listed.assignees.map((item: { type: string }) => item.type), ['member', 'agent', 'agent', 'agent']);
    assert.deepEqual(listed.assignees[0], { id: owner.id, name: 'Owner', type: 'member' });
    assert.deepEqual((await expect(call(api + '/inbox/' + dm.id + '/assignees', owner))).members, listed.assignees);
    assert.deepEqual((await expect(call(publicPath + '/assignees', operator))).assignees.map((item: { name: string }) => item.name),
      ['Owner', 'Editor bot', 'Inbox integration', 'Scoped bot', 'Triage bot']);
    await expect(call(dmPath + '/assignees', restricted), 403);
    await expect(call(dmPath + '/assignees', noRead), 403);

    await expect(call(dmPath + '/assign', operator, { agentId: triage.id }), 204);
    let row = await thread();
    assert.equal(row.assignedAgentId, triage.id);
    assert.equal(row.assignedTo, null);
    const view = (await expect(call(dmPath, operator))).conversation;
    assert.equal(view.assignedAgentId, triage.id);
    assert.equal(view.assignedTo, null);
    assert.equal((await expect(call(api + '/inbox/' + dm.id, owner))).conversation.assignee, 'Triage bot');
    await expect(call(dmPath + '/assign', operator, { userId: owner.id }), 204);
    row = await thread();
    assert.deepEqual([row.assignedTo, row.assignedAgentId], [owner.id, null]);
    await expect(call(api + '/inbox/' + dm.id + '/assign', owner, { agentId: editorBot.id }, null), 204);
    assert.deepEqual([(await thread()).assignedTo, (await thread()).assignedAgentId], [null, editorBot.id]);
    await expect(call(dmPath + '/assign', operator, { userId: null }), 204);
    row = await thread();
    assert.deepEqual([row.assignedTo, row.assignedAgentId], [null, null]);
    await expect(call(dmPath + '/assign', operator, { userId: owner.id, agentId: triage.id }), 400);
    await expect(call(dmPath + '/assign', operator, {}), 400);
    for (const ineligible of [revoked, viewerBot, elsewhere, scoped, blind]) {
      const denied = await expect(call(dmPath + '/assign', operator, { agentId: ineligible.id }), 409);
      assert.equal(denied.error.message, 'That agent cannot access this conversation.');
    }
    await expect(call(dmPath + '/assign', operator, { agentId: owner.id }), 400);
    await expect(call(dmPath + '/assign', operator, { agentId: crypto.randomUUID() }), 409);
    await expect(call(dmPath + '/assign', operator, { userId: triage.id }), 409);
    await expect(call(publicPath + '/assign', operator, { agentId: scoped.id }), 204);
    assert.equal((await thread(publicThread.id)).assignedAgentId, scoped.id);

    const { tool, close } = await connectAgent(triage);
    try {
      const mcpAssignees = await tool('list_assignees', { workspaceId: workspace.id, conversationId: dm.id });
      assert.deepEqual(mcpAssignees.assignees, listed.assignees);
      await tool('list_assignees', { workspaceId: other.id, conversationId: dm.id }, 'request_failed');
      const args = { workspaceId: workspace.id, conversationId: dm.id };
      await tool('assign_conversation', { ...args, userId: owner.id, agentId: triage.id, idempotencyKey: 'both' }, 'invalid_input');
      await tool('assign_conversation', { ...args, agentId: blind.id, idempotencyKey: 'blind' }, 'request_failed');
      await tool('assign_conversation', { ...args, agentId: triage.id, idempotencyKey: 'self' });
      assert.deepEqual([(await thread()).assignedTo, (await thread()).assignedAgentId], [null, triage.id]);
      await tool('assign_conversation', { ...args, userId: owner.id, idempotencyKey: 'self' }, 'idempotency_key_conflict');
      await tool('assign_inbox_thread', { threadId: publicThread.id, userId: owner.id });
      assert.deepEqual([(await thread(publicThread.id)).assignedTo, (await thread(publicThread.id)).assignedAgentId], [owner.id, null]);

      // The agent acts for its owner, but its own assignments are not the owner's.
      const mine = await tool('list_conversations', { workspaceId: workspace.id, assignee: 'me' });
      assert.deepEqual(mine.conversations.map((item: { id: string }) => item.id), [dm.id]);
      assert.equal(mine.conversations[0].assignedAgentId, triage.id);
      const open = await tool('list_conversations', { workspaceId: workspace.id, assignee: 'unassigned' });
      assert.ok(!open.conversations.some((item: { id: string }) => item.id === dm.id || item.id === publicThread.id));
      const inbox = await tool('list_inbox_threads', { workspaceId: workspace.id, view: 'mine' });
      assert.deepEqual(inbox.threads.map((item: { id: string }) => item.id), [dm.id]);
      assert.equal(inbox.counts.mine, 1);
      const ownerMine = await expect(call(api + '/inbox?view=mine&workspaceId=' + workspace.id, owner));
      assert.deepEqual(ownerMine.threads.map((item: { id: string }) => item.id), [publicThread.id]);
      assert.equal(ownerMine.counts.mine, 1);
      assert.deepEqual((await expect(call(conversations + '?assignee=me', operator))).conversations.map((item: { id: string }) => item.id),
        [publicThread.id]);
      await tool('assign_conversation', { ...args, agentId: null, idempotencyKey: 'unassign' });
      assert.deepEqual((await tool('list_conversations', { workspaceId: workspace.id, assignee: 'me' })).conversations, []);
    } finally { await close(); }

    await expect(call(dmPath + '/assign', operator, { agentId: editorBot.id }), 204);
    await expect(call(api + '/agents/' + editorBot.id + '/revoke', owner, {}), 204);
    assert.equal((await thread()).assignedAgentId, null);
    assert.ok(!(await expect(call(dmPath + '/assignees', operator))).assignees.some((item: { id: string }) => item.id === editorBot.id));
  });

  const spec = await expect(app.request(origin + api + '/openapi.json'));
  const openapi = api + '/workspaces/{id}/conversations';
  const contracts = [spec.paths[openapi].get, spec.paths[openapi + '/{conversationId}'].get,
    ...['messages', 'assign', 'resolve'].flatMap(segment => Object.values(spec.paths[openapi + '/{conversationId}/' + segment]))];
  assert.equal(contracts.length, 6);
  assert.equal(new Set(contracts.flatMap(contract => contract['x-mcp-tools'])).size, 7);
  const assignees = spec.paths[openapi + '/{conversationId}/assignees'].get;
  assert.deepEqual(assignees['x-mcp-tools'], ['postset.list_assignees']);
  assert.equal(assignees['x-required-scope'], 'inbox:assign');
  assert.ok(spec.paths[openapi + '/{conversationId}'].get.responses['200'].content['application/json'].schema.properties.conversation.properties.assignedAgentId);
  for (const contract of contracts.filter(contract => contract['x-required-scope'] !== 'inbox:read')) {
    assert.ok(contract.parameters.some((parameter: { name: string; required: boolean }) => parameter.name === 'Idempotency-Key' && parameter.required));
  }
});
