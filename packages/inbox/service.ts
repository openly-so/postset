import { writeOnce, type Idempotency } from '../application/idempotency.ts';
import { and, asc, desc, eq, ilike, inArray, isNull, isNotNull, lte, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { capabilityFor, onlyHuman, requireScope } from '../application/access.ts';
import { AppError, listWorkspaces, mutableWorkspace, requireWorkspaceOperation, workspaceAccess, type Human } from '../application/identity.ts';
import { canAccessAccount, inboxProvider, requireInboxSync, type SocialServices } from '../application/social.ts';
import { requireInboxAccess } from '../application/workspace-capabilities.ts';
import { entitlement } from '../billing/service.ts';
import type { CreditPolicy } from '../billing/policy.ts';
import { reconcileCredits } from '../billing/usage.ts';
import type { inboxFilters, replyInput } from '../contracts/inbox.ts';
import type { reconcileInput } from '../contracts/publishing.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { auditLogs, inboxMessages, inboxReadMarks, inboxSync, inboxThreads, mediaAssets, organizationMemberships, postMedia, postTargets, posts, savedReplies, socialAccounts, users, workspaces } from '../database/schema.ts';
import { publishEvent } from '../publishing/state.ts';
import type { InboundMessage } from '../social/provider.ts';

type Mode = 'self-hosted' | 'cloud';
type Store = Database | DatabaseTransaction;
type Account = typeof socialAccounts.$inferSelect;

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
      view === 'done' || (!view && filter.status === 'resolved') ? isNotNull(inboxThreads.resolvedAt)
        : view || filter.status === 'open' ? isNull(inboxThreads.resolvedAt) : undefined,
      view === 'mine' ? eq(inboxThreads.assignedTo, human.id) : view === 'unassigned' ? isNull(inboxThreads.assignedTo) : undefined,
      view === 'leads' ? eq(inboxThreads.label, 'lead') : undefined,
      matches ? or(ilike(inboxThreads.author, matches), ilike(inboxThreads.snippet, matches)) : undefined,
    )).orderBy(filter.sort === 'oldest' ? asc(inboxThreads.updatedAt) : desc(inboxThreads.updatedAt)).limit(150);
  const tallies = await db.select({
    accountId: inboxThreads.accountId,
    open: sql<number>`count(*) filter (where ${inboxThreads.resolvedAt} is null)::int`,
    mine: sql<number>`count(*) filter (where ${inboxThreads.resolvedAt} is null and ${inboxThreads.assignedTo} = ${human.id})::int`,
    unassigned: sql<number>`count(*) filter (where ${inboxThreads.resolvedAt} is null and ${inboxThreads.assignedTo} is null)::int`,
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

async function threadAccess(db: Store, human: Human, threadId: string, mode: Mode, write: boolean) {
  const [thread] = await db.select().from(inboxThreads).where(eq(inboxThreads.id, threadId));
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

export async function readThread(db: Database, human: Human, threadId: string, mode: Mode, services?: SocialServices) {
  requireScope(human, 'inbox:read');
  const { thread, workspace } = await threadAccess(db, human, threadId, mode, false);
  const rows = await db.select({
    id: inboxMessages.id, direction: inboxMessages.direction, text: inboxMessages.text, author: inboxMessages.author,
    createdAt: inboxMessages.createdAt, status: inboxMessages.status, failure: inboxMessages.failure,
  }).from(inboxMessages).where(eq(inboxMessages.threadId, thread.id)).orderBy(desc(inboxMessages.createdAt)).limit(100);
  const [account] = await db.select().from(socialAccounts).where(eq(socialAccounts.id, thread.accountId));
  const capabilities = {
    reply: capabilityFor(() => {
      requireScope(human, 'inbox:reply');
      requireWorkspaceOperation(workspace, 'compose');
      requireOpenConversation(thread);
      requireReplyAccount(account, mode, services?.config.policy);
      if (services) inboxProvider(account, services);
    }),
    resolve: capabilityFor(() => { requireScope(human, 'inbox:resolve'); requireWorkspaceOperation(workspace, 'compose'); }),
    assign: capabilityFor(() => { requireScope(human, 'inbox:assign'); requireWorkspaceOperation(workspace, 'approve'); }),
    reconcile: capabilityFor(() => { onlyHuman(human); requireWorkspaceOperation(workspace, 'manage'); }),
  };
  const [[post], [others], [assignee]] = await Promise.all([
    thread.postTargetId ? db.select({
      id: posts.id, body: postTargets.body, externalId: postTargets.externalId, publishedAt: postTargets.publishedAt,
      account: socialAccounts.label, username: socialAccounts.username, provider: socialAccounts.provider,
    }).from(postTargets).innerJoin(posts, eq(posts.id, postTargets.postId)).innerJoin(socialAccounts, eq(socialAccounts.id, postTargets.accountId))
      .where(and(eq(postTargets.id, thread.postTargetId), eq(postTargets.workspaceId, thread.workspaceId))) : Promise.resolve([]),
    db.select({ total: sql<number>`count(*)::int` }).from(inboxThreads)
      .where(and(eq(inboxThreads.workspaceId, thread.workspaceId), eq(inboxThreads.author, thread.author))),
    thread.assignedTo ? db.select({ name: users.name }).from(users).where(eq(users.id, thread.assignedTo)) : Promise.resolve([]),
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
    const space = await mutableWorkspace(tx, human, thread.workspaceId, 'manage');
    if (space.organizationId !== thread.organizationId) throw new AppError(404, 'Conversation not found.');
    const sent = result.outcome === 'published';
    const [message] = await tx.update(inboxMessages).set({
      status: sent ? 'sent' : 'failed', failure: sent ? null : 'provider_verified_absent', startedSending: false,
      lease: null, leaseUntil: null, externalId: sent ? result.externalId : null, sentAt: sent ? new Date() : null,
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
    if (enabled) inboxProvider(account, services);
    await tx.update(socialAccounts).set({ inboxEnabled: enabled }).where(eq(socialAccounts.id, account.id));
    if (enabled) await tx.insert(inboxSync).values({ accountId }).onConflictDoUpdate({
      target: inboxSync.accountId, set: { dueAt: new Date(), failure: null },
    });
    return { enabled };
  });
}

export async function storeInbound(tx: DatabaseTransaction, account: Account, input: InboundMessage) {
  const root = input.post ?? input.thread;
  const [target] = account.provider === 'google_business' ? [] : await tx.select({ id: postTargets.id }).from(postTargets)
    .where(and(eq(postTargets.accountId, account.id), eq(postTargets.externalId, root))).limit(1);
  const values = {
    accountId: account.id, workspaceId: account.workspaceId, organizationId: account.organizationId, externalId: input.thread,
    author: input.author, snippet: input.body, updatedAt: input.createdAt,
    kind: account.provider === 'google_business' ? 'review' as const : target ? 'comment' as const : 'mention' as const, postTargetId: target?.id,
  };
  const [created] = await tx.insert(inboxThreads).values(values).onConflictDoNothing().returning();
  const thread = created ?? (await tx.select().from(inboxThreads).where(and(eq(inboxThreads.accountId, account.id), eq(inboxThreads.externalId, input.thread))))[0];
  const insert = tx.insert(inboxMessages).values({
    threadId: thread.id, accountId: account.id, workspaceId: account.workspaceId, organizationId: account.organizationId,
    externalId: input.id, direction: 'inbound', text: input.body, author: input.author, status: 'received', createdAt: input.createdAt,
  });
  const [message] = await (account.provider === 'google_business' ? insert.onConflictDoUpdate({
    target: [inboxMessages.accountId, inboxMessages.externalId],
    set: { text: input.body, author: input.author, createdAt: input.createdAt },
    setWhere: sql`${inboxMessages.direction} = 'inbound' and ${inboxMessages.createdAt} < ${input.createdAt.toISOString()}::timestamptz`,
  }) : insert.onConflictDoNothing()).returning({ id: inboxMessages.id });
  if (!message) return false;
  if (input.createdAt >= thread.updatedAt) {
    await tx.update(inboxThreads).set({ author: input.author, snippet: input.body, updatedAt: input.createdAt, resolvedAt: null })
      .where(and(eq(inboxThreads.id, thread.id), lte(inboxThreads.updatedAt, input.createdAt)));
  }
  if (created) await publishEvent(tx, thread, 'inbox.conversation.created', { accountId: account.id });
  await publishEvent(tx, { id: message.id, workspaceId: account.workspaceId, organizationId: account.organizationId },
    'inbox.message.received', { conversationId: thread.id, accountId: account.id });
  return true;
}

export async function queueReply(db: Database, human: Human, threadId: string, input: z.infer<typeof replyInput>, mode: Mode, services: SocialServices, idempotency?: Idempotency) {
  requireScope(human, 'inbox:reply');
  return db.transaction(async tx => {
    const { thread, workspace } = await threadAccess(tx, human, threadId, mode, true);
    await mutableWorkspace(tx, human, workspace.id, 'compose');
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/inbox/${threadId.toLowerCase()}/reply`, idempotency, async () => {
      const [locked] = await tx.select().from(inboxThreads).where(eq(inboxThreads.id, thread.id)).for('update');
      requireOpenConversation(locked);
      const [source] = await tx.select().from(inboxMessages).where(and(eq(inboxMessages.id, input.replyTo),
        eq(inboxMessages.threadId, threadId), eq(inboxMessages.direction, 'inbound')));
      if (!source?.externalId) throw new AppError(409, 'This account cannot reply to the selected message.');
      const [connection] = await tx.select().from(socialAccounts).where(eq(socialAccounts.id, thread.accountId));
      const account = requireReplyAccount(connection, mode, services.config.policy);
      const { adapter, inbox } = inboxProvider(account, services);
      const issue = inbox.validateReply ? inbox.validateReply(input.text) : adapter.validate(input.text, [], account.scopes);
      if (issue) throw new AppError(400, issue);
      const [prior] = await tx.select().from(inboxMessages).where(and(eq(inboxMessages.threadId, thread.id), eq(inboxMessages.requestId, input.requestId)));
      if (prior) {
        if (prior.createdBy !== human.id || prior.credentialId !== (human.delegation?.id ?? null) || prior.text !== input.text || prior.replyExternalId !== source.externalId) {
          throw new AppError(409, 'This request identifier was used for another reply.');
        }
        return { id: prior.id, status: prior.status };
      }
      const [reply] = await tx.insert(inboxMessages).values({
        threadId, accountId: account.id, workspaceId: workspace.id, organizationId: workspace.organizationId,
        replyExternalId: source.externalId, direction: 'outbound', text: input.text, author: human.name, createdBy: human.id,
        generation: account.generation, requestId: input.requestId, status: 'pending',
        credentialId: human.delegation?.id, familyId: human.delegation?.familyId,
      }).returning();
      return { id: reply.id, status: reply.status };
    });
  });
}

export async function resolveThread(db: Database, human: Human, threadId: string, resolved: boolean, mode: Mode, idempotency?: Idempotency) {
  requireScope(human, 'inbox:resolve');
  return db.transaction(async tx => {
    const { thread, workspace } = await threadAccess(tx, human, threadId, mode, false);
    await mutableWorkspace(tx, human, thread.workspaceId, 'compose');
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/inbox/${threadId.toLowerCase()}/resolve`, idempotency, async () => {
      await tx.update(inboxThreads).set({ resolvedAt: resolved ? new Date() : null }).where(eq(inboxThreads.id, thread.id));
      await publishEvent(tx, thread, resolved ? 'inbox.conversation.resolved' : 'inbox.conversation.reopened', { accountId: thread.accountId });
    });
  });
}

export async function inboxAssignees(db: Store, human: Human, threadId: string, mode: Mode) {
  requireScope(human, 'inbox:assign');
  const { thread, workspace } = await threadAccess(db, human, threadId, mode, false);
  requireWorkspaceOperation(workspace, 'approve');
  const people = await db.select({ user: users }).from(users).innerJoin(organizationMemberships, eq(users.id, organizationMemberships.userId))
    .where(eq(organizationMemberships.organizationId, thread.organizationId));
  const result = [];
  for (const { user } of people) {
    try {
      const current = await workspaceAccess(db, user, thread.workspaceId, 'compose');
      if (canAccessAccount(current, thread.accountId)) result.push({ id: user.id, name: user.name });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
  }
  return result;
}

export async function assignThread(db: Database, human: Human, threadId: string, userId: string | null, mode: Mode, idempotency?: Idempotency) {
  requireScope(human, 'inbox:assign');
  await db.transaction(async tx => {
    const { thread } = await threadAccess(tx, human, threadId, mode, false);
    const workspace = await mutableWorkspace(tx, human, thread.workspaceId, 'approve');
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/inbox/${threadId.toLowerCase()}/assign`, idempotency, async () => {
      if (userId) {
        const eligible = await inboxAssignees(tx, human, threadId, mode);
        if (!eligible.some(user => user.id === userId)) throw new AppError(409, 'That member cannot access this conversation.');
      }
      await tx.update(inboxThreads).set({ assignedTo: userId }).where(eq(inboxThreads.id, thread.id));
      await publishEvent(tx, thread, 'inbox.conversation.assigned', { accountId: thread.accountId });
    });
  });
}

export async function labelThread(db: Database, human: Human, threadId: string, label: typeof inboxThreads.$inferSelect['label'], mode: Mode) {
  requireScope(human, 'inbox:resolve');
  await db.transaction(async tx => {
    const { thread } = await threadAccess(tx, human, threadId, mode, false);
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
  onlyHuman(human);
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
  onlyHuman(human);
  await access(db, human, workspaceId, mode, true);
  await db.transaction(async tx => {
    const [row] = await tx.select({ createdBy: savedReplies.createdBy }).from(savedReplies)
      .where(and(eq(savedReplies.id, replyId), eq(savedReplies.workspaceId, workspaceId)));
    if (!row) throw new AppError(404, 'Saved reply not found.');
    const workspace = await mutableWorkspace(tx, human, workspaceId, row.createdBy === human.id ? 'compose' : 'approve');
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
