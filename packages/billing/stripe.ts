import { z } from 'zod';
import type { StripeConfig } from './config.ts';

const StripeError = class extends Error {
  constructor(public status: number, public providerCode?: string) {
    super('Stripe rejected the billing request');
    this.name = 'StripeRequestError';
  }
};

export const subscriptionSchema = z.object({
  id: z.string().regex(/^sub_[A-Za-z0-9]+$/), customer: z.string().regex(/^cus_[A-Za-z0-9]+$/),
  livemode: z.boolean(), status: z.string(),
  trial_start: z.number().int().nullable(), trial_end: z.number().int().nullable(),
  cancel_at_period_end: z.boolean(),
  items: z.object({ data: z.array(z.object({
    id: z.string().optional(), current_period_start: z.number().int(), current_period_end: z.number().int(),
    price: z.object({ id: z.string() }),
  })).length(1) }),
});

const safeLink = (hosts: string[]) => z.url({ protocol: /^https$/ }).refine(value => hosts.includes(new URL(value).hostname));

const card = z.object({ brand: z.string().max(40), last4: z.string().regex(/^\d{4}$/), exp_month: z.number().int(), exp_year: z.number().int() });
const customerSchema = z.object({
  email: z.string().max(320).nullable(),
  invoice_settings: z.object({ default_payment_method: z.object({ card: card.nullish() }).nullable() }),
});
const invoiceLink = safeLink(['invoice.stripe.com', 'pay.stripe.com', 'files.stripe.com']).nullish();
const invoiceList = z.object({ data: z.array(z.object({
  id: z.string(), number: z.string().nullable(), created: z.number().int(), total: z.number().int(), currency: z.string(),
  status: z.string().nullable(), invoice_pdf: invoiceLink, hosted_invoice_url: invoiceLink,
  lines: z.object({ data: z.array(z.object({ pricing: z.object({ price_details: z.object({ price: z.string() }).nullish() }).nullish() }).loose()) }).optional(),
})) });

export function stripeClient(config: StripeConfig, send: typeof fetch = (input, init) => fetch(input, init)) {
  async function call<T>(path: string, schema: z.ZodType<T>, fields?: Record<string, string>, key?: string, method?: 'DELETE') {
    const response = await send('https://api.stripe.com/v1' + path, {
      method: method ?? (fields ? 'POST' : 'GET'), redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: {
        Authorization: `Bearer ${config.apiKey}`, 'Stripe-Version': config.apiVersion,
        ...(fields ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      body: fields ? new URLSearchParams(fields) : undefined,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => undefined) as { error?: { code?: string } } | undefined;
      const code = body?.error?.code;
      throw new StripeError(response.status, typeof code === 'string' && /^[a-z0-9_]{1,60}$/.test(code) ? code : undefined);
    }
    return schema.parse(await response.json());
  }

  return {
    customer(organizationId: string, name: string) {
      return call('/customers', z.object({ id: z.string().regex(/^cus_[A-Za-z0-9]+$/), livemode: z.literal(config.livemode) }),
        { name, 'metadata[postset_org]': organizationId }, `postset:customer:${organizationId}`);
    },
    checkout(customer: string, price: string, organizationId: string, appUrl: string, idempotencyKey: string, trial: boolean) {
      return call('/checkout/sessions', z.object({
        id: z.string().regex(config.livemode ? /^cs_live_[A-Za-z0-9]+$/ : /^cs_test_[A-Za-z0-9]+$/),
        url: safeLink(['checkout.stripe.com']), livemode: z.literal(config.livemode),
      }), {
        mode: 'subscription', customer, 'line_items[0][price]': price, 'line_items[0][quantity]': '1',
        'subscription_data[metadata][postset_org]': organizationId,
        payment_method_collection: 'always', 'allowed_payment_method_types[0]': 'card',
        ...(trial ? { 'subscription_data[trial_period_days]': '7' } : {}),
        success_url: appUrl + '/?settings=billing&checkout=complete', cancel_url: appUrl + '/?settings=billing',
        client_reference_id: organizationId,
      }, idempotencyKey);
    },
    checkoutStatus(id: string) {
      return call('/checkout/sessions/' + encodeURIComponent(id), z.object({
        url: safeLink(['checkout.stripe.com']).nullable(), status: z.enum(['open', 'complete', 'expired']),
      }).nullable());
    },
    portal(customer: string, appUrl: string, flow?: 'payment_method_update') {
      return call('/billing_portal/sessions', z.object({ url: safeLink(['billing.stripe.com']) }), {
        customer, configuration: config.portal, return_url: appUrl + '/?settings=billing',
        ...(flow ? { 'flow_data[type]': flow } : {}),
      });
    },
    /** The billing email and default card, read live so Postset never stores card details. */
    account(customer: string) {
      return call(`/customers/${encodeURIComponent(customer)}?expand[]=invoice_settings.default_payment_method`, customerSchema);
    },
    setEmail(customer: string, email: string) {
      return call('/customers/' + encodeURIComponent(customer), z.object({ id: z.string() }), { email });
    },
    invoices(customer: string) {
      return call(`/invoices?customer=${encodeURIComponent(customer)}&limit=12`, invoiceList);
    },
    updateSubscription(id: string, fields: Record<string, string>, key: string) {
      return call('/subscriptions/' + encodeURIComponent(id), subscriptionSchema.refine(value => value.livemode === config.livemode), fields, key);
    },
    subscription(id: string) {
      return call('/subscriptions/' + encodeURIComponent(id), subscriptionSchema.refine(value => value.livemode === config.livemode));
    },
    /** Cancels right away, without waiting for the end of the period. */
    cancelSubscription(id: string, idempotencyKey: string) {
      return call('/subscriptions/' + encodeURIComponent(id), subscriptionSchema.refine(value => value.livemode === config.livemode),
        undefined, idempotencyKey, 'DELETE');
    },
  };
}

export type Stripe = ReturnType<typeof stripeClient>;

export async function verifyStripeSignature(payload: Uint8Array<ArrayBuffer>, header: string | null, secret: string, now = Date.now()) {
  if (!header || header.length > 2000) return false;
  const elements = header.split(',').map(part => part.trim());
  const timestamp = elements.find(part => /^t=\d+$/.test(part))?.slice(2);
  if (!timestamp || Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const signatures = elements.filter(part => /^v1=[0-9a-f]{64}$/i.test(part)).map(part => Uint8Array.from(Buffer.from(part.slice(3), 'hex')));
  if (!signatures.length) return false;
  const encoder = new TextEncoder();
  const prefix = encoder.encode(timestamp + '.');
  const bytes = new Uint8Array(prefix.length + payload.length);
  bytes.set(prefix);
  bytes.set(payload, prefix.length);
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return (await Promise.all(signatures.map(signature => crypto.subtle.verify('HMAC', key, signature, bytes)))).some(Boolean);
}
