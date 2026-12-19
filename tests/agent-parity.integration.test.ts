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
import { auditLogs, inboxThreads, organizationMemberships, postApprovals, postTargets, posts, scheduledJobs, socialAccounts,
  workspaceMemberships, workspaces } from '../packages/database/schema.ts';
import type { Storage } from '../packages/storage/index.ts';

const fixtureUrl = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const api = '/api/v1';
const storage: Storage = { async put() {}, async delete() {}, async get() { return null; } };

test('agents can review, retry, delete drafts, label conversations, manage saved replies and campaigns', { skip: !fixtureUrl }, async t => {
  const name = `postset_parity_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(fixtureUrl!, { max: 1 });
  const url = new URL(fixtureUrl!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close().catch(() => undefined)));
    await close();
    try { await admin.unsafe(`drop database "${name}" with (force)`); } finally { await admin.end(); }
  });
  await migrate(db, { migrationsFolder: 'packages/database/migrations' });
  const vault = await createVault(randomToken());
  const config = loadConfig({
    APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href, X_CLIENT_ID: 'fixture', X_CLIENT_SECRET: 'fixture',
  }, 'node');
  const app = makeApp(db, config, vault, storage);

  async function call(path: string, actor?: { cookie: string }, body?: unknown, key: string | null = crypto.randomUUID()) {
    const headers = new Headers({ origin, 'x-postset-client-ip': '192.0.2.6' });
    if (actor) headers.set('cookie', actor.cookie);
    if (body !== undefined) headers.set('content-type', 'application/json');
    if (key !== null) headers.set('idempotency-key', key);
    return app.request(origin + path, { method: body === undefined ? 'GET' : 'POST',
      headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function expect(response: Response | Promise<Response>, status = 200) {
    const ready = await response;
    const body = status !== 204 ? await ready.json() : undefined;
    assert.equal(ready.status, status, JSON.stringify(body?.error));
    return body;
  }
  async function user(displayName: string) {
    const response = await call('/api/auth/sign-up/email', undefined, {
      name: displayName, email: `${displayName.toLowerCase().replaceAll(' ', '-')}@parity.fixture.invalid`,
      password: 'a long fixture password',
    });
    assert.equal(response.status, 200);
    const { user } = await response.json();
    return { id: user.id as string, cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') };
  }
  const owner = await user('Owner');
  const humanEditor = await user('Human Editor');
  const { workspace } = await expect(call(api + '/onboarding', owner,
    { name: 'Parity Studio', timezone: 'UTC', bootstrapToken: await issueMaintenanceToken(db, 'bootstrap') }), 201);
  const scope = { workspaceId: workspace.id, organizationId: workspace.organizationId };
  await db.insert(organizationMemberships).values({ organizationId: workspace.organizationId, userId: humanEditor.id, role: 'member' });
  await db.insert(workspaceMemberships).values({ ...scope, userId: humanEditor.id, role: 'editor' });
  const [account] = await db.insert(socialAccounts).values({
    ...scope, provider: 'x', externalId: 'parity-account', label: 'Parity account', status: 'connected',
    scopes: ['tweet.read', 'users.read', 'tweet.write', 'offline.access', 'media.write'], credentials: 'fixture-ciphertext',
  }).returning();

  const redirect = 'http://127.0.0.1:8390/callback';
  const resource = origin + '/mcp';
  async function agent(agentName: string, role: 'supervisor' | 'editor', scopes: string[]) {
    const created = await expect(call(api + '/agents', owner, {
      name: agentName, scopes, workspaces: [{ workspaceId: workspace.id, role, accountScope: null, canSelfApprove: false }],
      redirectUri: redirect,
    }), 201);
    const verifier = randomToken(48);
    const { nonce } = await expect(call(api + '/agents/consent', owner, {
      response_type: 'code', client_id: created.clientId, redirect_uri: redirect, resource, code_challenge_method: 'S256',
      code_challenge: Buffer.from(await tokenHash(verifier), 'hex').toString('base64url'), scope: scopes.join(' '),
    }));
    const consent = await expect(call(api + '/agents/' + created.id + '/authorize', owner, { nonce }));
    const token = await expect(app.request(origin + '/oauth/token', { method: 'POST', body: new URLSearchParams({
      client_id: created.clientId, redirect_uri: redirect, resource, grant_type: 'authorization_code', code_verifier: verifier,
      code: new URL(consent.url).searchParams.get('code')!,
    }) }));
    const client = new Client({ name: 'parity-' + agentName, version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
      async fetch(input, init) {
        const headers = new Headers(init?.headers);
        headers.set('authorization', 'Bearer ' + token.access_token);
        return app.fetch(new Request(input, { ...init, headers }));
      },
    }));
    clients.push(client);
    async function tool(toolName: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name: 'postset.' + toolName, arguments: args });
      assert.ok(Array.isArray(result.content));
      const first = result.content[0];
      assert.equal(first.type, 'text');
      return { value: JSON.parse(first.text), error: !!result.isError };
    }
    async function ok(toolName: string, args: Record<string, unknown> = {}) {
      const result = await tool(toolName, args);
      assert.equal(result.error, false, JSON.stringify(result.value));
      return result.value;
    }
    async function fail(toolName: string, args: Record<string, unknown> = {}, code: string) {
      const result = await tool(toolName, args);
      assert.equal(result.error, true, JSON.stringify(result.value));
      assert.equal(result.value.error, code);
      return result.value;
    }
    return { id: created.id as string, name: agentName, ok, fail, tool };
  }
  const supervisor = await agent('Supervisor Agent', 'supervisor',
    ['workspaces:read', 'posts:read', 'posts:write', 'posts:schedule', 'posts:publish', 'inbox:read', 'inbox:reply', 'inbox:resolve', 'inbox:assign']);
  const editor = await agent('Editor Agent', 'editor',
    ['workspaces:read', 'posts:read', 'posts:write', 'posts:schedule', 'posts:publish', 'inbox:read', 'inbox:reply', 'inbox:resolve']);
  const secondEditor = await agent('Second Editor', 'editor', ['workspaces:read', 'posts:read', 'posts:write']);
  const limited = await agent('Limited Agent', 'supervisor', ['workspaces:read', 'posts:read', 'posts:write']);
  const inboxReader = await agent('Inbox Reader', 'editor', ['workspaces:read', 'inbox:read']);

  await t.test('Supervisor agents review human and agent submissions, record their credential and cannot review their own', async () => {
    const humanDraft = (await expect(call(`${api}/workspaces/${workspace.id}/posts`, humanEditor,
      { body: 'Human post for review', mediaIds: [] }), 201)).draft;
    await expect(call(`${api}/workspaces/${workspace.id}/posts/${humanDraft.id}/schedule`, humanEditor, {
      revision: humanDraft.revision, when: { type: 'scheduled', local: '2099-01-02T10:00' }, destinations: [{ accountId: account.id }],
    }), 202);
    const agentDraft = await editor.ok('create_post', {
      workspaceId: workspace.id, body: 'Agent post for review', mediaIds: [], idempotencyKey: 'review-agent-draft',
    });
    const scheduled = await editor.ok('schedule_post', {
      workspaceId: workspace.id, postId: agentDraft.id, revision: agentDraft.revision,
      when: { type: 'scheduled', local: '2099-01-03T10:00' }, destinations: [{ accountId: account.id }],
      idempotencyKey: 'review-agent-schedule',
    });
    assert.equal(scheduled.status, 'pending_approval');

    const approved = await supervisor.ok('review_post', {
      workspaceId: workspace.id, postId: humanDraft.id, decision: 'approve', idempotencyKey: 'review-human',
    });
    assert.equal(approved.status, 'scheduled');
    const reviewedHuman = (await supervisor.ok('list_posts', { workspaceId: workspace.id, limit: 100 }))
      .posts.find((post: { id: string }) => post.id === humanDraft.id);
    assert.equal(reviewedHuman.review.reviewer, 'Supervisor Agent');
    assert.equal(reviewedHuman.review.decision, 'approve');
    const [approval] = await db.select().from(postApprovals).where(eq(postApprovals.postId, humanDraft.id));
    assert.equal(approval.credentialId, supervisor.id);
    const audit = await db.select().from(auditLogs).where(and(
      eq(auditLogs.action, 'post.reviewed'), eq(auditLogs.subjectId, humanDraft.id),
    ));
    assert.equal(audit.length, 1);
    assert.equal(audit[0].credentialId, supervisor.id);

    const changes = await supervisor.ok('review_post', {
      workspaceId: workspace.id, postId: agentDraft.id, decision: 'request_changes', note: 'Adjust the wording',
      idempotencyKey: 'review-agent-changes',
    });
    assert.equal(changes.status, 'draft');
    const reviewedDraft = (await supervisor.ok('list_posts', { workspaceId: workspace.id, limit: 100 }))
      .drafts.find((draft: { id: string }) => draft.id === agentDraft.id);
    assert.equal(reviewedDraft.review.reviewer, 'Supervisor Agent');
    assert.equal(reviewedDraft.review.decision, 'request_changes');

    const [selfPost] = await db.insert(posts).values({
      ...scope, createdBy: owner.id, body: 'Supervisor own submission', status: 'pending_approval',
      scheduledAt: new Date('2099-01-04T10:00:00Z'), submittedBy: owner.id, submittedCredentialId: supervisor.id,
    }).returning();
    const selfReview = await supervisor.fail('review_post', {
      workspaceId: workspace.id, postId: selfPost.id, decision: 'request_changes', note: 'Mine', idempotencyKey: 'review-self',
    }, 'insufficient_role');
    assert.match(selfReview.detail, /own submission/);
    await editor.fail('review_post', {
      workspaceId: workspace.id, postId: selfPost.id, decision: 'request_changes', note: 'Not a supervisor',
      idempotencyKey: 'review-editor',
    }, 'insufficient_role');
    await limited.fail('review_post', {
      workspaceId: workspace.id, postId: selfPost.id, decision: 'request_changes', note: 'No schedule scope',
      idempotencyKey: 'review-limited',
    }, 'insufficient_scope');
    const [unchanged] = await db.select().from(posts).where(eq(posts.id, selfPost.id));
    assert.equal(unchanged.status, 'pending_approval');
  });

  await t.test('Agents retry failed destinations they may retry', async () => {
    await db.update(workspaces).set({ requiresApproval: false }).where(eq(workspaces.id, workspace.id));
    const draft = await editor.ok('create_post', {
      workspaceId: workspace.id, body: 'Retryable post', mediaIds: [], idempotencyKey: 'retry-draft',
    });
    const published = await editor.ok('publish_post_now', {
      workspaceId: workspace.id, postId: draft.id, revision: draft.revision,
      destinations: [{ accountId: account.id }], idempotencyKey: 'retry-publish',
    });
    assert.equal(published.status, 'scheduled');
    const [target] = await db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    const [job] = await db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
    await db.update(postTargets).set({ status: 'failed' }).where(eq(postTargets.id, target.id));
    await db.update(scheduledJobs).set({ status: 'complete' }).where(eq(scheduledJobs.id, job.id));
    const retryArgs = { workspaceId: workspace.id, postId: draft.id, targetId: target.id, idempotencyKey: 'retry-target' };
    const retried = await editor.ok('retry_post_target', retryArgs);
    assert.equal(retried.id, draft.id);
    const [after] = await db.select().from(postTargets).where(eq(postTargets.id, target.id));
    assert.equal(after.status, 'retrying');
    const [afterJob] = await db.select().from(scheduledJobs).where(eq(scheduledJobs.id, job.id));
    assert.equal(afterJob.status, 'pending');
    assert.deepEqual(await editor.ok('retry_post_target', retryArgs), retried);
    await limited.fail('retry_post_target', {
      workspaceId: workspace.id, postId: draft.id, targetId: target.id, idempotencyKey: 'retry-limited',
    }, 'insufficient_scope');
  });

  await t.test('Agents delete only drafts they created unless they are Supervisors', async () => {
    const ownDraft = await editor.ok('create_post', {
      workspaceId: workspace.id, body: 'Editor own draft', mediaIds: [], idempotencyKey: 'delete-own',
    });
    assert.equal((await editor.ok('get_post', { workspaceId: workspace.id, postId: ownDraft.id })).post.capabilities.delete.allowed, true);
    assert.deepEqual(await editor.ok('delete_draft', { workspaceId: workspace.id, postId: ownDraft.id }), { deleted: true });
    assert.equal(await db.$count(posts, eq(posts.id, ownDraft.id)), 0);

    const ownerDraft = (await expect(call(`${api}/workspaces/${workspace.id}/posts`, owner,
      { body: 'Owner draft', mediaIds: [] }), 201)).draft;
    assert.equal((await editor.ok('get_post', { workspaceId: workspace.id, postId: ownerDraft.id })).post.capabilities.delete.code, 'insufficient_role');
    await editor.fail('delete_draft', { workspaceId: workspace.id, postId: ownerDraft.id }, 'insufficient_role');
    assert.equal(await db.$count(posts, eq(posts.id, ownerDraft.id)), 1);

    const secondDraft = await secondEditor.ok('create_post', {
      workspaceId: workspace.id, body: 'Second editor draft', mediaIds: [], idempotencyKey: 'delete-second',
    });
    assert.equal((await secondEditor.ok('get_post', { workspaceId: workspace.id, postId: secondDraft.id })).post.capabilities.delete.allowed, true);
    assert.equal((await editor.ok('get_post', { workspaceId: workspace.id, postId: secondDraft.id })).post.capabilities.delete.code, 'insufficient_role');
    await editor.fail('delete_draft', { workspaceId: workspace.id, postId: secondDraft.id }, 'insufficient_role');
    assert.equal(await db.$count(posts, eq(posts.id, secondDraft.id)), 1);
    await secondEditor.fail('delete_draft', { workspaceId: crypto.randomUUID(), postId: secondDraft.id }, 'not_found');

    assert.deepEqual(await supervisor.ok('delete_draft', { workspaceId: workspace.id, postId: ownerDraft.id }), { deleted: true });
    assert.equal(await db.$count(posts, eq(posts.id, ownerDraft.id)), 0);
    assert.deepEqual(await supervisor.ok('delete_draft', { workspaceId: workspace.id, postId: secondDraft.id }), { deleted: true });
    assert.equal(await db.$count(posts, eq(posts.id, secondDraft.id)), 0);
  });

  await t.test('Agents label conversations and manage saved replies and campaigns', async () => {
    const [thread] = await db.insert(inboxThreads).values({
      ...scope, accountId: account.id, externalId: 'parity-thread', author: 'Reader', snippet: 'Question',
    }).returning();
    assert.deepEqual(await editor.ok('label_conversation', { workspaceId: workspace.id, conversationId: thread.id, label: 'lead' }), { label: 'lead' });
    const [labeled] = await db.select().from(inboxThreads).where(eq(inboxThreads.id, thread.id));
    assert.equal(labeled.label, 'lead');
    assert.deepEqual(await editor.ok('label_conversation', { workspaceId: workspace.id, conversationId: thread.id, label: null }), { label: null });
    const [unlabeled] = await db.select().from(inboxThreads).where(eq(inboxThreads.id, thread.id));
    assert.equal(unlabeled.label, null);

    const reply = await editor.ok('create_saved_reply', { workspaceId: workspace.id, title: 'Greeting', body: 'Hello there!' });
    assert.ok(reply.id);
    assert.equal(reply.title, 'Greeting');
    const listed = await editor.ok('list_saved_replies', { workspaceId: workspace.id });
    assert.ok(Array.isArray(listed));
    assert.ok(listed.some((item: { id: string }) => item.id === reply.id));
    await inboxReader.fail('create_saved_reply', { workspaceId: workspace.id, title: 'No scope', body: 'Not allowed' }, 'insufficient_scope');
    await inboxReader.fail('delete_saved_reply', { workspaceId: workspace.id, replyId: reply.id }, 'insufficient_scope');
    await editor.fail('delete_saved_reply', { workspaceId: workspace.id, replyId: reply.id }, 'insufficient_role');
    assert.ok((await editor.ok('list_saved_replies', { workspaceId: workspace.id })).some((item: { id: string }) => item.id === reply.id));
    assert.deepEqual(await supervisor.ok('delete_saved_reply', { workspaceId: workspace.id, replyId: reply.id }), { deleted: true });
    assert.equal((await supervisor.ok('list_saved_replies', { workspaceId: workspace.id })).length, 0);

    const campaign = await editor.ok('create_campaign', { workspaceId: workspace.id, name: 'Spring Launch' });
    assert.equal(campaign.name, 'Spring Launch');
    assert.equal(campaign.posts, 0);
    const campaigns = await editor.ok('list_campaigns', { workspaceId: workspace.id });
    assert.ok(Array.isArray(campaigns));
    assert.deepEqual(campaigns.map((item: { id: string }) => item.id), [campaign.id]);
  });
});
