import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { hashPassword } from 'better-auth/crypto';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { deleteAccount } from '../packages/application/account-deletion.ts';
import { purgeTrash } from '../packages/application/workspace-lifecycle.ts';
import { createVault, randomToken, validateVault } from '../packages/auth/secrets.ts';
import { billingService, type Billing } from '../packages/billing/service.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';
import {
  auditLogs, authAccounts, billingCustomers, billingSubscriptions, inboxThreads, invitations, mediaAssets, notifications, organizationMemberships,
  organizations, planPrices, posts, sessions, socialAccounts, userPreferences, users, verifications, webhookEndpoints, workspaceMemberships, workspaces,
} from '../packages/database/schema.ts';
import { localStorage } from '../packages/storage/local.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';
const password = 'Test-only password 218';
const day = 86400000;
const stripeConfig = {
  livemode: false,
  apiKey: 'sk_test_fixture', apiVersion: '2026-11-18.endive', signingSecret: 'whsec_fixture', portal: 'bpc_fixture',
  prices: {
    starter: { month: 'price_sm', year: 'price_sy' }, pro: { month: 'price_pm', year: 'price_py' }, agency: { month: 'price_am', year: 'price_ay' },
  },
};

test('account deletion closes or leaves the organization, tombstones the person and frees the email', { skip: !database }, async () => {
  const name = `postset_delete_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  const storageDir = await mkdtemp(join(tmpdir(), 'postset-delete-'));
  try {
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    const vault = await createVault(randomToken());
    await validateVault(db, vault);
    const config = loadConfig({ APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href }, 'node');
    const app = makeApp(db, config, vault, localStorage(storageDir));
    let client = 0;
    async function call(path: string, body?: unknown, cookie?: string) {
      const headers = new Headers({ 'x-postset-client-ip': `192.0.2.${++client % 250 + 1}` });
      if (body !== undefined) {
        headers.set('origin', origin);
        headers.set('content-type', 'application/json');
      }
      if (cookie) headers.set('cookie', cookie);
      return app.request(new Request(origin + path, { method: body === undefined ? 'GET' : 'POST', headers,
        body: body === undefined ? undefined : JSON.stringify(body) }));
    }
    const cookieOf = (response: Response) => response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    async function signup(email: string) {
      const response = await call('/api/auth/sign-up/email', { email, password, name: 'Fixture Person' });
      assert.equal(response.status, 200);
      const { user } = await response.json() as { user: { id: string; email: string; name: string } };
      return { cookie: cookieOf(response), human: { ...user, emailVerified: false } };
    }
    async function organization(ownerId: string, label: string) {
      const [org] = await db.insert(organizations).values({ name: label, slug: label, createdBy: ownerId }).returning();
      const [workspace] = await db.insert(workspaces).values({
        name: `${label} studio`, slug: `${label}-studio`, timezone: 'UTC', organizationId: org.id, createdBy: ownerId,
      }).returning();
      const [account] = await db.insert(socialAccounts).values({
        workspaceId: workspace.id, organizationId: org.id, provider: 'x', externalId: `${label}-x`, label: 'Brand', scopes: ['tweet.write'],
        credentials: 'sealed-token',
      }).returning();
      return { org, workspace, account };
    }
    const count = async (rows: Promise<unknown[]>) => (await rows).length;

    // Sole member: the organization closes and is purged.
    const solo = await signup('Solo@Delete.Fixture.Invalid');
    const sole = await organization(solo.human.id, 'solo');
    await db.insert(organizationMemberships).values({ userId: solo.human.id, organizationId: sole.org.id, role: 'admin' });
    await db.insert(workspaces).values({
      name: 'Old studio', slug: 'old-studio', timezone: 'UTC', organizationId: sole.org.id, createdBy: solo.human.id, status: 'trashed', trashedAt: new Date(),
    });
    await db.insert(posts).values({ workspaceId: sole.workspace.id, organizationId: sole.org.id, createdBy: solo.human.id, body: 'Launch day' });
    await db.insert(mediaAssets).values({ workspaceId: sole.workspace.id, organizationId: sole.org.id, createdBy: solo.human.id,
      filename: 'a.png', mimeType: 'image/png', size: 10, sha256: 'a'.repeat(64), status: 'ready', expiresAt: new Date(Date.now() + day) });
    await db.insert(webhookEndpoints).values({ organizationId: sole.org.id, url: 'https://hooks.fixture.invalid', events: ['post.published'], encryptedSecret: 'sealed' });
    await db.insert(userPreferences).values({ userId: solo.human.id });
    await db.insert(notifications).values({ userId: solo.human.id, event: 'post.published', key: 'k', title: 't', body: 'b', url: '/' });
    // Codes for an address that merely ends with this one belong to someone else and must survive.
    const code = (identifier: string) => ({ id: crypto.randomUUID(), identifier, value: 'hashed', expiresAt: new Date(Date.now() + day) });
    await db.insert(verifications).values([
      code('sign-in-otp-solo@delete.fixture.invalid'), code('email-verification-otp-solo@delete.fixture.invalid'),
      code(`change-email-otp-${solo.human.id}:new@delete.fixture.invalid`),
      code('sign-in-otp-xsolo@delete.fixture.invalid'), code('forget-password-otp-xsolo@delete.fixture.invalid'),
    ]);

    assert.equal((await call('/api/v1/me/delete', { email: 'someone@else.invalid' }, solo.cookie)).status, 400);
    await db.update(sessions).set({ createdAt: new Date(Date.now() - 11 * 60_000) }).where(eq(sessions.userId, solo.human.id));
    const stale = await call('/api/v1/me/delete', { email: 'solo@delete.fixture.invalid' }, solo.cookie);
    assert.equal(stale.status, 403);
    assert.deepEqual((await stale.json()).error, { code: 'reauthentication_required', message: 'Sign in again to delete your account.' });
    assert.equal((await db.select().from(organizations).where(eq(organizations.id, sole.org.id)))[0].status, 'active');
    await db.update(sessions).set({ createdAt: new Date() }).where(eq(sessions.userId, solo.human.id));
    assert.deepEqual(await (await call('/api/v1/me/deletion', undefined, solo.cookie)).json(), { scope: 'sole', blocked: false });

    const deleted = await call('/api/v1/me/delete', { email: ' solo@delete.fixture.invalid ' }, solo.cookie);
    assert.equal(deleted.status, 204);
    assert.ok(deleted.headers.getSetCookie().some(cookie => /session_token=;/.test(cookie) && /Max-Age=0/i.test(cookie)));
    assert.equal((await call('/api/v1/me', undefined, solo.cookie)).status, 401);
    const [closed] = await db.select().from(organizations).where(eq(organizations.id, sole.org.id));
    assert.deepEqual([closed.status, closed.name, closed.slug], ['deleted', 'Deleted organization', `deleted-${sole.org.id}`]);
    const spaces = await db.select().from(workspaces).where(eq(workspaces.organizationId, sole.org.id));
    assert.deepEqual(spaces.map(item => item.status), ['trashed', 'trashed']);
    assert.ok(spaces.every(item => item.trashedAt!.getTime() < Date.now() - 30 * day));
    const [wiped] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, sole.account.id));
    assert.deepEqual([wiped.credentials, wiped.status], [null, 'reauthorization_required']);
    assert.equal(await count(db.select().from(webhookEndpoints).where(eq(webhookEndpoints.organizationId, sole.org.id))), 0);
    assert.equal(await count(db.select().from(organizationMemberships).where(eq(organizationMemberships.userId, solo.human.id))), 0);
    const [ghost] = await db.select().from(users).where(eq(users.id, solo.human.id));
    assert.deepEqual([ghost.name, ghost.email, ghost.image, ghost.emailVerified], ['Deleted user', `deleted-${solo.human.id}@deleted.invalid`, null, false]);
    for (const table of [sessions, authAccounts, userPreferences, notifications]) {
      assert.equal(await count(db.select().from(table).where(eq(table.userId, solo.human.id))), 0);
    }
    assert.deepEqual((await db.select({ identifier: verifications.identifier }).from(verifications)).map(row => row.identifier).sort(),
      ['forget-password-otp-xsolo@delete.fixture.invalid', 'sign-in-otp-xsolo@delete.fixture.invalid']);
    const [audit] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'account.deleted'));
    assert.deepEqual([audit.actorId, audit.organizationId, audit.data], [solo.human.id, sole.org.id, { scope: 'sole' }]);

    const removed: string[] = [];
    const storage = { async get() { return null; }, async put() {}, async delete(key: string) { removed.push(key); } };
    while (await purgeTrash(db, storage));
    assert.equal(await count(db.select().from(workspaces).where(eq(workspaces.organizationId, sole.org.id))), 0);
    assert.equal(await count(db.select().from(posts).where(eq(posts.organizationId, sole.org.id))), 0);
    assert.equal(removed.length, 1);

    // The old email can't sign in, even if a password were attached to the anonymous record; it can sign up again.
    assert.notEqual((await call('/api/auth/sign-in/email', { email: 'solo@delete.fixture.invalid', password })).status, 200);
    // Sign-in looks emails up in lower case, so give the record one it can find; the session hook must still refuse it.
    await db.update(users).set({ email: ghost.email.toLowerCase() }).where(eq(users.id, solo.human.id));
    await db.insert(authAccounts).values({ id: crypto.randomUUID(), userId: solo.human.id, accountId: solo.human.id, providerId: 'credential',
      password: await hashPassword(password) });
    const blocked = await call('/api/auth/sign-in/email', { email: ghost.email.toLowerCase(), password });
    assert.notEqual(blocked.status, 200);
    assert.equal(blocked.headers.getSetCookie().filter(cookie => /session_token=[^;]/.test(cookie)).length, 0);
    assert.equal(await count(db.select().from(sessions).where(eq(sessions.userId, solo.human.id))), 0);
    const again = await signup('solo@delete.fixture.invalid');
    assert.notEqual(again.human.id, solo.human.id);
    assert.equal((await call('/api/v1/me', undefined, again.cookie)).status, 200);

    // Shared organization, plain member: they leave and the team keeps everything.
    const lead = await signup('lead@delete.fixture.invalid');
    const helper = await signup('helper@delete.fixture.invalid');
    const team = await organization(lead.human.id, 'team');
    await db.insert(organizationMemberships).values([
      { userId: lead.human.id, organizationId: team.org.id, role: 'admin' },
      { userId: helper.human.id, organizationId: team.org.id, role: 'member' },
    ]);
    await db.insert(workspaceMemberships).values({ userId: helper.human.id, workspaceId: team.workspace.id, organizationId: team.org.id, role: 'editor' });
    const [teamPost] = await db.insert(posts).values({ workspaceId: team.workspace.id, organizationId: team.org.id, createdBy: helper.human.id, body: 'Team post' }).returning();
    await db.insert(invitations).values({ organizationId: team.org.id, workspaceId: team.workspace.id, email: 'new@delete.fixture.invalid', role: 'viewer',
      hash: randomToken(), createdBy: helper.human.id, expiresAt: new Date(Date.now() + day) });
    const [thread] = await db.insert(inboxThreads).values({ accountId: team.account.id, workspaceId: team.workspace.id, organizationId: team.org.id,
      externalId: 'thread-1', author: 'fan', snippet: 'hi', assignedTo: helper.human.id }).returning();
    assert.deepEqual(await (await call('/api/v1/me/deletion', undefined, helper.cookie)).json(), { scope: 'shared', blocked: false });
    assert.equal((await call('/api/v1/me/delete', { email: 'helper@delete.fixture.invalid' }, helper.cookie)).status, 204);
    assert.equal(await count(db.select().from(organizationMemberships).where(eq(organizationMemberships.userId, helper.human.id))), 0);
    assert.equal(await count(db.select().from(workspaceMemberships).where(eq(workspaceMemberships.userId, helper.human.id))), 0);
    assert.equal(await count(db.select().from(invitations).where(eq(invitations.createdBy, helper.human.id))), 0);
    assert.equal((await db.select().from(inboxThreads).where(eq(inboxThreads.id, thread.id)))[0].assignedTo, null);
    assert.equal((await db.select().from(posts).where(eq(posts.id, teamPost.id)))[0].createdBy, helper.human.id);
    assert.equal((await db.select().from(organizations).where(eq(organizations.id, team.org.id)))[0].status, 'active');
    assert.equal((await db.select().from(workspaces).where(eq(workspaces.id, team.workspace.id)))[0].status, 'active');
    const [kept] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, team.account.id));
    assert.deepEqual([kept.status, kept.credentials], ['connected', 'sealed-token']);
    assert.equal((await call('/api/v1/me', undefined, lead.cookie)).status, 200);

    // The only Admin of a team must hand over first. Nothing changes.
    const member = await signup('member@delete.fixture.invalid');
    await db.insert(organizationMemberships).values({ userId: member.human.id, organizationId: team.org.id, role: 'member' });
    assert.deepEqual(await (await call('/api/v1/me/deletion', undefined, lead.cookie)).json(), { scope: 'shared', blocked: true });
    const refused = await call('/api/v1/me/delete', { email: 'lead@delete.fixture.invalid' }, lead.cookie);
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).error.message, 'Make another member an Admin before deleting your account.');
    assert.equal((await db.select().from(users).where(eq(users.id, lead.human.id)))[0].email, 'lead@delete.fixture.invalid');
    assert.equal(await count(db.select().from(organizationMemberships).where(eq(organizationMemberships.organizationId, team.org.id))), 2);
    assert.equal((await call('/api/v1/me', undefined, lead.cookie)).status, 200);

    // Cloud: a live subscription is canceled once before anything else; without billing (self-hosted) Stripe is never called.
    async function subscribed(label: string) {
      const person = await signup(`${label}@delete.fixture.invalid`);
      const owned = await organization(person.human.id, label);
      await db.insert(organizationMemberships).values({ userId: person.human.id, organizationId: owned.org.id, role: 'admin' });
      await db.insert(billingCustomers).values({ organizationId: owned.org.id, stripeCustomerId: `cus_${label}` });
      await db.insert(billingSubscriptions).values({ id: `sub_${label}`, organizationId: owned.org.id, stripePriceId: 'price_pm', status: 'active',
        startsAt: new Date(Date.now() - day), endsAt: new Date(Date.now() + 29 * day) });
      return { ...person, ...owned };
    }
    await db.insert(planPrices).values({ plan: 'pro', interval: 'month', stripePriceId: 'price_pm', currency: 'usd', amount: 1900 });
    const calls: string[] = [];
    let failing = true;
    const now = Math.floor(Date.now() / 1000);
    const fake = billingService(stripeConfig, origin);
    const billing: Billing = { ...fake, stripe: { ...fake.stripe,
      async cancelSubscription(id: string, key: string) {
        calls.push(`${id}:${key}`);
        if (failing) throw new Error('Stripe unavailable');
        return { id, customer: 'cus_paid', livemode: false, status: 'canceled', trial_start: null, trial_end: null, cancel_at_period_end: false,
          items: { data: [{ id: 'si_fixture', current_period_start: now - 86400, current_period_end: now, price: { id: 'price_pm' } }] } };
      },
      async subscription(): Promise<never> { throw new Error('Stripe unavailable'); },
    } };
    const paid = await subscribed('paid');
    const fresh = { email: 'paid@delete.fixture.invalid', sessionCreatedAt: new Date() };
    await assert.rejects(deleteAccount(db, paid.human, fresh, billing), (error: { status?: number }) => error.status === 502);
    assert.equal((await db.select().from(organizations).where(eq(organizations.id, paid.org.id)))[0].status, 'active');
    assert.equal((await db.select().from(users).where(eq(users.id, paid.human.id)))[0].email, 'paid@delete.fixture.invalid');
    failing = false;
    calls.length = 0;
    await deleteAccount(db, paid.human, fresh, billing);
    assert.deepEqual(calls, ['sub_paid:postset:account-deletion:sub_paid']);
    assert.equal((await db.select().from(billingSubscriptions).where(eq(billingSubscriptions.id, 'sub_paid')))[0].status, 'canceled');
    assert.equal((await db.select().from(organizations).where(eq(organizations.id, paid.org.id)))[0].status, 'deleted');

    const hosted = await subscribed('hosted');
    calls.length = 0;
    await deleteAccount(db, hosted.human, { email: 'hosted@delete.fixture.invalid', sessionCreatedAt: new Date() });
    assert.deepEqual(calls, []);
    assert.equal((await db.select().from(billingSubscriptions).where(eq(billingSubscriptions.id, 'sub_hosted')))[0].status, 'active');
    assert.equal((await db.select().from(organizations).where(and(eq(organizations.id, hosted.org.id), eq(organizations.status, 'deleted')))).length, 1);
    await assert.rejects(deleteAccount(db, hosted.human, { email: 'hosted@delete.fixture.invalid', sessionCreatedAt: new Date(Date.now() - 11 * 60_000) }),
      (error: { status?: number }) => error.status === 403);
  } finally {
    await close();
    await rm(storageDir, { recursive: true, force: true });
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
