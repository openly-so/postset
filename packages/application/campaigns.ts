import { and, asc, count, eq, isNull, ne } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { campaigns, posts } from '../database/schema.ts';
import { requireScope } from './access.ts';
import { AppError, mutableWorkspace, workspaceAccess, type Human } from './identity.ts';

export const campaignColors = ['#ff4d2e', '#2563eb', '#0f172a', '#16a34a', '#9333ea', '#f59e0b', '#db2777', '#0891b2'] as const;
export const campaignInput = z.object({
  name: z.string().trim().min(1).max(60),
  color: z.string().regex(/^#[0-9a-f]{6}$/).optional(),
});

export async function listCampaigns(db: Database, human: Human, workspaceId: string) {
  requireScope(human, 'posts:read');
  const space = await workspaceAccess(db, human, workspaceId);
  const rows = await db.select({ id: campaigns.id, name: campaigns.name, color: campaigns.color, posts: count(posts.id) })
    .from(campaigns).leftJoin(posts, and(eq(posts.campaignId, campaigns.id), ne(posts.status, 'canceled')))
    .where(and(eq(campaigns.workspaceId, space.id), eq(campaigns.organizationId, space.organizationId), isNull(campaigns.archivedAt)))
    .groupBy(campaigns.id).orderBy(asc(campaigns.createdAt));
  return rows;
}

export async function createCampaign(db: Database, human: Human, workspaceId: string, input: z.infer<typeof campaignInput>) {
  requireScope(human, 'posts:write');
  return db.transaction(async tx => {
    const space = await mutableWorkspace(tx, human, workspaceId, 'compose');
    const [{ total }] = await tx.select({ total: count() }).from(campaigns).where(eq(campaigns.workspaceId, space.id));
    const [created] = await tx.insert(campaigns).values({
      workspaceId: space.id, organizationId: space.organizationId, name: input.name, createdBy: human.id,
      color: input.color ?? campaignColors[total % campaignColors.length],
    }).onConflictDoNothing().returning({ id: campaigns.id, name: campaigns.name, color: campaigns.color });
    if (!created) throw new AppError(409, 'A campaign with this name already exists.');
    return { ...created, posts: 0 };
  });
}

/** Confirms a campaign belongs to the workspace before a post is attached to it. */
export async function checkCampaign(tx: DatabaseTransaction, workspaceId: string, campaignId: string | null | undefined) {
  if (!campaignId) return null;
  const [found] = await tx.select({ id: campaigns.id }).from(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.workspaceId, workspaceId), isNull(campaigns.archivedAt)));
  if (!found) throw new AppError(400, 'Choose a campaign from this workspace.');
  return found.id;
}
