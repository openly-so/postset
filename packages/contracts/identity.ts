import { z } from 'zod';

const name = z.string().trim().min(1).max(100);
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const timezone = z.string().max(128).refine(value => {
  try {
    Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, 'Enter a valid IANA timezone');

export const id = z.uuid();
export const workspaceRole = z.enum(['supervisor', 'editor', 'viewer']);

/** A small square logo, resized in the browser before upload. */
export const workspaceImage = z.string().max(120_000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/);
export const workspaceInput = z.object({ name, timezone, image: workspaceImage.optional() });
export const onboardingInput = workspaceInput.extend({ organizationName: name.optional(), bootstrapToken: token.optional() });
export const inviteInput = z.object({
  email: z.email().transform(value => value.toLowerCase()), role: workspaceRole,
  name: z.string().trim().max(100).optional(),
  accountScope: z.array(id).min(1).max(100).nullable().default(null),
  canSelfApprove: z.boolean().default(false),
}).refine(value => !value.canSelfApprove || value.role === 'editor');
/** Several people with the same role, optionally emailed by Postset. */
export const invitesInput = z.object({
  people: z.array(z.object({ email: z.email().transform(value => value.toLowerCase()), name: z.string().trim().max(100).optional() })).min(1).max(20)
    .refine(items => new Set(items.map(item => item.email)).size === items.length, 'Each email can be invited once.'),
  role: workspaceRole,
  accountScope: z.array(id).min(1).max(100).nullable().default(null),
  canSelfApprove: z.boolean().default(false),
  send: z.boolean().default(true),
}).refine(value => !value.canSelfApprove || value.role === 'editor');
export const memberUpdate = z.object({
  role: z.enum(['admin', 'supervisor', 'editor', 'viewer']),
  accountScope: z.array(id).min(1).max(100).nullable().default(null),
  canSelfApprove: z.boolean().default(false),
}).refine(value => !value.canSelfApprove || value.role === 'editor');
export const acceptInput = z.object({ token });
export const resetInput = z.object({ token, password: z.string().min(12).max(128) });
export const membershipInput = z.object({
  role: workspaceRole,
  accountScope: z.array(id).max(100).nullable().default(null),
  canSelfApprove: z.boolean().default(false),
}).refine(value => !value.canSelfApprove || value.role === 'editor');
/** The person's own email, typed to confirm deleting their account. */
export const deleteAccountInput = z.object({ email: z.string().trim().min(1, 'Type your email exactly as shown.').max(320) });
