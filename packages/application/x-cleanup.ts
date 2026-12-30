import { and, eq, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Vault } from '../auth/secrets.ts';
import type { DatabaseTransaction } from '../database/index.ts';
import { xSubscriptions as subs } from '../database/schema.ts';
import { credentialSchema, type Credential } from '../social/provider.ts';

export const cancellation = credentialSchema.extend({ accountId: z.uuid(), rotation: z.uuid().optional() });
type Key = { application: string; externalId: string };
type Cancellation = Pick<typeof subs.$inferSelect, 'id' | 'version' | 'lease' | 'cleanup'>;

// Claim every copy before exchanging a single-use token. A crash or an ambiguous
// response leaves a marker, never a refresh token that another worker might replay.
export async function rotateCleanup(tx: DatabaseTransaction, vault: Vault, key: Key, rotation: string,
  change: { consume: string; cancellation?: Cancellation } | { replace: Credential }) {
  const rows = await tx.select({ id: subs.id, cleanup: subs.cleanup, desired: subs.desired, lease: subs.lease, version: subs.version }).from(subs).where(and(
    eq(subs.application, key.application), eq(subs.externalId, key.externalId), isNotNull(subs.cleanup)))
    .orderBy(subs.id).for('update');
  const expected = 'consume' in change && change.cancellation;
  if (expected && !rows.some(row => row.id === expected.id && !row.desired && row.lease === expected.lease &&
    row.version === expected.version && row.cleanup === expected.cleanup)) return false;
  let changed = false;
  for (const row of rows) {
    const context = `x-cleanup:${row.id}`;
    const grant = cancellation.parse(JSON.parse(await vault.open(row.cleanup!, context)));
    if ('consume' in change ? grant.refreshToken !== change.consume : grant.rotation !== rotation) continue;
    const next = 'consume' in change ? { ...grant, rotation, refreshToken: undefined }
      : { ...change.replace, accountId: grant.accountId };
    await tx.update(subs).set({ cleanup: await vault.seal(JSON.stringify(next), context) }).where(eq(subs.id, row.id));
    changed = true;
  }
  return changed;
}
