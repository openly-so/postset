import { z } from 'zod';
import { id } from './identity.ts';

export const inboxFilters = z.object({
  workspaceId: id.optional(), accountId: id.optional(),
  query: z.string().trim().max(120).optional(),
  status: z.enum(['open', 'resolved', 'all']).default('open'),
  sort: z.enum(['latest', 'oldest']).default('latest'),
  /** A saved view. When given it replaces `status`. */
  view: z.enum(['open', 'mine', 'unassigned', 'leads', 'done']).optional(),
});

export const inboxLabels = ['question', 'lead', 'praise', 'complaint'] as const;
export const labelInput = z.object({ label: z.enum(inboxLabels).nullable() });
export const savedReplyInput = z.object({ title: z.string().trim().min(1).max(80), body: z.string().trim().min(1).max(2000) });
export const suggestInput = z.object({ style: z.enum(['draft', 'friendlier', 'shorter']).default('draft'), text: z.string().trim().max(2000).optional() });

export const replyInput = z.object({
  replyTo: id, text: z.string().trim().min(1).max(2000), requestId: id,
});
