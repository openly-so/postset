import { z } from 'zod';
import { id } from './identity.ts';

export const publicEvents = [
  'post.created', 'post.updated', 'post.scheduled', 'post.approval_requested', 'post.approved', 'post.rejected',
  'post.published', 'post.failed', 'account.connected', 'account.disconnected', 'account.reconnect_required',
  'inbox.conversation.created', 'inbox.message.received', 'inbox.reply.sent',
] as const;
export type PublicEvent = typeof publicEvents[number];

export const webhookInput = z.object({
  url: z.url({ protocol: /^https$/ }).max(2048),
  workspaceId: id.nullable().default(null),
  events: z.array(z.enum(publicEvents)).min(1).max(publicEvents.length)
    .transform(items => [...new Set(items)]),
});
