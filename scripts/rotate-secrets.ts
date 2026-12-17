import { rotateStoredSecrets } from '../packages/auth/rotate-secrets.ts';
import { createVault } from '../packages/auth/secrets.ts';
import { connect } from '../packages/database/index.ts';

async function main() {
  const { DATABASE_URL, POSTSET_ENCRYPTION_KEY, POSTSET_PREVIOUS_ENCRYPTION_KEY } = process.env;
  if (!DATABASE_URL || !POSTSET_ENCRYPTION_KEY || !POSTSET_PREVIOUS_ENCRYPTION_KEY) {
    console.error('Set DATABASE_URL, POSTSET_ENCRYPTION_KEY and POSTSET_PREVIOUS_ENCRYPTION_KEY before rotating secrets.');
    process.exitCode = 1;
    return;
  }
  const vault = await createVault(POSTSET_ENCRYPTION_KEY, POSTSET_PREVIOUS_ENCRYPTION_KEY);
  const { db, close } = connect(DATABASE_URL, 2);
  try {
    const session = await db.$client.reserve();
    try {
      const [{ locked }] = await session<{ locked: boolean }[]>`select pg_try_advisory_lock(810015, 2) as locked`;
      if (!locked) {
        console.error('A rotation is already running.');
        process.exitCode = 1;
        return;
      }
      try {
        const count = await rotateStoredSecrets(db, vault);
        console.log(`Reciphered ${count} stored secrets.`);
      } finally {
        await session`select pg_advisory_unlock(810015, 2)`;
      }
    } finally {
      session.release();
    }
  } finally {
    await close();
  }
}

await main().catch(() => {
  // PostgreSQL errors can contain parameter values.
  console.error('Rotation stopped. Check database access and the encryption keys, then rerun the command with the same keys.');
  process.exitCode = 1;
});
