import { z } from 'zod';

const price = z.string().regex(/^price_[a-zA-Z0-9]+$/);
const billingSchema = z.object({
  STRIPE_SECRET_KEY: z.string().regex(/^(sk|rk)_(test|live)_[a-zA-Z0-9]+$/),
  STRIPE_WEBHOOK_SECRET: z.string().regex(/^whsec_[A-Za-z0-9]+$/),
  STRIPE_API_VERSION: z.string().regex(/^\d{4}-\d{2}-\d{2}\.[a-z]+$/),
  STRIPE_PORTAL_CONFIGURATION_ID: z.string().regex(/^bpc_[A-Za-z0-9]+$/),
  STRIPE_PRICE_STARTER_MONTH: price, STRIPE_PRICE_STARTER_YEAR: price,
  STRIPE_PRICE_PRO_MONTH: price, STRIPE_PRICE_PRO_YEAR: price,
  STRIPE_PRICE_AGENCY_MONTH: price, STRIPE_PRICE_AGENCY_YEAR: price,
});

export function loadStripeConfig(raw: Record<string, unknown>, mode: 'self-hosted' | 'cloud') {
  if (mode === 'self-hosted' || !raw.STRIPE_WEBHOOK_SECRET) return undefined;
  const stripeMode = raw.POSTSET_STRIPE_ENV ?? 'sandbox';
  if (stripeMode !== 'sandbox' && stripeMode !== 'live') throw new Error('Invalid Stripe mode');
  const livemode = stripeMode === 'live';
  const parsed = billingSchema.safeParse(raw);
  if (!parsed.success || parsed.data.STRIPE_SECRET_KEY.includes('_live_') !== livemode || (livemode && !raw.POSTSET_CREDIT_POLICY)) {
    throw new Error('Invalid Stripe billing configuration');
  }
  return {
    livemode,
    apiKey: parsed.data.STRIPE_SECRET_KEY, apiVersion: parsed.data.STRIPE_API_VERSION,
    signingSecret: parsed.data.STRIPE_WEBHOOK_SECRET, portal: parsed.data.STRIPE_PORTAL_CONFIGURATION_ID,
    prices: {
      starter: { month: parsed.data.STRIPE_PRICE_STARTER_MONTH, year: parsed.data.STRIPE_PRICE_STARTER_YEAR },
      pro: { month: parsed.data.STRIPE_PRICE_PRO_MONTH, year: parsed.data.STRIPE_PRICE_PRO_YEAR },
      agency: { month: parsed.data.STRIPE_PRICE_AGENCY_MONTH, year: parsed.data.STRIPE_PRICE_AGENCY_YEAR },
    },
  };
}

export type StripeConfig = NonNullable<ReturnType<typeof loadStripeConfig>>;
