import assert from 'node:assert/strict';
import test from 'node:test';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { withDeliveryCache } from '../packages/database/request-cache.ts';
import { blueskySessions, mediaAssets, organizations, socialAccounts, users, workspaces } from '../packages/database/schema.ts';
import { blueskyProvider } from '../packages/social/bluesky.ts';
import { blueskyImageScope } from '../packages/social/bluesky-config.ts';
import type { Credential } from '../packages/social/provider.ts';
import type { Storage } from '../packages/storage/index.ts';
import { preuploadDirectPublish } from '../apps/api/cloudflare.ts';
import { eq } from 'drizzle-orm';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'https://postset.preupload.fixture.invalid';
const issuer = 'https://bsky.social';
const pds = 'https://fixture.host.bsky.network';
const did = 'did:plc:abcdefghijklmnopqrstuvwx';

async function makeKey() {
  const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return { ...await crypto.subtle.exportKey('jwk', privateKey), alg: 'ES256', kid: 'fixture-key' };
}

async function fixture() {
  const name = `postset_preupload_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  await migrate(db, { migrationsFolder: 'packages/database/migrations' });
  const [user] = await db.insert(users).values({ id: 'owner', name: 'Owner', email: 'owner@preupload.fixture.invalid', emailVerified: true }).returning();
  const [org] = await db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: user.id }).returning();
  const [workspace] = await db.insert(workspaces).values({ name: 'Desk', slug: 'desk', timezone: 'UTC', createdBy: user.id, organizationId: org.id }).returning();
  const config = loadConfig({ APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href,
    BLUESKY_PRIVATE_JWK: JSON.stringify(await makeKey()), BLUESKY_IMAGE_PERMISSIONS: 'true' }, 'node');
  assert.ok(config.bluesky);
  const vault = await createVault(randomToken());
  const scopes = ['atproto', 'repo:app.bsky.feed.post?action=create', blueskyImageScope];
  const flow = crypto.randomUUID();
  await db.insert(blueskySessions).values({ id: flow, workspaceId: workspace.id, organizationId: org.id, did, attachedAt: new Date(),
    encrypted: await vault.seal(JSON.stringify({
      dpopJwk: await makeKey(), authMethod: { method: 'private_key_jwt', kid: 'fixture-key' },
      tokenSet: { iss: issuer, sub: did, aud: pds, scope: scopes.join(' '), access_token: 'fixture-bluesky', token_type: 'DPoP',
        expires_at: new Date(Date.now() + 3600000).toISOString() },
    }), 'bluesky:session:' + flow) });
  const credential: Credential = { accessToken: flow, scopes, expiresAt: Date.now() + 3600000 };
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
  const [asset] = await db.insert(mediaAssets).values({ workspaceId: workspace.id, organizationId: org.id, createdBy: user.id,
    filename: 'photo.jpg', mimeType: 'image/jpeg', size: bytes.length, sha256, status: 'ready',
    expiresAt: new Date(Date.now() + 3600000) }).returning();
  const media = { mimeType: 'image/jpeg', size: bytes.length, cacheKey: 'variant-hash-1', read: async () => bytes.buffer.slice(0) as ArrayBuffer };
  const storage: Storage = {
    async get() { return null; },
    async put() {},
    async delete() {},
  };
  return {
    db, config, vault, credential, media, asset, storage, flow, scopes, workspaceId: workspace.id, organizationId: org.id,
    async cleanup() {
      await close();
      await admin.unsafe(`drop database "${name}"`).catch(() => undefined);
      await admin.end();
    },
  };
}

function providerWith(f: Awaited<ReturnType<typeof fixture>>, counts: { upload: number; record: number }, failFirstUpload = false) {
  let failUpload = failFirstUpload;
  let blobs = 0;
  return blueskyProvider(f.db, f.vault, f.config.bluesky!, async (input, init) => {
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
      
      counts.upload++;
      const payload = new Uint8Array(await request.arrayBuffer());
      if (failUpload) { failUpload = false; return new Response(null, { status: 500 }); }
      blobs++;
      return Response.json({ blob: { $type: 'blob', ref: { $link: 'bafkfixture' + blobs }, mimeType: 'image/jpeg', size: payload.length } });
    }
    assert.equal(target.pathname, '/xrpc/com.atproto.repo.createRecord');
    counts.record++;
    const { repo, collection } = await request.json();
    assert.equal(repo, did);
    assert.equal(collection, 'app.bsky.feed.post');
    return Response.json({ uri: `at://${did}/app.bsky.feed.post/fixture` });
  }).adapter;
}

test('Bluesky prepare reuses a pre-uploaded blob within the same request and first attempt', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const counts = { upload: 0, record: 0 };
    const adapter = providerWith(f, counts);
    await withDeliveryCache(async () => {
      await adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: did, credential: f.credential, media: [f.media] });
      const prepared = await adapter.prepare({ externalId: did, credential: f.credential, body: '', media: [f.media],
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      assert.ok('request' in prepared);
      assert.equal((await prepared.request()).kind, 'published');
    });
    assert.equal(counts.upload, 1);
    assert.equal(counts.record, 1);
  } finally { await f.cleanup(); }
});

test('Bluesky prepare falls back to a normal upload when pre-upload fails', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const counts = { upload: 0, record: 0 };
    const adapter = providerWith(f, counts, true);
    await withDeliveryCache(async () => {
      await adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: did, credential: f.credential, media: [f.media] });
      const prepared = await adapter.prepare({ externalId: did, credential: f.credential, body: '', media: [f.media],
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      assert.ok('request' in prepared);
      assert.equal((await prepared.request()).kind, 'published');
    });
    assert.equal(counts.upload, 2);
    assert.equal(counts.record, 1);
  } finally { await f.cleanup(); }
});

test('Bluesky prepare does not reuse pre-uploaded blobs on retries or after a credential change', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const counts = { upload: 0, record: 0 };
    const adapter = providerWith(f, counts);
    await withDeliveryCache(async () => {
      await adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: did, credential: f.credential, media: [f.media] });
      const retry = await adapter.prepare({ externalId: did, credential: f.credential, body: '', media: [f.media],
        accountId: 'account-1', accountGeneration: 1, attempt: 2 });
      assert.ok('request' in retry);
      const changed = await adapter.prepare({ externalId: did, credential: f.credential, body: '', media: [f.media],
        accountId: 'account-1', accountGeneration: 2, attempt: 1 });
      assert.ok('request' in changed);
    });
    assert.equal(counts.upload, 3);
    assert.equal(counts.record, 0);
  } finally { await f.cleanup(); }
});

test('Bluesky pre-upload skips a near-expiry credential without claiming a refresh', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const encrypted = await f.vault.seal(JSON.stringify({
      accessToken: f.flow, scopes: f.scopes, expiresAt: Date.now() + 1000,
    }), `social:${f.workspaceId}:bluesky:${did}`);
    const [account] = await f.db.insert(socialAccounts).values({ provider: 'bluesky', externalId: did,
      workspaceId: f.workspaceId, organizationId: f.organizationId, label: 'Bluesky', username: 'fixture.bsky.social',
      scopes: f.scopes, status: 'connected', credentials: encrypted }).returning();
    const counts = { upload: 0, record: 0 };
    const adapter = providerWith(f, counts);
    await withDeliveryCache(() => preuploadDirectPublish(f.db, f.vault, f.config, f.storage, undefined,
      { accounts: [account], media: [f.asset], jobId: 'fixture-job' }, adapter));
    assert.equal(counts.upload, 0);
    const [stored] = await f.db.select().from(socialAccounts).where(eq(socialAccounts.id, account.id));
    assert.equal(stored.refreshClaim, null);
    assert.equal(stored.refreshUntil, null);
    assert.equal(stored.status, 'connected');
    assert.equal(stored.credentials, encrypted);
  } finally { await f.cleanup(); }
});
