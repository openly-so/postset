import assert from 'node:assert/strict';
import test from 'node:test';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { connect } from '../packages/database/index.ts';
import { organizations, organizationMemberships, posts, postTargets, socialAccounts, users, workspaceMemberships, workspaces } from '../packages/database/schema.ts';
import {
  assignThread, deleteSavedReply, labelThread, listInbox, listSavedReplies, readThread, saveReply, storeInbound,
} from '../packages/inbox/service.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;

test('Inbox links comments to published posts, counts saved views, and keeps saved replies per workspace', { skip: !database }, async () => {
  const name = `postset_triage_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  try {
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    const [owner, editor] = await db.insert(users).values(['owner', 'editor'].map(id => ({
      id, name: id, email: `${id}@triage.fixture.invalid`, emailVerified: true,
    }))).returning();
    const [organization] = await db.insert(organizations).values({ name: 'Studio', slug: 'studio', createdBy: owner.id }).returning();
    await db.insert(organizationMemberships).values([
      { userId: owner.id, role: 'admin', organizationId: organization.id },
      { userId: editor.id, role: 'member', organizationId: organization.id },
    ]);
    const [workspace] = await db.insert(workspaces).values({
      name: 'Studio', slug: 'studio', organizationId: organization.id, timezone: 'UTC', createdBy: owner.id,
    }).returning();
    await db.insert(workspaceMemberships).values({ userId: editor.id, workspaceId: workspace.id, organizationId: organization.id, role: 'editor' });
    const [account] = await db.insert(socialAccounts).values({
      workspaceId: workspace.id, organizationId: organization.id, provider: 'x', externalId: '18', label: 'Studio', status: 'connected', scopes: [], credentials: 'sealed-fixture',
    }).returning();
    const [post] = await db.insert(posts).values({
      workspaceId: workspace.id, organizationId: organization.id, createdBy: owner.id, body: 'Launch day', status: 'published',
    }).returning();
    const [target] = await db.insert(postTargets).values({
      postId: post.id, accountId: account.id, workspaceId: workspace.id, organizationId: organization.id, accountGeneration: 1,
      body: 'Launch day', status: 'published', externalId: '500', publishedAt: new Date('2026-03-10T08:00:00Z'),
    }).returning();

    await db.transaction(async tx => {
      await storeInbound(tx, account, { id: '501', thread: '500', post: '500', body: 'Does it work with Docker?', author: 'maya', createdAt: new Date('2026-03-11T08:00:00Z') });
      await storeInbound(tx, account, { id: '600', thread: '600', body: 'Hello @studio', author: 'guest', createdAt: new Date('2026-03-11T09:00:00Z') });
    });
    const listed = await listInbox(db, owner, { status: 'open', sort: 'latest', workspaceId: workspace.id }, 'self-hosted');
    const comment = listed.threads.find(thread => thread.author === 'maya')!;
    const mention = listed.threads.find(thread => thread.author === 'guest')!;
    assert.equal(comment.kind, 'comment');
    assert.equal(comment.postTargetId, target.id);
    assert.equal(mention.kind, 'mention');
    assert.deepEqual(listed.counts, { open: 2, mine: 0, unassigned: 2, leads: 0, done: 0, unread: 2 });
    assert.equal(listed.accounts[account.id], 2);

    const detail = await readThread(db, owner, comment.id, 'self-hosted');
    assert.equal(detail.post?.body, 'Launch day');
    assert.equal(detail.post?.externalId, '500');

    await labelThread(db, editor, comment.id, 'lead', 'self-hosted');
    await assignThread(db, owner, comment.id, { userId: editor.id }, 'self-hosted');
    const leads = await listInbox(db, editor, { status: 'open', sort: 'latest', view: 'leads', workspaceId: workspace.id }, 'self-hosted');
    assert.deepEqual(leads.threads.map(thread => thread.id), [comment.id]);
    const mine = await listInbox(db, editor, { status: 'open', sort: 'latest', view: 'mine', workspaceId: workspace.id }, 'self-hosted');
    assert.deepEqual(mine.threads.map(thread => thread.id), [comment.id]);
    assert.equal(mine.counts.unassigned, 1);
    assert.equal((await readThread(db, owner, comment.id, 'self-hosted')).conversation.assignee, 'editor');

    const pricing = await saveReply(db, owner, workspace.id, { title: 'Pricing', body: 'One flat price.' }, 'self-hosted');
    const own = await saveReply(db, editor, workspace.id, { title: 'Docker', body: 'Yes, with Compose.' }, 'self-hosted');
    assert.deepEqual((await listSavedReplies(db, editor, workspace.id, 'self-hosted')).map(item => item.title), ['Docker', 'Pricing']);
    await assert.rejects(deleteSavedReply(db, editor, workspace.id, pricing.id, 'self-hosted'));
    await deleteSavedReply(db, editor, workspace.id, own.id, 'self-hosted');
    await deleteSavedReply(db, owner, workspace.id, pricing.id, 'self-hosted');
    assert.deepEqual(await listSavedReplies(db, owner, workspace.id, 'self-hosted'), []);
  } finally {
    await close();
    await admin.unsafe(`drop database if exists "${name}" with (force)`);
    await admin.end();
  }
});
