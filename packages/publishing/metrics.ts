import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { credentialFor, type SocialServices } from '../application/social.ts';
import type { Database } from '../database/index.ts';
import { accountMetrics, postMetrics, postTargets, socialAccounts } from '../database/schema.ts';
import { endpoint, type Credential } from '../social/provider.ts';

type Totals = { impressions: number; engagements: number };
/** Reads follower counts and per-post totals from one network. Totals are lifetime counts; Postset stores one snapshot per day. */
export type Collector = {
  /** Whether the network needs the account's own token. Bluesky's public AppView doesn't. */
  credential: boolean;
  batch: number;
  followers(externalId: string, credential?: Credential): Promise<number | null>;
  posts(ids: string[], credential?: Credential): Promise<Map<string, Totals>>;
};

const count = z.number().int().nonnegative();
const xId = z.string().regex(/^\d{1,19}$/);

export function xMetrics(send: typeof fetch): Collector {
  const get = async (url: string, credential?: Credential) => {
    const response = await endpoint(send, url, { headers: { Authorization: `Bearer ${credential?.accessToken ?? ''}` } });
    if (!response.ok) throw new Error(`X metrics request failed with ${response.status}`);
    return response.json();
  };
  return {
    credential: true, batch: 100,
    async followers(externalId, credential) {
      const body = z.object({ data: z.object({ public_metrics: z.object({ followers_count: count }) }) })
        .parse(await get(`https://api.x.com/2/users/${xId.parse(externalId)}?user.fields=public_metrics`, credential));
      return body.data.public_metrics.followers_count;
    },
    async posts(ids, credential) {
      const body = z.object({ data: z.array(z.object({ id: xId, public_metrics: z.object({
        impression_count: count.default(0), like_count: count, retweet_count: count, reply_count: count, quote_count: count, bookmark_count: count.default(0),
      }) })).default([]) }).parse(await get(`https://api.x.com/2/tweets?ids=${ids.map(id => xId.parse(id)).join(',')}&tweet.fields=public_metrics`, credential));
      return new Map(body.data.map(post => {
        const m = post.public_metrics;
        return [post.id, { impressions: m.impression_count, engagements: m.like_count + m.retweet_count + m.reply_count + m.quote_count + m.bookmark_count }];
      }));
    },
  };
}

/** Bluesky has no impression counts, so impressions stay 0 and engagements carry likes, reposts, replies and quotes. */
export function blueskyMetrics(send: typeof fetch): Collector {
  const appView = 'https://public.api.bsky.app/xrpc/';
  const get = async (path: string) => {
    const response = await endpoint(send, appView + path, {});
    if (!response.ok) throw new Error(`Bluesky metrics request failed with ${response.status}`);
    return response.json();
  };
  return {
    credential: false, batch: 25,
    async followers(externalId) {
      const did = z.string().regex(/^did:[a-z]+:[A-Za-z0-9._:%-]+$/).parse(externalId);
      return z.object({ followersCount: count.default(0) }).parse(await get(`app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`)).followersCount;
    },
    async posts(ids) {
      const query = ids.map(uri => 'uris=' + encodeURIComponent(z.string().startsWith('at://').parse(uri))).join('&');
      const body = z.object({ posts: z.array(z.object({ uri: z.string(), likeCount: count.default(0), repostCount: count.default(0),
        replyCount: count.default(0), quoteCount: count.default(0) })) }).parse(await get(`app.bsky.feed.getPosts?${query}`));
      return new Map(body.posts.map(post => [post.uri, { impressions: 0, engagements: post.likeCount + post.repostCount + post.replyCount + post.quoteCount }]));
    },
  };
}

export function metricCollectors(send: typeof fetch = (input, init) => fetch(input, init)): Record<string, Collector> {
  return { x: xMetrics(send), bluesky: blueskyMetrics(send) };
}

const every = 6 * 3600000;
const window = 30 * 86400000;

/**
 * Visits up to `limit` connected accounts whose metrics are older than six hours, and records today's follower count
 * and the running totals of posts published in the last 30 days. A failing network only skips that account until the next visit.
 */
export async function collectMetrics(db: Database, runtime: SocialServices, collectors = metricCollectors(), now = new Date(), limit = 4) {
  const providers = Object.keys(collectors);
  const due = await db.transaction(async tx => {
    const rows = await tx.select().from(socialAccounts).where(and(eq(socialAccounts.status, 'connected'), inArray(socialAccounts.provider, providers),
      or(isNull(socialAccounts.metricsCheckedAt), lt(socialAccounts.metricsCheckedAt, new Date(now.getTime() - every)))))
      .orderBy(asc(sql`coalesce(${socialAccounts.metricsCheckedAt}, 'epoch')`)).limit(limit).for('update', { skipLocked: true });
    if (rows.length) await tx.update(socialAccounts).set({ metricsCheckedAt: now }).where(inArray(socialAccounts.id, rows.map(row => row.id)));
    return rows;
  });
  const day = now.toISOString().slice(0, 10);
  let visited = 0;
  for (const account of due) {
    const collector = collectors[account.provider];
    let credential: Credential | undefined;
    if (collector.credential) {
      const adapter = runtime.adapters[account.provider];
      const client = runtime.config.social[account.provider];
      if (!adapter || !client) continue;
      const result = await credentialFor(db, account, adapter, client, runtime.vault).catch(() => undefined);
      if (result?.kind !== 'ready') continue;
      credential = result.credential;
    }
    try {
      const followers = await collector.followers(account.externalId, credential);
      if (followers !== null) await db.insert(accountMetrics).values({ accountId: account.id, workspaceId: account.workspaceId, day, followers, collectedAt: now })
        .onConflictDoUpdate({ target: [accountMetrics.accountId, accountMetrics.day], set: { followers, collectedAt: now } });
      const targets = await db.select({ id: postTargets.id, externalId: postTargets.externalId }).from(postTargets).where(and(
        eq(postTargets.accountId, account.id), eq(postTargets.status, 'published'), isNotNull(postTargets.externalId),
        gte(postTargets.publishedAt, new Date(now.getTime() - window))));
      for (let start = 0; start < targets.length; start += collector.batch) {
        const slice = targets.slice(start, start + collector.batch);
        const totals = await collector.posts(slice.map(target => target.externalId!), credential);
        for (const target of slice) {
          const value = totals.get(target.externalId!);
          if (!value) continue;
          await db.insert(postMetrics).values({ targetId: target.id, workspaceId: account.workspaceId, day, ...value, collectedAt: now })
            .onConflictDoUpdate({ target: [postMetrics.targetId, postMetrics.day], set: { ...value, collectedAt: now } });
        }
      }
      visited++;
    } catch {
      console.error('Postset could not collect metrics for an account.', { provider: account.provider });
    }
  }
  return visited;
}
