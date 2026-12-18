import { and, eq, inArray, ne, notInArray, or, sql } from 'drizzle-orm';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import * as schema from '../database/schema.ts';
import { storeSubscription, type Billing } from '../billing/service.ts';
import { AppError, type Human } from './identity.ts';
import { closeWorkspace } from './workspace-lifecycle.ts';

const { auditLogs, billingSubscriptions, invitations, organizationMemberships: memberships, organizations, users, workspaces } = schema;

/** How recently the person must have signed in. Covers password, passkey, Google and email code alike. */
const freshness = 10 * 60_000;
/** The email code types Better Auth's emailOTP plugin stores as `${type}-otp-${email}`. */
const otpTypes = ['sign-in', 'email-verification', 'forget-password'];
/** Stripe statuses that no longer bill and can't be canceled again. */
const ended = ['canceled', 'incomplete_expired'];

type Store = Database | DatabaseTransaction;
type Scope = 'none' | 'sole' | 'shared';
type Subscription = Awaited<ReturnType<Billing['stripe']['subscription']>>;

async function situation(db: Store, userId: string, lock = false) {
  const query = db.select().from(memberships).where(eq(memberships.userId, userId));
  const [membership] = lock ? await query.for('update') : await query;
  if (!membership) return { membership, scope: 'none' as Scope, blocked: false };
  // Serializes deletions and new members joining the same organization.
  if (lock) await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, membership.organizationId)).for('update');
  const [counts] = await db.select({
    others: sql<number>`count(*)::int`, admins: sql<number>`(count(*) filter (where ${memberships.role} = 'admin'))::int`,
  }).from(memberships).where(and(eq(memberships.organizationId, membership.organizationId), ne(memberships.userId, userId)));
  const others = counts?.others ?? 0;
  return {
    membership, scope: (others ? 'shared' : 'sole') as Scope,
    blocked: membership.role === 'admin' && others > 0 && !counts?.admins,
  };
}

function requireAnotherAdmin(blocked: boolean) {
  if (blocked) throw new AppError(409, 'Make another member an Admin before deleting your account.', 'sole_admin');
}

/** What deleting the account would do, so the confirmation can describe it before anything changes. */
export async function deletionPreview(db: Database, human: Human) {
  if (human.delegation) throw new AppError(403, 'This endpoint requires a human session.');
  const { scope, blocked } = await situation(db, human.id);
  return { scope, blocked };
}

async function cancelSubscriptions(db: Database, organizationId: string, billing: Billing) {
  const live = await db.select({ id: billingSubscriptions.id }).from(billingSubscriptions)
    .where(and(eq(billingSubscriptions.organizationId, organizationId), notInArray(billingSubscriptions.status, ended)));
  const canceled: Subscription[] = [];
  for (const { id } of live) {
    try {
      canceled.push(await billing.stripe.cancelSubscription(id, `postset:account-deletion:${id}`));
    } catch {
      // A retry after a lost response finds the subscription already canceled.
      const current = await billing.stripe.subscription(id).catch(() => undefined);
      if (current?.status !== 'canceled') throw new AppError(502, 'Your subscription could not be canceled. Nothing was deleted. Try again.', 'billing_unavailable');
      canceled.push(current);
    }
  }
  return canceled;
}

async function leave(tx: DatabaseTransaction, userId: string, organizationId: string) {
  // Invitations point at the inviter's membership, and inbox assignments at the assignee's.
  await tx.delete(invitations).where(and(eq(invitations.organizationId, organizationId), eq(invitations.createdBy, userId)));
  await tx.update(schema.inboxThreads).set({ assignedTo: null })
    .where(and(eq(schema.inboxThreads.organizationId, organizationId), eq(schema.inboxThreads.assignedTo, userId)));
  await tx.delete(memberships).where(eq(memberships.userId, userId));
}

async function closeOrganization(tx: DatabaseTransaction, organizationId: string) {
  const owned = await tx.select().from(workspaces).where(eq(workspaces.organizationId, organizationId)).for('update');
  for (const workspace of owned) await closeWorkspace(tx, workspace);
  await tx.delete(schema.webhookEndpoints).where(eq(schema.webhookEndpoints.organizationId, organizationId));
  await tx.update(schema.workspaceTransfers).set({ status: 'canceled', finishedAt: new Date() }).where(and(
    eq(schema.workspaceTransfers.toOrganizationId, organizationId), eq(schema.workspaceTransfers.status, 'pending')));
}

/** Replaces the person with an anonymous record that other rows can keep pointing at, and removes every way to sign in. */
async function tombstone(tx: DatabaseTransaction, userId: string) {
  const [user] = await tx.select({ email: users.email }).from(users).where(eq(users.id, userId)).for('update');
  if (!user) throw new AppError(404, 'Account not found.');
  const email = user.email.toLowerCase();
  await tx.update(users).set({
    name: 'Deleted user', email: `deleted-${userId}@deleted.invalid`, image: null, emailVerified: false, twoFactorEnabled: false, updatedAt: new Date(),
  }).where(eq(users.id, userId));
  await tx.delete(schema.sessions).where(eq(schema.sessions.userId, userId));
  await tx.delete(schema.authAccounts).where(eq(schema.authAccounts.userId, userId));
  await tx.delete(schema.passkeys).where(eq(schema.passkeys.userId, userId));
  await tx.delete(schema.twoFactors).where(eq(schema.twoFactors.userId, userId));
  // Email codes are keyed by the exact address, email change codes by the user id, and password reset links carry the user id.
  await tx.delete(schema.verifications).where(or(
    inArray(sql`lower(${schema.verifications.identifier})`, [email, ...otpTypes.map(type => `${type}-otp-${email}`)]),
    sql`starts_with(${schema.verifications.identifier}, ${`change-email-otp-${userId}:`})`,
    and(sql`${schema.verifications.identifier} like 'reset-password:%'`, eq(schema.verifications.value, userId)),
  ));
  await tx.delete(schema.emailDeliveries).where(eq(sql`lower(${schema.emailDeliveries.recipient})`, email));
  await tx.delete(schema.userPreferences).where(eq(schema.userPreferences.userId, userId));
  await tx.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, userId));
  await tx.delete(schema.notifications).where(eq(schema.notifications.userId, userId));
  await tx.delete(schema.inboxReadMarks).where(eq(schema.inboxReadMarks.userId, userId));
  await tx.delete(schema.maintenanceTokens).where(eq(schema.maintenanceTokens.userId, userId));
  await tx.delete(schema.socialDiscovery).where(eq(schema.socialDiscovery.userId, userId));
  await tx.delete(schema.blueskyAuthorizations).where(eq(schema.blueskyAuthorizations.userId, userId));
  await tx.delete(schema.oauthInteractions).where(eq(schema.oauthInteractions.userId, userId));
  // Only this person could accept or still vouch for these.
  await tx.update(schema.workspaceTransfers).set({ status: 'canceled', finishedAt: new Date() }).where(and(
    eq(schema.workspaceTransfers.status, 'pending'),
    or(eq(schema.workspaceTransfers.recipientId, userId), eq(schema.workspaceTransfers.senderId, userId))));
}

/**
 * Deletes the signed-in person's account right away. A sole member closes the whole organization: its subscription
 * is canceled and every workspace goes to the purge queue. In a shared organization the person only leaves.
 */
export async function deleteAccount(db: Database, human: Human, input: { email: string; sessionCreatedAt: Date }, billing?: Billing) {
  if (human.delegation) throw new AppError(403, 'This endpoint requires a human session.');
  if (input.email.trim().toLowerCase() !== human.email.toLowerCase()) throw new AppError(400, 'Type your email exactly as shown.', 'invalid_input');
  if (Date.now() - input.sessionCreatedAt.getTime() > freshness) {
    throw new AppError(403, 'Sign in again to delete your account.', 'reauthentication_required');
  }
  const before = await situation(db, human.id);
  requireAnotherAdmin(before.blocked);
  // Stripe goes first so a failure leaves everything as it was.
  const canceled = before.scope === 'sole' && billing ? await cancelSubscriptions(db, before.membership!.organizationId, billing) : [];
  await db.transaction(async tx => {
    const { membership, scope, blocked } = await situation(tx, human.id, true);
    requireAnotherAdmin(blocked);
    if (scope !== before.scope || membership?.organizationId !== before.membership?.organizationId) {
      throw new AppError(409, 'Your organization changed while deleting your account. Try again.', 'conflict');
    }
    const organizationId = membership?.organizationId ?? null;
    for (const subscription of canceled) await storeSubscription(tx, organizationId!, subscription);
    if (organizationId && scope === 'sole') await closeOrganization(tx, organizationId);
    if (organizationId) await leave(tx, human.id, organizationId);
    if (organizationId && scope === 'sole') {
      await tx.update(organizations).set({ status: 'deleted', name: 'Deleted organization', slug: `deleted-${organizationId}`, updatedAt: new Date() })
        .where(eq(organizations.id, organizationId));
    }
    await tombstone(tx, human.id);
    await tx.insert(auditLogs).values({ organizationId, actorId: human.id, action: 'account.deleted', subjectId: human.id, data: { scope } });
  });
}
