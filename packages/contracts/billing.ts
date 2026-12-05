import { z } from 'zod';

export const plans = {
  starter: { title: 'Starter', workspaces: 3, credits: 150, month: 9, year: 90, inbox: false },
  pro: { title: 'Pro', workspaces: 10, credits: 500, month: 19, year: 190, inbox: true },
  agency: { title: 'Agency', workspaces: null, credits: 1800, month: 49, year: 490, inbox: true },
} as const;

export const planId = z.enum(['starter', 'pro', 'agency']);
export const intervalId = z.enum(['month', 'year']);
export const checkoutInput = z.object({ plan: planId, interval: intervalId });
export const cancelInput = z.object({ cancel: z.boolean() });
export const billingEmailInput = z.object({ email: z.email().max(320) });
export type Plan = z.infer<typeof planId>;
export type Interval = z.infer<typeof intervalId>;
