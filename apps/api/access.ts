import { fingerprintRequest, type Idempotency } from '../../packages/application/idempotency.ts';
import { chatAccount, chatAction, manageChat } from '../../packages/inbox/x-chat.ts';
import { idempotencyKey } from '../../packages/contracts/idempotency.ts';
import type { Vault } from '../../packages/auth/secrets.ts';
import { OpenAPIHono } from '@hono/zod-openapi';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Capability } from '../../packages/contracts/capabilities.ts';
import { workspacesWithCapabilities } from '../../packages/application/workspace-capabilities.ts';
import { getPost, listPosts } from '../../packages/application/posts.ts';
import { workspaceAnalytics, workspacePulse } from '../../packages/application/analytics.ts';
import { createAccessInput, scopes } from '../../packages/contracts/access.ts';
import { draftCreate, draftUpdate } from '../../packages/contracts/posts.ts';
import { mediaIntent } from '../../packages/contracts/media.ts';
import { beginUpload, completeMedia, getMedia } from '../../packages/application/media.ts';
import type { requestLimiter } from './rate-limit.ts';
import { mediaTransfer } from './media-transfer.ts';
import { assignConversationInput, commentReplyInput, conversationPageInput, directMessageInput, inboxFilters, inboxLabels, replyInput,
  resolveConversationInput, savedReplyInput } from '../../packages/contracts/inbox.ts';
import { assignThread, deleteSavedReply, getConversation, inboxAssignees, labelThread, listConversations, listInbox, listMessages,
  listSavedReplies, readThread, queueReply, resolveThread, saveReply } from '../../packages/inbox/service.ts';
import { approvalInput, pageInput, publicationPageInput, publishPostInput, rescheduleInput, scheduleInput } from '../../packages/contracts/publishing.ts';
import { AppError, listWorkspaces, type Human } from '../../packages/application/identity.ts';
import { listCredentials, makeCredential, principalForAgentToken, recordCredentialUse, requireScope, revokeCredential } from '../../packages/application/access.ts';
import { authorizationConsent, authorizationQuery, getOAuthTokens, oauthAuthorize, tokenInput,
  verifyClientDocument, type ClientDocumentReader } from '../../packages/application/oauth.ts';
import { createDraft, deleteDraft, updateDraft } from '../../packages/application/drafts.ts';
import { campaignInput, createCampaign, listCampaigns } from '../../packages/application/campaigns.ts';
import { listAccounts, socialCapabilities, type SocialServices } from '../../packages/application/social.ts';
import { cancelScheduledPost, publishPost, reschedulePost, retryTarget, reviewPost, schedulePost } from '../../packages/publishing/schedule.ts';
import type { Database } from '../../packages/database/index.ts';
import { posts } from '../../packages/database/schema.ts';
import type { Storage } from '../../packages/storage/index.ts';

export function bearer(value?: string) {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(value ?? '');
  return match?.[1];
}

export function publicAccessRoutes(
  appUrl: string, db: Database, services: SocialServices, publishing: (human: Human) => Promise<Capability>, mode: 'self-hosted' | 'cloud',
  clientMetadata: boolean, limiter: ReturnType<typeof requestLimiter>, storage?: Storage,
) {
  const app = new OpenAPIHono();
  const resource = appUrl + '/mcp';
  const metadata = appUrl + '/.well-known/oauth-protected-resource/mcp';

  app.get('/.well-known/oauth-protected-resource/mcp', context => context.json({
    resource, authorization_servers: [appUrl], scopes_supported: scopes, bearer_methods_supported: ['header'],
  }));
  app.get('/.well-known/oauth-authorization-server', context => context.json({
    issuer: appUrl, authorization_endpoint: appUrl + '/oauth/authorize', token_endpoint: appUrl + '/oauth/token',
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: clientMetadata,
    scopes_supported: scopes,
  }));
  app.post('/oauth/token', async context => {
    context.header('Cache-Control', 'no-store');
    context.header('Pragma', 'no-cache');
    if (!context.req.header('content-type')?.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
      return context.json({ error: 'invalid_request' }, 400);
    }
    const raw = await context.req.text();
    if (raw.length > 12000) return context.json({ error: 'invalid_request' }, 400);
    const decoded = new URLSearchParams(raw);
    if (new Set(decoded.keys()).size !== [...decoded.keys()].length) return context.json({ error: 'invalid_request' }, 400);
    const input = tokenInput.safeParse(Object.fromEntries(decoded));
    if (!input.success) return context.json({ error: 'invalid_request' }, 400);
    try {
      return context.json(await getOAuthTokens(db, input.data, resource));
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return context.json({ error: error.code, error_description: error.message }, error.status);
    }
  });

  app.all('/mcp', async context => {
    const origin = context.req.header('origin');
    if (origin && origin !== appUrl) return context.json({ error: 'invalid_origin' }, 403);
    const token = bearer(context.req.header('authorization'));
    const agent = token ? await principalForAgentToken(db, token, resource) : null;
    if (!agent) {
      context.header('WWW-Authenticate', `Bearer resource_metadata="${metadata}"${token ? ', error="invalid_token"' : ''}`);
      return context.json({ error: 'unauthorized' }, 401);
    }
    const limited = await limiter.principal(context, agent);
    if (limited) return limited;
    await recordCredentialUse(db, agent.delegation.id);
    // Session-free Streamable HTTP keeps each request independent and grants are resolved before tool dispatch.
    const mcp = new McpServer({ name: 'postset', version: '0.1.0' });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const output = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
    type ToolResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] };
    async function requirePostWorkspace(workspaceId: string, postId: string, message = 'Post not found') {
      const [entry] = await db.select({ workspaceId: posts.workspaceId }).from(posts).where(eq(posts.id, postId));
      if (!entry || entry.workspaceId !== workspaceId) throw new AppError(404, message, 'not_found');
    }
    function tool<Input extends Record<string, z.ZodType>>(name: string, description: string, input: Input,
      handle: (args: { [K in keyof Input]: z.infer<Input[K]> }, agent: Human) => Promise<unknown>,
      render: (value: unknown) => ToolResult = output) {
      mcp.registerTool(name, { description, inputSchema: z.object(input) }, async (args: unknown) => {
        try {
          // Revalidate after decoding the MCP message, so a revocation between requests is immediate.
          const current = token ? await principalForAgentToken(db, token, resource) : null;
          if (!current) throw new AppError(403, 'The agent grant was revoked.');
          return render(await handle(args as { [K in keyof Input]: z.infer<Input[K]> }, current));
        } catch (error) {
          return {
            isError: true, ...output({
              error: error instanceof AppError ? error.code : 'internal_error',
              detail: error instanceof AppError ? error.message : 'Postset could not complete this tool call.',
            }),
          };
        }
      });
    }
    tool('postset.list_workspaces', 'List the workspaces granted to this agent', {}, async (_args, agent) => {
      requireScope(agent, 'workspaces:read');
      return { workspaces: await workspacesWithCapabilities(db, agent, await listWorkspaces(db, agent), mode, await publishing(agent)) };
    });
    tool('postset.list_social_accounts', 'List connected accounts and publishing permissions', {
      workspaceId: z.uuid(), ...pageInput.shape, limit: pageInput.shape.limit.removeDefault().optional(),
    }, async ({ workspaceId, limit, cursor }, agent) => listAccounts(db, agent, workspaceId, services, await publishing(agent),
      limit !== undefined || cursor ? pageInput.parse({ limit, cursor }) : undefined));
    tool('postset.get_social_capabilities', 'Inspect account actions, publishing formats and denial reasons for an accessible social account', {
      workspaceId: z.uuid(), accountId: z.uuid(),
    }, async (args, agent) => {
      const availability = await publishing(agent);
      const { account, snapshot } = await socialCapabilities(db, agent, args.workspaceId, args.accountId, services, availability);
      return { ...snapshot, account };
    });
    for (const [name, description] of [
      ['postset.get_post', 'Read an accessible post and its available actions'],
      ['postset.get_publish_status', 'Read the status and destination results of an accessible post'],
    ]) {
      tool(name, description, { workspaceId: z.uuid(), postId: z.uuid() },
        async (args, agent) => getPost(db, agent, args.workspaceId, args.postId, await publishing(agent), services));
    }
    tool('postset.list_posts', 'Read visible drafts and page through publications. Filter scheduled times with inclusive from and exclusive to.', {
      workspaceId: z.uuid().optional(), ...publicationPageInput.shape,
    }, async (args, agent) => listPosts(db, agent, args.workspaceId, args, await publishing(agent), services, 'separate'));
    tool('postset.get_analytics', 'Read workspace analytics for the last 7, 30 or 90 days: KPIs with change versus the previous period, daily series, per-account and per-network breakdown, top posts and best posting times', {
      workspaceId: z.uuid(), days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
    }, async ({ workspaceId, days }, agent) => {
      const report = await workspaceAnalytics(db, agent, workspaceId, days);
      const { allPosts: _unused, ...rest } = report;
      void _unused;
      return rest;
    });
    tool('postset.get_analytics_pulse', "Read yesterday's key metrics and the best post of the last 7 days", {
      workspaceId: z.uuid(),
    }, (args, agent) => workspacePulse(db, agent, args.workspaceId));
    const optionalKey = idempotencyKey.optional();
    const mutation = (key: string | undefined, args: unknown) => key ? fingerprintRequest(key, args) : undefined;
    for (const name of ['postset.create_post', 'postset.create_draft']) {
      tool(name, 'Create a draft in a granted workspace', { ...draftCreate.shape, idempotencyKey },
        async ({ idempotencyKey: key, ...args }, agent) => createDraft(db, agent, args, await fingerprintRequest(key, args)));
    }
    tool('postset.update_post', 'Update an editable post with its current draft revision', {
      workspaceId: z.uuid(), postId: z.uuid(), ...draftUpdate.shape, idempotencyKey,
    }, async ({ workspaceId, postId, idempotencyKey: key, ...args }, agent) =>
      updateDraft(db, agent, postId, args, await fingerprintRequest(key, args), workspaceId));
    tool('postset.publish_post_now', 'Queue this post for immediate publication to the selected destinations', {
      workspaceId: z.uuid(), postId: z.uuid(), ...publishPostInput.shape, idempotencyKey,
    }, async ({ workspaceId, postId, idempotencyKey: key, ...args }, agent) =>
      publishPost(db, agent, postId, args, services, await fingerprintRequest(key, args),
        { workspaceId, availability: await publishing(agent) }));
    tool('postset.update_draft', 'Update an existing draft using its current revision', {
      postId: z.uuid(), ...draftUpdate.shape, idempotencyKey: optionalKey,
    }, async ({ postId, idempotencyKey: key, ...args }, agent) => updateDraft(db, agent, postId, args, await mutation(key, args)));
    tool('postset.schedule_post', 'Schedule a draft or send it for the required approval', {
      workspaceId: z.uuid().optional(), postId: z.uuid(), ...scheduleInput.shape, idempotencyKey,
    }, async ({ workspaceId, postId, idempotencyKey: key, ...args }, agent) =>
      schedulePost(db, agent, postId, args, services, await fingerprintRequest(key, args),
        { workspaceId, availability: await publishing(agent) }));
    tool('postset.cancel_post', 'Cancel the remaining scheduled destinations of an accessible post', {
      workspaceId: z.uuid().optional(), postId: z.uuid(), idempotencyKey: optionalKey,
    }, async ({ workspaceId, postId, idempotencyKey: key }, agent) =>
      cancelScheduledPost(db, agent, postId, await mutation(key, {}), workspaceId));
    tool('postset.reschedule_post', 'Change the scheduled time of an accessible post', {
      postId: z.uuid(), ...rescheduleInput.shape, idempotencyKey: optionalKey,
    }, async ({ postId, idempotencyKey: key, ...args }, agent) => reschedulePost(db, agent, postId, args.local, await mutation(key, args)));
    tool('postset.review_post', 'Approve, reject or request changes on a post awaiting approval', {
      workspaceId: z.uuid(), postId: z.uuid(), ...approvalInput.shape, idempotencyKey,
    }, async ({ workspaceId, postId, idempotencyKey: key, ...args }, agent) => {
      const parsed = approvalInput.safeParse(args);
      if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? 'Invalid request', 'invalid_input');
      await requirePostWorkspace(workspaceId, postId);
      return reviewPost(db, agent, postId, parsed.data, services, await fingerprintRequest(key, parsed.data));
    });
    tool('postset.retry_post_target', 'Retry a confirmed failed destination of an accessible post', {
      workspaceId: z.uuid(), postId: z.uuid(), targetId: z.uuid(), idempotencyKey,
    }, async ({ workspaceId, postId, targetId, idempotencyKey: key }, agent) =>
      retryTarget(db, agent, postId, targetId, services, await fingerprintRequest(key, { targetId }),
        { workspaceId, availability: await publishing(agent) }));
    tool('postset.delete_draft', 'Delete an editable draft in a granted workspace', {
      workspaceId: z.uuid(), postId: z.uuid(),
    }, async ({ workspaceId, postId }, agent) => {
      await requirePostWorkspace(workspaceId, postId, 'Draft not found');
      await deleteDraft(db, agent, postId);
      return { deleted: true };
    });
    tool('postset.list_campaigns', 'List campaigns in a workspace', { workspaceId: z.uuid() },
      ({ workspaceId }, agent) => listCampaigns(db, agent, workspaceId));
    tool('postset.create_campaign', 'Create a campaign in a workspace', { workspaceId: z.uuid(), ...campaignInput.shape },
      ({ workspaceId, ...args }, agent) => createCampaign(db, agent, workspaceId, args));
    if (storage) {
      tool('postset.create_media_upload', 'Create a media upload. Then send the raw file bytes with an HTTP PUT to the returned url, without credentials; only the exact declared file is accepted. Finish with postset.complete_media_upload', {
        ...mediaIntent.shape, idempotencyKey,
      }, async ({ idempotencyKey: key, ...args }, agent) => {
        return beginUpload(db, agent, args, await fingerprintRequest(key, args),
          async item => ({
            id: item.id, expiresAt: item.expiresAt.toISOString(), method: 'PUT',
            url: `${appUrl}/api/v1/media/${item.id}/agent-write`,
          }), services.vault);
      });
      tool('postset.complete_media_upload', 'Confirm that uploaded media is ready for use in a draft', {
        workspaceId: z.uuid().optional(), mediaId: z.uuid(), idempotencyKey: optionalKey,
      }, async ({ workspaceId, mediaId, idempotencyKey: key }, agent) =>
        completeMedia(db, agent, mediaId, await mutation(key, {}), workspaceId));
      tool('postset.get_media', 'View an accessible image. For video or images over 3.5 MB use postset.get_media_link', { mediaId: z.uuid() },
        async ({ mediaId }, agent) => {
          requireScope(agent, 'media:read');
          const existing = await getMedia(db, storage, agent, mediaId);
          if (!existing.mimeType.startsWith('image/') || existing.size > 3.5 * 1024 * 1024) {
            await existing.stream.cancel();
            throw new AppError(400, 'Only images up to 3.5 MB can be viewed inline. Use postset.get_media_link for video or larger files.');
          }
          const bytes = new Uint8Array(await new Response(existing.stream).arrayBuffer());
          return { id: mediaId, mimeType: existing.mimeType, size: existing.size, data: Buffer.from(bytes).toString('base64') };
        }, value => {
          const { id, mimeType, size, data } = value as { id: string; mimeType: string; size: number; data: string };
          return { content: [
            { type: 'image' as const, data, mimeType },
            { type: 'text' as const, text: JSON.stringify({ id, mimeType, size }) },
          ] };
        });
      tool('postset.get_media_link', 'Get a short-lived URL and authorization for an accessible media asset', { mediaId: z.uuid() }, async (args, agent) => {
        requireScope(agent, 'media:read');
        const existing = await getMedia(db, storage, agent, args.mediaId);
        await existing.stream.cancel();
        return mediaTransfer(services.vault, agent, appUrl, args.mediaId);
      });
    }
    const conversation = { workspaceId: z.uuid(), conversationId: z.uuid() };
    async function limitInbox(agent: Human, workspaceId = '') {
      const limited = await limiter.principal(context, agent, workspaceId);
      if (limited) throw new AppError(429, 'Too many Inbox writes. Try again later.', 'rate_limited');
    }
    tool('postset.list_conversations', 'List a page of accessible Inbox conversations in a workspace', {
      workspaceId: z.uuid(), ...conversationPageInput.shape,
    }, ({ workspaceId, ...args }, agent) => listConversations(db, agent, workspaceId, args, mode, services));
    tool('postset.get_conversation', 'Read an Inbox conversation and its available actions', conversation,
      ({ workspaceId, conversationId }, agent) => getConversation(db, agent, workspaceId, conversationId, mode, services));
    tool('postset.list_messages', 'List a page of messages in an Inbox conversation, newest first', { ...conversation, ...pageInput.shape },
      ({ workspaceId, conversationId, ...args }, agent) => listMessages(db, agent, workspaceId, conversationId, args, mode, services));
    tool('postset.reply_to_comment', 'Queue a reply to a public comment or reply', {
      ...conversation, ...commentReplyInput.shape, idempotencyKey,
    }, async ({ workspaceId, conversationId, idempotencyKey: key, ...args }, agent) => {
      await limitInbox(agent, workspaceId);
      return queueReply(db, agent, conversationId, { ...args, requestId: crypto.randomUUID() }, mode, services,
        await fingerprintRequest(key, args), { workspaceId, kind: 'public' });
    });
    tool('postset.send_message', 'Queue a direct message in an existing private conversation', {
      ...conversation, ...directMessageInput.shape, idempotencyKey,
    }, async ({ workspaceId, conversationId, idempotencyKey: key, ...args }, agent) => {
      await limitInbox(agent, workspaceId);
      return queueReply(db, agent, conversationId, { ...args, requestId: crypto.randomUUID() }, mode, services,
        await fingerprintRequest(key, args), { workspaceId, kind: 'direct' });
    });
    function assigneeInput(value: { userId?: string | null; agentId?: string | null }) {
      const parsed = assignConversationInput.safeParse(value);
      if (!parsed.success) throw new AppError(400, parsed.error.issues[0]?.message ?? 'Invalid assignee.', 'invalid_input');
      return parsed.data;
    }
    tool('postset.list_assignees', 'List the workspace members and authorized agents an Inbox conversation can be assigned to', conversation,
      async ({ workspaceId, conversationId }, agent) => ({ assignees: await inboxAssignees(db, agent, conversationId, mode, workspaceId) }));
    tool('postset.assign_conversation', 'Assign an Inbox conversation to a workspace member or an authorized agent, or unassign it', {
      ...conversation, ...assignConversationInput.shape, idempotencyKey,
    }, async ({ workspaceId, conversationId, idempotencyKey: key, ...args }, agent) => {
      const assignee = assigneeInput(args);
      await limitInbox(agent, workspaceId);
      await assignThread(db, agent, conversationId, assignee, mode, await fingerprintRequest(key, assignee), workspaceId);
      return { assigned: true };
    });
    tool('postset.resolve_conversation', 'Resolve or reopen an Inbox conversation', {
      ...conversation, ...resolveConversationInput.shape, idempotencyKey,
    }, async ({ workspaceId, conversationId, resolved, idempotencyKey: key }, agent) => {
      await limitInbox(agent, workspaceId);
      await resolveThread(db, agent, conversationId, resolved, mode, await fingerprintRequest(key, { resolved }), workspaceId);
      return { resolved };
    });
    tool('postset.label_conversation', 'Set or clear the label of an Inbox conversation', {
      ...conversation, label: z.enum(inboxLabels).nullable(),
    }, async ({ workspaceId, conversationId, label }, agent) => {
      await limitInbox(agent, workspaceId);
      await labelThread(db, agent, conversationId, label, mode, workspaceId);
      return { label };
    });
    tool('postset.list_saved_replies', 'List saved replies in a workspace', { workspaceId: z.uuid() },
      ({ workspaceId }, agent) => listSavedReplies(db, agent, workspaceId, mode));
    tool('postset.create_saved_reply', 'Create a saved reply in a workspace', { workspaceId: z.uuid(), ...savedReplyInput.shape },
      async ({ workspaceId, ...args }, agent) => {
        await limitInbox(agent, workspaceId);
        return saveReply(db, agent, workspaceId, args, mode);
      });
    tool('postset.delete_saved_reply', 'Delete a saved reply in a workspace', { workspaceId: z.uuid(), replyId: z.uuid() },
      async ({ workspaceId, replyId }, agent) => {
        await limitInbox(agent, workspaceId);
        await deleteSavedReply(db, agent, workspaceId, replyId, mode);
        return { deleted: true };
      });
    tool('postset.manage_x_chat', 'Check, disable or request human authorization for X direct messages. Never returns messages or grants consent.',
      { ...chatAccount.shape, action: chatAction, period: z.uuid().optional().describe('Current status period; required to disable an active grant.') }, async (args, agent) => {
        if (args.action !== 'status') await limitInbox(agent, args.workspaceId);
        return manageChat(db, agent, args, services);
      });
    tool('postset.list_inbox_threads', 'List Inbox conversations available to this agent', inboxFilters.shape,
      (args, agent) => listInbox(db, agent, args, mode));
    tool('postset.read_inbox_thread', 'Read visible messages in one Inbox conversation',
      { threadId: z.uuid() }, (args, agent) => readThread(db, agent, args.threadId, mode, services));
    tool('postset.reply_to_inbox_thread', 'Queue a reply to an incoming Inbox message', {
      threadId: z.uuid(), ...replyInput.shape, idempotencyKey,
    }, async ({ threadId, idempotencyKey: key, ...args }, agent) => {
      await limitInbox(agent);
      return queueReply(db, agent, threadId, args, mode, services, await fingerprintRequest(key, args));
    });
    tool('postset.assign_inbox_thread', 'Assign an Inbox conversation to a workspace member or an authorized agent, or unassign it', {
      threadId: z.uuid(), ...assignConversationInput.shape, idempotencyKey: optionalKey,
    }, async ({ threadId, idempotencyKey: key, ...args }, agent) => {
      const assignee = assigneeInput(args);
      await limitInbox(agent);
      await assignThread(db, agent, threadId, assignee, mode, await mutation(key, assignee));
      return { assigned: true };
    });
    tool('postset.resolve_inbox_thread', 'Mark a conversation done or reopen it', {
      threadId: z.uuid(), resolved: z.boolean(), idempotencyKey: optionalKey,
    }, async ({ threadId, resolved, idempotencyKey: key }, agent) => {
      await limitInbox(agent);
      await resolveThread(db, agent, threadId, resolved, mode, await mutation(key, { resolved }));
      return { resolved };
    });
    await mcp.connect(transport);
    try { return await transport.handleRequest(context.req.raw); }
    finally { await mcp.close(); }
  });
  return app;
}

export function accessManager(db: Database, human: Human, readDocument?: ClientDocumentReader) {
  return {
    list: () => listCredentials(db, human),
    create(input: z.infer<typeof createAccessInput>, idempotency: Idempotency | undefined, vault: Vault, route?: string) {
      const clientId = input.kind === 'agent' ? input.clientId : undefined;
      const verify = input.kind === 'agent' && clientId
        ? () => verifyClientDocument(clientId, input.redirectUri, readDocument)
        : undefined;
      return makeCredential(db, human, input, idempotency ? { request: idempotency, vault, route } : undefined, verify);
    },
    revoke: (id: string) => revokeCredential(db, human, id),
    requestConsent: (input: z.infer<typeof authorizationQuery>, resource: string) => authorizationConsent(db, human, input, resource, readDocument),
    decide: (nonce: string, approved: boolean, registration?: Parameters<typeof oauthAuthorize>[4]) => oauthAuthorize(db, human, nonce, approved, registration),
  };
}
