import assert from 'node:assert/strict';
import test from 'node:test';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { makeApp } from '../apps/api/app.ts';
import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { loadConfig } from '../packages/config/index.ts';
import { connect } from '../packages/database/index.ts';

const fixtureUrl = process.env.POSTSET_TEST_DATABASE_URL;
const origin = 'http://localhost:3000';

test('Admins invite several people at once and change what each teammate can do', { skip: !fixtureUrl }, async () => {
  const name = `postset_members_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(fixtureUrl!, { max: 1 });
  const url = new URL(fixtureUrl!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const connection = connect(url.href, 5);
  try {
    await migrate(connection.db, { migrationsFolder: 'packages/database/migrations' });
    const config = loadConfig({ APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href }, 'node');
    const app = makeApp(connection.db, config, await createVault(randomToken()));
    const call = (path: string, value?: unknown, cookie?: string) => {
      const headers = new Headers();
      if (value !== undefined) headers.set('content-type', 'application/json');
      if (cookie) { headers.set('cookie', cookie); headers.set('origin', origin); }
      return app.request(origin + path, { method: value === undefined ? 'GET' : 'POST', body: value === undefined ? undefined : JSON.stringify(value), headers });
    };
    const signUp = async (email: string, person: string) => {
      const response = await call('/api/auth/sign-up/email', { email, name: person, password: 'a long fixture password' });
      return response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    };
    const owner = await signUp('owner@members.fixture.invalid', 'Owner');
    const setup = await call('/api/v1/onboarding', { name: 'Studio', timezone: 'UTC', bootstrapToken: await issueMaintenanceToken(connection.db, 'bootstrap') }, owner);
    const { workspace } = await setup.json();
    const members = async () => (await call(`/api/v1/workspaces/${workspace.id}/members`, undefined, owner)).json();

    // One request invites everyone with the same access; without mail it returns a link per person.
    const batch = await call(`/api/v1/workspaces/${workspace.id}/invitations/batch`, {
      people: [{ email: 'Maria@members.fixture.invalid', name: 'Maria' }, { email: 'diego@members.fixture.invalid' }], role: 'editor', canSelfApprove: true, send: true,
    }, owner);
    assert.equal(batch.status, 201);
    const sent = await batch.json();
    assert.equal(sent.emailed, false);
    assert.deepEqual(sent.invitations.map((link: { email: string }) => link.email), ['maria@members.fixture.invalid', 'diego@members.fixture.invalid']);
    assert.equal((await members()).invitations.length, 2);
    const duplicate = await call(`/api/v1/workspaces/${workspace.id}/invitations/batch`, {
      people: [{ email: 'a@members.fixture.invalid' }, { email: 'A@members.fixture.invalid' }], role: 'viewer',
    }, owner);
    assert.equal(duplicate.status, 400);

    // Accepting applies the invited role and auto-approve.
    const maria = await signUp('maria@members.fixture.invalid', 'Maria');
    const token = new URL(sent.invitations[0].url).hash.replace('#token=', '');
    assert.equal((await call('/api/v1/invitations/accept', { token }, maria)).status, 200);
    const joined = (await members()).members.find((member: { email: string }) => member.email === 'maria@members.fixture.invalid');
    assert.equal(joined.role, 'editor');
    assert.equal(joined.canSelfApprove, true);
    const path = `/api/v1/workspaces/${workspace.id}/members/${joined.id}`;

    // A teammate can't change roles; an Admin can promote and demote.
    assert.equal((await call(path, { role: 'viewer' }, maria)).status, 403);
    assert.equal((await call(path, { role: 'viewer', canSelfApprove: true }, owner)).status, 400);
    assert.equal((await call(path, { role: 'admin' }, owner)).status, 204);
    assert.equal((await members()).members.find((member: { id: string }) => member.id === joined.id).role, 'admin');
    assert.equal((await call(`${path}/remove`, {}, owner)).status, 409);
    assert.equal((await call(path, { role: 'supervisor' }, owner)).status, 204);
    const demoted = (await members()).members.find((member: { id: string }) => member.id === joined.id);
    assert.deepEqual([demoted.role, demoted.canSelfApprove], ['supervisor', false]);

    // The last Admin can't demote themselves, and removing someone keeps their account.
    const me = (await members()).members.find((member: { email: string }) => member.email === 'owner@members.fixture.invalid');
    assert.equal((await call(`/api/v1/workspaces/${workspace.id}/members/${me.id}`, { role: 'editor' }, owner)).status, 409);
    assert.equal((await call(`${path}/remove`, {}, owner)).status, 204);
    assert.equal((await members()).members.some((member: { id: string }) => member.id === joined.id), false);
  } finally {
    await connection.close();
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
  }
});
