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
const clientId = 'https://agent.fixture.invalid/client.json';
const redirect = 'https://agent.fixture.invalid/callback';

test('An agent that publishes client metadata joins with the access the admin picks at consent', { skip: !fixtureUrl }, async () => {
  const name = `postset_agents_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(fixtureUrl!, { max: 1 });
  const url = new URL(fixtureUrl!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const connection = connect(url.href, 5);
  try {
    await migrate(connection.db, { migrationsFolder: 'packages/database/migrations' });
    const config = loadConfig({ APP_URL: origin, AUTH_SECRET: randomToken(), DATABASE_URL: url.href }, 'node');
    const documents = new Map<string, unknown>([[clientId, { client_id: clientId, client_name: 'Fixture Agent', redirect_uris: [redirect] }]]);
    const egress = { validate: async () => {}, send: async () => 200, readDocument: async (target: string) => documents.get(target) };
    const app = makeApp(connection.db, config, await createVault(randomToken()), undefined, undefined, egress);
    const call = (path: string, value?: unknown, cookie?: string) => {
      const headers = new Headers();
      if (value !== undefined) headers.set('content-type', 'application/json');
      if (cookie) { headers.set('cookie', cookie); headers.set('origin', origin); }
      return app.request(origin + path, { method: value === undefined ? 'GET' : 'POST', body: value === undefined ? undefined : JSON.stringify(value), headers });
    };
    const register = await call('/api/auth/sign-up/email', { email: 'admin@agents.fixture.invalid', name: 'Admin', password: 'a long fixture password' });
    const cookie = register.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    const setup = await call('/api/v1/onboarding', { name: 'Studio', timezone: 'UTC', bootstrapToken: await issueMaintenanceToken(connection.db, 'bootstrap') }, cookie);
    const { workspace } = await setup.json();
    const parameters = (state: string) => ({
      response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge_method: 'S256',
      code_challenge: Buffer.from(randomToken(32)).toString('base64url').slice(0, 43), resource: origin + '/mcp', state,
    });

    // Denying a first request leaves nothing behind.
    const denied = await (await call('/api/v1/agents/consent', parameters('deny'), cookie)).json();
    assert.equal(denied.registration, true);
    assert.equal(denied.name, 'Fixture Agent');
    assert.deepEqual(denied.available.map((item: { name: string }) => item.name), ['Studio']);
    const refusal = new URL((await (await call('/api/v1/agents/consent/decision', { nonce: denied.nonce, approved: false }, cookie)).json()).url);
    assert.equal(refusal.searchParams.get('error'), 'access_denied');
    assert.equal((await (await call('/api/v1/access', undefined, cookie)).json()).credentials.length, 0);

    // Approving needs at least one workspace, then stores the chosen grant.
    const consent = await (await call('/api/v1/agents/consent', parameters('approve'), cookie)).json();
    assert.equal((await call('/api/v1/agents/consent/decision', { nonce: consent.nonce, approved: true }, cookie)).status, 400);
    const again = await (await call('/api/v1/agents/consent', parameters('approve'), cookie)).json();
    const approved = await call('/api/v1/agents/consent/decision', { nonce: again.nonce, approved: true, registration: {
      name: 'Content writer', workspaces: [{ workspaceId: workspace.id, role: 'editor', accountScope: null, canSelfApprove: true }],
    } }, cookie);
    assert.equal(approved.status, 200);
    const callback = new URL((await approved.json()).url);
    assert.match(callback.searchParams.get('code') ?? '', /^poc_/);
    const [agent] = (await (await call('/api/v1/access', undefined, cookie)).json()).credentials;
    assert.equal(agent.name, 'Content writer');
    assert.equal(agent.clientId, clientId);
    assert.deepEqual(agent.workspaces.map((grant: { role: string; canSelfApprove: boolean }) => [grant.role, grant.canSelfApprove]), [['editor', true]]);

    // The next authorization uses the stored grant instead of asking again.
    const known = await (await call('/api/v1/agents/consent', parameters('later'), cookie)).json();
    assert.equal(known.registration, false);
    assert.deepEqual(known.workspaces.map((item: { workspace: string }) => item.workspace), ['Studio']);
  } finally {
    await connection.close();
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
  }
});
