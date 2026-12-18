import assert from 'node:assert/strict';
import test from 'node:test';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { eq } from 'drizzle-orm';
import { acceptInvitation, createOrganization, inviteMember, mutableWorkspace, organizationFor, workspaceAccess, type Human } from '../packages/application/identity.ts';
import { socialAccountById } from '../packages/application/social.ts';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { connect } from '../packages/database/index.ts';
import { withRequestCache } from '../packages/database/request-cache.ts';
import { and } from 'drizzle-orm';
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

    // mutableWorkspace must re-check access after the workspace lock, not reuse a pre-lock cached read.
    const blockerConnection = connect(url.href, 2);
    try {
      const blocker = blockerConnection.db.transaction(async tx => {
        await tx.update(workspaces).set({ updatedAt: new Date() }).where(eq(workspaces.id, workspace.id));
        await tx.delete(workspaceMemberships).where(and(eq(workspaceMemberships.workspaceId, workspace.id), eq(workspaceMemberships.userId, editor.id)));
        await new Promise(resolve => setTimeout(resolve, 200));
      });
      await new Promise(resolve => setTimeout(resolve, 30));
      await withRequestCache(async () => {
        await assert.rejects(db.transaction(tx => mutableWorkspace(tx, human, workspace.id, 'compose')), /Workspace not found/);
      });
      await blocker;
    } finally {
      await blockerConnection.close();
    }

    const [newOwner] = await db.insert(users).values({ id: 'new-owner', name: 'New Owner', email: 'new-owner@optimizations.fixture.invalid', emailVerified: true }).returning();
    const newOwnerHuman: Human = { id: newOwner.id, name: newOwner.name, email: newOwner.email, emailVerified: true };
    await withRequestCache(async () => {
      assert.equal(await organizationFor(db, newOwnerHuman), undefined);
      const created = await createOrganization(db, newOwnerHuman, { name: 'Fresh Studio', timezone: 'UTC' }, 'cloud');
      const member = await organizationFor(db, newOwnerHuman);
      assert.equal(member?.organizationId, created.organizationId);
    });

    const [invitee] = await db.insert(users).values({ id: 'invitee', name: 'Invitee', email: 'invitee@optimizations.fixture.invalid', emailVerified: true }).returning();
    const inviteeHuman: Human = { id: invitee.id, name: invitee.name, email: invitee.email, emailVerified: true };
    const ownerHuman: Human = { id: owner.id, name: owner.name, email: owner.email, emailVerified: true };
    const token = await inviteMember(db, ownerHuman, workspace.id, { email: invitee.email, role: 'editor', accountScope: null, canSelfApprove: false });
    await withRequestCache(async () => {
      assert.equal(await organizationFor(db, inviteeHuman), undefined);
      await acceptInvitation(db, inviteeHuman, token);
      const member = await organizationFor(db, inviteeHuman);
      assert.equal(member?.organizationId, org.id);
    });
  } finally {
    await close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
