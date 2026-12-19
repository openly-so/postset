import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { createVault, randomToken, tokenHash } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { postMetrics, postTargets, posts, socialAccounts } from '../packages/database/schema.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const api = '/api/v1';

test('MCP analytics tools mirror REST reports and enforce workspace and account access', { skip: !database }, async t => {
  const name = `postset_analytics_${crypto.randomUUID().replaceAll('-', '')}`;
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
  const config = loadConfig({ APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href }, 'node');
  const social = {};
  const app = makeApp(db, config, vault, undefined, social);
  async function call(path: string, cookie?: string, body?: unknown) {
    const headers = new Headers({ origin, 'x-postset-client-ip': '192.0.2.7' });
    if (cookie) headers.set('cookie', cookie);
    if (body !== undefined) headers.set('content-type', 'application/json');
    if (body !== undefined) headers.set('idempotency-key', crypto.randomUUID());
    return app.request(origin + path, { method: body === undefined ? 'GET' : 'POST',
      headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function expect(response: Response | Promise<Response>, status = 200) {
    const ready = await response;
    const body = status !== 204 ? await ready.json() : undefined;
    assert.equal(ready.status, status, JSON.stringify(body?.error));
    return body;
  }
  const signUp = await call('/api/auth/sign-up/email', undefined, {
    name: 'Owner', email: 'owner@analytics.fixture.invalid', password: 'a long fixture password',
  });
  assert.equal(signUp.status, 200);
  const ownerId = (await signUp.json()).user.id as string;
  const owner = signUp.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const { workspace } = await expect(call(api + '/onboarding', owner,
    { name: 'Studio', timezone: 'UTC', bootstrapToken: await issueMaintenanceToken(db, 'bootstrap') }), 201);
  const { workspace: other } = await expect(call(api + '/workspaces', owner, { name: 'Other', timezone: 'UTC' }), 201);

  async function account(provider: 'x' | 'facebook', externalId: string, space = workspace) {
    const [row] = await db.insert(socialAccounts).values({
      provider, externalId, label: 'Fixture ' + externalId, scopes: ['read'],
      organizationId: space.organizationId, workspaceId: space.id, credentials: null, status: 'disconnected',
    }).returning();
    return row;
  }
  const primary = await account('x', 'analytics-1');
  const secondary = await account('facebook', 'analytics-2');
  const today = new Date().toISOString().slice(0, 10);
  const publishedAt = new Date(Date.now() - 3_600_000);
  async function published(body: string, target: { id: string; provider: string }, impressions: number, engagements: number) {
    const [post] = await db.insert(posts).values({
      workspaceId: workspace.id, organizationId: workspace.organizationId, createdBy: ownerId, body, status: 'published',
    }).returning();
    const [destination] = await db.insert(postTargets).values({
      postId: post.id, accountId: target.id, workspaceId: workspace.id, organizationId: workspace.organizationId,
      accountGeneration: 1, body, status: 'published', externalId: 'external-' + post.id, publishedAt,
    }).returning();
    await db.insert(postMetrics).values({ targetId: destination.id, workspaceId: workspace.id, day: today, impressions, engagements });
    return post;
  }
  const topPost = await published('Best post', primary, 5000, 400);
  await published('Other account post', secondary, 100, 10);

  const redirect = 'http://127.0.0.1:8391/callback';
  const resource = origin + '/mcp';
  async function agentClient(role: 'viewer' | 'editor' | 'supervisor', workspaceId: string, accountScope: string[] | null) {
    const agent = await expect(call(api + '/agents', owner, {
      name: 'Analytics reader', scopes: ['posts:read'], workspaces: [{ workspaceId, role, accountScope }], redirectUri: redirect,
    }), 201);
    const verifier = randomToken(48);
    const { nonce } = await expect(call(api + '/agents/consent', owner, {
      response_type: 'code', client_id: agent.clientId, redirect_uri: redirect, resource, code_challenge_method: 'S256',
      code_challenge: Buffer.from(await tokenHash(verifier), 'hex').toString('base64url'), scope: 'posts:read',
    }));
    const consent = await expect(call(api + '/agents/' + agent.id + '/authorize', owner, { nonce }));
    const token = await expect(app.request(origin + '/oauth/token', { method: 'POST', body: new URLSearchParams({
      client_id: agent.clientId, redirect_uri: redirect, resource, grant_type: 'authorization_code', code_verifier: verifier,
      code: new URL(consent.url).searchParams.get('code')!,
    }) }));
    const client = new Client({ name: 'analytics-fixture', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(resource), {
      async fetch(input, init) {
        const headers = new Headers(init?.headers);
        headers.set('authorization', 'Bearer ' + token.access_token);
        return app.fetch(new Request(input, { ...init, headers }));
      },
    }));
    t.after(() => client.close());
    return client;
  }
  async function tool(client: Client, name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name: 'postset.' + name, arguments: args });
    assert.ok(Array.isArray(result.content));
    const first = result.content[0];
    assert.equal(first.type, 'text');
    return { value: JSON.parse(first.text), isError: !!result.isError };
  }

  await t.test('reads analytics and pulse for an accessible workspace without allPosts', async () => {
    const client = await agentClient('viewer', workspace.id, null);
    const names = (await client.listTools()).tools.map(item => item.name);
    assert.ok(names.includes('postset.get_analytics'));
    assert.ok(names.includes('postset.get_analytics_pulse'));

    const { value: report, isError } = await tool(client, 'get_analytics', { workspaceId: workspace.id, days: 7 });
    assert.equal(isError, false);
    assert.deepEqual(new Set(Object.keys(report)), new Set([
      'range', 'measured', 'kpis', 'providers', 'perDay', 'breakdown', 'byNetwork', 'topPosts', 'bestTimes', 'insight',
    ]));
    assert.ok(!('allPosts' in report));
    assert.deepEqual(report.range.days, 7);
    assert.equal(report.measured, true);
    assert.deepEqual(new Set(report.breakdown.map((row: { id: string }) => row.id)), new Set([primary.id, secondary.id]));
    assert.equal(report.topPosts[0].postId, topPost.id);

    const { value: defaulted } = await tool(client, 'get_analytics', { workspaceId: workspace.id });
    assert.equal(defaulted.range.days, 30);

    const { value: pulse, isError: pulseError } = await tool(client, 'get_analytics_pulse', { workspaceId: workspace.id });
    assert.equal(pulseError, false);
    assert.deepEqual(new Set(Object.keys(pulse)), new Set(['metrics', 'topPost']));
    assert.equal(pulse.metrics.length, 3);
    assert.equal(pulse.topPost.id, topPost.id);
  });

  await t.test('denies agents without a grant on the workspace', async () => {
    const client = await agentClient('viewer', other.id, null);
    const report = await tool(client, 'get_analytics', { workspaceId: workspace.id, days: 7 });
    assert.equal(report.isError, true);
    assert.equal(report.value.error, 'not_found');
    const pulse = await tool(client, 'get_analytics_pulse', { workspaceId: workspace.id });
    assert.equal(pulse.isError, true);
    assert.equal(pulse.value.error, 'not_found');
  });

  await t.test('limits breakdown and top posts to the granted account scope', async () => {
    const client = await agentClient('editor', workspace.id, [primary.id]);
    const { value: report, isError } = await tool(client, 'get_analytics', { workspaceId: workspace.id, days: 30 });
    assert.equal(isError, false);
    assert.deepEqual(report.breakdown.map((row: { id: string }) => row.id), [primary.id]);
    assert.ok(report.topPosts.every((post: { account: string }) => post.account === primary.label));
    const { value: pulse } = await tool(client, 'get_analytics_pulse', { workspaceId: workspace.id });
    assert.equal(pulse.topPost.account, primary.label);
  });

  await t.test('OpenAPI lists both analytics contracts under posts:read', async () => {
    const spec = await expect(call(api + '/openapi.json'));
    const report = spec.paths['/api/v1/workspaces/{id}/analytics'].get;
    assert.equal(report.operationId, 'getAnalytics');
    assert.equal(report['x-required-scope'], 'posts:read');
    assert.deepEqual(report['x-mcp-tools'], ['postset.get_analytics']);
    assert.ok(report.parameters.some((parameter: { name: string }) => parameter.name === 'days'));
    const pulse = spec.paths['/api/v1/workspaces/{id}/analytics/pulse'].get;
    assert.equal(pulse.operationId, 'getAnalyticsPulse');
    assert.equal(pulse['x-required-scope'], 'posts:read');
    assert.deepEqual(pulse['x-mcp-tools'], ['postset.get_analytics_pulse']);
  });
});
