import { and, eq, gt, lte, or } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import type { loadSmtp } from '../config/index.ts';
import type { Database } from '../database/index.ts';
import { emailDeliveries } from '../database/schema.ts';
import type { Vault } from '../auth/secrets.ts';
import { codeEmail, inviteEmail, noticeEmail, resetEmail, weeklyEmail } from './templates.ts';

type Smtp = NonNullable<ReturnType<typeof loadSmtp>>;
export const templates = ['otp', 'reset', 'invite', 'weekly', 'notice'] as const;
export type Template = typeof templates[number];
export type Mail = { id: string; recipient: string; template: Template; value: string };
export type MailTransport = (mail: Mail) => Promise<void>;

function smtpConnection(smtp: Smtp) {
  return nodemailer.createTransport({
    host: smtp.SMTP_HOST, port: smtp.SMTP_PORT, secure: smtp.SMTP_SECURE, requireTLS: !smtp.SMTP_SECURE,
    auth: smtp.SMTP_USER ? { user: smtp.SMTP_USER, pass: smtp.SMTP_PASS } : undefined,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 25_000,
  });
}

export async function verifySmtp(smtp: Smtp) {
  const transport = smtpConnection(smtp);
  try { await transport.verify(); }
  finally { transport.close(); }
}

export function smtpMail(smtp: Smtp): MailTransport {
  return async mail => {
    const transport = smtpConnection(smtp);
    try {
      const content = mail.template === 'otp' ? codeEmail(mail.recipient, mail.value)
        : mail.template === 'reset' ? resetEmail(mail.recipient, mail.value)
          : mail.template === 'invite' ? inviteEmail(mail.recipient, JSON.parse(mail.value))
            : mail.template === 'notice' ? noticeEmail(mail.recipient, JSON.parse(mail.value))
              : weeklyEmail(mail.recipient, JSON.parse(mail.value));
      await transport.sendMail({
        from: { name: smtp.EMAIL_FROM_NAME, address: smtp.EMAIL_FROM },
        to: mail.recipient, messageId: `<${mail.id}@${smtp.EMAIL_FROM.split('@')[1]}>`, ...content,
      });
    } finally { transport.close(); }
  };
}

export function boundMail(binding: { fetch(request: Request): Promise<Response> }, secret?: unknown): MailTransport | undefined {
  if (typeof secret !== 'string' || secret.length < 32) return undefined;
  return async mail => {
    const result = await binding.fetch(new Request('http://egress.internal/mail', {
      method: 'POST', headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      body: JSON.stringify(mail), redirect: 'error', signal: AbortSignal.timeout(35000),
    }));
    if (!result.ok) throw new Error('Transactional mail relay is unavailable.');
  };
}

export async function deliverEmail(db: Database, smtp: Smtp | undefined, vault: Vault, relay?: MailTransport) {
  const transport = relay ?? (smtp && smtpMail(smtp));
  if (!transport) return false;
  const now = new Date();
  const lease = crypto.randomUUID();
  const row = await db.transaction(async tx => {
    const [item] = await tx.select().from(emailDeliveries).where(and(
      or(eq(emailDeliveries.status, 'pending'), eq(emailDeliveries.status, 'sending')),
      lte(emailDeliveries.availableAt, now), gt(emailDeliveries.expiresAt, now),
    )).orderBy(emailDeliveries.availableAt).limit(1).for('update', { skipLocked: true });
    if (!item) return;
    await tx.update(emailDeliveries).set({
      status: 'sending', attempts: item.attempts + 1, lease, availableAt: new Date(Date.now() + 120_000),
    }).where(eq(emailDeliveries.id, item.id));
    return item;
  });
  if (!row) {
    await db.update(emailDeliveries).set({ status: 'failed', encrypted: '', lease: null }).where(and(
      or(eq(emailDeliveries.status, 'pending'), eq(emailDeliveries.status, 'sending')),
      lte(emailDeliveries.expiresAt, now), lte(emailDeliveries.availableAt, now),
    ));
    return false;
  }

  const owned = and(eq(emailDeliveries.id, row.id), eq(emailDeliveries.lease, lease));
  try {
    if (!(templates as readonly string[]).includes(row.template)) throw new Error('Unsupported email template.');
    const value = await vault.open(row.encrypted, `email:${row.template}:${row.recipient}`);
    await transport({ id: row.id, recipient: row.recipient, template: row.template as Template, value });
    await db.update(emailDeliveries).set({ status: 'sent', encrypted: '', lease: null }).where(owned);
  } catch {
    const retryAt = new Date(Date.now() + 15_000 * (2 ** row.attempts));
    const retry = row.attempts < 4 && retryAt < row.expiresAt;
    await db.update(emailDeliveries).set({
      status: retry ? 'pending' : 'failed', encrypted: retry ? row.encrypted : '', availableAt: retryAt, lease: null,
    }).where(owned);
  }
  return true;
}

/** Seals a message for the delivery worker. Postset only emails when SMTP or the mail relay is configured. */
export async function queueEmail(db: Database, vault: Vault, recipient: string, template: Template, value: string, minutes: number) {
  await db.insert(emailDeliveries).values({
    recipient, template, encrypted: await vault.seal(value, `email:${template}:${recipient}`), expiresAt: new Date(Date.now() + minutes * 60_000),
  });
}
