import { and, eq, gt, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { objectKey } from '../application/media.ts';
import { AppError } from '../application/identity.ts';
import type { Vault } from '../auth/secrets.ts';
import type { Database } from '../database/index.ts';
import { mediaAssets, organizations, postMedia, postTargets, publishAttempts, scheduledJobs, socialAccounts, workspaces } from '../database/schema.ts';
import type { Storage } from '../storage/index.ts';

const payload = z.object({ target: z.uuid(), asset: z.uuid(), lease: z.uuid(), expires: z.number().int(), async: z.boolean().optional() });
const context = 'provider-media:v1';

export async function providerMediaUrl(appUrl: string, vault: Vault, target: string, asset: string, lease: string, async = false) {
  if (!appUrl.startsWith('https://')) throw new AppError(409, 'This provider requires an HTTPS Postset deployment.');
  const sealed = await vault.seal(JSON.stringify({ target, asset, lease, async, expires: Date.now() + (async ? 15 * 60000 : 120000) }), context);
  return appUrl + '/api/provider-media/' + Buffer.from(sealed).toString('base64url');
}

export async function readProviderMedia(db: Database, vault: Vault, storage: Storage, signed: string) {
  if (!/^[\w-]{30,700}$/.test(signed)) return null;
  let received: unknown;
  try { received = JSON.parse(await vault.open(Buffer.from(signed, 'base64url').toString('utf8'), context)); }
  catch { return null; }
  const parsed = payload.safeParse(received);
  if (!parsed.success || parsed.data.expires <= Date.now()) return null;
  const { target, asset, lease } = parsed.data;
  const [allowed] = await db.select({ media: mediaAssets }).from(scheduledJobs)
    .innerJoin(postTargets, eq(postTargets.id, scheduledJobs.targetId))
    .innerJoin(publishAttempts, and(eq(publishAttempts.jobId, scheduledJobs.id), eq(publishAttempts.id, lease),
      eq(publishAttempts.sequence, scheduledJobs.attempts)))
    .innerJoin(socialAccounts, and(eq(socialAccounts.id, postTargets.accountId), eq(socialAccounts.generation, postTargets.accountGeneration),
      eq(socialAccounts.status, 'connected')))
    .innerJoin(workspaces, and(eq(workspaces.id, postTargets.workspaceId), eq(workspaces.organizationId, postTargets.organizationId)))
    .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
    .innerJoin(postMedia, eq(postMedia.postId, postTargets.postId))
    .innerJoin(mediaAssets, and(eq(mediaAssets.id, postMedia.mediaId), eq(mediaAssets.organizationId, organizations.id)))
    .where(and(eq(scheduledJobs.targetId, target), or(
      and(eq(scheduledJobs.status, 'running'), eq(scheduledJobs.lease, lease), gt(scheduledJobs.leaseUntil, new Date()),
        inArray(publishAttempts.status, ['started', 'request_sent'])),
      parsed.data.async ? and(eq(socialAccounts.provider, 'tiktok'), eq(scheduledJobs.status, 'complete'),
        eq(postTargets.status, 'outcome_unknown'), eq(publishAttempts.status, 'outcome_unknown')) : undefined,
    ),
      eq(postTargets.includeMedia, true), eq(mediaAssets.id, asset), eq(mediaAssets.status, 'ready'),
      eq(workspaces.status, 'active'), eq(organizations.status, 'active')));
  if (!allowed) return null;
  const object = await storage.get(objectKey(allowed.media));
  return object && { ...object, mimeType: allowed.media.mimeType };
}
