import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.ts';
import { instrumentPostgres } from './timing.ts';
import { prepareWorkerDriver } from './driver.ts';
import { clearRequestCache, inDeliveryCache } from './request-cache.ts';

export function connect(url: string, poolSize = 10, runtime: 'node' | 'worker' = 'node') {
  const worker = runtime === 'worker';
  const sql = postgres(url, { max: poolSize, prepare: !worker, fetch_types: !worker, connect_timeout: 8, idle_timeout: 20, onnotice: () => {} });
  if (worker) prepareWorkerDriver(sql);
  instrumentPostgres(sql);
  const db = drizzle(sql, { schema });
  const transaction = db.transaction.bind(db);
  db.transaction = (async (...args: unknown[]) => {
    try {
      return await (transaction as (...values: unknown[]) => Promise<unknown>)(...args);
    } finally {
      if (!inDeliveryCache()) clearRequestCache();
    }
  }) as typeof db.transaction;
  return { db, close: () => sql.end({ timeout: 5 }) };
}

export type Database = ReturnType<typeof connect>['db'];
export type DatabaseTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
