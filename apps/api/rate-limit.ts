import { Context, type MiddlewareHandler } from 'hono';
import ipaddr from 'ipaddr.js';
import { AppError, organizationFor, workspaceAccess, type Human } from '../../packages/application/identity.ts';
import { tokenHash } from '../../packages/auth/secrets.ts';
import type { Config } from '../../packages/config/index.ts';
import { id } from '../../packages/contracts/identity.ts';
import type { Database } from '../../packages/database/index.ts';
import { consumeRateLimits, type RateLimitBucket } from '../../packages/database/rate-limits.ts';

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

function hasCredentials(context: Context) {
  return Boolean(context.req.header('authorization')) ||
    /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=/.test(context.req.header('cookie') ?? '');
}

function defersIngress(context: Context) {
  const path = context.req.path;
  return hasCredentials(context) && /^\/api\/v1\//i.test(path) &&
    !/^\/api\/v1\/(?:health|openapi\.json|maintenance\/reset|media\/[0-9a-f-]+\/agent-(?:read|write))$/i.test(path);
}

export function requestLimiter(db: Database, config: Config) {
  const limits = config.rateLimit;
  const pendingIngress = new WeakMap<Context, RateLimitBucket>();

  const ingress: MiddlewareHandler = async (context, next) => {
    const path = context.req.path;
    if (path === '/api/v1/health') return next();
    const category = path === '/oauth/token' || isAuthAction(path) ? 'auth'
      : path.startsWith('/api/auth/') ? (isRead(context.req.method) && !path.startsWith('/api/auth/callback/') ? 'authRead' : 'auth')
      : 'ip';
    const network = await tokenHash(clientNetwork(context, config.runtime));
    const bucket = { key: category + ':network:' + network, limit: limits[category] };
    if (defersIngress(context)) {
      pendingIngress.set(context, bucket);
      return next();
    }
    const retry = await consumeRateLimits(db, [bucket], limits.window);
    if (retry) return reject(context, retry);
    await next();
  };

  async function flushIngress(context: Context) {
    const bucket = pendingIngress.get(context);
    if (!bucket) return;
    pendingIngress.delete(context);
    const retry = await consumeRateLimits(db, [bucket], limits.window);
    return retry ? reject(context, retry) : undefined;
  }

  async function principal(context: Context, subject: Human, inboxWorkspace?: string) {
    const pending = pendingIngress.get(context);
    pendingIngress.delete(context);
    const category = inboxWorkspace === undefined ? endpointClass(context) : 'inbox';
    const limit = limits[category];
    const actor = subject.delegation ? subject.delegation.kind + ':' + subject.delegation.id : 'user:' + subject.id;
    const buckets: RateLimitBucket[] = [];
    if (pending) buckets.push(pending);
    buckets.push({ key: category + ':' + actor, limit });

    let organization: string | undefined = subject.delegation?.organizationId;
    if (!organization) {
      try { organization = (await organizationFor(db, subject))?.organizationId; }
      catch (error) { if (!(error instanceof AppError)) throw error; }
    }
    const workspace = id.safeParse(inboxWorkspace || /^\/api\/v1\/workspaces\/([^/]+)/.exec(context.req.path)?.[1]);
    if (workspace.success) {
      // Only charge a workspace bucket when the principal can access it.
      const access = await workspaceAccess(db, subject, workspace.data).catch(error => {
        if (!(error instanceof AppError)) throw error;
      });
      if (access) buckets.push({ key: category + ':workspace:' + access.id, limit: limit * limits.workspaceMultiplier });
    }
    if (organization) buckets.push({ key: category + ':organization:' + organization, limit: limit * limits.organizationMultiplier });

    const retry = await consumeRateLimits(db, buckets, limits.window);
    if (retry) return reject(context, retry);
  }

  return { ingress, principal, flushIngress };
}
