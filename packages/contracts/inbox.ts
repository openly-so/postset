import { z } from 'zod';
import { pageInput, pageQuery } from './publishing.ts';
import { id } from './identity.ts';

export const inboxFilters = z.object({
  kind: z.enum(['mention','comment','message','review']).optional(),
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

const messageText = z.string().trim().min(1).max(2000);
export const replyInput = z.object({ replyTo: id.optional(), text: messageText, requestId: id });
export const conversationMessageInput = z.object({ replyTo: id.optional(), text: messageText });
export const commentReplyInput = conversationMessageInput.required({ replyTo: true });
export const directMessageInput = conversationMessageInput.pick({ text: true });
/**
 * Assign a conversation to one member (`userId`) or one authorized agent (`agentId`). Assigning one clears the other;
 * sending either as null unassigns the conversation.
 */
export const assignConversationInput = z.object({
  userId: z.string().max(200).nullable().optional(),
  agentId: z.uuid().nullable().optional(),
}).refine(value => value.userId == null || value.agentId == null, { message: 'Assign a member or an agent, not both.' })
  .refine(value => value.userId !== undefined || value.agentId !== undefined, { message: 'Send userId or agentId.' });
export const resolveConversationInput = z.object({ resolved: z.boolean() });

export const conversationTypes = ['comment_thread', 'direct_message', 'review', 'reply_thread'] as const;
const conversationFilters = {
  accountId: id.optional(), type: z.enum(conversationTypes).optional(),
  status: inboxFilters.shape.status.removeDefault().default('all'),
  /** `me` is the caller: the agent itself for an agent, otherwise the signed-in member or key owner. */
  assignee: z.enum(['me', 'unassigned']).optional(),
};
export const conversationPageInput = pageInput.extend(conversationFilters);
export const conversationPageQuery = pageQuery.extend(conversationFilters);
