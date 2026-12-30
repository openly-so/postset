import { and, eq, gt, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import * as schema from '../database/schema.ts';
import { entitlement } from '../billing/service.ts';
import { publishEvent, syncPostState } from '../publishing/state.ts';
import type { Storage } from '../storage/index.ts';
import { objectKey } from './media.ts';
import { variantObjectKey } from '../media/normalize.ts';
import { adminFor, AppError, mutableWorkspace, type Human } from './identity.ts';

const { accessWorkspaceGrants, auditLogs, campaigns, inboxMessages, inboxThreads, invitations, mediaAssets, organizationMemberships,
  organizations, outboxEvents, posts, postMedia, postTargets, savedReplies, scheduledJobs, socialAccounts, socialOAuthAttempts, users,
  webhookDeliveries, webhookEndpoints, workspaceDeletions, workspaceMemberships, workspaces, workspaceTransfers } = schema;
const day = 86400000;
const retention = 30 * day;
type Mode = 'self-hosted' | 'cloud';
type Workspace = typeof workspaces.$inferSelect;

async function lockSpace(tx: DatabaseTransaction, workspaceId: string, organizationId: string) {
  const [workspace] = await tx.select().from(workspaces).where(and(eq(workspaces.id, workspaceId),
    eq(workspaces.organizationId, organizationId))).for('update');
  if (!workspace) throw new AppError(404, 'Workspace not found.');
  return workspace;
}

async function ensureCapacity(tx: DatabaseTransaction, organizationId: string, mode: Mode) {
  await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, organizationId)).for('update');
  const { workspaceLimit } = await entitlement(tx, organizationId, mode);
  if (workspaceLimit === null) return;
  const rows = await tx.select({ id: workspaces.id }).from(workspaces).where(and(eq(workspaces.organizationId, organizationId), ne(workspaces.status, 'trashed')));
  if (rows.length >= workspaceLimit) throw new AppError(409, 'The receiving organization has reached its workspace limit.');
}

async function endQueuedWork(tx: DatabaseTransaction, workspace: Workspace, transfer: boolean) {
  const jobs = await tx.update(scheduledJobs).set({ status: 'complete', lease: null, leaseUntil: null })
    .where(and(eq(scheduledJobs.workspaceId, workspace.id), eq(scheduledJobs.status, 'pending')));
  const affected = await tx.update(postTargets).set({ status: transfer ? 'failed' : 'canceled', failure: 'workspace_inactive', updatedAt: new Date() })
    .where(and(eq(postTargets.workspaceId, workspace.id), inArray(postTargets.status, ['scheduled', 'retrying', 'pending_approval'])))
    .returning({ id: postTargets.postId });
  await tx.update(inboxMessages).set({ status: 'failed', failure: 'reply_unavailable' })
    .where(and(eq(inboxMessages.workspaceId, workspace.id), eq(inboxMessages.status, 'pending')));
  for (const id of new Set(affected.map(item => item.id))) await syncPostState(tx, { id, workspaceId: workspace.id, organizationId: workspace.organizationId });
  return jobs;
}

async function removeAccess(tx: DatabaseTransaction, workspace: Workspace) {
  const scope = eq(socialAccounts.workspaceId, workspace.id);
  await tx.update(socialAccounts).set({ status: 'reauthorization_required', credentials: null, scopes: [], inboxEnabled: false,
    refreshClaim: null, refreshUntil: null, generation: sql`${socialAccounts.generation} + 1`, updatedAt: new Date() }).where(scope);
  await tx.delete(socialOAuthAttempts).where(eq(socialOAuthAttempts.workspaceId, workspace.id));
  await tx.delete(schema.socialDiscovery).where(eq(schema.socialDiscovery.workspaceId, workspace.id));
  await tx.delete(schema.blueskyAuthorizations).where(eq(schema.blueskyAuthorizations.workspaceId, workspace.id));
  await tx.delete(schema.blueskySessions).where(eq(schema.blueskySessions.workspaceId, workspace.id));
  await tx.delete(accessWorkspaceGrants).where(eq(accessWorkspaceGrants.workspaceId, workspace.id));
  await tx.delete(invitations).where(eq(invitations.workspaceId, workspace.id));
  await tx.delete(webhookEndpoints).where(eq(webhookEndpoints.workspaceId, workspace.id));
  await tx.delete(schema.inboxReadMarks).where(inArray(schema.inboxReadMarks.threadId,
    tx.select({ id: inboxThreads.id }).from(inboxThreads).where(eq(inboxThreads.workspaceId, workspace.id))));
  await tx.update(inboxThreads).set({ assignedTo: null, assignedAgentId: null }).where(eq(inboxThreads.workspaceId, workspace.id));
}

/**
 * Ends a workspace for good when its organization closes: stops queued work, removes every token and grant, and dates
 * it past the restore window so the next purgeTrash run deletes its rows and stored files.
 */
export async function closeWorkspace(tx: DatabaseTransaction, workspace: Workspace) {
  const now = new Date();
  await tx.update(workspaceTransfers).set({ status: 'canceled', finishedAt: now }).where(and(
    eq(workspaceTransfers.workspaceId, workspace.id), eq(workspaceTransfers.status, 'pending')));
  await tx.update(workspaces).set({ status: 'trashed', trashedAt: new Date(now.getTime() - retention - 60_000), updatedAt: now })
    .where(eq(workspaces.id, workspace.id));
  await endQueuedWork(tx, workspace, false);
  await removeAccess(tx, workspace);
}

export async function listTrash(db: Database, human: Human) {
  const member = await adminFor(db, human);
  const rows = await db.select({ id: workspaces.id, name: workspaces.name, trashedAt: workspaces.trashedAt })
    .from(workspaces).where(and(eq(workspaces.organizationId, member.organizationId), eq(workspaces.status, 'trashed'),
      gt(workspaces.trashedAt, new Date(Date.now() - retention))));
  return rows.map(item => ({ ...item, restoreBefore: new Date(item.trashedAt!.getTime() + retention) }));
}

export async function trashWorkspace(db: Database, human: Human, workspaceId: string, name: string) {
  return db.transaction(async tx => {
    const member = await adminFor(tx, human);
    const workspace = await lockSpace(tx, workspaceId, member.organizationId);
    if (workspace.status === 'trashed') return;
    if (name !== workspace.name) throw new AppError(400, 'Enter the workspace name exactly as shown.');
    const instant = new Date();
    await tx.update(workspaceTransfers).set({ status: 'canceled', finishedAt: instant }).where(and(
      eq(workspaceTransfers.workspaceId, workspace.id), eq(workspaceTransfers.status, 'pending')));
    await tx.update(workspaces).set({ status: 'trashed', trashedAt: instant, updatedAt: instant }).where(eq(workspaces.id, workspace.id));
    await endQueuedWork(tx, workspace, false);
    await removeAccess(tx, workspace);
    await tx.insert(auditLogs).values({ organizationId: member.organizationId, actorId: human.id, action: 'workspace.trashed', subjectId: workspace.id });
    await publishEvent(tx, { id: workspace.id, workspaceId: workspace.id, organizationId: member.organizationId }, 'workspace.trashed');
  });
}

export async function restoreTrash(db: Database, human: Human, workspaceId: string, mode: Mode) {
  return db.transaction(async tx => {
    const member = await adminFor(tx, human);
    await ensureCapacity(tx, member.organizationId, mode);
    const workspace = await lockSpace(tx, workspaceId, member.organizationId);
    const instant = new Date();
    if (workspace.status !== 'trashed' || !workspace.trashedAt || workspace.trashedAt.getTime() + retention <= instant.getTime()) {
      throw new AppError(409, 'The workspace can no longer be restored from trash.');
    }
    await tx.update(workspaces).set({ status: 'archived', trashedAt: null, archivedAt: instant, updatedAt: instant }).where(eq(workspaces.id, workspace.id));
    await tx.insert(auditLogs).values({ organizationId: member.organizationId, actorId: human.id, action: 'workspace.recovered', subjectId: workspace.id });
  });
}

export async function purgeTrash(db: Database, storage: Storage, now = new Date()) {
  const threshold = new Date(now.getTime() - retention);
  const [workspace] = await db.select().from(workspaces).where(and(eq(workspaces.status, 'trashed'), lte(workspaces.trashedAt, threshold)))
    .orderBy(workspaces.trashedAt).limit(1);
  if (!workspace) return false;
  const assets = await db.select().from(mediaAssets).where(eq(mediaAssets.workspaceId, workspace.id));
  const variants = await db.select({ key: schema.mediaVariants.key, asset: mediaAssets }).from(schema.mediaVariants)
    .innerJoin(mediaAssets, eq(mediaAssets.id, schema.mediaVariants.assetId)).where(eq(mediaAssets.workspaceId, workspace.id));
  for (const variant of variants) await storage.delete(variantObjectKey(variant.asset, variant.key));
  for (const asset of assets) await storage.delete(objectKey(asset));
  await db.transaction(async tx => {
    const [current] = await tx.select().from(workspaces).where(and(eq(workspaces.id, workspace.id), eq(workspaces.status, 'trashed'),
      lte(workspaces.trashedAt, threshold))).for('update');
    if (!current) return;
    await tx.delete(postMedia).where(eq(postMedia.workspaceId, current.id));
    await tx.delete(postTargets).where(eq(postTargets.workspaceId, current.id));
    await tx.delete(workspaces).where(eq(workspaces.id, current.id));
    await tx.insert(workspaceDeletions).values({ workspaceId: current.id, organizationId: current.organizationId, purgedAt: now }).onConflictDoNothing();
    await tx.insert(auditLogs).values({ organizationId: current.organizationId, action: 'workspace.purged', subjectId: current.id });
  });
  return true;
}

export async function listTransfers(db: Database, human: Human) {
  const member = await adminFor(db, human);
  return db.select({ id: workspaceTransfers.id, workspaceId: workspaceTransfers.workspaceId, name: workspaces.name,
    fromOrganizationId: workspaceTransfers.fromOrganizationId, toOrganizationId: workspaceTransfers.toOrganizationId,
    expiresAt: workspaceTransfers.expiresAt, status: workspaceTransfers.status })
    .from(workspaceTransfers).innerJoin(workspaces, eq(workspaces.id, workspaceTransfers.workspaceId))
    .where(and(or(eq(workspaceTransfers.fromOrganizationId, member.organizationId), eq(workspaceTransfers.recipientId, human.id)),
      eq(workspaceTransfers.status, 'pending'), gt(workspaceTransfers.expiresAt, new Date())));
}

export async function requestTransfer(db: Database, human: Human, workspaceId: string, email: string) {
  return db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, workspaceId, 'manage');
    if (workspace.status !== 'active') throw new AppError(409, 'Transfer requires an active workspace.');
    const [recipient] = await tx.select({ id: users.id, organizationId: organizations.id }).from(users)
      .innerJoin(organizationMemberships, eq(organizationMemberships.userId, users.id))
      .innerJoin(organizations, eq(organizations.id, organizationMemberships.organizationId))
      .where(and(eq(sql`lower(${users.email})`, email.toLowerCase()), eq(organizationMemberships.role, 'admin'),
        eq(organizations.status, 'active'), ne(organizations.id, workspace.organizationId)));
    if (!recipient) throw new AppError(404, 'No eligible administrator could receive this transfer.');
    const now = new Date();
    await tx.update(workspaceTransfers).set({ status: 'expired', finishedAt: now }).where(and(
      eq(workspaceTransfers.workspaceId, workspaceId), eq(workspaceTransfers.status, 'pending'), lte(workspaceTransfers.expiresAt, now)));
    const [transfer] = await tx.insert(workspaceTransfers).values({ workspaceId, fromOrganizationId: workspace.organizationId,
      toOrganizationId: recipient.organizationId, senderId: human.id, recipientId: recipient.id, expiresAt: new Date(now.getTime() + 7 * day),
    }).onConflictDoNothing().returning({ id: workspaceTransfers.id, expiresAt: workspaceTransfers.expiresAt });
    if (!transfer) throw new AppError(409, 'This workspace already has a pending transfer.');
    await tx.insert(auditLogs).values({ organizationId: workspace.organizationId, actorId: human.id, action: 'workspace.transfer_requested',
      subjectId: workspaceId, data: { transferId: transfer.id, destinationOrganizationId: recipient.organizationId } });
    return transfer;
  });
}

export async function decideTransfer(db: Database, human: Human, transferId: string, decision: 'accept' | 'reject' | 'cancel', mode: Mode) {
  return db.transaction(async tx => {
    const member = await adminFor(tx, human);
    const [visible] = await tx.select().from(workspaceTransfers).where(eq(workspaceTransfers.id, transferId));
    if (!visible || (decision === 'cancel' ? visible.fromOrganizationId !== member.organizationId
      : visible.toOrganizationId !== member.organizationId || visible.recipientId !== human.id)) throw new AppError(404, 'Transfer not found.');
    if (visible.status === 'accepted' && decision === 'accept') return { status: 'accepted' };
    if (visible.status !== 'pending' || visible.expiresAt <= new Date()) throw new AppError(409, 'This transfer is closed.');
    if (decision === 'accept') {
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, member.organizationId)).for('update');
      const [current] = await tx.select({ status: workspaceTransfers.status }).from(workspaceTransfers).where(eq(workspaceTransfers.id, transferId));
      if (current?.status === 'accepted') return { status: 'accepted' };
      await ensureCapacity(tx, member.organizationId, mode);
    }
    const workspace = await lockSpace(tx, visible.workspaceId, visible.fromOrganizationId);
    const [transfer] = await tx.select().from(workspaceTransfers).where(eq(workspaceTransfers.id, transferId)).for('update');
    if (transfer.status !== 'pending' || transfer.expiresAt <= new Date()) throw new AppError(409, 'This transfer is closed.');
    const now = new Date();
    const status = decision === 'accept' ? 'accepted' : decision === 'reject' ? 'rejected' : 'canceled';
    if (decision === 'accept') {
      const [sender] = await tx.select({ id: organizations.id }).from(organizationMemberships)
        .innerJoin(organizations, eq(organizationMemberships.organizationId, organizations.id))
        .where(and(eq(organizationMemberships.userId, transfer.senderId), eq(organizationMemberships.role, 'admin'),
          eq(organizations.id, transfer.fromOrganizationId), eq(organizations.status, 'active')));
      if (!sender || workspace.status !== 'active') throw new AppError(409, 'The source organization must confirm an active workspace.');
      const unsettled = await tx.execute(sql`select (
        exists (select 1 from scheduled_jobs where workspace_id = ${workspace.id} and status = 'running') or
        exists (select 1 from post_targets where workspace_id = ${workspace.id} and status = 'outcome_unknown') or
        exists (select 1 from inbox_messages where workspace_id = ${workspace.id} and status in ('sending','outcome_unknown')) or
        exists (select 1 from x_chat_operations where workspace_id = ${workspace.id} and status in ('preparing','sending','uncertain')) or
        exists (select 1 from webhook_deliveries d join outbox_events e on e.id = d.event_id where e.workspace_id = ${workspace.id} and d.status = 'sending')
      ) as busy`);
      if (unsettled[0]?.busy) throw new AppError(409, 'Wait for ongoing deliveries and reconcile uncertain results before transferring.');
      await endQueuedWork(tx, workspace, true);
      await removeAccess(tx, workspace);
      await tx.delete(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, workspace.id));
      await tx.execute(sql`set constraints all deferred`);
      const scope = workspace.id;
      const destination = transfer.toOrganizationId;
      // The receiving organization never inherits private content or consent.
      await tx.delete(schema.xChatAccess).where(eq(schema.xChatAccess.workspaceId, scope));
      // These two workspace FKs are immediate. Update the parent and both child tables in one statement.
      const moveCampaigns = tx.$with('move_campaigns').as(tx.update(campaigns)
        .set({ organizationId: destination }).where(eq(campaigns.workspaceId, scope)));
      const moveReplies = tx.$with('move_replies').as(tx.update(savedReplies)
        .set({ organizationId: destination }).where(eq(savedReplies.workspaceId, scope)));
      await tx.with(moveCampaigns, moveReplies).update(workspaces).set({ organizationId: destination, status: 'archived', archivedAt: now,
        slug: `workspace-${workspace.id}`, updatedAt: now }).where(eq(workspaces.id, scope));
      await tx.update(mediaAssets).set({ storageOrganizationId: sql`coalesce(${mediaAssets.storageOrganizationId}, ${mediaAssets.organizationId})`,
        organizationId: destination }).where(eq(mediaAssets.workspaceId, scope));
      await tx.update(posts).set({ organizationId: destination }).where(eq(posts.workspaceId, scope));
      await tx.update(postMedia).set({ organizationId: destination }).where(eq(postMedia.workspaceId, scope));
      await tx.update(socialAccounts).set({ organizationId: destination }).where(eq(socialAccounts.workspaceId, scope));
      await tx.update(postTargets).set({ organizationId: destination }).where(eq(postTargets.workspaceId, scope));
      await tx.update(scheduledJobs).set({ organizationId: destination }).where(eq(scheduledJobs.workspaceId, scope));
      await tx.update(inboxThreads).set({ organizationId: destination }).where(eq(inboxThreads.workspaceId, scope));
      await tx.update(inboxMessages).set({ organizationId: destination }).where(eq(inboxMessages.workspaceId, scope));
      await tx.delete(webhookDeliveries).where(inArray(webhookDeliveries.eventId,
        tx.select({ id: outboxEvents.id }).from(outboxEvents).where(eq(outboxEvents.workspaceId, scope))));
      await tx.update(outboxEvents).set({ organizationId: destination, deliveredAt: now, realtimeAt: now }).where(eq(outboxEvents.workspaceId, scope));
      await publishEvent(tx, { id: scope, workspaceId: scope, organizationId: destination }, 'workspace.transferred');
    }
    await tx.update(workspaceTransfers).set({ status, finishedAt: now }).where(and(eq(workspaceTransfers.id, transferId), isNull(workspaceTransfers.finishedAt)));
    await tx.insert(auditLogs).values([transfer.fromOrganizationId, transfer.toOrganizationId].map(organizationId => ({
      organizationId, actorId: human.id, action: `workspace.transfer_${status}`, subjectId: workspace.id, data: { transferId },
    })));
    return { status };
  });
}
