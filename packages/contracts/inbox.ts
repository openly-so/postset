import { z } from 'zod';
import { id } from './identity.ts';

export const inboxFilters = z.object({
  workspaceId: id.optional(), accountId: id.optional(),
  query: z.string().trim().max(120).optional(),
  status: z.enum(['open', 'resolved', 'all']).default('open'),
  sort: z.enum(['latest', 'oldest']).default('latest'),
});

export const replyInput = z.object({
  replyTo: id, text: z.string().trim().min(1).max(2000), requestId: id,
});
