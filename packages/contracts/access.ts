import { z } from 'zod';
import { id } from './identity.ts';

export const scopes = [
  'workspaces:read', 'social_accounts:read', 'posts:read', 'posts:write', 'posts:schedule', 'posts:publish',
  'media:read', 'media:write', 'inbox:read', 'inbox:reply', 'inbox:assign', 'inbox:resolve',
  'inbox:x_manage',
] as const;
export type Scope = typeof scopes[number];

const scope = z.enum(scopes);
export const grantWorkspace = z.object({
  workspaceId: id,
  role: z.enum(['viewer', 'editor', 'supervisor']),
  accountScope: z.array(id).max(100).nullable().default(null),
  canSelfApprove: z.boolean().default(false),
}).refine(value => !value.canSelfApprove || value.role === 'editor');

const shared = z.object({
  name: z.string().trim().min(1).max(100),
  scopes: z.array(scope).min(1).max(scopes.length).transform(items => [...new Set(items)]),
  workspaces: z.array(grantWorkspace).min(1).max(25)
    .refine(items => new Set(items.map(item => item.workspaceId)).size === items.length),
});
const redirectUri = z.url().max(2048).refine(raw => {
  const url = new URL(raw);
  if (url.username || url.password || url.hash) return false;
  return url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
}, 'Use HTTPS or a local OAuth callback');

export const createAccessInput = z.discriminatedUnion('kind', [
  shared.extend({ kind: z.literal('api_key') }),
  shared.extend({
    kind: z.literal('agent'), redirectUri,
    clientId: z.url({ protocol: /^https$/ }).max(2048).refine(raw => {
      const url = new URL(raw);
      return !url.username && !url.password && !url.hash && !url.search && url.pathname !== '/' && url.href === raw;
    }, 'Enter an HTTPS metadata document URL').optional(),
  }),
]);
