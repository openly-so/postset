import { notifyReconnect } from './notifications.ts';
import { chatEvents, completeChatConsent, consentVersion } from '../inbox/x-consent.ts';
import { and, eq, exists, gt, inArray, or, lt, isNull, ne, notExists, sql } from 'drizzle-orm';
import { z } from 'zod';
import { networkBrands } from '../contracts/networks.ts';
import type { pageInput } from '../contracts/publishing.ts';
import { writeOnce, type Idempotency } from './idempotency.ts';
import type { Vault } from '../auth/secrets.ts';
import { randomToken, tokenHash } from '../auth/secrets.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { accessCredentials, accessWorkspaceGrants, accountMetrics, auditLogs, blueskySessions, organizationMemberships, socialAccountAvatars, socialAccounts,
  socialDiscovery, socialOAuthAttempts, workspaceMemberships, xChatAccess, xOperations, xReferences, xSubscriptions } from '../database/schema.ts';
import { rotateCleanup } from './x-cleanup.ts';
import {
  candidateSchema, credentialSchema, ProviderError, type Adapter, type Candidate, type Client, type Credential, type EnabledSocial,
  type SocialAdapters,
} from '../social/provider.ts';
import { publishEvent } from '../publishing/state.ts';
import { tiktokCreator } from '../social/tiktok.ts';
import { xGranted } from '../social/x.ts';
import type { Capability } from '../contracts/capabilities.ts';
import { attachmentFormatFor, attachmentFormats, type AttachmentFormat } from '../contracts/publishing-formats.ts';
import { blueskyImageScope } from '../social/bluesky-config.ts';
import { pinterestVideoScope } from '../social/pinterest.ts';
import { entitlement } from '../billing/service.ts';
import { capabilityFor, onlyHuman, requireScope } from './access.ts';
import { publishingAvailability, requireConnectionManagement, requireInboxAccess, schedulingCapabilities } from './workspace-capabilities.ts';
import { AppError, mutableWorkspace, requireActiveWorkspace, requireWorkspaceOperation, workspaceAccess, type Access, type Human, type WorkspaceAccess } from './identity.ts';
import { forget, lookup, memoize } from '../database/request-cache.ts';

export const canAccessAccount = (access: Access, accountId: string) => access.accountScope === null || access.accountScope.includes(accountId);
export const supportsPublishing = (adapter: Adapter, client: Client, scopes: string[]) =>
  adapter.permitsPublish ? adapter.permitsPublish(scopes, client) : scopes.includes(adapter.publishScope);
export type SocialAccount = typeof socialAccounts.$inferSelect;

export function socialAccountById(db: Database | DatabaseTransaction, id: string, options?: { inTransaction?: boolean }) {
  return memoize(`social-account:${id}`, async () => (await db.select().from(socialAccounts).where(eq(socialAccounts.id, id)))[0],
    { db, inTransaction: options?.inTransaction });
}
export type SocialServices = { adapters: SocialAdapters; config: EnabledSocial; vault: Vault; canNormalize?: boolean };

const followers = sql<number | null>`(select ${accountMetrics.followers} from ${accountMetrics} where ${accountMetrics.accountId} = ${socialAccounts.id} order by ${accountMetrics.day} desc limit 1)`;
const publicAccount = {
  followers, createdAt: socialAccounts.createdAt,
  id: socialAccounts.id, provider: socialAccounts.provider, label: socialAccounts.label, username: socialAccounts.username,
  status: socialAccounts.status, scopes: socialAccounts.scopes, inboxEnabled: socialAccounts.inboxEnabled,
};

// Keep shutdown and reconciliation reachable even after enrollment is switched off.
function accountFields(db: Database, config: EnabledSocial) {
  const xChatAvailable = config.mode !== 'cloud' || !!consentVersion(config);
  if (xChatAvailable) return { fields: { ...publicAccount, chatControl: sql<boolean>`true` }, xChatAvailable };

  const removing = exists(db.select({ id: xSubscriptions.id }).from(xSubscriptions).where(and(
    eq(xSubscriptions.application, xChatAccess.application), eq(xSubscriptions.externalId, socialAccounts.externalId),
    inArray(xSubscriptions.event, chatEvents), ne(xSubscriptions.observed, 'absent'),
    notExists(db.select({ id: xReferences.accountId }).from(xReferences).where(and(
      eq(xReferences.subscriptionId, xSubscriptions.id), ne(xReferences.accountId, socialAccounts.id)))),
  )));
  const access = exists(db.select({ id: xChatAccess.accountId }).from(xChatAccess).where(and(
    eq(xChatAccess.accountId, socialAccounts.id), or(ne(xChatAccess.state, 'off'), removing),
  )));
  const uncertain = exists(db.select({ id: xOperations.id }).from(xOperations).where(and(
    eq(xOperations.organizationId, socialAccounts.organizationId), eq(xOperations.workspaceId, socialAccounts.workspaceId),
    eq(xOperations.accountId, socialAccounts.id), eq(xOperations.operation, 'x_send'), eq(xOperations.status, 'uncertain'),
  )));
  const chatControl = sql<boolean>`${and(eq(socialAccounts.provider, 'x'), or(access, uncertain))}`;
  return { fields: { ...publicAccount, chatControl }, xChatAvailable };
}

const accountContext = (workspaceId: string, provider: string, externalId: string) => `social:${workspaceId}:${provider}:${externalId}`;

type AccountState = Pick<SocialAccount, 'id' | 'provider' | 'scopes' | 'status'>;

export function accountVisible(workspace: Access, human: Human, accountId: string, provider: string) {
  return canAccessAccount(workspace, accountId) && (!human.delegation || provider !== 'google_business');
}

function requireConnected<Account extends AccountState>(account: Account | undefined) {
  if (!account || account.status !== 'connected') {
    throw new AppError(409, 'Reconnect this social account before using it.', 'account_unavailable');
  }
  return account;
}

function publishingProvider<Account extends AccountState>(account: Account | undefined, services: SocialServices) {
  const connected = requireConnected(account);
  const adapter = services.adapters[connected.provider];
  const client = services.config.social[connected.provider];
  if (!adapter || !client) throw new AppError(409, 'This provider is unavailable on this installation.', 'provider_unavailable');
  if (!supportsPublishing(adapter, client, connected.scopes)) {
    throw new AppError(409, 'This connection does not have the provider access needed to publish.',
      adapter.permitsPublish ? 'provider_access_unavailable' : 'provider_permission_required');
  }
  return { account: connected, adapter, client };
}

export function requirePublishingAccount<Account extends AccountState>(account: Account | undefined, human: Human, services: SocialServices) {
  const { account: connected, adapter, client } = publishingProvider(account, services);
  if (human.delegation && connected.provider === 'google_business') {
    throw new AppError(403, 'A signed-in human must submit Google Business Profile updates.', 'human_session_required');
  }
  if (human.delegation && connected.provider === 'tiktok') {
    throw new AppError(403, 'A signed-in creator must confirm TikTok sharing.', 'human_session_required');
  }
  if (services.config.mode === 'cloud' && services.config.policy?.costs[connected.provider]?.publish === undefined) {
    throw new AppError(409, 'Publishing is unavailable for this destination in Cloud.', 'publishing_disabled');
  }
  return { account: connected, adapter, client };
}

export function requirePublishingFormat(format: AttachmentFormat | undefined, attachmentCount: number, scopes: string[],
  client: Client, config: SocialServices['config'], canNormalize: boolean) {
  if (!format || attachmentCount < attachmentFormats[format].minimum) return;
  if (format === 'instagramCarousel' && !config.appUrl.startsWith('https://')) {
    throw new AppError(409, 'Instagram carousels require an HTTPS Postset origin so Instagram can retrieve the images.', 'provider_access_unavailable');
  }
  if (format === 'blueskyImages') {
    if (!client.imagePermissions) throw new AppError(409, 'Bluesky images are disabled on this installation.', 'provider_access_unavailable');
    if (!scopes.includes(blueskyImageScope)) {
      throw new AppError(409, 'Reconnect Bluesky and grant permission to upload images.', 'provider_permission_required');
    }
    if (!canNormalize) throw new AppError(409, 'Bluesky images require the Postset media engine.', 'provider_access_unavailable');
  }
  if (format === 'pinterestVideo') {
    if (!client.pinterestVideo) throw new AppError(409, 'Pinterest video Pins are disabled on this installation.', 'provider_access_unavailable');
    if (!scopes.includes(pinterestVideoScope)) {
      throw new AppError(409, 'Reconnect Pinterest and grant permission to check video processing.', 'provider_permission_required');
    }
  }
}

export function inboxProvider(account: AccountState | undefined, services: SocialServices) {
  const connected = requireConnected(account);
  const adapter = services.adapters[connected.provider];
  const client = services.config.social[connected.provider];
  if (!adapter?.inbox) throw new AppError(409, 'This provider does not support Inbox synchronization.', 'provider_unsupported');
  if (!client) throw new AppError(409, 'This provider is unavailable on this installation.', 'provider_unavailable');
  if (!adapter.inbox.permits(connected.scopes, client)) {
    const missingScope = adapter.inbox.requiredScopes?.some(scope => !connected.scopes.includes(scope));
    throw new AppError(409, 'This connection does not have the provider access needed for Inbox.',
      missingScope ? 'provider_permission_required' : 'provider_access_unavailable');
  }
  return { adapter, inbox: adapter.inbox };
}

export function directMessageProvider(account: AccountState | undefined, services: SocialServices, operation: 'read' | 'send') {
  const connected = requireConnected(account);
  const adapter = services.adapters[connected.provider];
  const client = services.config.social[connected.provider];
  if (!adapter?.directMessages) throw new AppError(409, 'Direct messaging is unavailable for this provider in Postset.', 'provider_unsupported');
  if (!client) throw new AppError(409, 'This provider is unavailable on this installation.', 'provider_unavailable');
  if (!client.messagingPermissions) {
    throw new AppError(409, 'Direct messaging access is disabled on this installation.', 'provider_access_unavailable');
  }
  const inbox = adapter.directMessages;
  if (!inbox.permits(connected.scopes, client, operation)) {
    const missingScope = inbox.requiredScopes[operation].some(scope => !connected.scopes.includes(scope));
    throw new AppError(409, missingScope ? 'Reconnect this account and grant direct messaging permissions.'
      : 'This connection does not have the provider access needed for direct messaging.', missingScope ? 'provider_permission_required' : 'provider_access_unavailable');
  }
  return { adapter, inbox };
}

export function requireInboxProvider(account: AccountState | undefined, services: SocialServices) {
  if (capabilityFor(() => { directMessageProvider(account, services, 'read'); }).allowed) return;
  if (account && !services.adapters[account.provider]?.inbox && services.adapters[account.provider]?.directMessages) {
    directMessageProvider(account, services, 'read');
  } else inboxProvider(account, services);
}

export function requireInboxSync(workspace: WorkspaceAccess, entitled: boolean) {
  requireConnectionManagement(workspace);
  if (!entitled) throw new AppError(409, 'Your Cloud plan does not include Inbox synchronization.', 'inbox_unavailable');
}

function accountActions(account: AccountState & { inboxEnabled: boolean }, human: Human, workspace: WorkspaceAccess,
  services: SocialServices, availability: Capability, inboxEntitled: boolean, chatControl: boolean) {
  const scheduling = schedulingCapabilities(human, workspace, availability);
  function forAccount(action: Capability) {
    if (!action.allowed) return action;
    return capabilityFor(() => { requirePublishingAccount(account, human, services); });
  }
  return {
    schedule: forAccount(scheduling.schedule),
    publish: forAccount(scheduling.publish),
    requestApproval: forAccount(scheduling.requestApproval),
    reconnect: capabilityFor(() => { requireConnectionManagement(workspace); getAdapter(services, account.provider); }),
    disconnect: capabilityFor(() => requireWorkspaceOperation(workspace, 'manage')),
    enableInbox: capabilityFor(() => { onlyHuman(human); requireInboxSync(workspace, inboxEntitled); requireInboxProvider(account, services); }),
    disableInbox: capabilityFor(() => { onlyHuman(human); requireWorkspaceOperation(workspace, 'manage'); }),
    manageXChat: capabilityFor(() => {
      if (account.provider !== 'x') throw new AppError(409, 'Use an X account.', 'provider_unavailable');
      requireScope(human, 'inbox:x_manage');
      requireWorkspaceOperation(workspace, human.delegation ? 'approve' : 'manage');
      requireActiveWorkspace(workspace);
      requireInboxAccess(workspace, inboxEntitled);
      if (!chatControl) throw new AppError(409, 'X direct messages are not available.', 'x_chat_unavailable');
    }),
    readDirectMessages: capabilityFor(() => {
      requireScope(human, 'inbox:read');
      requireInboxAccess(workspace, inboxEntitled);
      directMessageProvider(account, services, 'read');
    }),
    sendDirectMessages: capabilityFor(() => {
      requireScope(human, 'inbox:reply');
      requireWorkspaceOperation(workspace, 'compose');
      requireInboxAccess(workspace, inboxEntitled);
      directMessageProvider(account, services, 'send');
      if (!account.inboxEnabled) throw new AppError(409, 'Enable Inbox for this account before replying.', 'inbox_disabled');
      if (services.config.mode === 'cloud' && services.config.policy?.costs[account.provider]?.reply === undefined) {
        throw new AppError(409, 'Cloud reply execution is unavailable for this account.', 'reply_unavailable');
      }
    }),
  };
}

function providerState(decision: Capability, required_scopes: string[]) {
  if (decision.allowed) return { state: 'available', reason: null, required_scopes } as const;
  const state = decision.code === 'provider_unsupported' ? 'unsupported'
    : decision.code === 'provider_permission_required' ? 'requires_scope' : 'temporarily_unavailable';
  return { state, reason: decision.reason, required_scopes };
}

function accountView<Row extends AccountState & { inboxEnabled: boolean; chatControl: boolean }>(row: Row, human: Human, workspace: WorkspaceAccess,
  services: SocialServices, availability: Capability, inboxEntitled: boolean, usedBy: { members: number; agents: number } | null) {
  const { scopes, chatControl, ...account } = row;
  const adapter = services.adapters[row.provider];
  const client = services.config.social[row.provider];
  const providerPublish = capabilityFor(() => { publishingProvider(row, services); });
  const capabilities = accountActions(row, human, workspace, services, availability, inboxEntitled, chatControl);
  const publishingFormats: Partial<Record<AttachmentFormat, Capability>> = {};
  const format = attachmentFormatFor(row.provider);
  if (format) {
    publishingFormats[format] = capabilities.schedule.allowed || capabilities.publish.allowed || capabilities.requestApproval.allowed
      ? capabilityFor(() => {
        const { client } = requirePublishingAccount(row, human, services);
        requirePublishingFormat(format, attachmentFormats[format].minimum, scopes, client, services.config, !!services.canNormalize);
      }) : capabilities.schedule;
  }
  return { ...account, canPublish: providerPublish.allowed && (!human.delegation || row.provider !== 'tiktok'),
    needsMediaReconnect: row.provider === 'x' && providerPublish.allowed && !xGranted(scopes, ['media.write']),
    supportsInbox: !!client && !!(adapter?.inbox?.permits(scopes, client) || adapter?.directMessages?.permits(scopes, client, 'read')),
    capabilities, publishingFormats, usedBy,
    publicVideo: row.provider === 'youtube' && !!client?.allowPublicVideo };
}

type Page = z.infer<typeof pageInput>;

async function readAnchor(vault: Vault, domain: string, cursor: string | undefined, schema: z.ZodType<string>) {
  if (!cursor) return;
  try { return schema.parse(await vault.open(cursor, domain)); }
  catch { throw new AppError(400, 'Use a cursor from the same listing.', 'invalid_cursor'); }
}

async function socialPage(vault: Vault, domain: string, rows: { id: string }[], limit: number) {
  const hasMore = rows.length > limit;
  return { has_more: hasMore, next_cursor: hasMore ? await vault.seal(rows[limit - 1].id, domain) : null };
}

export async function listSocialProviders(human: Human, services: SocialServices, page: Page) {
  const domain = JSON.stringify(['social-providers', human.id, human.delegation?.id]);
  const anchor = await readAnchor(services.vault, domain, page.cursor, z.string());
  const providers = Object.keys(networkBrands).sort()
    .filter(id => (!human.delegation || id !== 'google_business') && (!anchor || id > anchor))
    .slice(0, page.limit + 1)
    .map(id => ({
      id, label: services.adapters[id]?.label ?? networkBrands[id].name,
      configured: !!services.adapters[id] && !!services.config.social[id],
    }));
  const pagination = await socialPage(services.vault, domain, providers, page.limit);
  return { providers: providers.slice(0, page.limit), pagination };
}

export async function listAccounts(db: Database, human: Human, workspaceId: string, services: SocialServices,
  availability = publishingAvailability(true, true), page?: Page) {
  requireScope(human, 'social_accounts:read');
  const workspace = await workspaceAccess(db, human, workspaceId);
  const domain = JSON.stringify(['social-accounts', human.id, human.delegation?.id, workspace.organizationId,
    workspace.id, workspace.accountScope?.toSorted()]);
  const anchor = page && await readAnchor(services.vault, domain, page.cursor, z.uuid());
  const { fields, xChatAvailable } = accountFields(db, services.config);
  const query = db.select(fields).from(socialAccounts)
    .where(and(eq(socialAccounts.workspaceId, workspaceId), eq(socialAccounts.organizationId, workspace.organizationId),
      workspace.accountScope === null ? undefined : inArray(socialAccounts.id, workspace.accountScope),
      human.delegation ? ne(socialAccounts.provider, 'google_business') : undefined,
      anchor ? gt(socialAccounts.id, anchor) : undefined))
    .orderBy(page ? socialAccounts.id : socialAccounts.createdAt);
  const rows = await (page ? query.limit(page.limit + 1) : query);
  const pagination = page && await socialPage(services.vault, domain, rows, page.limit);
  const usage = human.delegation ? null : await accountUsage(db, workspace.organizationId, workspaceId);
  const inbox = (await entitlement(db, workspace.organizationId, services.config.mode ?? 'self-hosted')).inbox;
  const accounts = (page ? rows.slice(0, page.limit) : rows)
    .map(row => accountView(row, human, workspace, services, availability, inbox, usage?.(row.id) ?? null));
  const publicationCosts: Record<string, { publish: number; publishWithLink?: number }> = {};
  if (!page && !human.delegation && services.config.mode === 'cloud') {
    for (const { provider, canPublish } of accounts) {
      const rate = services.config.policy?.costs[provider];
      if (canPublish && rate?.publish !== undefined && (rate.publish || rate.publishWithLink)) {
        publicationCosts[provider] = { publish: rate.publish, publishWithLink: rate.publishWithLink };
      }
    }
  }
  return {
    accounts,
    ...(!page && !human.delegation && { xChatAvailable: xChatAvailable && inbox }),
    ...(Object.keys(publicationCosts).length ? { publicationCosts } : {}),
    ...(pagination ? { pagination } : {}),
    providers: Object.values(services.adapters).flatMap(adapter => adapter && services.config.social[adapter.id] &&
      (!human.delegation || adapter.id !== 'google_business')
      ? [{ id: adapter.id, label: adapter.label }] : []),
  };
}

export async function socialCapabilities(db: Database, human: Human, workspaceId: string, accountId: string,
  services: SocialServices, availability: Capability) {
  requireScope(human, 'social_accounts:read');
  const workspace = await workspaceAccess(db, human, workspaceId);
  const [account] = await db.select(accountFields(db, services.config).fields).from(socialAccounts).where(and(eq(socialAccounts.id, accountId),
    eq(socialAccounts.workspaceId, workspace.id), eq(socialAccounts.organizationId, workspace.organizationId)));
  if (!account || !accountVisible(workspace, human, account.id, account.provider)) {
    throw new AppError(404, 'Social account not found.', 'not_found');
  }
  const inbox = (await entitlement(db, workspace.organizationId, services.config.mode ?? 'self-hosted')).inbox;
  const adapter = services.adapters[account.provider];
  const view = accountView(account, human, workspace, services, availability, inbox, null);
  return {
    account: view,
    snapshot: {
      provider: account.provider, social_account_id: account.id, checked_at: new Date().toISOString(),
      capabilities: view.capabilities,
      publishingFormats: view.publishingFormats,
      providerCapabilities: {
        publish: providerState(capabilityFor(() => { publishingProvider(account, services); }),
          adapter && !adapter.permitsPublish ? [adapter.publishScope] : []),
        inbox: providerState(capabilityFor(() => { requireInboxProvider(account, services); }),
          adapter?.inbox?.requiredScopes ?? adapter?.directMessages?.requiredScopes.read ?? []),
        readDirectMessages: providerState(capabilityFor(() => { directMessageProvider(account, services, 'read'); }),
          adapter?.directMessages?.requiredScopes.read ?? []),
        sendDirectMessages: providerState(capabilityFor(() => { directMessageProvider(account, services, 'send'); }),
          adapter?.directMessages?.requiredScopes.send ?? []),
      },
    },
  };
}

/** Counts the people and agents that can post to each account of a workspace. */
/** The stored picture as a data URL, or null when the account has none. */
export async function accountAvatar(db: Database, human: Human, workspaceId: string, accountId: string) {
  onlyHuman(human);
  const workspace = await workspaceAccess(db, human, workspaceId);
  const [account] = await db.select({ id: socialAccounts.id, provider: socialAccounts.provider, image: socialAccountAvatars.image })
    .from(socialAccounts).leftJoin(socialAccountAvatars, eq(socialAccountAvatars.accountId, socialAccounts.id))
    .where(and(eq(socialAccounts.id, accountId), eq(socialAccounts.workspaceId, workspace.id), eq(socialAccounts.organizationId, workspace.organizationId)));
  if (!account || !accountVisible(workspace, human, account.id, account.provider)) {
    throw new AppError(404, 'Social account not found.', 'not_found');
  }
  return account.image;
}

async function accountUsage(db: Database, organizationId: string, workspaceId: string) {
  const [admins, members, agents] = await Promise.all([
    db.$count(organizationMemberships, and(eq(organizationMemberships.organizationId, organizationId), eq(organizationMemberships.role, 'admin'))),
    db.select({ scope: workspaceMemberships.accountScope }).from(workspaceMemberships)
      .where(and(eq(workspaceMemberships.workspaceId, workspaceId), ne(workspaceMemberships.role, 'viewer'))),
    db.select({ scope: accessWorkspaceGrants.accountScope }).from(accessWorkspaceGrants)
      .innerJoin(accessCredentials, eq(accessCredentials.id, accessWorkspaceGrants.credentialId))
      .where(and(eq(accessWorkspaceGrants.workspaceId, workspaceId), eq(accessCredentials.kind, 'agent'), isNull(accessCredentials.revokedAt), ne(accessWorkspaceGrants.role, 'viewer'))),
  ]);
  const reaches = (accountId: string) => (row: { scope: string[] | null }) => row.scope === null || row.scope.includes(accountId);
  return (accountId: string) => ({ members: admins + members.filter(reaches(accountId)).length, agents: agents.filter(reaches(accountId)).length });
}

export async function videoCreator(db: Database, human: Human, workspaceId: string, accountId: string, services: SocialServices) {
  if (human.delegation) throw new AppError(403, 'A signed-in creator must confirm TikTok sharing.');
  const workspace = await workspaceAccess(db, human, workspaceId, 'compose');
  if (!canAccessAccount(workspace, accountId)) throw new AppError(403, 'You do not have access to this destination.');
  const [account] = await db.select().from(socialAccounts).where(and(eq(socialAccounts.id, accountId),
    eq(socialAccounts.organizationId, workspace.organizationId), eq(socialAccounts.workspaceId, workspaceId),
    eq(socialAccounts.status, 'connected'), eq(socialAccounts.provider, 'tiktok')));
  if (!account) throw new AppError(404, 'TikTok connection unavailable.');
  const { adapter, client } = getAdapter(services, account.provider);
  const token = await credentialFor(db, account, adapter, client, services.vault);
  if (token.kind !== 'ready') throw new AppError(409, 'Reconnect TikTok to check the creator’s settings.');
  try { return await tiktokCreator(fetch, token.credential, client); }
  catch { throw new AppError(503, 'TikTok creator settings are temporarily unavailable.'); }
}

function getAdapter(services: SocialServices, provider: string) {
  const adapter = services.adapters[provider];
  const client = services.config.social[provider];
  if (!adapter || !client) throw new AppError(503, 'This social provider is unavailable on this installation.', 'provider_unavailable');
  const redirect = new URL(`/api/v1/social/callback/${adapter.id}`, services.config.appUrl).href;
  return { adapter, client, redirect };
}

export async function beginConnection(db: Database, human: Human, workspaceId: string, provider: string, services: SocialServices) {
  const workspace = await workspaceAccess(db, human, workspaceId, 'manage');
  requireConnectionManagement(workspace);
  const { adapter, client, redirect } = getAdapter(services, provider);
  const state = randomToken();
  const verifier = randomToken(48);
  const digest = await tokenHash(state);
  const challenge = Buffer.from(await tokenHash(verifier), 'hex').toString('base64url');
  await db.transaction(async tx => {
    await tx.delete(socialOAuthAttempts).where(and(eq(socialOAuthAttempts.userId, human.id), lt(socialOAuthAttempts.expiresAt, new Date())));
    await tx.delete(socialDiscovery).where(and(eq(socialDiscovery.userId, human.id), lt(socialDiscovery.expiresAt, new Date())));
    await tx.insert(socialOAuthAttempts).values({
      digest, provider, workspaceId, organizationId: workspace.organizationId, userId: human.id,
      verifier: await services.vault.seal(verifier, `oauth:${digest}`), expiresAt: new Date(Date.now() + 10 * 60000),
    });
  });
  return adapter.authorize(client, { redirect, state, challenge }).href;
}

export async function finishConnection(db: Database, human: Human, provider: string, state: string, code: string, services: SocialServices) {
  if (!/^[\w-]{43}$/.test(state) || !code || code.length > 4096) throw new AppError(400, 'Invalid provider callback');
  const { adapter, client, redirect } = getAdapter(services, provider);
  const digest = await tokenHash(state);
  const [attempt] = await db.delete(socialOAuthAttempts).where(and(
    eq(socialOAuthAttempts.digest, digest), eq(socialOAuthAttempts.userId, human.id), eq(socialOAuthAttempts.provider, provider),
    gt(socialOAuthAttempts.expiresAt, new Date()),
  )).returning();
  if (!attempt) throw new AppError(400, 'The connection link expired or has already been used.');
  await workspaceAccess(db, human, attempt.workspaceId, 'manage');
  let candidates: Candidate[];
  try {
    const credentials = await adapter.exchange(client, {
      redirect, code, verifier: await services.vault.open(attempt.verifier, `oauth:${digest}`),
    });
    candidates = adapter.discover ? await adapter.discover(client, credentials)
      : [{ ...await adapter.identity(credentials), credentials }];
  } catch {
    throw new AppError(503, 'The provider could not finish connecting this account. Start a new connection.');
  }
  if (!candidates.length) throw new AppError(409, 'This login has no eligible social accounts.');
  return db.transaction(async tx => {
    const current = await mutableWorkspace(tx, human, attempt.workspaceId, 'manage');
    if (current.status !== 'active' || current.organizationId !== attempt.organizationId) {
      throw new AppError(409, 'This workspace changed while connecting the account.');
    }
    if (attempt.chat) {
      onlyHuman(human);
      requireConnectionManagement(current);
      const profile = candidates[0];
      if (provider !== 'x' || candidates.length !== 1 || profile.externalId !== attempt.chat.externalId) {
        throw new AppError(409, 'Authorize the same X account.');
      }
      const credentials = await services.vault.seal(JSON.stringify(profile.credentials), accountContext(current.id, 'x', profile.externalId));
      await completeChatConsent(tx, attempt.chat, human.id, current, services, profile.credentials.scopes, credentials, attempt.expiresAt);
      return { workspaceId: current.id, accountId: attempt.chat.accountId };
    }
    if (adapter.discover) {
      const id = crypto.randomUUID();
      await tx.insert(socialDiscovery).values({ id, workspaceId: current.id, organizationId: current.organizationId,
        userId: human.id, provider, expiresAt: new Date(Date.now() + 10 * 60000),
        encrypted: await services.vault.seal(JSON.stringify(candidates), 'discovery:' + id) });
      return { workspaceId: current.id, discoveryId: id } as const;
    }
    return { workspaceId: current.id, accountId: await connectCandidate(tx, human, current, provider, candidates[0], services) };
  });
}

async function connectCandidate(tx: DatabaseTransaction, human: Human, workspace: { id: string; organizationId: string }, provider: string,
  profile: Candidate, services: SocialServices) {
    const { credentials } = profile;
    const encrypted = await services.vault.seal(JSON.stringify(credentials), accountContext(workspace.id, provider, profile.externalId));
    const fields = {
      label: profile.label, username: profile.username ?? null, scopes: credentials.scopes,
      credentials: encrypted, status: 'connected' as const, updatedAt: new Date(),
      refreshClaim: null, refreshUntil: null,
      // The next metrics visit then fetches the picture while the token is fresh.
      metricsCheckedAt: null,
    };
    const [account] = await tx.insert(socialAccounts).values({
      provider, externalId: profile.externalId, workspaceId: workspace.id, organizationId: workspace.organizationId, ...fields,
    }).onConflictDoUpdate({
      target: [socialAccounts.workspaceId, socialAccounts.provider, socialAccounts.externalId],
      set: { ...fields, generation: sql`${socialAccounts.generation} + 1` },
    }).returning(publicAccount);
    await tx.insert(auditLogs).values({ organizationId: workspace.organizationId, actorId: human.id, action: 'social.connected', subjectId: account.id });
    await publishEvent(tx, { id: account.id, workspaceId: workspace.id, organizationId: workspace.organizationId }, 'account.connected', { provider, accountId: account.id });
    return account.id;
}

async function discovery(db: Database | DatabaseTransaction, human: Human, workspaceId: string, id: string, services: SocialServices) {
  const [record] = await db.select().from(socialDiscovery).where(and(eq(socialDiscovery.id, id),
    eq(socialDiscovery.userId, human.id), eq(socialDiscovery.workspaceId, workspaceId), gt(socialDiscovery.expiresAt, new Date())));
  if (!record) throw new AppError(404, 'The list of discovered accounts has expired.');
  const candidates = z.array(candidateSchema).max(30).parse(JSON.parse(await services.vault.open(record.encrypted, 'discovery:' + id)));
  return { record, candidates };
}

export async function listDiscovered(db: Database, human: Human, workspaceId: string, id: string, services: SocialServices) {
  const workspace = await workspaceAccess(db, human, workspaceId, 'manage');
  const { record, candidates } = await discovery(db, human, workspaceId, id, services);
  if (record.organizationId !== workspace.organizationId || workspace.status !== 'active') throw new AppError(404, 'Discovery is no longer available.');
  const maximum = getAdapter(services, record.provider).adapter.discoveryMaximum ?? 30;
  return { provider: record.provider, maximum, accounts: candidates.map(({ externalId, label, username }) => ({ externalId, label, username })) };
}

export async function connectDiscovered(db: Database, human: Human, workspaceId: string, id: string, accounts: string[], services: SocialServices) {
  return db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, workspaceId, 'manage');
    const { record, candidates } = await discovery(tx, human, workspaceId, id, services);
    if (record.organizationId !== workspace.organizationId || workspace.status !== 'active') throw new AppError(404, 'Discovery is no longer available.');
    const maximum = getAdapter(services, record.provider).adapter.discoveryMaximum ?? 30;
    if (accounts.length > maximum) throw new AppError(400, 'Too many accounts were selected for this provider.');
    const allowed = candidates.filter(item => accounts.includes(item.externalId) && item.credentials.expiresAt > Date.now());
    if (allowed.length !== accounts.length || !allowed.length) throw new AppError(409, 'Select accounts from this discovery.');
    await tx.delete(socialDiscovery).where(eq(socialDiscovery.id, id));
    const connected = [];
    for (const candidate of allowed) connected.push(await connectCandidate(tx, human, workspace, record.provider, candidate, services));
    return { accounts: connected };
  });
}

export async function disconnectAccount(db: Database, human: Human, workspaceId: string, accountId: string, idempotency?: Idempotency) {
  await db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, workspaceId, 'manage');
    return writeOnce(tx, human, workspace.organizationId, `DELETE /api/v1/workspaces/${workspace.id}/social-accounts/${accountId.toLowerCase()}`,
      idempotency, async () => {
      const [removed] = await tx.update(socialAccounts).set({
        status: 'disconnected', credentials: null, scopes: [], updatedAt: new Date(),
        generation: sql`${socialAccounts.generation} + 1`, refreshClaim: null, refreshUntil: null,
      }).where(and(
        eq(socialAccounts.id, accountId), eq(socialAccounts.workspaceId, workspace.id),
        eq(socialAccounts.organizationId, workspace.organizationId),
      )).returning({ id: socialAccounts.id, externalId: socialAccounts.externalId, provider: socialAccounts.provider });
      if (!removed) throw new AppError(404, 'Social account not found');
      await tx.delete(socialAccountAvatars).where(eq(socialAccountAvatars.accountId, removed.id));
      if (removed.provider === 'bluesky') await tx.delete(blueskySessions).where(and(
        eq(blueskySessions.workspaceId, workspaceId), eq(blueskySessions.did, removed.externalId),
      ));
      await tx.insert(auditLogs).values({ organizationId: workspace.organizationId, actorId: human.id, action: 'social.disconnected', subjectId: accountId });
      await publishEvent(tx, { id: accountId, workspaceId: workspace.id, organizationId: workspace.organizationId }, 'account.disconnected', { accountId });
    });
  });
}

export type CredentialResult = { kind: 'ready'; credential: Credential } | { kind: 'wait' } | { kind: 'reauthorize' };

export function deliveryCredential(db: Database, account: SocialAccount, adapter: Adapter, client: Client, vault: Vault): Promise<CredentialResult> {
  const key = `delivery-credential:${account.id}:${account.generation}:${account.updatedAt.getTime()}`;
  const promise = memoize(key, () => credentialFor(db, account, adapter, client, vault));
  void promise.catch(() => {
    if (lookup(key) === promise) forget(key);
  });
  return promise;
}

export async function credentialFor(db: Database, account: SocialAccount, adapter: Adapter, client: Client, vault: Vault,
  options?: { refresh?: boolean }): Promise<CredentialResult> {
  if (account.status !== 'connected' || !account.credentials) return { kind: 'reauthorize' };
  const context = accountContext(account.workspaceId, account.provider, account.externalId);
  const credential = credentialSchema.parse(JSON.parse(await vault.open(account.credentials, context)));
  const canUse = (scopes: string[]) => supportsPublishing(adapter, client, scopes) || adapter.inbox?.permits(scopes, client) ||
    adapter.directMessages?.permits(scopes, client, 'read') || adapter.directMessages?.permits(scopes, client, 'send');
  if (!canUse(credential.scopes)) return { kind: 'reauthorize' };
  if (credential.expiresAt > Date.now() + 120000) return { kind: 'ready', credential };
  if (options?.refresh === false) return { kind: 'wait' };

  const claim = crypto.randomUUID();
  const accountVersion = and(eq(socialAccounts.id, account.id), eq(socialAccounts.generation, account.generation), eq(socialAccounts.status, 'connected'));
  const acquire = (store: Database | DatabaseTransaction) => store.update(socialAccounts)
    .set({ refreshClaim: claim, refreshUntil: new Date(Date.now() + 30000) })
    .where(and(accountVersion, eq(socialAccounts.credentials, account.credentials!), isNull(socialAccounts.refreshClaim))).returning({ id: socialAccounts.id });
  const key = { application: client.id, externalId: account.externalId };
  const [owned] = account.provider !== 'x' ? await acquire(db) : await db.transaction(async tx => {
    const rows = await acquire(tx);
    if (rows.length && credential.refreshToken) await rotateCleanup(tx, vault, key, claim, { consume: credential.refreshToken });
    return rows;
  });
  if (!owned) {
    // The result of an interrupted token rotation is unknown. A new authorization restores a usable token safely.
    if (account.refreshClaim && account.refreshUntil && account.refreshUntil.getTime() < Date.now()) {
      await db.update(socialAccounts).set({
        status: 'reauthorization_required', credentials: null, refreshClaim: null, refreshUntil: null, updatedAt: new Date(),
      }).where(and(accountVersion, eq(socialAccounts.refreshClaim, account.refreshClaim), or(isNull(socialAccounts.refreshUntil), lt(socialAccounts.refreshUntil, new Date()))));
      await notifyReconnect(db, account.id);
      return { kind: 'reauthorize' };
    }
    return { kind: 'wait' };
  }
  const ownership = and(accountVersion, eq(socialAccounts.refreshClaim, claim));
  try {
    const refreshed = await adapter.refresh(client, credential);
    if (account.provider === 'x' && refreshed.refreshToken === credential.refreshToken) refreshed.refreshToken = undefined;
    if (!canUse(refreshed.scopes)) throw new ProviderError(false);
    const encrypted = await vault.seal(JSON.stringify(refreshed), context);
    const save = (store: Database | DatabaseTransaction) => store.update(socialAccounts).set({
      credentials: encrypted, scopes: refreshed.scopes, refreshClaim: null, refreshUntil: null, updatedAt: new Date(),
    }).where(ownership).returning({ id: socialAccounts.id });
    const [saved] = account.provider !== 'x' ? await save(db) : await db.transaction(async tx => {
      const saved = await save(tx);
      // Disconnection may win during I/O. Rotate the claimed cancellation copies even then.
      await rotateCleanup(tx, vault, key, claim, { replace: refreshed });
      return saved;
    });
    return saved ? { kind: 'ready', credential: refreshed } : { kind: 'reauthorize' };
  } catch (error) {
    const temporary = error instanceof ProviderError && error.temporary;
    const release = (store: Database | DatabaseTransaction) => store.update(socialAccounts).set({
      status: temporary ? 'connected' : 'reauthorization_required',
      credentials: temporary ? account.credentials : null,
      refreshClaim: null, refreshUntil: null, updatedAt: new Date(),
    }).where(ownership);
    if (temporary && account.provider === 'x') {
      // exchangeToken only marks explicit rate-limit rejection retryable for rotating grants.
      await db.transaction(async tx => {
        await release(tx);
        await rotateCleanup(tx, vault, key, claim, { replace: credential });
      });
    } else await release(db);
    if (!temporary) await notifyReconnect(db, account.id);
    return temporary ? { kind: 'wait' } : { kind: 'reauthorize' };
  }
}
