import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { createAuthMiddleware } from 'better-auth/api';
import { emailOTP, twoFactor } from 'better-auth/plugins';
import { eq } from 'drizzle-orm';
import { passkey } from '@better-auth/passkey';
import type { Config } from '../config/index.ts';
import type { Database } from '../database/index.ts';
import { authAccounts, authRateLimits, emailDeliveries, passkeys, sessions, twoFactors, users, verifications } from '../database/schema.ts';
import type { Vault } from './secrets.ts';

export function makeAuth(db: Database, config: Config, vault: Vault) {
  async function queueEmail(recipient: string, template: 'otp' | 'reset', value: string) {
    await db.insert(emailDeliveries).values({
      recipient, template, encrypted: await vault.seal(value, `email:${template}:${recipient}`),
      expiresAt: new Date(Date.now() + (template === 'otp' ? 10 : 30) * 60_000),
    });
  }

  const baseAdapter = drizzleAdapter(db, {
    provider: 'pg', transaction: true,
    schema: { user: users, session: sessions, account: authAccounts, verification: verifications, rateLimit: authRateLimits, passkey: passkeys, twoFactor: twoFactors },
  });
  const database = (options: Parameters<typeof baseAdapter>[0]) => {
    const adapter = baseAdapter(options);
    return {
      ...adapter,
      async findOne(input: Parameters<typeof adapter.findOne>[0]) {
        if (input.model === 'session' && input.join?.user) {
          const token = input.where?.find((condition: { field?: string; value?: unknown }) => condition.field === 'token')?.value;
          if (typeof token === 'string') {
            const [row] = await db.select({ session: sessions, user: users }).from(sessions)
              .innerJoin(users, eq(users.id, sessions.userId)).where(eq(sessions.token, token)).limit(1);
            return row ? { ...row.session, user: row.user } : null;
          }
        }
        return adapter.findOne(input);
      },
    };
  };

  return betterAuth({
    appName: 'Postset',
    baseURL: config.appUrl,
    secret: config.authSecret,
    trustedOrigins: [config.appUrl],
    database,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      requireEmailVerification: !!config.smtp,
      resetPasswordTokenExpiresIn: 30 * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: config.smtp
        ? async ({ user, url }) => { await queueEmail(user.email, 'reset', url); }
        : undefined,
    },
    emailVerification: { autoSignInAfterVerification: false },
    socialProviders: config.googleLogin ? {
      google: { clientId: config.googleLogin.clientId, clientSecret: config.googleLogin.clientSecret, prompt: 'select_account' },
    } : undefined,
    account: { accountLinking: { enabled: true, trustedProviders: ['google'] } },
    rateLimit: { enabled: true, storage: 'database', window: config.rateLimit.window, max: config.rateLimit.authRead },
    session: {
      // 400 days is the longest cookie life browsers and Better Auth accept; it renews with use, at most once a day.
      expiresIn: 60 * 60 * 24 * 400,
      updateAge: 60 * 60 * 24,
      additionalFields: { location: { type: 'string', required: false, input: false } },
    },
    databaseHooks: {
      session: {
        create: {
          async before(session, context) {
            // A deleted account leaves an anonymous record behind. It can never sign in again.
            const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, session.userId));
            if (owner && /^deleted-[^@]+@deleted\.invalid$/i.test(owner.email)) return false;
            // Workers sit behind Cloudflare, whose visitor location headers can't be forged by the client.
            // Self-hosted deployments get no location rather than a header anyone could set.
            if (config.runtime !== 'worker') return;
            const headers = context?.request?.headers ?? context?.headers;
            const city = headers?.get('cf-ipcity'), country = headers?.get('cf-ipcountry');
            const location = [city, country && country !== 'XX' && country !== 'T1' ? country : null].filter(Boolean).join(', ').slice(0, 120);
            return { data: { ...session, location: location || null } };
          },
        },
      },
    },
    hooks: {
      after: createAuthMiddleware(async context => {
        if (context.path !== '/passkey/verify-authentication' || !context.context.newSession) return;
        const credential = (context.body as { response?: { id?: unknown } } | undefined)?.response?.id;
        if (typeof credential === 'string') await db.update(passkeys).set({ lastUsedAt: new Date() }).where(eq(passkeys.credentialID, credential));
      }),
    },
    advanced: {
      useSecureCookies: config.appUrl.startsWith('https:'),
      ipAddress: { ipAddressHeaders: [config.runtime === 'worker' ? 'cf-connecting-ip' : 'x-postset-client-ip'] },
    },
    plugins: [
      passkey({ rpName: 'Postset', rpID: new URL(config.appUrl).hostname, origin: config.appUrl }),
      // Asked after a password sign-in. Passkeys, Google and email codes already prove possession of a device or inbox.
      twoFactor({ issuer: 'Postset', allowPasswordless: true, backupCodeOptions: { amount: 10 } }),
      ...(config.smtp ? [emailOTP({
        overrideDefaultEmailVerification: true,
        storeOTP: 'hashed',
        expiresIn: 600,
        allowedAttempts: 5,
        async sendVerificationOTP({ email, otp, type }) {
          if (type === 'email-verification' || type === 'sign-in') await queueEmail(email, 'otp', otp);
        },
      })] : []),
    ],
  });
}
