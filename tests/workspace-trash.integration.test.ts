import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { listWorkspaces, workspaceAccess } from '../packages/application/identity.ts';
import { purgeTrash, restoreTrash, trashWorkspace } from '../packages/application/workspace-lifecycle.ts';
import { connect } from '../packages/database/index.ts';
import { organizations, organizationMemberships, users, workspaceMemberships, workspaces } from '../packages/database/schema.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;

test('trash and restore preserve workspace members, roles, permissions and account scopes', { skip: !database }, async () => {
  const name = `postset_trash_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  try {
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    const [owner, supervisor, editor, viewer] = await db.insert(users).values(['owner', 'supervisor', 'editor', 'viewer'].map(id => ({
      id, name: id, email: `${id}@trash.fixture.invalid`, emailVerified: true,
    }))).returning();
    const [organization] = await db.insert(organizations).values({ name: 'Org', slug: 'org', createdBy: owner.id }).returning();
    await db.insert(organizationMemberships).values([owner, supervisor, editor, viewer].map(user => ({
      userId: user.id, organizationId: organization.id, role: user.id === owner.id ? 'admin' as const : 'member' as const,
    })));
    const [workspace] = await db.insert(workspaces).values({
      name: 'Project', slug: 'project', organizationId: organization.id, timezone: 'UTC', createdBy: owner.id,
    }).returning();
    const accountId = crypto.randomUUID();
    await db.insert(workspaceMemberships).values([
      { userId: supervisor.id, workspaceId: workspace.id, organizationId: organization.id, role: 'supervisor', accountScope: null },
      { userId: editor.id, workspaceId: workspace.id, organizationId: organization.id, role: 'editor', accountScope: [accountId], canSelfApprove: true },
      { userId: viewer.id, workspaceId: workspace.id, organizationId: organization.id, role: 'viewer', accountScope: [] },
    ]);
    const membersBefore = await db.select().from(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, workspace.id)).orderBy(workspaceMemberships.userId);
    await trashWorkspace(db, owner, workspace.id, workspace.name);
    for (const user of [supervisor, editor, viewer]) {
      assert.deepEqual(await listWorkspaces(db, user), []);
      await assert.rejects(workspaceAccess(db, user, workspace.id), /not found/);
    }
    await restoreTrash(db, owner, workspace.id, 'self-hosted');
    assert.deepEqual(await db.select().from(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, workspace.id)).orderBy(workspaceMemberships.userId), membersBefore);
    for (const [user, role, accountScope, canSelfApprove] of [
      [supervisor, 'supervisor', null, false], [editor, 'editor', [accountId], true], [viewer, 'viewer', [], false],
    ] as const) {
      const access = await workspaceAccess(db, user, workspace.id);
      assert.equal(access.status, 'archived');
      assert.equal(access.role, role);
      assert.deepEqual(access.accountScope, accountScope);
      assert.equal(access.canSelfApprove, canSelfApprove);
    }
    await assert.rejects(workspaceAccess(db, viewer, workspace.id, 'compose'), /Permission denied/);
    await trashWorkspace(db, owner, workspace.id, workspace.name);
    assert.equal(await purgeTrash(db, { async get() { return null; }, async put() {}, async delete() {} }, new Date(Date.now() + 31 * 86400000)), true);
    assert.deepEqual(await db.select().from(workspaceMemberships), []);
  } finally {
    await close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
