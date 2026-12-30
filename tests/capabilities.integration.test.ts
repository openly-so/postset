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
import { destinationCapabilities, publicationCapabilities, socialCapabilityResponse, workspaceCapabilities } from '../packages/contracts/capabilities.ts';
import { connect } from '../packages/database/index.ts';
import { accessCredentials, idempotencyRequests, inboxThreads, oauthFamilies, oauthTokens, organizationMemberships, posts, postTargets,
  requestRateLimits, socialAccounts, workspaceMemberships, workspaces } from '../packages/database/schema.ts';
import { adapters } from '../packages/social/index.ts';
import type { Storage } from '../packages/storage/index.ts';

const fixtureUrl = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const storage: Storage = { async put() {}, async delete() {}, async get() { return null; } };
const noCommercialReason = /plan|subscription|credit|billing|publishing_disabled|inbox_unavailable/i;

test('REST, app sessions and MCP report effective capabilities from PostgreSQL', { skip: !fixtureUrl }, async () => {
  const name = `postset_caps_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(fixtureUrl!, { max: 1 });
  const url = new URL(fixtureUrl!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const connection = connect(url.href, 5);
  const external = new Client({ name: 'capabilities-test', version: '1.0.0' });
  try {
    const { db } = connection;
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    const config = loadConfig({
      APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href,
      X_CLIENT_ID: 'fixture', X_CLIENT_SECRET: 'fixture',
    }, 'node');
    assert.equal(config.mode, 'self-hosted');
    assert.equal(config.billing, undefined);
    const vault = await createVault(randomToken());
    const app = makeApp(db, config, vault, storage);
    const send = async (path: string, session?: string, value?: unknown, key?: string, server = app, ip = '192.0.2.1', idempotency?: string) => server.request(origin + path, {
      method: value === undefined ? 'GET' : 'POST',
      headers: { origin, 'x-postset-client-ip': ip, ...(session ? { cookie: session } : {}), ...(key ? { authorization: 'Bearer ' + key } : {}),
        ...(value === undefined ? {} : { 'content-type': 'application/json' }),
        ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) },
      body: value === undefined ? undefined : JSON.stringify(value),
    });
    async function read(response: Promise<Response>, status = 200) {
      const result = await response;
      assert.equal(result.status, status);
      return result.json();
    }
    const actors = await Promise.all(['admin', 'supervisor', 'editor', 'viewer'].map(async (role, index) => {
      const response = await send('/api/auth/sign-up/email', undefined, {
        name: role, email: `${role}@capabilities.test`, password: 'a long fixture password',
      }, undefined, app, `192.0.2.${10 + index}`);
      assert.equal(response.status, 200);
      const { user } = await response.json();
      return { role, id: user.id as string, cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') };
    }));
    const [owner, supervisor, editor, viewer] = actors;
    const { workspace }: { workspace: typeof workspaces.$inferSelect } = await read(send('/api/v1/onboarding', owner.cookie, {
      name: 'Studio', timezone: 'UTC', bootstrapToken: await issueMaintenanceToken(db, 'bootstrap'),
    }), 201);
    const scope = { workspaceId: workspace.id, organizationId: workspace.organizationId };
    await db.update(workspaces).set({ requiresApproval: true }).where(eq(workspaces.id, workspace.id));
    await db.insert(organizationMemberships).values([supervisor, editor, viewer].map(actor => ({
      organizationId: workspace.organizationId, userId: actor.id, role: 'member' as const,
    })));
    await db.insert(workspaceMemberships).values((['supervisor', 'editor', 'viewer'] as const).map((role, i) => ({
      ...scope, userId: actors[i + 1].id, role,
    })));
    const [connected, disconnected, scopedOut] = await db.insert(socialAccounts).values([
      { ...scope, provider: 'x', label: 'Connected', status: 'connected', credentials: 'fixture-ciphertext', scopes: ['tweet.read', 'users.read', 'tweet.write'], externalId: 'x-1', inboxEnabled: true },
      { ...scope, provider: 'x', label: 'Disconnected', status: 'disconnected', scopes: [], externalId: 'x-2' },
      { ...scope, provider: 'x', label: 'Private destination', status: 'connected', credentials: 'fixture-ciphertext', scopes: ['tweet.write'], externalId: 'x-3' },
    ]).returning();
    const [draft, pending] = await db.insert(posts).values([
      { ...scope, body: 'A draft', createdBy: editor.id },
      { ...scope, body: 'For review', createdBy: editor.id, submittedBy: editor.id, status: 'pending_approval', immediate: true, scheduledAt: new Date() },
    ]).returning();
    await db.insert(postTargets).values([connected, scopedOut].map(account => ({
      ...scope, postId: pending.id, accountId: account.id, status: 'pending_approval' as const, body: pending.body, accountGeneration: account.generation,
    })));
    const [thread] = await db.insert(inboxThreads).values({
      ...scope, accountId: connected.id, externalId: 'thread-1', author: 'Reader', snippet: 'Question',
    }).returning();
    const spacePath = `/api/v1/workspaces/${workspace.id}`;
    const postPath = (id: string) => spacePath + '/posts/' + id;
    const accountPath = (id: string) => spacePath + '/social-accounts/' + id + '/capabilities';

    for (const actor of actors) {
      const { workspace: space } = await read(send(spacePath, actor.cookie));
      const access = workspaceCapabilities.parse(space.capabilities);
      assert.equal(access.createDraft.allowed, actor !== viewer);
      assert.equal(access.manage.allowed, actor === owner);
      assert.equal(access.reviewPosts.allowed, actor === owner || actor === supervisor);
      assert.equal(access.inbox.allowed, actor !== viewer);
      assert.equal(access.xChat.allowed, actor !== viewer);
      const { post } = await read(send(postPath(draft.id), actor.cookie));
      assert.equal(post.capabilities.edit.allowed, actor !== viewer);
      const { post: awaiting } = await read(send(postPath(pending.id), actor.cookie));
      assert.equal(awaiting.capabilities.approve.allowed, actor === owner || actor === supervisor);
      assert.equal(awaiting.capabilities.cancel.allowed, actor !== viewer);
      const account = socialCapabilityResponse.parse(await read(send(accountPath(connected.id), actor.cookie)));
      assert.equal(account.capabilities.schedule.allowed, actor !== viewer);
      assert.equal(account.capabilities.publish.allowed, actor === owner || actor === supervisor);
      assert.equal(account.capabilities.enableInbox.allowed, actor === owner);
      assert.equal(account.providerCapabilities.publish.state, 'available');
      assert.doesNotMatch(JSON.stringify([access, post.capabilities, awaiting.capabilities, account.capabilities]), noCommercialReason);
    }

    const { post: editorDraft } = await read(send(postPath(draft.id), editor.cookie));
    assert.equal(editorDraft.capabilities.publish.code, 'approval_required');
    assert.match(editorDraft.capabilities.publish.reason, /reviewer/i);
    assert.equal(editorDraft.capabilities.requestApproval.allowed, true);
    const { post: viewerDraft } = await read(send(postPath(draft.id), viewer.cookie));
    assert.equal(viewerDraft.capabilities.edit.code, 'insufficient_role');
    const unavailable = await read(send(accountPath(disconnected.id), owner.cookie));
    assert.equal(unavailable.capabilities.schedule.code, 'account_unavailable');
    assert.match(unavailable.capabilities.schedule.reason, /reconnect/i);
    assert.equal(unavailable.providerCapabilities.publish.state, 'temporarily_unavailable');

    const inbox = await read(send('/api/v1/inbox/' + thread.id, editor.cookie));
    assert.equal(inbox.capabilities.reply.allowed, true);
    assert.equal(inbox.capabilities.assign.code, 'insufficient_role');
    assert.doesNotMatch(JSON.stringify(inbox.capabilities), noCommercialReason);

    const scopes = ['workspaces:read', 'social_accounts:read', 'posts:read', 'posts:write', 'posts:schedule'];
    const grant = { name: 'Test automation', scopes, workspaces: [{ workspaceId: workspace.id, role: 'editor', accountScope: [connected.id] }] };
    const { id: keyId, key } = await read(send('/api/v1/access', owner.cookie, { ...grant, kind: 'api_key' },
      undefined, app, undefined, 'create-key'), 201);
    const keyRead = (path: string, status = 200) => read(send(path, undefined, undefined, key), status);
    const { workspace: keySpace } = await keyRead(spacePath);
    assert.equal(keySpace.role, 'editor');
    assert.equal(keySpace.capabilities.createDraft.allowed, true);
    assert.equal(keySpace.capabilities.publish.code, 'insufficient_scope');
    assert.match(keySpace.capabilities.publish.reason, /credential/i);
    const { post: keyPost } = await keyRead(postPath(pending.id));
    assert.equal(keyPost.capabilities.cancel.code, 'account_scope_required');
    assert.deepEqual(keyPost.targets.map((target: { accountId: string }) => target.accountId), [connected.id]);
    assert.equal((await keyRead(accountPath(scopedOut.id), 404)).error.code, 'not_found');
    assert.equal((await keyRead(accountPath(connected.id))).capabilities.schedule.allowed, true);

    function assertPageCapabilities(page: { posts: { capabilities: unknown; targets: { capabilities: unknown }[] }[] }) {
      assert.equal(page.posts.length, 1);
      const post = page.posts[0];
      publicationCapabilities.parse(post.capabilities);
      assert.ok(post.targets.length);
      for (const target of post.targets) destinationCapabilities.parse(target.capabilities);
    }

    // A cached draft written before the envelope format must still replay as a mutation.
    const legacyInput = { workspaceId: workspace.id, body: draft.body, mediaIds: [] };
    const legacy = { id: draft.id, workspaceId: workspace.id, body: draft.body, revision: draft.revision,
      updatedAt: draft.updatedAt.toISOString(), media: [] };
    await db.insert(idempotencyRequests).values({
      operation: 'draft.create', organizationId: workspace.organizationId, userId: editor.id,
      key: 'legacy-draft', fingerprint: await tokenHash(JSON.stringify(legacyInput)), response: legacy,
    });
    const mutation = (path: string, value: unknown, idempotency?: string) =>
      send(path, editor.cookie, value, undefined, app, undefined, idempotency);
    assert.deepEqual(await read(mutation('/api/v1/drafts', legacyInput, 'legacy-draft'), 201), { draft: legacy });
    assert.equal((await read(send(postPath(legacy.id), editor.cookie))).post.capabilities.edit.allowed, true);

    const schedulePath = '/api/v1/publications/' + draft.id + '/schedule';
    const schedule = { revision: draft.revision, when: { type: 'now' }, destinations: [{ accountId: connected.id }] };
    assert.equal((await read(mutation(schedulePath, schedule), 400)).error.code, 'invalid_idempotency_key');
    const scheduled = await read(mutation(schedulePath, schedule, 'rest-schedule'), 202);
    assert.equal(scheduled.post.status, 'pending_approval');
    assert.deepEqual(await read(mutation(schedulePath, schedule, 'rest-schedule'), 202), scheduled);
    const listPath = '/api/v1/publications?' + new URLSearchParams({ workspace: workspace.id, limit: '1' });
    const restFirst = await keyRead(listPath);
    assertPageCapabilities(restFirst);
    assert.ok(restFirst.pagination.next_cursor);
    const restSecond = await keyRead(listPath + '&cursor=' + encodeURIComponent(restFirst.pagination.next_cursor));
    assertPageCapabilities(restSecond);
    assert.deepEqual(new Set([restFirst.posts[0].id, restSecond.posts[0].id]), new Set([draft.id, pending.id]));
    assert.deepEqual(restSecond.pagination, { has_more: false, next_cursor: null });

    const agentScopes = [...scopes, 'posts:publish'];
    const { id: credentialId } = await read(send('/api/v1/access', owner.cookie, {
      ...grant, kind: 'agent', redirectUri: 'http://127.0.0.1:8390/callback', scopes: agentScopes,
    }, undefined, app, undefined, 'create-agent'), 201);
    const resource = origin + '/mcp';
    const expiresAt = new Date(Date.now() + 60000);
    const [family] = await db.insert(oauthFamilies).values({ credentialId, authorizerId: owner.id, resource, expiresAt, scopes: agentScopes }).returning();
    const token = 'pat_' + randomToken();
    await db.insert(oauthTokens).values({ familyId: family.id, kind: 'access', expiresAt, digest: await tokenHash(token) });
    // Test the request budgets before the MCP SDK opens its transport and sends protocol requests.
    await db.delete(requestRateLimits);
    let accountLookups = 0;
    const limitedApp = makeApp(db, { ...config, rateLimit: { ...config.rateLimit, read: 1, write: 1, mcp: 1 } }, vault, storage, {
      get x() {
        accountLookups++;
        return adapters.x;
      },
    });
    const checkBucket = async (bucket: string) => {
      const [counter] = await db.select({ hits: requestRateLimits.hits }).from(requestRateLimits).where(eq(requestRateLimits.key, bucket));
      assert.equal(counter?.hits, 1);
    };
    async function limited(response: Promise<Response>) {
      const result = await response;
      assert.equal(result.status, 429);
      assert.match(result.headers.get('Retry-After') ?? '', /^[1-9]\d*$/);
      return result.json();
    }

    const readAccount = () => send(accountPath(connected.id), undefined, undefined, key, limitedApp);
    const restAccount = await read(readAccount());
    assert.equal(restAccount.capabilities.schedule.allowed, true);
    await checkBucket('read:api_key:' + keyId);
    await checkBucket('read:workspace:' + workspace.id);
    await checkBucket('read:organization:' + workspace.organizationId);
    const afterRestRead = accountLookups;
    assert.ok(afterRestRead > 0);
    assert.equal((await limited(readAccount())).error.code, 'rate_limited');
    assert.equal(accountLookups, afterRestRead);
    const readAsHuman = () => send(accountPath(connected.id), owner.cookie, undefined, undefined, limitedApp);
    assert.equal((await read(readAsHuman())).capabilities.publish.allowed, true);
    await checkBucket('read:user:' + owner.id);
    assert.equal((await limited(readAsHuman())).error.code, 'rate_limited');

    const writeWithKey = (idempotency: string) => send('/api/v1/drafts', undefined, legacyInput, key, limitedApp, undefined, idempotency);
    await read(writeWithKey('limited-rest-first'), 201);
    await checkBucket('write:api_key:' + keyId);
    assert.equal((await limited(writeWithKey('limited-rest-first'))).error.code, 'rate_limited');
    await db.update(accessCredentials).set({ lastUsedAt: null }).where(eq(accessCredentials.id, keyId));
    assert.equal((await limited(writeWithKey('limited-rest-blocked'))).error.code, 'rate_limited');
    const [unchangedKey] = await db.select({ lastUsedAt: accessCredentials.lastUsedAt }).from(accessCredentials).where(eq(accessCredentials.id, keyId));
    assert.equal(unchangedKey.lastUsedAt, null);

    const invoke = async (name: string, args: Record<string, unknown>) => limitedApp.request(resource, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', 'x-postset-client-ip': '192.0.2.1' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const accountArgs = { workspaceId: workspace.id, accountId: connected.id };
    const mcpRead = await read(invoke('postset.get_social_capabilities', accountArgs));
    assert.equal(JSON.parse(mcpRead.result.content[0].text).capabilities.requestApproval.allowed, true);
    await checkBucket('mcp:agent:' + credentialId);
    await checkBucket('mcp:organization:' + workspace.organizationId);
    const afterMcpRead = accountLookups;
    assert.equal((await limited(invoke('postset.get_social_capabilities', accountArgs))).error.data.code, 'rate_limited');
    assert.equal(accountLookups, afterMcpRead);
    await db.update(accessCredentials).set({ lastUsedAt: null }).where(eq(accessCredentials.id, credentialId));
    assert.equal((await limited(invoke('postset.create_draft', { ...legacyInput, idempotencyKey: 'limited-mcp-blocked' }))).error.data.code, 'rate_limited');
    const [unchangedAgent] = await db.select({ lastUsedAt: accessCredentials.lastUsedAt }).from(accessCredentials).where(eq(accessCredentials.id, credentialId));
    assert.equal(unchangedAgent.lastUsedAt, null);
    for (const blocked of ['limited-rest-blocked', 'limited-mcp-blocked']) {
      assert.equal(await db.$count(idempotencyRequests, eq(idempotencyRequests.key, blocked)), 0);
    }

    await external.connect(new StreamableHTTPClientTransport(new URL(resource), {
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('authorization', 'Bearer ' + token);
        return app.fetch(new Request(input, { ...init, headers }));
      },
    }));
    async function tool(name: string, args: Record<string, unknown> = {}, denied = false) {
      const result = await external.callTool({ name, arguments: args });
      assert.equal(!!result.isError, denied);
      return JSON.parse((result.content as { text: string }[])[0].text);
    }
    const agentSpaces = await tool('postset.list_workspaces');
    assert.equal(agentSpaces.workspaces[0].capabilities.publish.code, 'approval_required');
    assert.equal(agentSpaces.workspaces[0].capabilities.reviewPosts.code, 'insufficient_role');
    const agentAccount = await tool('postset.get_social_capabilities', { workspaceId: workspace.id, accountId: connected.id });
    assert.equal(agentAccount.capabilities.requestApproval.allowed, true);
    assert.equal(agentAccount.capabilities.reconnect.code, 'insufficient_role');
    assert.equal((await tool('postset.get_social_capabilities', { workspaceId: workspace.id, accountId: scopedOut.id }, true)).error, 'not_found');
    const draftArgs = { workspaceId: workspace.id, body: 'Agent draft', idempotencyKey: 'agent-draft' };
    const agentWrite = await tool('postset.create_draft', draftArgs);
    assert.deepEqual(await tool('postset.create_draft', draftArgs), agentWrite);
    const agentDraft = await tool('postset.get_post', { workspaceId: workspace.id, postId: agentWrite.id });
    assert.equal(agentDraft.post.capabilities.edit.allowed, true);
    assert.equal(agentDraft.post.capabilities.delete.allowed, true);
    assert.doesNotMatch(JSON.stringify([agentSpaces.workspaces[0].capabilities, agentAccount.capabilities, agentDraft.post.capabilities]), noCommercialReason);

    const agentSchedule = { ...schedule, postId: agentWrite.id, revision: agentWrite.revision, idempotencyKey: 'agent-schedule' };
    const submitted = await tool('postset.schedule_post', agentSchedule);
    assert.equal(submitted.status, 'pending_approval');
    assert.deepEqual(await tool('postset.schedule_post', agentSchedule), submitted);
    const listArgs = { workspaceId: workspace.id, limit: 1 };
    const mcpFirst = await tool('postset.list_posts', listArgs);
    assertPageCapabilities(mcpFirst);
    assert.ok(mcpFirst.pagination.next_cursor);
    const mcpSecond = await tool('postset.list_posts', { ...listArgs, cursor: mcpFirst.pagination.next_cursor });
    assertPageCapabilities(mcpSecond);
    assert.notEqual(mcpFirst.posts[0].id, mcpSecond.posts[0].id);
    const remaining = await read(mutation('/api/v1/drafts', { ...legacyInput, body: 'Still a draft' }, 'remaining-draft'), 201);

    // Re-read after changing persisted grants without replacing either credential.
    await db.update(workspaceMemberships).set({ canSelfApprove: true }).where(eq(workspaceMemberships.userId, editor.id));
    assert.equal((await read(send(postPath(remaining.draft.id), editor.cookie))).post.capabilities.publish.allowed, true);
    await db.update(organizationMemberships).set({ role: 'member' }).where(eq(organizationMemberships.userId, owner.id));
    await db.insert(workspaceMemberships).values({ ...scope, userId: owner.id, role: 'viewer' });
    assert.equal((await keyRead(spacePath)).workspace.capabilities.createDraft.code, 'insufficient_role');
    assert.equal((await tool('postset.get_post', { workspaceId: workspace.id, postId: remaining.draft.id })).post.capabilities.edit.code, 'insufficient_role');

    const cloud = makeApp(db, { ...config, mode: 'cloud' }, vault, storage);
    const { workspace: cloudSpace } = await read(send(spacePath, supervisor.cookie, undefined, undefined, cloud));
    assert.equal(cloudSpace.capabilities.schedule.code, 'publishing_disabled');
    assert.equal(cloudSpace.capabilities.inbox.code, 'inbox_unavailable');
    assert.equal(cloudSpace.capabilities.xChat.allowed, false);
    await db.update(workspaces).set({ status: 'archived' }).where(eq(workspaces.id, workspace.id));
    assert.equal((await read(send(spacePath, supervisor.cookie))).workspace.capabilities.createDraft.code, 'workspace_archived');
    const { paths } = await read(send('/api/v1/openapi.json'));
    const socialDoc = paths['/api/v1/workspaces/{id}/social-accounts/{accountId}/capabilities'].get.responses;
    assert.ok(socialDoc[429].headers['Retry-After']);
    assert.ok(socialDoc[200].content['application/json'].schema.properties.capabilities);
    assert.ok(paths['/api/v1/workspaces/{id}/posts/{postId}'].get.responses[429]);
    const draftsDoc = paths['/api/v1/drafts'];
    assert.ok(draftsDoc.get.responses[429]);
    assert.ok(draftsDoc.get.responses[200].content['application/json'].schema.properties.drafts.items.properties.capabilities);
    assert.ok(draftsDoc.post.responses[409]);
    assert.ok(draftsDoc.post.responses[429]);
  } finally {
    await external.close();
    await connection.close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
