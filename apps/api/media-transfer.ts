import { OpenAPIHono } from '@hono/zod-openapi';
import { z } from 'zod';
import { principalForJob, requireScope } from '../../packages/application/access.ts';
import { AppError, type Human } from '../../packages/application/identity.ts';
import { getMedia, uploadMedia } from '../../packages/application/media.ts';
import type { Vault } from '../../packages/auth/secrets.ts';
import type { Database } from '../../packages/database/index.ts';
import type { requestLimiter } from './rate-limit.ts';
import type { Storage, StoredObject } from '../../packages/storage/index.ts';

const payload = z.object({ credentialId: z.uuid(), familyId: z.uuid(), expires: z.number().int() });
type Mode = 'write' | 'read';
const domain = (assetId: string, mode: Mode) => `agent-media:${assetId}:${mode}`;

export function mediaResponse(object: StoredObject & { mimeType: string }) {
  return new Response(object.stream, {
    headers: {
      'Content-Type': object.mimeType, 'Content-Length': String(object.size), 'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
    },
  });
}

export async function mediaTransfer(vault: Vault, subject: Human, origin: string, assetId: string, mode: Mode) {
  requireScope(subject, mode === 'read' ? 'media:read' : 'media:write');
  if (!subject.delegation?.familyId) throw new AppError(403, 'An OAuth agent session is required.');
  const expires = Date.now() + 10 * 60000;
  const data = await vault.seal(JSON.stringify({ credentialId: subject.delegation.id, familyId: subject.delegation.familyId, expires }),
    domain(assetId, mode));
  return {
    id: assetId, expiresAt: new Date(expires).toISOString(),
    url: `${origin}/api/v1/media/${assetId}/agent-${mode}`,
    authorization: 'Bearer pmt_' + Buffer.from(data).toString('base64url'),
  };
}

export function mediaTransferRoutes(db: Database, vault: Vault, storage: Storage, limiter: ReturnType<typeof requestLimiter>) {
  const app = new OpenAPIHono();
  async function principal(assetId: string, mode: Mode, authorization?: string) {
    const value = /^Bearer pmt_([A-Za-z0-9_-]{1,2048})$/.exec(authorization ?? '')?.[1];
    if (!value || !z.uuid().safeParse(assetId).success) throw new AppError(401, 'Invalid media access.');
    const decrypted = await vault.open(Buffer.from(value, 'base64url').toString('utf8'), domain(assetId, mode)).catch(() => undefined);
    const grant = payload.safeParse(decrypted ? JSON.parse(decrypted) : undefined);
    if (!grant.success || grant.data.expires <= Date.now()) throw new AppError(401, 'Media access expired.');
    const actor = await principalForJob(db, grant.data.credentialId, grant.data.familyId);
    if (!actor) throw new AppError(401, 'Media access was revoked.');
    requireScope(actor, mode === 'read' ? 'media:read' : 'media:write');
    return actor;
  }
  app.put('/api/v1/media/:id/agent-write', async context => {
    const id = context.req.param('id');
    const actor = await principal(id, 'write', context.req.header('authorization'));
    const limited = await limiter.principal(context, actor);
    if (limited) return limited;
    await uploadMedia(db, storage, actor, id, context.req.raw);
    return context.body(null, 204, { 'Cache-Control': 'no-store' });
  });
  app.get('/api/v1/media/:id/agent-read', async context => {
    const id = context.req.param('id');
    const actor = await principal(id, 'read', context.req.header('authorization'));
    const limited = await limiter.principal(context, actor);
    if (limited) return limited;
    return mediaResponse(await getMedia(db, storage, actor, id));
  });
  return app;
}
