import { restIdempotency } from './idempotency.ts';
import { OpenAPIHono } from '@hono/zod-openapi';
import { z } from 'zod';
import type { Context } from 'hono';
import type { Vault } from '../../packages/auth/secrets.ts';
import { AppError, type Human } from '../../packages/application/identity.ts';
import { webhookInput } from '../../packages/contracts/webhooks.ts';
import type { Database } from '../../packages/database/index.ts';
import type { Egress } from '../../packages/webhooks/network.ts';
import { disableWebhook, listWebhooks, registerWebhook, retryWebhook, rotateWebhookSecret, webhookHistory } from '../../packages/webhooks/service.ts';

function id(value: string) {
  const validated = z.uuid().safeParse(value);
  if (!validated.success) throw new AppError(404, 'Webhook resource not found');
  return validated.data;
}

export function webhookRoutes(app: OpenAPIHono<{ Variables: { human: Human } }>, db: Database, vault: Vault, egress: Egress,
  input: <T>(context: Context, schema: z.ZodType<T>) => Promise<T>,
) {
  app.get('/api/v1/webhooks', async context => context.json({ endpoints: await listWebhooks(db, context.get('human')) }));
  app.post('/api/v1/webhooks', async context => context.json(
    await registerWebhook(db, context.get('human'), await input(context, webhookInput), vault, egress, await restIdempotency(context, true)), 201));
  app.get('/api/v1/webhooks/:id/deliveries', async context => context.json({
    deliveries: await webhookHistory(db, context.get('human'), id(context.req.param('id'))),
  }));
  app.post('/api/v1/webhooks/:id/disable', async context => {
    await disableWebhook(db, context.get('human'), id(context.req.param('id')), await restIdempotency(context));
    return context.body(null, 204);
  });
  app.post('/api/v1/webhooks/:id/rotate-secret', async context => context.json(
    await rotateWebhookSecret(db, context.get('human'), id(context.req.param('id')), vault),
  ));
  app.post('/api/v1/webhooks/deliveries/:id/retry', async context => {
    await retryWebhook(db, context.get('human'), id(context.req.param('id')), await restIdempotency(context));
    return context.body(null, 204);
  });
}
