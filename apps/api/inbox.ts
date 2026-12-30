import { restIdempotency } from './idempotency.ts';
import { acceptChat, chatAction, chatConversations, chatReply, checkHistory, conversationFilter, manageChat, messagePage,
  readChat, reconciliation, reconcileSend, replyChat, unresolvedSends } from '../../packages/inbox/x-chat.ts';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { z } from 'zod';
import { AppError, type Human } from '../../packages/application/identity.ts';
import type { SocialServices } from '../../packages/application/social.ts';
import { assignConversationInput, conversationMessageInput, conversationPageQuery, inboxFilters, resolveConversationInput, labelInput, replyInput, savedReplyInput, suggestInput } from '../../packages/contracts/inbox.ts';
import { pageQuery } from '../../packages/contracts/publishing.ts';
import { suggestReply } from '../../packages/ai/index.ts';
import { reconcileInput } from '../../packages/contracts/publishing.ts';
import type { Database } from '../../packages/database/index.ts';
import {
  assignThread, deleteSavedReply, enableInbox, getConversation, inboxAssignees, labelThread, listConversations, listInbox, listMessages, listSavedReplies, markThreadRead, queueReply, readThread,
  reconcileReply, resolveThread, saveReply, threadContext,
} from '../../packages/inbox/service.ts';

function id(raw: string) {
  const valid = z.uuid().safeParse(raw);
  if (!valid.success) throw new AppError(404, 'Inbox resource not found.');
  return valid.data;
}

export function inboxRoutes(
  app: OpenAPIHono<{ Variables: { human: Human } }>, db: Database,
  services: SocialServices, mode: 'self-hosted' | 'cloud',
  input: <T>(context: Context, schema: z.ZodType<T>) => Promise<T>,
  ai?: Parameters<typeof suggestReply>[0],
) {
  const recovery = '/api/v1/organization/x-chat';
  app.get(`${recovery}/unresolved`, async c => {
    c.header('Cache-Control', 'private, no-store');
    return c.json(await unresolvedSends(db, c.get('human'), null));
  });
  app.post(`${recovery}/reconcile`, async c => {
    await reconcileSend(db, c.get('human'), null, await input(c, reconciliation));
    return c.body(null, 204);
  });
  const chat = '/api/v1/workspaces/:id/accounts/:accountId/x-chat';
  const chatIds = (context: Context) => {
    context.header('Cache-Control', 'private, no-store');
    return { workspaceId: id(context.req.param('id')!), accountId: id(context.req.param('accountId')!) };
  };
  app.get(chat, async c => c.json(await manageChat(db, c.get('human'), { ...chatIds(c), action: 'status' }, services)));
  app.post(chat, async c => {
    const change = await input(c, z.strictObject({ action: chatAction, consent: z.string().max(512).optional(), period: z.uuid().optional() }));
    return c.json(await manageChat(db, c.get('human'), { ...chatIds(c), ...change }, services));
  });
  app.get(`${chat}/messages`, async c => c.json(await readChat(db, c.get('human'), chatIds(c), services)));
  app.post(`${chat}/conversations`, async c => c.json(await chatConversations(db, c.get('human'), chatIds(c), services, await input(c, conversationFilter))));
  app.post(`${chat}/messages`, async c => c.json(await readChat(db, c.get('human'), chatIds(c), services, await input(c, messagePage))));
  app.get(`${chat}/unresolved`, async c => c.json(await unresolvedSends(db, c.get('human'), chatIds(c))));
  app.post(`${chat}/reconcile`, async c => {
    await reconcileSend(db, c.get('human'), chatIds(c), await input(c, reconciliation));
    return c.body(null, 204);
  });
  app.post(`${chat}/reply`, async c => c.json(await replyChat(db, c.get('human'), chatIds(c), await input(c, chatReply), services)));
  app.post(`${chat}/history`, async c => {
    const body = await input(c, z.strictObject({ id: z.uuid(), confirm: z.literal(true) }));
    await checkHistory(db, c.get('human'), chatIds(c), body.id, services);
    return c.body(null, 204);
  });
  app.post(`${chat}/accept`, async c => {
    const body = await input(c, z.strictObject({ id: z.uuid(), confirm: z.literal(true) }));
    await acceptChat(db, c.get('human'), chatIds(c), body.id, services);
    return c.body(null, 204);
  });

  const conversations = '/api/v1/workspaces/:id/conversations';
  app.get(conversations, async context => {
    const filters = conversationPageQuery.safeParse(context.req.query());
    if (!filters.success) throw new AppError(400, 'Invalid conversation filters.');
    return context.json(await listConversations(db, context.get('human'), id(context.req.param('id')), filters.data, mode, services));
  });
  app.get(`${conversations}/:conversationId`, async context => context.json(
    await getConversation(db, context.get('human'), id(context.req.param('id')), id(context.req.param('conversationId')), mode, services),
  ));
  app.get(`${conversations}/:conversationId/messages`, async context => {
    const page = pageQuery.safeParse(context.req.query());
    if (!page.success) throw new AppError(400, 'Invalid message pagination.');
    return context.json(await listMessages(db, context.get('human'), id(context.req.param('id')),
      id(context.req.param('conversationId')), page.data, mode, services));
  });
  app.post(`${conversations}/:conversationId/messages`, async context => {
    const workspaceId = id(context.req.param('id'));
    const body = await input(context, conversationMessageInput);
    return context.json(await queueReply(db, context.get('human'), id(context.req.param('conversationId')),
      { ...body, requestId: crypto.randomUUID() }, mode, services, await restIdempotency(context, true, workspaceId), { workspaceId }), 202);
  });
  app.get(`${conversations}/:conversationId/assignees`, async context => {
    const workspaceId = id(context.req.param('id'));
    return context.json({ assignees: await inboxAssignees(db, context.get('human'), id(context.req.param('conversationId')), mode, workspaceId) });
  });
  app.post(`${conversations}/:conversationId/assign`, async context => {
    const workspaceId = id(context.req.param('id'));
    const assignee = await input(context, assignConversationInput);
    await assignThread(db, context.get('human'), id(context.req.param('conversationId')), assignee, mode,
      await restIdempotency(context, true, workspaceId), workspaceId);
    return context.body(null, 204);
  });
  app.post(`${conversations}/:conversationId/resolve`, async context => {
    const workspaceId = id(context.req.param('id'));
    const { resolved } = await input(context, resolveConversationInput);
    await resolveThread(db, context.get('human'), id(context.req.param('conversationId')), resolved, mode,
      await restIdempotency(context, true, workspaceId), workspaceId);
    return context.body(null, 204);
  });
  app.get('/api/v1/inbox', async context => {
    const filters = inboxFilters.safeParse(context.req.query());
    if (!filters.success) throw new AppError(400, 'Invalid Inbox filters.');
    return context.json(await listInbox(db, context.get('human'), filters.data, mode));
  });
  app.get('/api/v1/inbox/:id', async context => {
    const detail = await readThread(db, context.get('human'), id(context.req.param('id')), mode, services);
    return context.json({ ...detail, canSuggest: mode === 'self-hosted' && !!ai && detail.conversation.kind !== 'message' });
  });
  app.post('/api/v1/inbox/:id/label', async context => {
    const { label } = await input(context, labelInput);
    await labelThread(db, context.get('human'), id(context.req.param('id')), label, mode);
    return context.body(null, 204);
  });
  app.post('/api/v1/inbox/:id/suggest', async context => {
    if (mode !== 'self-hosted' || !ai) throw new AppError(404, 'Reply suggestions are unavailable.');
    const { style, text } = await input(context, suggestInput);
    const human = context.get('human');
    const threadId = id(context.req.param('id'));
    const thread = await threadContext(db, human, threadId, mode);
    if (thread.thread.kind === 'message') throw new AppError(404, 'Reply suggestions are unavailable.');
    let result;
    try {
      result = await suggestReply(ai, { workspace: thread.workspace, provider: thread.provider, post: thread.post, style, text, messages: thread.messages });
    } catch {
      throw new AppError(503, 'The reply assistant could not complete your request.');
    }
    if (style === 'draft' && result.label && !thread.thread.label) await labelThread(db, human, threadId, result.label, mode);
    return context.json(result);
  });
  app.get('/api/v1/workspaces/:id/saved-replies', async context => context.json({
    replies: await listSavedReplies(db, context.get('human'), id(context.req.param('id')), mode),
  }));
  app.post('/api/v1/workspaces/:id/saved-replies', async context => context.json({
    reply: await saveReply(db, context.get('human'), id(context.req.param('id')), await input(context, savedReplyInput), mode),
  }, 201));
  app.post('/api/v1/workspaces/:id/saved-replies/:replyId/delete', async context => {
    await deleteSavedReply(db, context.get('human'), id(context.req.param('id')), id(context.req.param('replyId')), mode);
    return context.body(null, 204);
  });
  app.post('/api/v1/inbox/:id/read', async context => {
    await markThreadRead(db, context.get('human'), id(context.req.param('id')), mode);
    return context.body(null, 204);
  });
  app.get('/api/v1/inbox/:id/assignees', async context => context.json({
    members: await inboxAssignees(db, context.get('human'), id(context.req.param('id')), mode),
  }));
  app.post('/api/v1/inbox/:id/reply', async context => context.json(
    await queueReply(db, context.get('human'), id(context.req.param('id')), await input(context, replyInput), mode, services, await restIdempotency(context, true)), 202,
  ));
  app.post('/api/v1/inbox/:id/replies/:messageId/reconcile', async context => {
    await reconcileReply(db, context.get('human'), id(context.req.param('id')), id(context.req.param('messageId')),
      await input(context, reconcileInput), mode);
    return context.body(null, 204);
  });
  app.post('/api/v1/inbox/:id/resolve', async context => {
    const { resolved } = await input(context, resolveConversationInput);
    await resolveThread(db, context.get('human'), id(context.req.param('id')), resolved, mode, await restIdempotency(context));
    return context.body(null, 204);
  });
  app.post('/api/v1/inbox/:id/assign', async context => {
    const assignee = await input(context, assignConversationInput);
    await assignThread(db, context.get('human'), id(context.req.param('id')), assignee, mode, await restIdempotency(context));
    return context.body(null, 204);
  });
  app.post('/api/v1/workspaces/:id/accounts/:accountId/inbox', async context => {
    const { enabled } = await input(context, z.object({ enabled: z.boolean() }));
    return context.json(await enableInbox(db, context.get('human'), id(context.req.param('id')),
      id(context.req.param('accountId')), enabled, mode, services));
  });
}
