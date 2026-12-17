import { restIdempotency } from './idempotency.ts';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { z } from 'zod';
import { AppError, type Human } from '../../packages/application/identity.ts';
import type { SocialServices } from '../../packages/application/social.ts';
import { inboxFilters, labelInput, replyInput, savedReplyInput, suggestInput } from '../../packages/contracts/inbox.ts';
import { suggestReply } from '../../packages/ai/index.ts';
import { reconcileInput } from '../../packages/contracts/publishing.ts';
import type { Database } from '../../packages/database/index.ts';
import {
  assignThread, deleteSavedReply, enableInbox, inboxAssignees, labelThread, listInbox, listSavedReplies, markThreadRead, queueReply, readThread,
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
  app.get('/api/v1/inbox', async context => {
    const filters = inboxFilters.safeParse(context.req.query());
    if (!filters.success) throw new AppError(400, 'Invalid Inbox filters.');
    return context.json(await listInbox(db, context.get('human'), filters.data, mode));
  });
  app.get('/api/v1/inbox/:id', async context => context.json({
    ...await readThread(db, context.get('human'), id(context.req.param('id')), mode, services.config.policy),
    canSuggest: mode === 'self-hosted' && !!ai,
  }));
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
    const { resolved } = await input(context, z.object({ resolved: z.boolean() }));
    await resolveThread(db, context.get('human'), id(context.req.param('id')), resolved, mode, await restIdempotency(context));
    return context.body(null, 204);
  });
  app.post('/api/v1/inbox/:id/assign', async context => {
    const { userId } = await input(context, z.object({ userId: z.string().max(200).nullable() }));
    await assignThread(db, context.get('human'), id(context.req.param('id')), userId, mode, await restIdempotency(context));
    return context.body(null, 204);
  });
  app.post('/api/v1/workspaces/:id/accounts/:accountId/inbox', async context => {
    const { enabled } = await input(context, z.object({ enabled: z.boolean() }));
    return context.json(await enableInbox(db, context.get('human'), id(context.req.param('id')),
      id(context.req.param('accountId')), enabled, mode, services));
  });
}
