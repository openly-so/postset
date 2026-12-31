import { pruneIdempotencyRequests } from '../../packages/application/idempotency.ts';
import { collectMetrics } from '../../packages/publishing/metrics.ts';
import { deliverNotificationEmails, deliverPush, pruneNotifications, queueWeeklySummaries } from '../../packages/application/notifications.ts';
import { pruneRateLimits } from '../../packages/database/rate-limits.ts';
import { loadConfig, type Config } from '../../packages/config/index.ts';
import { accrueMonthlyCredits, entitlement } from '../../packages/billing/service.ts';
import { purgeTrash } from '../../packages/application/workspace-lifecycle.ts';
import { connect, type Database } from '../../packages/database/index.ts';
import { createVault, validateVault, type Vault } from '../../packages/auth/secrets.ts';
import { boundEgress } from '../../packages/webhooks/worker.ts';
import { deliverWebhook, fanoutEvents } from '../../packages/webhooks/service.ts';
import { checkProviderPublications, deliverPublication, dispatchImmediate, dispatchPublishing } from '../../packages/publishing/worker.ts';
import { adapters } from '../../packages/social/index.ts';
import { blueskyProvider } from '../../packages/social/bluesky.ts';
import { xGranted, xImageIssue } from '../../packages/social/x.ts';
import { credentialFor, deliveryCredential, supportsPublishing, type SocialAccount } from '../../packages/application/social.ts';
import type { Adapter } from '../../packages/social/provider.ts';
import { deliverReply, expireBusinessReviews, syncInbox, syncXActivity } from '../../packages/inbox/worker.ts';
import { boundMail, deliverEmail } from '../../packages/email/index.ts';
import { s3Storage, type Storage } from '../../packages/storage/index.ts';
import { connectRealtime, fanoutRealtime, type RealtimeBinding } from '../../packages/realtime/worker.ts';
import type { MediaBinding } from '../../packages/media/worker.ts';
import { mediaForDestination, warmMediaVariants, type MediaEngine } from '../../packages/media/normalize.ts';
import { recall, withDeliveryCache, withRequestCache } from '../../packages/database/request-cache.ts';
import { makeApp } from './app.ts';
import {
  createPublishTiming, finishPendingPublishDestinations, markPublishAck, publishTimingEnabled, withPublishDestinationAccount, withPublishTiming,
} from '../../packages/publishing/timing.ts';
export { RealtimeHub } from '../../packages/realtime/worker.ts';
export { MediaContainer } from '../../packages/media/worker.ts';

interface WorkerEnv extends Record<string, unknown> {
  WEBHOOK_EGRESS?: { fetch(request: Request): Promise<Response> };
  PUBLISH_QUEUE?: { send(message: { jobId: string }): Promise<void> };
  REALTIME?: RealtimeBinding;
  MEDIA_ENGINE?: MediaBinding;
  ASSETS: { fetch(request: Request): Promise<Response> };
}

interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
}

const dispatchingRoutes = /^\/api\/v1\/(workspaces\/[^/]+\/posts\/[^/]+\/(publish|schedule|targets\/[^/]+\/retry)|publications\/[^/]+\/(schedule|review|reschedule|targets\/[^/]+\/retry))$/;

export function shouldDispatchNow(method: string, path: string, status: number) {
  return method === 'POST' && status >= 200 && status < 300 && (path === '/mcp' || dispatchingRoutes.test(path));
}

function errorCode(error: unknown) {
  if (!error || typeof error !== 'object' || !('code' in error)) return;
  return typeof error.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(error.code) ? error.code : undefined;
}

const databaseUnavailable = new Set(['58000', '08000', '08001', '08006', '57P01', 'CONNECT_TIMEOUT', 'CONNECTION_CLOSED', 'ECONNRESET']);

function causeCode(error: unknown) {
  return errorCode(error) ?? errorCode(error instanceof Error ? error.cause : undefined);
}

function publishingRuntime(
  db: ReturnType<typeof connect>['db'], vault: Awaited<ReturnType<typeof createVault>>, config: ReturnType<typeof loadConfig>,
  env: WorkerEnv, jobId: string,
): Parameters<typeof deliverPublication>[2] {
  return {
    adapters: config.bluesky ? { ...adapters, bluesky: blueskyProvider(db, vault, config.bluesky).adapter } : adapters,
    config, vault, storage: s3Storage(config.storage!), mediaEngine: env.MEDIA_ENGINE?.getByName('media-' + parseInt(jobId[0], 16) % 3),
    publishingEnabled: async organizationId => {
      const eligible = (await entitlement(db, organizationId, config.mode, !!config.policy)).publishing;
      if (eligible && config.mode === 'cloud') await accrueMonthlyCredits(db, organizationId);
      return eligible;
    },
  };
}

export type DirectPublish = { accounts: SocialAccount[]; media: Parameters<typeof mediaForDestination>[3]; jobId: string };
type InjectedAdapters = Adapter | Partial<Record<string, Adapter>>;

export function directPreuploadAccounts<T extends Pick<SocialAccount, 'provider'>>(accounts: T[], hasEngine: boolean): T[] {
  return accounts.filter(account => account.provider === 'x' || (account.provider === 'bluesky' && hasEngine));
}

function injectedAdapter(provider: 'bluesky' | 'x', injected?: InjectedAdapters) {
  if (!injected) return;
  if ('id' in injected && typeof (injected as Adapter).id === 'string') {
    const adapter = injected as Adapter;
    return adapter.id === provider ? adapter : undefined;
  }
  return (injected as Partial<Record<string, Adapter>>)[provider];
}

async function preuploadBluesky(db: Database, vault: Vault, config: Config, storage: Storage, engine: MediaEngine | undefined,
  direct: DirectPublish, injected?: InjectedAdapters) {
  if (!config.bluesky || !config.social.bluesky) return;
  const accounts = direct.accounts.filter(account => account.provider === 'bluesky');
  if (!accounts.length) return;
  const adapter = injectedAdapter('bluesky', injected) ?? blueskyProvider(db, vault, config.bluesky).adapter;
  if (!adapter.preupload) return;
  const client = config.social.bluesky;
  const sources = await mediaForDestination(db, storage, 'bluesky', direct.media, engine);
  for (const account of accounts) {
    if (account.status !== 'connected') continue;
    try {
      // Pre-upload is opportunistic: never refresh or claim credentials from this background path.
      const credential = await credentialFor(db, account, adapter, client, vault, { refresh: false });
      if (credential.kind !== 'ready') continue;
      await withPublishDestinationAccount(account.id, () => adapter.preupload!({ accountId: account.id, accountGeneration: account.generation,
        externalId: account.externalId, credential: credential.credential, media: sources }));
    } catch (error) {
      console.error('Postset bluesky preupload failed', { code: causeCode(error) });
    }
  }
}

async function preuploadX(db: Database, vault: Vault, config: Config, storage: Storage, engine: MediaEngine | undefined,
  direct: DirectPublish, injected?: InjectedAdapters) {
  const client = config.social.x;
  if (!client) return;
  const adapter = injectedAdapter('x', injected) ?? adapters.x;
  if (!adapter?.preupload) return;
  const accounts = direct.accounts.filter(account => account.provider === 'x' && account.status === 'connected' &&
    supportsPublishing(adapter, client, account.scopes) && xGranted(account.scopes, ['media.write']));
  if (!accounts.length) return;
  const credentials = accounts.map(account => {
    const credential = deliveryCredential(db, account, adapter, client, vault);
    void credential.catch(() => undefined);
    return credential;
  });
  try {
    const sources = await mediaForDestination(db, storage, 'x', direct.media, engine);
    if (xImageIssue(sources)) return;
    for (const [index, account] of accounts.entries()) {
      try {
        const credential = await credentials[index];
        if (credential.kind !== 'ready') continue;
        if (!supportsPublishing(adapter, client, credential.credential.scopes) ||
            !xGranted(credential.credential.scopes, ['media.write'])) continue;
        await withPublishDestinationAccount(account.id, () => adapter.preupload!({ accountId: account.id, accountGeneration: account.generation,
          externalId: account.externalId, credential: credential.credential, media: sources }));
      } catch (error) {
        console.error('Postset X preupload failed', { code: causeCode(error) });
      }
    }
  } finally {
    await Promise.allSettled(credentials);
  }
}

/** Starts provider media uploads while the request's publish work is still running. */
export async function preuploadDirectPublish(db: Database, vault: Vault, config: Config, storage: Storage,
  engine: MediaEngine | undefined, direct: DirectPublish, injected?: InjectedAdapters) {
  const providers = new Set(direct.accounts.map(account => account.provider));
  const tasks: Promise<void>[] = [];
  if (providers.has('bluesky')) {
    tasks.push(preuploadBluesky(db, vault, config, storage, engine, direct, injected).catch(error => {
      console.error('Postset bluesky preupload failed', { code: causeCode(error) });
    }));
  }
  if (providers.has('x')) {
    tasks.push(preuploadX(db, vault, config, storage, engine, direct, injected).catch(error => {
      console.error('Postset X preupload failed', { code: causeCode(error) });
    }));
  }
  await Promise.all(tasks);
}

export async function dispatchImmediatePublish(input: {
  method: string;
  path: string;
  status: number;
  queue?: { send(message: { jobId: string }): Promise<void> };
  realtime?: RealtimeBinding;
  db: Database;
  vault: Vault;
  config: Config;
  storage?: Storage;
  mediaEngine?: MediaBinding;
  context: { waitUntil(promise: Promise<unknown>): void };
  direct?: DirectPublish;
  known?: { ids: string[]; createdAt: Date; hasVideo: boolean };
  runtimeFor: (jobId: string) => Parameters<typeof deliverPublication>[2];
  injected?: InjectedAdapters;
  onPreupload?: (promise: Promise<unknown>) => void;
}) {
  const { method, path, status, queue, realtime, db, vault, config, storage, mediaEngine, context,
    direct, known, runtimeFor, injected, onPreupload } = input;
  if (!queue || !shouldDispatchNow(method, path, status)) {
    finishPendingPublishDestinations('not_dispatched');
    return;
  }
  const startPreupload = direct && storage ? () => {
    try {
      let engine: MediaEngine | undefined;
      if (mediaEngine) {
        try {
          const shard = parseInt(direct.jobId[0], 16) % 3 || 0;
          engine = mediaEngine.getByName('media-' + shard);
        } catch (error) {
          console.error('Postset media preupload engine failed', { code: causeCode(error) });
        }
      }
      const accounts = directPreuploadAccounts(direct.accounts, engine !== undefined);
      if (!accounts.length) return;
      const promise = withDeliveryCache(async () => {
        try {
          await preuploadDirectPublish(db, vault, config, storage, engine, { ...direct, accounts }, injected);
        } catch (error) {
          console.error('Postset media preupload failed', { code: causeCode(error) });
        }
      });
      onPreupload?.(promise);
      context.waitUntil(promise);
    } catch (error) {
      console.error('Postset media preupload failed', { code: causeCode(error) });
    }
  } : undefined;
  try {
    await dispatchImmediate(db, runtimeFor, jobId => queue.send({ jobId }),
      realtime && (() => fanoutRealtime(db, realtime)), known,
      startPreupload ? directIds => {
        if (directIds.includes(direct!.jobId)) startPreupload();
      } : undefined);
  } catch (error) {
    finishPendingPublishDestinations('error');
    throw error;
  } finally {
    finishPendingPublishDestinations('queued');
  }
  if (realtime) await fanoutRealtime(db, realtime);
}

async function backgroundDatabase(config: ReturnType<typeof loadConfig>) {
  const vault = await createVault(config.encryptionKey, config.previousEncryptionKey);
  for (let attempt = 0; ; attempt++) {
    const connection = connect(config.databaseUrl, 3, 'worker');
    try {
      await validateVault(connection.db, vault);
      return { connection, vault };
    } catch (error) {
      await connection.close();
      const code = causeCode(error);
      if (attempt || !code || !databaseUnavailable.has(code)) throw error;
      console.warn('Postset Worker reconnecting to PostgreSQL', { code });
    }
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv, context: WorkerContext) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/api/') && !path.startsWith('/.well-known/') && !path.startsWith('/webhooks/') && path !== '/oauth/token' && path !== '/mcp') {
      return env.ASSETS.fetch(request);
    }
    const timing = createPublishTiming({ enabled: publishTimingEnabled(env) });
    return withPublishTiming(timing, () => withRequestCache(async () => {
    let close: (() => Promise<void>) | undefined;
    let dispatched: Promise<unknown> | undefined;
    let mediaWarm: Promise<unknown> | undefined;
    let preupload: Promise<unknown> | undefined;
    let step = 'configuration';
    try {
      const config = loadConfig(env, 'worker');
      step = 'database';
      const connection = connect(config.databaseUrl, 6, 'worker');
      close = connection.close;
      step = 'encryption';
      const vault = await createVault(config.encryptionKey, config.previousEncryptionKey);
      step = 'database validation';
      await validateVault(connection.db, vault);
      if (path === '/api/realtime') return await connectRealtime(request, connection.db, config, vault, env.REALTIME);
      step = 'API';
      const egress = env.WEBHOOK_EGRESS && boundEgress(env.WEBHOOK_EGRESS, env.POSTSET_EGRESS_SECRET);
      const storage = config.storage && s3Storage(config.storage);
      const app = makeApp(connection.db, config, vault, storage, adapters, egress, !!env.MEDIA_ENGINE, assetId => {
        if (!storage || !env.MEDIA_ENGINE) return;
        try {
          const shard = parseInt(assetId[0], 16) % 3 || 0;
          const engine = env.MEDIA_ENGINE.getByName('media-' + shard);
          mediaWarm = warmMediaVariants(connection.db, storage, engine, assetId)
            .catch(error => console.error('Postset media warm failed', { code: causeCode(error) }));
          context.waitUntil(mediaWarm);
        } catch (error) {
          console.error('Postset media warm failed', { code: causeCode(error) });
        }
      });
      const response = await app.fetch(request);
      markPublishAck();
      const direct = await recall<DirectPublish>('direct-publish');
      const known = await recall<{ ids: string[]; createdAt: Date; hasVideo: boolean }>('scheduled-jobs');
      dispatched = dispatchImmediatePublish({
        method: request.method, path, status: response.status,
        queue: env.PUBLISH_QUEUE, realtime: env.REALTIME,
        db: connection.db, vault, config, storage, mediaEngine: env.MEDIA_ENGINE, context,
        direct, known,
        runtimeFor: jobId => publishingRuntime(connection.db, vault, config, env, jobId),
        onPreupload: promise => { preupload = promise; },
      }).catch(error => console.error('Postset immediate dispatch failed', { code: causeCode(error) }));
      return response;
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const code = errorCode(error) ?? errorCode(cause);
      const issue = step === 'configuration' && error instanceof Error && /^Invalid [A-Z a-z_0-9.,()]+$/.test(error.message)
        ? error.message : undefined;
      finishPendingPublishDestinations('error');
      console.error('Postset Worker unavailable', { step, code, issue });
      return Response.json({ error: { code: 'unavailable', message: 'Service unavailable' } }, { status: 503 });
    } finally {
      if (close) context.waitUntil(Promise.allSettled([dispatched, mediaWarm, preupload]).finally(close));
    }
    }));
  },

  async scheduled(_event: unknown, env: WorkerEnv) {
    const config = loadConfig(env, 'worker');
    let close: (() => Promise<void>) | undefined;
    try {
      const { connection, vault } = await backgroundDatabase(config);
      close = connection.close;
      await pruneRateLimits(connection.db);
      if (env.PUBLISH_QUEUE) {
        const queue = env.PUBLISH_QUEUE;
        await dispatchPublishing(connection.db, jobId => queue.send({ jobId }));
      }
      await checkProviderPublications(connection.db, { adapters, config, vault });
      if (env.WEBHOOK_EGRESS) {
        const egress = boundEgress(env.WEBHOOK_EGRESS, env.POSTSET_EGRESS_SECRET);
        if (egress) {
          await fanoutEvents(connection.db);
          for (let count = 0; count < 8; count++) {
            if (!await deliverWebhook(connection.db, vault, egress)) break;
          }
        }
      }
      await syncInbox(connection.db, { adapters, config, vault, mode: config.mode });
      for (let count = 0; count < 6; count++) {
        if (!await deliverReply(connection.db, { adapters, config, vault, mode: config.mode })) break;
      }
      await expireBusinessReviews(connection.db);
      await syncXActivity(connection.db, { adapters, config, vault, mode: config.mode });
      await collectMetrics(connection.db, { adapters, config, vault });
      if (env.REALTIME) await fanoutRealtime(connection.db, env.REALTIME);
      if (config.storage) await purgeTrash(connection.db, s3Storage(config.storage));
      const mail = env.WEBHOOK_EGRESS && env.POSTSET_MAIL_VIA_RELAY === 'true' ? boundMail(env.WEBHOOK_EGRESS, env.POSTSET_EGRESS_SECRET) : undefined;
      await deliverPush(connection.db, config.push, config.appUrl);
      await deliverNotificationEmails(connection.db, vault, config.appUrl, !!config.smtp || !!mail);
      await queueWeeklySummaries(connection.db, vault, config.appUrl, !!config.smtp || !!mail);
      if (new Date().getUTCMinutes() === 0) {
        await pruneNotifications(connection.db);
        await pruneIdempotencyRequests(connection.db);
      }
      for (let count = 0; count < 20; count++) {
        if (!await deliverEmail(connection.db, config.smtp, vault, mail)) break;
      }
    } catch (error) {
      console.error('Postset Worker maintenance failed', { code: causeCode(error) });
      throw new Error('Postset Worker maintenance failed');
    } finally { await close?.(); }
  },

  async queue(batch: { messages: { body: unknown; ack(): void; retry(): void }[] }, env: WorkerEnv) {
    const config = loadConfig(env, 'worker');
    const { connection, vault } = await backgroundDatabase(config);
    try {
      for (const message of batch.messages) {
        const { jobId } = (message.body ?? {}) as { jobId?: unknown };
        if (typeof jobId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(jobId)) {
          message.ack();
          continue;
        }
        try {
          await deliverPublication(connection.db, jobId, publishingRuntime(connection.db, vault, config, env, jobId));
          message.ack();
        } catch {
          message.retry();
        }
      }
      try {
        if (env.REALTIME) await fanoutRealtime(connection.db, env.REALTIME);
      } catch (error) {
        console.error('Postset realtime fanout failed', { code: causeCode(error) });
      }
    } finally { await connection.close(); }
  },

};
