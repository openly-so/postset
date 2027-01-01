import type { Vault } from '../auth/secrets.ts';
import { writeOnce, type Idempotency } from './idempotency.ts';
import { and, eq, gt } from 'drizzle-orm';
import type { z } from 'zod';
import { mediaIntent, maximumMediaBytes } from '../contracts/media.ts';
import type { Database, DatabaseTransaction } from '../database/index.ts';
import { mediaAssets } from '../database/schema.ts';
import type { Storage } from '../storage/index.ts';
import { requireScope } from './access.ts';
import { AppError, mutableWorkspace, workspaceAccess, type Human } from './identity.ts';

type Asset = typeof mediaAssets.$inferSelect;
export const objectKey = (item: Asset) => `media/${item.storageOrganizationId ?? item.organizationId}/${item.workspaceId}/${item.id}/${item.sha256}`;

const signature = (bytes: Uint8Array, value: number[], offset = 0) => value.every((byte, i) => bytes[offset + i] === byte);

export function detectMediaType(bytes: Uint8Array) {
  if (signature(bytes, [137, 80, 78, 71, 13, 10, 26, 10])) return 'image/png';
  if (signature(bytes, [255, 216, 255])) return 'image/jpeg';
  if (signature(bytes, [82, 73, 70, 70]) && signature(bytes, [87, 69, 66, 80], 8)) return 'image/webp';
  if (signature(bytes, [102, 116, 121, 112], 4)) return 'video/mp4';
  return null;
}

export async function beginUpload<T = { id: string }>(db: Database, human: Human, input: z.infer<typeof mediaIntent>, idempotency?: Idempotency, response?: (item: { id: string; expiresAt: Date }) => Promise<T>, vault?: Vault) {
  requireScope(human, 'media:write');
  return db.transaction(async tx => {
    const workspace = await mutableWorkspace(tx, human, input.workspaceId, 'compose');
    return writeOnce(tx, human, workspace.organizationId, 'POST /api/v1/media/intents', idempotency, async () => {
      const [item] = await tx.insert(mediaAssets).values({
        ...input, organizationId: workspace.organizationId, createdBy: human.id, expiresAt: new Date(Date.now() + 30 * 60_000),
      }).returning({ id: mediaAssets.id, expiresAt: mediaAssets.expiresAt });
      return response ? response(item) : { id: item.id };
    }, { vault });
  });
}

async function ownedAsset(db: Database | DatabaseTransaction, human: Human, id: string, write: boolean, workspaceId?: string) {
  const [item] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, id));
  if (!item || (workspaceId && item.workspaceId !== workspaceId) || (write && item.createdBy !== human.id) || (!write && item.status !== 'ready')) {
    throw new AppError(404, 'Media not found', 'not_found');
  }
  await workspaceAccess(db, human, item.workspaceId, write ? 'compose' : 'read');
  if (write && item.status !== 'ready' && item.expiresAt <= new Date()) throw new AppError(409, 'Upload intent expired');
  return item;
}

async function readUpload(request: Request, expectedSize: number) {
  const declared = request.headers.get('Content-Length');
  if (declared !== null && Number(declared) !== expectedSize) throw new AppError(400, 'Upload does not match the declared size');
  const reader = request.body?.getReader();
  if (!reader || expectedSize > maximumMediaBytes) throw new AppError(400, 'Invalid upload body');
  const bytes = new Uint8Array(expectedSize);
  let position = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (position + part.value.length > expectedSize) throw new AppError(400, 'Upload exceeds the declared size');
      bytes.set(part.value, position);
      position += part.value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (position !== expectedSize) throw new AppError(400, 'Upload does not match the declared size');
  return bytes;
}

async function storeUpload(db: Database | DatabaseTransaction, storage: Storage, item: Asset, request: Request) {
  const bytes = await readUpload(request, item.size);
  const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
  if (sha256 !== item.sha256 || detectMediaType(bytes) !== item.mimeType) {
    throw new AppError(400, 'File checksum or media signature does not match the upload intent');
  }
  // The key includes the verified digest, so concurrent retries can only store identical bytes.
  await storage.put(objectKey(item), bytes, item.mimeType);
  await db.update(mediaAssets).set({ status: 'uploaded' }).where(and(
    eq(mediaAssets.id, item.id), eq(mediaAssets.status, 'pending'), gt(mediaAssets.expiresAt, new Date()),
  ));
}

export async function uploadMedia(db: Database, storage: Storage, human: Human, id: string, request: Request) {
  const item = await ownedAsset(db, human, id, true);
  if (item.status === 'ready') return;
  await storeUpload(db, storage, item, request);
}

export async function uploadIntent(db: Database, storage: Storage, id: string, request: Request) {
  const [item] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, id));
  if (!item) throw new AppError(404, 'Media not found', 'not_found');
  if (item.status !== 'pending') return;
  if (item.expiresAt <= new Date()) throw new AppError(409, 'Upload intent expired');
  await storeUpload(db, storage, item, request);
}

export async function completeMedia(db: Database, human: Human, id: string, idempotency?: Idempotency, workspaceId?: string) {
  requireScope(human, 'media:write');
  return db.transaction(async tx => {
    const item = await ownedAsset(tx, human, id, true, workspaceId);
    return writeOnce(tx, human, item.organizationId, `POST /api/v1/media/${id.toLowerCase()}/complete`, idempotency, async () => {
      if (item.status === 'pending') throw new AppError(409, 'Upload the file before completing the intent');
      await tx.update(mediaAssets).set({ status: 'ready' }).where(and(eq(mediaAssets.id, id), eq(mediaAssets.status, 'uploaded')));
      return { id: item.id, mimeType: item.mimeType, size: item.size };
    });
  });
}

export async function mediaMetadata(db: Database, human: Human, workspaceId: string, mediaId: string) {
  requireScope(human, 'media:read');
  const { id, filename, mimeType, size } = await ownedAsset(db, human, mediaId, false, workspaceId);
  return { id, filename, mimeType, size };
}

export async function getMedia(db: Database, storage: Storage, human: Human, id: string) {
  const item = await ownedAsset(db, human, id, false);
  const object = await storage.get(objectKey(item));
  if (!object) throw new AppError(404, 'Media file missing');
  return { ...object, mimeType: item.mimeType };
}
