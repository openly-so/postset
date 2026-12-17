import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { connect } from '../packages/database/index.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required in the migration environment');
const { db, close } = connect(url, 1);
try {
  await migrate(db, { migrationsFolder: 'packages/database/migrations' });
  console.log('Database migrations applied.');
} finally {
  await close();
}
