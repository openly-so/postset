import assert from 'node:assert/strict';
import test from 'node:test';
import { blueskyChat, blueskyChatScopes } from '../packages/social/bluesky-chat.ts';
import { metaAdapter } from '../packages/social/meta.ts';

const client = { id: 'fixture', secret: 'fixture', inboxPermissions: true, messagingPermissions: true };
const credentials = { accessToken: 'fixture', expiresAt: Date.now() + 3600000, scopes: [] as string[] };

test('Bluesky Chat uses independent grants, the PDS proxy and a paged existing conversation', async () => {
  const sentAt = new Date().toISOString();
  const calls: string[] = [];
  let scopes = blueskyChatScopes;
  const chat = blueskyChat(async (did, flowId) => {
    assert.equal(did, 'did:plc:owner');
    assert.equal(flowId, 'fixture');
    return { did, scopes, async fetch(path, init) {
      const url = new URL(path, 'https://pds.fixture.invalid');
      const method = url.pathname.split('.').at(-1)!;
      calls.push(method);
      assert.equal(new Headers(init?.headers).get('atproto-proxy'), 'did:web:api.bsky.chat#bsky_chat');
      if (method === 'listConvos') return Response.json({ convos: [{ id: 'chat', members: [{ did, handle: 'owner.test' },
        { did: 'did:plc:guest', handle: 'guest.test' }], lastMessage: { sentAt } }] });
      if (method === 'getMessages') {
        assert.equal(url.searchParams.get('convoId'), 'chat');
        const next = url.searchParams.get('cursor') === 'older';
        return Response.json({ messages: [{ id: next ? 'previous' : 'latest', text: 'Hi', sentAt, sender: { did: next ? did : 'did:plc:guest' } }],
          ...(next ? {} : { cursor: 'older' }) });
      }
      assert.equal(method, 'sendMessage');
      assert.deepEqual(JSON.parse(String(init?.body)), { convoId: 'chat', message: { text: 'Hello' } });
      return Response.json({ id: 'sent', text: 'Hello', sentAt, sender: { did } });
    } };
  });
  const publishingOnly = { ...client, messagingPermissions: false };
  assert.equal(chat.permits(blueskyChatScopes, publishingOnly, 'read'), false);
  assert.equal(chat.permits(blueskyChatScopes, publishingOnly, 'send'), false);
  assert.equal(chat.permits(blueskyChatScopes, client, 'send'), true);
  assert.equal(chat.permits(['repo:app.bsky.feed.post?action=create'], client, 'read'), false);
  assert.equal(chat.permits(blueskyChatScopes.slice(0, 2), client, 'send'), false);
  const input = { externalId: 'did:plc:owner', credential: credentials };
  const page = await chat.sync(input);
  assert.equal(page.messages[0].direction, 'inbound');
  assert.equal(page.messages[0].participant, 'guest.test');
  assert.ok(page.next);
  const next = await chat.sync({ ...input, page: page.next });
  assert.equal(next.messages[0].direction, 'outbound');
  assert.equal(next.next, undefined);
  const outgoing = { ...input, thread: 'chat', text: 'Hello' };
  assert.deepEqual(await chat.send(outgoing), { kind: 'published', externalId: 'sent' });
  scopes = scopes.slice(0, 2);
  assert.deepEqual(await chat.send(outgoing), { kind: 'failed', reason: 'reauthorization_required' });
  assert.deepEqual(calls, ['listConvos', 'getMessages', 'getMessages', 'sendMessage']);
});

test('Meta requests and discovers messaging only with the separate installation opt-in', async () => {
  const cases = [
    { provider: 'facebook', publishing: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'],
      comments: ['pages_manage_engagement', 'pages_read_user_content'], messaging: 'pages_messaging' },
    { provider: 'instagram', publishing: ['pages_show_list', 'pages_read_engagement', 'instagram_content_publish', 'instagram_basic'],
      comments: ['instagram_manage_comments'], messaging: 'instagram_manage_messages' },
  ] as const;
  const authInput = { redirect: 'https://fixture.invalid', state: 'test', challenge: 'test' };
  const withoutOptIn = { ...client, messagingPermissions: undefined };
  const disabled = { ...client, messagingPermissions: false };
  const chatOnly = { ...client, inboxPermissions: false };
  for (const { provider, publishing, comments, messaging } of cases) {
    const original = [...publishing, ...comments];
    const granted = [...original, 'pages_manage_metadata', messaging];
    const inspected: string[] = [];
    const adapter = metaAdapter(provider, async input => {
      const url = new URL(String(input));
      if (url.pathname === '/v27.0/me/accounts') return Response.json({ data: [
        { id: '101', name: 'Publisher', tasks: ['MANAGE'], access_token: 'publisher',
          instagram_business_account: { id: '201', name: 'Publisher' } },
        { id: '102', name: 'Messenger', tasks: ['MESSAGING'], access_token: 'messenger',
          instagram_business_account: { id: '202', name: 'Messenger' } },
      ] });
      assert.equal(url.pathname, '/v27.0/debug_token');
      inspected.push(url.searchParams.get('input_token')!);
      return Response.json({ data: { is_valid: true, scopes: granted, expires_at: 0 } });
    });
    const requested = (options: Parameters<typeof adapter.authorize>[0]) => adapter.authorize(options, authInput).searchParams.get('scope')?.split(',');
    assert.deepEqual(requested(withoutOptIn), original);
    assert.deepEqual(requested(disabled), original);
    assert.deepEqual(requested({ ...disabled, inboxPermissions: false }), publishing);
    assert.deepEqual(requested(client), granted);
    assert.deepEqual(requested(chatOnly), [...publishing, 'pages_manage_metadata', messaging]);
    const chat = adapter.directMessages!;
    for (const operation of ['read', 'send'] as const) {
      assert.equal(chat.permits(granted, withoutOptIn, operation), false);
      assert.equal(chat.permits(granted, disabled, operation), false);
      assert.equal(chat.permits(granted, chatOnly, operation), true);
    }
    const before = await adapter.discover!(disabled, credentials);
    assert.deepEqual(inspected.splice(0), ['publisher']);
    assert.deepEqual(before.map(account => account.label), ['Publisher']);
    assert.deepEqual(before[0].credentials.scopes, granted);
    const after = await adapter.discover!(client, credentials);
    assert.deepEqual(inspected, ['publisher', 'messenger']);
    assert.deepEqual(after.map(account => account.label), ['Publisher', 'Messenger']);
    assert.equal(chat.permits(after[0].credentials.scopes, client, 'read'), false);
    assert.equal(chat.permits(after[1].credentials.scopes, client, 'read'), true);
  }
});

test('Instagram messaging uses the linked Page and a separate messaging grant', async () => {
  const party = { id: '303', username: 'guest' };
  const calls: string[] = [];
  const adapter = metaAdapter('instagram', async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://graph.facebook.com');
    const path = url.pathname.replace('/v27.0', '');
    calls.push(path);
    if (path === '/me') return Response.json({ id: '101' });
    if (path === '/101/conversations') {
      assert.equal(url.searchParams.get('platform'), 'instagram');
      return Response.json({ data: [{ id: 'thread_1', participants: { data: [party] } }] });
    }
    if (path === '/thread_1/messages') return Response.json({ data: [
      { id: 'message_1', from: party, message: 'Hi', created_time: String(Math.floor(Date.now() / 1000)) },
    ] });
    if (path === '/thread_1') return Response.json({ participants: { data: [party, { id: '202' }] } });
    assert.equal(path, '/101/messages');
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), { recipient: { id: '303' }, message: { text: 'Hello' } });
    return Response.json({ message_id: 'message_2' });
  });
  const auth = adapter.authorize(client, { redirect: 'https://fixture.invalid', state: 'test', challenge: 'test' });
  const chat = adapter.directMessages!;
  const scopes = auth.searchParams.get('scope')!.split(',');
  assert.equal(chat.permits(scopes, client, 'read'), true);
  assert.equal(chat.permits(scopes.filter(scope => scope !== 'instagram_manage_messages'), client, 'read'), false);
  const input = { externalId: '202', credential: { ...credentials, scopes } };
  assert.equal((await chat.sync(input)).messages[0].participant, 'guest');
  assert.deepEqual(await chat.send({ ...input, thread: 'thread_1', text: 'Hello' }), { kind: 'published', externalId: 'message_2' });
  assert.deepEqual(calls, ['/me', '/101/conversations', '/thread_1/messages', '/me', '/thread_1', '/101/messages']);
});
