import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { z } from 'zod';
import { AppError, workspaceAccess, type Human } from '../../packages/application/identity.ts';
import { agentActivity } from '../../packages/application/activity.ts';
import { analyticsCsv, workspaceAnalytics, workspacePulse } from '../../packages/application/analytics.ts';
import { campaignInput, createCampaign, listCampaigns } from '../../packages/application/campaigns.ts';
import { getPreferences, preferencesInput, savePreferences, updateWorkspaceSettings, workspaceSettingsInput, workspaceSummary } from '../../packages/application/preferences.ts';
import { decideTransfer, listTransfers, listTrash, requestTransfer, restoreTrash, trashWorkspace } from '../../packages/application/workspace-lifecycle.ts';
import { id } from '../../packages/contracts/identity.ts';
import type { Database } from '../../packages/database/index.ts';
import { accessCredentials, accessWorkspaceGrants, authRateLimits, inboxMessages, inboxThreads, mediaAssets, oauthFamilies, organizationMemberships,
  posts, socialAccounts, workspaceMemberships } from '../../packages/database/schema.ts';

const password = z.string().min(1).max(128);
const grave = z.object({ name: z.string().max(100), password });
const recipient = z.object({ email: z.email(), password });
const choice = z.object({ decision: z.enum(['accept', 'reject', 'cancel']), password });

export function workspaceManagement(app: OpenAPIHono<{ Variables: { human: Human } }>, db: Database, mode: 'self-hosted' | 'cloud',
  input: <T>(context: Context, schema: z.ZodType<T>) => Promise<T>, verify: (headers: Headers, text: string) => Promise<{ status: boolean }>) {
  const uuid = (context: Context) => {
    const parsed = id.safeParse(context.req.param('id'));
    if (!parsed.success) throw new AppError(404, 'Workspace or transfer not found.');
    return parsed.data;
  };
  async function reauthenticate(context: Context, text: string) {
    const now = Date.now();
    const key = 'workspace-password:' + context.get('human').id;
    const [window] = await db.insert(authRateLimits).values({ id: crypto.randomUUID(), key, count: 1, lastRequest: now })
      .onConflictDoUpdate({ target: authRateLimits.key, set: {
        count: sql`case when ${authRateLimits.lastRequest} < ${now - 60000} then 1 else least(7, ${authRateLimits.count} + 1) end`,
        lastRequest: sql`greatest(${authRateLimits.lastRequest}, ${now})`,
      } }).returning({ count: authRateLimits.count });
    if (window.count > 6) throw new AppError(429, 'Too many verification attempts. Try again in one minute.');
    const result = await verify(context.req.raw.headers, text).catch(() => undefined);
    if (!result?.status) throw new AppError(403, 'The password could not be verified.');
    await db.delete(authRateLimits).where(eq(authRateLimits.key, key));
  }
  app.get('/api/v1/workspace-trash', async context => context.json({ workspaces: await listTrash(db, context.get('human')) }));
  app.get('/api/v1/workspace-transfers', async context => context.json({ transfers: await listTransfers(db, context.get('human')) }));
  app.post('/api/v1/workspace-transfers/:id', async context => {
    const values = await input(context, choice);
    await reauthenticate(context, values.password);
    return context.json(await decideTransfer(db, context.get('human'), uuid(context), values.decision, mode));
  });
  app.post('/api/v1/workspaces/:id/trash', async context => {
    const values = await input(context, grave);
    await reauthenticate(context, values.password);
    await trashWorkspace(db, context.get('human'), uuid(context), values.name);
    return context.body(null, 204);
  });
  app.post('/api/v1/workspaces/:id/recover', async context => {
    await restoreTrash(db, context.get('human'), uuid(context), mode);
    return context.body(null, 204);
  });
  app.post('/api/v1/workspaces/:id/transfer', async context => {
    const values = await input(context, recipient);
    await reauthenticate(context, values.password);
    return context.json(await requestTransfer(db, context.get('human'), uuid(context), values.email), 201);
  });
  app.get('/api/v1/workspaces/:id/lifecycle', async context => {
    const space = await workspaceAccess(db, context.get('human'), uuid(context), 'manage');
    const [[publications], [files], [conversations], [members], [grants], accounts] = await Promise.all([
      db.select({ count: sql<number>`count(*)::int` }).from(posts).where(and(eq(posts.workspaceId, space.id), eq(posts.organizationId, space.organizationId))),
      db.select({ count: sql<number>`count(*)::int` }).from(mediaAssets).where(and(eq(mediaAssets.workspaceId, space.id), eq(mediaAssets.organizationId, space.organizationId))),
      db.select({ count: sql<number>`count(*)::int` }).from(inboxThreads).where(and(eq(inboxThreads.workspaceId, space.id), eq(inboxThreads.organizationId, space.organizationId))),
      db.select({ count: sql<number>`count(*)::int` }).from(workspaceMemberships).where(and(eq(workspaceMemberships.workspaceId, space.id), eq(workspaceMemberships.organizationId, space.organizationId))),
      db.select({ count: sql<number>`count(distinct ${accessCredentials.id})::int` }).from(accessWorkspaceGrants)
        .innerJoin(accessCredentials, eq(accessWorkspaceGrants.credentialId, accessCredentials.id)).where(and(
          eq(accessWorkspaceGrants.workspaceId, space.id), eq(accessCredentials.organizationId, space.organizationId),
          isNull(accessCredentials.revokedAt),
        )),
      db.select({ id: socialAccounts.id, label: socialAccounts.label }).from(socialAccounts)
        .where(and(eq(socialAccounts.workspaceId, space.id), eq(socialAccounts.organizationId, space.organizationId))),
    ]);
    const [admins] = await db.select({ count: sql<number>`count(*)::int` }).from(organizationMemberships)
      .where(and(eq(organizationMemberships.organizationId, space.organizationId), eq(organizationMemberships.role, 'admin')));
    return context.json({ posts: publications.count, files: files.count, conversations: conversations.count, members: members.count,
      people: members.count + (admins?.count ?? 0), grants: grants.count, agents: grants.count, accounts });
  });
  app.get('/api/v1/workspaces/:id/setup-progress', async context => {
    const space = await workspaceAccess(db, context.get('human'), uuid(context), 'manage');
    const [accounts, teammates, agents] = await Promise.all([
      db.select({ id: socialAccounts.id }).from(socialAccounts)
        .where(and(eq(socialAccounts.workspaceId, space.id), eq(socialAccounts.status, 'connected'))).limit(1),
      db.select({ id: workspaceMemberships.userId }).from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, space.id)).limit(1),
      db.select({ id: oauthFamilies.id }).from(accessWorkspaceGrants)
        .innerJoin(accessCredentials, eq(accessWorkspaceGrants.credentialId, accessCredentials.id))
        .innerJoin(oauthFamilies, eq(oauthFamilies.credentialId, accessCredentials.id))
        .where(and(eq(accessWorkspaceGrants.workspaceId, space.id), eq(accessCredentials.kind, 'agent'),
          isNull(accessCredentials.revokedAt), isNull(oauthFamilies.revokedAt), gt(oauthFamilies.expiresAt, new Date()))).limit(1),
    ]);
    return context.json({ connected: !!accounts.length, teammate: !!teammates.length, agent: !!agents.length });
  });
  app.get('/api/v1/workspaces/:id/campaigns', async context => context.json({ campaigns: await listCampaigns(db, context.get('human'), uuid(context)) }));
  app.post('/api/v1/workspaces/:id/campaigns', async context => context.json({
    campaign: await createCampaign(db, context.get('human'), uuid(context), await input(context, campaignInput)),
  }, 201));
  const span = (context: Context) => { const days = Number(context.req.query('days') ?? 30); return [7, 30, 90].includes(days) ? days : 30; };
  app.get('/api/v1/workspaces/:id/analytics', async context => {
    const report: Partial<Awaited<ReturnType<typeof workspaceAnalytics>>> = await workspaceAnalytics(db, context.get('human'), uuid(context), span(context));
    delete report.allPosts;
    return context.json(report);
  });
  app.get('/api/v1/workspaces/:id/analytics/pulse', async context => context.json(await workspacePulse(db, context.get('human'), uuid(context))));
  app.get('/api/v1/workspaces/:id/analytics/export', async context => context.body(await analyticsCsv(db, context.get('human'), uuid(context), span(context)), 200, {
    'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="postset-analytics-${span(context)}d.csv"`,
  }));
  app.get('/api/v1/me/preferences', async context => context.json(await getPreferences(db, context.get('human'))));
  app.post('/api/v1/me/preferences', async context => context.json(await savePreferences(db, context.get('human'), await input(context, preferencesInput))));
  app.post('/api/v1/workspaces/:id/settings', async context => context.json({
    workspace: await updateWorkspaceSettings(db, context.get('human'), uuid(context), await input(context, workspaceSettingsInput)),
  }));
  app.get('/api/v1/workspaces/:id/summary', async context => context.json(await workspaceSummary(db, context.get('human'), uuid(context))));
  app.get('/api/v1/workspaces/:id/activity', async context => {
    const since = new Date(context.req.query('since') ?? '');
    const floor = Date.now() - 30 * 86_400_000;
    const from = Number.isNaN(since.getTime()) || since.getTime() < floor ? new Date(Date.now() - 7 * 86_400_000) : since;
    return context.json({ activity: await agentActivity(db, context.get('human'), uuid(context), from) });
  });
  app.get('/api/v1/workspaces/:id/export', async context => {
    const space = await workspaceAccess(db, context.get('human'), uuid(context), 'manage');
    const [publications, inbox, messages, media, accounts] = await Promise.all([
      db.select({ id: posts.id, body: posts.body, status: posts.status, createdAt: posts.createdAt, scheduledAt: posts.scheduledAt })
        .from(posts).where(and(eq(posts.workspaceId, space.id), eq(posts.organizationId, space.organizationId))),
      db.select({ id: inboxThreads.id, author: inboxThreads.author, lastMessage: inboxThreads.snippet, updatedAt: inboxThreads.updatedAt })
        .from(inboxThreads).where(and(eq(inboxThreads.workspaceId, space.id), eq(inboxThreads.organizationId, space.organizationId))),
      db.select({ id: inboxMessages.id, threadId: inboxMessages.threadId, text: inboxMessages.text, author: inboxMessages.author,
        direction: inboxMessages.direction, createdAt: inboxMessages.createdAt })
        .from(inboxMessages).where(and(eq(inboxMessages.workspaceId, space.id), eq(inboxMessages.organizationId, space.organizationId))),
      db.select({ id: mediaAssets.id, filename: mediaAssets.filename, mimeType: mediaAssets.mimeType, sha256: mediaAssets.sha256, size: mediaAssets.size })
        .from(mediaAssets).where(and(eq(mediaAssets.workspaceId, space.id), eq(mediaAssets.organizationId, space.organizationId), eq(mediaAssets.status, 'ready'))),
      db.select({ id: socialAccounts.id, provider: socialAccounts.provider, label: socialAccounts.label,
        username: socialAccounts.username, status: socialAccounts.status }).from(socialAccounts)
        .where(and(eq(socialAccounts.workspaceId, space.id), eq(socialAccounts.organizationId, space.organizationId))),
    ]);
    context.header('Content-Disposition', 'attachment; filename="postset-workspace.json"');
    return context.json({ workspace: { id: space.id, name: space.name, timezone: space.timezone }, publications, inbox, messages, accounts,
      media: media.map(file => ({ ...file, downloadPath: `/api/v1/media/${file.id}/content` })) });
  });
}
