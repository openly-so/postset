import { type OpenAPIHono, z } from '@hono/zod-openapi';
import { authorizationQuery, tokenInput } from '../../packages/application/oauth.ts';
import { createAccessInput, scopes, type Scope } from '../../packages/contracts/access.ts';
import { agentAuthorization, agentInput, agentUpdate, apiKeyInput, webhookDeliveryQuery, webhookUpdate } from '../../packages/contracts/admin-catalog.ts';
import { idempotencyKey } from '../../packages/contracts/idempotency.ts';
import { accountCapabilities, capability, destinationCapabilities, inboxCapabilities, publicationCapabilities, publishingFormats, socialCapabilityResponse, workspaceCapabilities } from '../../packages/contracts/capabilities.ts';
import { draft, draftRead, draftUpdate, workspaceDraftCreate } from '../../packages/contracts/posts.ts';
import { id } from '../../packages/contracts/identity.ts';
import { assignConversationInput, conversationMessageInput, conversationPageQuery, conversationTypes, inboxFilters, replyInput,
  resolveConversationInput } from '../../packages/contracts/inbox.ts';
import { mediaIntent, workspaceMediaIntent } from '../../packages/contracts/media.ts';
import { approvalInput, pageQuery, pagination, postStates, publicationQuery, publishPostInput, rescheduleInput, scheduleInput, schedulePostInput, targetStates, workspacePostQuery } from '../../packages/contracts/publishing.ts';
import { publicEvents, webhookInput } from '../../packages/contracts/webhooks.ts';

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
  status: z.enum(['connected', 'reauthorization_required', 'disconnected']), canPublish: z.boolean(), capabilities: accountCapabilities, publishingFormats });
const post = z.object({ id, workspaceId: id, status: z.enum(postStates), body: z.string(), scheduledAt: nullableTime,
  capabilities: publicationCapabilities,
  targets: z.array(z.object({ id, accountId: id, provider: z.string(), body: z.string(), status: z.enum(targetStates),
    failure: z.string().nullable(), externalId: z.string().nullable(), capabilities: destinationCapabilities })) });
const mutation = z.object({ post: z.object({ id, status: z.enum(postStates) }) });
const queuedPost = z.object({ post: mutation.shape.post.extend({ scheduledAt: z.iso.datetime({ offset: true }) }) });
const thread = z.object({ id, accountId: id, workspaceId: id, author: z.string(), snippet: z.string(),
  updatedAt: z.iso.datetime({ offset: true }), resolvedAt: nullableTime, assignedTo: z.string().nullable(), assignedAgentId: id.nullable() });
const endpoint = z.object({ id, url: z.string().url(), workspaceId: id.nullable(), events: z.array(z.enum(publicEvents)),
  createdAt: z.iso.datetime({ offset: true }), disabledAt: nullableTime });
const delivery = z.object({ id, eventId: id, type: z.string(), status: z.enum(['pending', 'sending', 'delivered', 'failed']),
  attempts: z.number().int(), statusCode: z.number().int().nullable(), createdAt: z.iso.datetime({ offset: true }) });
const catalogDelivery = delivery.extend({ endpointId: id, capabilities: z.object({ retry: capability }) });
const webhookAttempt = z.object({ id, statusCode: z.number().int().nullable(), latency: z.number().int().nullable(),
  startedAt: z.iso.datetime({ offset: true }), finishedAt: nullableTime });
const credential = z.object({
  id, kind: z.enum(['agent', 'api_key']), name: z.string(), scopes: z.array(z.enum(scopes)),
  clientId: z.string().nullable(), redirectUri: z.string().nullable(), hint: z.string().nullable(), createdBy: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }), revokedAt: nullableTime, lastUsedAt: nullableTime,
});
const workspaceGrant = z.object({
  workspaceId: id, role: z.enum(['viewer', 'editor', 'supervisor']), accountScope: z.array(id).nullable(), canSelfApprove: z.boolean(),
});
const catalogCredential = credential.extend({ workspaces: z.array(workspaceGrant) });
const agentGrant = z.object({ id, scopes: z.array(z.enum(scopes)), expiresAt: z.iso.datetime({ offset: true }), revokedAt: nullableTime });
const workspaceMemberList = z.object({
  members: z.array(z.object({ id: z.string(), name: z.string(), email: z.email(), image: z.string().nullable(), lastActive: nullableTime,
    role: z.enum(['admin', 'supervisor', 'editor', 'viewer']), accountScope: z.array(id).nullable(), canSelfApprove: z.boolean() })),
  invitations: z.array(z.object({ id, email: z.email(), name: z.string(), role: z.enum(['supervisor', 'editor', 'viewer']),
    expiresAt: z.iso.datetime({ offset: true }), createdAt: z.iso.datetime({ offset: true }), invitedBy: z.string().nullable(),
    accountScope: z.array(id).nullable() })),
  accounts: z.array(z.object({ id, label: z.string(), provider: z.string(), username: z.string().nullable() })),
});
const createdMedia = z.object({ id, uploadUrl: z.string() });
const finalMedia = z.object({ id, mimeType: z.string(), size: z.number().int() });
const analyticsKpi = z.object({ value: z.number().nullable(), display: z.string(), change: z.string().nullable(), series: z.array(z.number()) });
const analyticsReport = z.object({
  range: z.object({ from: z.string(), to: z.string(), days: z.number().int() }),
  measured: z.boolean(),
  kpis: z.object({ impressions: analyticsKpi, engagementRate: analyticsKpi, followers: analyticsKpi, firstReply: analyticsKpi }),
  providers: z.array(z.string()),
  perDay: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
  breakdown: z.array(z.object({ id, provider: z.string(), label: z.string(), engagements: z.number(),
    change: z.string().nullable(), followers: z.number().nullable(), reconnect: z.boolean() })),
  byNetwork: z.array(z.object({ provider: z.string(), engagements: z.number(), change: z.string().nullable() })),
  topPosts: z.array(z.object({ id, postId: id, body: z.string(), provider: z.string(), account: z.string(),
    publishedAt: z.string(), impressions: z.number(), engagements: z.number(), rate: z.number() })),
  bestTimes: z.array(z.array(z.number())),
  insight: z.string().nullable(),
});
const analyticsPulse = z.object({
  metrics: z.array(z.object({ label: z.string(), value: z.number().nullable(), display: z.string(),
    change: z.string().nullable(), series: z.array(z.number()) })),
  topPost: z.object({ id, body: z.string(), provider: z.string(), account: z.string(), publishedAt: z.string(),
    impressions: z.string(), engagements: z.string(), rate: z.string() }).nullable(),
});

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
  add('get', '/api/v1/me/deletion', 'previewAccountDeletion', 'See what deleting your account would remove', 200, z.object({
    scope: z.enum(['none', 'sole', 'shared']).describe('sole: you are the only member and the organization closes. shared: you leave it.'),
    blocked: z.boolean().describe('True when you are the only Admin of an organization with other members.'),
  }), undefined, human);
  add('post', '/api/v1/me/delete', 'deleteAccount', 'Delete your account immediately. Requires a sign-in from the last 10 minutes', 204,
    undefined, { body: z.object({ email: z.string().describe('Your current email, typed to confirm') }) }, human);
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
  add('post', workspacePosts + '/{postId}/targets/{targetId}/retry', 'retryPostTarget', 'Retry a confirmed failed publication destination', 202,
    mutation, { params: byPost.extend({ targetId: id }), idempotency: 'required' }, scopedSecurity, 'posts:publish', ['postset.retry_post_target']);
  add('get', workspacePosts + '/{postId}', 'getPost', 'Read a post and its available actions', 200,
    z.object({ post: z.union([draftRead.extend({ status: z.literal('draft') }), post]) }), { params: byPost }, scopedSecurity, 'posts:read', ['postset.get_post', 'postset.get_publish_status']);
  add('get', '/api/v1/workspaces/{id}/social-accounts/{accountId}/capabilities', 'getSocialCapabilities',
    'Read account actions, provider availability and publishing formats with denial reasons', 200, socialCapabilityResponse, { params: byAccount }, scopedSecurity, 'social_accounts:read', ['postset.get_social_capabilities']);
  add('get', '/api/v1/workspaces/{id}/accounts', 'listAccounts', 'List accessible social accounts', 200,
    z.object({ accounts: z.array(account), canSchedule: z.boolean(), xChatAvailable: z.boolean().optional(),
      publicationCosts: z.record(z.string(), z.object({ publish: z.number().int(), publishWithLink: z.number().int().optional() })).optional(),
    }), { params: byId });
  add('get', '/api/v1/workspaces/{id}/analytics', 'getAnalytics',
    'Read workspace analytics with KPIs, daily series, breakdowns, top posts and best posting times', 200,
    analyticsReport, { params: byId, query: z.object({ days: z.enum(['7', '30', '90']).optional() }) },
    scopedSecurity, 'posts:read', ['postset.get_analytics']);
  add('get', '/api/v1/workspaces/{id}/analytics/pulse', 'getAnalyticsPulse',
    "Read yesterday's key metrics and the best post of the last 7 days", 200,
    analyticsPulse, { params: byId }, scopedSecurity, 'posts:read', ['postset.get_analytics_pulse']);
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
  add('get', '/api/v1/workspaces/{id}/members', 'listWorkspaceMembers', 'Read workspace members and pending invitations as an administrator',
    200, workspaceMemberList, { params: byId }, human);
  add('get', '/api/v1/agents', 'listAgents', 'List agents as an organization administrator', 200,
    z.object({ agents: z.array(catalogCredential), pagination }), { query: pageQuery }, human);
  add('post', '/api/v1/agents', 'createAgent', 'Register an OAuth agent with explicit workspace grants', 201,
    z.object({ id, name: z.string(), clientId: z.string() }), { body: agentInput, idempotency: 'required' }, human);
  add('get', '/api/v1/agents/{id}', 'getAgent', 'Read an agent and page through its OAuth authorizations', 200,
    z.object({ agent: catalogCredential, authorizations: z.array(agentGrant), pagination }),
    { params: byId, query: pageQuery }, human);
  add('patch', '/api/v1/agents/{id}', 'updateAgent', 'Replace agent scopes or workspace grants and require fresh OAuth consent', 204,
    undefined, { params: byId, body: agentUpdate, idempotency: 'required' }, human);
  add('post', '/api/v1/agents/consent', 'startAgentConsent', 'Start OAuth consent using the client PKCE request', 200,
    z.object({ registration: z.boolean(), nonce: z.string(), name: z.string(), clientId: z.string(), redirectUri: z.string(),
      scopes: z.array(z.enum(scopes)), workspaces: z.array(z.object({ workspaceId: id, workspace: z.string(),
        role: z.enum(['viewer', 'editor', 'supervisor']), accounts: z.array(z.string()).nullable(), canSelfApprove: z.boolean() })) }),
    { body: authorizationQuery }, human);
  add('post', '/api/v1/agents/{id}/authorize', 'authorizeAgent', 'Approve an existing OAuth consent nonce for this agent', 200,
    z.object({ url: z.url() }), { params: byId, body: agentAuthorization.describe('Use the nonce from the OAuth consent request.'),
      idempotency: 'required' }, human);
  const oauthError = { 'application/json': { schema: z.object({ error: z.string(), error_description: z.string().optional() }) } };
  registry.registerPath({
    method: 'post', path: '/oauth/token', operationId: 'exchangeAgentToken', security: [],
    summary: 'Exchange an authorization code with PKCE or rotate an OAuth refresh token',
    description: 'Issues credentials for the MCP resource. Scoped REST keys are issued through the API keys catalog.',
    request: { body: { required: true, content: { 'application/x-www-form-urlencoded': { schema: tokenInput } } } },
    responses: {
      200: { description: 'MCP OAuth tokens', content: { 'application/json': { schema: z.object({
        access_token: z.string(), refresh_token: z.string(), token_type: z.literal('Bearer'), expires_in: z.number().int(), scope: z.string(),
      }) } } },
      400: { description: 'Invalid OAuth request or grant', content: oauthError },
      429: { ...rateLimited, content: oauthError },
    },
  });
  add('post', '/api/v1/agents/{id}/revoke', 'revokeAgent', 'Revoke an agent and its OAuth authorizations', 204,
    undefined, { params: byId, idempotency: 'required' }, human);
  add('delete', '/api/v1/agents/{id}/credentials/{credentialId}', 'revokeAgentAuthorization', 'Revoke one OAuth authorization of an agent', 204,
    undefined, { params: byId.extend({ credentialId: id }), idempotency: 'required' }, human);
  add('get', '/api/v1/api-keys', 'listApiKeys', 'List API key metadata as an organization administrator', 200,
    z.object({ keys: z.array(catalogCredential), pagination }), { query: pageQuery }, human);
  add('post', '/api/v1/api-keys', 'createApiKey', 'Issue a scoped API key', 201,
    z.object({ id, name: z.string(), key: z.string() }), { body: apiKeyInput, idempotency: 'required' }, human);
  add('delete', '/api/v1/api-keys/{id}', 'revokeApiKey', 'Revoke an API key', 204, undefined, { params: byId, idempotency: 'required' }, human);
  add('post', '/api/v1/access', 'createCredential', 'Issue a credential for API or agent access', 201,
    z.object({ id, name: z.string(), clientId: z.string().nullable(), key: z.string().nullable() }),
    { body: createAccessInput, idempotency: 'required' }, human);
  const conversations = '/api/v1/workspaces/{id}/conversations';
  const byConversation = byId.extend({ conversationId: id });
  const conversation = thread.extend({ type: z.enum(conversationTypes), provider: z.string(), account: z.string() });
  const message = z.object({ id, text: z.string(), status: z.string(), failure: z.string().nullable(),
    author: z.string(), direction: z.enum(['inbound', 'outbound']), createdAt: z.iso.datetime({ offset: true }) });
  add('get', conversations, 'listConversations', 'List workspace Inbox conversations', 200,
    z.object({ conversations: z.array(conversation), pagination }), { params: byId, query: conversationPageQuery },
    scopedSecurity, 'inbox:read', ['postset.list_conversations']);
  add('get', conversations + '/{conversationId}', 'getConversation', 'Read a workspace Inbox conversation', 200,
    z.object({ conversation, capabilities: inboxCapabilities }), { params: byConversation },
    scopedSecurity, 'inbox:read', ['postset.get_conversation']);
  add('get', conversations + '/{conversationId}/messages', 'listMessages', 'List conversation messages, newest first', 200,
    z.object({ messages: z.array(message), pagination }), { params: byConversation, query: pageQuery },
    scopedSecurity, 'inbox:read', ['postset.list_messages']);
  add('post', conversations + '/{conversationId}/messages', 'sendConversationMessage', 'Queue a direct message or reply to an incoming item', 202,
    z.object({ id, status: z.string() }), { params: byConversation, body: conversationMessageInput.extend({
      replyTo: conversationMessageInput.shape.replyTo.describe('Incoming message ID. Required for public comments, replies and reviews.'),
    }), idempotency: 'required' },
    scopedSecurity, 'inbox:reply', ['postset.reply_to_comment', 'postset.send_message']);
  add('get', conversations + '/{conversationId}/assignees', 'listConversationAssignees',
    'List the workspace members and authorized agents a conversation can be assigned to', 200,
    z.object({ assignees: z.array(z.object({ id: z.string(), name: z.string(), type: z.enum(['member', 'agent']) })) }),
    { params: byConversation }, scopedSecurity, 'inbox:assign', ['postset.list_assignees']);
  add('post', conversations + '/{conversationId}/assign', 'assignConversation',
    'Assign an Inbox conversation to a workspace member or an authorized agent, or unassign it', 204,
    undefined, { params: byConversation, body: assignConversationInput, idempotency: 'required' },
    scopedSecurity, 'inbox:assign', ['postset.assign_conversation']);
  add('post', conversations + '/{conversationId}/resolve', 'resolveConversation', 'Resolve or reopen a workspace Inbox conversation', 204,
    undefined, { params: byConversation, body: resolveConversationInput, idempotency: 'required' },
    scopedSecurity, 'inbox:resolve', ['postset.resolve_conversation']);
  add('get', '/api/v1/inbox', 'listInbox', 'List accessible Inbox conversations', 200,
    z.object({ threads: z.array(thread) }), { query: inboxFilters });
  add('get', '/api/v1/inbox/{id}', 'readInbox', 'Read an Inbox conversation', 200,
    z.object({ conversation: thread, capabilities: inboxCapabilities, messages: z.array(z.object({ id, text: z.string(), status: z.string(),
      author: z.string(), direction: z.enum(['inbound', 'outbound']), createdAt: z.iso.datetime({ offset: true }) })) }), { params: byId });
  add('post', '/api/v1/inbox/{id}/reply', 'queueReply', 'Queue a reply to an incoming message', 202,
    z.object({ id, status: z.string() }), { params: byId, body: replyInput, idempotency: 'required' });
  add('post', '/api/v1/inbox/{id}/assign', 'assignInbox', 'Assign an Inbox conversation to a workspace member or an authorized agent, or unassign it', 204,
    undefined, { params: byId, body: assignConversationInput, idempotency: 'optional' });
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
    add('get', '/api/v1/webhook-endpoints', 'listWebhookEndpoints', 'Page through webhook endpoints as an administrator', 200,
      z.object({ endpoints: z.array(endpoint), pagination }), { query: pageQuery }, human);
    add('post', '/api/v1/webhook-endpoints', 'createWebhookEndpoint', 'Register a signed webhook endpoint', 201,
      endpoint.extend({ secret: z.string() }), { body: webhookInput, idempotency: 'required' }, human);
    add('get', '/api/v1/webhook-endpoints/{id}', 'getWebhookEndpoint', 'Read webhook endpoint metadata', 200,
      endpoint, { params: byId }, human);
    add('patch', '/api/v1/webhook-endpoints/{id}', 'updateWebhookEndpoint', 'Change the URL, events or enabled status of a webhook', 200,
      endpoint, { params: byId, body: webhookUpdate, idempotency: 'required' }, human);
    add('delete', '/api/v1/webhook-endpoints/{id}', 'disableWebhookEndpoint', 'Disable a webhook endpoint while preserving its delivery history', 204,
      undefined, { params: byId, idempotency: 'required' }, human);
    add('get', '/api/v1/webhook-deliveries', 'listWebhookDeliveries', 'Page through webhook delivery results', 200,
      z.object({ deliveries: z.array(catalogDelivery), pagination }), { query: webhookDeliveryQuery }, human);
    add('get', '/api/v1/webhook-deliveries/{id}', 'getWebhookDelivery', 'Read the delivery result and page through its sanitized attempts', 200,
      z.object({ delivery: catalogDelivery, attempts: z.array(webhookAttempt), pagination }), { params: byId, query: pageQuery }, human);
    add('post', '/api/v1/webhook-deliveries/{id}/retry', 'retryWebhookDelivery', 'Request another attempt for an eligible failed delivery', 204,
      undefined, { params: byId, idempotency: 'required' }, human);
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
