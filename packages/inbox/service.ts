import { and, asc, desc, eq, ilike, inArray, isNull, isNotNull, lte, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { onlyHuman, requireScope } from '../application/access.ts';
import { AppError, listWorkspaces, mutableWorkspace, workspaceAccess, type Human } from '../application/identity.ts';
import { canAccessAccount, type SocialServices } from '../application/social.ts';
import { entitlement } from '../billing/service.ts';
import type { CreditPolicy } from '../billing/policy.ts';
import { reconcileCredits } from '../billing/usage.ts';
import type { inboxFilters, replyInput } from '../contracts/inbox.ts';
import type { reconcileInput } from '../contracts/publishing.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { auditLogs, inboxMessages, inboxReadMarks, inboxSync, inboxThreads, organizationMemberships, socialAccounts, users } from '../database/schema.ts';
import { publishEvent } from '../publishing/state.ts';
import type { InboundMessage } from '../social/provider.ts';

type Mode = 'self-hosted' | 'cloud';
type Store = Database | DatabaseTransaction;
type Account = typeof socialAccounts.$inferSelect;

async function access(db: Store, human: Human, workspaceId: string, mode: Mode, write: boolean) {
  const role = await workspaceAccess(db, human, workspaceId, write ? 'compose' : 'read');
  const capabilities = await entitlement(db, role.organizationId, mode);
  if (role.role === 'viewer' || !capabilities.inbox) throw new AppError(403, 'Social Inbox is unavailable for this workspace.', 'inbox_unavailable');
  return role;
}

export async function listInbox(db: Database, human: Human, filter: z.infer<typeof inboxFilters>, mode: Mode) {
  requireScope(human, 'inbox:read');
  const member = filter.workspaceId
    ? [await access(db, human, filter.workspaceId, mode, false)]
    : (await listWorkspaces(db, human)).filter(workspace => workspace.role !== 'viewer');
  if (!member.length || !(await entitlement(db, member[0].organizationId, mode)).inbox) return { threads: [] };
  const clauses = member.map(item => and(eq(inboxThreads.workspaceId, item.id),
    item.accountScope === null ? undefined : inArray(inboxThreads.accountId, item.accountScope)));
  const matches = filter.query ? `%${filter.query.replace(/[\\%_]/g, character => '\\' + character)}%` : undefined;
  const rows = await db.select({ thread: inboxThreads, provider: socialAccounts.provider, account: socialAccounts.label, readAt: inboxReadMarks.readAt })
    .from(inboxThreads).innerJoin(socialAccounts, eq(inboxThreads.accountId, socialAccounts.id))
    .leftJoin(inboxReadMarks, and(eq(inboxReadMarks.threadId, inboxThreads.id), eq(inboxReadMarks.userId, human.id)))
    .where(and(
      eq(inboxThreads.organizationId, member[0].organizationId), or(...clauses),
      human.delegation ? sql`${socialAccounts.provider} <> 'google_business'` : undefined,
      filter.accountId ? eq(inboxThreads.accountId, filter.accountId) : undefined,
      filter.status === 'open' ? isNull(inboxThreads.resolvedAt)
        : filter.status === 'resolved' ? isNotNull(inboxThreads.resolvedAt) : undefined,
      matches ? or(ilike(inboxThreads.author, matches), ilike(inboxThreads.snippet, matches)) : undefined,
    )).orderBy(filter.sort === 'oldest' ? asc(inboxThreads.updatedAt) : desc(inboxThreads.updatedAt)).limit(150);
  return { threads: rows.map(({ thread, readAt, ...item }) => ({ ...thread, ...item, unread: !readAt || readAt < thread.updatedAt })) };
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

export async function readThread(db: Database, human: Human, threadId: string, mode: Mode, policy?: CreditPolicy) {
  requireScope(human, 'inbox:read');
  const { thread, workspace } = await threadAccess(db, human, threadId, mode, false);
  const rows = await db.select({
    id: inboxMessages.id, direction: inboxMessages.direction, text: inboxMessages.text, author: inboxMessages.author,
    createdAt: inboxMessages.createdAt, status: inboxMessages.status, failure: inboxMessages.failure,
  }).from(inboxMessages).where(eq(inboxMessages.threadId, thread.id)).orderBy(desc(inboxMessages.createdAt)).limit(100);
  const [account] = await db.select({ provider: socialAccounts.provider, inbox: socialAccounts.inboxEnabled, status: socialAccounts.status })
    .from(socialAccounts).where(eq(socialAccounts.id, thread.accountId));
  const canSend = account?.inbox && account.status === 'connected' &&
    (mode === 'self-hosted' || policy?.costs[account.provider]?.reply !== undefined);
  return {
    conversation: thread, messages: rows.reverse(),
    canReconcile: !human.delegation && workspace.role === 'admin',
    canReply: !!canSend && workspace.status === 'active' && !thread.resolvedAt &&
      (!human.delegation || human.delegation.scopes.includes('inbox:reply')),
    canResolve: workspace.status === 'active' && (!human.delegation || human.delegation.scopes.includes('inbox:resolve')),
    canAssign: ['admin', 'supervisor'].includes(workspace.role) && workspace.status === 'active' &&
      (!human.delegation || human.delegation.scopes.includes('inbox:assign')),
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
    if (enabled && (workspace.status !== 'active' || !(await entitlement(tx, workspace.organizationId, mode)).inbox)) {
      throw new AppError(409, 'Inbox synchronization is unavailable for this workspace.');
    }
    const [account] = await tx.select().from(socialAccounts).where(and(eq(socialAccounts.id, accountId),
      eq(socialAccounts.workspaceId, workspace.id), eq(socialAccounts.organizationId, workspace.organizationId))).for('update');
    if (!account) throw new AppError(404, 'Social account not found.');
    const adapter = services.adapters[account.provider];
    const client = services.config.social[account.provider];
    if (enabled && (account.status !== 'connected' || !client || !adapter?.inbox?.permits(account.scopes, client))) {
      throw new AppError(409, 'This connection cannot synchronize Inbox.');
    }
    await tx.update(socialAccounts).set({ inboxEnabled: enabled }).where(eq(socialAccounts.id, account.id));
    if (enabled) await tx.insert(inboxSync).values({ accountId }).onConflictDoUpdate({
      target: inboxSync.accountId, set: { dueAt: new Date(), failure: null },
    });
    return { enabled };
  });
}

export async function storeInbound(tx: DatabaseTransaction, account: Account, input: InboundMessage) {
  const values = {
    accountId: account.id, workspaceId: account.workspaceId, organizationId: account.organizationId, externalId: input.thread,
    author: input.author, snippet: input.body, updatedAt: input.createdAt,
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

export async function queueReply(db: Database, human: Human, threadId: string, input: z.infer<typeof replyInput>, mode: Mode, services: SocialServices) {
  requireScope(human, 'inbox:reply');
  return db.transaction(async tx => {
    const { thread, workspace } = await threadAccess(tx, human, threadId, mode, true);
    await mutableWorkspace(tx, human, workspace.id, 'compose');
    const [locked] = await tx.select().from(inboxThreads).where(eq(inboxThreads.id, thread.id)).for('update');
    if (!locked || locked.resolvedAt) throw new AppError(409, 'Reopen this conversation before replying.');
    const [source] = await tx.select().from(inboxMessages).where(and(eq(inboxMessages.id, input.replyTo),
      eq(inboxMessages.threadId, threadId), eq(inboxMessages.direction, 'inbound')));
    const [account] = await tx.select().from(socialAccounts).where(eq(socialAccounts.id, thread.accountId));
    const adapter = account && services.adapters[account.provider];
    const client = account && services.config.social[account.provider];
    if (!source?.externalId || !account?.inboxEnabled || account.status !== 'connected' || !client || !adapter?.inbox?.permits(account.scopes, client)) {
      throw new AppError(409, 'This account cannot reply to the selected message.');
    }
    if (mode === 'cloud' && services.config.policy?.costs[account.provider]?.reply === undefined) {
      throw new AppError(409, 'Cloud reply execution is unavailable for this account.', 'reply_unavailable');
    }
    const issue = adapter.inbox.validateReply ? adapter.inbox.validateReply(input.text) : adapter.validate(input.text, [], account.scopes);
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
}

export async function resolveThread(db: Database, human: Human, threadId: string, resolved: boolean, mode: Mode) {
  requireScope(human, 'inbox:resolve');
  return db.transaction(async tx => {
    const { thread } = await threadAccess(tx, human, threadId, mode, false);
    await mutableWorkspace(tx, human, thread.workspaceId, 'compose');
    await tx.update(inboxThreads).set({ resolvedAt: resolved ? new Date() : null }).where(eq(inboxThreads.id, thread.id));
    await publishEvent(tx, thread, resolved ? 'inbox.conversation.resolved' : 'inbox.conversation.reopened', { accountId: thread.accountId });
  });
}

export async function inboxAssignees(db: Database, human: Human, threadId: string, mode: Mode) {
  requireScope(human, 'inbox:assign');
  const { thread, workspace } = await threadAccess(db, human, threadId, mode, false);
  if (workspace.role === 'editor') throw new AppError(403, 'Only reviewers can assign conversations.');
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

export async function assignThread(db: Database, human: Human, threadId: string, userId: string | null, mode: Mode) {
  const eligible = await inboxAssignees(db, human, threadId, mode);
  if (userId && !eligible.some(user => user.id === userId)) throw new AppError(409, 'That member cannot access this conversation.');
  await db.transaction(async tx => {
    const { thread } = await threadAccess(tx, human, threadId, mode, false);
    await mutableWorkspace(tx, human, thread.workspaceId, 'compose');
    await tx.update(inboxThreads).set({ assignedTo: userId }).where(eq(inboxThreads.id, thread.id));
    await publishEvent(tx, thread, 'inbox.conversation.assigned', { accountId: thread.accountId });
  });
}
