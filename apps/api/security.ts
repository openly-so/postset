import type { OpenAPIHono } from '@hono/zod-openapi';
import { and, desc, eq, gt } from 'drizzle-orm';
import type { Context } from 'hono';
import { z } from 'zod';
import { onlyHuman } from '../../packages/application/access.ts';
import { AppError, type Human } from '../../packages/application/identity.ts';
import type { makeAuth } from '../../packages/auth/index.ts';
import type { Database } from '../../packages/database/index.ts';
import { authAccounts, passkeys, sessions, twoFactors, users } from '../../packages/database/schema.ts';

type Auth = ReturnType<typeof makeAuth>;

/** Password managers and platforms that publish an AAGUID for the passkeys they create. */
const providers: Record<string, string> = {
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'iCloud Keychain',
  'dd4ec289-e01d-41c9-bb89-70fa845d4bf2': 'iCloud Keychain',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Google Password Manager',
  'adce0002-35bc-c60a-648b-0b25f1f05503': 'Chrome on Mac',
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  'bada5566-a7aa-401f-bd96-45619a55120d': '1Password',
  'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden',
  '531126d6-e717-415c-9320-3d9aa6981239': 'Dashlane',
  '53414d53-554e-4700-0000-000000000000': 'Samsung Pass',
};

function provider(passkey: { aaguid: string | null; backedUp: boolean; deviceType: string }) {
  const known = passkey.aaguid && providers[passkey.aaguid.toLowerCase()];
  if (known) return known;
  return passkey.backedUp || passkey.deviceType === 'multiDevice' ? 'Synced passkey' : 'Security key';
}

export function securityRoutes(
  app: OpenAPIHono<{ Variables: { human: Human } }>, db: Database, auth: Auth, googleAvailable: boolean,
  input: <T>(context: Context, schema: z.ZodType<T>) => Promise<T>,
) {
  async function backupCodes(userId: string) {
    const result = await auth.api.viewBackupCodes({ body: { userId } }).catch(() => null);
    return result?.backupCodes ?? [];
  }
  async function hasPassword(userId: string) {
    const [credential] = await db.select({ updatedAt: authAccounts.updatedAt }).from(authAccounts)
      .where(and(eq(authAccounts.userId, userId), eq(authAccounts.providerId, 'credential'))).limit(1);
    return credential;
  }

  app.get('/api/v1/security', async context => {
    const human = context.get('human');
    onlyHuman(human);
    const [[user], keys, accounts, [factor], active] = await Promise.all([
      db.select({ twoFactorEnabled: users.twoFactorEnabled, email: users.email }).from(users).where(eq(users.id, human.id)),
      db.select().from(passkeys).where(eq(passkeys.userId, human.id)).orderBy(desc(passkeys.createdAt)),
      db.select({ providerId: authAccounts.providerId, updatedAt: authAccounts.updatedAt, createdAt: authAccounts.createdAt })
        .from(authAccounts).where(eq(authAccounts.userId, human.id)),
      db.select({ id: twoFactors.id, verified: twoFactors.verified }).from(twoFactors).where(eq(twoFactors.userId, human.id)).limit(1),
      db.$count(sessions, and(eq(sessions.userId, human.id), gt(sessions.expiresAt, new Date()))),
    ]);
    const password = accounts.find(account => account.providerId === 'credential');
    const google = accounts.find(account => account.providerId === 'google');
    const enabled = !!user?.twoFactorEnabled && !!factor && factor.verified !== false;
    const changes = [password?.updatedAt, google?.createdAt, ...keys.map(key => key.createdAt)].filter((value): value is Date => !!value);
    return context.json({
      passkeys: keys.map(key => ({
        id: key.id, name: key.name || 'Passkey', provider: provider(key), createdAt: key.createdAt, lastUsedAt: key.lastUsedAt,
      })),
      password: { set: !!password, changedAt: password?.updatedAt ?? null },
      twoFactor: { enabled, backupCodesLeft: enabled ? (await backupCodes(human.id)).length : 0 },
      google: { available: googleAvailable, connected: !!google, email: google ? user?.email ?? null : null },
      sessions: active,
      lastChange: changes.length ? new Date(Math.max(...changes.map(value => value.getTime()))) : null,
    });
  });

  // Showing backup codes again asks for the password when the account has one, like turning two-factor off does.
  app.post('/api/v1/security/backup-codes', async context => {
    const human = context.get('human');
    onlyHuman(human);
    const { password } = await input(context, z.object({ password: z.string().max(128).optional() }));
    if (await hasPassword(human.id)) {
      if (!password) throw new AppError(400, 'Enter your password to see your backup codes.');
      const valid = await auth.api.verifyPassword({ headers: context.req.raw.headers, body: { password } }).catch(() => null);
      if (!valid?.status) throw new AppError(403, 'That password isn’t right.');
    }
    return context.json({ codes: await backupCodes(human.id) });
  });

  // Accounts created with Google, a passkey or an email code can add a password later.
  app.post('/api/v1/security/password', async context => {
    const human = context.get('human');
    onlyHuman(human);
    const { newPassword } = await input(context, z.object({ newPassword: z.string().min(12).max(128) }));
    if (await hasPassword(human.id)) throw new AppError(409, 'This account already has a password. Change it instead.');
    await auth.api.setPassword({ headers: context.req.raw.headers, body: { newPassword } });
    return context.body(null, 204);
  });
}
