import { z } from 'zod';

const quantity = z.number().int().min(0).max(10000);
const policySchema = z.object({
  version: z.string().regex(/^[A-Za-z0-9._-]{1,60}$/),
  costs: z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,40}$/), z.strictObject({
    publish: quantity.optional(), publishWithLink: quantity.optional(), reply: quantity.optional(),
  })),
});

export function loadCreditPolicy(raw: unknown, mode: 'self-hosted' | 'cloud') {
  if (!raw || mode !== 'cloud') return undefined;
  try { return policySchema.parse(JSON.parse(String(raw))); }
  catch { throw new Error('Invalid Cloud credit policy configuration'); }
}

export type CreditPolicy = NonNullable<ReturnType<typeof loadCreditPolicy>>;
