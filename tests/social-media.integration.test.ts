import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { beginConnection, connectDiscovered, finishConnection, listDiscovered } from '../packages/application/social.ts';
import { createDraft } from '../packages/application/drafts.ts';
import { objectKey } from '../packages/application/media.ts';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { connect } from '../packages/database/index.ts';
import { mediaAssets, mediaVariants, organizations, organizationMemberships, postTargets, publishAttempts, scheduledJobs, users, workspaces } from '../packages/database/schema.ts';
import { mediaForDestination } from '../packages/media/normalize.ts';
import { providerMediaUrl, readProviderMedia } from '../packages/media/provider-link.ts';
import { reconcileTarget, schedulePost } from '../packages/publishing/schedule.ts';
import { checkProviderPublications, deliverPublication } from '../packages/publishing/worker.ts';
import { metaAdapter } from '../packages/social/meta.ts';
import { tiktokAdapter } from '../packages/social/tiktok.ts';
import type { Storage } from '../packages/storage/index.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;

test('provider discovery selection, scoped media link, and deterministic normalization use real PostgreSQL', { skip: !database }, async () => {
  const name = `postset_discovery_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  try {
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    const [owner, outsider] = await db.insert(users).values(['owner', 'outsider'].map(id => ({
      id, name: id, email: `${id}@discovery.fixture.invalid`, emailVerified: true,
    }))).returning();
    const [org, other] = await db.insert(organizations).values([owner, outsider].map(user => ({ name: user.name, slug: user.name, createdBy: user.id }))).returning();
    await db.insert(organizationMemberships).values([
      { userId: owner.id, organizationId: org.id, role: 'admin' }, { userId: outsider.id, organizationId: other.id, role: 'admin' },
    ]);
    const [space] = await db.insert(workspaces).values({ name: 'Newsroom', slug: 'newsroom', timezone: 'UTC', createdBy: owner.id, organizationId: org.id }).returning();
    const now = Math.floor(Date.now() / 1000);
    const adapter = metaAdapter('facebook', async input => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://graph.facebook.com');
      if (url.pathname.endsWith('/oauth/access_token')) return Response.json({
        access_token: url.searchParams.has('fb_exchange_token') ? 'user-long' : 'user-short',
      });
      if (url.pathname.endsWith('/debug_token')) return Response.json({ data: {
        is_valid: true, expires_at: now + 3600, scopes: ['pages_show_list','pages_manage_posts'],
        ...(url.searchParams.get('input_token') === 'forbidden' ? { granular_scopes: [{ scope: 'pages_manage_posts', target_ids: ['129'] }] } : {}),
      } });
      assert.equal(url.pathname, '/v27.0/me/accounts');
      return Response.json({ data: [
        { id: '98', name: 'Newsroom Page', tasks: ['CREATE_CONTENT'], access_token: 'provider-page-token' },
        { id: '99', name: 'Outside grant', tasks: ['MANAGE'], access_token: 'forbidden' },
        { id: '100', name: 'Read only', tasks: ['ANALYZE'], access_token: 'read-only' },
      ] });
    });
    const vault = await createVault(randomToken());
    const config = { appUrl: 'https://app.fixture.invalid', social: { facebook: { id: 'fixture', secret: 'fixture' } } };
    const services = { vault, config, adapters: { facebook: adapter } };
    const auth = new URL(await beginConnection(db, owner, space.id, 'facebook', services));
    const discovery = await finishConnection(db, owner, 'facebook', auth.searchParams.get('state')!, 'one-use', services);
    assert.ok(discovery.discoveryId);
    const visible = await listDiscovered(db, owner, space.id, discovery.discoveryId, services);
    assert.deepEqual(visible.accounts.map(item => item.externalId), ['98']);
    assert.ok(!JSON.stringify(visible).includes('provider-page-token'));
    await assert.rejects(listDiscovered(db, outsider, space.id, discovery.discoveryId, services), /not found/);
    await assert.rejects(connectDiscovered(db, owner, space.id, discovery.discoveryId, ['99'], services), /Select accounts/);
    const { accounts: [accountId] } = await connectDiscovered(db, owner, space.id, discovery.discoveryId, ['98'], services);
    await assert.rejects(connectDiscovered(db, owner, space.id, discovery.discoveryId, ['98'], services), /expired/);

    const data = new Uint8Array(5_000_004);
    data.set([255, 216, 255, 217]);
    const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', data)).toString('hex');
    const [asset] = await db.insert(mediaAssets).values({ workspaceId: space.id, organizationId: org.id, createdBy: owner.id,
      size: data.length, filename: 'original.jpg', mimeType: 'image/jpeg', sha256, status: 'ready', expiresAt: new Date(),
    }).returning();
    const contents = new Map([[objectKey(asset), data]]);
    const storage: Storage = {
      async get(key) {
        const value = contents.get(key);
        return value ? { size: value.length, stream: new Response(value).body! } : null;
      },
      async put(key, bytes) { contents.set(key, bytes); },
      async delete(key) { contents.delete(key); },
    };
    let conversions = 0;
    const engine = { async fetch(request: Request) {
      assert.equal(new URL(request.url).pathname, '/jpeg-x-v1');
      assert.equal((await request.arrayBuffer()).byteLength, data.length);
      conversions++;
      return new Response(new Uint8Array([255, 216, 255, 217]), { headers: { 'content-type': 'image/jpeg' } });
    } };
    const [prepared] = await mediaForDestination(db, storage, 'x', [asset], engine);
    const [cached] = await mediaForDestination(db, storage, 'x', [asset], engine);
    assert.equal((await db.select().from(mediaVariants)).length, 1);
    assert.equal(conversions, 1);
    assert.deepEqual(await prepared.read(), await cached.read());
    assert.equal((await mediaForDestination(db, storage, 'facebook', [asset], engine))[0].size, data.length);

    const draft = await createDraft(db, owner, { workspaceId: space.id, body: 'Publish an approved announcement', mediaIds: [asset.id] });
    await schedulePost(db, owner, draft.id, { revision: 1, when: { type: 'now' }, destinations: [{ accountId, includeMedia: true }] }, services);
    const [target] = await db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
    const lease = crypto.randomUUID();
    const [job] = await db.update(scheduledJobs).set({ status: 'running', lease, leaseUntil: new Date(Date.now() + 120000), attempts: 1 })
      .where(eq(scheduledJobs.targetId, target.id)).returning();
    await db.insert(publishAttempts).values({ id: lease, jobId: job.id, sequence: 1, status: 'started' });
    const link = await providerMediaUrl(config.appUrl, vault, target.id, asset.id, lease);
    const signed = new URL(link).pathname.split('/').at(-1)!;
    const received = await readProviderMedia(db, vault, storage, signed);
    assert.equal(received?.size, data.length);
    await received?.stream.cancel();
    assert.equal(await readProviderMedia(db, vault, storage, signed.slice(2)), null);
    await db.update(scheduledJobs).set({ status: 'complete', lease: null, leaseUntil: null }).where(eq(scheduledJobs.targetId, target.id));
    assert.equal(await readProviderMedia(db, vault, storage, signed), null);

    let remoteVideo = '';
    let remoteStatus = 'SEND_TO_USER_INBOX';
    let uploads = 0;
    const tiktok = tiktokAdapter(async (input, init) => {
      const { origin, pathname } = new URL(String(input));
      assert.equal(origin, 'https://open.tiktokapis.com');
      switch (pathname) {
        case '/v2/oauth/token/':
          return Response.json({ access_token: 'fixture-creator', expires_in: 3600, scope: 'user.info.basic,video.upload' });
        case '/v2/user/info/':
          return Response.json({ data: { user: { open_id: 'creator-id', display_name: 'Creator' } }, error: { code: 'ok' } });
        case '/v2/post/publish/inbox/video/init/': {
          const submitted = JSON.parse(String(init?.body));
          assert.equal(submitted.post_info, undefined);
          assert.equal(submitted.source_info.source, 'PULL_FROM_URL');
          remoteVideo = new URL(submitted.source_info.video_url).pathname.split('/').at(-1)!;
          uploads++;
          return Response.json({ data: { publish_id: 'v_inbox~123' }, error: { code: 'ok' } });
        }
        case '/v2/post/publish/status/fetch/':
          assert.equal(JSON.parse(String(init?.body)).publish_id, 'v_inbox~123');
          return Response.json({ data: { status: remoteStatus }, error: { code: 'ok' } });
        default: throw new Error('Unrecognized provider request');
      }
    });
    const integration = { vault, adapters: { tiktok }, config: { appUrl: config.appUrl,
      social: { tiktok: { id: 'key', secret: 'secret', tiktok: { direct: false, upload: true, audited: false } } },
    } };
    const authorize = new URL(await beginConnection(db, owner, space.id, 'tiktok', integration));
    assert.equal(authorize.searchParams.get('scope'), 'user.info.basic,video.upload');
    const creator = await finishConnection(db, owner, 'tiktok', authorize.searchParams.get('state')!, 'one-use', integration);
    const [video] = await db.insert(mediaAssets).values({ workspaceId: space.id, organizationId: org.id, createdBy: owner.id,
      size: data.length, filename: 'video.mp4', mimeType: 'video/mp4', sha256: 'a'.repeat(64), status: 'ready', expiresAt: new Date(),
    }).returning();
    contents.set(objectKey(video), data);
    const clip = await createDraft(db, owner, { workspaceId: space.id, body: 'Video from our workspace', mediaIds: [video.id] });
    assert.ok(creator.accountId);
    await schedulePost(db, owner, clip.id, { revision: 1, when: { type: 'now' }, destinations: [{
      accountId: creator.accountId, includeMedia: true, tiktok: { mode: 'draft', consent: true },
    }] }, integration);
    const [upload] = await db.select({ id: scheduledJobs.id, targetId: scheduledJobs.targetId }).from(scheduledJobs)
      .innerJoin(postTargets, eq(postTargets.id, scheduledJobs.targetId)).where(eq(postTargets.postId, clip.id));
    const runtime = { ...integration, publishingEnabled: async () => true, storage };
    await deliverPublication(db, upload.id, runtime);
    await deliverPublication(db, upload.id, runtime);
    const [transferred] = await db.select().from(postTargets).where(eq(postTargets.id, upload.targetId));
    assert.equal(transferred.failure, 'provider_processing');
    assert.equal(uploads, 1);
    const downloadable = await readProviderMedia(db, vault, storage, remoteVideo);
    assert.equal(downloadable?.mimeType, 'video/mp4');
    await downloadable?.stream.cancel();
    const firstCheck = new Date(Date.now() + 60000);
    await checkProviderPublications(db, runtime, firstCheck);
    assert.equal((await db.select().from(postTargets).where(eq(postTargets.id, upload.targetId)))[0].failure, 'provider_inbox_delivered');
    await assert.rejects(reconcileTarget(db, owner, clip.id, upload.targetId, { outcome: 'absent', reason: 'Too early to confirm' }), /uncertain outcome/);
    remoteStatus = 'PUBLISH_COMPLETE';
    await checkProviderPublications(db, runtime, new Date(firstCheck.getTime() + 6 * 60000));
    assert.equal((await db.select().from(postTargets).where(eq(postTargets.id, upload.targetId)))[0].status, 'published');
    assert.equal(await readProviderMedia(db, vault, storage, remoteVideo), null);
  } finally {
    await close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
