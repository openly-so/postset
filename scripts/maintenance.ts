import { issueMaintenanceToken } from '../packages/application/identity.ts';
import { connect } from '../packages/database/index.ts';

const [command, email] = process.argv.slice(2);
const url = process.env.DATABASE_URL;
const appUrl = process.env.APP_URL;
if (!url || !appUrl || (command !== 'bootstrap' && command !== 'reset') || (command === 'reset' && !email)) {
  throw new Error('Usage: maintenance bootstrap | maintenance reset <email>. Set APP_URL and DATABASE_URL.');
}
if (!process.stdout.isTTY && !process.env.POSTSET_MAINTENANCE_PIPE) {
    throw new Error('Use an interactive terminal to receive the one-use link');
  }
const { db, close } = connect(url, 1);
try {
  const token = await issueMaintenanceToken(db, command, email);
  const link = new URL(command === 'bootstrap' ? '/signup' : '/reset-password', appUrl);
  link.hash = `token=${token}`;
  process.stdout.write(`${link.href}\n`);
} finally {
  await close();
}
