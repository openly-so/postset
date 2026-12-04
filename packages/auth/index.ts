import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { emailOTP } from 'better-auth/plugins';
import type { Config } from '../config/index.ts';
import type { Database } from '../database/index.ts';
import { authAccounts, authRateLimits, emailDeliveries, sessions, users, verifications } from '../database/schema.ts';
import type { Vault } from './secrets.ts';

export function makeAuth(db: Database, config: Config, vault: Vault) {
  async function queueEmail(recipient: string, template: 'otp' | 'reset', value: string) {
    await db.insert(emailDeliveries).values({
      recipient, template, encrypted: await vault.seal(value, `email:${template}:${recipient}`),
      expiresAt: new Date(Date.now() + (template === 'otp' ? 10 : 30) * 60_000),
    });
  }

  return betterAuth({
    appName: 'Postset',
    baseURL: config.appUrl,
    secret: config.authSecret,
    trustedOrigins: [config.appUrl],
    database: drizzleAdapter(db, {
      provider: 'pg', transaction: true,
      schema: { user: users, session: sessions, account: authAccounts, verification: verifications, rateLimit: authRateLimits },
    }),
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
    rateLimit: { enabled: true, storage: 'database', window: 60, max: 30 },
    advanced: {
      useSecureCookies: config.appUrl.startsWith('https:'),
      ipAddress: { ipAddressHeaders: [config.runtime === 'worker' ? 'cf-connecting-ip' : 'x-postset-client-ip'] },
    },
    plugins: config.smtp ? [emailOTP({
      overrideDefaultEmailVerification: true,
      disableSignUp: true,
      storeOTP: 'hashed',
      expiresIn: 600,
      allowedAttempts: 5,
      async sendVerificationOTP({ email, otp, type }) {
        if (type === 'email-verification') await queueEmail(email, 'otp', otp);
      },
    })] : [],
  });
}
