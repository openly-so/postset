import { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { z } from 'zod';
import { billingEmailInput, cancelInput, checkoutInput } from '../../packages/contracts/billing.ts';
import { AppError, type Human } from '../../packages/application/identity.ts';
import type { Database } from '../../packages/database/index.ts';
import type { Config } from '../../packages/config/index.ts';
import { applyStripeEvent, billingDetails, billingPortal, billingService, changePlan, paymentMethodPortal, setBillingEmail, setCancellation, startCheckout } from '../../packages/billing/service.ts';
import { verifyStripeSignature } from '../../packages/billing/stripe.ts';
import { boundedBody } from './raw.ts';

export function stripeWebhooks(db: Database, config: Config) {
  const app = new OpenAPIHono();
  if (!config.billing) return app;
  const billing = billingService(config.billing, config.appUrl);
  app.post('/webhooks/stripe', async context => {
    const bytes = await boundedBody(context.req.raw, 512000);
    if (!bytes) return context.json({ error: 'request_too_large' }, 413);
    if (!await verifyStripeSignature(bytes, context.req.header('stripe-signature') ?? null, billing.config.signingSecret)) {
      return context.json({ error: 'invalid_signature' }, 400);
    }
    try {
      await applyStripeEvent(db, JSON.parse(new TextDecoder().decode(bytes)), billing);
      return context.json({ received: true });
    } catch (error) {
      console.error('Could not reconcile Stripe event', { name: error instanceof Error ? error.name : 'unknown' });
      return context.json({ error: 'stripe_temporarily_unavailable' }, 503);
    }
  });
  return app;
}

export function billingRoutes(app: OpenAPIHono<{ Variables: { human: Human } }>, db: Database, config: Config,
  input: <T>(context: Context, schema: z.ZodType<T>) => Promise<T>,
) {
  if (config.mode !== 'cloud') return;
  const billing = config.billing && billingService(config.billing, config.appUrl);
  app.get('/api/v1/billing', async context => context.json({
    ...await billingDetails(db, context.get('human'), billing || undefined), checkoutAvailable: !!billing, sandbox: !!billing && !billing.config.livemode,
  }));
  const required = () => {
    if (!billing) throw new AppError(503, 'Billing is unavailable in this deployment.');
    return billing;
  };
  app.post('/api/v1/billing/plan', async context => {
    const { plan, interval } = await input(context, checkoutInput);
    await changePlan(db, context.get('human'), plan, interval, required());
    return context.body(null, 204);
  });
  app.post('/api/v1/billing/cancel', async context => {
    const { cancel } = await input(context, cancelInput);
    await setCancellation(db, context.get('human'), cancel, required());
    return context.body(null, 204);
  });
  app.post('/api/v1/billing/email', async context => {
    const { email } = await input(context, billingEmailInput);
    await setBillingEmail(db, context.get('human'), email, required());
    return context.body(null, 204);
  });
  app.post('/api/v1/billing/payment-method', async context => context.json(await paymentMethodPortal(db, context.get('human'), required())));
  app.post('/api/v1/billing/checkout', async context => {
    if (!billing) throw new AppError(503, 'Checkout is unavailable in this deployment.');
    const { plan, interval } = await input(context, checkoutInput);
    return context.json(await startCheckout(db, context.get('human'), plan, interval, billing));
  });
  app.post('/api/v1/billing/portal', async context => {
    if (!billing) throw new AppError(503, 'The billing portal is unavailable in this deployment.');
    return context.json(await billingPortal(db, context.get('human'), billing));
  });
}
