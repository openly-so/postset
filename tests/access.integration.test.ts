import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { and, eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { createVault, randomToken, tokenHash } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { idempotencyRequests, organizationMemberships, posts, postTargets, scheduledJobs, socialAccounts, workspaceMemberships, workspaces } from '../packages/database/schema.ts';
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
    const config = loadConfig({
      APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href, X_CLIENT_ID: 'fixture', X_CLIENT_SECRET: randomToken(),
    }, 'node');
    const app = makeApp(connection.db, config, await createVault(randomToken()), storage);
    const call = (path: string, value?: unknown, cookie?: string, key?: string, idempotencyKey: string | null = crypto.randomUUID()) => {
      const headers = new Headers();
      if (value !== undefined) {
        headers.set('content-type', 'application/json');
        if (idempotencyKey !== null) headers.set('Idempotency-Key', idempotencyKey);
      }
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

    const issueKey = () => call('/api/v1/access', { ...grant, kind: 'api_key' }, cookie, undefined, 'issue-key');
    const keyResponse = await issueKey();
    assert.equal(keyResponse.status, 201);
    const { key: apiKey, id: keyId } = await keyResponse.json();
    assert.ok(apiKey.startsWith('psk_'));
    const repeatedKey = await issueKey();
    assert.equal(repeatedKey.status, 201);
    assert.ok((await repeatedKey.json()).key === apiKey);
    const [storedKey] = await connection.db.select({ response: idempotencyRequests.response })
      .from(idempotencyRequests).where(eq(idempotencyRequests.key, 'issue-key'));
    assert.ok(typeof (storedKey.response as { sealed?: unknown }).sealed === 'string');
    assert.ok(!JSON.stringify(storedKey).includes(apiKey));
    const externalWorkspaces = await call('/api/v1/workspaces', undefined, undefined, apiKey);
    assert.equal(externalWorkspaces.status, 200);
    assert.deepEqual((await externalWorkspaces.json()).workspaces.map((item: { id: string }) => item.id), [workspace.id]);
    assert.equal((await call('/api/v1/workspaces', { name: 'No', timezone: 'UTC' }, undefined, apiKey)).status, 403);
    assert.equal((await call('/api/v1/drafts', { workspaceId: hidden.id, body: 'No', mediaIds: [] }, undefined, apiKey)).status, 404);
    const restDraft = (body: string, key: string | null = 'rest-draft') => call('/api/v1/drafts',
      { workspaceId: workspace.id, body, mediaIds: [] }, undefined, apiKey, key);
    assert.equal((await restDraft('REST draft', null)).status, 400);
    const restCopies = await Promise.all([restDraft('REST draft'), restDraft('REST draft')]);
    assert.deepEqual(restCopies.map(copy => copy.status), [201, 201]);
    const [firstRest, secondRest] = await Promise.all(restCopies.map(copy => copy.text()));
    assert.equal(firstRest, secondRest);
    const restConflict = await restDraft('Changed REST draft');
    assert.equal(restConflict.status, 409);
    assert.equal((await restConflict.json()).error.code, 'idempotency_key_conflict');
    assert.equal((await connection.db.select().from(posts).where(eq(posts.body, 'REST draft'))).length, 1);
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
    const mcpDraft = (body: string, workspaceId = workspace.id) => external.callTool({
      name: 'postset.create_draft', arguments: { workspaceId, body, idempotencyKey: 'mcp-draft' },
    });
    const mcpCopies = await Promise.all([mcpDraft('MCP test draft'), mcpDraft('MCP test draft')]);
    assert.equal(mcpCopies[0].isError, undefined);
    assert.deepEqual(mcpCopies[0].content, mcpCopies[1].content);
    const resultBody = (result: Awaited<ReturnType<Client['callTool']>>) => {
      const block = Array.isArray(result.content) ? result.content[0] : undefined;
      assert.ok(block?.type === 'text' && typeof block.text === 'string');
      return JSON.parse(block.text);
    };
    const mcpConflict = await mcpDraft('Changed MCP draft');
    assert.equal(mcpConflict.isError, true);
    assert.equal(resultBody(mcpConflict).error, 'idempotency_key_conflict');
    assert.equal((await connection.db.select().from(posts).where(eq(posts.body, 'MCP test draft'))).length, 1);
    const denied = await mcpDraft('MCP denied', hidden.id);
    assert.equal(denied.isError, true);

    const bytes = new Uint8Array([255, 216, 255, 217]);
    const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
    const upload = await external.callTool({ name: 'postset.create_media_upload', arguments: {
      workspaceId: workspace.id, idempotencyKey: 'media-upload', filename: 'fixture.jpg', mimeType: 'image/jpeg', size: bytes.byteLength, sha256,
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

    await t.test('REST and MCP traverse 503 visible publications with stable cursor ties and date filters', async () => {
      const { db } = connection;
      const [space] = await db.select().from(workspaces).where(eq(workspaces.id, workspace.id));
      const scope = { workspaceId: space.id, organizationId: space.organizationId };
      const [account] = await db.insert(socialAccounts).values({
        ...scope, provider: 'x', label: 'Studio', externalId: '1', scopes: [], status: 'disconnected',
      }).returning();
      const rows = Array.from({ length: 503 }, (_, index) => ({
        ...scope, createdBy: space.createdBy, body: String(index), status: 'scheduled' as const,
        scheduledAt: new Date(Date.UTC(2030, 0, 1, 0, Math.min(index, 50))),
      }));
      const scheduled = await db.insert(posts).values(rows).returning();
      await db.insert(postTargets).values(scheduled.map(post => ({
        ...scope, postId: post.id, accountId: account.id, accountGeneration: account.generation, body: post.body, status: 'scheduled' as const,
      })));
      // Preserve the timestamp precision PostgreSQL uses for sorting, even within one JS millisecond.
      await db.update(posts).set({ scheduledAt: sql`${posts.scheduledAt} + interval '1 microsecond'` }).where(eq(posts.id, scheduled[502].id));
      const [invisible] = await db.insert(posts).values({ ...rows[502], body: 'no visible target' }).returning();
      const path = '/api/v1/publications?workspace=' + workspace.id;
      const restPage = async (filters: Record<string, string> = {}) => {
        const response = await call(path + '&' + new URLSearchParams(filters), undefined, undefined, apiKey);
        assert.equal(response.status, 200);
        return response.json();
      };
      const mcpPage = async (filters: Record<string, string | number>) => {
        const result = await external.callTool({ name: 'postset.list_posts', arguments: { workspaceId: workspace.id, ...filters } });
        assert.equal(result.isError, undefined);
        return resultBody(result);
      };
      type Page = { posts: { id: string; body: string }[]; pagination: { has_more: boolean; next_cursor: string | null } };
      async function walk(getPage: (cursor?: string) => Promise<Page>) {
        const ids: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 10; i++) {
          const page = await getPage(cursor);
          assert.equal(page.pagination.has_more, page.pagination.next_cursor !== null);
          ids.push(...page.posts.map(post => post.id));
          if (!page.pagination.next_cursor) return ids;
          cursor = page.pagination.next_cursor;
        }
        assert.fail('Pagination did not reach the last page');
      }
      const dateWindow = { from: '2030-01-01T00:00:00Z', to: '2030-01-02T00:00:00Z' };
      const recent: Page = await restPage();
      assert.equal(recent.posts.length, 50);
      assert.equal(recent.posts[0].id, scheduled[502].id);
      // A one-item page puts the sub-millisecond row directly at the cursor boundary.
      const first: Page = await restPage({ ...dateWindow, limit: '1' });
      assert.equal(first.posts[0].id, scheduled[502].id);
      const traversed = await walk(cursor => restPage({ ...dateWindow, limit: cursor ? '100' : '1', ...(cursor ? { cursor } : {}) }));
      const byMcp = await walk(cursor => mcpPage({ ...dateWindow, limit: cursor ? 100 : 1, ...(cursor ? { cursor } : {}) }));
      assert.deepEqual(byMcp, traversed);
      const expected = await db.select({ id: posts.id }).from(posts)
        .where(and(eq(posts.workspaceId, space.id), sql`${posts.id} <> ${invisible.id} and ${posts.scheduledAt} is not null`))
        .orderBy(sql`${posts.scheduledAt} desc, ${posts.id} desc`);
      assert.equal(expected.length, 503);
      assert.deepEqual(traversed, expected.map(post => post.id));
      const range = { from: '2030-01-01T00:01:00Z', to: '2030-01-01T00:03:00Z' };
      const bodies = (page: Page) => page.posts.map(post => post.body);
      assert.deepEqual(bodies(await restPage(range)), ['2', '1']);
      assert.deepEqual(bodies(await mcpPage(range)), ['2', '1']);
      for (const filters of ['from=invalid', 'limit=101', 'cursor=invalid', 'cursor=' + first.pagination.next_cursor]) {
        assert.equal((await call(path + '&' + filters, undefined, undefined, apiKey)).status, 400);
      }
      const wrongContext = await external.callTool({ name: 'postset.list_posts',
        arguments: { workspaceId: workspace.id, ...range, cursor: first.pagination.next_cursor } });
      assert.equal(resultBody(wrongContext).error, 'invalid_cursor');
    });

    await t.test('REST and MCP scheduling replay after the draft revision advances', async () => {
      const { db } = connection;
      const [space] = await db.select().from(workspaces).where(eq(workspaces.id, workspace.id));
      const scope = { workspaceId: space.id, organizationId: space.organizationId };
      await db.update(workspaces).set({ requiresApproval: false }).where(eq(workspaces.id, space.id));
      const [account] = await db.insert(socialAccounts).values({
        ...scope, provider: 'x', label: 'Scheduling', externalId: 'schedule', status: 'connected', scopes: ['tweet.write', 'offline.access'], credentials: 'unused-fixture',
      }).returning();
      const restPostId = JSON.parse(firstRest).draft.id;
      const mcpPostId = resultBody(mcpCopies[0]).id;
      const input = {
        revision: 1, when: { type: 'scheduled', local: '2097-01-01T10:00' },
        destinations: [{ accountId: account.id }],
      };
      const rest = (revision: number) => call('/api/v1/publications/' + restPostId + '/schedule',
        { ...input, revision }, undefined, apiKey, 'schedule');
      const [restFirst, restReplay] = await Promise.all([rest(1), rest(1)]);
      assert.equal(restFirst.status, 202);
      assert.equal(restReplay.status, 202);
      assert.equal(await restFirst.text(), await restReplay.text());
      const conflict = await rest(2);
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.json()).error.code, 'idempotency_key_conflict');

      const mcp = (revision: number) => external.callTool({ name: 'postset.schedule_post',
        arguments: { ...input, revision, postId: mcpPostId, idempotencyKey: 'schedule' } });
      const [mcpFirst, mcpReplay] = await Promise.all([mcp(1), mcp(1)]);
      assert.equal(mcpFirst.isError, undefined);
      assert.deepEqual(mcpFirst.content, mcpReplay.content);
      assert.equal(resultBody(await mcp(2)).error, 'idempotency_key_conflict');

      for (const id of [restPostId, mcpPostId]) {
        const targets = await db.select().from(postTargets).where(eq(postTargets.postId, id));
        assert.equal(targets.length, 1);
        assert.equal((await db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, targets[0].id))).length, 1);
      }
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
