import { and, eq, inArray, sql } from 'drizzle-orm';
import { tokenHash } from '../auth/secrets.ts';
import { settleCredits } from '../billing/usage.ts';
import type { DatabaseTransaction } from '../database/index.ts';
import { xChatItems, xOperations as operations } from '../database/schema.ts';

export function lockUsage(tx: DatabaseTransaction, organizationId: string) {
  return tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${organizationId}, 36))`);
}

// The webhook is authenticated over its original bytes. Only an exact match to the signed
// event created by our XDK is evidence offline; a sender, timestamp or plaintext is not.
export function echoDigest(webhook: string, conversation: string, encoded: string) {
  return tokenHash(JSON.stringify([webhook, conversation, encoded]));
}

export async function finishSend(tx: DatabaseTransaction, id: string, outcome: 'sent' | 'failed' | 'uncertain', sequence?: string) {
  const [changed] = await tx.update(operations).set({ status: outcome }).where(and(eq(operations.id, id),
    eq(operations.operation, 'x_send'), inArray(operations.status, ['sending','uncertain']))).returning();
  if (!changed) return false;
  if (outcome !== 'uncertain') await settleCredits(tx, id, outcome === 'sent');
  if (sequence && changed.accountId) await tx.delete(xChatItems).where(and(eq(xChatItems.accountId, changed.accountId),
    eq(xChatItems.direction, 'outbound'), eq(xChatItems.sequence, sequence), eq(xChatItems.status, 'pending')));
  await tx.update(xChatItems).set({ status: outcome, sequence }).where(eq(xChatItems.id, id));
  return true;
}
