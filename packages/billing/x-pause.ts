import { and, eq, gt, lte, sql } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/index.ts';
import { creditBuckets, notifications, organizationMemberships, xChatAccess } from '../database/schema.ts';

// Called under the same bucket locks as publishing. A later credit grant never reverses this transition.
export async function pauseUnaffordable(tx: DatabaseTransaction, organizationId: string) {
  const now = new Date();
  const available = tx.select({ total: sql<number>`coalesce(sum(${creditBuckets.available}),0)` }).from(creditBuckets)
    .where(and(eq(creditBuckets.organizationId, organizationId), lte(creditBuckets.startsAt, now), gt(creditBuckets.expiresAt, now)));
  const paused = await tx.update(xChatAccess).set({ state: 'paused', updatedAt: now }).where(and(
    eq(xChatAccess.organizationId, organizationId), eq(xChatAccess.state, 'active'), gt(xChatAccess.cost, 0),
    sql`${xChatAccess.cost} > (${available})`)).returning();
  if (!paused.length) return;
  const managers = await tx.select({ userId: organizationMemberships.userId }).from(organizationMemberships)
    .where(and(eq(organizationMemberships.organizationId, organizationId), eq(organizationMemberships.role, 'admin')));
  for (const { workspaceId, accountId, period } of paused) {
    if (managers.length) await tx.insert(notifications).values(managers.map(({ userId }) => ({ userId, workspaceId,
      key: `x-pause:${period}`, event: 'x_chat_paused', title: 'X direct messages paused',
      body: 'Add credits and explicitly reactivate direct messages in Accounts. Messages during the pause will not be imported.',
      url: `/?settings=accounts&workspace=${workspaceId}&xChat=${accountId}` }))).onConflictDoNothing();
    await tx.execute(sql`select pg_notify('postset_events', ${JSON.stringify({ workspaceId, organizationId, accountId, inbox: true })})`);
  }
}
