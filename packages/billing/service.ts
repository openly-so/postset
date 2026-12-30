import { and, desc, eq, gt, inArray, isNull, lte, sql } from 'drizzle-orm';
import { Temporal } from '@js-temporal/polyfill';
import { z } from 'zod';
import { AppError, adminFor, type Human } from '../application/identity.ts';
import { type Interval, type Plan, plans } from '../contracts/billing.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { billingCustomers, billingSubscriptions, creditBuckets, creditLedger, planPrices, stripeEvents, workspaces, xChatAccess, xReferences } from '../database/schema.ts';
import type { StripeConfig } from './config.ts';
import { memoize } from '../database/request-cache.ts';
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
export type Billing = { config: StripeConfig; stripe: Stripe; appUrl: string };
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
  if (mode === 'self-hosted') return { publishing: true, inbox: true, xChat: true, workspaceLimit: null, plan: null, interval: null };
  const subscription = await subscriptionFor(db, organizationId);
  const plan = subscription ? plans[subscription.price.plan] : undefined;
  return { publishing: !!plan && meteringConfigured, inbox: plan?.inbox ?? false, xChat: !!plan, workspaceLimit: plan ? plan.workspaces : 1,
    plan: subscription?.price.plan ?? null, interval: subscription?.price.interval ?? null };
}

async function currentSubscription(db: Store, organizationId: string) {
  const [record] = await db.select({ subscription: billingSubscriptions, price: planPrices })
    .from(billingSubscriptions).innerJoin(planPrices, eq(billingSubscriptions.stripePriceId, planPrices.stripePriceId))
    .where(and(eq(billingSubscriptions.organizationId, organizationId), inArray(billingSubscriptions.status, active),
      gt(billingSubscriptions.endsAt, new Date())))
    .orderBy(desc(billingSubscriptions.startsAt)).limit(1);
  return record;
}

function subscriptionFor(db: Store, organizationId: string, options?: { inTransaction?: boolean }) {
  return memoize(`subscription:${organizationId}`, () => currentSubscription(db, organizationId), { db, inTransaction: options?.inTransaction });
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

function creditGrant(subscription: typeof billingSubscriptions.$inferSelect, price: Price, now: Date) {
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
  return { key, kind: trial ? 'trial' as const : 'standard' as const, granted: amount, available: amount, startsAt, expiresAt,
    reason: trial ? 'trial' : 'monthly_allocation' };
}

async function grantCredits(tx: DatabaseTransaction, organizationId: string, subscription: typeof billingSubscriptions.$inferSelect, price: Price, now: Date) {
  const grant = creditGrant(subscription, price, now);
  if (!grant) return;
  const [bucket] = await tx.insert(creditBuckets).values({
    organizationId, key: grant.key, kind: grant.kind, granted: grant.granted, available: grant.available, startsAt: grant.startsAt, expiresAt: grant.expiresAt,
  }).onConflictDoNothing().returning();
  if (bucket) await tx.insert(creditLedger).values({
    organizationId, bucketId: bucket.id, operation: `grant:${grant.key}`, amount: grant.granted, reason: grant.reason,
  });
}

export async function accrueMonthlyCredits(db: Database, organizationId: string) {
  const current = await subscriptionFor(db, organizationId);
  if (!current) return;
  const grant = creditGrant(current.subscription, current.price, new Date());
  if (!grant) return;
  const [existing] = await db.select({ id: creditBuckets.id }).from(creditBuckets)
    .where(and(eq(creditBuckets.organizationId, organizationId), eq(creditBuckets.key, grant.key))).limit(1);
  if (existing) return;
  await db.transaction(async tx => {
    const [locked] = await tx.select().from(billingCustomers).where(eq(billingCustomers.organizationId, organizationId)).for('update');
    if (!locked) return;
    const latest = await currentSubscription(tx, organizationId);
    if (latest) await grantCredits(tx, organizationId, latest.subscription, latest.price, new Date());
  });
}

/** Mirrors one Stripe subscription into Postset. Returns nothing when its price isn't in the catalog. */
export async function storeSubscription(tx: DatabaseTransaction, organizationId: string, actual: Subscription) {
  const item = actual.items.data[0];
  const [price] = await tx.select().from(planPrices).where(eq(planPrices.stripePriceId, item.price.id));
  if (!price) return undefined;
  const fields = {
    stripePriceId: price.stripePriceId, status: actual.status, updatedAt: new Date(),
    startsAt: new Date(item.current_period_start * 1000), endsAt: new Date(item.current_period_end * 1000),
    trialStart: actual.trial_start ? new Date(actual.trial_start * 1000) : null,
    trialEnd: actual.trial_end ? new Date(actual.trial_end * 1000) : null, cancelAtPeriodEnd: actual.cancel_at_period_end,
  };
  const [subscription] = await tx.insert(billingSubscriptions).values({ id: actual.id, organizationId, ...fields })
    .onConflictDoUpdate({ target: billingSubscriptions.id, set: fields, setWhere: eq(billingSubscriptions.organizationId, organizationId) })
    .returning();
  if (!subscription) throw new AppError(409, 'Stripe subscription organization mismatch.');
  const current = await currentSubscription(tx, organizationId);
  if (!current) {
    await tx.update(xChatAccess).set({ state: 'off', period: sql`gen_random_uuid()`, updatedAt: new Date() })
      .where(eq(xChatAccess.organizationId, organizationId));
  }
  if (!current || !plans[current.price.plan].inbox) {
    await tx.delete(xReferences).where(and(eq(xReferences.organizationId, organizationId), current ? isNull(xReferences.period) : undefined));
  }
  return { subscription, price };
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
    const stored = await storeSubscription(tx, owner.organizationId, actual);
    if (!stored) return;
    const { subscription, price } = stored;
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

async function activeWorkspaces(db: Store, organizationId: string) {
  const [row] = await db.select({ total: sql<number>`count(*)::int` }).from(workspaces)
    .where(and(eq(workspaces.organizationId, organizationId), eq(workspaces.status, 'active')));
  return row?.total ?? 0;
}

async function customerId(db: Store, organizationId: string) {
  const [row] = await db.select({ id: billingCustomers.stripeCustomerId }).from(billingCustomers).where(eq(billingCustomers.organizationId, organizationId));
  return row?.id ?? null;
}

/**
 * Everything the Billing page shows: plan, period, usage against limits, and the card and invoices Stripe holds.
 * Card and invoices are read from Stripe on each visit; if Stripe is unreachable the page still shows Postset's own data.
 */
export async function billingDetails(db: Database, human: Human, billing?: Billing) {
  const admin = await adminFor(db, human);
  const state = await billingState(db, human);
  const now = new Date();
  const [granted] = await db.select({ amount: sql<number>`coalesce(sum(${creditBuckets.granted}), 0)::integer` }).from(creditBuckets).where(and(
    eq(creditBuckets.organizationId, admin.organizationId), lte(creditBuckets.startsAt, now), gt(creditBuckets.expiresAt, now)));
  const record = await currentSubscription(db, admin.organizationId);
  const used = await activeWorkspaces(db, admin.organizationId);
  const customer = await customerId(db, admin.organizationId);
  let account: { email: string | null; card: { brand: string; last4: string; expMonth: number; expYear: number } | null } | null = null;
  let invoices: { id: string; number: string | null; date: string; amount: number; currency: string; status: string | null; plan: Plan | null; interval: Interval | null; pdf: string | null; url: string | null }[] = [];
  let stripeUnavailable = false;
  if (billing && customer) {
    try {
      const [details, list, prices] = await Promise.all([billing.stripe.account(customer), billing.stripe.invoices(customer), db.select().from(planPrices)]);
      const card = details.invoice_settings.default_payment_method?.card;
      account = { email: details.email, card: card ? { brand: card.brand, last4: card.last4, expMonth: card.exp_month, expYear: card.exp_year } : null };
      invoices = list.data.filter(invoice => invoice.status !== 'draft').map(invoice => {
        const priceId = invoice.lines?.data[0]?.pricing?.price_details?.price;
        const price = prices.find(item => item.stripePriceId === priceId);
        return {
          id: invoice.id, number: invoice.number, date: new Date(invoice.created * 1000).toISOString(), amount: invoice.total, currency: invoice.currency,
          status: invoice.status, plan: price?.plan ?? null, interval: price?.interval ?? null, pdf: invoice.invoice_pdf ?? null, url: invoice.hosted_invoice_url ?? null,
        };
      });
    } catch { stripeUnavailable = true; }
  }
  const plan = record ? plans[record.price.plan] : undefined;
  return {
    ...state,
    subscription: record ? {
      ...state.subscription!, startsAt: record.subscription.startsAt, trialStart: record.subscription.trialStart,
      cancelAtPeriodEnd: record.subscription.cancelAtPeriodEnd, amount: record.price.amount,
    } : null,
    usage: { credits: { available: state.credits, granted: granted?.amount ?? 0 }, workspaces: { used, limit: plan ? plan.workspaces : 1 }, inbox: plan?.inbox ?? false },
    account, invoices, stripeUnavailable, customer: !!customer,
  };
}

async function liveSubscription(db: Database, human: Human) {
  const admin = await adminFor(db, human);
  const record = await currentSubscription(db, admin.organizationId);
  if (!record) throw new AppError(409, 'Choose a plan first.');
  return { admin, record };
}

/**
 * Moves the subscription to another plan or billing period. Stripe prorates the difference on the next invoice;
 * a trial keeps its end date. Moving to a plan with fewer workspaces than are in use is refused.
 */
export async function changePlan(db: Database, human: Human, plan: Plan, interval: Interval, billing: Billing) {
  const { admin, record } = await liveSubscription(db, human);
  if (record.price.plan === plan && record.price.interval === interval) throw new AppError(409, 'You’re already on this plan.');
  const limit = plans[plan].workspaces;
  const used = await activeWorkspaces(db, admin.organizationId);
  if (limit !== null && used > limit) {
    throw new AppError(409, `${plans[plan].title} includes ${limit} workspaces and you have ${used}. Archive ${used - limit} first.`);
  }
  await db.transaction(tx => registerCatalog(tx, billing.config));
  const current = await billing.stripe.subscription(record.subscription.id);
  const item = current.items.data[0];
  if (!item?.id) throw new AppError(409, 'Stripe returned an unexpected subscription.');
  const actual = await billing.stripe.updateSubscription(record.subscription.id, {
    'items[0][id]': item.id, 'items[0][price]': billing.config.prices[plan][interval], proration_behavior: 'create_prorations',
    cancel_at_period_end: 'false',
  }, `postset:plan:${record.subscription.id}:${plan}:${interval}:${Math.floor(Date.now() / 60000)}`);
  await db.transaction(async tx => {
    const stored = await storeSubscription(tx, admin.organizationId, actual);
    if (stored) await grantCredits(tx, admin.organizationId, stored.subscription, stored.price, new Date());
  });
}

/** Cancels at the end of the current period (or trial), or undoes that before it happens. */
export async function setCancellation(db: Database, human: Human, cancel: boolean, billing: Billing) {
  const { admin, record } = await liveSubscription(db, human);
  const actual = await billing.stripe.updateSubscription(record.subscription.id, { cancel_at_period_end: String(cancel) },
    `postset:cancel:${record.subscription.id}:${cancel}:${Math.floor(Date.now() / 60000)}`);
  await db.transaction(tx => storeSubscription(tx, admin.organizationId, actual));
}

export async function setBillingEmail(db: Database, human: Human, email: string, billing: Billing) {
  const admin = await adminFor(db, human);
  const customer = await customerId(db, admin.organizationId);
  if (!customer) throw new AppError(409, 'Choose a plan first.');
  await billing.stripe.setEmail(customer, email);
}

export async function paymentMethodPortal(db: Database, human: Human, billing: Billing) {
  const admin = await adminFor(db, human);
  const customer = await customerId(db, admin.organizationId);
  if (!customer) throw new AppError(409, 'Choose a plan first.');
  return billing.stripe.portal(customer, billing.appUrl, 'payment_method_update');
}
