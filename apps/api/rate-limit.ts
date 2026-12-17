import { eq } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';
import ipaddr from 'ipaddr.js';
import { AppError, workspaceAccess, type Human } from '../../packages/application/identity.ts';
import { tokenHash } from '../../packages/auth/secrets.ts';
import type { Config } from '../../packages/config/index.ts';
import { id } from '../../packages/contracts/identity.ts';
import type { Database } from '../../packages/database/index.ts';
import { consumeRateLimit } from '../../packages/database/rate-limits.ts';
import { organizationMemberships } from '../../packages/database/schema.ts';

const message = 'Too many requests. Try again later.';

function isRead(method: string) {
  return method === 'GET' || method === 'HEAD';
}

function endpointClass(context: Context) {
  const path = context.req.path;
  if (path === '/mcp') return 'mcp';
  if (/\/(?:inbox|saved-replies)(?:\/|$)/.test(path) || /^\/api\/v1\/workspaces\/[^/]+\/conversations(?:\/|$)/i.test(path)) {
    return isRead(context.req.method) ? 'read' : 'inbox';
  }
  if (/^\/api\/v1\/(?:webhooks|webhook-endpoints|webhook-deliveries)(?:\/|$)/.test(path)) return 'webhook';
  if (/^\/api\/v1\/(?:publications\/|workspaces\/[^/]+\/posts\/[^/]+\/(?:schedule|publish|cancel|targets\/))/.test(path)) return 'publish';
  return isRead(context.req.method) ? 'read' : 'write';
}

function isAuthAction(path: string) {
  return /^\/api\/v1\/(?:maintenance\/reset|agents\/(?:consent(?:\/decision)?|[^/]+\/authorize)|security\/(?:password|backup-codes)|invitations\/(?:preview|accept)|social\/callback\/[^/]+)$/.test(path);
}

function clientNetwork(context: Context, runtime: Config['runtime']) {
  const value = context.req.header(runtime === 'worker' ? 'cf-connecting-ip' : 'x-postset-client-ip');
  if (!value || !ipaddr.isValid(value)) return 'unknown';
  const address = ipaddr.process(value);
  // Group IPv6 privacy addresses from the same client network.
  return address.kind() === 'ipv6' ? address.toByteArray().slice(0, 8).join('.') : address.toString();
}

function reject(context: Context, retryAfter: number) {
  const headers = { 'Retry-After': String(retryAfter), 'Cache-Control': 'no-store' };
  if (context.req.path === '/mcp') {
    return context.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message, data: { code: 'rate_limited' } } }, 429, headers);
  }
  if (context.req.path === '/oauth/token') {
    return context.json({ error: 'rate_limited', error_description: message }, 429, headers);
  }
  return context.json({ error: { code: 'rate_limited', message } }, 429, headers);
}

export function requestLimiter(db: Database, config: Config) {
  const limits = config.rateLimit;
  const consume = (bucket: string, limit: number) => consumeRateLimit(db, bucket, limit, limits.window);

  const ingress: MiddlewareHandler = async (context, next) => {
    const path = context.req.path;
    if (path === '/api/v1/health') return next();
    const category = path === '/oauth/token' || isAuthAction(path) ? 'auth'
      : path.startsWith('/api/auth/') ? (isRead(context.req.method) && !path.startsWith('/api/auth/callback/') ? 'authRead' : 'auth')
      : 'ip';
    const network = await tokenHash(clientNetwork(context, config.runtime));
    const retry = await consume(category + ':network:' + network, limits[category]);
    if (retry) return reject(context, retry);
    await next();
  };

  async function principal(context: Context, subject: Human, inboxWorkspace?: string) {
    const category = inboxWorkspace === undefined ? endpointClass(context) : 'inbox';
    const limit = limits[category];
    const actor = subject.delegation ? subject.delegation.kind + ':' + subject.delegation.id : 'user:' + subject.id;
    let retry = await consume(category + ':' + actor, limit);
    if (retry) return reject(context, retry);

    const organization = subject.delegation?.organizationId ?? (await db.select({ id: organizationMemberships.organizationId })
      .from(organizationMemberships).where(eq(organizationMemberships.userId, subject.id)))[0]?.id;
    if (!organization) return;

    const workspace = id.safeParse(inboxWorkspace || /^\/api\/v1\/workspaces\/([^/]+)/.exec(context.req.path)?.[1]);
    if (workspace.success) {
      // Only charge a workspace bucket when the principal can access it.
      const access = await workspaceAccess(db, subject, workspace.data).catch(error => {
        if (!(error instanceof AppError)) throw error;
      });
      if (access) {
        retry = await consume(category + ':workspace:' + access.id, limit * limits.workspaceMultiplier);
        if (retry) return reject(context, retry);
      }
    }

    retry = await consume(category + ':organization:' + organization, limit * limits.organizationMultiplier);
    if (retry) return reject(context, retry);
  }

  return { ingress, principal };
}
