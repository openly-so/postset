import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { createVault, randomToken, tokenHash } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { organizationMemberships, posts, postTargets, socialAccounts, workspaceMemberships, workspaces } from '../packages/database/schema.ts';
import type { Storage } from '../packages/storage/index.ts';

const fixtureUrl = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const resource = origin + '/mcp';
const objects = new Map<string, Uint8Array<ArrayBuffer>>();
const storage: Storage = {
  async put(key, bytes) { objects.set(key, bytes.slice()); },
  async delete(key) { objects.delete(key); },
  async get(key) {
    const bytes = objects.get(key);
    return bytes ? { size: bytes.byteLength, stream: new Response(bytes).body! } : null;
  },
};

test('external MCP client uses scoped OAuth with PKCE and immediate revocation', { skip: !fixtureUrl }, async t => {
  const name = `postset_access_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(fixtureUrl!, { max: 1 });
  const url = new URL(fixtureUrl!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const connection = connect(url.href, 5);
  const external = new Client({ name: 'postset-e2e', version: '1.0.0' });
  try {
    await migrate(connection.db, { migrationsFolder: 'packages/database/migrations' });
    const config = loadConfig({ APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href }, 'node');
    const app = makeApp(connection.db, config, await createVault(randomToken()), storage);
    const call = (path: string, value?: unknown, cookie?: string, key?: string) => {
      const headers = new Headers();
      if (value !== undefined) headers.set('content-type', 'application/json');
      if (cookie) { headers.set('cookie', cookie); headers.set('origin', origin); }
      if (key) headers.set('authorization', 'Bearer ' + key);
      return app.request(origin + path, { method: value === undefined ? 'GET' : 'POST',
        body: value === undefined ? undefined : JSON.stringify(value), headers });
    };
    const register = await call('/api/auth/sign-up/email', { email: 'admin@oauth.fixture.invalid', name: 'Admin', password: 'a long fixture password' });
    assert.equal(register.status, 200);
    const cookie = register.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    assert.ok(cookie);
    const bootstrapToken = await issueMaintenanceToken(connection.db, 'bootstrap');
    const setup = await call('/api/v1/onboarding', { name: 'Visible studio', timezone: 'UTC', bootstrapToken }, cookie);
    assert.equal(setup.status, 201);
    const { workspace } = await setup.json();
    const hiddenResponse = await call('/api/v1/workspaces', { name: 'Restricted studio', timezone: 'UTC' }, cookie);
    assert.equal(hiddenResponse.status, 201);
    const hidden = (await hiddenResponse.json()).workspace;
    const requestedScopes = ['workspaces:read', 'posts:read', 'posts:write', 'posts:schedule', 'media:read', 'media:write'];
    const grant = { name: 'Automation', scopes: requestedScopes, workspaces: [{
      workspaceId: workspace.id, role: 'editor', accountScope: null, canSelfApprove: false,
    }] };

    const keyResponse = await call('/api/v1/access', { ...grant, kind: 'api_key' }, cookie);
    assert.equal(keyResponse.status, 201);
    const { key: apiKey, id: keyId } = await keyResponse.json();
    assert.ok(apiKey.startsWith('psk_'));
    const externalWorkspaces = await call('/api/v1/workspaces', undefined, undefined, apiKey);
    assert.equal(externalWorkspaces.status, 200);
    assert.deepEqual((await externalWorkspaces.json()).workspaces.map((item: { id: string }) => item.id), [workspace.id]);
    assert.equal((await call('/api/v1/workspaces', { name: 'No', timezone: 'UTC' }, undefined, apiKey)).status, 403);
    assert.equal((await call('/api/v1/drafts', { workspaceId: hidden.id, body: 'No', mediaIds: [] }, undefined, apiKey)).status, 404);
    assert.equal((await call('/api/v1/drafts', { workspaceId: workspace.id, body: 'REST draft', mediaIds: [] }, undefined, apiKey)).status, 201);
    const challenge = await call('/mcp', undefined, undefined, apiKey);
    assert.equal(challenge.status, 401);
    assert.match(challenge.headers.get('www-authenticate') ?? '', /oauth-protected-resource\/mcp/);

    const redirect = 'http://127.0.0.1:8390/callback';
    const created = await call('/api/v1/access', { ...grant, kind: 'agent', redirectUri: redirect }, cookie);
    assert.equal(created.status, 201);
    const agent = await created.json();
    const server = await (await call('/.well-known/oauth-authorization-server')).json();
    assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
    const metadata = await (await call('/.well-known/oauth-protected-resource/mcp')).json();
    assert.equal(metadata.resource, resource);
    const verifier = randomToken(48);
    const parameters = {
      response_type: 'code', client_id: agent.clientId, redirect_uri: redirect, code_challenge_method: 'S256',
      code_challenge: Buffer.from(await tokenHash(verifier), 'hex').toString('base64url'),
      scope: requestedScopes.join(' '), resource, state: 'external-fixture',
    };
    const consentResponse = await call('/api/v1/agents/consent', parameters, cookie);
    assert.equal(consentResponse.status, 200);
    const consent = await consentResponse.json();
    assert.deepEqual(consent.workspaces.map((item: { workspace: string }) => item.workspace), ['Visible studio']);
    const approved = await call('/api/v1/agents/consent/decision', { nonce: consent.nonce, approved: true }, cookie);
    const callback = new URL((await approved.json()).url);
    assert.equal(callback.searchParams.get('state'), parameters.state);
    async function token(fields: Record<string, string>) {
      return app.request(server.token_endpoint, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields),
      });
    }
    const fields = {
      client_id: agent.clientId, redirect_uri: redirect, resource, grant_type: 'authorization_code',
      code: callback.searchParams.get('code')!, code_verifier: verifier,
    };
    assert.equal((await token({ ...fields, code_verifier: randomToken(48) })).status, 400);
    assert.equal((await token({ ...fields, resource: origin + '/different' })).status, 400);
    const exchanged = await token(fields);
    assert.equal(exchanged.status, 200);
    const pair = await exchanged.json();
    assert.equal((await token(fields)).status, 400);

    let authorization = pair.access_token;
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      async fetch(input, init) {
        const headers = new Headers(init?.headers);
        headers.set('authorization', 'Bearer ' + authorization);
        return app.fetch(new Request(input, { ...init, headers }));
      },
    });
    await external.connect(transport);
    assert.ok((await external.listTools()).tools.some(tool => tool.name === 'postset.create_draft'));
    const result = await external.callTool({ name: 'postset.create_draft', arguments: { workspaceId: workspace.id, body: 'MCP test draft' } });
    assert.equal(result.isError, undefined);
    const denied = await external.callTool({ name: 'postset.create_draft', arguments: { workspaceId: hidden.id, body: 'MCP denied' } });
    assert.equal(denied.isError, true);
    const bytes = new Uint8Array([255, 216, 255, 217]);
    const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
    const upload = await external.callTool({ name: 'postset.create_media_upload', arguments: {
      workspaceId: workspace.id, filename: 'fixture.jpg', mimeType: 'image/jpeg', size: bytes.byteLength, sha256,
    } });
    const transfer = JSON.parse((upload.content as { text: string }[])[0].text) as { id: string; url: string; authorization: string };
    const uploaded = await app.request(transfer.url, { method: 'PUT', headers: { authorization: transfer.authorization }, body: bytes });
    assert.equal(uploaded.status, 204);
    const completed = await external.callTool({ name: 'postset.complete_media_upload', arguments: { mediaId: transfer.id } });
    assert.equal(completed.isError, undefined);
    const download = await external.callTool({ name: 'postset.get_media_link', arguments: { mediaId: transfer.id } });
    const reading = JSON.parse((download.content as { text: string }[])[0].text) as { url: string; authorization: string };
    assert.equal((await app.request(reading.url, { headers: { authorization: transfer.authorization } })).status, 401);
    const media = await app.request(reading.url, { headers: { authorization: reading.authorization } });
    assert.equal(media.status, 200);
    assert.deepEqual(new Uint8Array(await media.arrayBuffer()), bytes);

    await t.test('REST and MCP list recent publications and filter before the 500 post limit', async () => {
      const { db } = connection;
      const [space] = await db.select().from(workspaces).where(eq(workspaces.id, workspace.id));
      const scope = { workspaceId: space.id, organizationId: space.organizationId };
      const [account] = await db.insert(socialAccounts).values({
        ...scope, provider: 'x', label: 'Studio', externalId: '1', scopes: [], status: 'disconnected',
      }).returning();
      const rows = Array.from({ length: 503 }, (_, index) => ({
        ...scope, createdBy: space.createdBy, body: String(index), status: 'scheduled' as const,
        scheduledAt: new Date(Date.UTC(2030, 0, 1, 0, index)),
      }));
      const scheduled = await db.insert(posts).values(rows).returning();
      await db.insert(postTargets).values(scheduled.map(post => ({
        ...scope, postId: post.id, accountId: account.id, accountGeneration: account.generation, body: post.body, status: 'scheduled' as const,
      })));
      const path = '/api/v1/publications?workspace=' + workspace.id;
      const recent = await (await call(path, undefined, undefined, apiKey)).json();
      assert.equal(recent.posts.length, 500);
      assert.equal(recent.posts[0].body, '502');
      const range = { from: '2030-01-01T00:01:00Z', to: '2030-01-01T00:03:00Z' };
      const page = await (await call(path + '&' + new URLSearchParams(range), undefined, undefined, apiKey)).json();
      const bodies = (page: { posts: { body: string }[] }) => page.posts.map(post => post.body);
      assert.deepEqual(bodies(page), ['2', '1']);
      const listed = await external.callTool({ name: 'postset.list_posts', arguments: { workspaceId: workspace.id, ...range } });
      assert.deepEqual(bodies(JSON.parse((listed.content as { text: string }[])[0].text)), ['2', '1']);
      assert.equal((await call(path + '&from=invalid', undefined, undefined, apiKey)).status, 400);
    });

    await t.test('Editor credentials only manage their own submissions, even with the same Admin creator', async () => {
      const { db } = connection;
      const [space] = await db.select().from(workspaces).where(eq(workspaces.id, workspace.id));
      const scope = { workspaceId: space.id, organizationId: space.organizationId };
      const [account] = await db.insert(socialAccounts).values({
        ...scope, provider: 'x', label: 'Editor', externalId: '2', scopes: [], status: 'disconnected',
      }).returning();
      const submissions = await db.insert(posts).values([null, keyId, agent.id].map(submittedCredentialId => ({
        ...scope, createdBy: space.createdBy, submittedBy: space.createdBy, submittedCredentialId,
        status: 'pending_approval' as const, scheduledAt: new Date('2098-01-01T00:00:00Z'),
      }))).returning();
      await db.insert(postTargets).values(submissions.map(post => ({
        ...scope, postId: post.id, accountId: account.id, accountGeneration: account.generation, body: 'Review', status: 'pending_approval' as const,
      })));
      const [humanPost, keyPost, agentPost] = submissions;
      const local = '2099-01-01T10:00';
      const reschedule = (postId: string) => external.callTool({ name: 'postset.reschedule_post', arguments: { postId, local } });
      const cancel = (postId: string) => call('/api/v1/publications/' + postId + '/cancel', {}, undefined, apiKey);
      assert.equal((await reschedule(humanPost.id)).isError, true);
      assert.equal((await reschedule(keyPost.id)).isError, true);
      assert.equal((await cancel(humanPost.id)).status, 403);
      assert.equal((await cancel(agentPost.id)).status, 403);
      const page = await (await call('/api/v1/publications?from=2098-01-01T00:00:00Z', undefined, undefined, apiKey)).json();
      for (const post of page.posts) {
        assert.equal(post.canManage, post.id === keyPost.id);
        assert.equal(post.canReschedule, post.id === keyPost.id);
      }
      assert.equal((await reschedule(agentPost.id)).isError, undefined);
      assert.equal((await cancel(keyPost.id)).status, 200);
    });

    await t.test('credentials follow the current workspace and account limits of a demoted creator', async () => {
      const { db } = connection;
      const [space] = await db.select().from(workspaces).where(eq(workspaces.id, workspace.id));
      const userId = space.createdBy;
      await db.insert(workspaceMemberships).values({
        workspaceId: space.id, organizationId: space.organizationId, userId, role: 'viewer', accountScope: [],
      });
      await db.update(organizationMemberships).set({ role: 'member' }).where(eq(organizationMemberships.userId, userId));
      try {
        const response = await call('/api/v1/workspaces', undefined, undefined, apiKey);
        assert.equal(response.status, 200);
        const [visible] = (await response.json()).workspaces;
        assert.equal(visible.role, 'viewer');
        assert.deepEqual(visible.accountScope, []);
        assert.equal((await call('/api/v1/drafts', { workspaceId: space.id, body: 'Forbidden' }, undefined, apiKey)).status, 403);
        const list = await external.callTool({ name: 'postset.list_workspaces', arguments: {} });
        const [delegated] = JSON.parse((list.content as { text: string }[])[0].text).workspaces;
        assert.equal(delegated.role, 'viewer');
        assert.deepEqual(delegated.accountScope, []);
        await db.delete(workspaceMemberships).where(eq(workspaceMemberships.userId, userId));
        assert.deepEqual((await (await call('/api/v1/workspaces', undefined, undefined, apiKey)).json()).workspaces, []);
      } finally {
        await db.update(organizationMemberships).set({ role: 'admin' }).where(eq(organizationMemberships.userId, userId));
      }
    });

    const refresh = { client_id: agent.clientId, resource, grant_type: 'refresh_token', refresh_token: pair.refresh_token };
    const rotated = await token(refresh);
    assert.equal(rotated.status, 200);
    authorization = (await rotated.json()).access_token;
    assert.ok((await external.listTools()).tools.length);
    assert.equal((await token(refresh)).status, 400);
    await assert.rejects(external.listTools());
    assert.equal((await app.request(reading.url, { headers: { authorization: reading.authorization } })).status, 401);
    const revoked = await call(`/api/v1/access/${agent.id}/revoke`, {}, cookie);
    assert.equal(revoked.status, 204);
    assert.equal((await call('/api/v1/agents/consent', parameters, cookie)).status, 400);
  } finally {
    await external.close();
    await connection.close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
