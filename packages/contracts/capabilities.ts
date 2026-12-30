import { z } from '@hono/zod-openapi';

export const capability = z.discriminatedUnion('allowed', [
  z.object({ allowed: z.literal(true), code: z.null(), reason: z.null() }),
  z.object({ allowed: z.literal(false), code: z.string(), reason: z.string() }),
]);

export type Capability = z.infer<typeof capability>;

export const workspaceCapabilities = z.object({
  createDraft: capability, reviewPosts: capability, manage: capability, connectAccount: capability,
  schedule: capability, publish: capability, requestApproval: capability, inbox: capability, xChat: capability,
});

export const draftCapabilities = z.object({
  edit: capability, delete: capability, schedule: capability, publish: capability, requestApproval: capability,
});

export const publicationCapabilities = z.object({
  approve: capability, requestChanges: capability, cancel: capability, reschedule: capability,
});

export const destinationCapabilities = z.object({ retry: capability, reconcile: capability });

export const accountCapabilities = z.object({
  schedule: capability, publish: capability, requestApproval: capability, reconnect: capability, disconnect: capability,
  enableInbox: capability, disableInbox: capability, readDirectMessages: capability, sendDirectMessages: capability,
  manageXChat: capability,
});

const providerCapability = z.object({
  state: z.enum(['available', 'requires_scope', 'app_review_required', 'account_ineligible',
    'provider_tier_required', 'quota_limited', 'unsupported', 'not_verified', 'temporarily_unavailable']),
  required_scopes: z.array(z.string()), reason: z.string().nullable(),
});

export const publishingFormats = z.object({
  blueskyImages: capability.optional(),
  instagramCarousel: capability.optional(),
  pinterestVideo: capability.optional(),
});

export const socialCapabilityResponse = z.object({
  provider: z.string(), social_account_id: z.uuid(), checked_at: z.iso.datetime(),
  capabilities: accountCapabilities,
  publishingFormats,
  providerCapabilities: z.object({
    publish: providerCapability, inbox: providerCapability, readDirectMessages: providerCapability, sendDirectMessages: providerCapability,
  }),
});

export const inboxCapabilities = z.object({
  reply: capability, assign: capability, resolve: capability, reconcile: capability,
});
