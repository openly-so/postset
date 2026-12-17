import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { z } from 'zod';
import { listCredentialCatalog, readAgent, revokeAgentAuthorization, revokeCredential, updateAgent } from '../../packages/application/access.ts';
import { AppError, type Human } from '../../packages/application/identity.ts';
import { oauthAuthorize, type ClientDocumentReader } from '../../packages/application/oauth.ts';
import type { Vault } from '../../packages/auth/secrets.ts';
import { agentAuthorization, agentInput, agentUpdate, apiKeyInput } from '../../packages/contracts/admin-catalog.ts';
import { id } from '../../packages/contracts/identity.ts';
import { pageQuery } from '../../packages/contracts/publishing.ts';
import type { Database } from '../../packages/database/index.ts';
import { accessManager } from './access.ts';
import { restIdempotency } from './idempotency.ts';

export function catalogId(raw: string) {
  const validated = id.safeParse(raw);
  if (!validated.success) throw new AppError(404, 'Resource not found.', 'not_found');
  return validated.data.toLowerCase();
}

export function catalogQuery<T>(context: Context, schema: z.ZodType<T>) {
  const parsed = schema.safeParse(context.req.query());
  if (!parsed.success) throw new AppError(400, 'Invalid filters or page size.', 'invalid_input');
  return parsed.data;
}

export function accessCatalogRoutes(app: OpenAPIHono<{ Variables: { human: Human } }>, db: Database, vault: Vault,
  input: <T>(context: Context, schema: z.ZodType<T>) => Promise<T>, readDocument?: ClientDocumentReader) {
  app.get('/api/v1/agents', async context => {
    const { items: agents, pagination } = await listCredentialCatalog(db, context.get('human'), 'agent', vault, catalogQuery(context, pageQuery));
    return context.json({ agents, pagination });
  });
  app.post('/api/v1/agents', async context => {
    const request = await input(context, agentInput);
    const { id, name, clientId } = await accessManager(db, context.get('human'), readDocument).create(
      { ...request, kind: 'agent' }, await restIdempotency(context, true), vault, 'POST /api/v1/agents');
    return context.json({ id, name, clientId }, 201);
  });
  app.get('/api/v1/agents/:id', async context => context.json(
    await readAgent(db, context.get('human'), catalogId(context.req.param('id')), vault, catalogQuery(context, pageQuery)),
  ));
  app.patch('/api/v1/agents/:id', async context => {
    await updateAgent(db, context.get('human'), catalogId(context.req.param('id')), await input(context, agentUpdate),
      await restIdempotency(context, true));
    return context.body(null, 204);
  });
  app.post('/api/v1/agents/:id/authorize', async context => {
    const { nonce } = await input(context, agentAuthorization);
    const url = await oauthAuthorize(db, context.get('human'), nonce, true, undefined,
      { agentId: catalogId(context.req.param('id')), idempotency: await restIdempotency(context, true), vault });
    return context.json({ url });
  });
  app.post('/api/v1/agents/:id/revoke', async context => {
    await revokeCredential(db, context.get('human'), catalogId(context.req.param('id')), await restIdempotency(context, true), 'agent');
    return context.body(null, 204);
  });
  app.delete('/api/v1/agents/:id/credentials/:credentialId', async context => {
    await revokeAgentAuthorization(db, context.get('human'), catalogId(context.req.param('id')), catalogId(context.req.param('credentialId')),
      await restIdempotency(context, true));
    return context.body(null, 204);
  });
  app.get('/api/v1/api-keys', async context => {
    const { items: keys, pagination } = await listCredentialCatalog(db, context.get('human'), 'api_key', vault, catalogQuery(context, pageQuery));
    return context.json({ keys, pagination });
  });
  app.post('/api/v1/api-keys', async context => {
    const request = await input(context, apiKeyInput);
    const { id, name, key } = await accessManager(db, context.get('human')).create(
      { ...request, kind: 'api_key' }, await restIdempotency(context, true), vault, 'POST /api/v1/api-keys');
    return context.json({ id, name, key }, 201);
  });
  app.delete('/api/v1/api-keys/:id', async context => {
    await revokeCredential(db, context.get('human'), catalogId(context.req.param('id')), await restIdempotency(context, true), 'api_key');
    return context.body(null, 204);
  });
}
