import assert from 'node:assert/strict';
import test from 'node:test';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { createVault, randomToken, tokenHash } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { auditLogs, idempotencyRequests, organizationMemberships, organizations, webhookDeliveries, workspaceMemberships, workspaces } from '../packages/database/schema.ts';
import { publishEvent } from '../packages/publishing/state.ts';
import { deliverWebhook, fanoutEvents } from '../packages/webhooks/service.ts';

const fixtureUrl = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const api = '/api/v1';
const agents = api + '/agents';
const keys = api + '/api-keys';
const endpoints = api + '/webhook-endpoints';
const deliveries = api + '/webhook-deliveries';
const callback = 'http://localhost:8390/callback';
const resource = origin + '/mcp';

test('administrative REST catalog enforces authorization, cursor isolation and idempotency', { skip: !fixtureUrl }, async t => {
  const name = `postset_admin_catalog_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(fixtureUrl!, { max: 1 });
  const url = new URL(fixtureUrl!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  t.after(async () => {
    await close();
    try { await admin.unsafe(`drop database "${name}"`); } finally { await admin.end(); }
  });
  await migrate(db, { migrationsFolder: 'packages/database/migrations' });
  const config = loadConfig({ APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href }, 'node');
  const vault = await createVault(randomToken());
  let destinationStatus = 410;
  let sends = 0;
  const egress = {
    async validate(url: string) {
      if (new URL(url).hostname !== 'hooks.fixture.invalid') throw new Error('Unroutable fixture destination');
    },
    async send() { sends++; return destinationStatus; },
  };
  const app = makeApp(db, config, vault, undefined, undefined, egress);
  type Actor = { cookie: string } | { token: string };
  function request(method: string, path: string, value?: unknown, actor?: Actor, key: string | null = crypto.randomUUID(), instance = app) {
    const headers = new Headers({ origin, 'x-postset-client-ip': '192.0.2.1' });
    if (actor && 'cookie' in actor) headers.set('cookie', actor.cookie);
    if (actor && 'token' in actor) headers.set('authorization', 'Bearer ' + actor.token);
    if (value !== undefined) headers.set('content-type', 'application/json');
    if (key !== null) headers.set('idempotency-key', key);
    return instance.request(origin + path, { method, headers, body: value === undefined ? undefined : JSON.stringify(value) });
  }
  async function result(response: Response | Promise<Response>, status = 200) {
    const ready = await response;
    const value = status === 204 ? undefined : await ready.json();
    assert.equal(ready.status, status, value?.error?.code);
    return value;
  }
  async function register(name: string) {
    const response = await request('POST', '/api/auth/sign-up/email',
      { name, email: `${name.toLowerCase()}@catalog.fixture.invalid`, password: 'a long fixture password' });
    assert.equal(response.status, 200);
    const { user } = await response.json();
    return { id: user.id as string, cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') };
  }
  const owner = await register('Owner');
  const { workspace } = await result(request('POST', api + '/onboarding',
    { name: 'Studio', timezone: 'UTC', bootstrapToken: await issueMaintenanceToken(db, 'bootstrap') }, owner), 201);
  const { workspace: alternate } = await result(request('POST', api + '/workspaces',
    { name: 'Alternate', timezone: 'UTC' }, owner), 201);
  const viewer = await register('Viewer');
  await db.insert(organizationMemberships).values({ organizationId: workspace.organizationId, role: 'member', userId: viewer.id });
  await db.insert(workspaceMemberships).values({
    organizationId: workspace.organizationId, workspaceId: workspace.id, userId: viewer.id, role: 'viewer',
  });
  const rival = await register('Rival');
  const [rivalOrg] = await db.insert(organizations).values({ name: 'Rival', slug: 'fixture-rival', createdBy: rival.id }).returning();
  await db.insert(organizationMemberships).values({ organizationId: rivalOrg.id, role: 'admin', userId: rival.id });
  const [rivalWorkspace] = await db.insert(workspaces).values({
    name: 'Rival workspace', slug: 'fixture-rival', timezone: 'UTC', organizationId: rivalOrg.id, createdBy: rival.id,
  }).returning();
  const scope = ['workspaces:read', 'posts:read'];
  const grant = { name: 'Automation', scopes: scope, workspaces: [{ workspaceId: workspace.id, role: 'viewer' }] };
  const membersPath = api + '/workspaces/' + workspace.id + '/members';

  await t.test('API keys stay separate from agents and from administrative sessions', async () => {
    await result(request('GET', keys), 401);
    await result(request('GET', keys, undefined, viewer), 403);
    await result(request('GET', membersPath, undefined, viewer), 403);
    const members = await result(request('GET', membersPath, undefined, owner));
    assert.deepEqual(members.members.map((member: { id: string; role: string }) => [member.id, member.role]),
      [[owner.id, 'admin'], [viewer.id, 'viewer']]);
    await result(request('POST', keys, grant, owner, null), 400);
    const created = await result(request('POST', keys, grant, owner, 'key-create'), 201);
    const replay = await result(request('POST', keys, grant, owner, 'key-create'), 201);
    assert.ok(created.key === replay.key);
    const [cached] = await db.select({ response: idempotencyRequests.response }).from(idempotencyRequests)
      .where(eq(idempotencyRequests.key, 'key-create'));
    assert.equal(typeof (cached.response as { sealed?: unknown }).sealed, 'string');
    assert.ok(!JSON.stringify(cached.response).includes(created.key));
    assert.equal((await result(request('POST', keys, { ...grant, name: 'Changed' }, owner, 'key-create'), 409)).error.code,
      'idempotency_key_conflict');
    await result(request('POST', keys, { ...grant, name: 'Second' }, owner), 201);
    const first = await result(request('GET', keys + '?limit=1', undefined, owner));
    assert.equal(first.keys.length, 1);
    assert.equal(first.keys[0].workspaces[0].workspaceId, workspace.id);
    const second = await result(request('GET', keys + '?limit=1&cursor=' + first.pagination.next_cursor, undefined, owner));
    assert.notEqual(first.keys[0].id, second.keys[0].id);
    assert.ok(!JSON.stringify([first, second]).includes(created.key));
    await result(request('GET', agents + '?cursor=' + first.pagination.next_cursor, undefined, owner), 400);
    await result(request('GET', keys + '?cursor=' + first.pagination.next_cursor, undefined, rival), 400);
    assert.deepEqual((await result(request('GET', keys, undefined, rival))).keys, []);

    const actor = { token: created.key };
    await result(request('GET', api + '/workspaces', undefined, actor));
    for (const path of [keys, agents, endpoints, deliveries, membersPath]) await result(request('GET', path, undefined, actor), 403);
    await result(request('DELETE', keys + '/' + created.id, undefined, rival), 404);
    await result(request('POST', agents + '/' + created.id + '/revoke', undefined, owner), 404);
    await result(request('DELETE', keys + '/' + created.id, undefined, owner, null), 400);
    for (let attempt = 0; attempt < 2; attempt++) {
      await result(request('DELETE', keys + '/' + created.id, undefined, owner, 'key-revoke'), 204);
    }
    await result(request('POST', agents + '/' + created.id + '/revoke', undefined, owner, 'key-revoke'), 404);
    await result(request('GET', api + '/workspaces', undefined, actor), 401);
    assert.equal(await db.$count(auditLogs, and(eq(auditLogs.subjectId, created.id), eq(auditLogs.action, 'access.revoked'))), 1);
  });

  await t.test('agent grants reuse consent and require fresh authorization when access changes', async () => {
    const createAgent = { ...grant, redirectUri: callback };
    await result(request('POST', agents, createAgent, viewer), 403);
    await result(request('POST', agents, createAgent, owner, null), 400);
    const created = await result(request('POST', agents, createAgent, owner, 'agent-create'), 201);
    assert.deepEqual(await result(request('POST', agents, createAgent, owner, 'agent-create'), 201), created);
    const other = await result(request('POST', agents, { ...createAgent, name: 'Other agent' }, owner), 201);
    const first = await result(request('GET', agents + '?limit=1', undefined, owner));
    const second = await result(request('GET', agents + '?limit=1&cursor=' + first.pagination.next_cursor, undefined, owner));
    assert.notEqual(first.agents[0].id, second.agents[0].id);
    assert.deepEqual((await result(request('GET', agents, undefined, rival))).agents, []);
    const path = agents + '/' + created.id;
    await result(request('GET', path, undefined, rival), 404);
    await result(request('DELETE', keys + '/' + created.id, undefined, owner), 404);
    assert.equal((await result(request('GET', path, undefined, owner))).agent.workspaces[0].workspaceId, workspace.id);

    async function consent(clientId = created.clientId) {
      const verifier = randomToken(48);
      const fields = { response_type: 'code', client_id: clientId, redirect_uri: callback, resource, code_challenge_method: 'S256',
        code_challenge: Buffer.from(await tokenHash(verifier), 'hex').toString('base64url'), scope: 'workspaces:read' };
      const { nonce } = await result(request('POST', agents + '/consent', fields, owner));
      return { nonce, verifier };
    }
    function exchange(code: string | null, verifier: string) {
      assert.ok(code);
      return app.request(origin + '/oauth/token', { method: 'POST', headers: { 'x-postset-client-ip': '192.0.2.1' },
        body: new URLSearchParams({ client_id: created.clientId, redirect_uri: callback, resource, code,
          code_verifier: verifier, grant_type: 'authorization_code' }) });
    }
    async function authorize(pending: Awaited<ReturnType<typeof consent>>, key: string) {
      const response = await result(request('POST', path + '/authorize', { nonce: pending.nonce }, owner, key));
      const replay = await result(request('POST', path + '/authorize', { nonce: pending.nonce }, owner, key));
      assert.ok(response.url === replay.url);
      return new URL(response.url).searchParams.get('code');
    }
    function callMcp(accessToken: string) {
      return app.request(resource, {
        method: 'POST', headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json, text/event-stream',
          'content-type': 'application/json', 'x-postset-client-ip': '192.0.2.1' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'postset.list_workspaces', arguments: {} } }),
      });
    }
    const pending = await consent();
    await result(request('POST', path + '/authorize', { nonce: pending.nonce }, owner, null), 400);
    await result(request('POST', path + '/authorize', { nonce: pending.nonce }, viewer), 403);
    await result(request('POST', agents + '/' + other.id + '/authorize', { nonce: pending.nonce }, owner), 400);
    const pair = await result(exchange(await authorize(pending, 'consent-one'), pending.verifier));
    assert.equal((await callMcp(pair.access_token)).status, 200);
    const firstGrant = (await result(request('GET', path, undefined, owner))).authorizations[0];
    const revokePath = path + '/credentials/' + firstGrant.id;
    await result(request('DELETE', revokePath, undefined, rival), 404);
    await result(request('DELETE', agents + '/' + other.id + '/credentials/' + firstGrant.id, undefined, owner), 404);
    await result(request('DELETE', revokePath, undefined, owner, null), 400);
    for (let attempt = 0; attempt < 2; attempt++) {
      await result(request('DELETE', revokePath, undefined, owner, 'revoke-grant'), 204);
    }
    assert.equal((await callMcp(pair.access_token)).status, 401);

    const next = await consent();
    const currentPair = await result(exchange(await authorize(next, 'consent-two'), next.verifier));
    const oldRequest = await consent();
    const outstanding = await consent();
    const outstandingCode = await authorize(outstanding, 'outstanding-code');
    const page = await result(request('GET', path + '?limit=1', undefined, owner));
    assert.equal(page.authorizations.length, 1);
    assert.ok(page.pagination.next_cursor);
    await result(request('GET', agents + '/' + other.id + '?cursor=' + page.pagination.next_cursor, undefined, owner), 400);
    await result(request('PATCH', path, { workspaces: [{ workspaceId: rivalWorkspace.id, role: 'viewer' }] }, owner), 400);
    const patch = { scopes: ['workspaces:read'], workspaces: [{ workspaceId: alternate.id, role: 'viewer' }] };
    await result(request('PATCH', path, patch, owner, null), 400);
    await result(request('PATCH', path, patch, rival), 404);
    await result(request('PATCH', path, patch, viewer), 403);
    await result(request('PATCH', path, patch, owner, 'update-agent'), 204);
    await result(request('PATCH', path, { ...patch, scopes: scope }, owner, 'update-agent'), 409);
    assert.equal((await callMcp(currentPair.access_token)).status, 401);
    await result(exchange(outstandingCode, outstanding.verifier), 400);
    await result(request('POST', path + '/authorize', { nonce: oldRequest.nonce }, owner), 400);

    const fresh = await consent();
    const changed = await result(exchange(await authorize(fresh, 'fresh-consent'), fresh.verifier));
    await result(request('PATCH', path, patch, owner, 'update-agent'), 204);
    const visible = await result(callMcp(changed.access_token));
    assert.deepEqual(JSON.parse(visible.result.content[0].text).workspaces.map((item: { id: string }) => item.id), [alternate.id]);
    await result(request('POST', path + '/revoke', undefined, owner, null), 400);
    for (let attempt = 0; attempt < 2; attempt++) {
      await result(request('POST', path + '/revoke', undefined, owner, 'revoke-agent'), 204);
    }
    assert.equal((await callMcp(changed.access_token)).status, 401);
    assert.ok((await result(request('GET', path, undefined, owner))).agent.revokedAt);
  });

  await t.test('webhook endpoint and delivery APIs reuse signing, validation and retry policy', async () => {
    const input = { url: 'https://hooks.fixture.invalid/events', workspaceId: workspace.id, events: ['post.published'] };
    await result(request('POST', endpoints, input, viewer), 403);
    await result(request('POST', endpoints, input, owner, null), 400);
    const created = await result(request('POST', endpoints, input, owner, 'webhook-create'), 201);
    const replay = await result(request('POST', api + '/webhooks', input, owner, 'webhook-create'), 201);
    assert.ok(replay.secret === created.secret && replay.id === created.id);
    await result(request('POST', endpoints, { ...input, events: ['post.created'] }, owner, 'webhook-create'), 409);
    await result(request('POST', endpoints, { ...input, events: ['post.created'] }, owner), 201);
    const page = await result(request('GET', endpoints + '?limit=1', undefined, owner));
    assert.equal(page.endpoints.length, 1);
    const next = await result(request('GET', endpoints + '?limit=1&cursor=' + page.pagination.next_cursor, undefined, owner));
    assert.notEqual(page.endpoints[0].id, next.endpoints[0].id);
    assert.deepEqual((await result(request('GET', endpoints, undefined, rival))).endpoints, []);
    const path = endpoints + '/' + created.id;
    const detail = await result(request('GET', path, undefined, owner));
    assert.equal(detail.url, input.url);
    assert.ok(!JSON.stringify(detail).includes(created.secret));
    await result(request('GET', path, undefined, rival), 404);
    const update = { url: 'https://hooks.fixture.invalid/updated', events: ['post.published'] };
    await result(request('PATCH', path, update, owner, null), 400);
    await result(request('PATCH', path, update, rival), 404);
    await result(request('PATCH', path, { url: 'https://other.fixture.invalid/events' }, owner), 400);
    const updated = await result(request('PATCH', path, update, owner, 'webhook-update'));
    assert.deepEqual(await result(request('PATCH', path, update, owner, 'webhook-update')), updated);
    await result(request('PATCH', path, { enabled: false }, owner, 'webhook-update'), 409);

    for (let i = 0; i < 2; i++) {
      await db.transaction(tx => publishEvent(tx, { id: crypto.randomUUID(), workspaceId: workspace.id, organizationId: workspace.organizationId },
        'post.published'));
    }
    await fanoutEvents(db);
    assert.equal(await deliverWebhook(db, vault, egress), true);
    const [failed] = await db.select().from(webhookDeliveries).where(and(eq(webhookDeliveries.endpointId, created.id), eq(webhookDeliveries.status, 'failed')));
    const first = await result(request('GET', deliveries + '?limit=1&endpointId=' + created.id, undefined, owner));
    const cursor = first.pagination.next_cursor;
    const second = await result(request('GET', deliveries + '?limit=1&endpointId=' + created.id + '&cursor=' + cursor, undefined, owner));
    assert.notEqual(first.deliveries[0].id, second.deliveries[0].id);
    await result(request('GET', deliveries + '?cursor=' + cursor, undefined, owner), 400);
    assert.deepEqual((await result(request('GET', deliveries, undefined, rival))).deliveries, []);

    const deliveryPath = deliveries + '/' + failed.id;
    const history = await result(request('GET', deliveryPath, undefined, owner));
    assert.equal(history.delivery.capabilities.retry.allowed, true);
    assert.equal(history.attempts[0].statusCode, 410);
    assert.equal(history.delivery.status, 'failed');
    assert.ok(!JSON.stringify(history).includes(created.secret));
    await result(request('GET', deliveryPath, undefined, rival), 404);
    await result(request('POST', deliveryPath + '/retry', undefined, rival), 404);
    await result(request('DELETE', path, undefined, owner, null), 400);
    await result(request('DELETE', path, undefined, rival), 404);
    for (let attempt = 0; attempt < 2; attempt++) {
      await result(request('DELETE', path, undefined, owner, 'webhook-delete'), 204);
    }
    assert.equal((await result(request('GET', deliveryPath, undefined, owner))).delivery.capabilities.retry.code, 'webhook_disabled');
    await result(request('POST', deliveryPath + '/retry', undefined, owner), 404);
    await result(request('PATCH', path, { enabled: true }, owner, 'webhook-enable'));
    await result(request('POST', deliveryPath + '/retry', undefined, owner, null), 400);
    await result(request('POST', deliveryPath + '/retry', undefined, owner, 'webhook-retry'), 204);
    await result(request('POST', api + '/webhooks/deliveries/' + failed.id + '/retry', undefined, owner, 'webhook-retry'), 204);
    assert.equal(sends, 1);
    destinationStatus = 204;
    while (await deliverWebhook(db, vault, egress)) { /* Process the queued fixtures. */ }
    assert.equal(sends, 3);
    const retried = await result(request('GET', deliveryPath + '?limit=1', undefined, owner));
    assert.equal(retried.delivery.status, 'delivered');
    assert.equal(retried.attempts[0].statusCode, 204);
    const previous = await result(request('GET', deliveryPath + '?limit=1&cursor=' + retried.pagination.next_cursor, undefined, owner));
    assert.equal(previous.attempts[0].statusCode, 410);
    assert.equal((await result(request('POST', deliveryPath + '/retry', undefined, owner), 409)).error.code, 'retry_unavailable');
  });

  await t.test('OpenAPI records the catalog and webhook aliases share the limiter', async () => {
    const { paths } = await result(request('GET', api + '/openapi.json'));
    assert.ok(paths[api + '/workspaces/{id}/members'].get.responses[429]);
    assert.ok(paths['/oauth/token'].post.requestBody.content['application/x-www-form-urlencoded']);
    for (const [path, methods] of [
      [agents, ['get', 'post']], [agents + '/{id}', ['get', 'patch']], [agents + '/{id}/authorize', ['post']],
      [agents + '/{id}/revoke', ['post']], [agents + '/{id}/credentials/{credentialId}', ['delete']],
      [keys, ['get', 'post']], [keys + '/{id}', ['delete']],
      [endpoints, ['get', 'post']], [endpoints + '/{id}', ['get', 'patch', 'delete']],
      [deliveries, ['get']], [deliveries + '/{id}', ['get']], [deliveries + '/{id}/retry', ['post']],
    ] as const) {
      for (const method of methods) {
        const operation = paths[path][method];
        assert.deepEqual(operation.security, [{ session: [] }]);
        assert.ok(operation.responses[429].headers['Retry-After']);
        if (method !== 'get') {
          assert.ok(operation.responses[409]);
          assert.ok(operation.parameters.some((parameter: { name: string; required: boolean }) =>
            parameter.name.toLowerCase() === 'idempotency-key' && parameter.required));
        }
      }
    }
    const limited = makeApp(db, { ...config, rateLimit: { ...config.rateLimit, webhook: 1 } }, vault, undefined, undefined, egress);
    const response = await request('GET', endpoints, undefined, owner, null, limited);
    assert.equal(response.status, 429);
    assert.match(response.headers.get('Retry-After') ?? '', /^[1-9]\d*$/);
  });
});
