import { catalogId, catalogQuery } from './admin-catalog.ts';
import { restIdempotency } from './idempotency.ts';
import { OpenAPIHono } from '@hono/zod-openapi';
import { z } from 'zod';
import type { Context } from 'hono';
import type { Vault } from '../../packages/auth/secrets.ts';
import type { Human } from '../../packages/application/identity.ts';
import { pageQuery } from '../../packages/contracts/publishing.ts';
import { webhookDeliveryQuery, webhookUpdate } from '../../packages/contracts/admin-catalog.ts';
import { webhookInput } from '../../packages/contracts/webhooks.ts';
import type { Database } from '../../packages/database/index.ts';
import type { Egress } from '../../packages/webhooks/network.ts';
import { disableWebhook, listWebhookCatalog, listWebhookDeliveries, listWebhooks, readWebhook, readWebhookDelivery, registerWebhook,
  retryWebhook, rotateWebhookSecret, updateWebhook, webhookHistory } from '../../packages/webhooks/service.ts';

export function webhookRoutes(app: OpenAPIHono<{ Variables: { human: Human } }>, db: Database, vault: Vault, egress: Egress,
  input: <T>(context: Context, schema: z.ZodType<T>) => Promise<T>,
) {
  app.get('/api/v1/webhooks', async context => context.json({ endpoints: await listWebhooks(db, context.get('human')) }));
  for (const path of ['/api/v1/webhooks', '/api/v1/webhook-endpoints']) {
    app.post(path, async context => context.json(
      await registerWebhook(db, context.get('human'), await input(context, webhookInput), vault, egress,
        await restIdempotency(context, true)), 201));
  }
  app.get('/api/v1/webhooks/:id/deliveries', async context => context.json({
    deliveries: await webhookHistory(db, context.get('human'), catalogId(context.req.param('id'))),
  }));
  app.post('/api/v1/webhooks/:id/disable', async context => {
    await disableWebhook(db, context.get('human'), catalogId(context.req.param('id')), await restIdempotency(context));
    return context.body(null, 204);
  });
  app.post('/api/v1/webhooks/:id/rotate-secret', async context => context.json(
    await rotateWebhookSecret(db, context.get('human'), catalogId(context.req.param('id')), vault),
  ));
  app.post('/api/v1/webhooks/deliveries/:id/retry', async context => {
    await retryWebhook(db, context.get('human'), catalogId(context.req.param('id')), await restIdempotency(context));
    return context.body(null, 204);
  });
  app.get('/api/v1/webhook-endpoints', async context => context.json(
    await listWebhookCatalog(db, context.get('human'), vault, catalogQuery(context, pageQuery)),
  ));
  app.get('/api/v1/webhook-endpoints/:id', async context => context.json(
    await readWebhook(db, context.get('human'), catalogId(context.req.param('id'))),
  ));
  app.patch('/api/v1/webhook-endpoints/:id', async context => context.json(
    await updateWebhook(db, context.get('human'), catalogId(context.req.param('id')), await input(context, webhookUpdate),
      egress, await restIdempotency(context, true)),
  ));
  app.delete('/api/v1/webhook-endpoints/:id', async context => {
    await disableWebhook(db, context.get('human'), catalogId(context.req.param('id')), await restIdempotency(context, true));
    return context.body(null, 204);
  });
  app.get('/api/v1/webhook-deliveries', async context => context.json(
    await listWebhookDeliveries(db, context.get('human'), vault, catalogQuery(context, webhookDeliveryQuery)),
  ));
  app.get('/api/v1/webhook-deliveries/:id', async context => context.json(
    await readWebhookDelivery(db, context.get('human'), catalogId(context.req.param('id')), vault, catalogQuery(context, pageQuery)),
  ));
  app.post('/api/v1/webhook-deliveries/:id/retry', async context => {
    await retryWebhook(db, context.get('human'), catalogId(context.req.param('id')), await restIdempotency(context, true));
    return context.body(null, 204);
  });
}
