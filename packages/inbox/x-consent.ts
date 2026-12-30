import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AppError } from '../application/identity.ts';
import type { SocialServices } from '../application/social.ts';
import { entitlement } from '../billing/service.ts';
import type { DatabaseTransaction } from '../database/index.ts';
import { creditBuckets, socialAccounts, socialOAuthAttempts, xChatAccess } from '../database/schema.ts';
import { chatScopes } from '../social/x.ts';
import type { EnabledSocial } from '../social/provider.ts';
import { publishEvent } from '../publishing/state.ts';

export const numeric = /^\d{1,20}$/;
export const chatEvents = ['chat.received', 'chat.sent'];
export const publicEvents = ['post.mention.create', 'post.reply.create'];
export const costOfDM = (config: EnabledSocial) => config.mode === 'cloud' ? config.policy?.costs.x?.publish : 0;

// Separate from Chat signing keys and user OAuth. Cleanup must work with new opt-ins switched off.
function activityBearer(config: EnabledSocial) {
  const grant = config.xActivityApp;
  if (grant && grant.clientId === config.social.x?.id && grant.appId === config.xActivity?.app &&
      grant.webhookId === config.xActivity.webhook) return grant.bearerToken;
}

const webhooks = z.object({
  data: z.array(z.object({ id: z.string(), url: z.string(), valid: z.boolean() })),
  errors: z.array(z.unknown()).max(0).optional(),
});

export async function verifyActivityApp(config: EnabledSocial, send: typeof fetch, removal = false) {
  const token = activityBearer(config);
  if (!token) throw new Error('Missing X Activity app credential');
  const response = await send('https://api.x.com/2/webhooks?webhook_config.fields=id,url,valid', {
    method: 'GET', headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Cannot verify X Activity app');
  const hooks = webhooks.parse(await response.json()).data.filter(row => row.id === config.xActivity!.webhook);
  if (hooks.length !== 1 || hooks[0].url !== `${config.appUrl}/webhooks/x` || (!removal && !hooks[0].valid)) {
    throw new Error('X Activity webhook does not match');
  }
  return token;
}

export function consentVersion(config: EnabledSocial) {
  const x = config.xActivity;
  if (!x?.enabled || !config.social.x || !x.keys || ![x.app, x.owner, x.webhook, x.version].every(value => numeric.test(value)) ||
    costOfDM(config) === undefined || (config.mode === 'cloud' && !activityBearer(config))) return;
  return ['v2', config.social.x.id, x.app, x.owner, x.webhook, config.mode, costOfDM(config)].join(':');
}

export async function affordable(tx: DatabaseTransaction, organizationId: string, cost: number) {
  if (!cost) return true;
  const now = new Date();
  const [balance] = await tx.select({ total: sql<number>`coalesce(sum(${creditBuckets.available}),0)::integer` }).from(creditBuckets)
    .where(and(eq(creditBuckets.organizationId, organizationId), lte(creditBuckets.startsAt, now), gt(creditBuckets.expiresAt, now)));
  return balance.total >= cost;
}

export async function mayActivate(tx: DatabaseTransaction, organizationId: string, config: EnabledSocial) {
  const cost = costOfDM(config);
  if (cost === undefined || !consentVersion(config)) throw new AppError(409, 'X Chat is not configured.');
  if (!(await entitlement(tx, organizationId, config.mode ?? 'self-hosted')).inbox) throw new AppError(403, 'Your Cloud plan does not include Inbox.', 'inbox_unavailable');
  if (!await affordable(tx, organizationId, cost)) throw new AppError(409, 'Add credits before enabling X direct messages.');
  return cost;
}

export async function completeChatConsent(tx: DatabaseTransaction, intent: NonNullable<typeof socialOAuthAttempts.$inferSelect.chat>,
  actor: string, workspace: { id: string; organizationId: string }, services: SocialServices, scopes: string[], credentials: string, expires: Date) {
  const { config } = services;
  const [account] = await tx.select().from(socialAccounts).where(and(eq(socialAccounts.id, intent.accountId),
    eq(socialAccounts.workspaceId, workspace.id), eq(socialAccounts.organizationId, workspace.organizationId),
    eq(socialAccounts.status, 'connected'), eq(socialAccounts.provider, 'x'))).for('update');
  if (!account || account.externalId !== intent.externalId || account.generation !== intent.generation || expires <= new Date() ||
      intent.consent !== consentVersion(config) || !chatScopes.every(scope => scopes.includes(scope))) {
    throw new AppError(409, 'X authorization changed or required permissions are missing.');
  }
  const cost = await mayActivate(tx, account.organizationId, config);
  const [enabled] = await tx.update(xChatAccess).set({ state: 'active', since: new Date(), updatedAt: new Date(), cost })
    .where(and(eq(xChatAccess.accountId, account.id), eq(xChatAccess.period, intent.period), eq(xChatAccess.actor, actor),
      eq(xChatAccess.state, 'pending'), eq(xChatAccess.consent, intent.consent))).returning();
  if (!enabled) throw new AppError(409, 'This authorization is no longer pending.');
  await tx.update(socialAccounts).set({ credentials, scopes, refreshClaim: null, refreshUntil: null, updatedAt: new Date() })
    .where(eq(socialAccounts.id, account.id));
  await publishEvent(tx, account, 'inbox.x.enabled', { accountId: account.id });
}
