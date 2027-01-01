import { writeOnce, type Idempotency } from './idempotency.ts';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { publishEvent } from '../publishing/state.ts';
import { capabilityFor, requireScope } from './access.ts';
import type { Capability } from '../contracts/capabilities.ts';
import { publishingAvailability, schedulingCapabilities } from './workspace-capabilities.ts';
import { tokenHash } from '../auth/secrets.ts';
import { accessCredentials, auditLogs, mediaAssets, postApprovals, postMedia, posts, users } from '../database/schema.ts';
import type { draftCreate, draftUpdate } from '../contracts/posts.ts';
import { AppError, listWorkspaces, mutableWorkspace, requireWorkspaceOperation, type Human, type WorkspaceAccess } from './identity.ts';
import { checkCampaign } from './campaigns.ts';

type Attachment = { id: string; filename: string; mimeType: string; size: number; alt: string | null };

const columns = { id: posts.id, workspaceId: posts.workspaceId, body: posts.body, revision: posts.revision, updatedAt: posts.updatedAt, createdBy: posts.createdBy, campaignId: posts.campaignId, plannedAt: posts.plannedAt };

async function attachments(db: Database | DatabaseTransaction, ids: string[]) {
  const groups = new Map<string, Attachment[]>();
  if (!ids.length) return groups;
  const rows = await db.select({
    postId: postMedia.postId, id: mediaAssets.id, filename: mediaAssets.filename, mimeType: mediaAssets.mimeType, size: mediaAssets.size,
    alt: postMedia.altText,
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

async function replaceMedia(tx: DatabaseTransaction, postId: string, workspaceId: string, organizationId: string,
  ids: string[], mediaAlt?: { id: string; alt: string }[]) {
  const current = new Map((await tx.select({ mediaId: postMedia.mediaId, altText: postMedia.altText })
    .from(postMedia).where(eq(postMedia.postId, postId))).map(row => [row.mediaId, row.altText]));
  const mimeTypes = new Map<string, string>();
  if (ids.length) {
    const found = await tx.select({ id: mediaAssets.id, mimeType: mediaAssets.mimeType }).from(mediaAssets).where(and(
      inArray(mediaAssets.id, ids), eq(mediaAssets.status, 'ready'),
      eq(mediaAssets.workspaceId, workspaceId), eq(mediaAssets.organizationId, organizationId),
    ));
    if (found.length !== ids.length) throw new AppError(400, 'One or more attachments are unavailable in this workspace');
    for (const item of found) mimeTypes.set(item.id, item.mimeType);
  }
  const requested = new Map((mediaAlt ?? []).map(item => [item.id, item.alt]));
  if (mediaAlt) {
    const attached = new Set(ids);
    if (mediaAlt.some(item => !attached.has(item.id))) throw new AppError(400, 'Alt text must refer to an attached media item');
  }
  const alts = ids.map(mediaId => {
    const value = requested.has(mediaId) ? requested.get(mediaId)!.trim() : current.get(mediaId) ?? null;
    const alt = value || null;
    if (alt && !mimeTypes.get(mediaId)!.startsWith('image/')) throw new AppError(400, 'Alt text is only available for images');
    return alt;
  });
  await tx.delete(postMedia).where(eq(postMedia.postId, postId));
  if (ids.length) {
    await tx.insert(postMedia).values(ids.map((mediaId, position) => ({
      postId, workspaceId, organizationId, mediaId, position, altText: alts[position],
    })));
  }
}

function discardOperation(human: Human, createdBy: string, agentCreated = false) {
  if (human.delegation) return agentCreated ? 'compose' : 'approve';
  return createdBy === human.id ? 'compose' : 'approve';
}

async function agentCreatedDrafts(db: Database | DatabaseTransaction, human: Human, postIds: string[]) {
  if (!human.delegation || !postIds.length) return new Set<string>();
  const rows = await db.select({ subjectId: auditLogs.subjectId }).from(auditLogs).where(and(
    eq(auditLogs.action, 'draft.created'), eq(auditLogs.credentialId, human.delegation.id), inArray(auditLogs.subjectId, postIds),
  ));
  return new Set(rows.flatMap(row => row.subjectId ? [row.subjectId] : []));
}

export async function listDrafts(db: Database, human: Human, options?: { workspaceId?: string; postId?: string; availability: Capability }) {
  const availability = options?.availability ?? publishingAvailability(true, true);
  requireScope(human, 'posts:read');
  const workspaces = (await listWorkspaces(db, human)).filter(workspace => !options?.workspaceId || workspace.id === options.workspaceId);
  if (!workspaces.length) return [];
  const visible = await db.select(columns).from(posts).where(and(
    inArray(posts.workspaceId, workspaces.map(workspace => workspace.id)), eq(posts.status, 'draft'),
    options?.postId ? eq(posts.id, options.postId) : undefined,
  )).orderBy(desc(posts.updatedAt)).limit(200);
  return draftViews(db, human, workspaces, visible, availability);
}

export async function draftViews(db: Database, human: Human, workspaces: WorkspaceAccess[],
  visible: Pick<typeof posts.$inferSelect, keyof typeof columns>[], availability: Capability) {
  const media = await attachments(db, visible.map(draft => draft.id));
  const [reviews, agentCreated] = await Promise.all([
    visible.length ? db.select({ postId: postApprovals.postId, decision: postApprovals.decision, note: postApprovals.note,
      createdAt: postApprovals.createdAt, reviewer: sql<string>`coalesce(${accessCredentials.name}, ${users.name})` })
      .from(postApprovals)
      .leftJoin(accessCredentials, eq(postApprovals.credentialId, accessCredentials.id))
      .leftJoin(users, eq(postApprovals.reviewerId, users.id))
      .where(inArray(postApprovals.postId, visible.map(draft => draft.id))).orderBy(desc(postApprovals.createdAt)) : [],
    agentCreatedDrafts(db, human, visible.map(draft => draft.id)),
  ]);
  return visible.map(({ id, workspaceId, body, revision, updatedAt, createdBy, campaignId, plannedAt }) => {
    const workspace = workspaces.find(space => space.id === workspaceId)!;
    return {
      id, workspaceId, body, revision, updatedAt, createdBy, campaignId, plannedAt,
      media: media.get(id) ?? [], review: reviews.find(review => review.postId === id) ?? null,
      capabilities: {
        edit: capabilityFor(() => { requireScope(human, 'posts:write'); requireWorkspaceOperation(workspace, 'compose'); }),
        delete: capabilityFor(() => {
          requireScope(human, 'posts:write');
          requireWorkspaceOperation(workspace, discardOperation(human, createdBy, agentCreated.has(id)));
        }),
        ...schedulingCapabilities(human, workspace, availability),
      },
    };
  });
}

export async function createDraft(db: Database, human: Human, input: z.infer<typeof draftCreate>, idempotency?: Idempotency) {
  requireScope(human, 'posts:write');
  return db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, input.workspaceId, 'compose');
    // Keep the original operation namespace so existing draft retries still resolve.
    const legacyFingerprint = idempotency ? await tokenHash(JSON.stringify(input)) : undefined;
    return writeOnce(tx, human, workspace.organizationId, 'draft.create', idempotency, async () => {
      const [post] = await tx.insert(posts).values({
        body: input.body, workspaceId: input.workspaceId, organizationId: workspace.organizationId, createdBy: human.id,
        campaignId: await checkCampaign(tx, workspace.id, input.campaignId), plannedAt: input.plannedAt ? new Date(input.plannedAt) : null,
      }).returning(columns);
      if (human.delegation) await tx.insert(auditLogs).values({
        organizationId: workspace.organizationId, actorId: human.id, credentialId: human.delegation.id,
        action: 'draft.created', subjectId: post.id,
      });
      await replaceMedia(tx, post.id, workspace.id, workspace.organizationId, input.mediaIds, input.mediaAlt);
      await publishEvent(tx, { id: post.id, workspaceId: workspace.id, organizationId: workspace.organizationId }, 'post.created');
      const result = { ...post, updatedAt: post.updatedAt.toISOString(), media: (await attachments(tx, [post.id])).get(post.id) ?? [] };
      return result;
    }, { legacyFingerprint });
  });
}

export async function updateDraft(db: Database, human: Human, postId: string, input: z.infer<typeof draftUpdate>, idempotency?: Idempotency, workspaceId?: string) {
  requireScope(human, 'posts:write');
  return db.transaction(async tx => {
    const [entry] = await tx.select({ workspaceId: posts.workspaceId, status: posts.status }).from(posts).where(eq(posts.id, postId));
    if (!entry || (workspaceId && entry.workspaceId !== workspaceId) || (!idempotency && entry.status !== 'draft')) {
      throw new AppError(404, 'Draft not found', 'not_found');
    }
    const workspace = await mutableWorkspace(tx, human, entry.workspaceId, 'compose');
    return writeOnce(tx, human, workspace.organizationId, `POST /api/v1/drafts/${postId.toLowerCase()}`, idempotency, async () => {
      if (entry.status !== 'draft') throw new AppError(404, 'Draft not found');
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
      if (input.mediaIds !== undefined || input.mediaAlt !== undefined) {
        const ids = input.mediaIds ?? (await tx.select({ mediaId: postMedia.mediaId }).from(postMedia)
          .where(eq(postMedia.postId, post.id)).orderBy(postMedia.position)).map(row => row.mediaId);
        await replaceMedia(tx, post.id, workspace.id, workspace.organizationId, ids, input.mediaAlt);
      }
      await publishEvent(tx, { id: post.id, workspaceId: workspace.id, organizationId: workspace.organizationId }, 'post.updated');
      return { ...post, media: (await attachments(tx, [post.id])).get(post.id) ?? [] };
    });
  });
}

/** Discards a draft. Authors may discard their own drafts; Supervisors and Admins may discard any. */
export async function deleteDraft(db: Database, human: Human, postId: string) {
  requireScope(human, 'posts:write');
  return db.transaction(async tx => {
    const [entry] = await tx.select({ workspaceId: posts.workspaceId, createdBy: posts.createdBy }).from(posts).where(and(eq(posts.id, postId), eq(posts.status, 'draft')));
    if (!entry) throw new AppError(404, 'Draft not found');
    const agentCreated = human.delegation ? (await agentCreatedDrafts(tx, human, [postId])).has(postId) : false;
    const workspace = await mutableWorkspace(tx, human, entry.workspaceId, discardOperation(human, entry.createdBy, agentCreated));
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
