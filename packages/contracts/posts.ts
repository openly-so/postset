import { z } from '@hono/zod-openapi';
import { id } from './identity.ts';

const body = z.string().max(20000);
const mediaIds = z.array(id).max(4).refine(ids => new Set(ids).size === ids.length, 'Choose each attachment once');
export const draftCreate = z.object({ workspaceId: id, body, mediaIds: mediaIds.default([]) });
export const draftUpdate = z.object({ revision: z.number().int().positive(), body, mediaIds: mediaIds.optional() });
export const draft = z.object({
  id, workspaceId: id, body, revision: z.number().int().positive(),
  updatedAt: z.iso.datetime(), media: z.array(z.object({ id, filename: z.string(), mimeType: z.string() })),
});
