import { pruneIdempotencyRequests } from '../../packages/application/idempotency.ts';
import { setTimeout } from 'node:timers/promises';
import { pruneRateLimits } from '../../packages/database/rate-limits.ts';
import { loadConfig } from '../../packages/config/index.ts';
import { purgeTrash } from '../../packages/application/workspace-lifecycle.ts';
import { connect } from '../../packages/database/index.ts';
import { createVault, validateVault } from '../../packages/auth/secrets.ts';
import { nodeEgress } from '../../packages/webhooks/node.ts';
import { deliverWebhook, fanoutEvents } from '../../packages/webhooks/service.ts';
import { nodeQueue } from '../../packages/queues/node.ts';
import { adapters } from '../../packages/social/index.ts';
import { blueskyProvider } from '../../packages/social/bluesky.ts';
import { localStorage } from '../../packages/storage/local.ts';
import { nodeMediaEngine } from '../../packages/media/node.ts';
import { s3Storage } from '../../packages/storage/index.ts';
import { deliverReply, expireBusinessReviews, syncInbox, syncXActivity } from '../../packages/inbox/worker.ts';
import { deliverEmail } from '../../packages/email/index.ts';
import { checkProviderPublications } from '../../packages/publishing/worker.ts';
import { collectMetrics } from '../../packages/publishing/metrics.ts';
import { deliverNotificationEmails, deliverPush, pruneNotifications, queueWeeklySummaries } from '../../packages/application/notifications.ts';

const config = loadConfig(process.env, 'node');
const { db, close } = connect(config.databaseUrl);
const vault = await createVault(config.encryptionKey, config.previousEncryptionKey);
await validateVault(db, vault);
const storage = config.storage ? s3Storage(config.storage) : localStorage(process.env.POSTSET_STORAGE_DIR ?? '.postset/storage');
const social = config.bluesky ? { ...adapters, bluesky: blueskyProvider(db, vault, config.bluesky).adapter } : adapters;
const queue = config.mode === 'self-hosted'
  ? await nodeQueue(config.databaseUrl, db, { adapters: social, config, vault, storage,
    mediaEngine: nodeMediaEngine(process.env.POSTSET_MEDIA_ENGINE_URL), publishingEnabled: async () => true })
  : undefined;
const controller = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => controller.abort());
let nextRateLimitCleanup = 0;
let nextActivitySync = 0;
try {
  while (!controller.signal.aborted) {
    try {
      if (Date.now() >= nextRateLimitCleanup) {
        await pruneRateLimits(db);
        nextRateLimitCleanup = Date.now() + 60_000;
      }
      if (queue) await queue.dispatch();
      await checkProviderPublications(db, { adapters: social, config, vault });
      await deliverEmail(db, config.smtp, vault);
      await fanoutEvents(db);
      await deliverWebhook(db, vault, nodeEgress);
      await syncInbox(db, { adapters, config, vault, mode: config.mode });
      await deliverReply(db, { adapters, config, vault, mode: config.mode });
      await expireBusinessReviews(db);
      if (Date.now() >= nextActivitySync) {
        nextActivitySync = Date.now() + 30000;
        await syncXActivity(db, { adapters, config, vault, mode: config.mode });
      }
      await purgeTrash(db, storage);
      await collectMetrics(db, { adapters: social, config, vault });
      await deliverPush(db, config.push, config.appUrl);
      await deliverNotificationEmails(db, vault, config.appUrl, !!config.smtp);
      await queueWeeklySummaries(db, vault, config.appUrl, !!config.smtp);
      if (new Date().getUTCMinutes() === 0) {
        await pruneNotifications(db);
        await pruneIdempotencyRequests(db);
      }
    } catch {
      console.error('Postset background worker could not finish this iteration.');
    }
    await setTimeout(2000, undefined, { signal: controller.signal }).catch(() => {});
  }
} finally {
  try { await queue?.close(); } finally { await close(); }
}
