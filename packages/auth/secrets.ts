import { eq } from 'drizzle-orm';
import type { Database } from '../database/index.ts';
import { encryptionState } from '../database/schema.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const marker = 'postset/database/v1';

export function randomToken(size = 32) {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(size))).toString('base64url');
}

export async function tokenHash(value: string) {
  return Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(value))).toString('hex');
}

async function importKey(raw: string | undefined) {
  if (!raw || !/^[\w-]{43}$/.test(raw)) throw new Error('The deployment encryption key is missing or invalid');
  const bytes = Uint8Array.from(Buffer.from(raw, 'base64url'));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const version = Buffer.from(digest.subarray(0, 16)).toString('hex');
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { version, key };
}

export async function createVault(raw: string | undefined, previousRaw?: string) {
  const active = await importKey(raw);
  const previous = previousRaw ? await importKey(previousRaw) : undefined;
  if (previous?.version === active.version) throw new Error('The active and previous encryption keys must differ');

  const prefix = 'v2.' + active.version + '.';
  return {
    prefix,
    async seal(value: string, context: string) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, active.key, encoder.encode(value));
      return prefix + Buffer.from(iv).toString('base64url') + '.' + Buffer.from(data).toString('base64url');
    },
    async open(value: string, context: string) {
      const parts = value.split('.');
      const [format] = parts;
      const [iv, data] = parts.slice(-2);
      if (!iv || !data || !((format === 'v1' && parts.length === 3) || (format === 'v2' && parts.length === 4))) {
        throw new Error('Unknown encrypted value format');
      }
      const decrypt = async (key: CryptoKey) => decoder.decode(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: Uint8Array.from(Buffer.from(iv, 'base64url')),
        additionalData: encoder.encode(context),
      }, key, Uint8Array.from(Buffer.from(data, 'base64url'))));
      if (format === 'v1') {
        return decrypt(active.key).catch(error => {
          if (!previous) throw error;
          return decrypt(previous.key);
        });
      }
      if (parts[1] === active.version) return decrypt(active.key);
      if (previous && parts[1] === previous.version) return decrypt(previous.key);
      throw new Error('The encrypted value requires a different deployment key');
    },
  };
}

export type Vault = Awaited<ReturnType<typeof createVault>>;

async function verifyMarker(checkValue: string | undefined, vault: Vault) {
  try {
    if (!checkValue || await vault.open(checkValue, marker) !== marker) throw new Error('marker mismatch');
  } catch {
    throw new Error('The encryption key does not match this database. Restore the original deployment key.');
  }
}

export async function validateVault(db: Database, vault: Vault) {
  let [state] = await db.select().from(encryptionState).where(eq(encryptionState.id, 1));
  if (!state) {
    const checkValue = await vault.seal(marker, marker);
    await db.insert(encryptionState).values({ id: 1, checkValue }).onConflictDoNothing();
    [state] = await db.select().from(encryptionState).where(eq(encryptionState.id, 1));
  }
  await verifyMarker(state?.checkValue, vault);
}

export async function rotateVaultMarker(db: Database, vault: Vault) {
  await db.transaction(async tx => {
    const [state] = await tx.select().from(encryptionState).where(eq(encryptionState.id, 1)).for('update');
    await verifyMarker(state?.checkValue, vault);
    if (!state.checkValue.startsWith(vault.prefix)) {
      await tx.update(encryptionState).set({ checkValue: await vault.seal(marker, marker) }).where(eq(encryptionState.id, 1));
    }
  });
}
