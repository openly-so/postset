import { z } from '@hono/zod-openapi';
import { draftCapabilities } from './capabilities.ts';
import { id } from './identity.ts';
import { maximumDraftAttachments } from './publishing-formats.ts';

const body = z.string().max(20000);
const mediaIds = z.array(id).max(maximumDraftAttachments).refine(ids => new Set(ids).size === ids.length, 'Choose each attachment once')
  .describe('Uploaded media IDs in display order. Each destination applies its own attachment limits.');
const mediaAlt = z.array(z.object({
  id,
  alt: z.string().trim().max(1000).describe('Image description up to 1000 characters. Use an empty string to clear it.'),
})).max(maximumDraftAttachments).refine(items => new Set(items.map(item => item.id)).size === items.length, 'Choose each attachment once')
  .describe('Alt text for accessibility of attached images, sent to X and Bluesky. Each entry pairs a media ID with its description; an empty string clears the description, and omitted attachments keep their current description.');
export const draftCreate = z.object({ workspaceId: id, body, mediaIds: mediaIds.default([]), mediaAlt: mediaAlt.optional(), campaignId: id.nullable().optional(), plannedAt: z.iso.datetime().nullable().optional() });
export const workspaceDraftCreate = draftCreate.omit({ workspaceId: true });
export const draftUpdate = z.object({ revision: z.number().int().positive(), body, mediaIds: mediaIds.optional(), mediaAlt: mediaAlt.optional(), campaignId: id.nullable().optional(), plannedAt: z.iso.datetime().nullable().optional() });
export const draft = z.object({
  id, workspaceId: id, body, revision: z.number().int().positive(), campaignId: id.nullable().optional(),
  updatedAt: z.iso.datetime(), media: z.array(z.object({ id, filename: z.string(), mimeType: z.string(), size: z.number().int().positive(), alt: z.string().nullable() })),
});

export const draftRead = draft.extend({ capabilities: draftCapabilities });
