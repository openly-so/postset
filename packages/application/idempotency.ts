import { and, eq, lte, sql } from 'drizzle-orm';
import { tokenHash, type Vault } from '../auth/secrets.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { idempotencyRequests as requests } from '../database/schema.ts';
import { AppError, type Human } from './identity.ts';

export type Idempotency = { key: string; fingerprint: string };
const retention = sql`now() - interval '24 hours'`;

export async function fingerprintRequest(key: string, body: unknown): Promise<Idempotency> {
  const serialized = JSON.stringify(body, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value);
  return { key, fingerprint: await tokenHash(serialized ?? '') };
}

export function idempotencyResponseContext(organizationId: string, userId: string, operation: string, key: string) {
  return JSON.stringify(['api-response', organizationId, userId, operation, key]);
}

export async function writeOnce<T>(tx: DatabaseTransaction, human: Human, organizationId: string, route: string,
  request: Idempotency | undefined, write: () => Promise<T>, options?: { vault?: Vault; legacyFingerprint?: string }): Promise<T> {
  if (!request) return write();
  const operation = human.delegation ? `${route}:${human.delegation.id}` : route;
  const { key, fingerprint } = request;
  const scope = { organizationId, userId: human.id, operation, key };
  const filter = and(eq(requests.organizationId, organizationId), eq(requests.userId, human.id),
    eq(requests.operation, operation), eq(requests.key, key));
  // The unique constraint serializes identical keys. A failed write rolls back its claim.
  const [claim] = await tx.insert(requests).values({ ...scope, fingerprint }).onConflictDoUpdate({
    target: [requests.organizationId, requests.userId, requests.operation, requests.key],
    set: { fingerprint, response: null, createdAt: sql`now()` },
    setWhere: lte(requests.createdAt, retention),
  }).returning({ key: requests.key });
  const encryptionContext = idempotencyResponseContext(organizationId, human.id, operation, key);
  if (!claim) {
    const [prior] = await tx.select({ fingerprint: requests.fingerprint, response: requests.response }).from(requests).where(filter);
    if (prior?.fingerprint === options?.legacyFingerprint && options?.legacyFingerprint &&
      prior.response && typeof prior.response === 'object' && 'id' in prior.response) {
      return prior.response as T;
    }
    if (prior?.fingerprint !== fingerprint) {
      throw new AppError(409, 'This idempotency key was already used with a different request.', 'idempotency_key_conflict');
    }
    const saved = prior.response as { json?: string; sealed?: string };
    const json = options?.vault && saved.sealed ? await options.vault.open(saved.sealed, encryptionContext) : saved.json;
    if (json === undefined) throw new Error('Stored idempotency response is missing.');
    return (JSON.parse(json) as { value: T }).value;
  }
  const value = await write();
  const json = JSON.stringify({ value });
  const response = options?.vault ? { sealed: await options.vault.seal(json, encryptionContext) } : { json };
  await tx.update(requests).set({ response }).where(filter);
  return value;
}

export async function pruneIdempotencyRequests(db: Database) {
  await db.delete(requests).where(lte(requests.createdAt, retention));
}
