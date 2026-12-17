import { setTimeout } from 'node:timers/promises';
import { connect } from '../packages/database/index.ts';
import { sql } from 'drizzle-orm';

const [command] = process.argv.slice(2);
if (!process.env.DATABASE_URL) {
  const { POSTGRES_USER, POSTGRES_DB, POSTGRES_PASSWORD } = process.env;
  if (!POSTGRES_DB || !POSTGRES_USER || !POSTGRES_PASSWORD) {
    throw new Error('Set DATABASE_URL or configure the bundled PostgreSQL instance');
  }
  const database = new URL('postgresql://postgres:5432');
  database.username = POSTGRES_USER;
  database.password = POSTGRES_PASSWORD;
  database.pathname = POSTGRES_DB;
  process.env.DATABASE_URL = database.href;
}
if (command === 'web') {
  await import('../apps/api/node.ts');
} else if (command === 'worker') {
  await import('../apps/worker/node.ts');
} else if (command === 'migrate') {
  const { db, close } = connect(process.env.DATABASE_URL, 1);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await db.execute(sql`select 1`);
        break;
      } catch {
        if (attempt === 19) throw new Error('PostgreSQL unavailable for migrations');
        await setTimeout(1500);
      }
    }
  } finally {
    await close();
  }
  await import('./migrate.ts');
} else if (command === 'rotate-secrets') {
  await import('./rotate-secrets.ts');
} else if (command === 'maintenance') {
  process.argv.splice(2, 1);
  await import('./maintenance.ts');
} else {
  throw new Error('Unknown Postset service');
}
