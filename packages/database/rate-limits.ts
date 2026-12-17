import { sql } from 'drizzle-orm';
import type { Database } from './index.ts';
import { requestRateLimits } from './schema.ts';

export async function consumeRateLimit(db: Database, key: string, limit: number, windowSeconds: number) {
  const [result] = await db.execute<{ hits: number; retry_after: number }>(sql`
    insert into ${requestRateLimits} as bucket (key, hits, expires_at)
    values (${key}, 1, statement_timestamp() + ${windowSeconds}::int * interval '1 second')
    on conflict (key) do update set
      hits = case when bucket.expires_at <= statement_timestamp() then 1
        else least(bucket.hits + 1, ${limit + 1}) end,
      expires_at = case when bucket.expires_at <= statement_timestamp() then excluded.expires_at else bucket.expires_at end
    returning hits, greatest(1, ceil(extract(epoch from expires_at - clock_timestamp())))::int as retry_after
  `);
  return result.hits > limit ? result.retry_after : undefined;
}

export async function pruneRateLimits(db: Database) {
  await db.execute(sql`
    delete from ${requestRateLimits} where key in (
      select key from ${requestRateLimits} where expires_at <= statement_timestamp()
      order by expires_at limit 10000 for update skip locked
    )
  `);
}
