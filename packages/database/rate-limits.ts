import { sql } from 'drizzle-orm';
import type { Database } from './index.ts';
import { requestRateLimits } from './schema.ts';

export type RateLimitBucket = { key: string; limit: number };

export async function consumeRateLimits(db: Database, buckets: RateLimitBucket[], windowSeconds: number) {
  if (buckets.length > 4) throw new Error('consumeRateLimits supports at most 4 buckets');
  if (!buckets.length) return undefined;
  const keys = [buckets[0]?.key ?? null, buckets[1]?.key ?? null, buckets[2]?.key ?? null, buckets[3]?.key ?? null];
  const limits = [buckets[0]?.limit ?? 0, buckets[1]?.limit ?? 0, buckets[2]?.limit ?? 0, buckets[3]?.limit ?? 0];
  const rows = await db.execute<{ key: string; hits: number; retry_after: number }>(sql`
    with input as (
      select * from unnest(${sql.param(keys)}::text[], ${sql.param(limits)}::int[]) with ordinality as t(key, lim, ord)
    ),
    s1 as (
      insert into ${requestRateLimits} as bucket (key, hits, expires_at)
      select key, 1, statement_timestamp() + ${windowSeconds}::int * interval '1 second'
      from input where ord = 1 and key is not null
      on conflict (key) do update set
        hits = case when bucket.expires_at <= statement_timestamp() then 1
          else least(bucket.hits + 1, (select lim from input where ord = 1) + 1) end,
        expires_at = case when bucket.expires_at <= statement_timestamp() then excluded.expires_at else bucket.expires_at end
      returning key, hits, expires_at
    ),
    s2 as (
      insert into ${requestRateLimits} as bucket (key, hits, expires_at)
      select key, 1, statement_timestamp() + ${windowSeconds}::int * interval '1 second'
      from input where ord = 2 and key is not null
        and coalesce((select hits from s1), 0) <= (select lim from input where ord = 1)
      on conflict (key) do update set
        hits = case when bucket.expires_at <= statement_timestamp() then 1
          else least(bucket.hits + 1, (select lim from input where ord = 2) + 1) end,
        expires_at = case when bucket.expires_at <= statement_timestamp() then excluded.expires_at else bucket.expires_at end
      returning key, hits, expires_at
    ),
    s3 as (
      insert into ${requestRateLimits} as bucket (key, hits, expires_at)
      select key, 1, statement_timestamp() + ${windowSeconds}::int * interval '1 second'
      from input where ord = 3 and key is not null
        and coalesce((select hits from s1), 0) <= (select lim from input where ord = 1)
        and coalesce((select hits from s2), 0) <= (select lim from input where ord = 2)
      on conflict (key) do update set
        hits = case when bucket.expires_at <= statement_timestamp() then 1
          else least(bucket.hits + 1, (select lim from input where ord = 3) + 1) end,
        expires_at = case when bucket.expires_at <= statement_timestamp() then excluded.expires_at else bucket.expires_at end
      returning key, hits, expires_at
    ),
    s4 as (
      insert into ${requestRateLimits} as bucket (key, hits, expires_at)
      select key, 1, statement_timestamp() + ${windowSeconds}::int * interval '1 second'
      from input where ord = 4 and key is not null
        and coalesce((select hits from s1), 0) <= (select lim from input where ord = 1)
        and coalesce((select hits from s2), 0) <= (select lim from input where ord = 2)
        and coalesce((select hits from s3), 0) <= (select lim from input where ord = 3)
      on conflict (key) do update set
        hits = case when bucket.expires_at <= statement_timestamp() then 1
          else least(bucket.hits + 1, (select lim from input where ord = 4) + 1) end,
        expires_at = case when bucket.expires_at <= statement_timestamp() then excluded.expires_at else bucket.expires_at end
      returning key, hits, expires_at
    )
    select key, hits, greatest(1, ceil(extract(epoch from expires_at - clock_timestamp())))::int as retry_after from s1
    union all
    select key, hits, greatest(1, ceil(extract(epoch from expires_at - clock_timestamp())))::int as retry_after from s2
    union all
    select key, hits, greatest(1, ceil(extract(epoch from expires_at - clock_timestamp())))::int as retry_after from s3
    union all
    select key, hits, greatest(1, ceil(extract(epoch from expires_at - clock_timestamp())))::int as retry_after from s4
  `);
  const byKey = new Map(rows.map(row => [row.key, row]));
  for (const bucket of buckets) {
    const row = byKey.get(bucket.key);
    if (!row) break;
    if (row.hits > bucket.limit) return row.retry_after;
  }
  return undefined;
}

export async function consumeRateLimit(db: Database, key: string, limit: number, windowSeconds: number) {
  return consumeRateLimits(db, [{ key, limit }], windowSeconds);
}

export async function pruneRateLimits(db: Database) {
  await db.execute(sql`
    delete from ${requestRateLimits} where key in (
      select key from ${requestRateLimits} where expires_at <= statement_timestamp()
      order by expires_at limit 10000 for update skip locked
    )
  `);
}
