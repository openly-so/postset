import { adminPage, type PageInput } from '../application/admin-pagination.ts';
import { writeOnce, type Idempotency } from '../application/idempotency.ts';
import { and, asc, desc, eq, ilike, inArray, isNull, isNotNull, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { capabilityFor, onlyHuman, requireScope } from '../application/access.ts';
import { AppError, listWorkspaces, mutableWorkspace, requireWorkspaceOperation, workspaceAccess, type Human } from '../application/identity.ts';
import { canAccessAccount, inboxProvider, requireInboxSync, requireInboxProvider, directMessageProvider, type SocialServices } from '../application/social.ts';
import { requireInboxAccess } from '../application/workspace-capabilities.ts';
import { entitlement } from '../billing/service.ts';
import type { CreditPolicy } from '../billing/policy.ts';
import { reconcileCredits } from '../billing/usage.ts';
import type { conversationPageInput, inboxFilters, replyInput } from '../contracts/inbox.ts';
import type { reconcileInput } from '../contracts/publishing.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { accessCredentials, accessWorkspaceGrants, auditLogs, inboxMessages, inboxReadMarks, inboxSync, inboxThreads, mediaAssets, organizationMemberships, postMedia, postTargets, posts, savedReplies, socialAccounts, users, workspaces } from '../database/schema.ts';
import { publishEvent } from '../publishing/state.ts';
import { dmId } from '../social/direct-messages.ts';
import type { DirectMessage, InboundMessage } from '../social/provider.ts';

type Mode = 'self-hosted' | 'cloud';
type Store = Database | DatabaseTransaction;
type Account = typeof socialAccounts.$inferSelect;

/** Conversations assigned to the caller: an agent's own assignments, or the signed-in member's (an API key acts as its owner). */
function assignedToCaller(human: Human) {
  return human.delegation?.kind === 'agent'
    ? eq(inboxThreads.assignedAgentId, human.delegation.id)
    : eq(inboxThreads.assignedTo, human.id);
}

const unassignedThread = and(isNull(inboxThreads.assignedTo), isNull(inboxThreads.assignedAgentId));

async function access(db: Store, human: Human, workspaceId: string, mode: Mode, write: boolean) {
  const role = await workspaceAccess(db, human, workspaceId, write ? 'compose' : 'read');
  const capabilities = await entitlement(db, role.organizationId, mode);
  requireInboxAccess(role, capabilities.inbox);
  return role;
}

export async function listInbox(db: Database, human: Human, filter: z.infer<typeof inboxFilters>, mode: Mode) {
  requireScope(human, 'inbox:read');
  const member = filter.workspaceId
    ? [await access(db, human, filter.workspaceId, mode, false)]
    : (await listWorkspaces(db, human)).filter(workspace => workspace.role !== 'viewer');
  const empty = { open: 0, mine: 0, unassigned: 0, leads: 0, done: 0, unread: 0 };
  if (!member.length || !(await entitlement(db, member[0].organizationId, mode)).inbox) return { threads: [], counts: empty, accounts: {} };
  const clauses = member.map(item => and(eq(inboxThreads.workspaceId, item.id),
    item.accountScope === null ? undefined : inArray(inboxThreads.accountId, item.accountScope)));
  const scope = and(eq(inboxThreads.organizationId, member[0].organizationId), or(...clauses),
    human.delegation ? sql`${socialAccounts.provider} <> 'google_business'` : undefined);
  const view = filter.view;
  const matches = filter.query ? `%${filter.query.replace(/[\\%_]/g, character => '\\' + character)}%` : undefined;
  const unread = sql`(${inboxReadMarks.readAt} is null or ${inboxReadMarks.readAt} < ${inboxThreads.updatedAt})`;
  const rows = await db.select({ thread: inboxThreads, provider: socialAccounts.provider, account: socialAccounts.label, readAt: inboxReadMarks.readAt })
    .from(inboxThreads).innerJoin(socialAccounts, eq(inboxThreads.accountId, socialAccounts.id))
    .leftJoin(inboxReadMarks, and(eq(inboxReadMarks.threadId, inboxThreads.id), eq(inboxReadMarks.userId, human.id)))
    .where(and(scope,
      filter.accountId ? eq(inboxThreads.accountId, filter.accountId) : undefined,
      filter.kind ? eq(inboxThreads.kind, filter.kind) : undefined,
      view === 'done' || (!view && filter.status === 'resolved') ? isNotNull(inboxThreads.resolvedAt)
        : view || filter.status === 'open' ? isNull(inboxThreads.resolvedAt) : undefined,
      view === 'mine' ? assignedToCaller(human) : view === 'unassigned' ? unassignedThread : undefined,
      view === 'leads' ? eq(inboxThreads.label, 'lead') : undefined,
      matches ? or(ilike(inboxThreads.author, matches), ilike(inboxThreads.snippet, matches)) : undefined,
    )).orderBy(filter.sort === 'oldest' ? asc(inboxThreads.updatedAt) : desc(inboxThreads.updatedAt)).limit(150);
  const tallies = await db.select({
    accountId: inboxThreads.accountId,
    open: sql<number>`count(*) filter (where ${inboxThreads.resolvedAt} is null)::int`,
    mine: sql<number>`count(*) filter (where ${inboxThreads.resolvedAt} is null and ${assignedToCaller(human)})::int`,
    unassigned: sql<number>`count(*) filter (where ${inboxThreads.resolvedAt} is null and ${unassignedThread})::int`,
    leads: sql<number>`count(*) filter (where ${inboxThreads.resolvedAt} is null and ${inboxThreads.label} = 'lead')::int`,
    done: sql<number>`count(*) filter (where ${inboxThreads.resolvedAt} is not null)::int`,
    unread: sql<number>`count(*) filter (where ${inboxThreads.resolvedAt} is null and ${unread})::int`,
  }).from(inboxThreads).innerJoin(socialAccounts, eq(inboxThreads.accountId, socialAccounts.id))
    .leftJoin(inboxReadMarks, and(eq(inboxReadMarks.threadId, inboxThreads.id), eq(inboxReadMarks.userId, human.id)))
    .where(scope).groupBy(inboxThreads.accountId);
  const counts = { ...empty };
  const accounts: Record<string, number> = {};
  for (const { accountId, ...row } of tallies) {
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] += row[key];
    accounts[accountId] = row.unread;
  }
  return { threads: rows.map(({ thread, readAt, ...item }) => ({ ...thread, ...item, unread: !readAt || readAt < thread.updatedAt })), counts, accounts };
}

export async function markThreadRead(db: Database, human: Human, threadId: string, mode: Mode) {
  onlyHuman(human);
  await db.transaction(async tx => {
    const { thread } = await threadAccess(tx, human, threadId, mode, false);
    await tx.insert(inboxReadMarks).values({ threadId, userId: human.id, readAt: thread.updatedAt })
      .onConflictDoUpdate({ target: [inboxReadMarks.threadId, inboxReadMarks.userId],
        set: { readAt: sql`greatest(${inboxReadMarks.readAt}, excluded.read_at)` } });
  });
}

async function threadAccess(db: Store, human: Human, threadId: string, mode: Mode, write: boolean, workspaceId?: string) {
  const [thread] = await db.select().from(inboxThreads).where(and(eq(inboxThreads.id, threadId),
    workspaceId ? eq(inboxThreads.workspaceId, workspaceId) : undefined));
  if (!thread) throw new AppError(404, 'Conversation not found.');
  const workspace = await access(db, human, thread.workspaceId, mode, write);
  if (workspace.organizationId !== thread.organizationId || !canAccessAccount(workspace, thread.accountId)) {
    throw new AppError(404, 'Conversation not found.');
  }
  if (human.delegation) {
    const [account] = await db.select({ provider: socialAccounts.provider }).from(socialAccounts).where(eq(socialAccounts.id, thread.accountId));
    if (account?.provider === 'google_business') throw new AppError(404, 'Conversation not found.');
  }
  return { thread, workspace };
}

async function mutableThreadWorkspace(tx: DatabaseTransaction, human: Human, thread: typeof inboxThreads.$inferSelect, operation: 'compose' | 'approve' | 'manage') {
  const workspace = await mutableWorkspace(tx, human, thread.workspaceId, operation);
  if (workspace.organizationId !== thread.organizationId || !canAccessAccount(workspace, thread.accountId)) {
    throw new AppError(404, 'Conversation not found.');
  }
  return workspace;
}

function requireOpenConversation(thread: Pick<typeof inboxThreads.$inferSelect, 'resolvedAt'> | undefined) {
  if (!thread || thread.resolvedAt) throw new AppError(409, 'Reopen this conversation before replying.', 'conversation_closed');
}

function requireReplyAccount(account: Account | undefined, mode: Mode, policy?: CreditPolicy) {
  if (!account || account.status !== 'connected') {
    throw new AppError(409, 'Reconnect this account before replying.', 'account_unavailable');
  }
  if (!account.inboxEnabled) throw new AppError(409, 'Enable Inbox for this account before replying.', 'inbox_disabled');
  if (mode === 'cloud' && policy?.costs[account.provider]?.reply === undefined) {
    throw new AppError(409, 'Cloud reply execution is unavailable for this account.', 'reply_unavailable');
  }
  return account;
}

export async function latestIncoming(store: Store, threadId: string) {
  const [message] = await store.select({ createdAt: inboxMessages.createdAt }).from(inboxMessages).where(and(
    eq(inboxMessages.threadId, threadId), eq(inboxMessages.direction, 'inbound'),
  )).orderBy(desc(inboxMessages.createdAt)).limit(1);
  return message?.createdAt;
}

function requireMessagingWindow(windowMs: number | undefined, incomingAt: Date | undefined) {
  if (windowMs && (!incomingAt || Date.now() >= incomingAt.getTime() + windowMs)) {
    throw new AppError(409, 'Wait for a new incoming message before replying. The provider messaging window is closed.',
      'messaging_window_closed');
  }
}

function threadActions(human: Human, workspace: Awaited<ReturnType<typeof access>>, thread: typeof inboxThreads.$inferSelect,
  account: Account | undefined, mode: Mode, services?: SocialServices, incomingAt?: Date) {
  return {
    reply: capabilityFor(() => {
      requireScope(human, 'inbox:reply');
      requireWorkspaceOperation(workspace, 'compose');
      requireOpenConversation(thread);
      requireReplyAccount(account, mode, services?.config.policy);
      if (services) {
        if (thread.kind === 'message') requireMessagingWindow(directMessageProvider(account, services, 'send').inbox.windowMs, incomingAt);
        else inboxProvider(account, services);
      }
    }),
    resolve: capabilityFor(() => { requireScope(human, 'inbox:resolve'); requireWorkspaceOperation(workspace, 'compose'); }),
    assign: capabilityFor(() => { requireScope(human, 'inbox:assign'); requireWorkspaceOperation(workspace, 'approve'); }),
    reconcile: capabilityFor(() => { onlyHuman(human); requireWorkspaceOperation(workspace, 'manage'); }),
  };
}

const conversationKinds = {
  comment_thread: 'comment', direct_message: 'message', review: 'review', reply_thread: 'mention',
} as const;
const conversationType = { comment: 'comment_thread', message: 'direct_message', review: 'review', mention: 'reply_thread' } as const;

function conversationView(thread: typeof inboxThreads.$inferSelect, provider: string, account: string) {
  const { id, workspaceId, accountId, kind, author, snippet, assignedTo, assignedAgentId, resolvedAt, updatedAt } = thread;
  return { id, workspaceId, accountId, provider, account, type: conversationType[kind], author, snippet, assignedTo, assignedAgentId, resolvedAt, updatedAt };
}

export async function listConversations(db: Database, human: Human, workspaceId: string, filter: z.infer<typeof conversationPageInput>,
  mode: Mode, services: SocialServices) {
  requireScope(human, 'inbox:read');
  const workspace = await access(db, human, workspaceId, mode, false);
  const page = await adminPage(services.vault, ['inbox-conversations', workspace.id, human.id, human.delegation?.id ?? '',
    filter.accountId ?? '', filter.type ?? '', filter.status, filter.assignee ?? ''], filter, inboxThreads.updatedAt, inboxThreads.id);
  const rows = await db.select({ thread: inboxThreads, provider: socialAccounts.provider, account: socialAccounts.label, cursorTime: page.cursorTime })
    .from(inboxThreads).innerJoin(socialAccounts, eq(inboxThreads.accountId, socialAccounts.id))
    .where(and(eq(inboxThreads.organizationId, workspace.organizationId), eq(inboxThreads.workspaceId, workspace.id),
      workspace.accountScope === null ? undefined : inArray(inboxThreads.accountId, workspace.accountScope),
      human.delegation ? sql`${socialAccounts.provider} <> 'google_business'` : undefined,
      filter.accountId ? eq(inboxThreads.accountId, filter.accountId) : undefined,
      filter.type ? eq(inboxThreads.kind, conversationKinds[filter.type]) : undefined,
      filter.status === 'open' ? isNull(inboxThreads.resolvedAt) : filter.status === 'resolved' ? isNotNull(inboxThreads.resolvedAt) : undefined,
      filter.assignee === 'me' ? assignedToCaller(human) : filter.assignee === 'unassigned' ? unassignedThread : undefined,
      page.where)).orderBy(...page.sort).limit(page.fetchLimit);
  const { items, pagination } = await page.finish(rows.map(({ thread, provider, account, cursorTime }) =>
    ({ ...conversationView(thread, provider, account), cursorTime })));
  return { conversations: items, pagination };
}

export async function getConversation(db: Database, human: Human, workspaceId: string, threadId: string, mode: Mode, services: SocialServices) {
  requireScope(human, 'inbox:read');
  const { thread, workspace } = await threadAccess(db, human, threadId, mode, false, workspaceId);
  const [account] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, thread.accountId));
  if (!account) throw new AppError(404, 'Conversation not found.');
  return { conversation: conversationView(thread, account.provider, account.label),
    capabilities: threadActions(human, workspace, thread, account, mode, services,
      thread.kind === 'message' ? await latestIncoming(db, thread.id) : undefined) };
}

const messageView = {
  id: inboxMessages.id, direction: inboxMessages.direction, text: inboxMessages.text, author: inboxMessages.author,
  createdAt: inboxMessages.createdAt, status: inboxMessages.status, failure: inboxMessages.failure,
};

export async function listMessages(db: Database, human: Human, workspaceId: string, threadId: string,
  input: PageInput, mode: Mode, services: SocialServices) {
  requireScope(human, 'inbox:read');
  const { thread } = await threadAccess(db, human, threadId, mode, false, workspaceId);
  const page = await adminPage(services.vault, ['inbox-messages', thread.workspaceId, thread.id, human.id, human.delegation?.id ?? ''],
    input, inboxMessages.createdAt, inboxMessages.id);
  const rows = await db.select({ ...messageView, cursorTime: page.cursorTime }).from(inboxMessages)
    .where(and(eq(inboxMessages.threadId, thread.id), page.where)).orderBy(...page.sort).limit(page.fetchLimit);
  const { items, pagination } = await page.finish(rows);
  return { messages: items, pagination };
}

export async function readThread(db: Database, human: Human, threadId: string, mode: Mode, services?: SocialServices) {
  requireScope(human, 'inbox:read');
  const { thread, workspace } = await threadAccess(db, human, threadId, mode, false);
  const rows = await db.select(messageView).from(inboxMessages).where(eq(inboxMessages.threadId, thread.id)).orderBy(desc(inboxMessages.createdAt)).limit(100);
  const [account] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, thread.accountId));
  const capabilities = threadActions(human, workspace, thread, account, mode, services,
    thread.kind === 'message' ? await latestIncoming(db, thread.id) : undefined);
  const [[post], [others], [assignee]] = await Promise.all([
    thread.postTargetId ? db.select({
      id: posts.id, body: postTargets.body, externalId: postTargets.externalId, publishedAt: postTargets.publishedAt,
      account: socialAccounts.label, username: socialAccounts.username, provider: socialAccounts.provider,
    }).from(postTargets).innerJoin(posts, eq(posts.id, postTargets.postId)).innerJoin(socialAccounts, eq(socialAccounts.id, postTargets.accountId))
      .where(and(eq(postTargets.id, thread.postTargetId), eq(postTargets.workspaceId, thread.workspaceId))) : Promise.resolve([]),
    db.select({ total: sql<number>`count(*)::int` }).from(inboxThreads)
      .where(and(eq(inboxThreads.workspaceId, thread.workspaceId), eq(inboxThreads.author, thread.author),
        thread.kind === 'message' ? eq(inboxThreads.accountId, thread.accountId) : undefined)),
    thread.assignedTo ? db.select({ name: users.name }).from(users).where(eq(users.id, thread.assignedTo))
      : thread.assignedAgentId ? db.select({ name: accessCredentials.name }).from(accessCredentials).where(eq(accessCredentials.id, thread.assignedAgentId))
        : Promise.resolve([]),
  ]);
  const media = post ? await db.select({ id: mediaAssets.id, mimeType: mediaAssets.mimeType }).from(postMedia)
    .innerJoin(mediaAssets, eq(mediaAssets.id, postMedia.mediaId)).where(eq(postMedia.postId, post.id)).orderBy(postMedia.position).limit(4) : [];
  return {
    conversation: { ...thread, provider: account?.provider ?? null, assignee: assignee?.name ?? null, authorThreads: others?.total ?? 1 },
    post: post ? { ...post, publishedAt: post.publishedAt?.toISOString() ?? null, media } : null,
    messages: rows.reverse(),
    capabilities,
    canReconcile: capabilities.reconcile.allowed,
    canReply: capabilities.reply.allowed,
    canResolve: capabilities.resolve.allowed,
    canAssign: capabilities.assign.allowed,
  };
}

export async function reconcileReply(db: Database, human: Human, threadId: string, messageId: string, result: z.infer<typeof reconcileInput>, mode: Mode) {
  onlyHuman(human);
  await db.transaction(async tx => {
    const { thread } = await threadAccess(tx, human, threadId, mode, false);
    const space = await mutableThreadWorkspace(tx, human, thread, 'manage');
    const sent = result.outcome === 'published';
    const externalId = sent ? (thread.kind === 'message' ? dmId(result.externalId) : result.externalId) : null;
    if (externalId && thread.kind === 'message') await removeDirectEcho(tx, thread.id, externalId);
    const [message] = await tx.update(inboxMessages).set({
      status: sent ? 'sent' : 'failed', failure: sent ? null : 'provider_verified_absent', startedSending: false,
      lease: null, leaseUntil: null, externalId, sentAt: sent ? new Date() : null,
    }).where(and(eq(inboxMessages.id, messageId), eq(inboxMessages.threadId, thread.id),
      eq(inboxMessages.direction, 'outbound'), eq(inboxMessages.status, 'outcome_unknown'))).returning({ id: inboxMessages.id });
    if (!message) throw new AppError(409, 'This reply does not have an uncertain outcome.');
    await reconcileCredits(tx, space.organizationId, messageId, 'reply', sent);
    await tx.insert(auditLogs).values({ organizationId: space.organizationId, actorId: human.id, action: 'inbox.reply.reconciled',
      subjectId: messageId, data: { threadId, reason: result.reason, outcome: result.outcome } });
    await publishEvent(tx, { id: messageId, organizationId: space.organizationId, workspaceId: space.id },
      sent ? 'inbox.reply.sent' : 'inbox.reply.reconciled', { accountId: thread.accountId, conversationId: thread.id });
  });
}

export async function enableInbox(db: Database, human: Human, workspaceId: string, accountId: string, enabled: boolean, mode: Mode, services: SocialServices) {
  onlyHuman(human);
  return db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, workspaceId, 'manage');
    if (enabled) requireInboxSync(workspace, (await entitlement(tx, workspace.organizationId, mode)).inbox);
    const [account] = await tx.select().from(socialAccounts).where(and(eq(socialAccounts.id, accountId),
      eq(socialAccounts.workspaceId, workspace.id), eq(socialAccounts.organizationId, workspace.organizationId))).for('update');
    if (!account) throw new AppError(404, 'Social account not found.');
    if (enabled) requireInboxProvider(account, services);
    await tx.update(socialAccounts).set({ inboxEnabled: enabled }).where(eq(socialAccounts.id, account.id));
    if (enabled) await tx.insert(inboxSync).values({ accountId }).onConflictDoUpdate({
      target: inboxSync.accountId, set: { dueAt: new Date(), failure: null },
    });
    return { enabled };
  });
}

/** Replace a synced copy with the queued reply once the provider confirms its message ID. */
export async function removeDirectEcho(tx: DatabaseTransaction, threadId: string, externalId: string) {
  await tx.select({ id: inboxThreads.id }).from(inboxThreads).where(eq(inboxThreads.id, threadId)).for('update');
  await tx.delete(inboxMessages).where(and(eq(inboxMessages.threadId, threadId), eq(inboxMessages.externalId, externalId),
    eq(inboxMessages.direction, 'outbound'), isNull(inboxMessages.createdBy)));
}

export async function storeInbound(tx: DatabaseTransaction, account: Account, input: InboundMessage | DirectMessage) {
  const direct = 'direction' in input;
  const direction = direct ? input.direction : 'inbound';
  const threadExternalId = direct ? dmId(input.thread) : input.thread;
  const root = direct ? input.thread : input.post ?? input.thread;
  const [target] = direct || account.provider === 'google_business' ? [] : await tx.select({ id: postTargets.id }).from(postTargets)
    .where(and(eq(postTargets.accountId, account.id), eq(postTargets.externalId, root))).limit(1);
  const values = {
    accountId: account.id, workspaceId: account.workspaceId, organizationId: account.organizationId, externalId: threadExternalId,
    author: direct ? input.participant || input.author : input.author, snippet: input.body, updatedAt: input.createdAt,
    kind: direct ? 'message' as const : account.provider === 'google_business' ? 'review' as const : target || input.reply ? 'comment' as const : 'mention' as const,
    postTargetId: target?.id,
  };
  const [created] = await tx.insert(inboxThreads).values(values).onConflictDoNothing().returning();
  const thread = created ?? (await tx.select().from(inboxThreads).where(and(eq(inboxThreads.accountId, account.id),
    eq(inboxThreads.externalId, threadExternalId))).for('update'))[0];
  // A mention poll may win the race with a more specific signed reply.
  if (!direct && input.reply && !created && (thread.kind === 'mention' || (!thread.postTargetId && target))) {
    await tx.update(inboxThreads).set({ kind: 'comment', postTargetId: target?.id }).where(eq(inboxThreads.id, thread.id));
  }
  const parent = !direct && account.provider === 'x' && input.reply ? input.post : undefined;
  const insert = tx.insert(inboxMessages).values({
    threadId: thread.id, accountId: account.id, workspaceId: account.workspaceId, organizationId: account.organizationId, replyExternalId: parent,
    externalId: direct ? dmId(input.id) : input.id, direction, text: input.body, author: input.author,
    status: direction === 'outbound' ? 'sent' : 'received', createdAt: input.createdAt,
    sentAt: direction === 'outbound' ? input.createdAt : null,
  });
  const [message] = await (account.provider === 'google_business' ? insert.onConflictDoUpdate({
    target: [inboxMessages.accountId, inboxMessages.externalId],
    set: { text: input.body, author: input.author, createdAt: input.createdAt },
    setWhere: sql`${inboxMessages.direction} = 'inbound' and ${inboxMessages.createdAt} < ${input.createdAt.toISOString()}::timestamptz`,
  }) : insert.onConflictDoNothing()).returning({ id: inboxMessages.id });
  if (!message) {
    if (parent) await tx.update(inboxMessages).set({ replyExternalId: parent }).where(and(
      eq(inboxMessages.threadId, thread.id), eq(inboxMessages.externalId, input.id), eq(inboxMessages.direction, 'inbound'),
      sql`(${inboxMessages.replyExternalId} is null or ${inboxMessages.replyExternalId}=${input.thread})`));
    return false;
  }
  const latest = input.createdAt >= thread.updatedAt;
  const reopen = direction === 'inbound' && (direct ? thread.resolvedAt && input.createdAt > thread.resolvedAt : latest);
  if (latest || reopen) {
    await tx.update(inboxThreads).set({
      ...(latest ? { author: values.author, snippet: input.body, updatedAt: input.createdAt } : {}),
      ...(reopen ? { resolvedAt: null } : {}),
    }).where(eq(inboxThreads.id, thread.id));
  }
  if (created) await publishEvent(tx, thread, 'inbox.conversation.created', { accountId: account.id });
  if (direction === 'inbound') {
    await publishEvent(tx, { id: message.id, workspaceId: account.workspaceId, organizationId: account.organizationId },
      'inbox.message.received', { conversationId: thread.id, accountId: account.id });
  }
  return true;
}

export async function queueReply(db: Database, human: Human, threadId: string, input: z.infer<typeof replyInput>, mode: Mode, services: SocialServices, idempotency?: Idempotency, options?: { workspaceId: string; kind?: 'public' | 'direct' }) {
  requireScope(human, 'inbox:reply');
  return db.transaction(async tx => {
    const { thread } = await threadAccess(tx, human, threadId, mode, true, options?.workspaceId);
    const direct = thread.kind === 'message';
    if ((options?.kind === 'direct' && !direct) || (options?.kind === 'public' && (direct || thread.kind === 'review'))) {
      throw new AppError(409, 'This action does not support this conversation type.', 'conversation_type_unsupported');
    }
    const workspace = await mutableThreadWorkspace(tx, human, thread, 'compose');
    return writeOnce(tx, human, workspace.organizationId, options ? `POST /api/v1/workspaces/${workspace.id}/conversations/${thread.id}/messages${options.kind ? ':' + options.kind : ''}`
      : `POST /api/v1/inbox/${thread.id}/reply`, idempotency, async () => {
      const [locked] = await tx.select().from(inboxThreads).where(eq(inboxThreads.id, thread.id)).for('update');
      requireOpenConversation(locked);
      const [source] = input.replyTo ? await tx.select().from(inboxMessages).where(and(eq(inboxMessages.id, input.replyTo),
        eq(inboxMessages.threadId, thread.id), eq(inboxMessages.direction, 'inbound'))) : [];
      if ((input.replyTo || !direct) && !source?.externalId) {
        throw new AppError(409, 'This account cannot reply to the selected message.', 'reply_target_required');
      }
      const [connection] = await tx.select().from(socialAccounts).where(eq(socialAccounts.id, thread.accountId));
      const account = requireReplyAccount(connection, mode, services.config.policy);
      const directAdapter = direct ? directMessageProvider(account, services, 'send').inbox : undefined;
      const publicAdapter = direct ? undefined : inboxProvider(account, services);
      if (directAdapter?.windowMs) requireMessagingWindow(directAdapter.windowMs, await latestIncoming(tx, thread.id));
      const replyTo = direct ? thread.externalId : source!.externalId!;
      const issue = directAdapter ? directAdapter.validateReply(input.text)
        : publicAdapter?.inbox.validateReply ? publicAdapter.inbox.validateReply(input.text)
          : publicAdapter?.adapter.validate(input.text, [], account.scopes);
      if (issue) throw new AppError(400, issue);
      const [prior] = await tx.select().from(inboxMessages).where(and(eq(inboxMessages.threadId, thread.id), eq(inboxMessages.requestId, input.requestId)));
      if (prior) {
        if (prior.createdBy !== human.id || prior.credentialId !== (human.delegation?.id ?? null) || prior.text !== input.text || prior.replyExternalId !== replyTo) {
          throw new AppError(409, 'This request identifier was used for another reply.');
        }
        return { id: prior.id, status: prior.status };
      }
      const [reply] = await tx.insert(inboxMessages).values({
        threadId, accountId: account.id, workspaceId: workspace.id, organizationId: workspace.organizationId,
        replyExternalId: replyTo, direction: 'outbound', text: input.text, author: human.name, createdBy: human.id,
        generation: account.generation, requestId: input.requestId, status: 'pending',
        credentialId: human.delegation?.id, familyId: human.delegation?.familyId,
      }).returning();
      return { id: reply.id, status: reply.status };
    });
  });
}

export async function resolveThread(db: Database, human: Human, threadId: string, resolved: boolean, mode: Mode, idempotency?: Idempotency, workspaceId?: string) {
  requireScope(human, 'inbox:resolve');
  return db.transaction(async tx => {
    const { thread } = await threadAccess(tx, human, threadId, mode, false, workspaceId);
    const workspace = await mutableThreadWorkspace(tx, human, thread, 'compose');
    return writeOnce(tx, human, workspace.organizationId, workspaceId ? `POST /api/v1/workspaces/${thread.workspaceId}/conversations/${thread.id}/resolve`
      : `POST /api/v1/inbox/${thread.id}/resolve`, idempotency, async () => {
      await tx.update(inboxThreads).set({ resolvedAt: resolved ? new Date() : null }).where(eq(inboxThreads.id, thread.id));
      await publishEvent(tx, thread, resolved ? 'inbox.conversation.resolved' : 'inbox.conversation.reopened', { accountId: thread.accountId });
    });
  });
}

export async function inboxAssignees(db: Store, human: Human, threadId: string, mode: Mode, workspaceId?: string) {
  requireScope(human, 'inbox:assign');
  const { thread, workspace } = await threadAccess(db, human, threadId, mode, false, workspaceId);
  requireWorkspaceOperation(workspace, 'approve');
  const people = await db.select({ user: users }).from(users).innerJoin(organizationMemberships, eq(users.id, organizationMemberships.userId))
    .where(eq(organizationMemberships.organizationId, thread.organizationId));
  const members: Assignee[] = [];
  for (const { user } of people) {
    try {
      const current = await workspaceAccess(db, user, thread.workspaceId, 'compose');
      if (canAccessAccount(current, thread.accountId)) members.push({ id: user.id, name: user.name, type: 'member' });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
  }
  // Agents that can work this conversation: active, granted this workspace as editor or supervisor, allowed to read the
  // Inbox, and not limited to other accounts.
  const agents = await db.select({ id: accessCredentials.id, name: accessCredentials.name }).from(accessCredentials)
    .innerJoin(accessWorkspaceGrants, eq(accessWorkspaceGrants.credentialId, accessCredentials.id))
    .where(and(eq(accessCredentials.organizationId, thread.organizationId), eq(accessCredentials.kind, 'agent'),
      isNull(accessCredentials.revokedAt), eq(accessWorkspaceGrants.workspaceId, thread.workspaceId),
      inArray(accessWorkspaceGrants.role, ['editor', 'supervisor']),
      sql`'inbox:read' = any(${accessCredentials.scopes})`,
      or(isNull(accessWorkspaceGrants.accountScope), sql`${thread.accountId}::uuid = any(${accessWorkspaceGrants.accountScope})`)));
  const byName = (a: Assignee, b: Assignee) => a.name.localeCompare(b.name);
  return [...members.sort(byName), ...agents.map(agent => ({ ...agent, type: 'agent' as const })).sort(byName)];
}

type Assignee = { id: string; name: string; type: 'member' | 'agent' };

export async function assignThread(db: Database, human: Human, threadId: string, assignee: { userId?: string | null; agentId?: string | null },
  mode: Mode, idempotency?: Idempotency, workspaceId?: string) {
  requireScope(human, 'inbox:assign');
  if (assignee.userId && assignee.agentId) throw new AppError(400, 'Assign a member or an agent, not both.');
  const userId = assignee.userId || null;
  const agentId = assignee.agentId?.toLowerCase() || null;
  await db.transaction(async tx => {
    const { thread } = await threadAccess(tx, human, threadId, mode, false, workspaceId);
    const workspace = await mutableThreadWorkspace(tx, human, thread, 'approve');
    return writeOnce(tx, human, workspace.organizationId, workspaceId ? `POST /api/v1/workspaces/${thread.workspaceId}/conversations/${thread.id}/assign`
      : `POST /api/v1/inbox/${thread.id}/assign`, idempotency, async () => {
      if (userId || agentId) {
        const eligible = await inboxAssignees(tx, human, threadId, mode);
        const wanted = userId ? { id: userId, type: 'member' } : { id: agentId, type: 'agent' };
        if (!eligible.some(item => item.id === wanted.id && item.type === wanted.type)) {
          throw new AppError(409, userId ? 'That member cannot access this conversation.' : 'That agent cannot access this conversation.');
        }
      }
      await tx.update(inboxThreads).set({ assignedTo: userId, assignedAgentId: agentId }).where(eq(inboxThreads.id, thread.id));
      await publishEvent(tx, thread, 'inbox.conversation.assigned', { accountId: thread.accountId });
    });
  });
}

export async function labelThread(db: Database, human: Human, threadId: string, label: typeof inboxThreads.$inferSelect['label'], mode: Mode, workspaceId?: string) {
  requireScope(human, 'inbox:resolve');
  await db.transaction(async tx => {
    const { thread } = await threadAccess(tx, human, threadId, mode, false, workspaceId);
    await mutableWorkspace(tx, human, thread.workspaceId, 'compose');
    await tx.update(inboxThreads).set({ label }).where(eq(inboxThreads.id, thread.id));
    await publishEvent(tx, thread, 'inbox.conversation.labeled', { accountId: thread.accountId });
  });
}

export async function listSavedReplies(db: Database, human: Human, workspaceId: string, mode: Mode) {
  requireScope(human, 'inbox:read');
  const workspace = await access(db, human, workspaceId, mode, false);
  return db.select({ id: savedReplies.id, title: savedReplies.title, body: savedReplies.body }).from(savedReplies)
    .where(and(eq(savedReplies.workspaceId, workspace.id), eq(savedReplies.organizationId, workspace.organizationId))).orderBy(asc(savedReplies.title));
}

export async function saveReply(db: Database, human: Human, workspaceId: string, input: { title: string; body: string }, mode: Mode) {
  requireScope(human, 'inbox:reply');
  await access(db, human, workspaceId, mode, true);
  return db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, workspaceId, 'compose');
    const [row] = await tx.insert(savedReplies).values({ ...input, workspaceId: workspace.id, organizationId: workspace.organizationId, createdBy: human.id })
      .returning({ id: savedReplies.id, title: savedReplies.title, body: savedReplies.body });
    return row;
  });
}

/** Authors remove their own saved replies; Supervisors and Admins may remove any. */
export async function deleteSavedReply(db: Database, human: Human, workspaceId: string, replyId: string, mode: Mode) {
  requireScope(human, 'inbox:reply');
  await access(db, human, workspaceId, mode, true);
  await db.transaction(async tx => {
    const [row] = await tx.select({ createdBy: savedReplies.createdBy }).from(savedReplies)
      .where(and(eq(savedReplies.id, replyId), eq(savedReplies.workspaceId, workspaceId)));
    if (!row) throw new AppError(404, 'Saved reply not found.');
    const operation = human.delegation ? 'approve' : row.createdBy === human.id ? 'compose' : 'approve';
    const workspace = await mutableWorkspace(tx, human, workspaceId, operation);
    await tx.delete(savedReplies).where(and(eq(savedReplies.id, replyId), eq(savedReplies.workspaceId, workspace.id)));
  });
}

/** The context the reply assistant sees: our post and the latest messages, oldest first. */
export async function threadContext(db: Database, human: Human, threadId: string, mode: Mode) {
  requireScope(human, 'inbox:reply');
  const { thread, workspace } = await threadAccess(db, human, threadId, mode, true);
  const detail = await readThread(db, human, threadId, mode);
  const [space] = await db.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspace.id));
  return { thread, workspace: space?.name ?? '', post: detail.post?.body ?? null, provider: detail.conversation.provider, messages: detail.messages.slice(-12) };
}
