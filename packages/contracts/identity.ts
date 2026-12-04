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

export const workspaceInput = z.object({ name, timezone });
export const onboardingInput = workspaceInput.extend({ organizationName: name.optional(), bootstrapToken: token.optional() });
export const inviteInput = z.object({ email: z.email().transform(value => value.toLowerCase()), role: workspaceRole });
export const acceptInput = z.object({ token });
export const resetInput = z.object({ token, password: z.string().min(12).max(128) });
export const membershipInput = z.object({
  role: workspaceRole,
  accountScope: z.array(id).max(100).nullable().default(null),
  canSelfApprove: z.boolean().default(false),
}).refine(value => !value.canSelfApprove || value.role === 'editor');
