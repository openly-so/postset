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
import { withTimedDestination, testClock, type TestClock } from './fixtures/timing.ts';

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

type ProviderOptions = {
  uploadStatus?: number;
  recordStatus?: number;
  recordReject?: boolean;
  clock?: TestClock;
};

function providerWith(f: Awaited<ReturnType<typeof fixture>>, counts: { upload: number; record: number; records?: unknown[] },
  failFirstUpload = false, options: ProviderOptions = {}) {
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
      if (options.uploadStatus) return new Response(null, { status: options.uploadStatus, headers: { 'Retry-After': '5' } });
      const payload = new Uint8Array(await request.arrayBuffer());
      if (failUpload) { failUpload = false; return new Response(null, { status: 500 }); }
      blobs++;
      options.clock?.advance(4);
      return Response.json({ blob: { $type: 'blob', ref: { $link: 'bafkfixture' + blobs }, mimeType: 'image/jpeg', size: payload.length } });
    }
    assert.equal(target.pathname, '/xrpc/com.atproto.repo.createRecord');
    counts.record++;
    options.clock?.advance(3);
    if (options.recordReject) throw new Error('fixture record failure');
    if (options.recordStatus) return new Response(null, { status: options.recordStatus, headers: { 'Retry-After': '5' } });
    const body = await request.json() as { repo: string; collection: string };
    counts.records?.push(body);
    const { repo, collection } = body;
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

test('Bluesky pre-upload reuse timing counts one upload and records its intervals', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const clock = testClock();
    const counts = { upload: 0, record: 0 };
    const adapter = providerWith(f, counts, false, { clock });
    const { log } = await withTimedDestination({ provider: 'bluesky', clock, media: [{ mimeType: 'image/jpeg', size: f.media.size }] }, async () => {
      await adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: did, credential: f.credential, media: [f.media] });
      const prepared = await adapter.prepare({ externalId: did, credential: f.credential, body: '', media: [f.media],
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      assert.ok('request' in prepared);
      assert.equal((await prepared.request()).kind, 'published');
    });
    assert.equal(counts.upload, 1);
    assert.equal(counts.record, 1);
    assert.equal(log.counts.uploads, 1);
    assert.equal('convert' in log.intervals, false);
    assert.notEqual(log.intervals.preload, null);
    assert.notEqual(log.intervals.read, null);
    assert.notEqual(log.intervals.upload, null);
    assert.notEqual(log.intervals.reuseWait, null);
    assert.notEqual(log.intervals.create, null);
    assert.notEqual(log.at.confirmed, null);
    assert.equal(log.missing.includes('confirmed'), false);
  } finally { await f.cleanup(); }
});

test('Bluesky multiple image timing counts each upload once', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const clock = testClock();
    const counts = { upload: 0, record: 0 };
    const adapter = providerWith(f, counts, false, { clock });
    const secondMedia = { ...f.media, cacheKey: 'variant-hash-2' };
    const { log } = await withTimedDestination({
      provider: 'bluesky', clock, media: [{ mimeType: 'image/jpeg', size: f.media.size }, { mimeType: 'image/jpeg', size: secondMedia.size }],
    }, async () => {
      const prepared = await adapter.prepare({ externalId: did, credential: f.credential, body: 'Two images', media: [f.media, secondMedia],
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      assert.ok('request' in prepared);
      assert.equal((await prepared.request()).kind, 'published');
    });
    assert.equal(counts.upload, 2);
    assert.equal(counts.record, 1);
    assert.equal(log.counts.uploads, 2);
    assert.notEqual(log.intervals.upload, null);
    assert.equal('convert' in log.intervals, false);
    assert.notEqual(log.at.confirmed, null);
  } finally { await f.cleanup(); }
});

test('Bluesky preload failure timing counts the fallback upload and confirmation', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const clock = testClock();
    const counts = { upload: 0, record: 0 };
    const adapter = providerWith(f, counts, true, { clock });
    const { log } = await withTimedDestination({ provider: 'bluesky', clock, media: [{ mimeType: 'image/jpeg', size: f.media.size }] }, async () => {
      await adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: did, credential: f.credential, media: [f.media] });
      const prepared = await adapter.prepare({ externalId: did, credential: f.credential, body: '', media: [f.media],
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      assert.ok('request' in prepared);
      assert.equal((await prepared.request()).kind, 'published');
    });
    assert.equal(counts.upload, 2);
    assert.equal(counts.record, 1);
    assert.equal(log.counts.uploads, 2);
    assert.notEqual(log.intervals.upload, null);
    assert.notEqual(log.intervals.create, null);
    assert.notEqual(log.at.confirmed, null);
  } finally { await f.cleanup(); }
});

test('Bluesky timing records 429 and uncertain outcomes without confirmation', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const clock = testClock();
    const limitedUpload = providerWith(f, { upload: 0, record: 0 }, false, { clock, uploadStatus: 429 });
    const uploadResult = await withTimedDestination({
      provider: 'bluesky', clock, media: [{ mimeType: 'image/jpeg', size: f.media.size }], result: 'retry', reason: 'provider_rate_limited',
    }, async () => limitedUpload.prepare({ externalId: did, credential: f.credential, body: '', media: [f.media],
      accountId: 'account-1', accountGeneration: 1, attempt: 1 }));
    assert.deepEqual(uploadResult.value, { kind: 'retry', reason: 'provider_rate_limited', after: 5000 });
    assert.equal(uploadResult.log.counts.uploads, 1);
    assert.notEqual(uploadResult.log.intervals.upload, null);
    assert.equal(uploadResult.log.intervals.create, null);
    assert.equal(uploadResult.log.at.confirmed, null);
    assert.ok(uploadResult.log.missing.includes('confirmed'));

    const limitedRecord = providerWith(f, { upload: 0, record: 0 }, false, { clock, recordStatus: 429 });
    const recordResult = await withTimedDestination({
      provider: 'bluesky', clock, media: [], result: 'retry', reason: 'provider_rate_limited',
    }, async () => {
      const prepared = await limitedRecord.prepare({ externalId: did, credential: f.credential, body: 'Limited', media: [],
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      assert.ok('request' in prepared);
      return prepared.request();
    });
    assert.deepEqual(recordResult.value, { kind: 'retry', reason: 'provider_rate_limited', after: 5000 });
    assert.deepEqual(recordResult.log.intervals.create, { start: 0, ms: 3 });
    assert.equal(recordResult.log.at.confirmed, null);
    assert.ok(recordResult.log.missing.includes('confirmed'));

    const unknownRecord = providerWith(f, { upload: 0, record: 0 }, false, { clock, recordReject: true });
    const unknownResult = await withTimedDestination({ provider: 'bluesky', clock, media: [], result: 'outcome_unknown' }, async () => {
      const prepared = await unknownRecord.prepare({ externalId: did, credential: f.credential, body: 'Unknown', media: [],
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      assert.ok('request' in prepared);
      return prepared.request();
    });
    assert.deepEqual(unknownResult.value, { kind: 'outcome_unknown' });
    assert.deepEqual(unknownResult.log.intervals.create, { start: 0, ms: 3 });
    assert.equal(unknownResult.log.at.confirmed, null);
    assert.ok(unknownResult.log.missing.includes('confirmed'));
  } finally { await f.cleanup(); }
});

test('Bluesky timing counts a second actual upload when the attempt does not reuse the cache', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const clock = testClock();
    const counts = { upload: 0, record: 0 };
    const adapter = providerWith(f, counts, false, { clock });
    const { log } = await withTimedDestination({ provider: 'bluesky', clock, media: [{ mimeType: 'image/jpeg', size: f.media.size }] }, async () => {
      await adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: did, credential: f.credential, media: [f.media] });
      const prepared = await adapter.prepare({ externalId: did, credential: f.credential, body: '', media: [f.media],
        accountId: 'account-1', accountGeneration: 1, attempt: 2 });
      assert.ok('request' in prepared);
      assert.equal((await prepared.request()).kind, 'published');
    });
    assert.equal(counts.upload, 2);
    assert.equal(log.counts.uploads, 2);
    assert.equal(log.intervals.reuseWait, null);
    assert.notEqual(log.at.confirmed, null);
  } finally { await f.cleanup(); }
});

test('Bluesky prepare sends alt text with a pre-uploaded blob and with a new upload', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const withAlt = { ...f.media, alt: 'A cat on a sofa' };
    const preloadedCounts = { upload: 0, record: 0, records: [] as unknown[] };
    const preloaded = providerWith(f, preloadedCounts);
    await withDeliveryCache(async () => {
      await preloaded.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: did, credential: f.credential, media: [withAlt] });
      const prepared = await preloaded.prepare({ externalId: did, credential: f.credential, body: '', media: [withAlt],
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      assert.ok('request' in prepared);
      assert.equal((await prepared.request()).kind, 'published');
    });
    assert.equal(preloadedCounts.upload, 1);
    assert.equal(preloadedCounts.record, 1);
    assert.equal(preloadedCounts.records.length, 1);
    const preloadedRecord = preloadedCounts.records[0] as { record: { embed: { images: { alt: string }[] } } };
    assert.equal(preloadedRecord.record.embed.images[0].alt, 'A cat on a sofa');

    const freshCounts = { upload: 0, record: 0, records: [] as unknown[] };
    const fresh = providerWith(f, freshCounts);
    await withDeliveryCache(async () => {
      const prepared = await fresh.prepare({ externalId: did, credential: f.credential, body: '', media: [withAlt],
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      assert.ok('request' in prepared);
      assert.equal((await prepared.request()).kind, 'published');
    });
    assert.equal(freshCounts.upload, 1);
    assert.equal(freshCounts.record, 1);
    const freshRecord = freshCounts.records[0] as { record: { embed: { images: { alt: string }[] } } };
    assert.equal(freshRecord.record.embed.images[0].alt, 'A cat on a sofa');
  } finally { await f.cleanup(); }
});

test('Bluesky prepare sends an empty alt when none is set', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const counts = { upload: 0, record: 0, records: [] as unknown[] };
    const adapter = providerWith(f, counts);
    for (const media of [f.media, { ...f.media, alt: null }]) {
      await withDeliveryCache(async () => {
        const prepared = await adapter.prepare({ externalId: did, credential: f.credential, body: '', media: [media],
          accountId: 'account-1', accountGeneration: 1, attempt: 1 });
        assert.ok('request' in prepared);
        assert.equal((await prepared.request()).kind, 'published');
      });
    }
    assert.equal(counts.upload, 2);
    assert.equal(counts.record, 2);
    for (const record of counts.records as { record: { embed: { images: { alt: string }[] } } }[]) {
      assert.equal(record.record.embed.images[0].alt, '');
    }
  } finally { await f.cleanup(); }
});
