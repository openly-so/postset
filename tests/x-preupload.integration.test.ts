import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createDraft } from '../packages/application/drafts.ts';
import { objectKey } from '../packages/application/media.ts';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { beginConnection, finishConnection, listAccounts } from '../packages/application/social.ts';
import { loadCreditPolicy } from '../packages/billing/policy.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { clearRequestCache, withDeliveryCache, withRequestCache, recall } from '../packages/database/request-cache.ts';
import { reserveCredits } from '../packages/billing/usage.ts';
import {
  blueskySessions, creditBuckets, creditLedger, creditReservations, mediaAssets, organizations, organizationMemberships, postTargets,
  publishAttempts, scheduledJobs, socialAccounts, users, workspaceMemberships, workspaces,
} from '../packages/database/schema.ts';
import { reviewPost, schedulePost } from '../packages/publishing/schedule.ts';
import { deliverPublication, dispatchImmediate } from '../packages/publishing/worker.ts';
import { markPublishAck, runPublishTiming, type PublishTimingLog } from '../packages/publishing/timing.ts';
import { blueskyProvider } from '../packages/social/bluesky.ts';
import { blueskyImageScope } from '../packages/social/bluesky-config.ts';
import type { Credential } from '../packages/social/provider.ts';
import type { Storage } from '../packages/storage/index.ts';
import { dispatchImmediatePublish, preuploadDirectPublish, type DirectPublish } from '../apps/api/cloudflare.ts';
import { xAdapter } from '../packages/social/x.ts';
import { testJpeg } from './fixtures/jpeg.ts';
import { testClock, type TestClock } from './fixtures/timing.ts';
import { deferred, encoded, mockX, within, xCredential, xMedia, xScopes } from './fixtures/x.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'https://postset.x-preupload.fixture.invalid';
const issuer = 'https://bsky.social';
const pds = 'https://fixture.host.bsky.network';
const did = 'did:plc:abcdefghijklmnopqrstuvwx';
const defaultBytes = Uint8Array.from([1, 2, 3, 4]);
const jobId = 'a0000000-0000-0000-0000-000000000000';

function captureWaitUntil() {
  const promises: Promise<unknown>[] = [];
  return {
    promises,
    context: { waitUntil(promise: Promise<unknown>) { promises.push(promise); } },
  };
}

async function makeKey() {
  const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return { ...await crypto.subtle.exportKey('jwk', privateKey), alg: 'ES256', kid: 'fixture-key' };
}

async function fixture(options: { requiresApproval?: boolean; x?: boolean; bluesky?: boolean } = {}) {
  const name = `postset_x_preupload_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  await migrate(db, { migrationsFolder: 'packages/database/migrations' });
  const [owner] = await db.insert(users).values({
    id: 'owner', name: 'Owner', email: 'owner@x-preupload.fixture.invalid', emailVerified: true,
  }).returning();
  const [organization] = await db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: owner.id }).returning();
  await db.insert(organizationMemberships).values({ organizationId: organization.id, role: 'admin', userId: owner.id });
  const [workspace] = await db.insert(workspaces).values({
    organizationId: organization.id, name: 'Desk', slug: 'desk', timezone: 'UTC', createdBy: owner.id,
    requiresApproval: options.requiresApproval ?? false,
  }).returning();
  const env: Record<string, string> = { APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href };
  if (options.x !== false) { env.X_CLIENT_ID = 'fixture-x'; env.X_CLIENT_SECRET = 'fixture-x-secret'; }
  if (options.bluesky) {
    env.BLUESKY_PRIVATE_JWK = JSON.stringify(await makeKey());
    env.BLUESKY_IMAGE_PERMISSIONS = 'true';
  }
  const config = loadConfig(env, 'node');
  const vault = await createVault(randomToken());
  const contents = new Map<string, Uint8Array<ArrayBuffer>>();
  const storage: Storage = {
    async get(key) {
      const value = contents.get(key);
      return value ? { size: value.length, stream: new Response(value).body! } : null;
    },
    async put(key, bytes) { contents.set(key, Uint8Array.from(bytes)); },
    async delete(key) { contents.delete(key); },
  };
  async function addAsset(bytes: Uint8Array<ArrayBuffer> = defaultBytes, mimeType = 'image/jpeg', filename = 'photo.jpg') {
    const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
    const [asset] = await db.insert(mediaAssets).values({
      workspaceId: workspace.id, organizationId: organization.id, createdBy: owner.id, filename, mimeType,
      size: bytes.length, sha256, status: 'ready', expiresAt: new Date(Date.now() + 3600000),
    }).returning();
    contents.set(objectKey(asset), bytes);
    return asset;
  }
  async function addXAccount(options: {
    externalId?: string; token?: string; scopes?: string[]; credentialScopes?: string[]; expiresAt?: number; refreshToken?: string;
    status?: 'connected' | 'reauthorization_required' | 'disconnected';
  } = {}) {
    const externalId = options.externalId ?? '1';
    const credential = xCredential(options.token ?? `fixture-x-${externalId}`, options.credentialScopes ?? xScopes, options.expiresAt, options.refreshToken);
    const encrypted = await vault.seal(JSON.stringify(credential), `social:${workspace.id}:x:${externalId}`);
    const [account] = await db.insert(socialAccounts).values({
      provider: 'x', externalId, workspaceId: workspace.id, organizationId: organization.id,
      label: `X ${externalId}`, username: `user-${externalId}`, scopes: options.scopes ?? credential.scopes,
      status: options.status ?? 'connected', credentials: options.status === 'disconnected' ? null : encrypted,
    }).returning();
    return { account, credential, encrypted };
  }
  async function addBlueskyAccount(credential: Credential) {
    const encrypted = await vault.seal(JSON.stringify(credential), `social:${workspace.id}:bluesky:${did}`);
    const [account] = await db.insert(socialAccounts).values({
      provider: 'bluesky', externalId: did, workspaceId: workspace.id, organizationId: organization.id,
      label: 'Bluesky', username: 'fixture.bsky.social', scopes: credential.scopes,
      status: 'connected', credentials: encrypted,
    }).returning();
    return { account, encrypted };
  }
  return {
    db, close, admin, name, owner, organization, workspace, config, vault, storage, contents, addAsset, addXAccount, addBlueskyAccount,
    async cleanup() {
      await close();
      await admin.unsafe(`drop database "${name}"`).catch(() => undefined);
      await admin.end();
    },
  };
}

test('X OAuth token with media scope connects, validates media, and pre-uploads without reconnect', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const mediaScopes = ['tweet.read', 'users.read', 'tweet.write', 'offline.access', 'media'];
    const adapter = xAdapter(async input => {
      const pathname = new URL(String(input)).pathname;
      if (pathname === '/2/oauth2/token') return Response.json({ access_token: 'media-token', scope: mediaScopes.join(' '), expires_in: 3600 });
      if (pathname === '/2/users/me') return Response.json({ data: { id: '42', name: 'Media', username: 'media' } });
      throw new Error(`Unexpected X request: ${pathname}`);
    });
    const runtime = { config: f.config, vault: f.vault, adapters: { x: adapter } };
    const login = new URL(await beginConnection(f.db, f.owner, f.workspace.id, 'x', runtime));
    const connected = await finishConnection(f.db, f.owner, 'x', login.searchParams.get('state')!, 'example', runtime);
    assert.ok(connected.accountId);
    const accounts = (await listAccounts(f.db, f.owner, f.workspace.id, runtime)).accounts;
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].needsMediaReconnect, false);
    assert.equal(accounts[0].canPublish, true);
    const [row] = await f.db.select().from(socialAccounts).where(eq(socialAccounts.id, connected.accountId));
    assert.deepEqual(row.scopes, mediaScopes);
    assert.equal(adapter.validate('With image', [xMedia(defaultBytes, 'asset-1')], row.scopes), null);
    const asset = await f.addAsset();
    const x = mockX({ upload: () => Response.json({ data: { id: '101' } }) });
    await withDeliveryCache(() => preuploadDirectPublish(f.db, f.vault, f.config, f.storage, undefined, {
      accounts: [row], media: [asset], jobId,
    }, x.adapter));
    assert.equal(x.uploads.length, 1);
    assert.equal(x.uploads[0].token, 'media-token');
  } finally {
    await f.cleanup();
  }
});

test('X link pricing reserves the final destination cost before uploads and settles each attempt', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const { account } = await f.addXAccount();
    const asset = await f.addAsset();
    const rates = { publish: 4, publishWithLink: 13 };
    const policy = loadCreditPolicy(JSON.stringify({ version: 'sample', costs: { x: { ...rates, reply: 2 }, other: { publish: 7 } } }), 'cloud');
    const responses = [400, 429, 201];
    const x = mockX({ tweet: () => Response.json({ data: { id: '900' } }, { status: responses.shift() }) });
    const runtime = { config: { ...f.config, mode: 'cloud' as const, policy }, adapters: { x: x.adapter },
      vault: f.vault, storage: f.storage, publishingEnabled: async () => true };
    assert.deepEqual((await listAccounts(f.db, f.owner, f.workspace.id, runtime)).publicationCosts, { x: rates });
    const selfHosted = await listAccounts(f.db, f.owner, f.workspace.id, { ...runtime, config: f.config });
    assert.equal(selfHosted.publicationCosts, undefined);
    assert.ok(selfHosted.accounts[0].capabilities.publish.allowed);
    const balance = async () => (await f.db.select().from(creditBuckets))[0].available;
    const queue = async () => withRequestCache(async () => {
      const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Shared text', mediaIds: [asset.id] });
      await schedulePost(f.db, f.owner, draft.id, { revision: 1, when: { type: 'now' },
        destinations: [{ accountId: account.id, includeMedia: true, body: 'Read example.com' }] }, runtime);
      assert.equal(await recall('direct-publish'), undefined);
      const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
      const [job] = await f.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
      return job;
    });
    const deliver = async (job: typeof scheduledJobs.$inferSelect) => {
      await deliverPublication(f.db, job.id, runtime);
      return (await f.db.select().from(postTargets).where(eq(postTargets.id, job.targetId)))[0];
    };
    await f.db.insert(creditBuckets).values({ organizationId: f.organization.id, key: 'sample', kind: 'standard',
      granted: 13, available: 12, startsAt: new Date(Date.now() - 60000), expiresAt: new Date(Date.now() + 3600000) });
    assert.equal((await deliver(await queue())).failure, 'insufficient_credits');
    assert.equal(await balance(), 12);
    assert.equal(x.uploads.length, 0);
    assert.equal(x.tweets.length, 0);
    assert.equal(await f.db.$count(creditReservations), 0);

    await f.db.update(creditBuckets).set({ available: 13 });
    assert.equal((await deliver(await queue())).failure, 'provider_rejected');
    assert.equal(await balance(), 13);
    const job = await queue();
    assert.equal((await deliver(job)).status, 'retrying');
    assert.equal(await balance(), 13);
    await f.db.update(scheduledJobs).set({ dueAt: new Date(0) }).where(eq(scheduledJobs.id, job.id));
    assert.equal((await deliver(job)).status, 'published');
    await deliver(job);
    assert.equal(await balance(), 0);
    assert.equal(x.tweets.length, 3);
    const reservations = await f.db.select().from(creditReservations);
    assert.deepEqual(reservations.map(row => row.status).sort(), ['captured', 'released', 'released']);
    assert.ok(reservations.every(row => row.cost === 13));
  } finally {
    await f.cleanup();
  }
});

test('X direct pre-upload uses valid originals without MEDIA_ENGINE and skips unusable accounts', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const asset = await f.addAsset();
    const valid = await f.addXAccount({ externalId: '1', token: 'valid-token' });
    const expiring = await f.addXAccount({ externalId: '2', token: 'expiring-token', expiresAt: Date.now() + 1000 });
    const missingScope = await f.addXAccount({
      externalId: '3', token: 'missing-scope', scopes: ['tweet.read', 'users.read', 'tweet.write', 'offline.access'],
    });
    const missingCredentialScope = await f.addXAccount({
      externalId: '4', token: 'missing-credential-scope',
      credentialScopes: ['tweet.read', 'users.read', 'tweet.write', 'offline.access'],
    });
    const disconnected = await f.addXAccount({ externalId: '5', status: 'disconnected' });
    const x = mockX({ upload: () => Response.json({ data: { id: '101' } }) });
    await withDeliveryCache(() => preuploadDirectPublish(f.db, f.vault, f.config, f.storage, undefined, {
      accounts: [valid.account, expiring.account, missingScope.account, missingCredentialScope.account, disconnected.account],
      media: [asset], jobId,
    }, x.adapter));
    assert.equal(x.uploads.length, 1);
    assert.equal(x.uploads[0].token, 'valid-token');
    assert.equal(x.uploads[0].media, encoded(defaultBytes));
    assert.equal(x.uploads[0].category, 'tweet_image');
    assert.equal(x.tweets.length, 0);
    const [stored] = await f.db.select().from(socialAccounts).where(eq(socialAccounts.id, expiring.account.id));
    assert.equal(stored.refreshClaim, null);
    assert.equal(stored.refreshUntil, null);
    assert.equal(stored.status, 'reauthorization_required');
    assert.equal(stored.credentials, null);
  } finally {
    await f.cleanup();
  }
});

test('X and Bluesky direct pre-upload remain independent when either config is missing or fails', { skip: !database }, async () => {
  const withoutX = await fixture({ x: false, bluesky: true });
  const withoutBluesky = await fixture({ x: true, bluesky: true });
  try {
    const asset = await withoutX.addAsset();
    const xAccount = await withoutX.addXAccount({ externalId: '1' });
    const blueskyCredential: Credential = {
      accessToken: 'fixture-bluesky', scopes: ['atproto', 'repo:app.bsky.feed.post?action=create', blueskyImageScope],
      expiresAt: Date.now() + 3600000,
    };
    const blueskyAccount = await withoutX.addBlueskyAccount(blueskyCredential);
    let blueskyCalls = 0;
    const x = mockX();
    const bluesky = { ...x.adapter, id: 'bluesky' as const, label: 'Bluesky',
      publishScope: 'repo:app.bsky.feed.post?action=create',
      preupload: async () => { blueskyCalls++; } };
    await withDeliveryCache(() => preuploadDirectPublish(withoutX.db, withoutX.vault, withoutX.config, withoutX.storage, undefined,
      { accounts: [blueskyAccount.account, xAccount.account], media: [asset], jobId }, { bluesky, x: x.adapter }));
    assert.equal(blueskyCalls, 1);
    assert.equal(x.uploads.length, 0);

    const secondAsset = await withoutBluesky.addAsset();
    const secondX = await withoutBluesky.addXAccount({ externalId: '2', token: 'second-x-token' });
    const secondBlueskyAccount = await withoutBluesky.addBlueskyAccount(blueskyCredential);
    let failingBlueskyCalls = 0;
    const failingBluesky = { ...x.adapter, id: 'bluesky' as const, label: 'Bluesky',
      publishScope: 'repo:app.bsky.feed.post?action=create',
      preupload: async () => { failingBlueskyCalls++; throw new Error('fixture bluesky failure'); } };
    const secondXMock = mockX({ upload: () => Response.json({ data: { id: '202' } }) });
    await withDeliveryCache(() => preuploadDirectPublish(withoutBluesky.db, withoutBluesky.vault, withoutBluesky.config,
      withoutBluesky.storage, undefined, { accounts: [secondBlueskyAccount.account, secondX.account], media: [secondAsset], jobId },
      { bluesky: failingBluesky, x: secondXMock.adapter }));
    assert.equal(failingBlueskyCalls, 1);
    assert.equal(secondXMock.uploads.length, 1);
    assert.equal(secondXMock.uploads[0].token, 'second-x-token');
  } finally {
    await withoutX.cleanup();
    await withoutBluesky.cleanup();
  }
});

test('X direct pre-upload generates variants through mediaForDestination when the engine is available', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const large = new Uint8Array(5_000_004);
    large.set([255, 216, 255, 217]);
    const asset = await f.addAsset(large);
    const account = await f.addXAccount({ externalId: '1' });
    const normalized = Uint8Array.from([255, 216, 255, 217]);
    let conversions = 0;
    const engine = { async fetch(request: Request) {
      assert.equal(new URL(request.url).pathname, '/jpeg-x-v1');
      assert.equal(request.headers.get('content-type'), 'image/jpeg');
      conversions++;
      return new Response(normalized, { headers: { 'content-type': 'image/jpeg' } });
    } };
    const x = mockX({ upload: () => Response.json({ data: { id: '303' } }) });
    await withDeliveryCache(() => preuploadDirectPublish(f.db, f.vault, f.config, f.storage, undefined,
      { accounts: [account.account], media: [asset], jobId }, x.adapter));
    assert.equal(x.uploads.length, 0);
    await withDeliveryCache(() => preuploadDirectPublish(f.db, f.vault, f.config, f.storage, engine,
      { accounts: [account.account], media: [asset], jobId }, x.adapter));
    assert.equal(conversions, 1);
    assert.equal(x.uploads.length, 1);
    assert.equal(x.uploads[0].media, encoded(normalized));
  } finally {
    await f.cleanup();
  }
});

test('direct dispatch starts X pre-upload before delivery and shares one upload', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const asset = await f.addAsset();
    const account = await f.addXAccount({ externalId: '1', token: 'direct-token' });
    const started = deferred();
    const gate = deferred();
    const x = mockX({ upload: async () => { started.resolve(); await gate.promise; return Response.json({ data: { id: '404' } }); } });
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Direct X post', mediaIds: [asset.id] });
    const services = { adapters: { x: x.adapter }, config: f.config, vault: f.vault, canNormalize: false };
    const runtime = { ...services, storage: f.storage, publishingEnabled: async () => true };
    const queued: string[] = [];
    const waits = captureWaitUntil();
    let preupload: Promise<unknown> | undefined;
    try {
      await withRequestCache(async () => {
        await schedulePost(f.db, f.owner, draft.id, {
          revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
        }, services);
        const direct = await recall<DirectPublish>('direct-publish');
        assert.ok(direct);
        assert.deepEqual(direct.accounts.map(item => item.id), [account.account.id]);
        const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
        assert.ok(known);
        const dispatch = dispatchImmediatePublish({
          method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200,
          queue: { async send(message) { queued.push(message.jobId); } },
          db: f.db, vault: f.vault, config: f.config, storage: f.storage, context: waits.context,
          direct, known, runtimeFor: () => runtime, injected: x.adapter,
          onPreupload: promise => { preupload = promise; },
        });
        await within(started.promise, 500, 'X upload start');
        assert.ok(preupload);
        gate.resolve();
        await Promise.all([dispatch, preupload]);
      });
    } finally {
      gate.resolve();
    }
    assert.deepEqual(queued, []);
    assert.equal(waits.promises.length, 1);
    assert.equal(x.uploads.length, 1);
    assert.equal(x.tweets.length, 1);
    assert.deepEqual(x.tweets[0].media, ['404']);
    const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    assert.equal(target.status, 'published');
  } finally {
    await f.cleanup();
  }
});

test('direct dispatch keeps Bluesky pre-upload in the immediate path', { skip: !database }, async () => {
  const f = await fixture({ x: false, bluesky: true });
  try {
    const asset = await f.addAsset();
    const blueskyCredential: Credential = {
      accessToken: 'fixture-bluesky', scopes: ['atproto', 'repo:app.bsky.feed.post?action=create', blueskyImageScope],
      expiresAt: Date.now() + 3600000,
    };
    const blueskyAccount = await f.addBlueskyAccount(blueskyCredential);
    const normalized = testJpeg(1);
    let conversions = 0;
    const engine = { async fetch(request: Request) {
      assert.equal(new URL(request.url).pathname, '/jpeg-x-v1');
      conversions++;
      return new Response(normalized, { headers: { 'content-type': 'image/jpeg' } });
    } };
    let preuploads = 0;
    let prepares = 0;
    const bluesky = {
      ...mockX().adapter, id: 'bluesky' as const, label: 'Bluesky',
      publishScope: 'repo:app.bsky.feed.post?action=create',
      validate: () => null,
      preupload: async () => { preuploads++; },
      prepare: async () => {
        prepares++;
        return { async request() { return { kind: 'published' as const, externalId: `at://${did}/app.bsky.feed.post/fixture` }; } };
      },
    };
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Bluesky direct', mediaIds: [asset.id] });
    const services = { adapters: { bluesky }, config: f.config, vault: f.vault, canNormalize: true };
    const runtime = { ...services, storage: f.storage, mediaEngine: engine, publishingEnabled: async () => true };
    const queued: string[] = [];
    const waits = captureWaitUntil();
    let preupload: Promise<unknown> | undefined;
    await withRequestCache(async () => {
      await schedulePost(f.db, f.owner, draft.id, {
        revision: 1, when: { type: 'now' }, destinations: [{ accountId: blueskyAccount.account.id, includeMedia: true }],
      }, services);
      const direct = await recall<DirectPublish>('direct-publish');
      assert.ok(direct);
      const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
      assert.ok(known);
      await dispatchImmediatePublish({
        method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200,
        queue: { async send(message) { queued.push(message.jobId); } },
        db: f.db, vault: f.vault, config: f.config, storage: f.storage,
        mediaEngine: { getByName: () => engine }, context: waits.context,
        direct, known, runtimeFor: () => runtime, injected: bluesky,
        onPreupload: promise => { preupload = promise; },
      });
      await preupload;
    });
    assert.deepEqual(queued, []);
    assert.equal(waits.promises.length, 1);
    assert.equal(conversions, 1);
    assert.equal(preuploads, 1);
    assert.equal(prepares, 1);
    const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    assert.equal(target.status, 'published');
  } finally {
    await f.cleanup();
  }
});

test('expired known jobs queue without pre-upload and upload once on later delivery', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const asset = await f.addAsset();
    const account = await f.addXAccount({ externalId: '1', token: 'expired-known-token' });
    const x = mockX({ upload: () => Response.json({ data: { id: '606' } }) });
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Expired known job', mediaIds: [asset.id] });
    const services = { adapters: { x: x.adapter }, config: f.config, vault: f.vault, canNormalize: false };
    const runtime = { ...services, storage: f.storage, publishingEnabled: async () => true };
    const queued: string[] = [];
    const waits = captureWaitUntil();
    let preupload: Promise<unknown> | undefined;
    let jobId = '';
    await withRequestCache(async () => {
      await schedulePost(f.db, f.owner, draft.id, {
        revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
      }, services);
      const direct = await recall<DirectPublish>('direct-publish');
      assert.ok(direct);
      jobId = direct.jobId;
      const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
      assert.ok(known);
      await dispatchImmediatePublish({
        method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200,
        queue: { async send(message) { queued.push(message.jobId); } },
        db: f.db, vault: f.vault, config: f.config, storage: f.storage, context: waits.context,
        direct, known: { ...known, createdAt: new Date(Date.now() - 20000) },
        runtimeFor: () => runtime, injected: x.adapter,
        onPreupload: promise => { preupload = promise; },
      });
    });
    assert.deepEqual(queued, [jobId]);
    assert.equal(preupload, undefined);
    assert.equal(waits.promises.length, 0);
    assert.equal(x.uploads.length, 0);
    const [queuedTarget] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    assert.equal(queuedTarget.status, 'scheduled');
    await deliverPublication(f.db, jobId, runtime);
    assert.equal(x.uploads.length, 1);
    assert.equal(x.tweets.length, 1);
    assert.deepEqual(x.tweets[0].media, ['606']);
    const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    assert.equal(target.status, 'published');
  } finally {
    await f.cleanup();
  }
});

test('no queue binding or non-eligible response starts no pre-upload', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const asset = await f.addAsset();
    const account = await f.addXAccount({ externalId: '1', token: 'not-dispatched-token' });
    const x = mockX();
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'No immediate dispatch', mediaIds: [asset.id] });
    const services = { adapters: { x: x.adapter }, config: f.config, vault: f.vault, canNormalize: false };
    const runtime = { ...services, storage: f.storage, publishingEnabled: async () => true };
    await withRequestCache(async () => {
      await schedulePost(f.db, f.owner, draft.id, {
        revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
      }, services);
      const direct = await recall<DirectPublish>('direct-publish');
      assert.ok(direct);
      const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
      assert.ok(known);
      let captured: Promise<unknown> | undefined;
      const noBindingWaits = captureWaitUntil();
      await dispatchImmediatePublish({
        method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200,
        db: f.db, vault: f.vault, config: f.config, storage: f.storage, context: noBindingWaits.context,
        direct, known, runtimeFor: () => runtime, injected: x.adapter,
        onPreupload: promise => { captured = promise; },
      });
      assert.equal(captured, undefined);
      assert.equal(noBindingWaits.promises.length, 0);

      const queued: string[] = [];
      const queue = { async send(message: { jobId: string }) { queued.push(message.jobId); } };
      const nonEligible = [
        { method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 400 },
        { method: 'GET', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200 },
        { method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish/extra', status: 200 },
      ];
      for (const request of nonEligible) {
        const waits = captureWaitUntil();
        await dispatchImmediatePublish({
          ...request, queue, db: f.db, vault: f.vault, config: f.config, storage: f.storage, context: waits.context,
          direct, known, runtimeFor: () => runtime, injected: x.adapter,
          onPreupload: promise => { captured = promise; },
        });
        assert.equal(captured, undefined);
        assert.equal(waits.promises.length, 0);
      }
      assert.deepEqual(queued, []);
    });
    assert.equal(x.uploads.length, 0);
    assert.equal(x.tweets.length, 0);
    const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    assert.equal(target.status, 'scheduled');
  } finally {
    await f.cleanup();
  }
});

test('X direct delivery keeps a pre-upload failure cached and retries without a tweet', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const asset = await f.addAsset();
    const account = await f.addXAccount({ externalId: '1', token: 'failure-token' });
    const x = mockX({ upload: () => new Response(null, { status: 500 }) });
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Failing X post', mediaIds: [asset.id] });
    const services = { adapters: { x: x.adapter }, config: f.config, vault: f.vault, canNormalize: false };
    const runtime = { ...services, storage: f.storage, publishingEnabled: async () => true };
    const waits = captureWaitUntil();
    let preupload: Promise<unknown> | undefined;
    await withRequestCache(async () => {
      await schedulePost(f.db, f.owner, draft.id, {
        revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
      }, services);
      const direct = await recall<DirectPublish>('direct-publish');
      assert.ok(direct);
      const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
      assert.ok(known);
      await dispatchImmediatePublish({
        method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200,
        queue: { async send() { assert.fail('direct post must not queue'); } },
        db: f.db, vault: f.vault, config: f.config, storage: f.storage, context: waits.context,
        direct, known, runtimeFor: () => runtime, injected: x.adapter,
        onPreupload: promise => { preupload = promise; },
      });
      await preupload;
    });
    assert.equal(waits.promises.length, 1);
    assert.equal(x.uploads.length, 1);
    assert.equal(x.tweets.length, 0);
    const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    assert.equal(target.status, 'retrying');
    const [job] = await f.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
    assert.equal(job.status, 'pending');
  } finally {
    await f.cleanup();
  }
});

test('X pre-upload is only recorded after an immediate image post without pending review or video', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const image = await f.addAsset();
    const video = await f.addAsset(defaultBytes, 'video/mp4', 'clip.mp4');
    const account = await f.addXAccount({ externalId: '1' });
    const x = mockX();
    const services = { adapters: { x: x.adapter }, config: f.config, vault: f.vault, canNormalize: false };
    async function directAfter(run: () => Promise<unknown>) {
      return withRequestCache(async () => { await run(); return recall<DirectPublish>('direct-publish'); });
    }
    const draft = await withRequestCache(async () => {
      const created = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Attach only', mediaIds: [image.id] });
      assert.equal(await recall('direct-publish'), undefined);
      return created;
    });
    const immediate = await directAfter(() => schedulePost(f.db, f.owner, draft.id, {
      revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
    }, services));
    assert.deepEqual(immediate?.accounts.map(item => item.id), [account.account.id]);
    assert.equal(immediate?.media.length, 1);
    assert.equal(typeof immediate?.jobId, 'string');

    const excluded = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Exclude media', mediaIds: [image.id] });
    assert.equal(await directAfter(() => schedulePost(f.db, f.owner, excluded.id, {
      revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: false }],
    }, services)), undefined);

    const scheduled = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Later', mediaIds: [image.id] });
    assert.equal(await directAfter(() => schedulePost(f.db, f.owner, scheduled.id, {
      revision: 1, when: { type: 'scheduled', local: '2099-01-01T12:00' },
      destinations: [{ accountId: account.account.id, includeMedia: true }],
    }, services)), undefined);

    const text = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Text only', mediaIds: [] });
    assert.equal(await directAfter(() => schedulePost(f.db, f.owner, text.id, {
      revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
    }, services)), undefined);

    const [editor] = await f.db.insert(users).values({
      id: 'editor', name: 'Editor', email: 'editor@x-preupload.fixture.invalid', emailVerified: true,
    }).returning();
    await f.db.insert(organizationMemberships).values({ organizationId: f.organization.id, role: 'member', userId: editor.id });
    await f.db.insert(workspaceMemberships).values({
      workspaceId: f.workspace.id, organizationId: f.organization.id, userId: editor.id, role: 'editor', accountScope: [account.account.id],
    });
    await f.db.update(workspaces).set({ requiresApproval: true }).where(eq(workspaces.id, f.workspace.id));
    const reviewed = await createDraft(f.db, editor, { workspaceId: f.workspace.id, body: 'Needs review', mediaIds: [image.id] });
    assert.equal(await directAfter(() => schedulePost(f.db, editor, reviewed.id, {
      revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
    }, services)), undefined);
    assert.equal(await directAfter(() => reviewPost(f.db, f.owner, reviewed.id, { decision: 'approve' }, services)), undefined);
    await f.db.update(workspaces).set({ requiresApproval: false }).where(eq(workspaces.id, f.workspace.id));

    const videoServices = { ...services, adapters: { x: { ...x.adapter, validate: () => null } } };
    const withVideo = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'With video', mediaIds: [video.id] });
    assert.equal(await directAfter(() => schedulePost(f.db, f.owner, withVideo.id, {
      revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
    }, videoServices)), undefined);
  } finally {
    await f.cleanup();
  }
});

test('real Bluesky and X adapters share direct pre-upload without cross-provider interference', { skip: !database }, async () => {
  const f = await fixture({ x: true, bluesky: true });
  try {
    const asset = await f.addAsset();
    const xAccount = await f.addXAccount({ externalId: '1', token: 'mixed-x-token' });
    const flow = crypto.randomUUID();
    const blueskyScopes = ['atproto', 'repo:app.bsky.feed.post?action=create', blueskyImageScope];
    await f.db.insert(blueskySessions).values({
      id: flow, workspaceId: f.workspace.id, organizationId: f.organization.id, did, attachedAt: new Date(),
      encrypted: await f.vault.seal(JSON.stringify({
        dpopJwk: await makeKey(), authMethod: { method: 'private_key_jwt', kid: 'fixture-key' },
        tokenSet: { iss: issuer, sub: did, aud: pds, scope: blueskyScopes.join(' '), access_token: 'fixture-bluesky',
          token_type: 'DPoP', expires_at: new Date(Date.now() + 3600000).toISOString() },
      }), 'bluesky:session:' + flow),
    });
    const blueskyCredential: Credential = { accessToken: flow, scopes: blueskyScopes, expiresAt: Date.now() + 3600000 };
    const blueskyAccount = await f.addBlueskyAccount(blueskyCredential);
    const counts = { upload: 0, record: 0 };
    let blobs = 0;
    const bluesky = blueskyProvider(f.db, f.vault, f.config.bluesky!, async (input, init) => {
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
        blobs++;
        return Response.json({ blob: { $type: 'blob', ref: { $link: 'bafkfixture' + blobs }, mimeType: 'image/jpeg', size: payload.length } });
      }
      assert.equal(target.pathname, '/xrpc/com.atproto.repo.createRecord');
      counts.record++;
      return Response.json({ uri: `at://${did}/app.bsky.feed.post/fixture` });
    }).adapter;
    const x = mockX({ upload: () => Response.json({ data: { id: '505' } }) });
    await withDeliveryCache(() => preuploadDirectPublish(f.db, f.vault, f.config, f.storage, undefined, {
      accounts: [blueskyAccount.account, xAccount.account], media: [asset], jobId,
    }, { bluesky, x: x.adapter }));
    assert.equal(counts.upload, 1);
    assert.equal(counts.record, 0);
    assert.equal(x.uploads.length, 1);
    assert.equal(x.uploads[0].token, 'mixed-x-token');
    assert.equal(x.tweets.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('immediate X publish records complete stage timing without sensitive data', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const { account } = await f.addXAccount({ token: 'fixture-secret-token' });
    const asset = await f.addAsset();
    const x = mockX({ upload: () => Response.json({ data: { id: '101' } }) });
    const runtime = {
      config: f.config, vault: f.vault, storage: f.storage, adapters: { x: x.adapter },
      publishingEnabled: async () => true, canNormalize: false,
    };
    const body = 'Private note for user@example.com https://example.com/secret?token=abc';
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body, mediaIds: [asset.id] });
    const logs: PublishTimingLog[] = [];
    let preupload: Promise<unknown> | undefined;
    let jobId = '';
    await runPublishTiming({ id: 'correlation-fixture', emit: record => logs.push(record) }, () => withRequestCache(async () => {
      await schedulePost(f.db, f.owner, draft.id, { revision: 1, when: { type: 'now' },
        destinations: [{ accountId: account.id, includeMedia: true }] }, runtime);
      const direct = await recall<DirectPublish>('direct-publish');
      const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
      assert.ok(direct && known);
      jobId = known.ids[0];
      markPublishAck();
      await dispatchImmediatePublish({
        method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200,
        queue: { async send() { assert.fail('direct job must not be queued'); } },
        db: f.db, vault: f.vault, config: f.config, storage: f.storage,
        context: { waitUntil() {} }, direct, known, runtimeFor: () => runtime, injected: x.adapter,
        onPreupload: promise => { preupload = promise; },
      });
      await preupload;
    }));
    assert.equal(logs.length, 1);
    const record = logs[0];
    assert.equal(record.id, 'correlation-fixture');
    assert.equal(record.network, 'x');
    assert.equal(record.result, 'published');
    assert.equal(record.complete, true);
    assert.deepEqual(record.size, { group: 'small', format: 'jpeg' });
    assert.equal(record.counts.images, 1);
    assert.equal(record.counts.uploads, 1);
    for (const stage of ['validation', 'write', 'wait', 'claim', 'access', 'credential', 'preparation', 'reservation', 'send', 'persistence'] as const) {
      assert.notEqual(record.stages[stage], null, `missing stage ${stage}`);
    }
    assert.equal(record.stages.fanout, null);
    assert.notEqual(record.at.ack, null);
    assert.notEqual(record.at.txDone, null);
    assert.notEqual(record.at.close, null);
    const json = JSON.stringify(logs);
    for (const secret of [body, 'user@example.com', 'example.com', 'token=abc', account.id, draft.id, jobId, 'fixture-secret-token']) {
      assert.equal(json.includes(secret), false, `leaked ${secret}`);
    }
  } finally {
    await f.cleanup();
  }
});

test('queued immediate publish reports incomplete timing without imputing zero', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const { account } = await f.addXAccount();
    const asset = await f.addAsset();
    const x = mockX();
    const runtime = {
      config: f.config, vault: f.vault, storage: f.storage, adapters: { x: x.adapter },
      publishingEnabled: async () => true, canNormalize: false,
    };
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Queued timing', mediaIds: [asset.id] });
    const logs: PublishTimingLog[] = [];
    const queued: string[] = [];
    await runPublishTiming({ id: 'queued-fixture', emit: record => logs.push(record) }, () => withRequestCache(async () => {
      await schedulePost(f.db, f.owner, draft.id, { revision: 1, when: { type: 'now' },
        destinations: [{ accountId: account.id, includeMedia: true }] }, runtime);
      const direct = await recall<DirectPublish>('direct-publish');
      const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
      assert.ok(direct && known);
      markPublishAck();
      await dispatchImmediatePublish({
        method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200,
        queue: { async send(message) { queued.push(message.jobId); } },
        db: f.db, vault: f.vault, config: f.config, storage: f.storage,
        context: { waitUntil() {} }, direct, known: { ...known, createdAt: new Date(known.createdAt.getTime() - 20000) },
        runtimeFor: () => runtime, injected: x.adapter,
      });
    }));
    assert.deepEqual(queued.length, 1);
    assert.equal(logs.length, 1);
    const record = logs[0];
    assert.equal(record.result, 'queued');
    assert.equal(record.complete, false);
    assert.equal(record.at.confirmed, null);
    assert.notEqual(record.stages.validation, null);
    assert.notEqual(record.stages.write, null);
    for (const stage of ['claim', 'wait', 'fanout', 'access', 'credential', 'preparation', 'reservation', 'send', 'persistence'] as const) {
      assert.equal(record.stages[stage], null, `queued stage ${stage} must stay null`);
      assert.ok(record.missing.includes(stage));
    }
    assert.ok(record.missing.includes('confirmed'));
  } finally {
    await f.cleanup();
  }
});

test('direct dispatch timing records fanout separately and keeps publishing when fanout fails', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const x = mockX({ upload: () => Response.json({ data: { id: '101' } }), tweet: () => Response.json({ data: { id: '900' } }, { status: 201 }) });
    const runtime = {
      config: f.config, vault: f.vault, storage: f.storage, adapters: { x: x.adapter },
      publishingEnabled: async () => true, canNormalize: false,
    };
    const accounts = [
      await f.addXAccount({ externalId: '1', token: 'fanout-token-1' }),
      await f.addXAccount({ externalId: '2', token: 'fanout-token-2' }),
    ];
    const asset = await f.addAsset();
    const runCase = async (id: string, afterClaim?: (clock: TestClock) => () => Promise<void>, advanceBeforeDispatch = 0) => {
      const clock = testClock();
      const logs: PublishTimingLog[] = [];
      const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: `Fanout ${id}`, mediaIds: [asset.id] });
      await runPublishTiming({ id, now: clock.now, emit: record => logs.push(record) }, () => withRequestCache(async () => {
        await schedulePost(f.db, f.owner, draft.id, { revision: 1, when: { type: 'now' },
          destinations: accounts.map(({ account }) => ({ accountId: account.id, includeMedia: true })) }, runtime);
        const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
        assert.ok(known);
        clock.advance(advanceBeforeDispatch);
        await dispatchImmediate(f.db, () => runtime, async () => { assert.fail('direct jobs must not be queued'); },
          afterClaim?.(clock), known);
      }));
      return logs;
    };

    const slow = await runCase('fanout-slow', clock => async () => { await Promise.resolve(); clock.advance(10); });
    assert.equal(slow.length, 2);
    for (const record of slow) {
      assert.equal(record.result, 'published');
      assert.equal(record.complete, true);
      assert.deepEqual(record.stages.wait, { start: 0, ms: 0 });
      assert.deepEqual(record.stages.fanout, { start: 0, ms: 10 });
    }

    const noFanout = await runCase('fanout-absent', undefined, 3);
    assert.equal(noFanout.length, 2);
    for (const record of noFanout) {
      assert.equal(record.result, 'published');
      assert.equal(record.stages.fanout, null);
      assert.deepEqual(record.stages.wait, { start: 0, ms: 3 });
    }

    const originalError = console.error;
    const errors: unknown[][] = [];
    console.error = (...args: unknown[]) => { errors.push(args); };
    let failed: PublishTimingLog[];
    try {
      failed = await runCase('fanout-fail', clock => async () => {
        await Promise.resolve();
        clock.advance(4);
        throw new Error('fixture fanout failure');
      });
    } finally {
      console.error = originalError;
    }
    assert.equal(failed.length, 2);
    assert.ok(errors.some(args => args[0] === 'Postset claim fanout failed'));
    for (const record of failed) {
      assert.equal(record.result, 'published');
      assert.equal(record.complete, true);
      assert.deepEqual(record.stages.wait, { start: 0, ms: 0 });
      assert.deepEqual(record.stages.fanout, { start: 0, ms: 4 });
    }
  } finally {
    await f.cleanup();
  }
});

test('direct dispatch delivers before a slow fanout resolves and waits for fanout before returning', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const asset = await f.addAsset();
    const account = await f.addXAccount({ externalId: '1', token: 'late-fanout-token' });
    const sent = deferred();
    const emitted = deferred<PublishTimingLog>();
    const fanoutGate = deferred();
    const logs: PublishTimingLog[] = [];
    const x = mockX({
      upload: () => Response.json({ data: { id: '111' } }),
      tweet: () => { sent.resolve(undefined); return Response.json({ data: { id: '222' } }, { status: 201 }); },
    });
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Fanout after send', mediaIds: [asset.id] });
    const services = { adapters: { x: x.adapter }, config: f.config, vault: f.vault, canNormalize: false };
    const runtime = { ...services, storage: f.storage, publishingEnabled: async () => true };
    let returned = false;
    let dispatch: Promise<unknown> | undefined;
    try {
      await runPublishTiming({ id: 'fanout-after-send', emit: record => { logs.push(record); emitted.resolve(record); } }, () => withRequestCache(async () => {
        await schedulePost(f.db, f.owner, draft.id, {
          revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
        }, services);
        const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
        assert.ok(known);
        dispatch = dispatchImmediate(f.db, () => runtime, async () => { assert.fail('direct jobs must not be queued'); },
          () => fanoutGate.promise, known).then(result => { returned = true; return result; });
        await within(sent.promise, 1000, 'tweet sent');
        await within(emitted.promise, 1000, 'timing record');
        assert.equal(returned, false);
        assert.equal(logs.length, 1);
        assert.equal(logs[0].stages.fanout, null);
        const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
        assert.equal(target.status, 'published');
      }));
    } finally {
      fanoutGate.resolve(undefined);
    }
    await dispatch;
    assert.equal(returned, true);
    assert.equal(logs.length, 1);
    assert.equal(x.tweets.length, 1);
  } finally {
    await f.cleanup();
  }
});

test('X direct publish shares one refresh and one upload for an expiring credential', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const asset = await f.addAsset();
    const account = await f.addXAccount({
      externalId: '1', token: 'expiring-access', expiresAt: Date.now() + 1000, refreshToken: 'refresh-token',
    });
    const refreshStarted = deferred();
    const refreshGate = deferred();
    const uploadStarted = deferred();
    const uploadGate = deferred();
    const x = mockX({
      refresh: async () => {
        refreshStarted.resolve(undefined);
        await refreshGate.promise;
        return Response.json({
          access_token: 'fresh-access', refresh_token: 'fresh-refresh', expires_in: 3600, scope: xScopes.join(' '),
        });
      },
      upload: async () => {
        uploadStarted.resolve(undefined);
        await uploadGate.promise;
        return Response.json({ data: { id: '707' } });
      },
      tweet: () => Response.json({ data: { id: '808' } }, { status: 201 }),
    });
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Expiring direct X post', mediaIds: [asset.id] });
    const services = { adapters: { x: x.adapter }, config: f.config, vault: f.vault, canNormalize: false };
    const runtime = { ...services, storage: f.storage, publishingEnabled: async () => true };
    const queued: string[] = [];
    const waits = captureWaitUntil();
    const logs: PublishTimingLog[] = [];
    let preupload: Promise<unknown> | undefined;
    let preuploadDone = false;
    await runPublishTiming({ id: 'expiring-direct', emit: record => logs.push(record) }, () => withRequestCache(async () => {
      await schedulePost(f.db, f.owner, draft.id, {
        revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
      }, services);
      const direct = await recall<DirectPublish>('direct-publish');
      assert.ok(direct);
      const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
      assert.ok(known);
      const dispatch = dispatchImmediatePublish({
        method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200,
        queue: { async send(message) { queued.push(message.jobId); } },
        db: f.db, vault: f.vault, config: f.config, storage: f.storage, context: waits.context,
        direct, known, runtimeFor: () => runtime, injected: x.adapter,
        onPreupload: promise => {
          preupload = promise;
          promise.then(() => { preuploadDone = true; });
        },
      });
      try {
        await within(refreshStarted.promise, 500, 'X refresh start');
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(preuploadDone, false);
        refreshGate.resolve(undefined);
        await within(uploadStarted.promise, 500, 'X upload start');
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(preuploadDone, false);
        uploadGate.resolve(undefined);
        assert.ok(preupload);
        await Promise.all([dispatch, preupload]);
      } finally {
        refreshGate.resolve(undefined);
        uploadGate.resolve(undefined);
      }
    }));
    assert.deepEqual(queued, []);
    assert.equal(x.refreshes.length, 1);
    assert.equal(x.uploads.length, 1);
    assert.equal(x.tweets.length, 1);
    assert.equal(x.uploads[0].token, 'fresh-access');
    assert.equal(x.tweets[0].token, 'fresh-access');
    const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    assert.equal(target.status, 'published');
    assert.equal(target.failure, null);
    const [job] = await f.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
    assert.equal(job.status, 'complete');
    assert.equal(job.attempts, 1);
    assert.equal(job.retryCount, 0);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].result, 'published');
    assert.equal(logs[0].complete, true);
    assert.notEqual(logs[0].stages.credential, null);
    assert.notEqual(logs[0].at.confirmed, null);
  } finally {
    await f.cleanup();
  }
});

test('X direct publish retries once on a temporary refresh failure without creating a post', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const asset = await f.addAsset();
    const account = await f.addXAccount({
      externalId: '1', token: 'expiring-access', expiresAt: Date.now() + 1000, refreshToken: 'refresh-token',
    });
    const refreshStarted = deferred();
    const refreshGate = deferred();
    const x = mockX({
      refresh: async () => {
        refreshStarted.resolve(undefined);
        await refreshGate.promise;
        return new Response(null, { status: 429, headers: { 'Retry-After': '5' } });
      },
    });
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Temporary refresh failure', mediaIds: [asset.id] });
    const services = { adapters: { x: x.adapter }, config: f.config, vault: f.vault, canNormalize: false };
    const runtime = { ...services, storage: f.storage, publishingEnabled: async () => true };
    const queued: string[] = [];
    const waits = captureWaitUntil();
    let preupload: Promise<unknown> | undefined;
    let preuploadDone = false;
    await withRequestCache(async () => {
      await schedulePost(f.db, f.owner, draft.id, {
        revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
      }, services);
      const direct = await recall<DirectPublish>('direct-publish');
      assert.ok(direct);
      const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
      assert.ok(known);
      const dispatch = dispatchImmediatePublish({
        method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200,
        queue: { async send(message) { queued.push(message.jobId); } },
        db: f.db, vault: f.vault, config: f.config, storage: f.storage, context: waits.context,
        direct, known, runtimeFor: () => runtime, injected: x.adapter,
        onPreupload: promise => {
          preupload = promise;
          promise.then(() => { preuploadDone = true; });
        },
      });
      try {
        await within(refreshStarted.promise, 500, 'X refresh start');
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(preuploadDone, false);
        refreshGate.resolve(undefined);
        assert.ok(preupload);
        await Promise.all([dispatch, preupload]);
      } finally {
        refreshGate.resolve(undefined);
      }
    });
    assert.deepEqual(queued, []);
    assert.equal(x.refreshes.length, 1);
    assert.equal(x.uploads.length, 0);
    assert.equal(x.tweets.length, 0);
    const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    assert.equal(target.status, 'retrying');
    assert.equal(target.failure, 'provider_unavailable');
    const [job] = await f.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
    assert.equal(job.status, 'pending');
    assert.equal(job.retryCount, 1);
    assert.equal(job.attempts, 1);
    const [stored] = await f.db.select().from(socialAccounts).where(eq(socialAccounts.id, account.account.id));
    assert.equal(stored.status, 'connected');
    assert.equal(stored.refreshClaim, null);
  } finally {
    await f.cleanup();
  }
});

test('X direct publish reauthorizes once on a definitive refresh failure without creating a post', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const asset = await f.addAsset();
    const account = await f.addXAccount({
      externalId: '1', token: 'expiring-access', expiresAt: Date.now() + 1000, refreshToken: 'refresh-token',
    });
    const refreshStarted = deferred();
    const refreshGate = deferred();
    const x = mockX({
      refresh: async () => {
        refreshStarted.resolve(undefined);
        await refreshGate.promise;
        return new Response(null, { status: 401 });
      },
    });
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Definitive refresh failure', mediaIds: [asset.id] });
    const services = { adapters: { x: x.adapter }, config: f.config, vault: f.vault, canNormalize: false };
    const runtime = { ...services, storage: f.storage, publishingEnabled: async () => true };
    const queued: string[] = [];
    const waits = captureWaitUntil();
    let preupload: Promise<unknown> | undefined;
    let preuploadDone = false;
    await withRequestCache(async () => {
      await schedulePost(f.db, f.owner, draft.id, {
        revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
      }, services);
      const direct = await recall<DirectPublish>('direct-publish');
      assert.ok(direct);
      const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
      assert.ok(known);
      const dispatch = dispatchImmediatePublish({
        method: 'POST', path: '/api/v1/workspaces/7f1c/posts/9d2e/publish', status: 200,
        queue: { async send(message) { queued.push(message.jobId); } },
        db: f.db, vault: f.vault, config: f.config, storage: f.storage, context: waits.context,
        direct, known, runtimeFor: () => runtime, injected: x.adapter,
        onPreupload: promise => {
          preupload = promise;
          promise.then(() => { preuploadDone = true; });
        },
      });
      try {
        await within(refreshStarted.promise, 500, 'X refresh start');
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(preuploadDone, false);
        refreshGate.resolve(undefined);
        assert.ok(preupload);
        await Promise.all([dispatch, preupload]);
      } finally {
        refreshGate.resolve(undefined);
      }
    });
    assert.deepEqual(queued, []);
    assert.equal(x.refreshes.length, 1);
    assert.equal(x.uploads.length, 0);
    assert.equal(x.tweets.length, 0);
    const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    assert.equal(target.status, 'failed');
    assert.equal(target.failure, 'reauthorization_required');
    const [job] = await f.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
    assert.equal(job.status, 'complete');
    const [stored] = await f.db.select().from(socialAccounts).where(eq(socialAccounts.id, account.account.id));
    assert.equal(stored.status, 'reauthorization_required');
    assert.equal(stored.credentials, null);
  } finally {
    await f.cleanup();
  }
});

test('authorize send rechecks permission, account state and credits before creating the post', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const policy = loadCreditPolicy(JSON.stringify({
      version: 'sample', costs: { x: { publish: 4, publishWithLink: 13, reply: 2 }, other: { publish: 7 } },
    }), 'cloud');
    const scenarios = [
      {
        name: 'disconnected', failure: 'reauthorization_required',
        mutate: async (account: { id: string }) => {
          await f.db.update(socialAccounts).set({ status: 'disconnected', credentials: null }).where(eq(socialAccounts.id, account.id));
        },
      },
      {
        name: 'generation', failure: 'reauthorization_required',
        mutate: async (account: { id: string; generation: number }) => {
          await f.db.update(socialAccounts).set({ generation: account.generation + 1 }).where(eq(socialAccounts.id, account.id));
        },
      },
      {
        name: 'credits', failure: 'insufficient_credits',
        mutate: async () => undefined,
      },
      {
        name: 'permission', failure: 'permission_revoked',
        mutate: async () => {
          await f.db.update(organizationMemberships).set({ role: 'member' }).where(eq(organizationMemberships.organizationId, f.organization.id));
        },
      },
    ] as const;
    for (const [index, scenario] of scenarios.entries()) {
      const { account } = await f.addXAccount({ externalId: `${index + 1}`, token: `authorize-send-${index}` });
      const x = mockX();
      const base = x.adapter;
      let prepared = false;
      const adapter = {
        ...base,
        async prepare(input: Parameters<typeof base.prepare>[0]) {
          prepared = true;
          await scenario.mutate(account);
          clearRequestCache();
          return base.prepare(input);
        },
      };
      const runtime = {
        config: { ...f.config, mode: 'cloud' as const, policy }, adapters: { x: adapter }, vault: f.vault, storage: f.storage,
        publishingEnabled: async () => true, canNormalize: false,
      };
      const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: `Authorize send ${scenario.name}`, mediaIds: [] });
      await withRequestCache(() => schedulePost(f.db, f.owner, draft.id, {
        revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.id, includeMedia: true }],
      }, runtime));
      const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
      const [job] = await f.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
      await deliverPublication(f.db, job.id, runtime);
      assert.equal(prepared, true, scenario.name);
      assert.equal(x.tweets.length, 0, scenario.name);
      const [saved] = await f.db.select().from(postTargets).where(eq(postTargets.id, target.id));
      assert.equal(saved.status, 'failed', scenario.name);
      assert.equal(saved.failure, scenario.failure, scenario.name);
      const [savedJob] = await f.db.select().from(scheduledJobs).where(eq(scheduledJobs.id, job.id));
      assert.equal(savedJob.status, 'complete', scenario.name);
    }
  } finally {
    await f.cleanup();
  }
});

test('credit reservations split across buckets with exact balances and serialize concurrent reservations', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const [firstBucket, secondBucket] = await f.db.insert(creditBuckets).values([
      { organizationId: f.organization.id, key: 'first', kind: 'standard', granted: 5, available: 5,
        startsAt: new Date(now - 60000), expiresAt: new Date(now + 3600000) },
      { organizationId: f.organization.id, key: 'second', kind: 'standard', granted: 10, available: 10,
        startsAt: new Date(now - 60000), expiresAt: new Date(now + 7200000) },
    ]).returning();
    const reservationId = crypto.randomUUID();
    assert.equal(await f.db.transaction(tx => reserveCredits(tx, {
      id: reservationId, organizationId: f.organization.id, subjectId: crypto.randomUUID(), operation: 'publish',
      provider: 'x', policy: 'sample', cost: 12,
    })), true);
    const buckets = (await f.db.select().from(creditBuckets)).sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime());
    assert.deepEqual(buckets.map(bucket => ({ key: bucket.key, available: bucket.available })), [
      { key: 'first', available: 0 }, { key: 'second', available: 3 },
    ]);
    const [reservation] = await f.db.select().from(creditReservations).where(eq(creditReservations.id, reservationId));
    assert.deepEqual(reservation.allocations, [
      { bucketId: firstBucket.id, amount: 5 }, { bucketId: secondBucket.id, amount: 7 },
    ]);
    const ledger = (await f.db.select().from(creditLedger))
      .map(row => ({ bucketId: row.bucketId, amount: row.amount, operation: row.operation }))
      .sort((a, b) => a.amount - b.amount);
    assert.deepEqual(ledger, [
      { bucketId: secondBucket.id, amount: -7, operation: `reserve:${reservationId}:${secondBucket.id}` },
      { bucketId: firstBucket.id, amount: -5, operation: `reserve:${reservationId}:${firstBucket.id}` },
    ]);

    await f.db.update(creditBuckets).set({ available: 0 }).where(eq(creditBuckets.organizationId, f.organization.id));
    await f.db.insert(creditBuckets).values([
      { organizationId: f.organization.id, key: 'third', kind: 'standard', granted: 10, available: 10,
        startsAt: new Date(now - 60000), expiresAt: new Date(now + 10800000) },
      { organizationId: f.organization.id, key: 'fourth', kind: 'standard', granted: 10, available: 10,
        startsAt: new Date(now - 60000), expiresAt: new Date(now + 14400000) },
    ]);
    const attempts = [crypto.randomUUID(), crypto.randomUUID()];
    const outcomes = await Promise.all(attempts.map(id => f.db.transaction(tx => reserveCredits(tx, {
      id, organizationId: f.organization.id, subjectId: crypto.randomUUID(), operation: 'publish',
      provider: 'x', policy: 'sample', cost: 12,
    }))));
    assert.equal(outcomes.filter(Boolean).length, 1);
    const winner = outcomes[0] ? attempts[0] : attempts[1];
    const saved = await f.db.select().from(creditReservations);
    const concurrent = saved.filter(row => row.id === attempts[0] || row.id === attempts[1]);
    assert.equal(concurrent.length, 1);
    assert.equal(concurrent[0].id, winner);
    const remaining = (await f.db.select().from(creditBuckets))
      .filter(bucket => bucket.key === 'third' || bucket.key === 'fourth')
      .reduce((total, bucket) => total + bucket.available, 0);
    assert.equal(remaining, 8);
    const concurrentLedger = (await f.db.select().from(creditLedger))
      .filter(row => row.operation.startsWith(`reserve:${winner}:`));
    assert.deepEqual(concurrentLedger.map(row => row.amount).sort((a, b) => a - b), [-10, -2]);
  } finally {
    await f.cleanup();
  }
});

test('two concurrent claims of the same job create one attempt with the next sequence', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const account = await f.addXAccount({ externalId: '1', token: 'claim-token' });
    const started = deferred();
    const gate = deferred();
    const x = mockX({ tweet: () => Response.json({ data: { id: '909' } }, { status: 201 }) });
    const base = x.adapter;
    const adapter = {
      ...base,
      async prepare(input: Parameters<typeof base.prepare>[0]) {
        started.resolve(undefined);
        await gate.promise;
        return base.prepare(input);
      },
    };
    const draft = await createDraft(f.db, f.owner, { workspaceId: f.workspace.id, body: 'Concurrent claim', mediaIds: [] });
    const services = { adapters: { x: adapter }, config: f.config, vault: f.vault, canNormalize: false };
    const runtime = { ...services, storage: f.storage, publishingEnabled: async () => true };
    await withRequestCache(() => schedulePost(f.db, f.owner, draft.id, {
      revision: 1, when: { type: 'now' }, destinations: [{ accountId: account.account.id, includeMedia: true }],
    }, services));
    const [target] = await f.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    const [job] = await f.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
    try {
      const first = deliverPublication(f.db, job.id, runtime);
      const second = deliverPublication(f.db, job.id, runtime);
      await within(started.promise, 500, 'first claim prepare');
      gate.resolve(undefined);
      await Promise.all([first, second]);
    } finally {
      gate.resolve(undefined);
    }
    const attempts = await f.db.select().from(publishAttempts).where(eq(publishAttempts.jobId, job.id));
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].sequence, 1);
    assert.equal(attempts[0].status, 'published');
    const [savedJob] = await f.db.select().from(scheduledJobs).where(eq(scheduledJobs.id, job.id));
    assert.equal(savedJob.attempts, 1);
    const [savedTarget] = await f.db.select().from(postTargets).where(eq(postTargets.id, target.id));
    assert.equal(savedTarget.status, 'published');
    assert.equal(x.tweets.length, 1);
  } finally {
    await f.cleanup();
  }
});

test('preuploadX waits for an in-flight X refresh when media preparation fails', { skip: !database }, async () => {
  const f = await fixture();
  try {
    const asset = await f.addAsset(new Uint8Array(5_000_001));
    const account = await f.addXAccount({
      externalId: '1', token: 'expiring-access', expiresAt: Date.now() + 1000, refreshToken: 'refresh-token',
    });
    const refreshStarted = deferred();
    const refreshGate = deferred();
    const x = mockX({
      refresh: async () => {
        refreshStarted.resolve(undefined);
        await refreshGate.promise;
        return Response.json({
          access_token: 'fresh-access', refresh_token: 'fresh-refresh', expires_in: 3600, scope: xScopes.join(' '),
        });
      },
    });
    const failingStorage: Storage = {
      ...f.storage,
      async get() { throw new Error('fixture media read failed'); },
    };
    const engine = { async fetch() { throw new Error('media engine must not run'); } };
    const originalError = console.error;
    const errors: unknown[][] = [];
    console.error = (...args: unknown[]) => { errors.push(args); };
    let done = false;
    let promise: Promise<unknown> | undefined;
    try {
      promise = preuploadDirectPublish(f.db, f.vault, f.config, failingStorage, engine, {
        accounts: [account.account], media: [asset], jobId,
      }, x.adapter).then(() => { done = true; });
      await within(refreshStarted.promise, 500, 'X refresh start');
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(done, false);
      refreshGate.resolve(undefined);
      await promise;
    } finally {
      console.error = originalError;
      refreshGate.resolve(undefined);
    }
    assert.equal(done, true);
    assert.equal(x.refreshes.length, 1);
    assert.equal(x.uploads.length, 0);
    assert.ok(errors.some(args => args[0] === 'Postset X preupload failed'));
    const [stored] = await f.db.select().from(socialAccounts).where(eq(socialAccounts.id, account.account.id));
    assert.equal(stored.refreshClaim, null);
    assert.equal(stored.status, 'connected');
    assert.ok(stored.credentials);
    const saved = JSON.parse(await f.vault.open(stored.credentials, `social:${f.workspace.id}:x:1`));
    assert.equal(saved.accessToken, 'fresh-access');
    assert.equal(saved.refreshToken, 'fresh-refresh');
  } finally {
    await f.cleanup();
  }
});
