import assert from 'node:assert/strict';
import test from 'node:test';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { eq } from 'drizzle-orm';
import { workspaceAccess, type Human } from '../packages/application/identity.ts';
import { socialAccountById } from '../packages/application/social.ts';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { connect } from '../packages/database/index.ts';
import { withRequestCache } from '../packages/database/request-cache.ts';
import { organizationMemberships, organizations, socialAccounts, users, workspaceMemberships, workspaces } from '../packages/database/schema.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;

test('request-scoped identity and account memoization keeps authorization checks and request isolation', { skip: !database }, async () => {
  const name = `postset_optimizations_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  try {
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    const [owner, editor] = await db.insert(users).values(['owner', 'editor'].map(id => ({
      id, name: id, email: `${id}@optimizations.fixture.invalid`, emailVerified: true,
    }))).returning();
    const [org] = await db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: owner.id }).returning();
    await db.insert(organizationMemberships).values([
      { userId: owner.id, organizationId: org.id, role: 'admin' },
      { userId: editor.id, organizationId: org.id, role: 'member' },
    ]);
    const [workspace] = await db.insert(workspaces).values({ name: 'Desk', slug: 'desk', timezone: 'UTC', createdBy: owner.id, organizationId: org.id }).returning();
    await db.insert(workspaceMemberships).values({ workspaceId: workspace.id, organizationId: org.id, userId: editor.id, role: 'editor', canSelfApprove: false });
    const human: Human = { id: editor.id, name: editor.name, email: editor.email, emailVerified: true };
    const vault = await createVault(randomToken());
    const [account] = await db.insert(socialAccounts).values({ workspaceId: workspace.id, organizationId: org.id, provider: 'bluesky',
      externalId: 'did:plc:optimizationsfixture', status: 'connected', label: 'Editor account', username: 'editor', scopes: ['atproto'],
      credentials: await vault.seal(JSON.stringify({ accessToken: 'fixture', scopes: ['atproto'], expiresAt: Date.now() + 60000 }), 'fixture'),
    }).returning();

    await withRequestCache(async () => {
      const first = await workspaceAccess(db, human, workspace.id, 'compose');
      const second = await workspaceAccess(db, human, workspace.id, 'compose');
      assert.equal(first.role, 'editor');
      assert.equal(second.role, 'editor');
      await assert.rejects(workspaceAccess(db, human, workspace.id, 'manage'), /role/);

      const cached = await socialAccountById(db, account.id);
      assert.equal(cached?.status, 'connected');
      await db.update(socialAccounts).set({ status: 'disconnected' }).where(eq(socialAccounts.id, account.id));
      assert.equal((await socialAccountById(db, account.id))?.status, 'connected');
    });

    const fresh = await withRequestCache(() => socialAccountById(db, account.id));
    assert.equal(fresh?.status, 'disconnected');
  } finally {
    await close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
