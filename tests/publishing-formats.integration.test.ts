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
import { connect } from '../packages/database/index.ts';
import { blueskySessions, mediaAssets, postTargets, scheduledJobs, socialAccounts, workspaces } from '../packages/database/schema.ts';
import { deliverPublication } from '../packages/publishing/worker.ts';
import { blueskyImageScope } from '../packages/social/bluesky-config.ts';
import { blueskyProvider } from '../packages/social/bluesky.ts';
import { metaAdapter } from '../packages/social/meta.ts';
import type { Storage } from '../packages/storage/index.ts';
import { testJpeg } from './fixtures/jpeg.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'https://postset.formats.fixture.invalid';
const issuer = 'https://bsky.social';
const pds = 'https://fixture.host.bsky.network';
const jpeg = new Uint8Array([255, 216, 255, 217]);

test('new publishing formats use scoped REST and MCP accounts and publish through the worker', { skip: !database }, async t => {
  const name = `postset_formats_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  const mcp = new Client({ name: 'format-fixture', version: '1' });
  t.after(async () => {
    await mcp.close();
    await close();
    try { await admin.unsafe(`drop database "${name}"`); } finally { await admin.end(); }
  });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request outside the provider fixture'); });
  await migrate(db, { migrationsFolder: 'packages/database/migrations' });

  const makeKey = async () => {
    const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    return { ...await crypto.subtle.exportKey('jwk', privateKey), alg: 'ES256', kid: 'fixture-key' };
  };
  const env = { APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href,
    BLUESKY_PRIVATE_JWK: JSON.stringify(await makeKey()), META_APP_ID: 'fixture', META_APP_SECRET: 'fixture', META_INSTAGRAM_CONFIG_ID: '1' };
  const config = loadConfig({ ...env, BLUESKY_IMAGE_PERMISSIONS: 'true' }, 'node');
  assert.ok(config.bluesky);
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

  const children: number[] = [];
  let finalMetaStatus = 200;
  let metaPublishes = 0;
  const instagram = metaAdapter('instagram', async (input, init) => {
    const target = new URL(String(input));
    assert.equal(target.origin, 'https://graph.facebook.com');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-meta');
    const body = init?.body as URLSearchParams | undefined;
    if (target.pathname === '/v27.0/100/media') {
      if (body?.get('media_type') === 'CAROUSEL') {
        assert.deepEqual(body.get('children')?.split(','), children.slice(-10).map((_, index) =>
          String(301 + children.length - 10 + index)));
        assert.equal(body.get('caption'), 'A carousel');
        return Response.json({ id: '222' });
      }
      assert.equal(body?.get('is_carousel_item'), 'true');
      assert.equal(body?.has('caption'), false);
      const imageUrl = body?.get('image_url');
      assert.ok(imageUrl);
      const download = await app.request(imageUrl);
      assert.equal(download.status, 200);
      const image = new Uint8Array(await download.arrayBuffer());
      children.push(image[4]);
      return Response.json({ id: String(300 + children.length) });
    }
    if (target.pathname === '/v27.0/222') return Response.json({ status_code: 'FINISHED' });
    assert.equal(target.pathname, '/v27.0/100/media_publish');
    assert.equal(body?.get('creation_id'), '222');
    metaPublishes++;
    return finalMetaStatus === 200 ? Response.json({ id: '1024' }) : new Response(null, { status: finalMetaStatus });
  });
  const scopes = ['atproto', 'repo:app.bsky.feed.post?action=create', blueskyImageScope];
  const did = 'did:plc:abcdefghijklmnopqrstuvwx';
  const normalized = new Map([1, 3].map(index => [index, testJpeg(index)]));
  const uploaded: number[] = [];
  let blueskyPublishes = 0;
  const bluesky = blueskyProvider(db, vault, config.bluesky, async (input, init) => {
    const request = new Request(input, init as RequestInit);
    const target = new URL(request.url);
    if (target.href === issuer + '/.well-known/oauth-authorization-server') {
      return Response.json({ issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        pushed_authorization_request_endpoint: issuer + '/par', require_pushed_authorization_requests: true,
        token_endpoint_auth_methods_supported: ['private_key_jwt'], token_endpoint_auth_signing_alg_values_supported: ['ES256'],
        code_challenge_methods_supported: ['S256'], dpop_signing_alg_values_supported: ['ES256'],
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true });
    }
    assert.equal(target.origin, pds);
    assert.equal(request.headers.get('authorization'), 'DPoP fixture-bluesky');
    assert.ok(request.headers.get('dpop'));
    if (target.pathname === '/xrpc/com.atproto.repo.uploadBlob') {
      assert.equal(request.headers.get('content-type'), 'image/jpeg');
      const bytes = new Uint8Array(await request.arrayBuffer());
      const index = bytes[6];
      assert.deepEqual(bytes, normalized.get(index), 'the provider must receive the normalized JPEG bytes');
      uploaded.push(index);
      return Response.json({ blob: { $type: 'blob', ref: { $link: 'bafkfixture' + index }, mimeType: 'image/jpeg', size: bytes.length } });
    }
    assert.equal(target.pathname, '/xrpc/com.atproto.repo.createRecord');
    const { repo, collection, record } = await request.json();
    assert.equal(repo, did);
    assert.equal(collection, 'app.bsky.feed.post');
    assert.equal(record.text, '');
    assert.equal(record.embed.$type, 'app.bsky.embed.images');
    assert.deepEqual(record.embed.images.map((item: { image: { ref: { $link: string } } }) => item.image.ref.$link),
      ['bafkfixture3', 'bafkfixture1']);
    blueskyPublishes++;
    return Response.json({ uri: `at://${did}/app.bsky.feed.post/fixture` });
  }).adapter;

  const adapters = { instagram, bluesky };
  const app = makeApp(db, config, vault, storage, adapters, undefined, true);
  async function call(path: string, value?: unknown, cookie?: string, instance = app) {
    return instance.request(origin + path, { method: value === undefined ? 'GET' : 'POST',
      headers: { origin, 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID(),
        'x-postset-client-ip': '192.0.2.7', ...(cookie ? { cookie } : {}) },
      body: value === undefined ? undefined : JSON.stringify(value) });
  }
  async function expect(pending: Response | Promise<Response>, status = 200) {
    const response = await pending;
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result.error));
    return result;
  }
  const signUp = await call('/api/auth/sign-up/email', { email: 'owner@formats.fixture.invalid', name: 'Owner', password: 'a long fixture password' });
  assert.equal(signUp.status, 200);
  const cookie = signUp.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const { user } = await signUp.json();
  const { workspace } = await expect(call('/api/v1/onboarding', {
    name: 'Studio', timezone: 'UTC', bootstrapToken: await issueMaintenanceToken(db, 'bootstrap'),
  }, cookie), 201);
  const { workspace: other } = await expect(call('/api/v1/workspaces', { name: 'Other', timezone: 'UTC' }, cookie), 201);
  await db.update(workspaces).set({ requiresApproval: false }).where(eq(workspaces.id, workspace.id));
  const scope = { workspaceId: workspace.id, organizationId: workspace.organizationId };
  const path = '/api/v1/workspaces/' + workspace.id;
  const flow = crypto.randomUUID();
  await db.insert(blueskySessions).values({ ...scope, id: flow, did, attachedAt: new Date(), encrypted: await vault.seal(JSON.stringify({
    dpopJwk: await makeKey(), authMethod: { method: 'private_key_jwt', kid: 'fixture-key' }, tokenSet: { iss: issuer, sub: did, aud: pds,
      scope: scopes.join(' '), access_token: 'fixture-bluesky', token_type: 'DPoP', expires_at: new Date(Date.now() + 3600000).toISOString() },
  }), 'bluesky:session:' + flow) });
  async function account(provider: 'instagram' | 'bluesky', externalId: string, granted: string[], accessToken: string) {
    const [row] = await db.insert(socialAccounts).values({ ...scope, provider, externalId, status: 'connected', label: provider, scopes: granted,
      credentials: await vault.seal(JSON.stringify({ accessToken, scopes: granted, expiresAt: Date.now() + 3600000 }),
        `social:${workspace.id}:${provider}:${externalId}`),
    }).returning();
    return row.id;
  }
  const blue = await account('bluesky', did, scopes, flow);
  const noBlob = await account('bluesky', 'did:plc:other', scopes.slice(0, -1), flow);
  const insta = await account('instagram', '100', ['instagram_content_publish'], 'fixture-meta');

  const capPath = (id: string) => path + '/social-accounts/' + id + '/capabilities';
  const denied = await expect(call(capPath(noBlob), undefined, cookie));
  assert.equal(denied.publishingFormats.blueskyImages.code, 'provider_permission_required');
  assert.match(denied.publishingFormats.blueskyImages.reason, /Reconnect Bluesky/);
  const disabled = makeApp(db, loadConfig(env, 'node'), vault, storage, adapters, undefined, true);
  const noEngine = makeApp(db, config, vault, storage, adapters);
  assert.match((await expect(call(capPath(blue), undefined, cookie, disabled))).publishingFormats.blueskyImages.reason, /disabled on this installation/);
  assert.match((await expect(call(capPath(blue), undefined, cookie, noEngine))).publishingFormats.blueskyImages.reason, /media engine/);
  assert.equal((await expect(call(capPath(insta), undefined, cookie))).publishingFormats.instagramCarousel.allowed, true);
  await expect(call('/api/v1/workspaces/' + other.id + '/social-accounts/' + blue + '/capabilities', undefined, cookie), 404);
  const openapi = await expect(call('/api/v1/openapi.json'));
  assert.match(JSON.stringify(openapi.paths['/api/v1/workspaces/{id}/social-accounts/{accountId}/capabilities']), /instagramCarousel/);
  assert.match(JSON.stringify(openapi.paths['/api/v1/workspaces/{id}/posts/{postId}/publish']), /four JPG, PNG or WebP/);

  const assets = [];
  for (let index = 1; index <= 13; index++) {
    const size = index === 11 ? 2_000_001 : index === 12 ? 8_000_001 : 6;
    const mimeType = index === 13 ? 'video/mp4' : 'image/jpeg';
    const bytes = new Uint8Array(size);
    bytes.set([...jpeg, index, 99]);
    const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
    const [asset] = await db.insert(mediaAssets).values({ ...scope, createdBy: user.id, sha256, size, mimeType,
      filename: `photo-${index}.jpg`, status: 'ready', expiresAt: new Date(),
    }).returning();
    await storage.put(objectKey(asset), bytes, mimeType);
    assets.push(asset.id);
  }
  const photoDraft = async (mediaIds: string[], body = '') => (await expect(call(path + '/posts', { body, mediaIds }, cookie), 201)).draft;
  const publish = (draft: { id: string; revision: number }, accountId: string, instance = app) =>
    call(path + '/posts/' + draft.id + '/publish', { revision: draft.revision, destinations: [{ accountId }] }, cookie, instance);
  const picturePost = await photoDraft([assets[2], assets[0]]);
  assert.deepEqual(picturePost.media.map((asset: { id: string; size: number }) => [asset.id, asset.size]), [[assets[2], 6], [assets[0], 6]]);
  assert.equal((await expect(publish(picturePost, noBlob), 409)).error.code, 'provider_permission_required');
  assert.equal((await expect(publish(picturePost, blue, disabled), 409)).error.code, 'provider_access_unavailable');
  assert.match((await expect(publish(await photoDraft(assets.slice(0, 5)), blue), 400)).error.message, /up to 4/);
  assert.match((await expect(publish(await photoDraft([assets[10]]), blue), 400)).error.message, /2 MB/);
  assert.match((await expect(publish(await photoDraft([assets[12]]), blue), 400)).error.message, /JPG, PNG or WebP/);
  for (const invalid of assets.slice(11)) {
    assert.match((await expect(publish(await photoDraft([assets[0], invalid]), insta), 400)).error.message, /2 to 10 JPG images, up to 8 MB/);
  }
  await expect(call(path + '/posts', { body: 'Too many', mediaIds: assets }, cookie), 400);
  assert.equal(await db.$count(scheduledJobs), 0);

  const redirect = 'http://127.0.0.1:8390/callback';
  const resource = origin + '/mcp';
  const agentScopes = ['social_accounts:read', 'posts:publish', 'posts:schedule'];
  const agent = await expect(call('/api/v1/access', { name: 'Format fixture', kind: 'agent', redirectUri: redirect,
    scopes: agentScopes, workspaces: [{ workspaceId: workspace.id, role: 'editor', accountScope: [blue], canSelfApprove: false }],
  }, cookie), 201);
  const verifier = randomToken(48);
  const consent = await expect(call('/api/v1/agents/consent', { response_type: 'code', client_id: agent.clientId, redirect_uri: redirect,
    code_challenge_method: 'S256', code_challenge: Buffer.from(await tokenHash(verifier), 'hex').toString('base64url'),
    scope: agentScopes.join(' '), resource, state: 'fixture',
  }, cookie));
  const decision = await expect(call('/api/v1/agents/consent/decision', { nonce: consent.nonce, approved: true }, cookie));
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
    const content = result.content as { text: string }[];
    const value = JSON.parse(content[0].text);
    if (error) assert.equal(value.error, error);
    return value;
  }
  assert.equal((await tool('get_social_capabilities', { workspaceId: workspace.id, accountId: blue })).publishingFormats.blueskyImages.allowed, true);
  await tool('get_social_capabilities', { workspaceId: workspace.id, accountId: insta }, 'not_found');
  const publishArgs = { workspaceId: workspace.id, postId: picturePost.id, revision: picturePost.revision, idempotencyKey: 'fixture-publish' };
  const outsideScope = await tool('publish_post_now', { ...publishArgs, destinations: [{ accountId: insta }] }, 'request_failed');
  assert.match(outsideScope.detail, /access to every destination/);
  const queued = await tool('publish_post_now', { ...publishArgs, destinations: [{ accountId: blue }] });
  assert.equal(queued.status, 'scheduled');

  const primary = '/jpeg-bluesky-v1';
  const fallback = '/jpeg-x-v1';
  type Conversion = [path: string, index: number, status: number];
  const retry: Conversion[] = [[primary, 3, 404], [fallback, 3, 503]];
  const attempts: Conversion[][] = [
    retry, retry, retry, retry,
    [[primary, 3, 404], [fallback, 3, 200], [primary, 1, 404]],
    [[primary, 1, 404], [fallback, 1, 200]],
  ];
  let pending: Conversion[] = [];
  const calls: string[] = [];
  const runtime = { adapters, config, vault, storage, publishingEnabled: async () => true, mediaEngine: { async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    calls.push(path);
    const step = pending.shift();
    assert.ok(step);
    const [expectedPath, index, status] = step;
    assert.equal(path, expectedPath);
    assert.deepEqual(new Uint8Array(await request.arrayBuffer()), Uint8Array.of(...jpeg, index, 99));
    if (status === 404) return new Response(null, { status, headers: { 'x-postset-media-error': 'route-not-found' } });
    if (status === 503) return new Response(null, { status });
    return new Response(normalized.get(index), { headers: { 'content-type': 'image/jpeg' } });
  } } };
  async function deliver(id: string) {
    const [target] = await db.select().from(postTargets).where(eq(postTargets.postId, id));
    const [job] = await db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
    await deliverPublication(db, job.id, runtime);
    await deliverPublication(db, job.id, runtime);
    const [updated] = await db.select().from(postTargets).where(eq(postTargets.id, target.id));
    return updated;
  }
  const [blueTarget] = await db.select().from(postTargets).where(eq(postTargets.postId, picturePost.id));
  const [blueJob] = await db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, blueTarget.id));
  for (const [index, attempt] of attempts.entries()) {
    pending = [...attempt];
    calls.length = 0;
    await deliverPublication(db, blueJob.id, runtime);
    assert.deepEqual(pending, []);
    assert.deepEqual(calls, attempt.map(([path]) => path));
    assert.equal(calls.filter(path => path === fallback).length, 1);
    const [target] = await db.select().from(postTargets).where(eq(postTargets.id, blueTarget.id));
    const [job] = await db.select().from(scheduledJobs).where(eq(scheduledJobs.id, blueJob.id));
    assert.equal(job.attempts, index + 1);
    if (index < attempts.length - 1) {
      assert.equal(target.status, 'retrying');
      assert.equal(target.failure, 'media_unavailable');
      assert.equal(job.retryCount, index + 1);
      assert.deepEqual(uploaded, []);
      assert.equal(blueskyPublishes, 0);
      await db.update(scheduledJobs).set({ dueAt: new Date(0) }).where(eq(scheduledJobs.id, job.id));
    } else {
      assert.equal(job.retryCount, 5);
      assert.equal(target.status, 'published', target.failure ?? undefined);
      assert.equal(target.externalId, `at://${did}/app.bsky.feed.post/fixture`);
    }
  }
  await deliverPublication(db, blueJob.id, runtime);
  assert.deepEqual(calls, [primary, fallback]);
  assert.deepEqual(uploaded, [3, 1]);
  assert.equal(blueskyPublishes, 1);
  const carousel = await photoDraft(assets.slice(0, 10).reverse(), 'A carousel');
  await expect(publish(carousel, insta), 202);
  const metaTarget = await deliver(carousel.id);
  assert.equal(metaTarget.status, 'published', metaTarget.failure ?? undefined);
  assert.equal(metaTarget.externalId, '1024');
  assert.deepEqual(children, Array.from({ length: 10 }, (_, index) => 10 - index));
  assert.equal(metaPublishes, 1);
  finalMetaStatus = 503;
  const ambiguous = await photoDraft(assets.slice(0, 10), 'A carousel');
  await expect(publish(ambiguous, insta), 202);
  assert.equal((await deliver(ambiguous.id)).status, 'outcome_unknown');
  assert.equal(metaPublishes, 2);

  await db.update(workspaces).set({ requiresApproval: true }).where(eq(workspaces.id, workspace.id));
  const review = await photoDraft([assets[0]]);
  const submitted = await tool('schedule_post', { workspaceId: workspace.id, postId: review.id, revision: review.revision,
    when: { type: 'now' }, destinations: [{ accountId: blue }], idempotencyKey: 'fixture-review',
  });
  assert.equal(submitted.status, 'pending_approval');
  const approvalPath = '/api/v1/publications/' + review.id + '/review';
  assert.equal((await expect(call(approvalPath, { decision: 'approve' }, cookie, disabled), 409)).error.code, 'provider_access_unavailable');
  assert.equal(await db.$count(scheduledJobs), 3);
  assert.equal((await expect(call(approvalPath, { decision: 'approve' }, cookie))).post.status, 'scheduled');
  assert.equal(await db.$count(scheduledJobs), 4);
});
