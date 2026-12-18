import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test, { type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { makeCredential } from '../packages/application/access.ts';
import { createOrganization, issueMaintenanceToken } from '../packages/application/identity.ts';
import { fingerprintRequest } from '../packages/application/idempotency.ts';
import { createVault, randomToken, tokenHash, validateVault } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import type { Scope } from '../packages/contracts/access.ts';
import { connect } from '../packages/database/index.ts';
import { pruneRateLimits } from '../packages/database/rate-limits.ts';
import {
  blueskyAuthorizations, blueskySessions, emailDeliveries, encryptionState, idempotencyRequests, oauthFamilies, oauthTokens, requestRateLimits,
  socialAccounts, socialDiscovery, socialOAuthAttempts, users, webhookEndpoints,
} from '../packages/database/schema.ts';

const fixtureUrl = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';

async function fixture(t: TestContext) {
  const name = `postset_hardening_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(fixtureUrl!, { max: 1 });
  const url = new URL(fixtureUrl!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const connection = connect(url.href);
  const replica = connect(url.href, 5);
  t.after(async () => {
    await Promise.all([connection.close(), replica.close()]);
    try { await admin.unsafe(`drop database "${name}"`); } finally { await admin.end(); }
  });
  const { db } = connection;
  await migrate(db, { migrationsFolder: 'packages/database/migrations' });
  const [actor] = await db.insert(users).values({
    id: crypto.randomUUID(), name: 'Owner', email: 'owner@hardening.fixture.invalid', emailVerified: true,
  }).returning();
  const bootstrapToken = await issueMaintenanceToken(db, 'bootstrap');
  const workspace = await createOrganization(db, actor, { name: 'Studio', timezone: 'UTC', bootstrapToken }, 'self-hosted');
  return { db, replica: replica.db, url, actor, workspace };
}

function assertLimited(response: Response) {
  assert.equal(response.status, 429);
  assert.match(response.headers.get('retry-after') ?? '', /^[1-9]\d*$/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
}

test('rate limits share PostgreSQL state across instances and recover after the window', { skip: !fixtureUrl }, async t => {
  const { db, replica, url, actor, workspace } = await fixture(t);
  const settings = {
    APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href,
    POSTSET_RATE_LIMIT_WINDOW_SECONDS: '60', POSTSET_RATE_LIMIT_READ: '2', POSTSET_RATE_LIMIT_WRITE: '2', POSTSET_RATE_LIMIT_MCP: '2',
    POSTSET_RATE_LIMIT_AUTH: '2', POSTSET_RATE_LIMIT_ORG_MULTIPLIER: '3', POSTSET_RATE_LIMIT_WORKSPACE_MULTIPLIER: '1',
  };
  const config = loadConfig(settings, 'node');
  const vault = await createVault(randomToken());
  const app = makeApp(db, config, vault);
  const otherApp = makeApp(replica, config, vault);
  const scopes: Scope[] = ['workspaces:read', 'social_accounts:read', 'posts:write'];
  const grant = { name: 'Integration', scopes, workspaces: [{
    workspaceId: workspace.id, role: 'editor' as const, accountScope: null, canSelfApprove: false,
  }] };
  const [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, async () =>
    (await makeCredential(db, actor, { ...grant, kind: 'api_key' })).key!));
  const read = (key: string, instance = app, route = '/api/v1/workspaces') =>
    instance.request(origin + route, { headers: { authorization: 'Bearer ' + key, 'x-postset-client-ip': '192.0.2.1' } });

  const writeDraft = (key: string) => app.request(origin + '/api/v1/drafts', {
    method: 'POST', headers: { authorization: 'Bearer ' + a, 'content-type': 'application/json',
      'idempotency-key': key, 'x-postset-client-ip': '192.0.2.1' },
    body: JSON.stringify({ workspaceId: workspace.id, body: key, mediaIds: [] }),
  });
  const replayRecord = (key: string) => db.select().from(idempotencyRequests).where(eq(idempotencyRequests.key, key));

  const agent = await makeCredential(db, actor, { ...grant, kind: 'agent', redirectUri: origin + '/callback' });
  const resource = origin + '/mcp';
  const expiresAt = new Date(Date.now() + 60_000);
  const [family] = await db.insert(oauthFamilies).values({ resource, credentialId: agent.id, scopes, expiresAt, authorizerId: actor.id }).returning();
  const tokens = ['pat_' + randomToken(), 'pat_' + randomToken()];
  for (const token of tokens) await db.insert(oauthTokens).values({ digest: await tokenHash(token), familyId: family.id, kind: 'access', expiresAt });
  const mcp = (token: string, instance = app, method = 'initialize', params: object = {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'hardening-test', version: '1' },
  }) => instance.request(resource, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'x-postset-client-ip': '192.0.2.1' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const mcpDraft = (key: string) => mcp(tokens[0], app, 'tools/call', {
    name: 'postset.create_draft', arguments: { idempotencyKey: key, workspaceId: workspace.id, body: key, mediaIds: [] },
  });
  const auth = (ip: string, route = '/oauth/token', instance = app) => instance.request(origin + route, {
    method: 'POST', headers: { 'x-postset-client-ip': ip, 'content-type': 'application/json' }, body: '{}',
  });

  // Exercise the same database buckets through independent connection pools and concurrent requests.
  const burst = await Promise.all([read(a), read(a, otherApp), read(a), read(a, otherApp), read(a)]);
  assert.equal(burst.filter(response => response.status === 200).length, 2);
  burst.filter(response => response.status !== 200).forEach(assertLimited);
  const apiLimit = burst.find(response => response.status === 429)!;
  assert.equal((await apiLimit.json()).error.code, 'rate_limited');
  const accounts = '/api/v1/workspaces/' + workspace.id + '/accounts';
  assert.equal((await read(b, app, accounts)).status, 200);
  assert.equal((await read(b, otherApp, accounts)).status, 200);
  assertLimited(await read(c, app, accounts));
  assert.equal((await read(c)).status, 200);
  assert.equal((await read(d)).status, 200);
  assertLimited(await read(d));

  const firstWrite = await writeDraft('rest-first');
  assert.equal(firstWrite.status, 201);
  const firstReplay = await writeDraft('rest-first');
  assert.equal(firstReplay.status, 201);
  assert.deepEqual(await firstReplay.json(), await firstWrite.json());
  assertLimited(await writeDraft('rest-retry'));
  assert.deepEqual(await replayRecord('rest-retry'), []);

  assert.equal((await mcp(tokens[0])).status, 200);
  assert.equal((await mcp(tokens[1], otherApp)).status, 200);
  const mcpLimit = await mcp(tokens[0], otherApp);
  assertLimited(mcpLimit);
  assert.equal((await mcpLimit.json()).error.data.code, 'rate_limited');
  assertLimited(await mcpDraft('mcp-retry'));
  assert.deepEqual(await replayRecord('mcp-retry'), []);

  const ip = '2001:db8:0:1::1';
  const signIn = '/api/auth/sign-in/email';
  assert.equal((await auth(ip, signIn)).status, 400);
  assert.equal((await auth('2001:db8:0:1::2')).status, 400);
  assertLimited(await auth(ip, signIn));
  const oauthLimit = await auth(ip);
  assertLimited(oauthLimit);
  assert.equal((await oauthLimit.json()).error, 'rate_limited');
  assert.equal((await auth('192.0.2.10')).status, 400);

  // The Worker configuration only uses the Cloudflare visitor header.
  const workerConfig = loadConfig({
    ...settings, POSTSET_RATE_LIMIT_IP: '1', HYPERDRIVE: { connectionString: url.href },
    STORAGE_S3_ENDPOINT: 'https://storage.fixture.invalid', STORAGE_S3_REGION: 'test', STORAGE_S3_BUCKET: 'test',
    STORAGE_S3_ACCESS_KEY_ID: 'test', STORAGE_S3_SECRET_ACCESS_KEY: 'test',
  }, 'worker');
  const workerApp = makeApp(replica, workerConfig, vault);
  const workerRead = (cfIp: string, claimedIp: string) => workerApp.request(origin + '/api/v1/workspaces', {
    headers: { 'cf-connecting-ip': cfIp, 'x-postset-client-ip': claimedIp },
  });
  assert.equal((await workerRead('192.0.2.2', '192.0.2.3')).status, 401);
  assertLimited(await workerRead('192.0.2.2', '192.0.2.4'));
  const invalidCookieRead = (ip: string) => workerApp.request(origin + '/api/v1/workspaces', {
    headers: { 'cf-connecting-ip': ip, cookie: 'better-auth.session_token=invalid' },
  });
  assert.equal((await invalidCookieRead('192.0.2.5')).status, 401);
  assertLimited(await invalidCookieRead('192.0.2.5'));

  // Keep the burst assertions independent of CPU load, then let PostgreSQL expire the buckets.
  await db.update(requestRateLimits).set({ expiresAt: sql`statement_timestamp() + interval '1 second'` });
  await setTimeout(1100);
  assert.equal((await read(a)).status, 200);
  assert.equal((await mcp(tokens[1])).status, 200);
  assert.equal((await auth(ip, signIn)).status, 400);
  const recoveredWrite = await writeDraft('rest-retry');
  assert.equal(recoveredWrite.status, 201);
  const recoveredReplay = await writeDraft('rest-retry');
  assert.equal(recoveredReplay.status, 201);
  assert.deepEqual(await recoveredReplay.json(), await recoveredWrite.json());
  assert.equal((await replayRecord('rest-retry')).length, 1);

  const recoveredTool = await mcpDraft('mcp-retry');
  assert.equal(recoveredTool.status, 200);
  const toolResult = (await recoveredTool.json()).result;
  assert.equal(toolResult?.isError, undefined);
  assert.equal(JSON.parse(toolResult.content[0].text).body, 'mcp-retry');
  assert.equal((await replayRecord('mcp-retry')).length, 1);

  const stockAuth = makeApp(db, loadConfig({ ...settings, POSTSET_RATE_LIMIT_AUTH: '20' }, 'node'), vault);
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal((await auth('192.0.2.11', signIn, stockAuth)).status, 400);
  }
  assertLimited(await auth('192.0.2.11', signIn, stockAuth));

  await pruneRateLimits(db);
  assert.deepEqual(await db.select().from(requestRateLimits).where(sql`${requestRateLimits.expiresAt} <= now()`), []);
});

async function legacySecret(raw: string, value: string, context: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(Buffer.from(raw, 'base64url')), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, key, encoder.encode(value));
  return ['v1', Buffer.from(iv).toString('base64url'), Buffer.from(data).toString('base64url')].join('.');
}

test('the rotation command resumes after failure and reciphers all stored secrets once', { skip: !fixtureUrl }, async t => {
  const { db, url, actor, workspace } = await fixture(t);
  const old = randomToken(), next = randomToken();
  const marker = 'postset/database/v1';
  await db.insert(encryptionState).values({ id: 1, checkValue: await legacySecret(old, marker, marker) });
  const oldVault = await createVault(old);
  const duringRotation = await createVault(next, old);
  const newVault = await createVault(next);
  await validateVault(db, duringRotation);
  await assert.rejects(validateVault(db, newVault), /does not match/);
  const workspaceRef = { workspaceId: workspace.id, organizationId: workspace.organizationId };
  const expiresAt = new Date(Date.now() + 600_000);
  const accountContext = 'social:' + workspace.id + ':bluesky:did:fixture';
  const [account] = await db.insert(socialAccounts).values({
    ...workspaceRef, provider: 'bluesky', externalId: 'did:fixture', label: 'Fixture', scopes: [],
    credentials: await legacySecret(old, 'provider token', accountContext),
  }).returning();
  assert.equal(await duringRotation.open(account.credentials!, accountContext), 'provider token');
  const endpoint = crypto.randomUUID();
  await db.insert(webhookEndpoints).values({
    ...workspaceRef, id: endpoint, url: 'https://example.invalid/hooks', events: [], encryptedSecret: 'invalid-ciphertext',
  });
  const [email] = await db.insert(emailDeliveries).values({
    recipient: actor.email, template: 'otp', encrypted: await oldVault.seal('email payload', 'email:otp:' + actor.email), expiresAt,
  }).returning();
  await db.insert(socialOAuthAttempts).values({
    ...workspaceRef, userId: actor.id, provider: 'x', digest: 'social-state', expiresAt,
    verifier: await legacySecret(old, 'oauth verifier', 'oauth:social-state'),
  });
  const discovery = crypto.randomUUID(), flowId = crypto.randomUUID();
  await db.insert(socialDiscovery).values({
    ...workspaceRef, userId: actor.id, id: discovery, provider: 'x', expiresAt,
    encrypted: await oldVault.seal('candidate credentials', 'discovery:' + discovery),
  });
  await db.insert(blueskyAuthorizations).values({
    ...workspaceRef, userId: actor.id, flowId, digest: 'blue-state', expiresAt,
    secretState: await legacySecret(old, 'bluesky state', 'bluesky:state:blue-state'),
  });
  await db.insert(blueskySessions).values({
    ...workspaceRef, id: flowId, did: 'did:fixture', encrypted: await oldVault.seal('bluesky session', 'bluesky:session:' + flowId),
  });

  const credentialInput = { name: 'Replay credential', kind: 'api_key' as const, scopes: ['posts:read' as const],
    workspaces: [{ workspaceId: workspace.id, role: 'viewer' as const, accountScope: null, canSelfApprove: false }] };
  const idempotency = await fingerprintRequest('credential-replay', credentialInput);
  const originalCredential = await makeCredential(db, actor, credentialInput, { request: idempotency, vault: oldVault });

  const rotate = () => promisify(execFile)(process.execPath, [
    '--experimental-transform-types', '--disable-warning=ExperimentalWarning', 'scripts/rotate-secrets.ts',
  ], { env: { ...process.env, DATABASE_URL: url.href, POSTSET_ENCRYPTION_KEY: next, POSTSET_PREVIOUS_ENCRYPTION_KEY: old } });
  await assert.rejects(rotate(), /Rotation stopped/);
  const [partial] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, account.id));
  assert.equal(await newVault.open(partial.credentials!, accountContext), 'provider token');
  await assert.rejects(oldVault.open(partial.credentials!, accountContext));
  await validateVault(db, oldVault);

  await db.update(webhookEndpoints).set({ encryptedSecret: await oldVault.seal('signing secret', 'webhook:' + endpoint) });
  assert.match((await rotate()).stdout, /Reciphered 7 stored secrets/);
  const replayedCredential = await makeCredential(db, actor, credentialInput, { request: idempotency, vault: newVault });
  assert.equal(replayedCredential.id, originalCredential.id);
  assert.ok(replayedCredential.key === originalCredential.key);
  await validateVault(db, newVault);
  await assert.rejects(validateVault(db, oldVault), /does not match/);
  const [markerAfter] = await db.select().from(encryptionState);
  const [hook] = await db.select().from(webhookEndpoints);
  const [mail] = await db.select().from(emailDeliveries).where(eq(emailDeliveries.id, email.id));
  const [oauth] = await db.select().from(socialOAuthAttempts);
  const [candidate] = await db.select().from(socialDiscovery);
  const [state] = await db.select().from(blueskyAuthorizations);
  const [session] = await db.select().from(blueskySessions);
  assert.equal(await newVault.open(hook.encryptedSecret, 'webhook:' + endpoint), 'signing secret');
  assert.equal(await newVault.open(mail.encrypted, 'email:otp:' + actor.email), 'email payload');
  assert.equal(await newVault.open(oauth.verifier, 'oauth:social-state'), 'oauth verifier');
  assert.equal(await newVault.open(candidate.encrypted, 'discovery:' + discovery), 'candidate credentials');
  assert.equal(await newVault.open(state.secretState, 'bluesky:state:blue-state'), 'bluesky state');
  assert.equal(await newVault.open(session.encrypted, 'bluesky:session:' + flowId), 'bluesky session');
  assert.match((await rotate()).stdout, /Reciphered 0 stored secrets/);
  assert.deepEqual((await db.select().from(encryptionState))[0], markerAfter);
  assert.deepEqual((await db.select().from(socialAccounts))[0], partial);
  assert.deepEqual((await db.select().from(webhookEndpoints))[0], hook);
});
