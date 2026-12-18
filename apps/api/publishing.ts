import { restIdempotency } from './idempotency.ts';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { z } from 'zod';
import type { Context } from 'hono';
import type { Capability } from '../../packages/contracts/capabilities.ts';
import { requireCapability } from '../../packages/application/access.ts';
import { createDraft, updateDraft } from '../../packages/application/drafts.ts';
import { draftUpdate, workspaceDraftCreate } from '../../packages/contracts/posts.ts';
import { getPost, listPosts } from '../../packages/application/posts.ts';
import type { Database } from '../../packages/database/index.ts';
import { AppError, type Human } from '../../packages/application/identity.ts';
import { beginConnection, connectDiscovered, disconnectAccount, finishConnection, listAccounts, listDiscovered, listSocialProviders, socialCapabilities, videoCreator, type SocialServices } from '../../packages/application/social.ts';
import { approvalInput, pageQuery, publicationQuery, publishPostInput, reconcileInput, rescheduleInput, scheduleInput, schedulePostInput, socialProviderInput, workspacePostQuery } from '../../packages/contracts/publishing.ts';
import { cancelScheduledPost, publicationList, publishPost, reconcileTarget, reschedulePost, retryTarget, reviewPost, schedulePost } from '../../packages/publishing/schedule.ts';
import { finalizeScheduleTiming, getScheduleTiming, markSchedule, startScheduleTiming, withScheduleTiming } from '../../packages/database/timing.ts';

function validId(value: unknown) {
  const result = z.uuid().safeParse(value);
  if (!result.success) throw new AppError(404, 'Resource not found', 'not_found');
  return result.data;
}

function query<T>(context: Context, schema: z.ZodType<T>) {
  const page = schema.safeParse(context.req.query());
  if (!page.success) throw new AppError(400, 'Invalid filters or page size.', 'invalid_input');
  return page.data;
}

export function publicationRoutes(
  app: OpenAPIHono<{ Variables: { human: Human } }>, db: Database,
  services: SocialServices, publishing: (human: Human) => Promise<Capability>,
  input: <T>(context: Context, schema: z.ZodType<T>) => Promise<T>,
) {
  app.get('/api/v1/social-providers', async context => context.json(
    await listSocialProviders(context.get('human'), services, query(context, pageQuery)),
  ));
  app.get('/api/v1/workspaces/:id/social-accounts', async context => {
    const human = context.get('human');
    return context.json(await listAccounts(db, human, validId(context.req.param('id')), services, await publishing(human),
      query(context, pageQuery)));
  });
  app.get('/api/v1/workspaces/:id/social-accounts/:accountId', async context => {
    const human = context.get('human');
    const { account } = await socialCapabilities(db, human, validId(context.req.param('id')),
      validId(context.req.param('accountId')), services, await publishing(human));
    return context.json({ account });
  });
  app.delete('/api/v1/workspaces/:id/social-accounts/:accountId', async context => {
    await disconnectAccount(db, context.get('human'), validId(context.req.param('id')),
      validId(context.req.param('accountId')), await restIdempotency(context, true));
    return context.body(null, 204);
  });
  app.get('/api/v1/workspaces/:id/posts', async context => {
    const human = context.get('human');
    return context.json(await listPosts(db, human, validId(context.req.param('id')), query(context, workspacePostQuery),
      await publishing(human), services, 'shared'));
  });
  app.post('/api/v1/workspaces/:id/posts', async context => {
    const workspaceId = validId(context.req.param('id'));
    const draft = await createDraft(db, context.get('human'), { ...await input(context, workspaceDraftCreate), workspaceId },
      await restIdempotency(context, true, workspaceId));
    return context.json({ draft }, 201);
  });
  app.patch('/api/v1/workspaces/:id/posts/:postId', async context => {
    const draft = await updateDraft(db, context.get('human'), validId(context.req.param('postId')), await input(context, draftUpdate),
      await restIdempotency(context, true), validId(context.req.param('id')));
    return context.json({ draft });
  });
  app.post('/api/v1/workspaces/:id/posts/:postId/schedule', async context => {
    const human = context.get('human');
    const post = await schedulePost(db, human, validId(context.req.param('postId')), await input(context, schedulePostInput), services,
      await restIdempotency(context, true), { workspaceId: validId(context.req.param('id')), availability: await publishing(human) });
    return context.json({ post }, 202);
  });
  app.post('/api/v1/workspaces/:id/posts/:postId/publish', async context => {
    const human = context.get('human');
    const post = await publishPost(db, human, validId(context.req.param('postId')), await input(context, publishPostInput), services,
      await restIdempotency(context, true), { workspaceId: validId(context.req.param('id')), availability: await publishing(human) });
    return context.json({ post }, 202);
  });
  app.post('/api/v1/workspaces/:id/posts/:postId/cancel', async context => {
    const post = await cancelScheduledPost(db, context.get('human'), validId(context.req.param('postId')),
      await restIdempotency(context, true), validId(context.req.param('id')));
    return context.json({ post });
  });
  app.post('/api/v1/workspaces/:id/posts/:postId/targets/:targetId/retry', async context => {
    const human = context.get('human');
    const post = await retryTarget(db, human, validId(context.req.param('postId')), validId(context.req.param('targetId')), services,
      await restIdempotency(context, true), { workspaceId: validId(context.req.param('id')), availability: await publishing(human) });
    return context.json({ post }, 202);
  });
  app.get('/api/v1/workspaces/:id/accounts', async context => {
    const human = context.get('human');
    const availability = await publishing(human);
    const data = await listAccounts(db, human, validId(context.req.param('id')), services, availability);
    return context.json({ ...data, canSchedule: availability.allowed });
  });
  app.get('/api/v1/workspaces/:id/social-accounts/:accountId/capabilities', async context => {
    const human = context.get('human');
    const { snapshot } = await socialCapabilities(db, human, validId(context.req.param('id')),
      validId(context.req.param('accountId')), services, await publishing(human));
    return context.json(snapshot);
  });
  app.get('/api/v1/workspaces/:id/posts/:postId', async context => {
    const human = context.get('human');
    return context.json(await getPost(db, human, validId(context.req.param('id')), validId(context.req.param('postId')),
      await publishing(human), services));
  });
  app.post('/api/v1/workspaces/:id/accounts/connect', async context => {
    const workspaceId = validId(context.req.param('id'));
    const { provider } = await input(context, z.object({ provider: socialProviderInput }));
    return context.json({ url: await beginConnection(db, context.get('human'), workspaceId, provider, services) });
  });
  app.get('/api/v1/social/callback/:provider', async context => {
    const provider = socialProviderInput.safeParse(context.req.param('provider'));
    const redirect = new URL('/', services.config.appUrl);
    redirect.searchParams.set('settings', 'accounts');
    try {
      if (!provider.success || context.req.query('error')) throw new AppError(400, 'The provider declined the connection.');
      const connected = await finishConnection(db, context.get('human'), provider.data,
        context.req.query('state') ?? '', context.req.query('code') ?? '', services);
      redirect.searchParams.set('workspace', connected.workspaceId);
      if (connected.discoveryId) redirect.searchParams.set('discovery', connected.discoveryId);
      else redirect.searchParams.set('connection', 'connected');
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      redirect.searchParams.set('connection', 'incomplete');
    }
    return context.redirect(redirect.href, 303);
  });
  app.get('/api/v1/workspaces/:id/accounts/discovery/:discoveryId', async context => context.json(
    await listDiscovered(db, context.get('human'), validId(context.req.param('id')), validId(context.req.param('discoveryId')), services),
  ));
  app.post('/api/v1/workspaces/:id/accounts/discovery/:discoveryId', async context => {
    const { accounts } = await input(context, z.object({ accounts: z.array(z.string().min(1).max(250)).min(1).max(30)
      .refine(items => new Set(items).size === items.length, 'Select each account once') }));
    return context.json(await connectDiscovered(db, context.get('human'), validId(context.req.param('id')), validId(context.req.param('discoveryId')), accounts, services), 201);
  });
  app.post('/api/v1/workspaces/:id/accounts/:accountId/disconnect', async context => {
    await disconnectAccount(db, context.get('human'), validId(context.req.param('id')), validId(context.req.param('accountId')));
    return context.body(null, 204);
  });
  app.get('/api/v1/workspaces/:id/accounts/:accountId/creator', async context => context.json(
    await videoCreator(db, context.get('human'), validId(context.req.param('id')), validId(context.req.param('accountId')), services),
  ));
  app.get('/api/v1/publications', async context => {
    const range = publicationQuery.safeParse(context.req.query());
    if (!range.success) throw new AppError(400, 'Invalid publication filters or page size.', 'invalid_input');
    const human = context.get('human');
    return context.json(await publicationList(db, human, services.vault, range.data.workspace, range.data,
      { availability: await publishing(human), services }));
  });
  app.post('/api/v1/publications/:id/schedule', async context => {
    const publicationId = context.req.param('id');
    const existing = getScheduleTiming(publicationId);
    const timing = existing ?? startScheduleTiming(publicationId);
    if (existing) markSchedule(timing, 'handlerStart');
    try {
      return await withScheduleTiming(timing, async () => {
        const human = context.get('human');
        const post = await schedulePost(db, human, validId(publicationId), await input(context, scheduleInput), services,
          await restIdempotency(context, true), { availability: await publishing(human) });
        const response = context.json({ post }, 202);
        markSchedule(timing, 'responseReturned');
        return response;
      });
    } catch (error) {
      markSchedule(timing, 'handlerError');
      finalizeScheduleTiming(timing);
      throw error;
    }
  });
  app.post('/api/v1/publications/:id/review', async context => {
    const human = context.get('human');
    const decision = await input(context, approvalInput);
    if (decision.decision === 'approve') requireCapability(await publishing(human));
    return context.json({ post: await reviewPost(db, human, validId(context.req.param('id')), decision, services, await restIdempotency(context)) });
  });
  app.post('/api/v1/publications/:id/cancel', async context => {
    return context.json({ post: await cancelScheduledPost(db, context.get('human'), validId(context.req.param('id')), await restIdempotency(context)) });
  });
  app.post('/api/v1/publications/:id/reschedule', async context => {
    const { local } = await input(context, rescheduleInput);
    return context.json({ post: await reschedulePost(db, context.get('human'), validId(context.req.param('id')), local, await restIdempotency(context)) });
  });
  app.post('/api/v1/publications/:id/targets/:targetId/retry', async context => {
    const human = context.get('human');
    return context.json({
      post: await retryTarget(db, human, validId(context.req.param('id')), validId(context.req.param('targetId')), services,
        await restIdempotency(context, true), { availability: await publishing(human) }),
    }, 202);
  });
  app.post('/api/v1/publications/:id/targets/:targetId/reconcile', async context => context.json({
    post: await reconcileTarget(db, context.get('human'), validId(context.req.param('id')), validId(context.req.param('targetId')),
      await input(context, reconcileInput)),
  }));
}
