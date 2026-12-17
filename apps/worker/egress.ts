import { timingSafeEqual } from 'node:crypto';
import { serve } from '@hono/node-server';
import { OpenAPIHono } from '@hono/zod-openapi';
import { z } from 'zod';
import { nodeEgress } from '../../packages/webhooks/node.ts';
import { DestinationError } from '../../packages/webhooks/network.ts';
import { boundedBody } from '../api/raw.ts';
import { loadSmtp } from '../../packages/config/index.ts';
import { smtpMail, verifySmtp } from '../../packages/email/index.ts';

const secret = process.env.POSTSET_EGRESS_SECRET;
if (!secret || secret.length < 32) throw new Error('Set POSTSET_EGRESS_SECRET before starting the private relay.');
const expected = Buffer.from('Bearer ' + secret);
const smtp = loadSmtp(process.env);
const mail = z.discriminatedUnion('template', [
  z.object({ id: z.uuid(), recipient: z.email(), template: z.literal('otp'), value: z.string().regex(/^\d{6}$/) }),
  z.object({ id: z.uuid(), recipient: z.email(), template: z.literal('reset'), value: z.url({ protocol: /^https$/ }).max(4000) }),
  z.object({ id: z.uuid(), recipient: z.email(), template: z.literal('invite'), value: z.string().max(4000) }),
  z.object({ id: z.uuid(), recipient: z.email(), template: z.literal('weekly'), value: z.string().max(11000) }),
  z.object({ id: z.uuid(), recipient: z.email(), template: z.literal('notice'), value: z.string().max(4000) }),
]);

const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('validate'), url: z.string().max(2048) }),
  z.object({ action: z.literal('metadata'), url: z.string().max(2048) }),
  z.object({
    action: z.literal('send'), url: z.string().max(2048), body: z.string().max(16000),
    headers: z.object({
      'Content-Type': z.literal('application/json'),
      'Postset-Event': z.string().regex(/^[a-z._]{1,80}$/),
      'Postset-Delivery': z.uuid(), 'Postset-Event-Id': z.uuid(),
      'Postset-Event-Version': z.literal('1'), 'Postset-Timestamp': z.string().regex(/^\d{10}$/),
      'Postset-Signature': z.string().regex(/^t=\d{10},v1=[a-f0-9]{64}$/),
    }),
  }),
]);

const relay = new OpenAPIHono();
relay.use('*', async (context, next) => {
  const provided = Buffer.from(context.req.header('authorization') ?? '');
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return context.json({ error: 'unauthorized' }, 401);
  return next();
});
relay.post('/request', async context => {
  const bytes = await boundedBody(context.req.raw, 40000);
  if (!bytes) return context.json({ error: 'request_too_large' }, 413);
  let payload: unknown;
  try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { return context.json({ error: 'invalid' }, 400); }
  const request = input.safeParse(payload);
  if (!request.success) return context.json({ error: 'invalid' }, 400);
  try {
    if (request.data.action === 'validate') { await nodeEgress.validate(request.data.url); return context.json({}); }
    if (request.data.action === 'metadata') return context.json({ document: await nodeEgress.readDocument?.(request.data.url) });
    const { url, headers, body } = request.data;
    const status = await nodeEgress.send(url, headers, body);
    return context.json({ status });
  } catch (error) {
    return context.json({ error: error instanceof DestinationError ? 'invalid_destination' : 'delivery_unavailable' },
      error instanceof DestinationError ? 422 : 503);
  }
});
relay.post('/mail/verify', async context => {
  if (!smtp) return context.json({ error: 'smtp_unavailable' }, 503);
  try { await verifySmtp(smtp); return context.json({ status: 'verified' }); }
  catch { return context.json({ error: 'smtp_unavailable' }, 503); }
});
// Links in relayed mail must point at this deployment, so a compromised Worker can't send phishing links from the operator's domain.
function trustedLinks(template: string, value: string) {
  const local = (url: unknown) => typeof url === 'string' && URL.canParse(url) && new URL(url).origin === process.env.APP_URL;
  if (template === 'reset') return local(value);
  if (template !== 'invite' && template !== 'weekly' && template !== 'notice') return true;
  try {
    const data = JSON.parse(value);
    return template === 'invite' ? local(data.url) : local(data.url) && local(data.preferences);
  } catch { return false; }
}
relay.post('/mail', async context => {
  if (!smtp) return context.json({ error: 'smtp_unavailable' }, 503);
  const raw = await boundedBody(context.req.raw, 16000);
  if (!raw) return context.json({ error: 'request_too_large' }, 413);
  let input: unknown;
  try { input = JSON.parse(new TextDecoder().decode(raw)); }
  catch { return context.json({ error: 'invalid' }, 400); }
  const message = mail.safeParse(input);
  if (!message.success || !trustedLinks(message.data.template, message.data.value)) {
    return context.json({ error: 'invalid' }, 400);
  }
  try { await smtpMail(smtp)(message.data); return context.body(null, 204); }
  catch { return context.json({ error: 'smtp_unavailable' }, 503); }
});
serve({
  fetch: relay.fetch, hostname: process.env.BIND_ADDRESS ?? '127.0.0.1', port: Number(process.env.PORT ?? 3455),
});
