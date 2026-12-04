import { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { z } from 'zod';
import { AppError, type Human } from '../../packages/application/identity.ts';
import { id } from '../../packages/contracts/identity.ts';
import { blueskyJwks, blueskyMetadata, type blueskyProvider } from '../../packages/social/bluesky.ts';
import type { BlueskyConfig } from '../../packages/social/bluesky-config.ts';

const handle = z.object({ handle: z.string().trim().toLowerCase().max(253).regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/).optional() });

export function blueskyDiscovery(config: BlueskyConfig) {
  const app = new OpenAPIHono();
  app.get('/.well-known/bluesky-client.json', context => context.json(blueskyMetadata(config), 200, { 'Cache-Control': 'public, max-age=300' }));
  app.get('/.well-known/bluesky-jwks.json', context => context.json(blueskyJwks(config), 200, { 'Cache-Control': 'public, max-age=300' }));
  return app;
}

export function blueskyConnectionRoutes(app: OpenAPIHono<{ Variables: { human: Human } }>, config: BlueskyConfig,
  provider: ReturnType<typeof blueskyProvider>, input: <T>(context: Context, schema: z.ZodType<T>) => Promise<T>) {
  app.post('/api/v1/workspaces/:id/accounts/bluesky/connect', async context => {
    const space = id.safeParse(context.req.param('id'));
    if (!space.success) throw new AppError(404, 'Workspace not found.');
    const data = await input(context, handle);
    return context.json({ url: await provider.begin(context.get('human'), space.data, data.handle) });
  });
  app.get('/api/v1/social/callback/bluesky', async context => {
    const destination = new URL('/', config.origin);
    destination.searchParams.set('settings', 'accounts');
    try {
      const connected = await provider.finish(context.get('human'), new URL(context.req.url).searchParams);
      destination.searchParams.set('workspace', connected.workspaceId);
      destination.searchParams.set('connection', 'connected');
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      destination.searchParams.set('connection', 'incomplete');
    }
    return context.redirect(destination.href, 303);
  });
}
