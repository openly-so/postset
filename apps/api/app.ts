import { accessCatalogRoutes } from './admin-catalog.ts';
import { restIdempotency } from './idempotency.ts';
import { idempotencyKey } from '../../packages/contracts/idempotency.ts';
import { latestPushed, listNotifications, markRead, readInput, removePushSubscriptions, savePushSubscription, subscriptionInput } from '../../packages/application/notifications.ts';
import { createRoute, OpenAPIHono, z as openApiSchema } from '@hono/zod-openapi';
import { and, desc, eq, gt, ne, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import type { z } from 'zod';
import type { Egress } from '../../packages/webhooks/network.ts';
import { inboxRoutes } from './inbox.ts';
import { securityRoutes } from './security.ts';
import { blueskyConnectionRoutes, blueskyDiscovery } from './bluesky.ts';
import { blueskyProvider } from '../../packages/social/bluesky.ts';
import { describePublicApi, idempotencyConflict, rateLimited, scopedSecurity } from './openapi.ts';
import { mediaResponse, mediaTransferRoutes } from './media-transfer.ts';
import { readProviderMedia } from '../../packages/media/provider-link.ts';
import { incomingSocial } from './incoming-social.ts';
import { workspaceManagement } from './workspaces.ts';
import { webhookRoutes } from './webhooks.ts';
import { billingRoutes, stripeWebhooks } from './billing.ts';
import { billingService, entitlement } from '../../packages/billing/service.ts';
import { deleteAccount, deletionPreview } from '../../packages/application/account-deletion.ts';
import { accessManager, bearer, publicAccessRoutes } from './access.ts';
import { publishingAvailability, workspacesWithCapabilities } from '../../packages/application/workspace-capabilities.ts';
import { createAccessInput } from '../../packages/contracts/access.ts';
import { agentRegistration, authorizationQuery } from '../../packages/application/oauth.ts';
import { onlyHuman, principalForKey, recordCredentialUse, requireScope } from '../../packages/application/access.ts';
import { publicationRoutes } from './publishing.ts';
import { adapters } from '../../packages/social/index.ts';
import type { SocialAdapters } from '../../packages/social/provider.ts';
import { rewriteDraft, rewriteStyles, type RewriteStyle } from '../../packages/ai/index.ts';
import { requestLimiter } from './rate-limit.ts';
import { makeAuth } from '../../packages/auth/index.ts';
import { withRequestCache } from '../../packages/database/request-cache.ts';
import type { Vault } from '../../packages/auth/secrets.ts';
import type { Config } from '../../packages/config/index.ts';
import type { Database } from '../../packages/database/index.ts';
import { sessions } from '../../packages/database/schema.ts';
import { mediaIntent, workspaceMediaIntent } from '../../packages/contracts/media.ts';
import { beginUpload, completeMedia, getMedia, mediaMetadata, uploadMedia } from '../../packages/application/media.ts';
import type { Storage } from '../../packages/storage/index.ts';
import { draft, draftCreate, draftRead, draftUpdate } from '../../packages/contracts/posts.ts';
import { createDraft, deleteDraft, listDrafts, updateDraft } from '../../packages/application/drafts.ts';
import { acceptInput, deleteAccountInput, id, inviteInput, invitesInput, memberUpdate, onboardingInput, resetInput, workspaceInput } from '../../packages/contracts/identity.ts';
import { invitePeople, removeMember, updateMember } from '../../packages/application/members.ts';
import { queueEmail } from '../../packages/email/index.ts';
import {
  acceptInvitation, addWorkspace, invitationPreview, AppError, createOrganization, inviteMember,
  listWorkspaceMembers, listWorkspaces, organizationFor, resetFromMaintenance, revokeInvitation, setWorkspaceArchived, workspaceAccess, type Human,
} from '../../packages/application/identity.ts';

function mediaId(value: string) {
  const parsed = id.safeParse(value);
  if (!parsed.success) throw new AppError(404, 'Media or workspace not found.');
  return parsed.data;
}

async function input<T>(context: Context, schema: z.ZodType<T>) {
  if (!context.req.header('content-type')?.toLowerCase().startsWith('application/json')) {
    throw new AppError(400, 'Send an application/json request');
  }
  const parsed = schema.safeParse(await context.req.json().catch(() => undefined));
  if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? 'Invalid request', 'invalid_input');
  return parsed.data;
}

export function makeApp(db: Database, config: Config, vault: Vault, storage?: Storage, social: SocialAdapters = adapters,
  egress?: Egress, canNormalize = false, onMediaReady?: (assetId: string) => void) {
  const app = new OpenAPIHono<{ Variables: { human: Human } }>({
    defaultHook(result, context) {
      if (!result.success) return context.json({ error: {
        code: 'invalid_input', message: result.error.issues[0]?.message ?? 'Invalid request',
      } }, 400);
    },
  });
  const auth = makeAuth(db, config, vault);
  const limiter = requestLimiter(db, config);
  app.use('*', async (_context, next) => { await withRequestCache(() => next()); });
  for (const path of ['/api/*', '/mcp', '/oauth/token',
    '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp']) {
    app.use(path, limiter.ingress);
  }
  describePublicApi(app.openAPIRegistry, { media: !!storage, webhooks: !!egress });
  const bluesky = config.bluesky && blueskyProvider(db, vault, config.bluesky);
  const services = { adapters: bluesky ? { ...social, bluesky: bluesky.adapter } : social, config, vault, canNormalize };
  const publishing = async (human: Human) => {
    if (!storage || config.mode === 'self-hosted') return publishingAvailability(!!storage, true);
    const membership = await organizationFor(db, human);
    return publishingAvailability(true, !!membership &&
      (await entitlement(db, membership.organizationId, config.mode, !!config.policy)).publishing);
  };
  app.route('/', stripeWebhooks(db, config));
  app.route('/', incomingSocial(db, config));
  if (config.bluesky) app.route('/', blueskyDiscovery(config.bluesky));
  app.route('/', publicAccessRoutes(config.appUrl, db, services, publishing, config.mode, !!egress?.readDocument, limiter, storage));
  if (storage) app.route('/', mediaTransferRoutes(db, vault, storage, limiter));
  if (storage) app.on(['GET', 'HEAD'], '/api/provider-media/:token', async context => {
    const object = await readProviderMedia(db, vault, storage, context.req.param('token'));
    if (!object) throw new AppError(404, 'Media unavailable.');
    const response = mediaResponse(object);
    response.headers.delete('Cross-Origin-Resource-Policy');
    if (context.req.method === 'HEAD') {
      await response.body?.cancel();
      return new Response(null, { headers: response.headers });
    }
    return response;
  });

  app.onError((error, context) => {
    if (error instanceof AppError) return context.json({ error: { code: error.code, message: error.message } }, error.status);
    const requestId = crypto.randomUUID();
    const cause = error.cause;
    const code = cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(cause.code)
      ? cause.code : undefined;
    const responseStatus = 'status' in error && typeof error.status === 'number' ? error.status : undefined;
    const upstreamCode = 'providerCode' in error && typeof error.providerCode === 'string' ? error.providerCode : undefined;
    console.error('Request failed', { requestId, path: context.req.routePath, errorType: error.name, code, responseStatus, upstreamCode });
    return context.json({ error: { code: 'internal_error', message: 'Unexpected server error', requestId } }, 500);
  });
  app.use('/api/*', async (context, next) => {
    context.header('Cache-Control', 'no-store');
    context.header('X-Content-Type-Options', 'nosniff');
    context.header('Referrer-Policy', 'no-referrer');
    await next();
  });
  app.on(['GET', 'POST'], '/api/auth/*', async context => {
    const response = await auth.handler(context.req.raw);
    const retryAfter = response.headers.get('retry-after') ?? response.headers.get('x-retry-after');
    if (response.status !== 429 || !retryAfter) return response;
    const headers = new Headers(response.headers);
    headers.set('Retry-After', retryAfter);
    headers.set('Cache-Control', 'no-store');
    return new Response(response.body, { status: 429, headers });
  });
  app.get('/api/v1/health', async context => {
    try {
      await db.execute(sql`select 1`);
      return context.json({ status: 'ok' });
    } catch {
      return context.json({ status: 'unavailable' }, 503);
    }
  });
  app.get('/api/config', context => context.json({ mode: config.mode, emailVerification: !!config.smtp, google: !!config.googleLogin, legal: config.legal ?? null, gtm: config.gtm ?? null,
    rewrite: config.mode === 'self-hosted' && !!config.ai, webhookDelivery: !!egress, pushKey: config.push?.publicKey ?? null }));
  app.doc('/api/v1/openapi.json', {
    openapi: '3.1.0',
    info: { title: 'Postset API', version: '0.1.0' },
  });
  app.use('/api/v1/*', async (context, next) => {
    const method = context.req.method;
    const usingKey = bearer(context.req.header('authorization'))?.startsWith('psk_');
    if (!usingKey && method !== 'GET' && method !== 'HEAD' && context.req.header('origin') !== config.appUrl) {
      const limited = await limiter.flushIngress(context);
      if (limited) return limited;
      throw new AppError(403, 'Invalid request origin');
    }
    await next();
  });
  app.post('/api/v1/maintenance/reset', async context => {
    if (config.mode !== 'self-hosted' || config.smtp) throw new AppError(404, 'Route unavailable');
    const { token, password } = await input(context, resetInput);
    await resetFromMaintenance(db, token, password);
    return context.body(null, 204);
  });
  app.use('/api/v1/*', async (context, next) => {
    try {
      const token = bearer(context.req.header('authorization'));
      if (context.req.header('authorization')) {
        const principal = token ? await principalForKey(db, token) : null;
        if (!principal) throw new AppError(401, 'Invalid API key.');
        const limited = await limiter.principal(context, principal);
        if (limited) return limited;
        await recordCredentialUse(db, principal.delegation.id);
        const { method, path } = context.req;
        const allowed = /^\/api\/v1\/(drafts(?:\/[0-9a-f-]+)?|publications(?:\/[0-9a-f-]+\/(?:schedule|cancel|reschedule))?|inbox(?:\/[0-9a-f-]+(?:\/(?:assignees|resolve|reply|assign))?)?|workspaces(?:\/[0-9a-f-]+\/accounts)?|media(?:\/intents|\/[0-9a-f-]+\/(?:content|complete)))$/i.test(path);
        const resourceRead = /^\/api\/v1\/workspaces\/[0-9a-f-]+(?:\/posts\/[0-9a-f-]+|\/social-accounts\/[0-9a-f-]+\/capabilities)?$/i.test(path);
        const catalogRead = /^(?:\/api\/v1\/social-providers|\/api\/v1\/workspaces\/[0-9a-f-]+\/(?:posts|social-accounts(?:\/[0-9a-f-]+)?|media\/[0-9a-f-]+))$/i.test(path);
        const catalogWrite = /^\/api\/v1\/workspaces\/[0-9a-f-]+\/(?:posts(?:\/[0-9a-f-]+\/(?:schedule|publish|cancel|targets\/[0-9a-f-]+\/retry))?|media\/uploads(?:\/[0-9a-f-]+\/complete)?)$/i.test(path);
        const catalogUpdate = /^\/api\/v1\/workspaces\/[0-9a-f-]+\/posts\/[0-9a-f-]+$/i.test(path);
        const inboxRead = /^\/api\/v1\/workspaces\/[0-9a-f-]+\/conversations(?:\/[0-9a-f-]+(?:\/(?:messages|assignees))?)?$/i.test(path);
        const inboxWrite = /^\/api\/v1\/workspaces\/[0-9a-f-]+\/conversations\/[0-9a-f-]+\/(?:messages|assign|resolve)$/i.test(path);
        const catalog = (method === 'GET' && (catalogRead || inboxRead)) || (method === 'POST' && (catalogWrite || inboxWrite)) ||
          (method === 'PATCH' && catalogUpdate);
        if (!(allowed || catalog || (method === 'GET' && resourceRead)) || (method !== 'GET' && /\/(?:workspaces|accounts)$/.test(path))) {
          throw new AppError(403, 'This endpoint requires a human session.');
        }
        context.set('human', principal);
        return next();
      }
      const { headers: renewed, response: session } = await auth.api.getSession({ headers: context.req.raw.headers, returnHeaders: true });
      if (!session) throw new AppError(401, 'Sign in to continue');
      // The renewed cookie has to reach the browser, not only the database row.
      for (const cookie of renewed.getSetCookie()) context.header('Set-Cookie', cookie, { append: true });
      if (config.smtp && !session.user.emailVerified) throw new AppError(403, 'Verify your email first');
      const limited = await limiter.principal(context, session.user);
      if (limited) return limited;
      context.set('human', session.user);
      await next();
    } catch (error) {
      const limited = await limiter.flushIngress(context);
      if (limited) return limited;
      throw error;
    }
  });
  app.get('/api/v1/me', async context => {
    const human = context.get('human');
    const organization = (await organizationFor(db, human)) ?? null;
    const access = organization && await entitlement(db, organization.organizationId, config.mode);
    const plan = access && config.mode === 'cloud' ? { id: access.plan, interval: access.interval, inbox: access.inbox } : null;
    return context.json({ user: human, organization, plan });
  });
  app.get('/api/v1/sessions', async context => {
    const human = context.get('human');
    onlyHuman(human);
    const current = await auth.api.getSession({ headers: context.req.raw.headers });
    const list = await db.select({ id: sessions.id, userAgent: sessions.userAgent, expiresAt: sessions.expiresAt,
      updatedAt: sessions.updatedAt, location: sessions.location, ipAddress: sessions.ipAddress }).from(sessions).where(and(eq(sessions.userId, human.id), gt(sessions.expiresAt, new Date())))
      .orderBy(desc(sessions.updatedAt)).limit(50);
    return context.json({ sessions: list.map(item => ({ ...item, current: item.id === current?.session.id })) });
  });
  app.post('/api/v1/sessions/:sessionId/revoke', async context => {
    const human = context.get('human');
    onlyHuman(human);
    const current = await auth.api.getSession({ headers: context.req.raw.headers });
    if (!current) throw new AppError(401, 'Sign in to continue.');
    const target = openApiSchema.string().min(1).max(200).safeParse(context.req.param('sessionId'));
    if (!target.success) throw new AppError(404, 'Session not found.');
    const [closed] = await db.delete(sessions).where(and(eq(sessions.id, target.data), eq(sessions.userId, human.id),
      ne(sessions.id, current.session.id))).returning({ id: sessions.id });
    if (!closed) throw new AppError(404, 'Session not found.');
    return context.body(null, 204);
  });
  securityRoutes(app, db, auth, !!config.googleLogin, input);
  app.get('/api/v1/notifications', async context => context.json(await listNotifications(db, context.get('human'))));
  app.get('/api/v1/notifications/latest-push', async context => context.json({ notification: await latestPushed(db, context.get('human')) }));
  app.post('/api/v1/notifications/read', async context => {
    const { ids } = await input(context, readInput);
    await markRead(db, context.get('human'), ids);
    return context.body(null, 204);
  });
  app.post('/api/v1/me/push-subscriptions', async context => {
    if (!config.push) throw new AppError(503, 'Push notifications are not configured on this server.');
    const { endpoint } = await input(context, subscriptionInput);
    await savePushSubscription(db, context.get('human'), endpoint);
    return context.body(null, 204);
  });
  app.post('/api/v1/me/push-subscriptions/remove', async context => {
    await removePushSubscriptions(db, context.get('human'));
    return context.body(null, 204);
  });
  const accountBilling = config.mode === 'cloud' && config.billing ? billingService(config.billing, config.appUrl) : undefined;
  app.get('/api/v1/me/deletion', async context => {
    const human = context.get('human');
    onlyHuman(human);
    return context.json(await deletionPreview(db, human));
  });
  app.post('/api/v1/me/delete', async context => {
    const human = context.get('human');
    onlyHuman(human);
    const { email } = await input(context, deleteAccountInput);
    const current = await auth.api.getSession({ headers: context.req.raw.headers });
    if (!current) throw new AppError(401, 'Sign in to continue.');
    await deleteAccount(db, human, { email, sessionCreatedAt: new Date(current.session.createdAt) }, accountBilling);
    // The session is already gone; signing out only clears the browser's cookies.
    const { headers } = await auth.api.signOut({ headers: context.req.raw.headers, returnHeaders: true });
    for (const cookie of headers.getSetCookie()) context.header('Set-Cookie', cookie, { append: true });
    return context.body(null, 204);
  });
  workspaceManagement(app, db, config.mode, input, (headers, password) => auth.api.verifyPassword({ headers, body: { password } }));
  if (bluesky && config.bluesky) blueskyConnectionRoutes(app, config.bluesky, bluesky, input);
  app.get('/api/v1/workspaces', async context => {
    const subject = context.get('human');
    requireScope(subject, 'workspaces:read');
    return context.json({ workspaces: await workspacesWithCapabilities(db, subject, await listWorkspaces(db, subject), config.mode, await publishing(subject)) });
  });
  app.get('/api/v1/access', async context => context.json({ credentials: await accessManager(db, context.get('human')).list() }));
  app.post('/api/v1/access', async context => context.json(
    await accessManager(db, context.get('human'), egress?.readDocument).create(await input(context, createAccessInput), await restIdempotency(context, true), vault), 201,
  ));
  app.post('/api/v1/access/:id/revoke', async context => {
    const credential = id.safeParse(context.req.param('id'));
    if (!credential.success) throw new AppError(404, 'Credential not found.');
    await accessManager(db, context.get('human')).revoke(credential.data);
    return context.body(null, 204);
  });
  app.post('/api/v1/agents/consent', async context => context.json(
    await accessManager(db, context.get('human'), egress?.readDocument).requestConsent(await input(context, authorizationQuery), config.appUrl + '/mcp'),
  ));
  app.post('/api/v1/agents/consent/decision', async context => {
    const { nonce, approved, registration } = await input(context, openApiSchema.object({
      nonce: openApiSchema.string().regex(/^[A-Za-z0-9_-]{43}$/), approved: openApiSchema.boolean(), registration: agentRegistration.optional(),
    }));
    return context.json({ url: await accessManager(db, context.get('human')).decide(nonce, approved, registration) });
  });
  accessCatalogRoutes(app, db, vault, input, egress?.readDocument);
  app.post('/api/v1/onboarding', async context => {
    onlyHuman(context.get('human'));
    const workspace = await createOrganization(db, context.get('human'), await input(context, onboardingInput), config.mode);
    return context.json({ workspace }, 201);
  });
  app.post('/api/v1/workspaces', async context => {
    const subject = context.get('human');
    const created = await addWorkspace(db, subject, await input(context, workspaceInput),
      async (tx, organizationId) => (await entitlement(tx, organizationId, config.mode)).workspaceLimit);
    const access = await workspaceAccess(db, subject, created.id);
    const [workspace] = await workspacesWithCapabilities(db, subject, [access], config.mode, await publishing(subject));
    return context.json({ workspace }, 201);
  });
  app.get('/api/v1/workspaces/:id', async context => {
    const workspaceId = id.safeParse(context.req.param('id'));
    if (!workspaceId.success) throw new AppError(404, 'Workspace not found');
    const subject = context.get('human');
    requireScope(subject, 'workspaces:read');
    const workspace = await workspaceAccess(db, subject, workspaceId.data);
    const [result] = await workspacesWithCapabilities(db, subject, [workspace], config.mode, await publishing(subject));
    return context.json({ workspace: result });
  });
  app.get('/api/v1/workspaces/:id/members', async context => {
    const workspaceId = id.safeParse(context.req.param('id'));
    if (!workspaceId.success) throw new AppError(404, 'Workspace not found');
    return context.json(await listWorkspaceMembers(db, context.get('human'), workspaceId.data));
  });
  app.post('/api/v1/workspaces/:id/status', async context => {
    const workspaceId = id.safeParse(context.req.param('id'));
    if (!workspaceId.success) throw new AppError(404, 'Workspace not found');
    const { archived } = await input(context, openApiSchema.object({ archived: openApiSchema.boolean() }));
    return context.json({ workspace: await setWorkspaceArchived(db, context.get('human'), workspaceId.data, archived) });
  });
  app.post('/api/v1/workspaces/:id/invitations/:invitationId/revoke', async context => {
    const workspaceId = id.safeParse(context.req.param('id'));
    const invitationId = id.safeParse(context.req.param('invitationId'));
    if (!workspaceId.success || !invitationId.success) throw new AppError(404, 'Invitation not found');
    await revokeInvitation(db, context.get('human'), workspaceId.data, invitationId.data);
    return context.body(null, 204);
  });
  if (config.mode === 'self-hosted' && config.ai) {
    const ai = config.ai;
    app.post('/api/v1/workspaces/:id/rewrite', async context => {
      const workspaceId = id.safeParse(context.req.param('id'));
      if (!workspaceId.success) throw new AppError(404, 'Workspace not found');
      await workspaceAccess(db, context.get('human'), workspaceId.data, 'compose');
      const { content, style } = await input(context, openApiSchema.object({
        content: openApiSchema.string().trim().min(1).max(20000),
        style: openApiSchema.enum(Object.keys(rewriteStyles) as [RewriteStyle, ...RewriteStyle[]]).default('clarity'),
      }));
      try {
        return context.json({ content: await rewriteDraft(ai, content, fetch, style) });
      } catch {
        throw new AppError(503, 'The rewrite service could not complete your request.');
      }
    });
  }
  app.post('/api/v1/workspaces/:id/invitations', async context => {
    const workspaceId = id.safeParse(context.req.param('id'));
    if (!workspaceId.success) throw new AppError(404, 'Workspace not found');
    const token = await inviteMember(db, context.get('human'), workspaceId.data, await input(context, inviteInput));
    const url = new URL('/invitation', config.appUrl);
    url.hash = `token=${token}`;
    return context.json({ url: url.href }, 201);
  });
  app.post('/api/v1/workspaces/:id/invitations/batch', async context => {
    const workspaceId = id.safeParse(context.req.param('id'));
    if (!workspaceId.success) throw new AppError(404, 'Workspace not found');
    const body = await input(context, invitesInput);
    const result = await invitePeople(db, context.get('human'), workspaceId.data, body);
    const links = result.invited.map(person => {
      const url = new URL('/invitation', config.appUrl);
      url.hash = `token=${person.token}`;
      return { email: person.email, name: person.name, url: url.href };
    });
    const emailed = body.send && !!config.smtp;
    if (emailed) {
      for (const link of links) {
        await queueEmail(db, vault, link.email, 'invite', JSON.stringify({ url: link.url, inviter: result.inviter, workspace: result.workspace, role: body.role, name: link.name }), 24 * 60);
      }
    }
    return context.json({ invitations: links, emailed }, 201);
  });
  app.post('/api/v1/workspaces/:id/members/:userId', async context => {
    const workspaceId = id.safeParse(context.req.param('id'));
    const userId = openApiSchema.string().min(1).max(200).safeParse(context.req.param('userId'));
    if (!workspaceId.success || !userId.success) throw new AppError(404, 'Member not found');
    await updateMember(db, context.get('human'), workspaceId.data, userId.data, await input(context, memberUpdate));
    return context.body(null, 204);
  });
  app.post('/api/v1/workspaces/:id/members/:userId/remove', async context => {
    const workspaceId = id.safeParse(context.req.param('id'));
    const userId = openApiSchema.string().min(1).max(200).safeParse(context.req.param('userId'));
    if (!workspaceId.success || !userId.success) throw new AppError(404, 'Member not found');
    await removeMember(db, context.get('human'), workspaceId.data, userId.data);
    return context.body(null, 204);
  });
  app.post('/api/v1/invitations/preview', async context => {
    const { token } = await input(context, acceptInput);
    return context.json({ invitation: await invitationPreview(db, context.get('human'), token) });
  });
  app.post('/api/v1/invitations/accept', async context => {
    const { token } = await input(context, acceptInput);
    return context.json({ workspace: await acceptInvitation(db, context.get('human'), token) });
  });
  app.openapi(createRoute({
    method: 'get', path: '/api/v1/drafts',
    security: scopedSecurity,
    responses: { 429: rateLimited, 200: { description: 'Accessible drafts', content: { 'application/json': { schema: openApiSchema.object({ drafts: openApiSchema.array(draftRead) }) } } } },
  }), async context => {
    const human = context.get('human');
    const drafts = await listDrafts(db, human, { availability: await publishing(human) });
    return context.json({ drafts: drafts.map(row => ({ ...row, updatedAt: row.updatedAt.toISOString() })) }, 200);
  });
  app.openapi(createRoute({
    method: 'post', path: '/api/v1/drafts',
    security: scopedSecurity,
    request: {
      headers: openApiSchema.object({ 'Idempotency-Key': idempotencyKey }),
      body: { required: true, content: { 'application/json': { schema: draftCreate } } },
    },
    responses: { 201: { description: 'Draft created', content: { 'application/json': { schema: openApiSchema.object({ draft }) } } }, 409: idempotencyConflict, 429: rateLimited },
  }), async context => {
    const row = await createDraft(db, context.get('human'), context.req.valid('json'), await restIdempotency(context, true));
    return context.json({ draft: row }, 201);
  });
  app.openapi(createRoute({
    method: 'post', path: '/api/v1/drafts/{id}',
    security: scopedSecurity,
    request: { params: openApiSchema.object({ id }), headers: openApiSchema.object({ 'Idempotency-Key': idempotencyKey.optional() }), body: { required: true, content: { 'application/json': { schema: draftUpdate } } } },
    responses: { 200: { description: 'Draft updated', content: { 'application/json': { schema: openApiSchema.object({ draft }) } } }, 409: idempotencyConflict, 429: rateLimited },
  }), async context => {
    const row = await updateDraft(db, context.get('human'), context.req.valid('param').id, context.req.valid('json'), await restIdempotency(context));
    return context.json({ draft: row }, 200);
  });
  app.post('/api/v1/drafts/:id/delete', async context => {
    const draftId = id.safeParse(context.req.param('id'));
    if (!draftId.success) throw new AppError(404, 'Draft not found');
    await deleteDraft(db, context.get('human'), draftId.data);
    return context.body(null, 204);
  });
  if (storage) {
    app.post('/api/v1/workspaces/:id/media/uploads', async context => {
      const workspaceId = mediaId(context.req.param('id'));
      const item = await beginUpload(db, context.get('human'), { ...await input(context, workspaceMediaIntent), workspaceId },
        await restIdempotency(context, true, workspaceId));
      return context.json({ id: item.id, uploadUrl: `/api/v1/media/${item.id}/content` }, 201);
    });
    app.post('/api/v1/workspaces/:id/media/uploads/:mediaId/complete', async context => {
      const result = await completeMedia(db, context.get('human'), mediaId(context.req.param('mediaId')), await restIdempotency(context, true),
        mediaId(context.req.param('id')));
      try { onMediaReady?.(result.id); } catch { console.error('Postset media warm failed'); }
      return context.json(result);
    });
    app.get('/api/v1/workspaces/:id/media/:mediaId', async context => context.json(
      await mediaMetadata(db, context.get('human'), mediaId(context.req.param('id')), mediaId(context.req.param('mediaId'))),
    ));
    app.post('/api/v1/media/intents', async context => {
      const item = await beginUpload(db, context.get('human'), await input(context, mediaIntent), await restIdempotency(context, true));
      return context.json({ id: item.id, uploadUrl: `/api/v1/media/${item.id}/content` }, 201);
    });
    app.put('/api/v1/media/:id/content', async context => {
      requireScope(context.get('human'), 'media:write');
      const asset = id.safeParse(context.req.param('id'));
      if (!asset.success) throw new AppError(404, 'Media not found');
      await uploadMedia(db, storage, context.get('human'), asset.data, context.req.raw);
      return context.body(null, 204);
    });
    app.post('/api/v1/media/:id/complete', async context => {
      const asset = id.safeParse(context.req.param('id'));
      if (!asset.success) throw new AppError(404, 'Media not found');
      const result = await completeMedia(db, context.get('human'), asset.data, await restIdempotency(context));
      try { onMediaReady?.(result.id); } catch { console.error('Postset media warm failed'); }
      return context.json(result);
    });
    app.get('/api/v1/media/:id/content', async context => {
      requireScope(context.get('human'), 'media:read');
      const asset = id.safeParse(context.req.param('id'));
      if (!asset.success) throw new AppError(404, 'Media not found');
      const object = await getMedia(db, storage, context.get('human'), asset.data);
      return mediaResponse(object);
    });
  }
  publicationRoutes(app, db, services, publishing, input);
  billingRoutes(app, db, config, input);
  inboxRoutes(app, db, services, config.mode, input, config.mode === 'self-hosted' ? config.ai : undefined);
  if (egress) webhookRoutes(app, db, vault, egress, input);
  app.all('/api/*', context => context.json({ error: { code: 'not_found', message: 'Route not found' } }, 404));
  return app;
}
