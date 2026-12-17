import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { publishEvent } from '../publishing/state.ts';
import { requireScope } from './access.ts';
import { tokenHash } from '../auth/secrets.ts';
import { auditLogs, idempotencyRequests, mediaAssets, postApprovals, postMedia, posts, users } from '../database/schema.ts';
import type { draftCreate, draftUpdate } from '../contracts/posts.ts';
import { AppError, listWorkspaces, mutableWorkspace, type Human } from './identity.ts';
import { checkCampaign } from './campaigns.ts';

type Attachment = { id: string; filename: string; mimeType: string };

const columns = { id: posts.id, workspaceId: posts.workspaceId, body: posts.body, revision: posts.revision, updatedAt: posts.updatedAt, createdBy: posts.createdBy, campaignId: posts.campaignId, plannedAt: posts.plannedAt };

async function attachments(db: Database | DatabaseTransaction, ids: string[]) {
  const groups = new Map<string, Attachment[]>();
  if (!ids.length) return groups;
  const rows = await db.select({
    postId: postMedia.postId, id: mediaAssets.id, filename: mediaAssets.filename, mimeType: mediaAssets.mimeType,
  }).from(postMedia).innerJoin(mediaAssets, and(
    eq(postMedia.mediaId, mediaAssets.id), eq(postMedia.workspaceId, mediaAssets.workspaceId),
    eq(postMedia.organizationId, mediaAssets.organizationId),
  )).where(inArray(postMedia.postId, ids)).orderBy(postMedia.position);
  for (const { postId, ...attachment } of rows) {
    const group = groups.get(postId);
    if (group) group.push(attachment);
    else groups.set(postId, [attachment]);
  }
  return groups;
}

async function replaceMedia(tx: DatabaseTransaction, postId: string, workspaceId: string, organizationId: string, ids: string[]) {
  if (ids.length) {
    const found = await tx.select({ id: mediaAssets.id }).from(mediaAssets).where(and(
      inArray(mediaAssets.id, ids), eq(mediaAssets.status, 'ready'),
      eq(mediaAssets.workspaceId, workspaceId), eq(mediaAssets.organizationId, organizationId),
    ));
    if (found.length !== ids.length) throw new AppError(400, 'One or more attachments are unavailable in this workspace');
  }
  await tx.delete(postMedia).where(eq(postMedia.postId, postId));
  if (ids.length) {
    await tx.insert(postMedia).values(ids.map((mediaId, position) => ({ postId, workspaceId, organizationId, mediaId, position })));
  }
}

export async function listDrafts(db: Database, human: Human) {
  requireScope(human, 'posts:read');
  const workspaces = await listWorkspaces(db, human);
  if (!workspaces.length) return [];
  const visible = await db.select(columns).from(posts).where(and(
    inArray(posts.workspaceId, workspaces.map(workspace => workspace.id)), eq(posts.status, 'draft'),
  )).orderBy(desc(posts.updatedAt)).limit(200);
  const media = await attachments(db, visible.map(draft => draft.id));
  const reviews = visible.length ? await db.select({ postId: postApprovals.postId, decision: postApprovals.decision, note: postApprovals.note,
    createdAt: postApprovals.createdAt, reviewer: users.name }).from(postApprovals).innerJoin(users, eq(postApprovals.reviewerId, users.id))
    .where(inArray(postApprovals.postId, visible.map(draft => draft.id))).orderBy(desc(postApprovals.createdAt)) : [];
  return visible.map(draft => ({ ...draft, media: media.get(draft.id) ?? [], review: reviews.find(review => review.postId === draft.id) ?? null }));
}

export async function createDraft(db: Database, human: Human, input: z.infer<typeof draftCreate>, key?: string) {
  requireScope(human, 'posts:write');
  const operation = 'draft.create';
  const fingerprint = key ? await tokenHash(JSON.stringify(input)) : undefined;
  return db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, input.workspaceId, 'compose');
    const scope = { organizationId: workspace.organizationId, userId: human.id, operation: human.delegation ? `${operation}:${human.delegation.id}` : operation };
    const idempotency = key ? and(
      eq(idempotencyRequests.organizationId, scope.organizationId), eq(idempotencyRequests.userId, scope.userId),
      eq(idempotencyRequests.operation, scope.operation), eq(idempotencyRequests.key, key),
    ) : undefined;
    if (key && fingerprint) {
      const [claim] = await tx.insert(idempotencyRequests).values({ ...scope, key, fingerprint })
        .onConflictDoNothing().returning({ key: idempotencyRequests.key });
      if (!claim) {
        const [prior] = await tx.select().from(idempotencyRequests).where(idempotency);
        if (!prior || prior.fingerprint !== fingerprint) throw new AppError(409, 'This idempotency key was already used with a different request', 'idempotency_conflict');
        if (!prior.response) throw new AppError(409, 'This request is already in progress', 'idempotency_conflict');
        return prior.response;
      }
    }
    const [post] = await tx.insert(posts).values({
      body: input.body, workspaceId: input.workspaceId, organizationId: workspace.organizationId, createdBy: human.id,
      campaignId: await checkCampaign(tx, workspace.id, input.campaignId), plannedAt: input.plannedAt ? new Date(input.plannedAt) : null,
    }).returning(columns);
    if (human.delegation) await tx.insert(auditLogs).values({
      organizationId: workspace.organizationId, actorId: human.id, credentialId: human.delegation.id,
      action: 'draft.created', subjectId: post.id,
    });
    await replaceMedia(tx, post.id, workspace.id, workspace.organizationId, input.mediaIds);
    await publishEvent(tx, { id: post.id, workspaceId: workspace.id, organizationId: workspace.organizationId }, 'post.created');
    const result = { ...post, updatedAt: post.updatedAt.toISOString(), media: (await attachments(tx, [post.id])).get(post.id) ?? [] };
    if (idempotency) await tx.update(idempotencyRequests).set({ response: result }).where(idempotency);
    return result;
  });
}

export async function updateDraft(db: Database, human: Human, postId: string, input: z.infer<typeof draftUpdate>) {
  requireScope(human, 'posts:write');
  return db.transaction(async tx => {
    const [entry] = await tx.select({ workspaceId: posts.workspaceId }).from(posts).where(and(eq(posts.id, postId), eq(posts.status, 'draft')));
    if (!entry) throw new AppError(404, 'Draft not found');
    const workspace = await mutableWorkspace(tx, human, entry.workspaceId, 'compose');
    const [post] = await tx.update(posts).set({
      body: input.body, revision: sql`${posts.revision} + 1`, updatedAt: new Date(),
      ...(input.campaignId !== undefined ? { campaignId: await checkCampaign(tx, workspace.id, input.campaignId) } : {}),
      ...(input.plannedAt !== undefined ? { plannedAt: input.plannedAt ? new Date(input.plannedAt) : null } : {}),
    }).where(and(
      eq(posts.id, postId), eq(posts.workspaceId, workspace.id), eq(posts.organizationId, workspace.organizationId),
      eq(posts.status, 'draft'), eq(posts.revision, input.revision),
    )).returning(columns);
    if (!post) throw new AppError(409, 'This draft changed. Reopen it before saving.', 'revision_conflict');
    if (human.delegation) await tx.insert(auditLogs).values({
      organizationId: workspace.organizationId, actorId: human.id, credentialId: human.delegation.id,
      action: 'draft.updated', subjectId: post.id,
    });
    if (input.mediaIds) await replaceMedia(tx, post.id, workspace.id, workspace.organizationId, input.mediaIds);
    await publishEvent(tx, { id: post.id, workspaceId: workspace.id, organizationId: workspace.organizationId }, 'post.updated');
    return { ...post, media: (await attachments(tx, [post.id])).get(post.id) ?? [] };
  });
}

/** Discards a draft. Authors may discard their own drafts; Supervisors and Admins may discard any. */
export async function deleteDraft(db: Database, human: Human, postId: string) {
  requireScope(human, 'posts:write');
  return db.transaction(async tx => {
    const [entry] = await tx.select({ workspaceId: posts.workspaceId, createdBy: posts.createdBy }).from(posts).where(and(eq(posts.id, postId), eq(posts.status, 'draft')));
    if (!entry) throw new AppError(404, 'Draft not found');
    const workspace = await mutableWorkspace(tx, human, entry.workspaceId, entry.createdBy === human.id ? 'compose' : 'approve');
    const [removed] = await tx.delete(posts).where(and(
      eq(posts.id, postId), eq(posts.workspaceId, workspace.id), eq(posts.organizationId, workspace.organizationId), eq(posts.status, 'draft'),
    )).returning({ id: posts.id });
    if (!removed) throw new AppError(404, 'Draft not found');
    await tx.insert(auditLogs).values({
      organizationId: workspace.organizationId, actorId: human.id, credentialId: human.delegation?.id, action: 'draft.deleted', subjectId: postId,
    });
    await publishEvent(tx, { id: postId, workspaceId: workspace.id, organizationId: workspace.organizationId }, 'post.deleted');
  });
}
