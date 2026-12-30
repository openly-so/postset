import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { stageChat } from '../../packages/inbox/x-delivery.ts';
import { xReferences, xSubscriptions } from '../../packages/database/schema.ts';
import { z } from 'zod';
import { entitlement } from '../../packages/billing/service.ts';
import type { Config } from '../../packages/config/index.ts';
import type { Database } from '../../packages/database/index.ts';
import { organizations, socialAccounts, workspaces } from '../../packages/database/schema.ts';
import { storeInbound } from '../../packages/inbox/service.ts';
import { boundedBody } from './raw.ts';

const externalId = z.string().regex(/^[0-9]{1,20}$/);
const delivery = z.object({ data: z.object({
  event_type: z.enum(['post.mention.create', 'post.reply.create']),
  tag: z.string().optional(),
  created_at: z.iso.datetime({ offset: true }),
  filter: z.object({ user_id: externalId }),
  payload: z.object({ id: externalId, conversation_id: externalId, text: z.string().max(25000), author_id: externalId,
    in_reply_to_tweet_id: externalId.optional(), referenced_tweets: z.array(z.object({ type: z.string(), id: externalId })).optional(),
    created_at: z.iso.datetime({ offset: true }), note_tweet: z.object({ text: z.string().max(25000) }).optional() }),
  includes: z.object({ users: z.array(z.object({ id: externalId, username: z.string().max(80) })).optional() }).optional(),
}) });
const encoder = new TextEncoder();
const signatureHeader = 'x-twitter-webhooks-signature-oauth2';
const ageLimit = 7 * 86400000;

async function hmac(secret: string) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify', 'sign']);
}
async function verified(key: CryptoKey, signature: string | undefined, bytes: Uint8Array<ArrayBuffer>) {
  if (!signature || !/^sha256=[A-Za-z0-9+/]{43}=$/.test(signature)) return false;
  return crypto.subtle.verify('HMAC', key, Uint8Array.from(Buffer.from(signature.slice(7), 'base64')), bytes);
}

export function incomingSocial(db: Database, config: Config) {
  const app = new OpenAPIHono();
  const secret = config.social.x?.secret;
  if (!secret) return app;
  app.get('/webhooks/x', async context => {
    const crc = context.req.query('crc_token');
    const nonce = context.req.query('nonce');
    if (!crc || !/^[A-Za-z0-9_-]{48}$/.test(crc) || !nonce || !/^[A-Za-z0-9_-]{1,128}$/.test(nonce)) {
      return context.json({ error: 'invalid_challenge' }, 400);
    }
    const key = await hmac(secret);
    const valid = await verified(key, context.req.header(signatureHeader), encoder.encode(`crc_token=${crc}&nonce=${nonce}`));
    if (!valid) return context.json({ error: 'invalid_signature' }, 401);
    const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(crc));
    return context.json({ response_token: 'sha256=' + Buffer.from(digest).toString('base64') });
  });
  app.post('/webhooks/x', async context => {
    const bytes = await boundedBody(context.req.raw, 512000);
    if (!bytes) return context.json({ error: 'request_too_large' }, 413);
    if (!await verified(await hmac(secret), context.req.header(signatureHeader), bytes)) return context.json({ error: 'invalid_signature' }, 401);
    let incoming: unknown;
    try { incoming = JSON.parse(new TextDecoder().decode(bytes)); }
    catch { return context.json({ error: 'invalid_payload' }, 400); }
    const decoded = delivery.safeParse(incoming);
    if (!decoded.success) {
      await stageChat(db, config, incoming);
      return context.body(null, 204);
    }
    const event = decoded.data.data;
    const recipient = event.filter.user_id;
    const post = event.payload;
    const time = Date.parse(event.created_at);
    if (time < Date.now() - ageLimit || time > Date.now() + 300000 || recipient === post.author_id) return context.body(null, 204);
    await db.transaction(async tx => {
      const hook = config.xActivity?.webhook;
      // Legacy signed public webhooks predate Activity registration. Never use this path for Chat.
      const legacy = !hook;
      if (!legacy && (!hook || !z.uuid().safeParse(event.tag).success)) return;
      const authorized = tx.select({ id: xReferences.accountId }).from(xReferences)
        .innerJoin(xSubscriptions, eq(xReferences.subscriptionId, xSubscriptions.id)).where(and(
          isNull(xReferences.period), eq(xSubscriptions.application, config.social.x.id), eq(xSubscriptions.externalId, recipient),
          eq(xSubscriptions.webhook, hook ?? ''), eq(xSubscriptions.tag, event.tag!), eq(xSubscriptions.event, event.event_type),
          eq(xSubscriptions.desired, true), ne(xSubscriptions.observed, 'absent')));
      const connections = await tx.select({ account: socialAccounts }).from(socialAccounts)
        .innerJoin(workspaces, and(eq(workspaces.id, socialAccounts.workspaceId), eq(workspaces.organizationId, socialAccounts.organizationId)))
        .innerJoin(organizations, eq(organizations.id, workspaces.organizationId))
        .where(and(legacy ? undefined : inArray(socialAccounts.id, authorized), eq(socialAccounts.provider, 'x'), eq(socialAccounts.externalId, recipient), eq(socialAccounts.inboxEnabled, true),
          eq(socialAccounts.status, 'connected'), eq(workspaces.status, 'active'), eq(organizations.status, 'active')))
        .orderBy(workspaces.id, socialAccounts.id).for('update', { of: [workspaces, socialAccounts] });
      const author = event.includes?.users?.find(user => user.id === post.author_id);
      for (const { account } of connections) {
        if (!account.scopes.includes('tweet.read') || !(await entitlement(tx, account.organizationId, config.mode)).inbox) continue;
        await storeInbound(tx, account, {
          id: post.id, thread: post.conversation_id, body: post.note_tweet?.text ?? post.text, createdAt: new Date(post.created_at),
          author: author ? '@' + author.username : 'X user',
          post: event.event_type === 'post.reply.create' ? post.in_reply_to_tweet_id ??
            post.referenced_tweets?.find(ref => ref.type === 'replied_to')?.id ?? post.conversation_id : undefined,
          reply: event.event_type === 'post.reply.create',
        });
      }
    });
    return context.body(null, 204);
  });
  return app;
}
