import { and, desc, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import { Temporal } from '@js-temporal/polyfill';
import { z } from 'zod';
import { AppError, adminFor, type Human } from '../application/identity.ts';
import { type Interval, type Plan, plans } from '../contracts/billing.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { billingCustomers, billingSubscriptions, creditBuckets, creditLedger, planPrices, stripeEvents } from '../database/schema.ts';
import type { StripeConfig } from './config.ts';
import { stripeClient, type Stripe } from './stripe.ts';

export const stripeEventTypes = [
  'checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated',
  'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed',
] as const;
const eventSchema = z.object({
  id: z.string().regex(/^evt_[a-zA-Z0-9]+$/), type: z.string(), livemode: z.boolean(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});

type Store = Database | DatabaseTransaction;
type Subscription = Awaited<ReturnType<Stripe['subscription']>>;
type Price = typeof planPrices.$inferSelect;
type Billing = { config: StripeConfig; stripe: Stripe; appUrl: string };
const active = ['trialing', 'active'];

export async function registerCatalog(tx: DatabaseTransaction, config: StripeConfig) {
  for (const [plan, item] of Object.entries(plans) as [Plan, typeof plans[Plan]][]) {
    for (const interval of ['month', 'year'] as const) {
      const expected = { stripePriceId: config.prices[plan][interval], amount: item[interval] * 100 };
      const [price] = await tx.insert(planPrices).values({ plan, interval, currency: 'usd', ...expected })
        .onConflictDoNothing().returning();
      const existing = price ?? (await tx.select().from(planPrices).where(and(eq(planPrices.plan, plan), eq(planPrices.interval, interval))))[0];
      if (!existing || existing.stripePriceId !== expected.stripePriceId || existing.amount !== expected.amount) {
        throw new AppError(409, 'Stripe catalog differs from the configured prices.');
      }
    }
  }
}

export async function entitlement(db: Store, organizationId: string, mode: 'self-hosted' | 'cloud', meteringConfigured = false) {
  if (mode === 'self-hosted') return { publishing: true, inbox: true, workspaceLimit: null };
  const subscription = await currentSubscription(db, organizationId);
  const plan = subscription ? plans[subscription.price.plan] : undefined;
  return { publishing: !!plan && meteringConfigured, inbox: plan?.inbox ?? false, workspaceLimit: plan ? plan.workspaces : 1 };
}

async function currentSubscription(db: Store, organizationId: string) {
  const [record] = await db.select({ subscription: billingSubscriptions, price: planPrices })
    .from(billingSubscriptions).innerJoin(planPrices, eq(billingSubscriptions.stripePriceId, planPrices.stripePriceId))
    .where(and(eq(billingSubscriptions.organizationId, organizationId), inArray(billingSubscriptions.status, active),
      gt(billingSubscriptions.endsAt, new Date())))
    .orderBy(desc(billingSubscriptions.startsAt)).limit(1);
  return record;
}

export async function billingState(db: Database, human: Human) {
  const admin = await adminFor(db, human);
  await accrueMonthlyCredits(db, admin.organizationId);
  const [record, credits] = await Promise.all([
    currentSubscription(db, admin.organizationId),
    db.select({ amount: sql<number>`coalesce(sum(${creditBuckets.available}), 0)::integer` }).from(creditBuckets).where(and(
      eq(creditBuckets.organizationId, admin.organizationId), lte(creditBuckets.startsAt, new Date()), gt(creditBuckets.expiresAt, new Date()),
    )),
  ]);
  return { catalog: plans, subscription: record ? {
    plan: record.price.plan, interval: record.price.interval, status: record.subscription.status,
    endsAt: record.subscription.endsAt, trialEnd: record.subscription.trialEnd,
  } : null, credits: credits[0]?.amount ?? 0 };
}

export async function startCheckout(db: Database, human: Human, plan: Plan, interval: Interval, billing: Billing) {
  const admin = await adminFor(db, human);
  return db.transaction(async tx => {
    await tx.insert(billingCustomers).values({ organizationId: admin.organizationId }).onConflictDoNothing();
    const [row] = await tx.select().from(billingCustomers).where(eq(billingCustomers.organizationId, admin.organizationId)).for('update');
    if (await currentSubscription(tx, admin.organizationId)) throw new AppError(409, 'Manage your existing subscription in the billing portal.');
    await registerCatalog(tx, billing.config);
    const customer = row.stripeCustomerId ?? (await billing.stripe.customer(admin.organizationId, admin.name)).id;
    const now = new Date();
    if (row.checkoutId) {
      const prior = await billing.stripe.checkoutStatus(row.checkoutId);
      if (prior?.status === 'complete') throw new AppError(409, 'Stripe is confirming this subscription. Refresh Billing shortly.');
      if (prior?.status === 'open' && prior.url) {
        if (row.checkoutPlan !== plan || row.checkoutInterval !== interval) throw new AppError(409, 'Complete the open Stripe Checkout or wait for it to expire before choosing another plan.');
        return { url: prior.url };
      }
    }
    const [past] = await tx.select({ id: billingSubscriptions.id }).from(billingSubscriptions)
      .where(eq(billingSubscriptions.organizationId, admin.organizationId)).limit(1);
    // Repeated clicks use the same Stripe idempotency key even if a response was lost.
    const window = Math.floor(now.getTime() / 3600000);
    const checkout = await billing.stripe.checkout(customer, billing.config.prices[plan][interval],
      admin.organizationId, billing.appUrl, `postset:checkout:v2:${admin.organizationId}:${plan}:${interval}:${window}`, !past);
    await tx.update(billingCustomers).set({
      stripeCustomerId: customer, checkoutId: checkout.id, checkoutPlan: plan, checkoutInterval: interval, checkoutAt: now,
    }).where(eq(billingCustomers.organizationId, admin.organizationId));
    return { url: checkout.url };
  });
}

export async function billingPortal(db: Database, human: Human, billing: Billing) {
  const admin = await adminFor(db, human);
  const [row] = await db.select().from(billingCustomers).where(eq(billingCustomers.organizationId, admin.organizationId));
  if (!row?.stripeCustomerId) throw new AppError(409, 'Complete Stripe Checkout before opening the billing portal.');
  return billing.stripe.portal(row.stripeCustomerId, billing.appUrl);
}

function stripeSubscriptionId(type: string, object: Record<string, unknown>) {
  if (type.startsWith('customer.subscription.')) return object.id;
  const invoice = z.object({ parent: z.object({ subscription_details: z.object({ subscription: z.string() }).nullish() }).nullish() })
    .safeParse(object);
  return object.subscription ?? (invoice.success ? invoice.data.parent?.subscription_details?.subscription : undefined);
}

function addMonth(anchor: Date, count: number) {
  return new Date(Temporal.Instant.fromEpochMilliseconds(anchor.getTime()).toZonedDateTimeISO('UTC').add({ months: count }).epochMilliseconds);
}

async function grantCredits(tx: DatabaseTransaction, organizationId: string, subscription: typeof billingSubscriptions.$inferSelect, price: Price, now: Date) {
  let startsAt = subscription.startsAt;
  let expiresAt = subscription.endsAt;
  let amount: number = plans[price.plan].credits;
  const trial = subscription.status === 'trialing' && subscription.trialStart && subscription.trialEnd;
  if (trial && subscription.trialStart && subscription.trialEnd) {
    startsAt = subscription.trialStart;
    expiresAt = subscription.trialEnd;
    amount = 30;
  } else if (subscription.status !== 'active') return;
  if (!trial && price.interval === 'year') {
    for (let month = 1; month <= 12; month++) {
      const boundary = addMonth(subscription.startsAt, month);
      if (boundary > now) {
        startsAt = addMonth(subscription.startsAt, month - 1);
        expiresAt = new Date(Math.min(expiresAt.getTime(), boundary.getTime()));
        break;
      }
    }
  }
  if (startsAt > now || expiresAt <= now || expiresAt <= startsAt) return;
  const key = trial ? 'trial' : `monthly:${subscription.id}:${startsAt.toISOString()}`;
  const [bucket] = await tx.insert(creditBuckets).values({
    organizationId, key, kind: trial ? 'trial' : 'standard', granted: amount, available: amount, startsAt, expiresAt,
  }).onConflictDoNothing().returning();
  if (bucket) await tx.insert(creditLedger).values({
    organizationId, bucketId: bucket.id, operation: `grant:${key}`, amount, reason: trial ? 'trial' : 'monthly_allocation',
  });
}

export async function accrueMonthlyCredits(db: Database, organizationId: string) {
  await db.transaction(async tx => {
    const [locked] = await tx.select().from(billingCustomers).where(eq(billingCustomers.organizationId, organizationId)).for('update');
    if (!locked) return;
    const current = await currentSubscription(tx, organizationId);
    if (current) await grantCredits(tx, organizationId, current.subscription, current.price, new Date());
  });
}

export async function applyStripeEvent(db: Database, payload: unknown, billing: Billing) {
  const event = eventSchema.parse(payload);
  if (event.livemode !== billing.config.livemode) return;
  if (!(stripeEventTypes as readonly string[]).includes(event.type)) return;
  const suppliedId = stripeSubscriptionId(event.type, event.data.object);
  if (typeof suppliedId !== 'string' || !/^sub_[A-Za-z0-9]+$/.test(suppliedId)) return;
  const customer = event.data.object.customer;
  if (typeof customer !== 'string' || !/^cus_[A-Za-z0-9]+$/.test(customer)) return;
  await db.transaction(async tx => {
    const [prior] = await tx.select({ id: stripeEvents.id }).from(stripeEvents).where(eq(stripeEvents.id, event.id));
    if (prior) return;
    const [owner] = await tx.select().from(billingCustomers).where(eq(billingCustomers.stripeCustomerId, customer)).for('update');
    if (!owner) return; // A shared Stripe sandbox can emit events for other products.
    const [receipt] = await tx.insert(stripeEvents).values({ id: event.id, type: event.type, organizationId: owner.organizationId })
      .onConflictDoNothing().returning();
    if (!receipt) return;
    await registerCatalog(tx, billing.config);
    const actual: Subscription = await billing.stripe.subscription(suppliedId);
    if (actual.customer !== customer) throw new AppError(400, 'Stripe customer mismatch.');
    const item = actual.items.data[0];
    const [price] = await tx.select().from(planPrices).where(eq(planPrices.stripePriceId, item.price.id));
    if (!price) return;
    const fields = {
      stripePriceId: price.stripePriceId, status: actual.status, updatedAt: new Date(),
      startsAt: new Date(item.current_period_start * 1000), endsAt: new Date(item.current_period_end * 1000),
      trialStart: actual.trial_start ? new Date(actual.trial_start * 1000) : null,
      trialEnd: actual.trial_end ? new Date(actual.trial_end * 1000) : null, cancelAtPeriodEnd: actual.cancel_at_period_end,
    };
    const [subscription] = await tx.insert(billingSubscriptions).values({ id: actual.id, organizationId: owner.organizationId, ...fields })
      .onConflictDoUpdate({ target: billingSubscriptions.id, set: fields, setWhere: eq(billingSubscriptions.organizationId, owner.organizationId) })
      .returning();
    if (!subscription) throw new AppError(409, 'Stripe subscription organization mismatch.');
    if (event.type === 'checkout.session.completed' && owner.checkoutId === event.data.object.id) {
      await tx.update(billingCustomers).set({ checkoutId: null, checkoutAt: null, checkoutPlan: null, checkoutInterval: null })
        .where(eq(billingCustomers.organizationId, owner.organizationId));
    }
    await grantCredits(tx, owner.organizationId, subscription, price, new Date());
  });
}

export function billingService(config: StripeConfig, appUrl: string): Billing {
  return { config, appUrl, stripe: stripeClient(config) };
}
