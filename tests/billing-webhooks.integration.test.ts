import assert from 'node:assert/strict';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { createVault, randomToken } from '../packages/auth/secrets.ts';
import { billingService, applyStripeEvent, billingDetails, billingState, changePlan, entitlement, setCancellation, startCheckout } from '../packages/billing/service.ts';
import { verifyStripeSignature } from '../packages/billing/stripe.ts';
import { reconcileCredits, reserveCredits, settleCredits } from '../packages/billing/usage.ts';
import { connect } from '../packages/database/index.ts';
import { billingSubscriptions, creditLedger, organizations, organizationMemberships, users, webhookDeliveries, workspaces } from '../packages/database/schema.ts';
import { publishEvent } from '../packages/publishing/state.ts';
import { deliverWebhook, fanoutEvents, registerWebhook, signature, webhookHistory } from '../packages/webhooks/service.ts';

const database = process.env.POSTSET_TEST_DATABASE_URL;
const config = {
  livemode: false,
  apiKey: 'sk_test_fixture', apiVersion: '2026-11-18.endive', signingSecret: 'whsec_fixture', portal: 'bpc_fixture',
  prices: {
    starter: { month: 'price_sm', year: 'price_sy' },
    pro: { month: 'price_pm', year: 'price_py' },
    agency: { month: 'price_am', year: 'price_ay' },
  },
};

test('Stripe sandbox fixture grants a trial exactly once and outbox delivery is signed and repeatable', { skip: !database }, async () => {
  const name = `postset_billing_${crypto.randomUUID().replaceAll('-', '')}`;
  const admin = postgres(database!, { max: 1 });
  const url = new URL(database!);
  url.pathname = name;
  await admin.unsafe(`create database "${name}"`);
  const { db, close } = connect(url.href, 5);
  try {
    await migrate(db, { migrationsFolder: 'packages/database/migrations' });
    const [human] = await db.insert(users).values({ id: 'billing-admin', name: 'Owner', email: 'billing@fixture.invalid', emailVerified: true }).returning();
    const [organization] = await db.insert(organizations).values({ name: 'Billing trial', slug: 'billing-trial', createdBy: human.id }).returning();
    await db.insert(organizationMemberships).values({ organizationId: organization.id, role: 'admin', userId: human.id });
    const [workspace] = await db.insert(workspaces).values({
      name: 'Billing studio', slug: 'billing-studio', timezone: 'UTC', organizationId: organization.id, createdBy: human.id,
    }).returning();

    assert.deepEqual(await entitlement(db, organization.id, 'self-hosted'), { publishing: true, inbox: true, xChat: true, workspaceLimit: null, plan: null, interval: null });
    assert.deepEqual(await entitlement(db, organization.id, 'cloud'), { publishing: false, inbox: false, xChat: false, workspaceLimit: 1, plan: null, interval: null });
    const now = Math.floor(Date.now() / 1000);
    let status = 'trialing';
    let price = 'price_pm';
    let cancelling = false;
    let checkouts = 0;
    const billing = {
      ...billingService(config, 'https://postset.fixture.invalid'),
      stripe: {
        async customer() { return { id: 'cus_fixture', livemode: false as const }; },
        async checkout() { checkouts++; return { id: 'cs_test_fixture', url: 'https://checkout.stripe.com/fixture', livemode: false as const }; },
        async checkoutStatus() { return { url: 'https://checkout.stripe.com/fixture', status: 'open' as const }; },
        async portal() { return { url: 'https://billing.stripe.com/fixture' }; },
        async subscription() {
          return {
            id: 'sub_fixture', customer: 'cus_fixture', livemode: false as const, status,
            trial_start: now - 60, trial_end: now + 604800, cancel_at_period_end: cancelling,
            items: { data: [{ id: 'si_fixture', current_period_start: now - 60, current_period_end: now + 604800, price: { id: price } }] },
          };
        },
        async updateSubscription(_: string, fields: Record<string, string>) {
          if (fields['items[0][price]']) price = fields['items[0][price]'];
          cancelling = fields.cancel_at_period_end === 'true';
          return billing.stripe.subscription();
        },
        async cancelSubscription() {
          status = 'canceled';
          return billing.stripe.subscription();
        },
        async account() {
          return { email: 'billing@fixture.invalid', invoice_settings: { default_payment_method: { card: { brand: 'visa', last4: '4242', exp_month: 8, exp_year: 2028 } } } };
        },
        async invoices() {
          return { data: [{ id: 'in_fixture', number: 'INV-0001', created: now, total: 1900, currency: 'usd', status: 'paid',
            invoice_pdf: 'https://pay.stripe.com/invoice/fixture/pdf', hosted_invoice_url: null, lines: { data: [{ pricing: { price_details: { price: 'price_pm' } } }] } }] };
        },
        async setEmail() { return { id: 'cus_fixture' }; },
      },
    };
    const [first, second] = await Promise.all([
      startCheckout(db, human, 'pro', 'month', billing), startCheckout(db, human, 'pro', 'month', billing),
    ]);
    assert.deepEqual(first, second);
    assert.equal(checkouts, 1);
    const event = { id: 'evt_x1', type: 'checkout.session.completed', livemode: false, data: { object: {
      id: 'cs_test_fixture', customer: 'cus_fixture', subscription: 'sub_fixture',
    } } };
    const signed = JSON.stringify(event);
    const checksum = await signature(config.signingSecret, now, signed);
    assert.ok(await verifyStripeSignature(new TextEncoder().encode(signed), `t=${now},v1=${checksum}`, config.signingSecret, now * 1000));
    assert.equal(await verifyStripeSignature(new TextEncoder().encode(signed + ' '), `t=${now},v1=${checksum}`, config.signingSecret, now * 1000), false);
    await Promise.all([applyStripeEvent(db, event, billing), applyStripeEvent(db, event, billing)]);
    assert.equal((await billingState(db, human)).credits, 30);
    assert.deepEqual(await entitlement(db, organization.id, 'cloud'), { publishing: false, inbox: true, xChat: true, workspaceLimit: 10, plan: 'pro', interval: 'month' });
    assert.equal((await entitlement(db, organization.id, 'cloud', true)).publishing, true);

    // Billing shows usage against the plan, the card on file and past invoices.
    const details = await billingDetails(db, human, billing);
    assert.deepEqual(details.usage, { credits: { available: 30, granted: 30 }, workspaces: { used: 1, limit: 10 }, inbox: true });
    assert.equal(details.account?.card?.last4, '4242');
    assert.deepEqual(details.invoices.map(invoice => [invoice.plan, invoice.interval, invoice.amount]), [['pro', 'month', 1900]]);
    // A smaller plan is refused while more workspaces are in use; switching to annual Agency works.
    await db.insert(workspaces).values([1, 2, 3].map(index => ({
      name: `Extra ${index}`, slug: `extra-${index}`, timezone: 'UTC', organizationId: organization.id, createdBy: human.id,
    })));
    await assert.rejects(changePlan(db, human, 'starter', 'month', billing), /Archive 1 first/);
    await assert.rejects(changePlan(db, human, 'pro', 'month', billing), /already on this plan/);
    await changePlan(db, human, 'agency', 'year', billing);
    assert.deepEqual([(await billingState(db, human)).subscription?.plan, (await billingState(db, human)).subscription?.interval], ['agency', 'year']);
    await setCancellation(db, human, true, billing);
    assert.equal((await billingDetails(db, human, billing)).subscription?.cancelAtPeriodEnd, true);
    await setCancellation(db, human, false, billing);
    assert.equal((await billingDetails(db, human, billing)).subscription?.cancelAtPeriodEnd, false);
    price = 'price_pm';
    status = 'canceled';
    await applyStripeEvent(db, {
      id: 'evt_x2', type: 'customer.subscription.updated', livemode: false,
      data: { object: { id: 'sub_fixture', customer: 'cus_fixture', status: 'trialing' } },
    }, billing);
    assert.equal((await db.select().from(billingSubscriptions))[0].status, 'canceled');
    assert.equal((await db.select().from(creditLedger)).length, 1);
    const attempts = [crypto.randomUUID(), crypto.randomUUID()];
    const subjects = [crypto.randomUUID(), crypto.randomUUID()];
    const outcomes = await Promise.all(attempts.map((id, index) => db.transaction(tx => reserveCredits(tx, {
      id, subjectId: subjects[index], organizationId: organization.id, operation: 'publish', provider: 'x', policy: 'fixture-1', cost: 21,
    }))));
    assert.equal(outcomes.filter(Boolean).length, 1);
    const completed = outcomes.indexOf(true);
    await db.transaction(tx => reconcileCredits(tx, organization.id, subjects[completed], 'publish', false));
    await db.transaction(tx => settleCredits(tx, attempts[completed], false));
    assert.equal((await billingState(db, human)).credits, 30);
    const capture = crypto.randomUUID();
    assert.equal(await db.transaction(tx => reserveCredits(tx, {
      id: capture, subjectId: subjects[completed], organizationId: organization.id, operation: 'publish', provider: 'x', policy: 'fixture-1', cost: 7,
    })), true);
    await db.transaction(tx => settleCredits(tx, capture, true));
    await db.transaction(tx => settleCredits(tx, capture, true));
    assert.equal((await billingState(db, human)).credits, 23);

    const sent: { id?: string; headers: Record<string, string>; body: string }[] = [];
    const egress = {
      async validate(url: string) { assert.equal(url, 'https://hooks.fixture.invalid/'); },
      async send(_: string, headers: Record<string, string>, body: string) {
        sent.push({ id: headers['Postset-Event-Id'], headers, body });
        return sent.length === 1 ? 500 : 204;
      },
    };
    const vault = await createVault(randomToken());
    const endpoint = await registerWebhook(db, human, {
      url: 'https://hooks.fixture.invalid', workspaceId: workspace.id, events: ['post.published'],
    }, vault, egress);
    const post = { id: crypto.randomUUID(), organizationId: organization.id, workspaceId: workspace.id };
    await db.transaction(tx => publishEvent(tx, post, 'post.published', { status: 'published' }));
    await Promise.all([fanoutEvents(db), fanoutEvents(db)]);
    assert.equal((await webhookHistory(db, human, endpoint.id)).length, 1);
    assert.equal(await deliverWebhook(db, vault, egress), true);
    const [delivery] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.endpointId, endpoint.id));
    assert.equal(delivery.status, 'pending');
    await db.update(webhookDeliveries).set({ dueAt: new Date(0) }).where(eq(webhookDeliveries.id, delivery.id));
    assert.equal(await deliverWebhook(db, vault, egress), true);
    assert.equal(sent[0].id, sent[1].id);
    assert.equal(sent[0].body, sent[1].body);
    assert.equal(JSON.parse(sent[1].body).data.id, post.id);
    assert.equal((await webhookHistory(db, human, endpoint.id))[0].status, 'delivered');
    for (const sample of sent) {
      const cursor = Number(sample.headers['Postset-Timestamp']);
      assert.equal(sample.headers['Postset-Signature'], `t=${cursor},v1=${await signature(endpoint.secret, cursor, sample.body)}`);
    }
  } finally {
    await close();
    await admin.unsafe(`drop database "${name}"`);
    await admin.end();
  }
});
