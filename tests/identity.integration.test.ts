import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { asc, eq } from 'drizzle-orm';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { createVault, randomToken, validateVault } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { localStorage } from '../packages/storage/local.ts';
import { connect } from '../packages/database/index.ts';
import { emailDeliveries, organizations, posts, users, workspaceMemberships } from '../packages/database/schema.ts';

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
    const repeated = (body: string) => app.request(origin + '/api/v1/drafts', {
      method: 'POST', headers: { origin, cookie: owner, 'content-type': 'application/json', 'Idempotency-Key': 'fixture-key' },
      body: JSON.stringify({ workspaceId: workspace.id, body }),
    });
    const copies = await Promise.all([repeated('Same draft'), repeated('Same draft')]);
    assert.deepEqual(copies.map(response => response.status), [201, 201]);
    const [copy1, copy2] = await Promise.all(copies.map(response => response.json()));
    assert.deepEqual(copy1, copy2);
    assert.equal((await repeated('Changed draft')).status, 409);
    const api = await call('/api/v1/openapi.json');
    assert.equal(api.status, 200);
    assert.ok((await api.json()).paths['/api/v1/drafts/{id}']);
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
    assert.deepEqual((await attached.json()).draft.media, [{ id: media.id, filename: 'pixel.png', mimeType: 'image/png' }]);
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
