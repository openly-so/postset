import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { beginConnection, finishConnection } from '../packages/application/social.ts';
import { createDraft } from '../packages/application/drafts.ts';
import { listWorkspaces } from '../packages/application/identity.ts';
import { objectKey } from '../packages/application/media.ts';
import { decideTransfer, listTrash, purgeTrash, requestTransfer, restoreTrash, trashWorkspace } from '../packages/application/workspace-lifecycle.ts';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { connect } from '../packages/database/index.ts';
import { campaigns, inboxMessages, inboxThreads, mediaAssets, organizations, organizationMemberships, postMedia, posts, savedReplies, sessions,
  socialAccounts, users, workspaceMemberships, workspaces } from '../packages/database/schema.ts';
import { enableInbox, listInbox, markThreadRead, queueReply, readThread, resolveThread } from '../packages/inbox/service.ts';
import { deliverReply, syncInbox } from '../packages/inbox/worker.ts';
import { visibleSignals } from '../packages/realtime/access.ts';
import { xAdapter } from '../packages/social/x.ts';
import { incomingSocial } from '../apps/api/incoming-social.ts';
import { loadConfig } from '../packages/config/index.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;

test('Inbox deduplicates mentions and replies, realtime checks current scope, and workspace transfer preserves access boundaries', { skip: !database }, async () => {
  const name = `postset_workspaces_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  try {
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    const [owner, recipient, editor] = await db.insert(users).values(['owner', 'recipient', 'editor'].map(id => ({
      id, name: id, email: `${id}@workspace.fixture.invalid`, emailVerified: true,
    }))).returning();
    const [source, destination] = await db.insert(organizations).values([owner, recipient].map(human => ({
      name: human.name, slug: human.name, createdBy: human.id,
    }))).returning();
    await db.insert(organizationMemberships).values([
      { userId: owner.id, role: 'admin', organizationId: source.id },
      { userId: recipient.id, role: 'admin', organizationId: destination.id },
      { userId: editor.id, role: 'member', organizationId: source.id },
    ]);
    const [workspace] = await db.insert(workspaces).values({
      name: 'Project', slug: 'project', organizationId: source.id, timezone: 'UTC', createdBy: owner.id,
    }).returning();
    const vault = await createVault(randomToken());
    let replyCalls = 0;
    const adapter = xAdapter(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/2/oauth2/token') return Response.json({
        access_token: 'fixture', expires_in: 3600, scope: 'tweet.read tweet.write users.read offline.access',
      });
      if (url.pathname === '/2/users/me') return Response.json({ data: { id: '18', name: 'Studio', username: 'studio' } });
      if (url.pathname === '/2/users/18/mentions') return Response.json({
        data: [
          { id: '107', text: 'Hello @studio', author_id: '19', conversation_id: '107', created_at: '2026-03-11T08:30:00Z' },
          { id: '107', text: 'Hello @studio', author_id: '19', conversation_id: '107', created_at: '2026-03-11T08:30:00Z' },
        ], meta: { newest_id: '107' }, includes: { users: [{ id: '19', username: 'guest' }] },
      });
      assert.equal(url.pathname, '/2/tweets');
      assert.deepEqual(JSON.parse(String(init?.body)).reply, { in_reply_to_tweet_id: '107' });
      replyCalls++;
      return Response.json({ data: { id: '108' } }, { status: 201 });
    });
    const config = { appUrl: 'https://postset.fixture.invalid', social: { x: { id: 'fixture', secret: 'fixture' } } };
    const runtime = { vault, adapters: { x: adapter }, config, mode: 'self-hosted' as const };
    const auth = new URL(await beginConnection(db, owner, workspace.id, 'x', runtime));
    const { accountId } = await finishConnection(db, owner, 'x', auth.searchParams.get('state')!, 'code', runtime);
    assert.ok(accountId);
    await db.insert(workspaceMemberships).values({ workspaceId: workspace.id, organizationId: source.id,
      userId: editor.id, role: 'editor', accountScope: [] });
    await db.insert(sessions).values({ id: 'editor-session', token: 'editor-session-fixture', userId: editor.id, expiresAt: new Date(Date.now() + 60000) });
    const subscription = { sessionId: 'editor-session', userId: editor.id, organizationId: source.id };
    const signals = [{ workspaceId: workspace.id, accountId, inbox: true }];
    assert.equal(await visibleSignals(db, subscription, signals, false), 'hidden');
    assert.equal((await enableInbox(db, owner, workspace.id, accountId, true, 'self-hosted', runtime)).enabled, true);
    assert.equal(await syncInbox(db, runtime), true);
    assert.equal((await db.select().from(inboxThreads)).length, 1);
    const webhook = incomingSocial(db, loadConfig({
      APP_URL: config.appUrl, AUTH_SECRET: randomToken(), DATABASE_URL: url.href,
      X_CLIENT_ID: config.social.x.id, X_CLIENT_SECRET: config.social.x.secret,
    }, 'node'));
    const signed = (body: string) => 'sha256=' + createHmac('sha256', config.social.x.secret).update(body).digest('base64');
    const header = 'x-twitter-webhooks-signature-oauth2';
    const crc = 'u'.repeat(48);
    const challenge = `crc_token=${crc}&nonce=fixture`;
    assert.equal((await webhook.request('/webhooks/x?' + challenge)).status, 401);
    const answer = await webhook.request('/webhooks/x?' + challenge, { headers: { [header]: signed(challenge) } });
    assert.deepEqual(await answer.json(), { response_token: signed(crc) });
    const inbound = JSON.stringify({ data: {
      created_at: new Date().toISOString(), event_type: 'post.mention.create', filter: { user_id: '18' },
      payload: { id: '107', conversation_id: '107', text: 'Hello @studio', author_id: '19', created_at: '2026-03-11T08:30:00Z' },
    } });
    assert.equal((await webhook.request('/webhooks/x', { method: 'POST', headers: { [header]: signed(inbound) }, body: inbound + ' ' })).status, 401);
    assert.equal((await webhook.request('/webhooks/x', { method: 'POST', headers: { [header]: signed(inbound) }, body: inbound })).status, 204);
    assert.equal((await db.select().from(inboxMessages)).length, 1);
    const [thread] = (await listInbox(db, owner, { status: 'open', sort: 'latest' }, 'self-hosted')).threads;
    assert.equal(thread.unread, true);
    await markThreadRead(db, owner, thread.id, 'self-hosted');
    assert.equal((await listInbox(db, owner, { status: 'open', sort: 'latest' }, 'self-hosted')).threads[0].unread, false);
    const secure = await listInbox(db, editor, { status: 'open', sort: 'latest' }, 'self-hosted');
    assert.deepEqual(secure.threads, []);
    await assert.rejects(readThread(db, editor, thread.id, 'self-hosted'), /not found/);
    await db.update(workspaceMemberships).set({ accountScope: [accountId] }).where(eq(workspaceMemberships.userId, editor.id));
    assert.equal((await listInbox(db, editor, { status: 'open', sort: 'latest' }, 'self-hosted')).threads[0].unread, true);
    assert.equal(await visibleSignals(db, subscription, signals, false), 'visible');
    const message = (await readThread(db, editor, thread.id, 'self-hosted')).messages[0];
    const reply = { text: 'Welcome!', replyTo: message.id, requestId: crypto.randomUUID() };
    const result = await queueReply(db, editor, thread.id, reply, 'self-hosted', runtime);
    assert.equal((await queueReply(db, editor, thread.id, reply, 'self-hosted', runtime)).id, result.id);
    assert.equal(await deliverReply(db, runtime), true);
    assert.equal(await deliverReply(db, runtime), false);
    assert.equal(replyCalls, 1);
    await resolveThread(db, owner, thread.id, true, 'self-hosted');
    assert.deepEqual((await listInbox(db, owner, { status: 'open', sort: 'latest' }, 'self-hosted')).threads, []);
    const [file] = await db.insert(mediaAssets).values({ workspaceId: workspace.id, organizationId: source.id, createdBy: owner.id,
      filename: 'cover.jpg', mimeType: 'image/jpeg', sha256: '0'.repeat(64), size: 10, status: 'ready', expiresAt: new Date(),
    }).returning();
    const draft = await createDraft(db, owner, { workspaceId: workspace.id, body: 'Keep this draft', mediaIds: [file.id] });
    const scope = { workspaceId: workspace.id, organizationId: source.id, createdBy: owner.id };
    const [campaign] = await db.insert(campaigns).values({ ...scope, name: 'Launch', color: '#123456' }).returning();
    await db.update(posts).set({ campaignId: campaign.id }).where(eq(posts.id, draft.id));
    const [replyTemplate] = await db.insert(savedReplies).values({ ...scope, title: 'Greeting', body: 'Hello!' }).returning();
    const transfer = await requestTransfer(db, owner, workspace.id, recipient.email);
    await assert.rejects(requestTransfer(db, owner, workspace.id, recipient.email), /already has a pending transfer/);
    await assert.rejects(decideTransfer(db, owner, transfer.id, 'accept', 'self-hosted'), /not found/);
    await db.update(inboxMessages).set({ status: 'outcome_unknown' }).where(eq(inboxMessages.id, result.id));
    await assert.rejects(decideTransfer(db, recipient, transfer.id, 'accept', 'self-hosted'), /uncertain results/);
    await db.update(inboxMessages).set({ status: 'sent' }).where(eq(inboxMessages.id, result.id));
    assert.equal((await decideTransfer(db, recipient, transfer.id, 'accept', 'self-hosted')).status, 'accepted');
    assert.equal((await decideTransfer(db, recipient, transfer.id, 'accept', 'self-hosted')).status, 'accepted');
    assert.deepEqual(await listWorkspaces(db, owner), []);
    assert.equal(await visibleSignals(db, subscription, signals, false), 'hidden');
    assert.equal((await listWorkspaces(db, recipient))[0].id, workspace.id);
    assert.equal((await listWorkspaces(db, recipient))[0].status, 'archived');
    assert.equal((await db.select().from(socialAccounts))[0].credentials, null);
    assert.equal((await db.select().from(postMedia).where(eq(postMedia.postId, draft.id)))[0].organizationId, destination.id);
    assert.equal((await db.select().from(campaigns).where(eq(campaigns.id, campaign.id)))[0].organizationId, destination.id);
    assert.equal((await db.select().from(posts).where(eq(posts.id, draft.id)))[0].campaignId, campaign.id);
    assert.equal((await db.select().from(savedReplies).where(eq(savedReplies.id, replyTemplate.id)))[0].organizationId, destination.id);
    assert.equal(objectKey((await db.select().from(mediaAssets))[0]), objectKey(file));
    assert.equal((await readThread(db, recipient, thread.id, 'self-hosted')).messages.length, 2);
    await assert.rejects(trashWorkspace(db, recipient, workspace.id, 'wrong'), /exactly/);
    await trashWorkspace(db, recipient, workspace.id, workspace.name);
    assert.equal((await listTrash(db, recipient)).length, 1);
    assert.deepEqual(await listWorkspaces(db, recipient), []);
    await restoreTrash(db, recipient, workspace.id, 'self-hosted');
    assert.equal((await listWorkspaces(db, recipient))[0].status, 'archived');
    await trashWorkspace(db, recipient, workspace.id, workspace.name);
    const deleted: string[] = [];
    assert.equal(await purgeTrash(db, { async get() { return null; }, async put() {}, async delete(key) { deleted.push(key); } },
      new Date(Date.now() + 31 * 86400000)), true);
    assert.deepEqual(deleted, [objectKey(file)]);
    assert.deepEqual(await db.select().from(workspaces), []);
  } finally {
    await close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
