import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { deliverNotificationEmails, deliverPush, listNotifications, queueWeeklySummaries, quiet } from '../packages/application/notifications.ts';
import { defaultNotifications } from '../packages/application/preferences.ts';
import { connect } from '../packages/database/index.ts';
import {
  accountMetrics, emailDeliveries, notifications, organizations, organizationMemberships, postMetrics, posts, postTargets, pushSubscriptions,
  socialAccounts, userPreferences, users, workspaceMemberships, workspaces,
} from '../packages/database/schema.ts';
import { blueskyMetrics, collectMetrics } from '../packages/publishing/metrics.ts';
import { publishEvent } from '../packages/publishing/state.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const fromBase64url = (text: string) => Uint8Array.from(Buffer.from(text, 'base64url'));

test('Notices follow each person’s channels, push is signed and quiet, and weekly summaries and metrics are collected once', { skip: !database }, async () => {
  const name = `postset_notices_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  try {
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    const [owner, supervisor, editor] = await db.insert(users).values(['owner', 'supervisor', 'editor'].map(id => ({
      id, name: id[0].toUpperCase() + id.slice(1), email: `${id}@notices.fixture.invalid`, emailVerified: true,
    }))).returning();
    const [organization] = await db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: owner.id }).returning();
    await db.insert(organizationMemberships).values([
      { userId: owner.id, role: 'admin', organizationId: organization.id },
      { userId: supervisor.id, role: 'member', organizationId: organization.id },
      { userId: editor.id, role: 'member', organizationId: organization.id },
    ]);
    const [workspace] = await db.insert(workspaces).values({ name: 'Studio', slug: 'studio', organizationId: organization.id, timezone: 'UTC', createdBy: owner.id }).returning();
    await db.insert(workspaceMemberships).values([
      { userId: supervisor.id, workspaceId: workspace.id, organizationId: organization.id, role: 'supervisor' },
      { userId: editor.id, workspaceId: workspace.id, organizationId: organization.id, role: 'editor' },
    ]);
    // The supervisor wants push for everything and no email; the owner keeps the defaults.
    await db.insert(userPreferences).values({ userId: supervisor.id, timezone: 'UTC', notifications: {
      ...defaultNotifications, channels: { email: false, push: true },
      quietHours: { enabled: true, from: '22:00', to: '08:00', weekends: false },
    } });

    const [account] = await db.insert(socialAccounts).values({
      workspaceId: workspace.id, organizationId: organization.id, provider: 'bluesky', externalId: 'did:plc:studio', label: 'Studio', status: 'connected', scopes: [], credentials: 'sealed-fixture',
    }).returning();
    const [post] = await db.insert(posts).values({ workspaceId: workspace.id, organizationId: organization.id, createdBy: editor.id, body: 'Launch day is here', status: 'pending_approval' }).returning();
    const [target] = await db.insert(postTargets).values({
      postId: post.id, accountId: account.id, workspaceId: workspace.id, organizationId: organization.id, accountGeneration: 1,
      body: 'Launch day is here', status: 'published', externalId: 'at://did:plc:studio/app.bsky.feed.post/1', publishedAt: new Date(Date.now() - 2 * 86400000),
    }).returning();

    // An approval request reaches the reviewers, not the author, on the channels each one chose.
    await db.transaction(tx => publishEvent(tx, post, 'post.approval_requested', {}));
    const rows = await db.select().from(notifications);
    assert.deepEqual(rows.map(row => row.userId).sort(), ['owner', 'supervisor']);
    const mine = rows.find(row => row.userId === 'supervisor')!;
    const theirs = rows.find(row => row.userId === 'owner')!;
    assert.deepEqual([mine.push, mine.email], ['pending', 'none']);
    assert.deepEqual([theirs.push, theirs.email], ['none', 'pending']);
    assert.match(mine.title, /Editor needs your approval/);
    assert.equal((await listNotifications(db, { ...supervisor, emailVerified: true })).unread, 1);

    // A failed publish tells the author.
    await db.transaction(tx => publishEvent(tx, post, 'post.target.changed', { targetId: target.id, status: 'failed' }));
    assert.equal((await db.select().from(notifications).where(eq(notifications.userId, 'editor')))[0].event, 'publish_failed');

    // Push is an empty, VAPID-signed request; quiet hours skip it.
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const keys = {
      publicKey: Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url'),
      privateKey: (await crypto.subtle.exportKey('jwk', pair.privateKey)).d!,
    };
    await db.insert(pushSubscriptions).values({ userId: supervisor.id, endpoint: 'https://fcm.googleapis.com/fcm/send/fixture' });
    const pushes: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const send = (async (input: string, init: RequestInit) => {
      pushes.push({ url: input, headers: init.headers as Record<string, string>, body: init.body });
      return new Response(null, { status: 201 });
    }) as typeof fetch;
    await deliverPush(db, keys, 'https://postset.fixture.invalid', send, new Date('2026-12-07T23:00:00Z'));
    assert.equal(pushes.length, 0);
    assert.equal((await db.select().from(notifications).where(eq(notifications.id, mine.id)))[0].push, 'skipped');
    await db.update(notifications).set({ push: 'pending' }).where(eq(notifications.id, mine.id));
    await deliverPush(db, keys, 'https://postset.fixture.invalid', send, new Date('2026-12-07T10:00:00Z'));
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].body, undefined);
    const [, token] = /^vapid t=([^,]+), k=(.+)$/.exec(pushes[0].headers.Authorization)!;
    const [header, claims, signature] = token.split('.');
    assert.equal(JSON.parse(Buffer.from(claims, 'base64url').toString()).aud, 'https://fcm.googleapis.com');
    assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, fromBase64url(signature), new TextEncoder().encode(`${header}.${claims}`)));
    assert.equal(quiet({ enabled: true, from: '09:00', to: '17:00', weekends: true }, 'UTC', new Date('2026-12-05T12:00:00Z')), true);

    // Notice emails are queued once each.
    const vault = await createVault(randomToken());
    assert.equal(await deliverNotificationEmails(db, vault, 'https://postset.fixture.invalid', true), 2);
    assert.equal(await deliverNotificationEmails(db, vault, 'https://postset.fixture.invalid', true), 0);
    assert.deepEqual((await db.select().from(emailDeliveries)).map(row => row.template), ['notice', 'notice']);

    // Metrics come from Bluesky’s public AppView, once per visit window.
    const calls: string[] = [];
    const appView = (async (input: string) => {
      calls.push(input);
      return Response.json(input.includes('getProfile') ? { followersCount: 1200 }
        : { posts: [{ uri: 'at://did:plc:studio/app.bsky.feed.post/1', likeCount: 10, repostCount: 2, replyCount: 3, quoteCount: 1 }] });
    }) as typeof fetch;
    const services = { adapters: {}, config: { social: {} }, vault } as unknown as Parameters<typeof collectMetrics>[1];
    assert.equal(await collectMetrics(db, services, { bluesky: blueskyMetrics(appView) }), 1);
    assert.equal(await collectMetrics(db, services, { bluesky: blueskyMetrics(appView) }), 0);
    assert.equal(calls.length, 2);
    assert.equal((await db.select().from(accountMetrics))[0].followers, 1200);
    assert.deepEqual((await db.select().from(postMetrics)).map(row => [row.impressions, row.engagements]), [[0, 16]]);

    // Monday morning queues one weekly summary per person who keeps it on (the owner, by default), and only once.
    const monday = new Date('2026-12-07T09:00:00Z');
    assert.equal(await queueWeeklySummaries(db, vault, 'https://postset.fixture.invalid', true, new Date('2026-12-06T09:00:00Z')), 0);
    assert.equal(await queueWeeklySummaries(db, vault, 'https://postset.fixture.invalid', true, monday), 2);
    assert.equal(await queueWeeklySummaries(db, vault, 'https://postset.fixture.invalid', true, monday), 0);
    const weekly = (await db.select().from(emailDeliveries)).filter(row => row.template === 'weekly');
    assert.deepEqual(weekly.map(row => row.recipient).sort(), ['editor@notices.fixture.invalid', 'owner@notices.fixture.invalid']);
  } finally {
    await close();
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
  }
});
