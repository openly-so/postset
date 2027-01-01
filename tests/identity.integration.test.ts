import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { asc, eq } from 'drizzle-orm';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { pruneIdempotencyRequests } from '../packages/application/idempotency.ts';
import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { createVault, randomToken, tokenHash, validateVault } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { localStorage } from '../packages/storage/local.ts';
import { connect } from '../packages/database/index.ts';
import { emailDeliveries, idempotencyRequests, mediaAssets, organizations, posts, users, workspaceMemberships } from '../packages/database/schema.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const password = 'Test-only password 218';
const name = 'Morgan Lee';

test('identity, tenant integrity, draft revision, password reset and restart on PostgreSQL', { skip: !database }, async () => {
  const testName = `postset_test_${crypto.randomUUID().replace(/-/g, '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = testName;
  await admin.unsafe(`create database "${testName}"`);
  const first = connect(url.href, 3);
  const storageDir = await mkdtemp(join(tmpdir(), 'postset-store-'));

  try {
    await migrate(first.db, { migrationsFolder: 'packages/database/migrations' });
    await migrate(first.db, { migrationsFolder: 'packages/database/migrations' });
    const key = randomToken();
    const vault = await createVault(key);
    await validateVault(first.db, vault);
    await validateVault(first.db, await createVault(key));
    await assert.rejects(validateVault(first.db, await createVault(randomToken())), /does not match/);
    const config = loadConfig({ APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href }, 'node');
    const app = makeApp(first.db, config, vault, localStorage(storageDir));
    type Client = ReturnType<typeof makeApp>;
    async function call(path: string, body?: unknown, cookie?: string, server: Client = app, requestOrigin = origin) {
      const headers = new Headers({ 'x-postset-client-ip': server === app ? '192.0.2.1' : '192.0.2.2' });
      if (body !== undefined) {
        headers.set('origin', requestOrigin);
        headers.set('content-type', 'application/json');
        headers.set('Idempotency-Key', crypto.randomUUID());
      }
      if (cookie) headers.set('cookie', cookie);
      return server.request(new Request(origin + path, { method: body === undefined ? 'GET' : 'POST',
        headers, body: body === undefined ? undefined : JSON.stringify(body) }));
    }
    const signup = async (email: string) => {
      const response = await call('/api/auth/sign-up/email', { email, password, name });
      assert.equal(response.status, 200);
      const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      assert.ok(cookie);
      return cookie;
    };
    assert.equal((await call('/api/v1/health')).status, 200);
    assert.equal((await call('/api/v1/drafts')).status, 401);
    const token = await issueMaintenanceToken(first.db, 'bootstrap');
    const owner = await signup('owner@postset.test');
    const input = { name: 'Studio', timezone: 'Europe/Berlin', bootstrapToken: token };
    assert.equal((await call('/api/v1/onboarding', input, owner, app, 'https://other.invalid')).status, 403);
    const bootstrap = await Promise.all([call('/api/v1/onboarding', input, owner), call('/api/v1/onboarding', input, owner)]);
    assert.deepEqual(bootstrap.map(response => response.status).sort(), [201, 409]);
    const success = bootstrap.find(response => response.status === 201)!;
    const { workspace } = await success.json();
    const created = await call('/api/v1/drafts', { workspaceId: workspace.id, body: 'Weekend post' }, owner);
    assert.equal(created.status, 201);
    const { draft } = await created.json();
    const repeated = (body: string, key = 'fixture-key') => app.request(origin + '/api/v1/drafts', {
      method: 'POST', headers: { origin, cookie: owner, 'content-type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ workspaceId: workspace.id, body }),
    });
    const copies = await Promise.all([repeated('Same draft'), repeated('Same draft')]);
    assert.deepEqual(copies.map(response => response.status), [201, 201]);
    const [copy1, copy2] = await Promise.all(copies.map(response => response.json()));
    assert.deepEqual(copy1, copy2);
    const conflict = await repeated('Changed draft');
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error.code, 'idempotency_key_conflict');
    const [existing] = await first.db.select().from(posts).where(eq(posts.id, copy1.draft.id));
    const legacy = { workspaceId: workspace.id, body: existing.body, mediaIds: [] };
    await first.db.insert(idempotencyRequests).values({
      operation: 'draft.create', organizationId: existing.organizationId, userId: existing.createdBy, key: 'legacy',
      fingerprint: await tokenHash(JSON.stringify(legacy)), response: copy1.draft,
    });
    const legacyReplay = await repeated(existing.body, 'legacy');
    assert.equal(legacyReplay.status, 201);
    assert.deepEqual(await legacyReplay.json(), copy1);

    await first.db.update(idempotencyRequests).set({ createdAt: new Date(0) }).where(eq(idempotencyRequests.key, 'fixture-key'));
    const expired = await repeated('New draft after expiry');
    assert.equal(expired.status, 201);
    assert.notEqual((await expired.json()).draft.id, existing.id);
    await first.db.update(idempotencyRequests).set({ createdAt: new Date(0) }).where(eq(idempotencyRequests.key, 'legacy'));
    await pruneIdempotencyRequests(first.db);
    assert.equal((await first.db.select().from(idempotencyRequests).where(eq(idempotencyRequests.key, 'legacy'))).length, 0);
    const api = await call('/api/v1/openapi.json');
    assert.equal(api.status, 200);
    const paths = (await api.json()).paths;
    assert.ok(paths['/api/v1/drafts/{id}']);
    assert.ok(paths['/api/v1/drafts'].post.requestBody.content['application/json'].schema.properties.mediaAlt);
    assert.ok(paths['/api/v1/drafts/{id}'].post.requestBody.content['application/json'].schema.properties.mediaAlt);
    const header = (path: string) => paths[path].post.parameters.find((parameter: { name: string }) => parameter.name === 'Idempotency-Key');
    assert.equal(header('/api/v1/drafts')?.required, true);
    assert.equal(header('/api/v1/publications/{id}/schedule')?.required, true);
    assert.equal(header('/api/v1/publications/{id}/reschedule')?.required, false);
    assert.ok(paths['/api/v1/publications'].get.parameters.some((parameter: { name: string }) => parameter.name === 'cursor'));
    assert.equal((await call(`/api/v1/drafts/${draft.id}`, { body: 'Updated', revision: 1 }, owner)).status, 200);
    assert.equal((await call(`/api/v1/drafts/${draft.id}`, { body: 'Old tab', revision: 1 }, owner)).status, 409);
    assert.equal((await first.db.select().from(posts).where(eq(posts.id, draft.id)))[0].body, 'Updated');

    const outsider = await signup('outsider@postset.test');
    assert.equal((await call(`/api/v1/workspaces/${workspace.id}`, undefined, outsider)).status, 404);
    assert.equal((await call('/api/v1/drafts', { workspaceId: workspace.id, body: 'Denied' }, outsider)).status, 404);
    assert.deepEqual(await (await call('/api/v1/drafts', undefined, outsider)).json(), { drafts: [] });
    const [external] = await first.db.select().from(users).where(eq(users.email, 'outsider@postset.test'));
    const [foreign] = await first.db.insert(organizations).values({ name: 'Other', slug: 'other', createdBy: external.id }).returning();
    await assert.rejects(first.db.insert(workspaceMemberships).values({
      userId: external.id, workspaceId: workspace.id, organizationId: foreign.id, role: 'editor',
    }), error => typeof error === 'object' && error !== null && 'cause' in error &&
      (error.cause as { code?: string }).code === '23503');

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwIC/at6/UcAAAAASUVORK5CYII=', 'base64');
    const checksum = Buffer.from(await crypto.subtle.digest('SHA-256', png)).toString('hex');
    const intent = await call('/api/v1/media/intents', {
      workspaceId: workspace.id, filename: 'pixel.png', mimeType: 'image/png', size: png.length, sha256: checksum,
    }, owner);
    assert.equal(intent.status, 201);
    const media = await intent.json();
    assert.equal((await call(`/api/v1/media/${media.id}/complete`, {}, owner)).status, 409);
    const put = (body: Buffer, cookie: string) => app.request(origin + media.uploadUrl, {
      method: 'PUT', body: Uint8Array.from(body), headers: { origin, cookie, 'content-type': 'image/png' },
    });
    assert.equal((await put(png, outsider)).status, 404);
    assert.equal((await put(Buffer.alloc(png.length, 2), owner)).status, 400);
    assert.equal((await put(png, owner)).status, 204);
    assert.equal((await call(media.uploadUrl, undefined, owner)).status, 404);
    assert.equal((await call(`/api/v1/media/${media.id}/complete`, {}, owner)).status, 200);
    const downloaded = await call(media.uploadUrl, undefined, owner);
    assert.equal(downloaded.status, 200);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), png);
    assert.equal((await call(media.uploadUrl, undefined, outsider)).status, 404);
    const attached = await call(`/api/v1/drafts/${draft.id}`, { body: 'Media preview', revision: 2, mediaIds: [media.id] }, owner);
    assert.equal(attached.status, 200);
    assert.deepEqual((await attached.json()).draft.media, [{ id: media.id, filename: 'pixel.png', mimeType: 'image/png', size: png.length, alt: null }]);

    const [secondImage] = await first.db.insert(mediaAssets).values({
      workspaceId: workspace.id, organizationId: workspace.organizationId, createdBy: (await first.db.select().from(users).where(eq(users.email, 'owner@postset.test')))[0].id,
      filename: 'second.png', mimeType: 'image/png', size: png.length, sha256: 'b'.repeat(64), status: 'ready',
      expiresAt: new Date(Date.now() + 3600000),
    }).returning();
    const [video] = await first.db.insert(mediaAssets).values({
      workspaceId: workspace.id, organizationId: workspace.organizationId, createdBy: (await first.db.select().from(users).where(eq(users.email, 'owner@postset.test')))[0].id,
      filename: 'clip.mp4', mimeType: 'video/mp4', size: 10, sha256: 'c'.repeat(64), status: 'ready',
      expiresAt: new Date(Date.now() + 3600000),
    }).returning();
    const altDraftResponse = await call('/api/v1/drafts', {
      workspaceId: workspace.id, body: 'Alt draft', mediaIds: [media.id, secondImage.id],
      mediaAlt: [{ id: media.id, alt: '  A pixel  ' }, { id: secondImage.id, alt: 'Second image' }],
    }, owner);
    assert.equal(altDraftResponse.status, 201);
    const altDraft = (await altDraftResponse.json()).draft;
    assert.deepEqual(altDraft.media.map((item: { id: string; alt: string | null }) => [item.id, item.alt]),
      [[media.id, 'A pixel'], [secondImage.id, 'Second image']]);

    const reordered = await call(`/api/v1/drafts/${altDraft.id}`, {
      body: 'Alt draft reordered', revision: altDraft.revision, mediaIds: [secondImage.id, media.id],
    }, owner);
    assert.equal(reordered.status, 200);
    const reorderedDraft = (await reordered.json()).draft;
    assert.deepEqual(reorderedDraft.media.map((item: { id: string; alt: string | null }) => [item.id, item.alt]),
      [[secondImage.id, 'Second image'], [media.id, 'A pixel']]);

    const cleared = await call(`/api/v1/drafts/${altDraft.id}`, {
      body: 'Alt draft cleared', revision: reorderedDraft.revision,
      mediaAlt: [{ id: media.id, alt: '' }, { id: secondImage.id, alt: 'Updated second' }],
    }, owner);
    assert.equal(cleared.status, 200);
    const clearedDraft = (await cleared.json()).draft;
    assert.deepEqual(clearedDraft.media.map((item: { id: string; alt: string | null }) => [item.id, item.alt]),
      [[secondImage.id, 'Updated second'], [media.id, null]]);

    const onlyAlt = await call(`/api/v1/drafts/${altDraft.id}`, {
      body: 'Alt only update', revision: clearedDraft.revision, mediaAlt: [{ id: media.id, alt: 'Restored pixel' }],
    }, owner);
    assert.equal(onlyAlt.status, 200);
    const onlyAltDraft = (await onlyAlt.json()).draft;
    assert.deepEqual(onlyAltDraft.media.map((item: { id: string; alt: string | null }) => [item.id, item.alt]),
      [[secondImage.id, 'Updated second'], [media.id, 'Restored pixel']]);

    const removed = await call(`/api/v1/drafts/${altDraft.id}`, {
      body: 'Alt draft removed', revision: onlyAltDraft.revision, mediaIds: [secondImage.id],
    }, owner);
    assert.equal(removed.status, 200);
    const removedDraft = (await removed.json()).draft;
    assert.deepEqual(removedDraft.media.map((item: { id: string; alt: string | null }) => [item.id, item.alt]),
      [[secondImage.id, 'Updated second']]);
    const readded = await call(`/api/v1/drafts/${altDraft.id}`, {
      body: 'Alt draft readded', revision: removedDraft.revision, mediaIds: [media.id, secondImage.id],
    }, owner);
    assert.equal(readded.status, 200);
    assert.deepEqual((await readded.json()).draft.media.map((item: { id: string; alt: string | null }) => [item.id, item.alt]),
      [[media.id, null], [secondImage.id, 'Updated second']]);

    assert.equal((await call('/api/v1/drafts', {
      workspaceId: workspace.id, body: 'Alt for detached id', mediaIds: [media.id], mediaAlt: [{ id: secondImage.id, alt: 'Wrong target' }],
    }, owner)).status, 400);
    assert.equal((await call('/api/v1/drafts', {
      workspaceId: workspace.id, body: 'Alt on video', mediaIds: [video.id], mediaAlt: [{ id: video.id, alt: 'Video description' }],
    }, owner)).status, 400);
    assert.equal((await call('/api/v1/drafts', {
      workspaceId: workspace.id, body: 'Too long alt', mediaIds: [media.id], mediaAlt: [{ id: media.id, alt: 'a'.repeat(1001) }],
    }, owner)).status, 400);
    assert.equal((await call('/api/v1/drafts', {
      workspaceId: workspace.id, body: 'Duplicate alt ids', mediaIds: [media.id, secondImage.id],
      mediaAlt: [{ id: media.id, alt: 'One' }, { id: media.id, alt: 'Two' }],
    }, owner)).status, 400);

    const noAltBody = { workspaceId: workspace.id, body: 'Legacy alt fingerprint', mediaIds: [media.id] };
    const noAltRequest = (key: string) => app.request(origin + '/api/v1/drafts', {
      method: 'POST', headers: { origin, cookie: owner, 'content-type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(noAltBody),
    });
    const noAltDraft = await noAltRequest('legacy-alt-create');
    assert.equal(noAltDraft.status, 201);
    const noAltCopy = await noAltDraft.json();
    const noAltRepeat = await noAltRequest('legacy-alt-create');
    assert.equal(noAltRepeat.status, 201);
    assert.deepEqual(await noAltRepeat.json(), noAltCopy);
    await first.db.insert(idempotencyRequests).values({
      operation: 'draft.create', organizationId: workspace.organizationId, userId: (await first.db.select().from(posts).where(eq(posts.id, noAltCopy.draft.id)))[0].createdBy,
      key: 'legacy-alt', fingerprint: await tokenHash(JSON.stringify(noAltBody)), response: noAltCopy.draft,
    });
    const legacyAltReplay = await noAltRequest('legacy-alt');
    assert.equal(legacyAltReplay.status, 201);
    assert.deepEqual(await legacyAltReplay.json(), noAltCopy);
    const second = await call('/api/v1/workspaces', { name: 'Another studio', timezone: 'UTC' }, owner);
    const secondWorkspace = (await second.json()).workspace.id;
    // Self-hosted has no plans: no plan details, no workspace limit and an open Inbox.
    assert.equal((await (await call('/api/v1/me', undefined, owner)).json()).plan, null);
    assert.equal(second.status, 201);
    assert.equal((await call('/api/v1/workspaces', { name: 'Third studio', timezone: 'UTC' }, owner)).status, 201);
    assert.equal((await call(`/api/v1/inbox?workspaceId=${secondWorkspace}`, undefined, owner)).status, 200);
    assert.equal((await call('/api/v1/drafts', { workspaceId: secondWorkspace, body: 'Invalid attachment', mediaIds: [media.id] }, owner)).status, 400);


    const member = await signup('viewer@postset.test');
    const invite = await call(`/api/v1/workspaces/${workspace.id}/invitations`, { email: 'viewer@postset.test', role: 'viewer' }, owner);
    assert.equal(invite.status, 201);
    const inviteToken = new URLSearchParams(new URL((await invite.json()).url).hash.slice(1)).get('token');
    assert.equal((await call('/api/v1/invitations/accept', { token: inviteToken }, outsider)).status, 404);
    assert.equal((await call('/api/v1/invitations/accept', { token: inviteToken }, member)).status, 200);
    assert.equal((await call('/api/v1/invitations/accept', { token: inviteToken }, member)).status, 404);
    assert.equal((await call(`/api/v1/workspaces/${workspace.id}`, undefined, member)).status, 200);
    assert.equal((await call('/api/v1/drafts', { workspaceId: workspace.id, body: 'Denied' }, member)).status, 403);
    const roster = await call(`/api/v1/workspaces/${workspace.id}/members`, undefined, owner);
    assert.deepEqual((await roster.json()).members.map((entry: { role: string }) => entry.role), ['admin', 'viewer']);
    assert.equal((await call(`/api/v1/workspaces/${workspace.id}/members`, undefined, member)).status, 403);
    const canceled = await call(`/api/v1/workspaces/${workspace.id}/invitations`, { email: 'outsider@postset.test', role: 'editor' }, owner);
    const canceledToken = new URLSearchParams(new URL((await canceled.json()).url).hash.slice(1)).get('token');
    const pendingInvitations = await (await call(`/api/v1/workspaces/${workspace.id}/members`, undefined, owner)).json();
    assert.equal(pendingInvitations.invitations.length, 1);
    assert.equal((await call(`/api/v1/workspaces/${workspace.id}/invitations/${pendingInvitations.invitations[0].id}/revoke`, {}, owner)).status, 204);
    assert.equal((await call('/api/v1/invitations/accept', { token: canceledToken }, outsider)).status, 404);
    assert.equal((await call(`/api/v1/workspaces/${workspace.id}/status`, { archived: true }, member)).status, 403);
    assert.equal((await call(`/api/v1/workspaces/${workspace.id}/status`, { archived: true }, owner)).status, 200);
    assert.equal((await call('/api/v1/drafts', { workspaceId: workspace.id, body: 'Archived' }, owner)).status, 409);
    assert.equal((await call(`/api/v1/workspaces/${workspace.id}`, undefined, member)).status, 200);
    assert.equal((await call(`/api/v1/workspaces/${workspace.id}/status`, { archived: false }, owner)).status, 200);
    const reset = await issueMaintenanceToken(first.db, 'reset', 'owner@postset.test');
    assert.equal((await call('/api/v1/maintenance/reset', { token: reset, password: 'a new local password' })).status, 204);
    assert.equal((await call('/api/v1/maintenance/reset', { token: reset, password: 'another local password' })).status, 404);
    assert.equal((await call('/api/v1/me', undefined, owner)).status, 401);

    const smtpConfig = loadConfig({
      APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href, POSTSET_MODE: 'cloud',
      SMTP_HOST: 'example.invalid', SMTP_PORT: '587', SMTP_SECURE: 'false', EMAIL_FROM: 'test@postset.test',
    }, 'node');
    const cloud = makeApp(first.db, smtpConfig, vault);
    const email = 'verified@postset.test';
    const pending = await call('/api/auth/sign-up/email', { email, password, name }, undefined, cloud);
    assert.equal(pending.status, 200);
    assert.equal((await call('/api/auth/sign-in/email', { email, password }, undefined, cloud)).status, 403);
    const queued = await first.db.select().from(emailDeliveries).where(eq(emailDeliveries.recipient, email)).orderBy(asc(emailDeliveries.createdAt));
    assert.ok(queued.length >= 1);
    const last = queued.at(-1)!;
    const otp = await vault.open(last.encrypted, `email:otp:${email}`);
    assert.equal((await call('/api/auth/email-otp/verify-email', { email, otp }, undefined, cloud)).status, 200);
    assert.equal((await call('/api/auth/email-otp/verify-email', { email, otp }, undefined, cloud)).status, 400);
    assert.equal((await call('/api/auth/sign-in/email', { email, password }, undefined, cloud)).status, 200);
  } finally {
    await first.close();
    await admin.unsafe(`drop database "${testName}"`);
    await admin.end();
    await rm(storageDir, { recursive: true, force: true });
  }
});
