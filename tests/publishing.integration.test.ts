import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createVault } from '../packages/auth/secrets.ts';
import { createDraft } from '../packages/application/drafts.ts';
import { setWorkspaceArchived } from '../packages/application/identity.ts';
import { beginConnection, finishConnection, listAccounts } from '../packages/application/social.ts';
import { connect } from '../packages/database/index.ts';
import {
  mediaAssets, organizations, organizationMemberships, outboxEvents, postMedia, posts, postTargets, publishAttempts, scheduledJobs,
  socialAccounts, users, workspaceMemberships, workspaces,
} from '../packages/database/schema.ts';
import { nodeQueue } from '../packages/queues/node.ts';
import { cancelScheduledPost, publicationList, reschedulePost, reviewPost, schedulePost, scheduledInstant } from '../packages/publishing/schedule.ts';
import { deliverPublication, dispatchImmediate, dispatchPublishing, recoverPublishing } from '../packages/publishing/worker.ts';
import { xAdapter } from '../packages/social/x.ts';

const fixtureUrl = process.env.POSTSET_TEST_DATABASE_URL;
const storage = {
  async put() {}, async delete() {}, async get() { return null; },
};
const immediate = { type: 'now' as const };

test('workspace time rejects both a DST gap and an ambiguous local time', () => {
  assert.throws(() => scheduledInstant('2026-03-29T02:30', 'Europe/Berlin'));
  assert.throws(() => scheduledInstant('2026-10-25T02:30', 'Europe/Berlin'));
  assert.equal(scheduledInstant('2026-11-07T08:30', 'Europe/Berlin').toISOString(), '2026-11-07T07:30:00.000Z');
});

test('workspace approval, OAuth PKCE, durable queue retry, cancellation and uncertain outcomes', { skip: !fixtureUrl }, async t => {
  const name = `postset_publish_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(fixtureUrl!, { max: 1 });
  const url = new URL(fixtureUrl!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  let connection = connect(url.href, 5);
  let stop: (() => Promise<void>) | undefined;

  try {
    await migrate(connection.db, { migrationsFolder: 'packages/database/migrations' });
    const [owner, editor] = await connection.db.insert(users).values([
      { id: 'owner', name: 'Owner', email: 'owner@fixture.invalid', emailVerified: true },
      { id: 'editor', name: 'Editor', email: 'editor@fixture.invalid', emailVerified: true },
    ]).returning();
    const [organization] = await connection.db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: owner.id }).returning();
    await connection.db.insert(organizationMemberships).values([
      { organizationId: organization.id, role: 'admin', userId: owner.id },
      { organizationId: organization.id, role: 'member', userId: editor.id },
    ]);
    const [workspace] = await connection.db.insert(workspaces).values({
      organizationId: organization.id, name: 'Berlin', slug: 'berlin', timezone: 'Europe/Berlin', createdBy: owner.id, requiresApproval: true,
    }).returning();
    const vault = await createVault(Buffer.alloc(32, 90).toString('base64url'));
    const times = new Map<string, number>();
    const challenges = new Map<string, string>();
    const adapter = xAdapter(async (input, init) => {
      const endpoint = new URL(String(input));
      assert.equal(endpoint.origin, 'https://api.x.com');
      const token = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
      if (endpoint.pathname.endsWith('/oauth2/token')) {
        const body = init?.body as URLSearchParams;
        const code = body.get('code')!;
        assert.ok(body.get('code_verifier'));
        assert.equal(body.get('redirect_uri'), 'https://postset.fixture.invalid/api/v1/social/callback/x');
        const hashed = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.get('code_verifier')!))).toString('base64url');
        assert.equal(challenges.get(code), hashed);
        return Response.json({ access_token: code, refresh_token: 'fixture-refresh', expires_in: 3600, scope: 'tweet.read tweet.write users.read offline.access' });
      }
      if (endpoint.pathname.endsWith('/users/me')) return Response.json({
        data: { id: token === 'first' ? '1' : '2', name: token, username: token },
      });
      assert.equal(endpoint.pathname, '/2/tweets');
      const body = JSON.parse(String(init?.body)) as { text: string };
      assert.ok(body.text);
      const visits = (times.get(token) ?? 0) + 1;
      times.set(token, visits);
      if (token === 'second') return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
      return Response.json({ data: { id: '192' } }, { status: 201 });
    });
    const service = { vault, adapters: { x: adapter }, config: { appUrl: 'https://postset.fixture.invalid', social: { x: { id: 'fixture', secret: 'fixture-secret' } } } };
    const runtime = { ...service, storage, publishingEnabled: async () => true };
    const connected = [];
    for (const code of ['first', 'second']) {
      const redirect = new URL(await beginConnection(connection.db, owner, workspace.id, 'x', service));
      assert.equal(redirect.searchParams.get('code_challenge_method'), 'S256');
      challenges.set(code, redirect.searchParams.get('code_challenge')!);
      const state = redirect.searchParams.get('state')!;
      const selected = await finishConnection(connection.db, owner, 'x', state, code, service);
      assert.ok(selected.accountId);
      connected.push(selected.accountId);
      await assert.rejects(finishConnection(connection.db, owner, 'x', state, code, service), /already been used/);
    }
    const [a, b] = connected;
    await connection.db.insert(workspaceMemberships).values({
      workspaceId: workspace.id, organizationId: organization.id, userId: editor.id, role: 'editor', accountScope: [a],
    });
    assert.deepEqual((await listAccounts(connection.db, editor, workspace.id, service)).accounts.map(account => account.id), [a]);
    const editorDraft = await createDraft(connection.db, editor, { workspaceId: workspace.id, body: 'Editor post', mediaIds: [] });
    const destinations = [a, b].map(accountId => ({ accountId, includeMedia: true }));
    await assert.rejects(schedulePost(connection.db, editor, editorDraft.id, {
      revision: 1, when: immediate, destinations,
    }, service), /access to every destination/);
    const requested = await schedulePost(connection.db, editor, editorDraft.id, {
      revision: 1, when: immediate, destinations: [destinations[0]],
    }, service);
    assert.equal(requested.status, 'pending_approval');
    assert.equal((await dispatchPublishing(connection.db, async () => assert.fail('approval needed'))).sent, 0);
    await assert.rejects(reviewPost(connection.db, editor, editorDraft.id, { decision: 'approve' }, service), /Permission denied/);
    await reviewPost(connection.db, owner, editorDraft.id, { decision: 'approve' }, service);
    await cancelScheduledPost(connection.db, owner, editorDraft.id);
    assert.equal((await dispatchPublishing(connection.db, async () => assert.fail('canceled'))).sent, 0);

    const mainDraft = await createDraft(connection.db, owner, { workspaceId: workspace.id, body: 'Scheduled from PostgreSQL', mediaIds: [] });
    await schedulePost(connection.db, owner, mainDraft.id, { revision: 1, when: immediate, destinations }, service);
    await connection.close();
    connection = connect(url.href, 5);
    const queue = await nodeQueue(url.href, connection.db, runtime);
    stop = queue.close;
    assert.equal((await queue.dispatch()).sent, 2);
    async function until(predicate: () => Promise<boolean>) {
      for (let tries = 0; tries < 60; tries++) {
        if (await predicate()) return;
        await setTimeout(200);
      }
      assert.fail('Queued publication did not settle');
    }
    const mainTargets = () => connection.db.select().from(postTargets).where(eq(postTargets.postId, mainDraft.id));
    await until(async () => (await mainTargets()).every(row => ['published', 'retrying'].includes(row.status)));
    assert.deepEqual((await mainTargets()).map(row => row.status).sort(), ['published', 'retrying']);
    assert.equal(times.get('first'), 1);
    const [reconnecting] = await connection.db.select().from(socialAccounts).where(eq(socialAccounts.id, b));
    assert.equal(reconnecting.status, 'connected');
    const failing = (await mainTargets()).find(target => target.accountId === b)!;
    const [job] = await connection.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, failing.id));
    // Repeated recoverable failure reaches the cap without touching the successful destination.
    await connection.db.update(scheduledJobs).set({ dueAt: new Date(0), retryCount: 5 }).where(eq(scheduledJobs.id, job.id));
    await queue.dispatch();
    await until(async () => (await mainTargets()).some(row => row.status === 'failed'));
    const [saved] = await connection.db.select().from(posts).where(eq(posts.id, mainDraft.id));
    assert.equal(saved.status, 'partially_published');
    assert.equal(times.get('first'), 1);
    assert.equal(times.get('second'), 2);
    await stop();
    stop = undefined;

    const crashed = await createDraft(connection.db, owner, { workspaceId: workspace.id, body: 'Unknown result', mediaIds: [] });
    await schedulePost(connection.db, owner, crashed.id, { revision: 1, when: immediate, destinations: [destinations[0]] }, service);
    const [target] = await connection.db.select().from(postTargets).where(eq(postTargets.postId, crashed.id));
    const [crash] = await connection.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
    const lease = crypto.randomUUID();
    await connection.db.update(scheduledJobs).set({ status: 'running', lease, leaseUntil: new Date(0), attempts: 1 }).where(eq(scheduledJobs.id, crash.id));
    await connection.db.insert(publishAttempts).values({ id: lease, jobId: crash.id, sequence: 1, status: 'request_sent' });
    await recoverPublishing(connection.db);
    await deliverPublication(connection.db, crash.id, runtime);
    assert.equal(times.get('first'), 1);
    assert.equal((await publicationList(connection.db, owner, vault)).posts.find(post => post.id === crashed.id)?.status, 'outcome_unknown');

    const late = await createDraft(connection.db, owner, { workspaceId: workspace.id, body: 'Cancel while preparing', mediaIds: [] });
    await schedulePost(connection.db, owner, late.id, { revision: 1, when: immediate, destinations: [destinations[0]] }, service);
    const moved = await reschedulePost(connection.db, owner, late.id, '2099-11-07T08:30');
    assert.equal(moved.scheduledAt.toISOString(), '2099-11-07T07:30:00.000Z');
    const [lateTarget] = await connection.db.select().from(postTargets).where(eq(postTargets.postId, late.id));
    const [lateJob] = await connection.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, lateTarget.id));
    assert.equal(lateJob.dueAt.toISOString(), moved.scheduledAt.toISOString());
    const preparing = crypto.randomUUID();
    await connection.db.transaction(async tx => {
      await tx.update(postTargets).set({ status: 'publishing' }).where(eq(postTargets.id, lateTarget.id));
      await tx.update(scheduledJobs).set({ status: 'running', lease: preparing, leaseUntil: new Date(Date.now() + 30000), attempts: 1 })
        .where(eq(scheduledJobs.id, lateJob.id));
      await tx.insert(publishAttempts).values({ id: preparing, jobId: lateJob.id, sequence: 1, status: 'started' });
    });
    assert.equal((await cancelScheduledPost(connection.db, owner, late.id)).status, 'canceled');
    await deliverPublication(connection.db, lateJob.id, runtime);
    assert.equal(times.get('first'), 1);
    assert.equal((await connection.db.select().from(scheduledJobs).where(eq(scheduledJobs.id, lateJob.id)))[0].status, 'canceled');

    await t.test('a slow send renews the lease and settles its recovered attempt exactly once', async () => {
      const draft = await createDraft(connection.db, owner, { workspaceId: workspace.id, body: 'Slow provider', mediaIds: [] });
      await schedulePost(connection.db, owner, draft.id, { revision: 1, when: immediate, destinations: [destinations[0]] }, service);
      const [target] = await connection.db.select().from(postTargets).where(eq(postTargets.postId, draft.id));
      const [job] = await connection.db.select().from(scheduledJobs).where(eq(scheduledJobs.targetId, target.id));
      const nearExpiry = new Date(Date.now() + 30000);
      let sends = 0;
      let renewed = false;
      const slow = { ...adapter, async prepare() {
        await connection.db.update(scheduledJobs).set({ leaseUntil: nearExpiry }).where(eq(scheduledJobs.id, job.id));
        return { async request() {
          sends++;
          const [sending] = await connection.db.select().from(scheduledJobs).where(eq(scheduledJobs.id, job.id));
          renewed = sending.leaseUntil! > nearExpiry;
          await recoverPublishing(connection.db, sending.leaseUntil!);
          const [recovered] = await connection.db.select().from(postTargets).where(eq(postTargets.id, target.id));
          assert.equal(recovered.status, 'outcome_unknown');
          return { kind: 'published' as const, externalId: 'late-success' };
        } };
      } };
      const slowRuntime = { ...runtime, adapters: { x: slow } };
      await deliverPublication(connection.db, job.id, slowRuntime);
      await deliverPublication(connection.db, job.id, slowRuntime);
      const [saved] = await connection.db.select().from(postTargets).where(eq(postTargets.id, target.id));
      const attempts = await connection.db.select().from(publishAttempts).where(eq(publishAttempts.jobId, job.id));
      assert.deepEqual({ renewed, sends, status: saved.status, id: saved.externalId, attempts: attempts.map(row => row.status) },
        { renewed: true, sends: 1, status: 'published', id: 'late-success', attempts: ['published'] });
    });

    const future = await createDraft(connection.db, owner, { workspaceId: workspace.id, body: 'Archive this', mediaIds: [] });
    await schedulePost(connection.db, owner, future.id, { revision: 1, when: immediate, destinations: [destinations[0]] }, service);
    await setWorkspaceArchived(connection.db, owner, workspace.id, true);
    await setWorkspaceArchived(connection.db, owner, workspace.id, false);
    assert.equal((await dispatchPublishing(connection.db, async () => assert.fail('must review archived jobs'))).sent, 0);
    assert.ok((await connection.db.select().from(outboxEvents).where(eq(outboxEvents.subjectId, mainDraft.id))).length >= 5);
  } finally {
    await stop?.();
    await connection.close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});

test('publishing now is dispatched to the queue once and not again by the next dispatch', { skip: !fixtureUrl }, async () => {
  const name = `postset_dispatch_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(fixtureUrl!, { max: 1 });
  const url = new URL(fixtureUrl!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const connection = connect(url.href, 5);

  try {
    await migrate(connection.db, { migrationsFolder: 'packages/database/migrations' });
    const [owner] = await connection.db.insert(users).values({ id: 'owner', name: 'Owner', email: 'owner@fixture.invalid', emailVerified: true }).returning();
    const [organization] = await connection.db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: owner.id }).returning();
    await connection.db.insert(organizationMemberships).values({ organizationId: organization.id, role: 'admin', userId: owner.id });
    const [workspace] = await connection.db.insert(workspaces).values({
      organizationId: organization.id, name: 'Berlin', slug: 'berlin', timezone: 'Europe/Berlin', createdBy: owner.id,
    }).returning();
    const vault = await createVault(Buffer.alloc(32, 91).toString('base64url'));
    const adapter = xAdapter(async (input, init) => {
      const endpoint = new URL(String(input));
      if (endpoint.pathname.endsWith('/oauth2/token')) {
        const body = init?.body as URLSearchParams;
        return Response.json({ access_token: body.get('code'), refresh_token: 'fixture-refresh', expires_in: 3600, scope: 'tweet.read tweet.write users.read offline.access' });
      }
      if (endpoint.pathname.endsWith('/users/me')) return Response.json({ data: { id: '1', name: 'first', username: 'first' } });
      return Response.json({ data: { id: '192' } }, { status: 201 });
    });
    const service = { vault, adapters: { x: adapter }, config: { appUrl: 'https://postset.fixture.invalid', social: { x: { id: 'fixture', secret: 'fixture-secret' } } } };
    const redirect = new URL(await beginConnection(connection.db, owner, workspace.id, 'x', service));
    const selected = await finishConnection(connection.db, owner, 'x', redirect.searchParams.get('state')!, 'first', service);
    assert.ok(selected.accountId);

    const draft = await createDraft(connection.db, owner, { workspaceId: workspace.id, body: 'Post right away', mediaIds: [] });
    await schedulePost(connection.db, owner, draft.id, {
      revision: 1, when: immediate, destinations: [{ accountId: selected.accountId, includeMedia: true }],
    }, service);
    const [job] = await connection.db.select().from(scheduledJobs);
    const sent: string[] = [];
    const send = async (jobId: string) => { sent.push(jobId); };
    assert.equal((await dispatchPublishing(connection.db, send)).sent, 1);
    assert.deepEqual(sent, [job.id]);
    assert.equal((await dispatchPublishing(connection.db, send)).sent, 0);
    assert.deepEqual(sent, [job.id]);
  } finally {
    await connection.close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});

test('immediate posts deliver directly, repeat dispatches do nothing, and video goes to the queue', { skip: !fixtureUrl }, async () => {
  const name = `postset_direct_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(fixtureUrl!, { max: 1 });
  const url = new URL(fixtureUrl!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const connection = connect(url.href, 5);

  try {
    await migrate(connection.db, { migrationsFolder: 'packages/database/migrations' });
    const [owner] = await connection.db.insert(users).values({ id: 'owner', name: 'Owner', email: 'owner@fixture.invalid', emailVerified: true }).returning();
    const [organization] = await connection.db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: owner.id }).returning();
    await connection.db.insert(organizationMemberships).values({ organizationId: organization.id, role: 'admin', userId: owner.id });
    const [workspace] = await connection.db.insert(workspaces).values({
      organizationId: organization.id, name: 'Berlin', slug: 'berlin', timezone: 'Europe/Berlin', createdBy: owner.id,
    }).returning();
    const vault = await createVault(Buffer.alloc(32, 92).toString('base64url'));
    const adapter = xAdapter(async (input, init) => {
      const endpoint = new URL(String(input));
      if (endpoint.pathname.endsWith('/oauth2/token')) {
        const body = init?.body as URLSearchParams;
        return Response.json({ access_token: body.get('code'), refresh_token: 'fixture-refresh', expires_in: 3600, scope: 'tweet.read tweet.write users.read offline.access' });
      }
      if (endpoint.pathname.endsWith('/users/me')) return Response.json({ data: { id: '1', name: 'first', username: 'first' } });
      return Response.json({ data: { id: '192' } }, { status: 201 });
    });
    const service = { vault, adapters: { x: adapter }, config: { appUrl: 'https://postset.fixture.invalid', social: { x: { id: 'fixture', secret: 'fixture-secret' } } } };
    const runtime = { ...service, storage, publishingEnabled: async () => true };
    const redirect = new URL(await beginConnection(connection.db, owner, workspace.id, 'x', service));
    const selected = await finishConnection(connection.db, owner, 'x', redirect.searchParams.get('state')!, 'first', service);
    assert.ok(selected.accountId);
    const sent: string[] = [];
    const send = async (jobId: string) => { sent.push(jobId); };
    const destinations = [{ accountId: selected.accountId, includeMedia: true }];

    const text = await createDraft(connection.db, owner, { workspaceId: workspace.id, body: 'Post right away', mediaIds: [] });
    await schedulePost(connection.db, owner, text.id, { revision: 1, when: immediate, destinations }, service);
    const claimed: string[] = [];
    assert.deepEqual(await dispatchImmediate(connection.db, () => runtime, send, async () => { claimed.push('after claim'); }), { direct: 1, queued: 0 });
    assert.deepEqual(claimed, ['after claim']);
    assert.deepEqual(sent, []);
    const [published] = await connection.db.select().from(postTargets);
    assert.equal(published.status, 'published');

    assert.deepEqual(await dispatchImmediate(connection.db, () => runtime, send), { direct: 0, queued: 0 });
    assert.deepEqual(sent, []);

    const [clip] = await connection.db.insert(mediaAssets).values({
      workspaceId: workspace.id, organizationId: organization.id, createdBy: owner.id, size: 4, filename: 'clip.mp4',
      mimeType: 'video/mp4', sha256: 'b'.repeat(64), status: 'ready', expiresAt: new Date(),
    }).returning();
    // X rejects video when scheduling, so the clip is attached directly to exercise only the dispatch routing.
    const video = await createDraft(connection.db, owner, { workspaceId: workspace.id, body: 'With a video', mediaIds: [] });
    await schedulePost(connection.db, owner, video.id, { revision: 1, when: immediate, destinations }, service);
    await connection.db.insert(postMedia).values({
      postId: video.id, workspaceId: workspace.id, organizationId: organization.id, mediaId: clip.id, position: 0,
    });
    const [queuedJob] = await connection.db.select({ id: scheduledJobs.id }).from(scheduledJobs)
      .innerJoin(postTargets, eq(postTargets.id, scheduledJobs.targetId)).where(eq(postTargets.postId, video.id));
    assert.deepEqual(await dispatchImmediate(connection.db, () => runtime, send), { direct: 0, queued: 1 });
    assert.deepEqual(sent, [queuedJob.id]);
    const [waiting] = await connection.db.select().from(postTargets).where(eq(postTargets.postId, video.id));
    assert.equal(waiting.status, 'scheduled');
  } finally {
    await connection.close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
