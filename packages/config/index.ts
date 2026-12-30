import { z } from 'zod';
import { loadStripeConfig } from '../billing/config.ts';
import { loadCreditPolicy } from '../billing/policy.ts';
import { blueskyConfig } from '../social/bluesky-config.ts';
import type { Client } from '../social/provider.ts';

const setting = z.string().trim().min(1);
const url = z.url({ protocol: /^https?$/ });
const postgresUrl = z.url({ protocol: /^postgres(ql)?$/ });
const flag = z.enum(['true', 'false', '1', '0']).transform(value => value === 'true' || value === '1');
const secret = z.string().min(32);

const activityApp = z.strictObject({
  clientId: setting, appId: z.string().regex(/^\d{1,20}$/), webhookId: z.string().regex(/^\d{1,20}$/),
  bearerToken: z.string().regex(/^\S+$/),
});

function activityCredential(raw: unknown) {
  if (typeof raw !== 'string') return;
  // A missing or malformed removal credential disables private opt-in, not publishing or cleanup retries.
  try { return activityApp.safeParse(JSON.parse(raw)).data; }
  catch { return undefined; }
}

const storageSchema = z.object({
  STORAGE_S3_ENDPOINT: url,
  STORAGE_S3_REGION: setting,
  STORAGE_S3_BUCKET: setting,
  STORAGE_S3_ACCESS_KEY_ID: setting,
  STORAGE_S3_SECRET_ACCESS_KEY: setting,
  STORAGE_S3_FORCE_PATH_STYLE: flag.optional().default(true),
  STORAGE_PUBLIC_BASE_URL: url.optional(),
});

const mailSchema = z.object({
  SMTP_HOST: setting,
  SMTP_PORT: z.coerce.number().int().min(1).max(65535),
  SMTP_SECURE: flag,
  SMTP_USER: setting.optional(),
  SMTP_PASS: setting.optional(),
  EMAIL_FROM: z.email(),
  EMAIL_FROM_NAME: setting.optional().default('Postset'),
}).refine(value => Boolean(value.SMTP_USER) === Boolean(value.SMTP_PASS));

const aiSchema = z.object({
  AI_BASE_URL: url,
  AI_API_KEY: setting,
  AI_MODEL: setting,
  BACKUP_AI_MODEL: setting.optional(),
});

const providers = {
  facebook: ['META_APP_ID', 'META_APP_SECRET'],
  instagram: ['META_APP_ID', 'META_APP_SECRET'],
  threads: ['THREADS_APP_ID', 'THREADS_APP_SECRET'],
  tiktok: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'],
  x: ['X_CLIENT_ID', 'X_CLIENT_SECRET'],
  linkedin: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'],
  youtube: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  google_business: ['GOOGLE_BUSINESS_CLIENT_ID', 'GOOGLE_BUSINESS_CLIENT_SECRET'],
  pinterest: ['PINTEREST_APP_ID', 'PINTEREST_APP_SECRET'],
} as const;

export type Runtime = 'node' | 'worker';

function parse<T>(schema: z.ZodType<T>, value: unknown, group: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const keys = result.error.issues.map(issue => issue.path.join('.')).filter(Boolean);
    throw new Error(`Invalid ${group} configuration${keys.length ? ` (${keys.join(', ')})` : ''}`);
  }
  return result.data;
}

export function loadSmtp(raw: Record<string, unknown>, required = false) {
  const values = Object.fromEntries(Object.keys(mailSchema.shape).filter(key => typeof raw[key] === 'string' && raw[key].trim())
    .map(key => [key, raw[key]]));
  return required || Object.keys(values).length ? parse(mailSchema, values, 'SMTP') : undefined;
}

export function loadConfig(raw: Record<string, unknown>, runtime: Runtime) {
  const env = Object.fromEntries(Object.entries(raw).filter(([, value]) => typeof value === 'string' && value.trim() !== ''));
  const appUrl = parse(url, env.APP_URL, 'APP_URL');
  if (new URL(appUrl).origin !== appUrl.replace(/\/$/, '')) {
    throw new Error('APP_URL must contain only the public origin');
  }
  const authSecret = parse(secret, env.AUTH_SECRET, 'AUTH_SECRET');
  const mode = parse(z.enum(['self-hosted', 'cloud']), env.POSTSET_MODE ?? 'self-hosted', 'POSTSET_MODE');
  const connectionString = runtime === 'worker'
    ? (raw.HYPERDRIVE as { connectionString?: unknown } | undefined)?.connectionString
    : env.DATABASE_URL;
  const databaseUrl = parse(postgresUrl, connectionString, runtime === 'worker' ? 'HYPERDRIVE' : 'DATABASE_URL');

  const storageKeys = Object.keys(storageSchema.shape).filter(key => key !== 'STORAGE_S3_FORCE_PATH_STYLE');
  const storage = runtime === 'worker' || storageKeys.some(key => env[key])
    ? parse(storageSchema, env, 'S3') : undefined;
  const smtp = loadSmtp(env, mode === 'cloud');
  const vapidKey = z.string().regex(/^[A-Za-z0-9_-]+$/);
  const push = env.POSTSET_VAPID_PUBLIC_KEY || env.POSTSET_VAPID_PRIVATE_KEY ? {
    publicKey: parse(vapidKey.length(87), env.POSTSET_VAPID_PUBLIC_KEY, 'POSTSET_VAPID_PUBLIC_KEY'),
    privateKey: parse(vapidKey.length(43), env.POSTSET_VAPID_PRIVATE_KEY, 'POSTSET_VAPID_PRIVATE_KEY'),
  } : undefined;
  const ai = Object.keys(aiSchema.shape).some(key => env[key]) ? parse(aiSchema, env, 'AI') : undefined;
  const social: Record<string, Client> = Object.fromEntries(Object.entries(providers).flatMap(([provider, [id, key]]) => {
    if (provider === 'google_business' && mode === 'cloud') return [];
    if (provider === 'instagram' && !env.META_INSTAGRAM_CONFIG_ID) return [];
    if (!env[id] && !env[key]) return [];
    const tiktok = provider === 'tiktok' ? {
      direct: parse(flag, env.TIKTOK_DIRECT_POST ?? 'false', 'TIKTOK_DIRECT_POST'),
      upload: parse(flag, env.TIKTOK_DRAFT_UPLOAD ?? 'false', 'TIKTOK_DRAFT_UPLOAD'),
      audited: parse(flag, env.TIKTOK_PUBLIC_POSTS ?? 'false', 'TIKTOK_PUBLIC_POSTS'),
    } : undefined;
    if (tiktok && (!appUrl.startsWith('https://') || (!tiktok.direct && !tiktok.upload))) return [];
    const meta = provider === 'facebook' || provider === 'instagram';
    return [[provider, { id: parse(setting, env[id], id), secret: parse(setting, env[key], key),
      ...(tiktok ? { tiktok } : {}),
      ...(provider === 'threads' && env.THREADS_INBOX_PERMISSIONS
        ? { inboxPermissions: parse(flag, env.THREADS_INBOX_PERMISSIONS, 'THREADS_INBOX_PERMISSIONS') } : {}),
      ...(meta && env.META_INBOX_PERMISSIONS
        ? { inboxPermissions: parse(flag, env.META_INBOX_PERMISSIONS, 'META_INBOX_PERMISSIONS') } : {}),
      ...(meta && env.META_MESSAGING_PERMISSIONS
        ? { messagingPermissions: parse(flag, env.META_MESSAGING_PERMISSIONS, 'META_MESSAGING_PERMISSIONS') } : {}),
      ...(provider === 'instagram' ? { configurationId: parse(z.string().regex(/^\d+$/), env.META_INSTAGRAM_CONFIG_ID, 'META_INSTAGRAM_CONFIG_ID') } : {}),
      ...(provider === 'pinterest' && env.PINTEREST_SANDBOX ? { sandbox: parse(flag, env.PINTEREST_SANDBOX, 'PINTEREST_SANDBOX') } : {}),
      ...(provider === 'pinterest' && env.PINTEREST_VIDEO_PINS ? { pinterestVideo: parse(flag, env.PINTEREST_VIDEO_PINS, 'PINTEREST_VIDEO_PINS') } : {}),
      ...(provider === 'youtube' && env.YOUTUBE_PUBLIC_UPLOADS ? { allowPublicVideo: parse(flag, env.YOUTUBE_PUBLIC_UPLOADS, 'YOUTUBE_PUBLIC_UPLOADS') } : {}),
    }]];
  }));

  const googleLogin = env.GOOGLE_LOGIN_CLIENT_ID || env.GOOGLE_LOGIN_CLIENT_SECRET ? {
    clientId: parse(setting, env.GOOGLE_LOGIN_CLIENT_ID, 'GOOGLE_LOGIN_CLIENT_ID'),
    clientSecret: parse(setting, env.GOOGLE_LOGIN_CLIENT_SECRET, 'GOOGLE_LOGIN_CLIENT_SECRET'),
  } : undefined;
  const legal = env.POSTSET_TERMS_URL && env.POSTSET_PRIVACY_URL
    ? { terms: parse(url, env.POSTSET_TERMS_URL, 'POSTSET_TERMS_URL'), privacy: parse(url, env.POSTSET_PRIVACY_URL, 'POSTSET_PRIVACY_URL') } : undefined;
  const gtm = env.POSTSET_GTM_ID ? parse(z.string().regex(/^GTM-[A-Z0-9]{4,12}$/), env.POSTSET_GTM_ID, 'POSTSET_GTM_ID') : undefined;
  const bluesky = blueskyConfig(env.BLUESKY_PRIVATE_JWK, new URL(appUrl).origin,
    !!env.BLUESKY_PRIVATE_JWK && parse(flag, env.BLUESKY_MESSAGING_PERMISSIONS ?? 'false', 'BLUESKY_MESSAGING_PERMISSIONS'),
    !!env.BLUESKY_PRIVATE_JWK && parse(flag, env.BLUESKY_IMAGE_PERMISSIONS ?? 'false', 'BLUESKY_IMAGE_PERMISSIONS'));
  if (bluesky) social.bluesky = {
    id: bluesky.origin + '/.well-known/bluesky-client.json', secret: String(env.BLUESKY_PRIVATE_JWK),
    messagingPermissions: bluesky.messagingPermissions, imagePermissions: bluesky.imagePermissions,
  };
  const rateSetting = (name: string, fallback: number, max = 1_000_000) =>
    parse(z.coerce.number().int().min(1).max(max), env['POSTSET_RATE_LIMIT_' + name] ?? fallback, 'POSTSET_RATE_LIMIT_' + name);
  const rateLimit = {
    window: rateSetting('WINDOW_SECONDS', 60, 3600),
    ip: rateSetting('IP', 1200),
    auth: rateSetting('AUTH', 30),
    authRead: rateSetting('AUTH_READ', 120),
    read: rateSetting('READ', 300),
    write: rateSetting('WRITE', 120),
    publish: rateSetting('PUBLISH', 60),
    inbox: rateSetting('INBOX', 180),
    webhook: rateSetting('WEBHOOK', 60),
    mcp: rateSetting('MCP', 180),
    organizationMultiplier: rateSetting('ORG_MULTIPLIER', 5, 100),
    workspaceMultiplier: rateSetting('WORKSPACE_MULTIPLIER', 2, 100),
  };
  return {
    runtime, mode, billing: loadStripeConfig(env, mode), policy: loadCreditPolicy(env.POSTSET_CREDIT_POLICY, mode),
    xActivityApp: activityCredential(env.X_ACTIVITY_APP_CREDENTIAL),
    xActivity: {
      webhook: String(env.X_ACTIVITY_WEBHOOK_ID ?? ''), enabled: env.X_CHAT_ENABLED === 'true',
      app: String(env.X_CHAT_CLIENT_APP_ID ?? ''), owner: String(env.X_CHAT_OWNER_USER_ID ?? ''),
      version: String(env.X_CHAT_OWNER_SIGNING_KEY_VERSION ?? ''), keys: String(env.X_CHAT_OWNER_KEYS_BASE64 ?? ''),
    },
    appUrl: new URL(appUrl).origin, authSecret, databaseUrl, storage, smtp, push, ai, social, bluesky, googleLogin, legal, gtm,
    tregToken: mode === 'self-hosted' ? env.TREG_TOKEN as string | undefined : undefined,
    rateLimit,
    encryptionKey: env.POSTSET_ENCRYPTION_KEY as string | undefined,
    previousEncryptionKey: env.POSTSET_PREVIOUS_ENCRYPTION_KEY as string | undefined,
  };
}

export type Config = ReturnType<typeof loadConfig>;
