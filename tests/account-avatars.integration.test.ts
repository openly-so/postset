import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { beginConnection, disconnectAccount, finishConnection } from '../packages/application/social.ts';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import { accountMetrics, organizations, organizationMemberships, socialAccountAvatars, socialAccounts, users, workspaceMemberships, workspaces } from '../packages/database/schema.ts';
import { collectMetrics, metricCollectors } from '../packages/publishing/metrics.ts';
import { linkedinAdapter } from '../packages/social/linkedin.ts';
import { ProviderError } from '../packages/social/provider.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const jpeg = new Uint8Array([255, 216, 255, 224, 1, 2, 3]);
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 4, 5, 6]);
const dataUrl = (type: string, bytes: Uint8Array) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;

async function disposable(run: (url: string) => Promise<void>) {
  const name = `postset_avatars_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  try { await run(url.href); } finally {
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
  }
}

test('Collecting pictures keeps, replaces and removes them without touching tokens or metrics', { skip: !database }, async t => {
  await disposable(async url => {
    const { db, close } = connect(url, 5);
    try {
      await migrate(db, { migrationsFolder: 'packages/database/migrations' });
      const [owner] = await db.insert(users).values({ id: 'owner', name: 'Owner', email: 'owner@avatars.fixture.invalid', emailVerified: true }).returning();
      const [organization] = await db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: owner.id }).returning();
      await db.insert(organizationMemberships).values({ userId: owner.id, role: 'admin', organizationId: organization.id });
      const [workspace] = await db.insert(workspaces).values({ name: 'Studio', slug: 'studio', organizationId: organization.id, timezone: 'UTC', createdBy: owner.id }).returning();

      const vault = await createVault(randomToken());
      let profile: unknown = { picture: 'https://media.fixture.invalid/one' };
      let refreshes = 0, expiresIn = 3600;
      const adapter = { ...linkedinAdapter(async input => String(input).endsWith('/accessToken')
        ? Response.json({ access_token: 'provider-token', expires_in: expiresIn, refresh_token: 'refresh' })
        : Response.json({ sub: 'person', name: 'Person', ...profile as object })),
      async refresh() { refreshes++; throw new ProviderError(false); } };
      const services = { vault, adapters: { linkedin: adapter }, config: { appUrl: origin, social: { linkedin: { id: 'fixture', secret: 'fixture' } } } };
      const join = async () => {
        const start = new URL(await beginConnection(db, owner, workspace.id, 'linkedin', services));
        return finishConnection(db, owner, 'linkedin', start.searchParams.get('state')!, 'code', services);
      };
      let download: () => Response | Promise<Response> = () => new Response(jpeg);
      const requests: string[] = [];
      t.mock.method(globalThis, 'fetch', async (input: string) => { requests.push(input); return download(); });
      const logged = t.mock.method(console, 'error', () => undefined);
      const account = async (provider = 'linkedin') => (await db.select().from(socialAccounts).where(eq(socialAccounts.provider, provider)))[0];
      const image = async () => (await db.select().from(socialAccountAvatars))[0]?.image;
      let clock = Date.now();
      const collect = (collectors = {}) => collectMetrics(db, services, collectors, new Date(clock += 7 * 3600000));

      // Connecting leaves the account due right away, without asking for the picture during the callback.
      await join();
      assert.equal((await account()).metricsCheckedAt, null);
      assert.deepEqual(requests, []);
      assert.equal(await collectMetrics(db, services, {}), 1);
      assert.equal(await image(), dataUrl('image/jpeg', jpeg));
      assert.equal(await collectMetrics(db, services, {}), 0);
      assert.deepEqual(requests, ['https://media.fixture.invalid/one']);

      // A failed download keeps the previous picture, a new one replaces it, and no picture removes it.
      download = () => new Response('not an image', { headers: { 'content-type': 'image/png' } });
      await collect();
      assert.equal(await image(), dataUrl('image/jpeg', jpeg));
      assert.deepEqual(logged.mock.calls.at(-1)?.arguments, ['Postset could not update the picture of an account.', { provider: 'linkedin' }]);
      download = () => new Response(png);
      await collect();
      assert.equal(await image(), dataUrl('image/png', png));
      profile = {};
      await collect();
      assert.equal(await image(), undefined);

      // Reconnecting makes the account due again.
      profile = { picture: 'https://media.fixture.invalid/two' };
      await join();
      assert.equal((await account()).metricsCheckedAt, null);
      await collect();
      assert.equal(await image(), dataUrl('image/png', png));

      // An expired token is neither refreshed nor reported, and the picture stays.
      expiresIn = 1;
      await join();
      const expired = await account();
      requests.length = 0;
      await collect();
      const after = await account();
      assert.ok(after.metricsCheckedAt);
      assert.deepEqual({ ...after, metricsCheckedAt: null }, expired);
      assert.equal(after.status, 'connected');
      assert.deepEqual([refreshes, requests.length], [0, 0]);
      assert.equal(await image(), dataUrl('image/png', png));

      // Disconnecting removes the picture, even while a new one is downloading.
      expiresIn = 3600;
      await join();
      download = async () => { await disconnectAccount(db, owner, workspace.id, expired.id); return new Response(jpeg); };
      await collect();
      assert.equal((await account()).status, 'disconnected');
      assert.equal(await image(), undefined);

      // So does reconnecting: the older visit must not write over the new connection.
      await join();
      download = async () => { await join(); return new Response(jpeg); };
      await collect();
      assert.equal(await image(), undefined);
      await db.delete(socialAccounts);

      // Followers and pictures fail separately on networks that report both.
      await db.insert(socialAccounts).values({ workspaceId: workspace.id, organizationId: organization.id, provider: 'bluesky', externalId: 'did:plc:studio',
        label: 'Studio', scopes: [], credentials: 'sealed-fixture' });
      const appView: string[] = [];
      let status = 200;
      const collectors = metricCollectors(async input => {
        appView.push(String(input));
        return Response.json({ followersCount: 1200, avatar: 'https://cdn.bsky.app/img/avatar/plain/studio' }, { status });
      });
      download = () => new Response(jpeg);
      assert.equal(await collect(collectors), 1);
      assert.equal(requests.at(-1), 'https://cdn.bsky.app/img/avatar_thumbnail/plain/studio');
      assert.equal(await image(), dataUrl('image/jpeg', jpeg));
      download = () => new Response(null, { status: 500 });
      await db.delete(accountMetrics);
      assert.equal(await collect(collectors), 1);
      assert.deepEqual((await db.select().from(accountMetrics)).map(row => row.followers), [1200]);
      status = 503;
      assert.equal(await collect(collectors), 0);
      assert.equal(await image(), dataUrl('image/jpeg', jpeg));
      assert.equal(appView.length, 3);
    } finally { await close(); }
  });
});

test('The picture route serves the stored bytes only to people who can see the account', { skip: !database }, async () => {
  await disposable(async url => {
    const { db, close } = connect(url, 5);
    try {
      await migrate(db, { migrationsFolder: 'packages/database/migrations' });
      const app = makeApp(db, loadConfig({ APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url }, 'node'), await createVault(randomToken()));
      const call = (path: string, cookie?: string, value?: unknown, key?: string) => {
        const headers = new Headers(key ? { authorization: 'Bearer ' + key } : { origin, 'idempotency-key': crypto.randomUUID() });
        if (cookie) headers.set('cookie', cookie);
        if (value !== undefined) headers.set('content-type', 'application/json');
        return app.request(origin + path, { method: value === undefined ? 'GET' : 'POST', body: value === undefined ? undefined : JSON.stringify(value), headers });
      };
      const signUp = async (name: string) => (await call('/api/auth/sign-up/email', undefined,
        { email: `${name}@avatars.fixture.invalid`, name, password: 'a long fixture password' })).headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const owner = await signUp('owner');
      const { workspace } = await (await call('/api/v1/onboarding', owner,
        { name: 'Studio', timezone: 'UTC', bootstrapToken: await issueMaintenanceToken(db, 'bootstrap') })).json();
      const { workspace: second } = await (await call('/api/v1/workspaces', owner, { name: 'Second', timezone: 'UTC' })).json();
      const [space] = await db.select().from(workspaces).where(eq(workspaces.id, workspace.id));
      const [pictured, plain] = await db.insert(socialAccounts).values(['did:plc:one', 'did:plc:two'].map(externalId => ({ workspaceId: space.id,
        organizationId: space.organizationId, provider: 'bluesky', externalId, label: externalId, scopes: [], credentials: 'sealed-fixture' }))).returning();
      await db.insert(socialAccountAvatars).values({ accountId: pictured.id, image: dataUrl('image/png', png) });
      const path = (accountId: string, workspaceId = workspace.id) => `/api/v1/workspaces/${workspaceId}/accounts/${accountId}/avatar`;

      const found = await call(path(pictured.id), owner);
      assert.equal(found.status, 200);
      assert.deepEqual(new Uint8Array(await found.arrayBuffer()), png);
      assert.equal(found.headers.get('content-type'), 'image/png');
      assert.equal(found.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(found.headers.get('cache-control'), 'private, max-age=3600');
      const missing = await call(path(plain.id), owner);
      assert.deepEqual([missing.status, missing.headers.get('cache-control')], [204, 'private, max-age=300']);

      assert.equal((await call(path(pictured.id, second.id), owner)).status, 404);
      assert.equal((await call(path(crypto.randomUUID()), owner)).status, 404);
      assert.equal((await call(path(pictured.id))).status, 401);

      // A member sees only the accounts in their scope.
      const editor = await signUp('editor');
      const [member] = await db.select().from(users).where(eq(users.email, 'editor@avatars.fixture.invalid'));
      assert.equal((await call(path(pictured.id), editor)).status, 404);
      await db.insert(organizationMemberships).values({ userId: member.id, organizationId: space.organizationId, role: 'member' });
      await db.insert(workspaceMemberships).values({ userId: member.id, workspaceId: space.id, organizationId: space.organizationId, role: 'editor', accountScope: [plain.id] });
      assert.equal((await call(path(plain.id), editor)).status, 204);
      assert.equal((await call(path(pictured.id), editor)).status, 404);

      const { key } = await (await call('/api/v1/access', owner, { name: 'Key', kind: 'api_key', scopes: ['workspaces:read', 'social_accounts:read'],
        workspaces: [{ workspaceId: workspace.id, role: 'editor', accountScope: null, canSelfApprove: false }] })).json();
      assert.match(key, /^psk_/);
      assert.equal((await call(path(pictured.id), undefined, undefined, key)).status, 403);
    } finally { await close(); }
  });
});

test('migration 0039 applies, limits the size, cascades, rolls back and reapplies', { skip: !database }, async () => {
  await disposable(async url => {
    const { db, close } = connect(url, 5);
    const local = postgres(url, { max: 1 });
    const migrationsFolder = 'packages/database/migrations';
    const state = async () => [(await local`select to_regclass('public.social_account_avatars') is not null as present`)[0].present,
      (await local`select count(*)::int as count from drizzle.__drizzle_migrations where created_at = 1798820580934`)[0].count];
    try {
      await migrate(db, { migrationsFolder });
      assert.deepEqual(await state(), [true, 1]);
      const [owner] = await db.insert(users).values({ id: 'owner', name: 'Owner', email: 'owner@avatars.fixture.invalid' }).returning();
      const [organization] = await db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: owner.id }).returning();
      const [workspace] = await db.insert(workspaces).values({ name: 'Studio', slug: 'studio', organizationId: organization.id, timezone: 'UTC', createdBy: owner.id }).returning();
      const [{ id: accountId }] = await db.insert(socialAccounts).values({ workspaceId: workspace.id, organizationId: organization.id, provider: 'x', externalId: '1',
        label: 'X', scopes: [], credentials: 'sealed-fixture' }).returning();
      await assert.rejects(db.insert(socialAccountAvatars).values({ accountId, image: 'x'.repeat(410001) }));
      await db.insert(socialAccountAvatars).values({ accountId, image: 'x'.repeat(410000) });
      await db.delete(socialAccounts);
      assert.equal(await db.$count(socialAccountAvatars), 0);
      await local.unsafe(await readFile(`${migrationsFolder}/rollback/0039_account_avatars.sql`, 'utf8'));
      assert.deepEqual(await state(), [false, 0]);
      await migrate(db, { migrationsFolder });
      assert.deepEqual(await state(), [true, 1]);
    } finally { await local.end(); await close(); }
  });
});
