import { sql } from 'drizzle-orm';
import { postStates, targetStates, type tiktokOptions, type youtubeOptions } from '../contracts/publishing.ts';
import type { z } from 'zod';
import {
  bigint, boolean, type AnyPgColumn, check, foreignKey, index, integer, jsonb, pgTable, text, timestamp,
  unique, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';

const time = (name: string) => timestamp(name, { withTimezone: true });
const created = () => time('created_at').defaultNow().notNull();
const updated = () => time('updated_at').defaultNow().notNull();

export const users = pgTable('auth_users', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  emailVerified: boolean('email_verified').default(false).notNull(),
  image: text('image'),
  twoFactorEnabled: boolean('two_factor_enabled').default(false),
  createdAt: created(),
  updatedAt: updated(),
}, t => [uniqueIndex('auth_users_email_ci').on(sql`lower(${t.email})`)]);

export const sessions = pgTable('auth_sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  token: text('token').notNull().unique(),
  expiresAt: time('expires_at').notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  /** Approximate city and country from the edge, when the deployment provides location headers. */
  location: text('location'),
  createdAt: created(),
  updatedAt: updated(),
}, t => [index('auth_sessions_user').on(t.userId)]);

/** WebAuthn credentials registered through the Better Auth passkey plugin. */
export const passkeys = pgTable('auth_passkeys', {
  id: text('id').primaryKey(),
  name: text('name'),
  publicKey: text('public_key').notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  credentialID: text('credential_id').notNull().unique(),
  counter: integer('counter').notNull(),
  deviceType: text('device_type').notNull(),
  backedUp: boolean('backed_up').notNull(),
  transports: text('transports'),
  aaguid: text('aaguid'),
  createdAt: time('created_at').defaultNow(),
  lastUsedAt: time('last_used_at'),
}, t => [index('auth_passkeys_user').on(t.userId)]);

/** Authenticator app secrets and backup codes, both sealed by Better Auth's two-factor plugin. */
export const twoFactors = pgTable('auth_two_factors', {
  id: text('id').primaryKey(),
  secret: text('secret').notNull(),
  backupCodes: text('backup_codes').notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  verified: boolean('verified').default(true),
  failedVerificationCount: integer('failed_verification_count').default(0),
  lockedUntil: time('locked_until'),
}, t => [index('auth_two_factors_user').on(t.userId), index('auth_two_factors_secret').on(t.secret)]);

export const authAccounts = pgTable('auth_accounts', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: time('access_token_expires_at'),
  refreshTokenExpiresAt: time('refresh_token_expires_at'),
  scope: text('scope'),
  password: text('password'),
  createdAt: created(),
  updatedAt: updated(),
}, t => [unique().on(t.providerId, t.accountId), index('auth_accounts_user').on(t.userId)]);

export const verifications = pgTable('auth_verifications', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: time('expires_at').notNull(),
  createdAt: created(),
  updatedAt: updated(),
}, t => [index('auth_verifications_lookup').on(t.identifier)]);

export const authRateLimits = pgTable('auth_rate_limits', {
  id: text('id').primaryKey(),
  key: text('key').notNull().unique(),
  count: integer('count').notNull(),
  lastRequest: bigint('last_request_ms', { mode: 'number' }).notNull(),
});

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  status: text('status', { enum: ['active', 'suspended', 'deleted'] }).default('active').notNull(),
  createdBy: text('created_by').notNull().references(() => users.id),
  createdAt: created(),
  updatedAt: updated(),
}, t => [check('organization_status', sql`${t.status} in ('active','suspended','deleted')`)]);

export const organizationMemberships = pgTable('organization_memberships', {
  userId: text('user_id').primaryKey().references(() => users.id),
  organizationId: uuid('organization_id').notNull().references(() => organizations.id),
  role: text('role', { enum: ['admin', 'member'] }).notNull(),
  createdAt: created(),
}, t => [
  unique().on(t.userId, t.organizationId),
  check('organization_role', sql`${t.role} in ('admin','member')`),
  index('organization_members_org_role').on(t.organizationId, t.role),
]);

export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull().references(() => organizations.id),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  timezone: text('timezone').notNull(),
  image: text('image'),
  status: text('status', { enum: ['active', 'archived', 'trashed'] }).default('active').notNull(),
  requiresApproval: boolean('requires_approval').default(true).notNull(),
  createdBy: text('created_by').notNull().references(() => users.id),
  createdAt: created(),
  updatedAt: updated(),
  archivedAt: time('archived_at'),
  trashedAt: time('trashed_at'),
}, t => [
  unique().on(t.id, t.organizationId), unique().on(t.organizationId, t.slug),
  check('workspace_status', sql`${t.status} in ('active','archived','trashed')`),
  index('workspaces_org_status').on(t.organizationId, t.status),
]);

export const workspaceTransfers = pgTable('workspace_transfers', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull(),
  fromOrganizationId: uuid('from_organization_id').notNull().references(() => organizations.id),
  toOrganizationId: uuid('to_organization_id').notNull().references(() => organizations.id),
  senderId: text('sender_id').notNull().references(() => users.id),
  recipientId: text('recipient_id').notNull().references(() => users.id),
  status: text('status', { enum: ['pending', 'accepted', 'rejected', 'canceled', 'expired'] }).notNull().default('pending'),
  createdAt: created(),
  expiresAt: time('expires_at').notNull(),
  finishedAt: time('finished_at'),
}, t => [
  check('workspace_transfer_state', sql`${t.status} in ('pending','accepted','rejected','canceled','expired')`),
  check('workspace_transfer_distinct_org', sql`${t.fromOrganizationId} <> ${t.toOrganizationId}`),
  uniqueIndex('workspace_transfer_open').on(t.workspaceId).where(sql`${t.status} = 'pending'`),
  index('workspace_transfer_recipient').on(t.toOrganizationId, t.recipientId, t.createdAt),
]);

export const workspaceDeletions = pgTable('workspace_deletions', {
  workspaceId: uuid('workspace_id').primaryKey(),
  organizationId: uuid('organization_id').notNull().references(() => organizations.id),
  purgedAt: time('purged_at').notNull(),
});

export const workspaceMemberships = pgTable('workspace_memberships', {
  userId: text('user_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  role: text('role', { enum: ['supervisor', 'editor', 'viewer'] }).notNull(),
  accountScope: uuid('account_scope').array(),
  canSelfApprove: boolean('can_self_approve').default(false).notNull(),
  createdAt: created(),
}, t => [
  unique().on(t.workspaceId, t.userId),
  foreignKey({ columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  foreignKey({ columns: [t.userId, t.organizationId], foreignColumns: [organizationMemberships.userId, organizationMemberships.organizationId] }).onDelete('cascade'),
  check('workspace_role', sql`${t.role} in ('supervisor','editor','viewer')`),
  check('workspace_editor_auto_approve', sql`not ${t.canSelfApprove} or ${t.role} = 'editor'`),
]);

export const maintenanceTokens = pgTable('maintenance_tokens', {
  hash: text('hash').primaryKey(),
  purpose: text('purpose', { enum: ['bootstrap', 'reset'] }).notNull(),
  userId: text('user_id').references(() => users.id),
  createdAt: created(),
  expiresAt: time('expires_at').notNull(),
  consumedAt: time('consumed_at'),
}, t => [check('maintenance_token_purpose', sql`(${t.purpose} = 'bootstrap' and ${t.userId} is null) or (${t.purpose} = 'reset' and ${t.userId} is not null)`)]);

export const invitations = pgTable('organization_invitations', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  email: text('email').notNull(),
  /** The name the inviter typed, offered when the person sets up their profile. */
  name: text('name'),
  role: text('role', { enum: ['supervisor', 'editor', 'viewer'] }).notNull(),
  accountScope: uuid('account_scope').array(),
  canSelfApprove: boolean('can_self_approve').default(false).notNull(),
  hash: text('hash').notNull().unique(),
  createdBy: text('created_by').notNull(),
  createdAt: created(),
  expiresAt: time('expires_at').notNull(),
  revokedAt: time('revoked_at'),
  acceptedAt: time('accepted_at'),
}, t => [
  foreignKey({ columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  foreignKey({ columns: [t.createdBy, t.organizationId], foreignColumns: [organizationMemberships.userId, organizationMemberships.organizationId] }),
  check('invitation_role', sql`${t.role} in ('supervisor','editor','viewer')`),
]);

export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').references(() => organizations.id),
  actorId: text('actor_id'),
  credentialId: uuid('credential_id'),
  action: text('action').notNull(),
  subjectId: text('subject_id'),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: created(),
}, t => [index('audit_logs_org_time').on(t.organizationId, t.createdAt)]);

export const emailDeliveries = pgTable('email_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  recipient: text('recipient').notNull(),
  template: text('template').notNull(),
  encrypted: text('encrypted').notNull(),
  status: text('status', { enum: ['pending', 'sending', 'sent', 'failed'] }).default('pending').notNull(),
  attempts: integer('attempts').default(0).notNull(),
  availableAt: time('available_at').defaultNow().notNull(),
  lease: uuid('lease'),
  expiresAt: time('expires_at').notNull(),
  createdAt: created(),
}, t => [index('email_pending').on(t.status, t.availableAt)]);

export const requestRateLimits = pgTable('request_rate_limits', {
  key: text('key').primaryKey(),
  hits: integer('hits').notNull(),
  expiresAt: time('expires_at').notNull(),
}, t => [index('request_rate_limits_expiry').on(t.expiresAt)]);

export const encryptionState = pgTable('encryption_state', {
  id: integer('id').primaryKey(),
  checkValue: text('check_value').notNull(),
}, t => [check('encryption_state_singleton', sql`${t.id} = 1`)]);

export const posts = pgTable('posts', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  createdBy: text('created_by').notNull().references(() => users.id),
  body: text('body').default('').notNull(),
  status: text('status', { enum: postStates }).default('draft').notNull(),
  scheduledAt: time('scheduled_at'),
  submittedBy: text('submitted_by').references(() => users.id),
  submittedCredentialId: uuid('submitted_credential_id'),
  submittedFamilyId: uuid('submitted_family_id'),
  reviewedBy: text('reviewed_by').references(() => users.id),
  immediate: boolean('immediate').default(false).notNull(),
  plannedAt: time('planned_at'),
  campaignId: uuid('campaign_id').references((): AnyPgColumn => campaigns.id, { onDelete: 'set null' }),
  revision: integer('revision').default(1).notNull(),
  createdAt: created(),
  updatedAt: updated(),
}, t => [
  foreignKey({ name: 'posts_workspace_org_fk', columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  unique().on(t.id, t.workspaceId, t.organizationId),
  check('posts_revision_positive', sql`${t.revision} > 0`),
  index('posts_workspace_status_updated').on(t.workspaceId, t.status, t.updatedAt),
  index('posts_workspace_schedule').on(t.workspaceId, t.scheduledAt),
  check('posts_status', sql`${t.status} in ('draft','pending_approval','scheduled','publishing','published','partially_published','failed','canceled','outcome_unknown')`),
]);

export const mediaAssets = pgTable('media_assets', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  storageOrganizationId: uuid('storage_organization_id'),
  createdBy: text('created_by').notNull().references(() => users.id),
  filename: text('filename').notNull(),
  mimeType: text('mime_type').notNull(),
  size: integer('size_bytes').notNull(),
  sha256: text('sha256').notNull(),
  status: text('status', { enum: ['pending', 'uploaded', 'ready'] }).default('pending').notNull(),
  createdAt: created(),
  expiresAt: time('expires_at').notNull(),
}, t => [
  foreignKey({ name: 'media_workspace_org_fk', columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  unique().on(t.id, t.workspaceId, t.organizationId),
  check('media_size_range', sql`${t.size} between 1 and 26214400`),
  check('media_hash_format', sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
  index('media_upload_expiry').on(t.status, t.expiresAt),
]);

export const postMedia = pgTable('post_media', {
  postId: uuid('post_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  mediaId: uuid('media_id').notNull(),
  position: integer('position').notNull(),
  altText: text('alt_text'),
}, t => [
  unique().on(t.postId, t.mediaId), unique().on(t.postId, t.position),
  foreignKey({ name: 'post_media_post_org_fk', columns: [t.postId, t.workspaceId, t.organizationId], foreignColumns: [posts.id, posts.workspaceId, posts.organizationId] }).onDelete('cascade'),
  foreignKey({ name: 'post_media_asset_org_fk', columns: [t.mediaId, t.workspaceId, t.organizationId], foreignColumns: [mediaAssets.id, mediaAssets.workspaceId, mediaAssets.organizationId] }),
  check('post_media_alt_text_length', sql`char_length(${t.altText}) between 1 and 1000`),
]);

export const mediaVariants = pgTable('media_variants', {
  assetId: uuid('asset_id').notNull().references(() => mediaAssets.id, { onDelete: 'cascade' }),
  specification: text('specification').notNull(),
  key: text('object_key').notNull(),
  mimeType: text('mime_type').notNull(),
  size: integer('size_bytes'),
  createdAt: created(),
}, t => [
  unique().on(t.assetId, t.specification),
  check('variant_size', sql`${t.size} is null or ${t.size} between 1 and 26214400`),
  check('variant_key', sql`${t.key} ~ '^[0-9a-f]{64}$'`),
]);

export const idempotencyRequests = pgTable('api_idempotency_requests', {
  organizationId: uuid('organization_id').notNull(),
  userId: text('user_id').notNull(),
  operation: text('operation').notNull(),
  key: text('key').notNull(),
  fingerprint: text('fingerprint').notNull(),
  response: jsonb('response'),
  createdAt: created(),
}, t => [
  unique().on(t.organizationId, t.userId, t.operation, t.key),
  foreignKey({ name: 'idempotency_member_org_fk', columns: [t.userId, t.organizationId], foreignColumns: [organizationMemberships.userId, organizationMemberships.organizationId] }).onDelete('cascade'),
  index('idempotency_created').on(t.createdAt),
]);

export const socialAccounts = pgTable('social_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  provider: text('provider').notNull(),
  externalId: text('external_id').notNull(),
  label: text('label').notNull(),
  username: text('username'),
  status: text('status', { enum: ['connected', 'reauthorization_required', 'disconnected'] }).default('connected').notNull(),
  scopes: text('scopes').array().notNull(),
  credentials: text('credentials'),
  inboxEnabled: boolean('inbox_enabled').default(false).notNull(),
  generation: integer('generation').default(1).notNull(),
  refreshClaim: uuid('refresh_claim'),
  refreshUntil: time('refresh_until'),
  /** When follower and post metrics were last requested, so the collector visits each account a few times a day. */
  metricsCheckedAt: time('metrics_checked_at'),
  createdAt: created(),
  updatedAt: updated(),
}, t => [
  foreignKey({ name: 'social_account_workspace_org_fk', columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  unique().on(t.id, t.workspaceId, t.organizationId),
  unique().on(t.workspaceId, t.provider, t.externalId),
  check('social_account_state', sql`${t.status} in ('connected','reauthorization_required','disconnected')`),
  check('social_account_credentials', sql`${t.status} != 'connected' or ${t.credentials} is not null`),
]);

/** A small copy of each account's profile picture. Kept apart because social_accounts is read whole while publishing. */
export const socialAccountAvatars = pgTable('social_account_avatars', {
  accountId: uuid('account_id').primaryKey().references(() => socialAccounts.id, { onDelete: 'cascade' }),
  image: text('image').notNull(),
  updatedAt: updated(),
}, t => [
  // 300 KB in base64 plus the data URL prefix.
  check('social_account_avatar_size', sql`char_length(${t.image}) <= 410000`),
]);

export const socialOAuthAttempts = pgTable('social_oauth_attempts', {
  digest: text('digest').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  userId: text('user_id').notNull(),
  provider: text('provider').notNull(),
  verifier: text('verifier').notNull(),
  chat: jsonb('chat').$type<{ accountId: string; externalId: string; generation: number; period: string; consent: string }>(),
  expiresAt: time('expires_at').notNull(),
  createdAt: created(),
}, t => [
  foreignKey({ name: 'social_oauth_workspace_org_fk', columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  foreignKey({ name: 'social_oauth_member_org_fk', columns: [t.userId, t.organizationId], foreignColumns: [organizationMemberships.userId, organizationMemberships.organizationId] }).onDelete('cascade'),
  index('social_oauth_expires').on(t.expiresAt),
]);

const xScope = () => ({
  accountId: uuid('account_id').notNull(), workspaceId: uuid('workspace_id').notNull(), organizationId: uuid('organization_id').notNull(),
});
const xAccountKey = (name: string, t: { accountId: AnyPgColumn; workspaceId: AnyPgColumn; organizationId: AnyPgColumn }) =>
  foreignKey({ name, columns: [t.accountId, t.workspaceId, t.organizationId],
    foreignColumns: [socialAccounts.id, socialAccounts.workspaceId, socialAccounts.organizationId] }).onDelete('cascade');

export const xChatAccess = pgTable('x_chat_access', {
  ...xScope(), period: uuid('period').defaultRandom().notNull(), since: time('since').defaultNow().notNull(),
  state: text('state', { enum: ['pending', 'active', 'paused', 'off'] }).notNull(),
  consent: text('consent').notNull(), actor: text('actor').notNull(), cost: integer('cost').notNull(),
  application: text('application').notNull(), updatedAt: updated(),
}, t => [unique().on(t.accountId), xAccountKey('x_chat_account_fk', t), index('x_chat_org').on(t.organizationId, t.state)]);

export const xSubscriptions = pgTable('x_subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(), application: text('application').notNull(), externalId: text('external_id').notNull(),
  webhook: text('webhook').notNull(), event: text('event').notNull(), tag: uuid('tag').defaultRandom().notNull().unique(),
  remoteId: text('remote_id'), desired: boolean('desired').default(true).notNull(),
  lease: uuid('lease'), leaseUntil: time('lease_until'),
  observed: text('observed', { enum: ['unknown', 'present', 'absent', 'error'] }).default('unknown').notNull(),
  version: integer('version').default(1).notNull(), attempts: integer('attempts').default(0).notNull(),
  dueAt: time('due_at').defaultNow().notNull(), pendingAt: time('pending_at').defaultNow(), expiresAt: time('expires_at'),
  cleanup: text('cleanup'), updatedAt: updated(),
}, t => [unique().on(t.application, t.externalId, t.event, t.webhook), index('x_sub_due').on(t.dueAt)]);

export const xReferences = pgTable('x_subscription_refs', {
  ...xScope(), subscriptionId: uuid('subscription_id').notNull().references(() => xSubscriptions.id, { onDelete: 'cascade' }),
  period: uuid('period'), since: time('since').defaultNow().notNull(),
}, t => [unique().on(t.subscriptionId, t.accountId), xAccountKey('x_ref_account_fk', t)]);

// A private inbox is intentionally not an inbox_threads projection: no searchable preview, AI, exports or agent messages.
export const xChatItems = pgTable('x_chat_items', {
  id: uuid('id').primaryKey().defaultRandom(), ...xScope(), period: uuid('period').notNull(), externalId: text('external_id').notNull(),
  conversation: text('conversation').notNull(), sequence: text('sequence'), messageId: text('message_id'),
  direction: text('direction', { enum: ['inbound', 'outbound'] }).notNull(), request: boolean('request').default(false).notNull(),
  accepted: boolean('accepted').default(false).notNull(), encrypted: text('encrypted').notNull(),
  acceptance: text('acceptance', { enum: ['accepting','needs_keys','installing','unknown'] }),
  tag: uuid('tag'), claim: uuid('claim'), targets: text('targets').array(),
  status: text('status', { enum: ['pending', 'received', 'sending', 'sent', 'uncertain', 'failed', 'change'] }).notNull(),
  attempts: integer('attempts').default(0).notNull(), dueAt: time('due_at').defaultNow().notNull(),
  createdAt: created(), expiresAt: time('expires_at').notNull(),
}, t => [xAccountKey('x_item_account_fk', t), unique().on(t.accountId, t.sequence), unique().on(t.accountId, t.messageId, t.direction),
  index('x_item_queue').on(t.status, t.dueAt), index('x_item_expiry').on(t.expiresAt)]);

export const xOperations = pgTable('x_chat_operations', {
  id: uuid('id').primaryKey().defaultRandom(), organizationId: uuid('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  externalId: text('external_id').notNull(), operation: text('operation').notNull(), messageId: text('message_id').notNull(), createdAt: created(),
  workspaceId: uuid('workspace_id'), accountId: uuid('account_id'), period: uuid('period'), actor: text('actor'),
  requestDigest: text('request_digest'), echoDigest: text('echo_digest'), tag: uuid('tag'), application: text('application'),
  status: text('status', { enum: ['preparing','sending','sent','failed','uncertain'] }),
}, t => [unique().on(t.organizationId, t.externalId, t.operation, t.messageId),
  uniqueIndex('x_send_request').on(t.organizationId, t.messageId).where(sql`${t.operation} = 'x_send'`),
  index('x_send_echo').on(t.tag, t.echoDigest), index('x_send_pending').on(t.accountId, t.status)]);

export const blueskyAuthorizations = pgTable('bluesky_authorizations', {
  digest: text('digest').primaryKey(),
  flowId: uuid('flow_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  userId: text('user_id').notNull().references(() => users.id),
  secretState: text('secret_state').notNull(),
  expiresAt: time('expires_at').notNull(),
  claimedAt: time('claimed_at'),
}, t => [
  foreignKey({ name: 'bluesky_authorization_workspace_org_fk', columns: [t.workspaceId, t.organizationId],
    foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  index('bluesky_authorization_expiry').on(t.expiresAt),
]);

export const socialDiscovery = pgTable('social_discovery', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  userId: text('user_id').notNull().references(() => users.id),
  provider: text('provider').notNull(),
  encrypted: text('encrypted').notNull(),
  expiresAt: time('expires_at').notNull(),
}, t => [
  foreignKey({ name: 'social_discovery_workspace_org_fk', columns: [t.workspaceId, t.organizationId],
    foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  index('social_discovery_expiry').on(t.expiresAt),
]);

export const blueskySessions = pgTable('bluesky_sessions', {
  id: uuid('id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  did: text('did').notNull(),
  encrypted: text('encrypted').notNull(),
  attachedAt: time('attached_at'),
  createdAt: created(),
}, t => [
  foreignKey({ name: 'bluesky_session_workspace_org_fk', columns: [t.workspaceId, t.organizationId],
    foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  index('bluesky_session_workspace_did').on(t.workspaceId, t.did),
]);

export const postTargets = pgTable('post_targets', {
  id: uuid('id').primaryKey().defaultRandom(),
  postId: uuid('post_id').notNull(),
  accountId: uuid('account_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  accountGeneration: integer('account_generation').notNull(),
  includeMedia: boolean('include_media').default(true).notNull(),
  youtube: jsonb('youtube_options').$type<z.infer<typeof youtubeOptions>>(),
  tiktok: jsonb('tiktok_options').$type<z.infer<typeof tiktokOptions>>(),
  body: text('body').notNull(),
  status: text('status', { enum: targetStates }).notNull(),
  externalId: text('external_id'),
  failure: text('failure'),
  publishedAt: time('published_at'),
  createdAt: created(),
  updatedAt: updated(),
}, t => [
  foreignKey({ name: 'post_target_post_org_fk', columns: [t.postId, t.workspaceId, t.organizationId], foreignColumns: [posts.id, posts.workspaceId, posts.organizationId] }).onDelete('cascade'),
  foreignKey({ name: 'post_target_account_org_fk', columns: [t.accountId, t.workspaceId, t.organizationId], foreignColumns: [socialAccounts.id, socialAccounts.workspaceId, socialAccounts.organizationId] }),
  unique().on(t.id, t.workspaceId, t.organizationId),
  unique().on(t.postId, t.accountId),
  index('post_target_account_status').on(t.accountId, t.status),
  check('post_target_status', sql`${t.status} in ('pending_approval','scheduled','publishing','published','retrying','failed','canceled','outcome_unknown')`),
  check('post_target_published', sql`${t.status} != 'published' or (${t.publishedAt} is not null and ${t.externalId} is not null)`),
]);

export const scheduledJobs = pgTable('scheduled_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  targetId: uuid('target_id').notNull().unique(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  dueAt: time('due_at').notNull(),
  dispatchAfter: time('dispatch_after').defaultNow().notNull(),
  status: text('status', { enum: ['pending', 'running', 'complete', 'canceled'] }).default('pending').notNull(),
  lease: uuid('lease'),
  leaseUntil: time('lease_until'),
  attempts: integer('attempts').default(0).notNull(),
  retryCount: integer('retry_count').default(0).notNull(),
  providerMediaId: text('provider_media_id'),
  createdAt: created(),
}, t => [
  foreignKey({ name: 'publish_job_target_org_fk', columns: [t.targetId, t.workspaceId, t.organizationId], foreignColumns: [postTargets.id, postTargets.workspaceId, postTargets.organizationId] }).onDelete('cascade'),
  index('publish_job_due').on(t.dueAt, t.dispatchAfter).where(sql`${t.status} = 'pending'`),
  index('publish_job_running_lease').on(t.leaseUntil).where(sql`${t.status} = 'running'`),
  check('publish_job_lease', sql`(${t.status} = 'running') = (${t.lease} is not null and ${t.leaseUntil} is not null)`),
  check('publish_job_state', sql`${t.status} in ('pending','running','complete','canceled')`),
]);

export const publishAttempts = pgTable('publish_attempts', {
  id: uuid('id').primaryKey(),
  jobId: uuid('job_id').notNull().references(() => scheduledJobs.id, { onDelete: 'cascade' }),
  sequence: integer('sequence').notNull(),
  status: text('status', { enum: ['started', 'request_sent', 'published', 'failed', 'retry', 'outcome_unknown'] }).notNull(),
  failure: text('failure'),
  startedAt: created(),
  finishedAt: time('finished_at'),
}, t => [unique().on(t.jobId, t.sequence)]);

export const postApprovals = pgTable('post_approvals', {
  id: uuid('id').primaryKey().defaultRandom(),
  postId: uuid('post_id').notNull().references(() => posts.id, { onDelete: 'cascade' }),
  reviewerId: text('reviewer_id').notNull().references(() => users.id),
  credentialId: uuid('credential_id').references(() => accessCredentials.id, { onDelete: 'set null' }),
  decision: text('decision', { enum: ['approve', 'reject', 'request_changes'] }).notNull(),
  note: text('note'),
  createdAt: created(),
}, t => [index('post_approval_post').on(t.postId, t.createdAt)]);

export const outboxEvents = pgTable('outbox_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  type: text('type').notNull(),
  subjectId: uuid('subject_id').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  createdAt: created(),
  deliveredAt: time('delivered_at'),
  realtimeAt: time('realtime_at'),
}, t => [
  foreignKey({ name: 'outbox_workspace_org_fk', columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  index('outbox_org_created').on(t.organizationId, t.createdAt),
  index('outbox_pending').on(t.createdAt).where(sql`${t.deliveredAt} is null`),
  index('outbox_realtime_pending').on(t.createdAt).where(sql`${t.realtimeAt} is null`),
]);

export const accessCredentials = pgTable('access_credentials', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  ownerId: text('owner_id').notNull(),
  kind: text('kind', { enum: ['agent', 'api_key'] }).notNull(),
  name: text('name').notNull(),
  digest: text('digest').unique(),
  clientId: text('client_id'),
  redirectUri: text('redirect_uri'),
  scopes: text('scopes').array().notNull(),
  /** Last four characters of an API key, so people can tell keys apart without Postset keeping the key. */
  hint: text('hint'),
  lastUsedAt: time('last_used_at'),
  revokedAt: time('revoked_at'),
  createdAt: created(),
}, t => [
  unique().on(t.id, t.organizationId),
  unique().on(t.organizationId, t.clientId),
  foreignKey({ name: 'access_credential_owner_org_fk', columns: [t.ownerId, t.organizationId], foreignColumns: [organizationMemberships.userId, organizationMemberships.organizationId] }).onDelete('cascade'),
  check('access_credential_kind', sql`(${t.kind} = 'api_key' and ${t.digest} is not null and ${t.clientId} is null and ${t.redirectUri} is null) or (${t.kind} = 'agent' and ${t.digest} is null and ${t.clientId} is not null and ${t.redirectUri} is not null)`),
]);

export const accessWorkspaceGrants = pgTable('access_workspace_grants', {
  credentialId: uuid('credential_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  role: text('role', { enum: ['viewer', 'editor', 'supervisor'] }).notNull(),
  accountScope: uuid('account_scope').array(),
  canSelfApprove: boolean('can_self_approve').default(false).notNull(),
}, t => [
  unique().on(t.credentialId, t.workspaceId),
  foreignKey({ name: 'access_grant_credential_org_fk', columns: [t.credentialId, t.organizationId], foreignColumns: [accessCredentials.id, accessCredentials.organizationId] }).onDelete('cascade'),
  foreignKey({ name: 'access_grant_workspace_org_fk', columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  check('access_grant_role', sql`${t.role} in ('viewer','editor','supervisor') and (not ${t.canSelfApprove} or ${t.role} = 'editor')`),
]);

export const oauthInteractions = pgTable('oauth_interactions', {
  digest: text('digest').primaryKey(),
  /** Null while a client that published its own metadata waits for an admin to choose its access. */
  credentialId: uuid('credential_id').references(() => accessCredentials.id, { onDelete: 'cascade' }),
  clientId: text('client_id'),
  clientName: text('client_name'),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  state: text('state'),
  scopes: text('scopes').array().notNull(),
  redirectUri: text('redirect_uri').notNull(),
  resource: text('resource').notNull(),
  challenge: text('challenge').notNull(),
  expiresAt: time('expires_at').notNull(),
}, t => [index('oauth_interaction_expiry').on(t.expiresAt)]);

export const oauthCodes = pgTable('oauth_codes', {
  digest: text('digest').primaryKey(),
  credentialId: uuid('credential_id').notNull().references(() => accessCredentials.id, { onDelete: 'cascade' }),
  authorizerId: text('authorizer_id').notNull().references(() => users.id),
  scopes: text('scopes').array().notNull(),
  redirectUri: text('redirect_uri').notNull(),
  resource: text('resource').notNull(),
  challenge: text('challenge').notNull(),
  expiresAt: time('expires_at').notNull(),
}, t => [index('oauth_codes_expiry').on(t.expiresAt)]);

export const oauthFamilies = pgTable('oauth_token_families', {
  id: uuid('id').primaryKey().defaultRandom(),
  credentialId: uuid('credential_id').notNull().references(() => accessCredentials.id, { onDelete: 'cascade' }),
  authorizerId: text('authorizer_id').notNull().references(() => users.id),
  resource: text('resource').notNull(),
  scopes: text('scopes').array().notNull(),
  expiresAt: time('expires_at').notNull(),
  revokedAt: time('revoked_at'),
}, t => [index('oauth_families_credential').on(t.credentialId)]);

export const oauthTokens = pgTable('oauth_tokens', {
  digest: text('digest').primaryKey(),
  familyId: uuid('family_id').notNull().references(() => oauthFamilies.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['access', 'refresh'] }).notNull(),
  expiresAt: time('expires_at').notNull(),
  consumedAt: time('consumed_at'),
}, t => [index('oauth_token_family').on(t.familyId), index('oauth_token_expiry').on(t.expiresAt)]);

export const billingCustomers = pgTable('billing_customers', {
  organizationId: uuid('organization_id').primaryKey().references(() => organizations.id, { onDelete: 'cascade' }),
  stripeCustomerId: text('stripe_customer_id').unique(),
  checkoutId: text('checkout_id'),
  checkoutAt: time('checkout_at'),
  checkoutPlan: text('checkout_plan', { enum: ['starter', 'pro', 'agency'] }),
  checkoutInterval: text('checkout_interval', { enum: ['month', 'year'] }),
  createdAt: created(),
});

export const planPrices = pgTable('plan_prices', {
  plan: text('plan', { enum: ['starter', 'pro', 'agency'] }).notNull(),
  interval: text('interval', { enum: ['month', 'year'] }).notNull(),
  stripePriceId: text('stripe_price_id').notNull().unique(),
  currency: text('currency').notNull(),
  amount: integer('amount').notNull(),
}, t => [
  unique().on(t.plan, t.interval),
  check('billing_price_descriptors', sql`${t.plan} in ('starter','pro','agency') and ${t.interval} in ('month','year') and ${t.currency} = 'usd'`),
]);

export const billingSubscriptions = pgTable('billing_subscriptions', {
  id: text('id').primaryKey(),
  organizationId: uuid('organization_id').notNull().references(() => billingCustomers.organizationId, { onDelete: 'cascade' }),
  stripePriceId: text('stripe_price_id').notNull().references(() => planPrices.stripePriceId),
  status: text('status').notNull(),
  startsAt: time('starts_at').notNull(),
  endsAt: time('ends_at').notNull(),
  trialStart: time('trial_start'),
  trialEnd: time('trial_end'),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').default(false).notNull(),
  updatedAt: updated(),
}, t => [index('billing_subscription_org').on(t.organizationId, t.status, t.endsAt)]);

export const stripeEvents = pgTable('stripe_events', {
  id: text('id').primaryKey(),
  type: text('type').notNull(),
  organizationId: uuid('organization_id').references(() => organizations.id, { onDelete: 'set null' }),
  receivedAt: created(),
});

export const creditBuckets = pgTable('credit_buckets', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  kind: text('kind', { enum: ['trial', 'standard'] }).notNull(),
  granted: integer('granted').notNull(),
  available: integer('available').notNull(),
  startsAt: time('starts_at').notNull(),
  expiresAt: time('expires_at').notNull(),
  createdAt: created(),
}, t => [
  unique().on(t.organizationId, t.key), unique().on(t.id, t.organizationId),
  check('credit_bucket_amount', sql`${t.granted} >= 0 and ${t.available} >= 0 and ${t.available} <= ${t.granted} and ${t.expiresAt} > ${t.startsAt}`),
  index('credit_buckets_expiry').on(t.organizationId, t.expiresAt),
]);

export const creditLedger = pgTable('credit_ledger', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull(),
  bucketId: uuid('bucket_id').notNull(),
  operation: text('operation').notNull(),
  amount: integer('amount').notNull(),
  reason: text('reason').notNull(),
  createdAt: created(),
}, t => [
  foreignKey({ name: 'credit_ledger_org_fk', columns: [t.bucketId, t.organizationId], foreignColumns: [creditBuckets.id, creditBuckets.organizationId] }),
  unique().on(t.organizationId, t.operation),
]);

export const creditReservations = pgTable('credit_reservations', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull().references(() => organizations.id),
  subjectId: uuid('subject_id').notNull(),
  operation: text('operation', { enum: ['publish', 'reply', 'x_receive', 'x_send'] }).notNull(),
  provider: text('provider').notNull(),
  policy: text('policy_version').notNull(),
  cost: integer('cost').notNull(),
  allocations: jsonb('allocations').$type<{ bucketId: string; amount: number }[]>().notNull(),
  status: text('status', { enum: ['reserved', 'captured', 'released'] }).default('reserved').notNull(),
  createdAt: created(),
  settledAt: time('settled_at'),
}, t => [
  check('credit_reservation_cost', sql`${t.cost} between 1 and 10000`),
  check('credit_reservation_state', sql`${t.status} in ('reserved','captured','released') and ${t.operation} in ('publish','reply','x_receive','x_send')`),
  index('credit_reservation_subject').on(t.organizationId, t.subjectId, t.operation),
]);

export const webhookEndpoints = pgTable('webhook_endpoints', {
  id: uuid('id').primaryKey().defaultRandom(),
  organizationId: uuid('organization_id').notNull().references(() => organizations.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id'),
  url: text('url').notNull(),
  events: text('events').array().notNull(),
  encryptedSecret: text('encrypted_secret').notNull(),
  disabledAt: time('disabled_at'),
  createdAt: created(),
}, t => [
  foreignKey({ name: 'webhook_endpoint_workspace_org_fk', columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  index('webhook_endpoint_org').on(t.organizationId),
]);

export const webhookDeliveries = pgTable('webhook_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  endpointId: uuid('endpoint_id').notNull().references(() => webhookEndpoints.id, { onDelete: 'cascade' }),
  eventId: uuid('event_id').notNull().references(() => outboxEvents.id, { onDelete: 'cascade' }),
  status: text('status', { enum: ['pending', 'sending', 'delivered', 'failed'] }).default('pending').notNull(),
  dueAt: time('due_at').defaultNow().notNull(),
  lease: uuid('lease'),
  leaseUntil: time('lease_until'),
  attempts: integer('attempts').default(0).notNull(),
  lastStatus: integer('last_status'),
  createdAt: created(),
}, t => [
  unique().on(t.endpointId, t.eventId),
  index('webhook_delivery_due').on(t.dueAt).where(sql`${t.status} in ('pending','sending')`),
  index('webhook_delivery_endpoint').on(t.endpointId, t.createdAt),
]);

export const webhookAttempts = pgTable('webhook_attempts', {
  id: uuid('id').primaryKey(),
  deliveryId: uuid('delivery_id').notNull().references(() => webhookDeliveries.id, { onDelete: 'cascade' }),
  statusCode: integer('status_code'),
  latency: integer('latency'),
  startedAt: created(),
  finishedAt: time('finished_at'),
}, t => [index('webhook_attempt_delivery').on(t.deliveryId, t.startedAt)]);

export const inboxThreads = pgTable('inbox_threads', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  externalId: text('external_id').notNull(),
  author: text('author').notNull(),
  snippet: text('snippet').notNull(),
  /** Where the conversation started: a comment on one of our posts, a mention, a direct message or a review. */
  kind: text('kind', { enum: ['comment', 'mention', 'message', 'review'] }).default('mention').notNull(),
  /** A triage label set by the team or suggested by the assistant. */
  label: text('label', { enum: ['question', 'lead', 'praise', 'complaint'] }),
  /** The published destination this conversation replies to, when Postset published it. */
  postTargetId: uuid('post_target_id').references(() => postTargets.id, { onDelete: 'set null' }),
  assignedTo: text('assigned_to'),
  /** An authorized agent the conversation is assigned to, instead of a member. */
  assignedAgentId: uuid('assigned_agent_id').references(() => accessCredentials.id, { onDelete: 'set null' }),
  resolvedAt: time('resolved_at'),
  updatedAt: updated(),
  createdAt: created(),
}, t => [
  foreignKey({ name: 'inbox_thread_account_org_fk', columns: [t.accountId, t.workspaceId, t.organizationId], foreignColumns: [socialAccounts.id, socialAccounts.workspaceId, socialAccounts.organizationId] }).onDelete('cascade'),
  foreignKey({ name: 'inbox_thread_assignee_org_fk', columns: [t.assignedTo, t.organizationId], foreignColumns: [organizationMemberships.userId, organizationMemberships.organizationId] }),
  unique().on(t.id, t.accountId, t.workspaceId, t.organizationId),
  unique().on(t.accountId, t.externalId),
  index('inbox_thread_org_updated').on(t.organizationId, t.updatedAt),
  check('inbox_thread_single_assignee', sql`${t.assignedTo} is null or ${t.assignedAgentId} is null`),
]);

export const inboxMessages = pgTable('inbox_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  threadId: uuid('thread_id').notNull(),
  accountId: uuid('account_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  externalId: text('external_id'),
  replyExternalId: text('reply_external_id'),
  direction: text('direction', { enum: ['inbound', 'outbound'] }).notNull(),
  text: text('body').notNull(),
  author: text('author').notNull(),
  createdBy: text('created_by').references(() => users.id),
  credentialId: uuid('credential_id'),
  familyId: uuid('family_id'),
  generation: integer('generation'),
  requestId: uuid('request_id'),
  status: text('status', { enum: ['received', 'pending', 'sending', 'sent', 'failed', 'outcome_unknown'] }).notNull(),
  failure: text('failure'),
  dueAt: time('due_at').defaultNow().notNull(),
  sentAt: time('sent_at'),
  lease: uuid('lease'),
  leaseUntil: time('lease_until'),
  startedSending: boolean('started_sending').default(false).notNull(),
  attempts: integer('attempts').default(0).notNull(),
  createdAt: created(),
}, t => [
  foreignKey({ name: 'inbox_message_thread_org_fk', columns: [t.threadId, t.accountId, t.workspaceId, t.organizationId], foreignColumns: [inboxThreads.id, inboxThreads.accountId, inboxThreads.workspaceId, inboxThreads.organizationId] }).onDelete('cascade'),
  unique().on(t.accountId, t.externalId), unique().on(t.threadId, t.requestId),
  index('inbox_message_thread_time').on(t.threadId, t.createdAt),
  index('inbox_message_due').on(t.dueAt).where(sql`${t.status} in ('pending','sending')`),
]);

/** Reusable answers a workspace keeps for common questions. */
export const savedReplies = pgTable('inbox_saved_replies', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: created(),
}, t => [
  foreignKey({ name: 'saved_reply_workspace_org_fk', columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  index('saved_reply_workspace').on(t.workspaceId),
]);

export const inboxReadMarks = pgTable('inbox_read_marks', {
  threadId: uuid('thread_id').notNull().references(() => inboxThreads.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  readAt: time('read_at').notNull(),
}, t => [unique().on(t.threadId, t.userId)]);

export const inboxSync = pgTable('inbox_sync', {
  accountId: uuid('account_id').primaryKey().references(() => socialAccounts.id, { onDelete: 'cascade' }),
  dueAt: time('due_at').defaultNow().notNull(),
  newest: text('newest_id'),
  pendingNewest: text('pending_newest_id'),
  page: text('page_token'),
  lease: uuid('lease'),
  leaseUntil: time('lease_until'),
  lastSyncAt: time('last_sync_at'),
  failure: text('failure'),
}, t => [index('inbox_sync_due').on(t.dueAt)]);

export type NotificationPreferences = {
  channels: { email: boolean; push: boolean };
  events: Record<string, { inApp: boolean; email: boolean; push: boolean }>;
  quietHours: { enabled: boolean; from: string; to: string; weekends: boolean };
};

export const userPreferences = pgTable('user_preferences', {
  userId: text('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  locale: text('locale').default('en-US').notNull(),
  theme: text('theme', { enum: ['light', 'dark', 'system'] }).default('light').notNull(),
  timezone: text('timezone'),
  weekStartsSunday: boolean('week_starts_sunday').default(false).notNull(),
  hour12: boolean('hour12').default(false).notNull(),
  notifications: jsonb('notifications').$type<NotificationPreferences>(),
  updatedAt: updated(),
}, t => [check('user_preferences_theme', sql`${t.theme} in ('light','dark','system')`)]);

export const campaigns = pgTable('campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull(),
  organizationId: uuid('organization_id').notNull(),
  name: text('name').notNull(),
  color: text('color').notNull(),
  createdBy: text('created_by').notNull().references(() => users.id),
  archivedAt: time('archived_at'),
  createdAt: created(),
}, t => [
  foreignKey({ name: 'campaign_workspace_org_fk', columns: [t.workspaceId, t.organizationId], foreignColumns: [workspaces.id, workspaces.organizationId] }).onDelete('cascade'),
  unique().on(t.workspaceId, t.name),
  check('campaign_color', sql`${t.color} ~ '^#[0-9a-f]{6}$'`),
  index('campaigns_workspace').on(t.workspaceId),
]);

/** Daily cumulative snapshot of a published destination's reach, collected from the provider. */
export const postMetrics = pgTable('post_metrics', {
  targetId: uuid('target_id').notNull().references(() => postTargets.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  day: text('day').notNull(),
  impressions: integer('impressions').notNull(),
  engagements: integer('engagements').notNull(),
  collectedAt: time('collected_at').defaultNow().notNull(),
}, t => [
  unique().on(t.targetId, t.day),
  index('post_metrics_workspace_day').on(t.workspaceId, t.day),
  check('post_metrics_day', sql`${t.day} ~ '^\\d{4}-\\d{2}-\\d{2}$'`),
]);

/** Daily follower count of a connected account. */
export const accountMetrics = pgTable('account_metrics', {
  accountId: uuid('account_id').notNull().references(() => socialAccounts.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  day: text('day').notNull(),
  followers: integer('followers').notNull(),
  collectedAt: time('collected_at').defaultNow().notNull(),
}, t => [
  unique().on(t.accountId, t.day),
  index('account_metrics_workspace_day').on(t.workspaceId, t.day),
  check('account_metrics_day', sql`${t.day} ~ '^\\d{4}-\\d{2}-\\d{2}$'`),
]);

/**
 * One notice for one person. Rows are written only for channels the person keeps on; `push` and `email` are
 * pending-delivery markers that the background worker clears.
 */
export const notifications = pgTable('notifications', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
  event: text('event').notNull(),
  /** Stops the same notice being sent twice, such as one weekly summary per week. */
  key: text('key').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  url: text('url').notNull(),
  inApp: boolean('in_app').default(true).notNull(),
  push: text('push', { enum: ['none', 'pending', 'sent', 'skipped'] }).default('none').notNull(),
  email: text('email', { enum: ['none', 'pending', 'sent'] }).default('none').notNull(),
  createdAt: created(),
  readAt: time('read_at'),
}, t => [
  unique().on(t.userId, t.key),
  index('notifications_user_recent').on(t.userId, t.createdAt),
  index('notifications_push_pending').on(t.push, t.createdAt),
  index('notifications_email_pending').on(t.email, t.createdAt),
  check('notifications_push', sql`${t.push} in ('none','pending','sent','skipped')`),
]);

/** A browser that accepted push notifications. Postset sends an empty push; the browser then reads the notice from the API. */
export const pushSubscriptions = pgTable('push_subscriptions', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  endpoint: text('endpoint').notNull().unique(),
  createdAt: created(),
  lastSuccessAt: time('last_success_at'),
}, t => [index('push_subscriptions_user').on(t.userId)]);
