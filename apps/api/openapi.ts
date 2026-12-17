import { type OpenAPIHono, z } from '@hono/zod-openapi';
import { createAccessInput } from '../../packages/contracts/access.ts';
import { idempotencyKey } from '../../packages/contracts/idempotency.ts';
import { accountCapabilities, destinationCapabilities, inboxCapabilities, publicationCapabilities, socialCapabilityResponse, workspaceCapabilities } from '../../packages/contracts/capabilities.ts';
import type { Scope } from '../../packages/contracts/access.ts';
import { draft, draftRead, draftUpdate, workspaceDraftCreate } from '../../packages/contracts/posts.ts';
import { id } from '../../packages/contracts/identity.ts';
import { inboxFilters, replyInput } from '../../packages/contracts/inbox.ts';
import { mediaIntent, workspaceMediaIntent } from '../../packages/contracts/media.ts';
import { approvalInput, pageQuery, pagination, postStates, publicationQuery, publishPostInput, rescheduleInput, scheduleInput, schedulePostInput, targetStates, workspacePostQuery } from '../../packages/contracts/publishing.ts';
import { webhookInput } from '../../packages/contracts/webhooks.ts';

export const scopedSecurity: Record<string, string[]>[] = [{ apiKey: [] }, { session: [] }];
const human: Record<string, string[]>[] = [{ session: [] }];
const failure = z.object({ error: z.object({ code: z.string(), message: z.string(), requestId: z.string().optional() }) });
export const idempotencyConflict = { description: 'The key was already used with a different request.',
  content: { 'application/json': { schema: failure } } };
export const rateLimited = {
  description: 'Request rate exceeded',
  headers: { 'Retry-After': { description: 'Seconds until the request can be retried', schema: { type: 'integer' as const } } },
  content: { 'application/json': { schema: failure } },
};
const byId = z.object({ id });
const nullableTime = z.iso.datetime({ offset: true }).nullable();
const workspace = z.object({ id, organizationId: id, name: z.string(), timezone: z.string(),
  status: z.enum(['active', 'archived']), role: z.enum(['admin', 'supervisor', 'editor', 'viewer']),
  accountScope: z.array(id).nullable(), requiresApproval: z.boolean(), canSelfApprove: z.boolean(), capabilities: workspaceCapabilities });
const account = z.object({ id, provider: z.string(), label: z.string(), username: z.string().nullable(),
  status: z.enum(['connected', 'reauthorization_required', 'disconnected']), canPublish: z.boolean(), capabilities: accountCapabilities });
const post = z.object({ id, workspaceId: id, status: z.enum(postStates), body: z.string(), scheduledAt: nullableTime,
  capabilities: publicationCapabilities,
  targets: z.array(z.object({ id, accountId: id, provider: z.string(), body: z.string(), status: z.enum(targetStates),
    failure: z.string().nullable(), externalId: z.string().nullable(), capabilities: destinationCapabilities })) });
const mutation = z.object({ post: z.object({ id, status: z.enum(postStates) }) });
const queuedPost = z.object({ post: mutation.shape.post.extend({ scheduledAt: z.iso.datetime({ offset: true }) }) });
const thread = z.object({ id, accountId: id, workspaceId: id, author: z.string(), snippet: z.string(),
  updatedAt: z.iso.datetime({ offset: true }), resolvedAt: nullableTime, assignedTo: z.string().nullable() });
const endpoint = z.object({ id, url: z.string().url(), workspaceId: id.nullable(), events: z.array(z.string()),
  createdAt: z.iso.datetime({ offset: true }), disabledAt: nullableTime });
const delivery = z.object({ id, eventId: id, type: z.string(), status: z.enum(['pending', 'sending', 'delivered', 'failed']),
  attempts: z.number().int(), statusCode: z.number().int().nullable(), createdAt: z.iso.datetime({ offset: true }) });
const createdMedia = z.object({ id, uploadUrl: z.string() });
const finalMedia = z.object({ id, mimeType: z.string(), size: z.number().int() });

export function describePublicApi(registry: OpenAPIHono['openAPIRegistry'], options: { media: boolean; webhooks: boolean }) {
  registry.registerComponent('securitySchemes', 'apiKey', { type: 'http', scheme: 'bearer', bearerFormat: 'Postset API key' });
  registry.registerComponent('securitySchemes', 'session', { type: 'apiKey', in: 'cookie', name: 'better-auth.session_token',
    description: 'Postset browser session. HTTPS deployments use a secure cookie.' });
  function add(method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, operationId: string, summary: string, status: number, response?: z.ZodType,
    request?: { params?: z.ZodObject; query?: z.ZodObject; body?: z.ZodType; binary?: boolean; idempotency?: 'required' | 'optional' },
    security = scopedSecurity, scope?: Scope, mcpTools?: string[]) {
    registry.registerPath({
      method, path, operationId, summary, security,
      ...(scope ? { 'x-required-scope': scope } : {}),
      ...(mcpTools ? { 'x-mcp-tools': mcpTools } : {}),
      ...(request ? { request: {
        params: request.params, query: request.query,
        ...(request.idempotency ? { headers: z.object({
          'Idempotency-Key': request.idempotency === 'required' ? idempotencyKey : idempotencyKey.optional(),
        }) } : {}),
        ...(request.body ? { body: { required: true, content: {
          [request.binary ? 'application/octet-stream' : 'application/json']: { schema: request.body },
        } } } : {}),
      } } : {}),
      responses: {
        [status]: { description: summary, ...(response ? { content: { 'application/json': { schema: response } } } : {}) },
        ...(request?.idempotency ? { 409: idempotencyConflict } : {}),
        ...(operationId === 'health' ? {} : { 429: rateLimited }),
        default: { description: 'Request could not be completed', content: { 'application/json': { schema: failure } } },
      },
    });
  }
  add('get', '/api/v1/health', 'health', 'Check PostgreSQL availability', 200, z.object({ status: z.literal('ok') }), undefined, []);
  add('get', '/api/v1/me', 'identity', 'Read your current identity and organization', 200, z.object({
    user: z.object({ id: z.string(), name: z.string(), email: z.string().email() }),
    organization: z.object({ organizationId: id, name: z.string(), role: z.enum(['admin', 'member']) }).nullable(),
    plan: z.object({ id: z.enum(['starter', 'pro', 'agency']).nullable(), interval: z.enum(['month', 'year']).nullable(), inbox: z.boolean() }).nullable(),
  }), undefined, human);
  add('get', '/api/v1/workspaces', 'listWorkspaces', 'List accessible workspaces', 200, z.object({ workspaces: z.array(workspace) }));
  add('get', '/api/v1/workspaces/{id}', 'getWorkspace', 'Read a workspace and its available actions', 200,
    z.object({ workspace }), { params: byId });
  const byPost = byId.extend({ postId: id });
  const byAccount = byId.extend({ accountId: id });
  const byMedia = byId.extend({ mediaId: id });
  const workspacePosts = '/api/v1/workspaces/{id}/posts';
  const workspaceAccounts = '/api/v1/workspaces/{id}/social-accounts';
  const workspaceMedia = '/api/v1/workspaces/{id}/media';
  const draftMutation = z.object({ draft });
  add('get', '/api/v1/social-providers', 'listSocialProviders', 'List supported providers and configuration status', 200,
    z.object({ providers: z.array(z.object({ id: z.string(), label: z.string(), configured: z.boolean() })), pagination }), { query: pageQuery });
  add('get', workspaceAccounts, 'listSocialAccounts', 'Page through accessible social accounts', 200,
    z.object({ accounts: z.array(account), pagination }), { params: byId, query: pageQuery }, scopedSecurity, 'social_accounts:read',
    ['postset.list_social_accounts']);
  add('get', workspaceAccounts + '/{accountId}', 'getSocialAccount', 'Read social account metadata and actions', 200,
    z.object({ account }), { params: byAccount }, scopedSecurity, 'social_accounts:read');
  add('delete', workspaceAccounts + '/{accountId}', 'disconnectSocialAccount', 'Disconnect a social account as an administrator',
    204, undefined, { params: byAccount, idempotency: 'required' }, human);
  add('get', workspacePosts, 'listPosts', 'Page through drafts and publications in a workspace', 200,
    z.object({ drafts: z.array(draftRead), posts: z.array(post), pagination }).describe(
      'One cursor for both arrays. The from and to filters apply to scheduled times and exclude drafts.',
    ), { params: byId, query: workspacePostQuery },
    scopedSecurity, 'posts:read', ['postset.list_posts']);
  add('post', workspacePosts, 'createPost', 'Create a draft', 201, draftMutation,
    { params: byId, body: workspaceDraftCreate, idempotency: 'required' }, scopedSecurity, 'posts:write', ['postset.create_post']);
  add('patch', workspacePosts + '/{postId}', 'updatePost', 'Update a draft with its current revision', 200, draftMutation,
    { params: byPost, body: draftUpdate, idempotency: 'required' }, scopedSecurity, 'posts:write', ['postset.update_post']);
  add('post', workspacePosts + '/{postId}/schedule', 'schedulePost', 'Schedule a draft or request review', 202, queuedPost,
    { params: byPost, body: schedulePostInput, idempotency: 'required' }, scopedSecurity, 'posts:schedule', ['postset.schedule_post']);
  add('post', workspacePosts + '/{postId}/publish', 'publishPost', 'Queue immediate publication to the selected destinations', 202, queuedPost,
    { params: byPost, body: publishPostInput, idempotency: 'required' }, scopedSecurity, 'posts:publish', ['postset.publish_post_now']);
  add('post', workspacePosts + '/{postId}/cancel', 'cancelPost', 'Cancel the remaining scheduled destinations', 200, mutation,
    { params: byPost, idempotency: 'required' }, scopedSecurity, 'posts:schedule', ['postset.cancel_post']);
  add('post', workspacePosts + '/{postId}/targets/{targetId}/retry', 'retryPostTarget', 'Retry a confirmed failure using a human session', 202,
    mutation, { params: byPost.extend({ targetId: id }), idempotency: 'required' }, human);
  add('get', workspacePosts + '/{postId}', 'getPost', 'Read a post and its available actions', 200,
    z.object({ post: z.union([draftRead.extend({ status: z.literal('draft') }), post]) }), { params: byPost }, scopedSecurity, 'posts:read', ['postset.get_post', 'postset.get_publish_status']);
  add('get', '/api/v1/workspaces/{id}/social-accounts/{accountId}/capabilities', 'getSocialCapabilities',
    'Read the actions and provider availability for a connection', 200, socialCapabilityResponse, { params: byAccount }, scopedSecurity, 'social_accounts:read', ['postset.get_social_capabilities']);
  add('get', '/api/v1/workspaces/{id}/accounts', 'listAccounts', 'List accessible social accounts', 200,
    z.object({ accounts: z.array(account), canSchedule: z.boolean() }), { params: byId });
  add('get', '/api/v1/publications', 'listPublications', 'List visible publications and destination status', 200,
    z.object({ posts: z.array(post), pagination }), { query: publicationQuery });
  add('post', '/api/v1/publications/{id}/schedule', 'schedulePublication', 'Queue a draft for publication or approval', 202,
    mutation, { params: byId, body: scheduleInput, idempotency: 'required' });
  add('post', '/api/v1/publications/{id}/reschedule', 'reschedulePublication', 'Change the planned time before publication', 200,
    mutation, { params: byId, body: rescheduleInput, idempotency: 'optional' });
  add('post', '/api/v1/publications/{id}/cancel', 'cancelPublication', 'Cancel pending destinations', 200, mutation, { params: byId, idempotency: 'optional' });
  add('post', '/api/v1/publications/{id}/review', 'reviewPublication', 'Decide on a publication awaiting approval', 200,
    mutation, { params: byId, body: approvalInput, idempotency: 'optional' }, human);
  add('post', '/api/v1/publications/{id}/targets/{targetId}/retry', 'retryTarget', 'Retry a failed publication destination', 202,
    mutation, { params: byId.extend({ targetId: id }), idempotency: 'required' }, human);
  add('post', '/api/v1/access', 'createCredential', 'Issue a credential for API or agent access', 201,
    z.object({ id, name: z.string(), clientId: z.string().nullable(), key: z.string().nullable() }),
    { body: createAccessInput, idempotency: 'required' }, human);
  add('get', '/api/v1/inbox', 'listInbox', 'List accessible Inbox conversations', 200,
    z.object({ threads: z.array(thread) }), { query: inboxFilters });
  add('get', '/api/v1/inbox/{id}', 'readInbox', 'Read an Inbox conversation', 200,
    z.object({ conversation: thread, capabilities: inboxCapabilities, messages: z.array(z.object({ id, text: z.string(), status: z.string(),
      author: z.string(), direction: z.enum(['inbound', 'outbound']), createdAt: z.iso.datetime({ offset: true }) })) }), { params: byId });
  add('post', '/api/v1/inbox/{id}/reply', 'queueReply', 'Queue a reply to an incoming message', 202,
    z.object({ id, status: z.string() }), { params: byId, body: replyInput, idempotency: 'required' });
  add('post', '/api/v1/inbox/{id}/assign', 'assignInbox', 'Assign a conversation to a workspace member', 204,
    undefined, { params: byId, body: z.object({ userId: z.string().max(200).nullable() }), idempotency: 'optional' });
  add('post', '/api/v1/inbox/{id}/resolve', 'resolveInbox', 'Resolve or reopen a conversation', 204,
    undefined, { params: byId, body: z.object({ resolved: z.boolean() }), idempotency: 'optional' });
  if (options.media) {
    add('post', workspaceMedia + '/uploads', 'createMediaUpload', 'Create a workspace media upload intent', 201,
      createdMedia, { params: byId, body: workspaceMediaIntent, idempotency: 'required' },
      scopedSecurity, 'media:write', ['postset.create_media_upload']);
    add('post', workspaceMedia + '/uploads/{mediaId}/complete', 'completeMediaUpload', 'Mark validated media ready', 200,
      finalMedia, { params: byMedia, idempotency: 'required' }, scopedSecurity, 'media:write', ['postset.complete_media_upload']);
    add('get', workspaceMedia + '/{mediaId}', 'getMediaMetadata', 'Read metadata for a ready media asset', 200,
      finalMedia.extend({ filename: z.string() }), { params: byMedia }, scopedSecurity, 'media:read');
    add('post', '/api/v1/media/intents', 'uploadIntent', 'Create a media upload intent', 201, createdMedia, { body: mediaIntent, idempotency: 'required' });
    add('put', '/api/v1/media/{id}/content', 'uploadMedia', 'Upload bytes matching the intent checksum and format', 204,
      undefined, { params: byId, body: z.string().openapi({ format: 'binary' }), binary: true });
    add('post', '/api/v1/media/{id}/complete', 'completeUpload', 'Mark an uploaded media asset ready', 200, finalMedia, { params: byId, idempotency: 'optional' });
    registry.registerPath({ method: 'get', path: '/api/v1/media/{id}/content', summary: 'Download an accessible media asset',
      operationId: 'downloadMedia', security: scopedSecurity, request: { params: byId },
      responses: { 429: rateLimited, 200: { description: 'Media bytes with the original content type',
        content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } } } },
    });
  }
  if (options.webhooks) {
    add('get', '/api/v1/webhooks', 'listWebhooks', 'List webhook endpoints', 200, z.object({ endpoints: z.array(endpoint) }), undefined, human);
    add('post', '/api/v1/webhooks', 'registerWebhook', 'Register a signed webhook endpoint', 201,
      endpoint.extend({ secret: z.string() }), { body: webhookInput, idempotency: 'required' }, human);
    add('get', '/api/v1/webhooks/{id}/deliveries', 'webhookHistory', 'Read recent webhook delivery results', 200,
      z.object({ deliveries: z.array(delivery) }), { params: byId }, human);
    add('post', '/api/v1/webhooks/{id}/disable', 'disableWebhook', 'Disable a webhook endpoint', 204, undefined, { params: byId, idempotency: 'optional' }, human);
    add('post', '/api/v1/webhooks/{id}/rotate-secret', 'rotateWebhookSecret', 'Replace the webhook signing secret', 200,
      z.object({ secret: z.string() }), { params: byId }, human);
    add('post', '/api/v1/webhooks/deliveries/{id}/retry', 'retryWebhook', 'Retry a failed webhook delivery', 204, undefined, { params: byId, idempotency: 'optional' }, human);
  }
}
