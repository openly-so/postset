import { eq } from 'drizzle-orm';
import type { Database } from '../database/index.ts';
import { encryptionState } from '../database/schema.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function randomToken(size = 32) {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(size))).toString('base64url');
}

export async function tokenHash(value: string) {
  return Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(value))).toString('hex');
}

export async function createVault(raw: string | undefined) {
  if (!raw || !/^[\w-]{43}$/.test(raw)) throw new Error('The deployment encryption key is missing or invalid');
  const bytes = Uint8Array.from(Buffer.from(raw, 'base64url'));
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return {
    async seal(value: string, context: string) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, key, encoder.encode(value));
      return ['v1', Buffer.from(iv).toString('base64url'), Buffer.from(data).toString('base64url')].join('.');
    },
    async open(value: string, context: string) {
      const [version, iv, data] = value.split('.');
      if (version !== 'v1' || !iv || !data) throw new Error('Unknown encrypted value format');
      return decoder.decode(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: Uint8Array.from(Buffer.from(iv, 'base64url')),
        additionalData: encoder.encode(context),
      }, key, Uint8Array.from(Buffer.from(data, 'base64url'))));
    },
  };
}

export type Vault = Awaited<ReturnType<typeof createVault>>;

export async function validateVault(db: Database, vault: Vault) {
  const marker = 'postset/database/v1';
  let [state] = await db.select().from(encryptionState).where(eq(encryptionState.id, 1));
  if (!state) {
    const checkValue = await vault.seal(marker, marker);
    await db.insert(encryptionState).values({ id: 1, checkValue }).onConflictDoNothing();
    [state] = await db.select().from(encryptionState).where(eq(encryptionState.id, 1));
  }
  try {
    if (!state || await vault.open(state.checkValue, marker) !== marker) throw new Error('marker mismatch');
  } catch {
    throw new Error('The encryption key does not match this database. Restore the original deployment key.');
  }
}
