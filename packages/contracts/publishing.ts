import { z } from 'zod';
import { id } from './identity.ts';
import { publicationMediaDescription } from './publishing-formats.ts';

export const pageInput = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(2048).optional(),
});

export const publicationPageInput = pageInput.extend({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});

export const pageQuery = pageInput.extend({
  limit: z.preprocess(value => typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value, pageInput.shape.limit),
});
export const workspacePostQuery = publicationPageInput.extend({ limit: pageQuery.shape.limit });
export const publicationQuery = workspacePostQuery.extend({ workspace: id.optional() });

export const pagination = z.object({ next_cursor: z.string().nullable(), has_more: z.boolean() });

export const postStates = [
  'draft', 'pending_approval', 'scheduled', 'publishing', 'published',
  'partially_published', 'failed', 'canceled', 'outcome_unknown',
] as const;
export const targetStates = ['pending_approval', 'scheduled', 'publishing', 'published', 'retrying', 'failed', 'canceled', 'outcome_unknown'] as const;
export type TargetStatus = typeof targetStates[number];
export type PostStatus = typeof postStates[number];

export const youtubeOptions = z.object({
  title: z.string().trim().min(1).max(100).refine(value => !/[<>]/.test(value), 'Remove angle brackets from the title'),
  visibility: z.enum(['private', 'unlisted', 'public']),
  madeForKids: z.boolean(),
});
export const tiktokPrivacy = z.enum(['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY']);
export const tiktokOptions = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('draft'), consent: z.literal(true) }),
  z.object({ mode: z.literal('direct'), consent: z.literal(true), privacy: tiktokPrivacy,
    comment: z.boolean(), duet: z.boolean(), stitch: z.boolean(),
    ownBrand: z.boolean(), paidPartnership: z.boolean(), aiGenerated: z.boolean(),
  }).refine(options => !options.paidPartnership || ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS'].includes(options.privacy),
    'Paid partnerships need public or friends visibility'),
]);
const destination = z.object({ accountId: id, body: z.string().max(20000).optional(), includeMedia: z.boolean().default(true).describe(publicationMediaDescription),
  youtube: youtubeOptions.optional(), tiktok: tiktokOptions.optional(),
});
const localTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
export const rescheduleInput = z.object({ local: localTime });
const scheduledTime = z.object({ type: z.literal('scheduled'), local: localTime });
export const scheduleInput = z.object({
  revision: z.number().int().positive(),
  when: z.discriminatedUnion('type', [
    z.object({ type: z.literal('now') }),
    scheduledTime,
  ]),
  destinations: z.array(destination).min(1).max(15)
    .refine(items => new Set(items.map(item => item.accountId)).size === items.length, 'Choose each destination once'),
});

export const schedulePostInput = scheduleInput.extend({ when: scheduledTime });
export const publishPostInput = scheduleInput.omit({ when: true });

export const approvalInput = z.object({
  decision: z.enum(['approve', 'reject', 'request_changes']),
  note: z.string().trim().max(1000).optional(),
}).refine(value => value.decision === 'approve' || !!value.note, 'Add a reason for rejection or requested changes');

export const socialProviderInput = z.enum(['x', 'linkedin', 'threads', 'facebook', 'instagram', 'pinterest', 'youtube', 'google_business', 'tiktok']);

const reason = z.string().trim().min(8).max(500);
export const reconcileInput = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('published'), reason, externalId: z.string().regex(/^[A-Za-z0-9._:/-]{1,250}$/) }),
  z.object({ outcome: z.literal('absent'), reason }),
]);
