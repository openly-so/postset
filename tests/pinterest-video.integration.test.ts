import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { objectKey } from '../packages/application/media.ts';
import { createVault, randomToken, tokenHash } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { maximumMediaBytes } from '../packages/contracts/media.ts';
import { connect } from '../packages/database/index.ts';
import { mediaAssets, postTargets, publishAttempts, scheduledJobs, socialAccounts, workspaces } from '../packages/database/schema.ts';
import { deliverPublication } from '../packages/publishing/worker.ts';
import { pinterestAdapter } from '../packages/social/pinterest.ts';
import type { Storage } from '../packages/storage/index.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const uploadUrl = 'https://pinterest-media-upload.s3-accelerate.amazonaws.com/';
const baseScopes = ['boards:read', 'pins:write', 'user_accounts:read'];
const videoScopes = [...baseScopes, 'pins:read'];
const mp4 = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109]);
const jpg = new Uint8Array([255, 216, 255, 217]);

test('Pinterest scopes opt into video independently of sandbox and image posting', () => {
  const adapter = pinterestAdapter();
  const input = { redirect: origin + '/callback', state: 'fixture', challenge: 'fixture' };
  const client = { id: 'fixture', secret: 'fixture' };
  assert.deepEqual(adapter.authorize(client, input).searchParams.get('scope')?.split(','), baseScopes);
  assert.deepEqual(adapter.authorize({ ...client, pinterestVideo: true, sandbox: true }, input).searchParams.get('scope')?.split(','), videoScopes);
  assert.equal(adapter.validate('Video', [{ mimeType: 'video/mp4', size: maximumMediaBytes }], videoScopes,
    undefined, undefined, { ...client, pinterestVideo: true }), null);
  assert.match(adapter.validate('Video', [{ mimeType: 'video/mp4', size: maximumMediaBytes + 1 }], videoScopes,
    undefined, undefined, { ...client, pinterestVideo: true }) ?? '', /25 MiB/);
});

test('Pinterest video Pins use authorized accounts, persist processing and avoid uncertain duplicate sends', { skip: !database }, async t => {
  const name = `postset_pinterest_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  const mcp = new Client({ name: 'pinterest-fixture', version: '1' });
  t.after(async () => {
    await mcp.close();
    await close();
    try { await admin.unsafe(`drop database "${name}"`); } finally { await admin.end(); }
  });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected non-fixture request'); });
  await migrate(db, { migrationsFolder: 'packages/database/migrations' });

  const env = { APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href,
    PINTEREST_APP_ID: 'fixture', PINTEREST_APP_SECRET: 'fixture', PINTEREST_SANDBOX: 'true' };
  const config = loadConfig({ ...env, PINTEREST_VIDEO_PINS: 'true' }, 'node');
  const disabled = loadConfig(env, 'node');
  const vault = await createVault(randomToken());
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const storage: Storage = {
    async put(key, bytes) { objects.set(key, bytes.slice()); },
    async delete(key) { objects.delete(key); },
    async get(key) {
      const bytes = objects.get(key);
      return bytes ? { size: bytes.byteLength, stream: new Response(bytes).body! } : null;
    },
  };
  const uploads: string[] = [];
  const checks: string[] = [];
  const videoPins: string[] = [];
  const providerOrigins = new Set<string>();
  let registered = 0;
  let imagePins = 0;
  let status = 'registered';
  let uploadDestination = uploadUrl;
  let ambiguousUpload = false;
  let ambiguousPin = false;
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    providerOrigins.add(target.origin);
    assert.equal(request.redirect, 'error');
    if (target.href === uploadUrl) {
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.has('authorization'), false);
      assert.match(request.headers.get('content-type') ?? '', /^multipart\/form-data; boundary=/);
      const form = await request.formData();
      assert.equal(form.get('policy'), 'fixture-policy');
      assert.equal(form.get('Content-Type'), 'multipart/form-data');
      const file = form.get('file');
      assert.ok(file instanceof File);
      assert.equal(file.type, 'video/mp4');
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), mp4);
      uploads.push(String(form.get('key')));
      if (ambiguousUpload) throw new Error('Fixture lost the upload response');
      return new Response(null, { status: 204 });
    }
    assert.equal(target.origin, 'https://api-sandbox.pinterest.com');
    assert.equal(request.headers.get('authorization'), 'Bearer fixture-pinterest');
    if (target.pathname === '/v5/media') {
      assert.equal(request.method, 'POST');
      assert.deepEqual(await request.json(), { media_type: 'video' });
      const id = String(500 + ++registered);
      return Response.json({ media_id: id, upload_url: uploadDestination,
        upload_parameters: { 'Content-Type': 'multipart/form-data', key: id, policy: 'fixture-policy' } }, { status: 201 });
    }
    if (target.pathname.startsWith('/v5/media/')) {
      assert.equal(request.method, 'GET');
      const id = target.pathname.split('/').at(-1)!;
      assert.ok(uploads.includes(id));
      checks.push(id);
      return Response.json({ media_id: id, media_type: 'video', status });
    }
    assert.equal(target.pathname, '/v5/pins');
    assert.equal(request.method, 'POST');
    const body = await request.json();
    assert.equal(body.board_id, '100');
    assert.equal(body.description, 'Fixture Pin');
    if (body.media_source.source_type === 'image_base64') {
      imagePins++;
      assert.equal(body.media_source.data, Buffer.from(jpg).toString('base64'));
      return Response.json({ id: '702' }, { status: 201 });
    }
    const id = checks.at(-1)!;
    assert.equal(status, 'succeeded');
    assert.deepEqual(body.media_source, { source_type: 'video_id', media_id: id, cover_image_key_frame_time: 0 });
    videoPins.push(id);
    if (ambiguousPin) throw new Error('Fixture lost the response after creating the Pin');
    return Response.json({ id: '701' }, { status: 201 });
  };
  const adapters = { pinterest: pinterestAdapter(send) };
  const app = makeApp(db, config, vault, storage, adapters);
  const withoutVideo = makeApp(db, disabled, vault, storage, adapters);

  let cookie = '';
  function call(path: string, value?: unknown, instance = app) {
    return instance.request(origin + path, { method: value === undefined ? 'GET' : 'POST',
      headers: { origin, cookie, 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID(), 'x-postset-client-ip': '192.0.2.9' },
      body: value === undefined ? undefined : JSON.stringify(value) });
  }
  async function expect(pending: Response | Promise<Response>, status = 200) {
    const response = await pending;
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result.error));
    return result;
  }
  const signup = await call('/api/auth/sign-up/email', { email: 'owner@pins.fixture.invalid', name: 'Owner', password: 'a long fixture password' });
  assert.equal(signup.status, 200);
  cookie = signup.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const { user } = await signup.json();
  const { workspace } = await expect(call('/api/v1/onboarding', {
    name: 'Studio', timezone: 'UTC', bootstrapToken: await issueMaintenanceToken(db, 'bootstrap'),
  }), 201);
  const { workspace: other } = await expect(call('/api/v1/workspaces', { name: 'Other', timezone: 'UTC' }), 201);
  await db.update(workspaces).set({ requiresApproval: false }).where(eq(workspaces.id, workspace.id));
  const scope = { workspaceId: workspace.id, organizationId: workspace.organizationId };
  const path = '/api/v1/workspaces/' + workspace.id;
  async function board(externalId: string, scopes: string[]) {
    const [row] = await db.insert(socialAccounts).values({ ...scope, provider: 'pinterest', externalId, status: 'connected', label: 'Fixture board', scopes,
      credentials: await vault.seal(JSON.stringify({ accessToken: 'fixture-pinterest', scopes, expiresAt: Date.now() + 3600000, providerEnvironment: 'sandbox' }),
        `social:${workspace.id}:pinterest:${externalId}`),
    }).returning();
    return row.id;
  }
  const videoBoard = await board('100', videoScopes);
  const imageBoard = await board('101', baseScopes);
  async function asset(bytes: Uint8Array<ArrayBuffer>, mimeType: string) {
    const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
    const [row] = await db.insert(mediaAssets).values({ ...scope, createdBy: user.id, sha256, size: bytes.length,
      mimeType, filename: 'fixture', status: 'ready', expiresAt: new Date() }).returning();
    await storage.put(objectKey(row), bytes, mimeType);
    return row.id;
  }
  const video = await asset(mp4, 'video/mp4');
  const secondVideo = await asset(mp4, 'video/mp4');
  const photo = await asset(jpg, 'image/jpeg');
  const draft = async (mediaIds: string[]) => (await expect(call(path + '/posts', { body: 'Fixture Pin', mediaIds }), 201)).draft;
  const publish = (post: { id: string; revision: number }, accountId: string, appInstance = app) =>
    call(path + '/posts/' + post.id + '/publish', { revision: post.revision, destinations: [{ accountId }] }, appInstance);
  const caps = (accountId: string) => path + '/social-accounts/' + accountId + '/capabilities';
  const created = await draft([video]);
  const missingScope = await expect(call(caps(imageBoard)));
  assert.equal(missingScope.publishingFormats.pinterestVideo.code, 'provider_permission_required');
  assert.match(missingScope.publishingFormats.pinterestVideo.reason, /Reconnect Pinterest/);
  assert.equal((await expect(call(caps(videoBoard), undefined, withoutVideo))).publishingFormats.pinterestVideo.code, 'provider_access_unavailable');
  assert.equal((await expect(call(caps(videoBoard)))).publishingFormats.pinterestVideo.allowed, true);
  await expect(call('/api/v1/workspaces/' + other.id + '/social-accounts/' + videoBoard + '/capabilities'), 404);
  const spec = await expect(call('/api/v1/openapi.json'));
  assert.match(JSON.stringify(spec.paths['/api/v1/workspaces/{id}/social-accounts/{accountId}/capabilities']), /pinterestVideo/);
  assert.match(JSON.stringify(spec.paths['/api/v1/workspaces/{id}/posts/{postId}/publish']), /25 MiB/);
  assert.equal((await expect(publish(created, videoBoard, withoutVideo), 409)).error.code, 'provider_access_unavailable');
  assert.equal((await expect(publish(created, imageBoard), 409)).error.code, 'provider_permission_required');
  for (const mediaIds of [[video, photo], [video, secondVideo]]) {
    assert.match((await expect(publish(await draft(mediaIds), videoBoard), 400)).error.message, /one MP4 up to 25 MiB/);
  }
  assert.equal(await db.$count(scheduledJobs), 0);
  assert.equal(registered, 0);

  const redirect = 'http://127.0.0.1:8390/callback';
  const resource = origin + '/mcp';
  const agentScopes = ['social_accounts:read', 'posts:publish'];
  const agent = await expect(call('/api/v1/access', { name: 'Pin fixture', kind: 'agent', redirectUri: redirect,
    scopes: agentScopes, workspaces: [{ workspaceId: workspace.id, role: 'editor', accountScope: [videoBoard] }],
  }), 201);
  const verifier = randomToken(48);
  const consent = await expect(call('/api/v1/agents/consent', { response_type: 'code', client_id: agent.clientId, redirect_uri: redirect,
    code_challenge_method: 'S256', code_challenge: Buffer.from(await tokenHash(verifier), 'hex').toString('base64url'),
    scope: agentScopes.join(' '), resource, state: 'fixture' }));
  const decision = await expect(call('/api/v1/agents/consent/decision', { nonce: consent.nonce, approved: true }));
  const exchanged = await expect(app.request(origin + '/oauth/token', { method: 'POST', body: new URLSearchParams({
    grant_type: 'authorization_code', client_id: agent.clientId, redirect_uri: redirect, code_verifier: verifier,
    code: new URL(decision.url).searchParams.get('code')!, resource,
  }) }));
  await mcp.connect(new StreamableHTTPClientTransport(new URL(resource), {
    fetch: (input, init) => app.request(input, init) as Promise<Response>,
    requestInit: { headers: { authorization: 'Bearer ' + exchanged.access_token } },
  }));
  async function tool(name: string, args: Record<string, unknown>, error?: string) {
    const result = await mcp.callTool({ name: 'postset.' + name, arguments: args });
    assert.equal(!!result.isError, !!error);
    const value = JSON.parse((result.content as { text: string }[])[0].text);
    if (error) assert.equal(value.error, error);
    return value;
  }
  assert.equal((await tool('get_social_capabilities', { workspaceId: workspace.id, accountId: videoBoard })).publishingFormats.pinterestVideo.allowed, true);
  await tool('get_social_capabilities', { workspaceId: workspace.id, accountId: imageBoard }, 'not_found');
  const queued = await tool('publish_post_now', { workspaceId: workspace.id, postId: created.id, revision: created.revision,
    destinations: [{ accountId: videoBoard }], idempotencyKey: 'fixture-publish' });
  assert.equal(queued.status, 'scheduled');

  const runtime = { adapters, config, vault, storage, publishingEnabled: async () => true };
  async function jobFor(postId: string) {
    const [row] = await db.select({ id: scheduledJobs.id }).from(scheduledJobs)
      .innerJoin(postTargets, eq(postTargets.id, scheduledJobs.targetId)).where(eq(postTargets.postId, postId));
    return row.id;
  }
  async function nextAttempt(id: string) {
    await db.update(scheduledJobs).set({ dueAt: new Date(0) }).where(eq(scheduledJobs.id, id));
    // Use fresh adapters to exercise the stored upload ID after a successful redispatch.
    await deliverPublication(db, id, { ...runtime, adapters: { pinterest: pinterestAdapter(send) } });
  }
  async function targetFor(postId: string) {
    const [target] = await db.select().from(postTargets).where(eq(postTargets.postId, postId));
    return target;
  }
  const jobId = await jobFor(created.id);
  await Promise.all([deliverPublication(db, jobId, runtime), deliverPublication(db, jobId, runtime)]);
  assert.deepEqual(uploads, ['501']);
  const [processing] = await db.select().from(scheduledJobs).where(eq(scheduledJobs.id, jobId));
  assert.equal(processing.providerMediaId, '501');
  assert.equal((await targetFor(created.id)).failure, 'provider_media_processing');
  assert.equal((await targetFor(created.id)).externalId, null);
  await nextAttempt(jobId);
  assert.deepEqual(checks, ['501']);
  assert.deepEqual(videoPins, []);
  status = 'succeeded';
  await nextAttempt(jobId);
  await nextAttempt(jobId);
  assert.deepEqual(uploads, ['501']);
  assert.deepEqual(checks, ['501', '501']);
  assert.deepEqual(videoPins, ['501']);
  const videoTarget = await targetFor(created.id);
  assert.equal(videoTarget.status, 'published');
  assert.equal(videoTarget.externalId, '701');
  const [finished] = await db.select().from(scheduledJobs).where(eq(scheduledJobs.id, jobId));
  assert.equal(finished.providerMediaId, null);

  const ambiguous = await draft([video]);
  await expect(publish(ambiguous, videoBoard), 202);
  const ambiguousJob = await jobFor(ambiguous.id);
  ambiguousPin = true;
  await nextAttempt(ambiguousJob);
  await nextAttempt(ambiguousJob);
  await nextAttempt(ambiguousJob);
  assert.deepEqual(videoPins, ['501', '502']);
  assert.equal((await targetFor(ambiguous.id)).status, 'outcome_unknown');
  assert.equal(await db.$count(publishAttempts, eq(publishAttempts.jobId, ambiguousJob)), 2);

  const timedOut = await draft([video]);
  await expect(publish(timedOut, videoBoard), 202);
  const timedOutJob = await jobFor(timedOut.id);
  status = 'processing';
  for (let attempt = 0; attempt < 7; attempt++) await nextAttempt(timedOutJob);
  assert.deepEqual(uploads, ['501', '502', '503']);
  assert.equal(checks.filter(id => id === '503').length, 5);
  assert.equal((await targetFor(timedOut.id)).status, 'failed');
  assert.equal((await targetFor(timedOut.id)).failure, 'provider_media_timeout');
  assert.deepEqual(videoPins, ['501', '502']);

  ambiguousUpload = true;
  status = 'failed';
  const rejectedUpload = await draft([video]);
  await expect(publish(rejectedUpload, videoBoard), 202);
  const rejectedJob = await jobFor(rejectedUpload.id);
  await nextAttempt(rejectedJob);
  assert.equal((await targetFor(rejectedUpload.id)).status, 'retrying');
  await nextAttempt(rejectedJob);
  assert.equal((await targetFor(rejectedUpload.id)).failure, 'provider_rejected');
  assert.deepEqual(uploads, ['501', '502', '503', '504']);
  assert.equal(checks.at(-1), '504');
  assert.deepEqual(videoPins, ['501', '502']);

  uploadDestination = 'https://pinterest-media-upload.s3-accelerate.amazonaws.com.evil.fixture.invalid/';
  const invalidUpload = await draft([video]);
  await expect(publish(invalidUpload, videoBoard), 202);
  await nextAttempt(await jobFor(invalidUpload.id));
  assert.equal((await targetFor(invalidUpload.id)).status, 'retrying');
  assert.deepEqual(uploads, ['501', '502', '503', '504']);
  assert.deepEqual(providerOrigins, new Set(['https://api-sandbox.pinterest.com', new URL(uploadUrl).origin]));

  const image = await draft([photo]);
  await expect(publish(image, videoBoard, withoutVideo), 202);
  await deliverPublication(db, await jobFor(image.id), { ...runtime, config: disabled });
  assert.equal((await targetFor(image.id)).externalId, '702');
  assert.equal(imagePins, 1);
});
