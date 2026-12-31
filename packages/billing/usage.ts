import { and, asc, eq, gt, lte, sql } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/index.ts';
import { creditBuckets, creditLedger, creditReservations } from '../database/schema.ts';
import { pauseUnaffordable } from './x-pause.ts';

type Operation = typeof creditReservations.$inferSelect.operation;
type Allocation = { bucketId: string; amount: number };

export async function reserveCredits(tx: DatabaseTransaction, values: {
  id: string; organizationId: string; subjectId: string; operation: Operation; provider: string; policy: string; cost: number;
}) {
  if (values.cost === 0) return true;
  // Match the receive/send lock order before reserving shared buckets and pausing any accounts.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${values.organizationId}, 36))`);
  const instant = new Date();
  const [reservationRows, buckets] = await Promise.all([
    tx.select({ status: creditReservations.status }).from(creditReservations)
      .where(eq(creditReservations.id, values.id)).for('update'),
    tx.select().from(creditBuckets).where(and(eq(creditBuckets.organizationId, values.organizationId),
      lte(creditBuckets.startsAt, instant), gt(creditBuckets.expiresAt, instant), gt(creditBuckets.available, 0)))
      .orderBy(asc(creditBuckets.expiresAt), asc(creditBuckets.id)).for('update'),
  ]);
  const [reservation] = reservationRows;
  if (reservation) return reservation.status === 'reserved';
  if (buckets.reduce((total, bucket) => total + bucket.available, 0) < values.cost) return false;
  const parts: Allocation[] = [];
  let remaining = values.cost;
  for (const bucket of buckets) {
    const amount = Math.min(bucket.available, remaining);
    if (!amount) break;
    parts.push({ bucketId: bucket.id, amount });
    remaining -= amount;
  }
  const [claimed] = await tx.insert(creditReservations).values({ ...values, allocations: parts }).onConflictDoNothing().returning();
  if (!claimed) return false;
  await Promise.all(parts.flatMap(part => [
    tx.update(creditBuckets).set({ available: sql`${creditBuckets.available} - ${part.amount}` }).where(eq(creditBuckets.id, part.bucketId)),
    tx.insert(creditLedger).values({
      organizationId: values.organizationId, bucketId: part.bucketId, operation: `reserve:${values.id}:${part.bucketId}`,
      amount: -part.amount, reason: 'usage_reservation',
    }),
  ]));
  await pauseUnaffordable(tx, values.organizationId);
  return true;
}

export async function settleCredits(tx: DatabaseTransaction, id: string, captured: boolean) {
  const [reservation] = await tx.update(creditReservations).set({ status: captured ? 'captured' : 'released', settledAt: new Date() })
    .where(and(eq(creditReservations.id, id), eq(creditReservations.status, 'reserved'))).returning();
  if (!reservation) return;
  for (const part of reservation.allocations) {
    if (!captured) await tx.update(creditBuckets).set({ available: sql`${creditBuckets.available} + ${part.amount}` })
      .where(and(eq(creditBuckets.id, part.bucketId), eq(creditBuckets.organizationId, reservation.organizationId)));
    await tx.insert(creditLedger).values({
      organizationId: reservation.organizationId, bucketId: part.bucketId,
      operation: `settle:${id}:${part.bucketId}`, amount: captured ? 0 : part.amount,
      reason: captured ? 'usage_captured' : 'usage_released',
    });
  }
}

export async function reconcileCredits(tx: DatabaseTransaction, organizationId: string, subjectId: string, operation: Operation, captured: boolean) {
  const reservations = await tx.select({ id: creditReservations.id }).from(creditReservations).where(and(
    eq(creditReservations.organizationId, organizationId), eq(creditReservations.subjectId, subjectId),
    eq(creditReservations.operation, operation), eq(creditReservations.status, 'reserved'),
  ));
  for (const item of reservations) await settleCredits(tx, item.id, captured);
}
