import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.ts';
import { instrumentPostgres } from './timing.ts';

export function connect(url: string, poolSize = 10, runtime: 'node' | 'worker' = 'node') {
  void runtime;
  const sql = postgres(url, { max: poolSize, prepare: false, fetch_types: false, connect_timeout: 8, idle_timeout: 20, onnotice: () => {} });
  instrumentPostgres(sql);
  return { db: drizzle(sql, { schema }), close: () => sql.end({ timeout: 5 }) };
}

export type Database = ReturnType<typeof connect>['db'];
export type DatabaseTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];
