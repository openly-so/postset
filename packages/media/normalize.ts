import { and, eq } from 'drizzle-orm';
import jpeg from 'jpeg-js';
import { detectMediaType, objectKey } from '../application/media.ts';
import { maximumMediaBytes } from '../contracts/media.ts';
import { attachmentFormats } from '../contracts/publishing-formats.ts';
import type { Database } from '../database/index.ts';
import { mediaAssets, mediaVariants } from '../database/schema.ts';
import type { MediaInfo } from '../social/provider.ts';
import type { Storage } from '../storage/index.ts';

type Asset = typeof mediaAssets.$inferSelect;
export type MediaSource = MediaInfo & { read: () => Promise<ArrayBuffer>; publicUrl?: string };
export type MediaEngine = { fetch(request: Request): Promise<Response> };
const normalized = { mimeType: 'image/jpeg', size: 5_000_000 };
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const blueskyImage = { mimeType: 'image/jpeg', size: attachmentFormats.blueskyImages.size };

function needsVariant(media: MediaInfo) {
  return imageTypes.has(media.mimeType) && media.size > normalized.size && media.size <= maximumMediaBytes;
}

export function expectedMedia(provider: string, media: MediaInfo[], ready: boolean) {
  return provider === 'x' && ready ? media.map(item => needsVariant(item) ? normalized : item) : media;
}

export function variantObjectKey(asset: Asset, key: string) {
  return objectKey({ ...asset, sha256: key });
}

function mediaSource(storage: Storage, key: string, info: MediaInfo): MediaSource {
  return {
    ...info,
    async read() {
      const file = await storage.get(key);
      if (!file || file.size !== info.size) throw new Error('Stored media unavailable');
      const bytes = await new Response(file.stream).arrayBuffer();
      if (bytes.byteLength !== file.size) throw new Error('Stored media changed');
      return bytes;
    },
  };
}

function hasJpegScan(bytes: Uint8Array) {
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9 || offset + 1 >= bytes.length) return false;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) return false;
    if (marker === 0xda) return true;
    offset += length;
  }
  return false;
}

function isDecodableJpeg(bytes: Uint8Array) {
  // The decoder can return blank pixels for a frame with no scan.
  if (!hasJpegScan(bytes)) return false;
  try {
    const { width, height } = jpeg.decode(bytes, {
      useTArray: true, formatAsRGBA: false, tolerantDecoding: false,
      maxResolutionInMP: 2048 ** 2 / 1_000_000, maxMemoryUsageInMB: 64,
    });
    return width > 0 && height > 0;
  } catch {
    return false;
  }
}

export class MediaRejected extends Error {}

async function ensureVariant(db: Database, storage: Storage, asset: Asset, engine: MediaEngine, bluesky: boolean) {
  const source = mediaSource(storage, objectKey(asset), asset);
  const transform = bluesky ? 'jpeg-bluesky-v1' : 'jpeg-x-v1';
  const output = bluesky ? blueskyImage : normalized;
  const keyMaterial = new TextEncoder().encode(`${asset.sha256}:${transform}`);
  const key = Buffer.from(await crypto.subtle.digest('SHA-256', keyMaterial)).toString('hex');
  const where = and(eq(mediaVariants.assetId, asset.id), eq(mediaVariants.specification, transform));
  const [prior] = await db.select().from(mediaVariants).where(where);
  if (prior?.size) {
    return mediaSource(storage, variantObjectKey(asset, key), { mimeType: prior.mimeType, size: prior.size });
  }
  await db.insert(mediaVariants).values({ assetId: asset.id, specification: transform, key, mimeType: output.mimeType }).onConflictDoNothing();
  const bytes = await source.read();
  const signal = AbortSignal.timeout(bluesky ? 16000 : 42000);
  // The deployed container only serves the X route; Bluesky keeps its own cache key and limits.
  const result = await engine.fetch(new Request('http://media-engine:8080/jpeg-x-v1', {
    method: 'POST', headers: { 'content-type': asset.mimeType }, body: bytes, signal,
  }));
  if (result.status === 422) throw new MediaRejected('The image could not be normalized for this destination.');
  if (!result.ok || result.headers.get('content-type') !== output.mimeType) throw new Error('Media engine unavailable');
  const data = new Uint8Array(await result.arrayBuffer());
  if (!data.byteLength || data.byteLength > output.size || detectMediaType(data) !== output.mimeType ||
      (bluesky && !isDecodableJpeg(data))) {
    throw new MediaRejected('The media engine produced an invalid image.');
  }
  await storage.put(variantObjectKey(asset, key), data, output.mimeType);
  await db.update(mediaVariants).set({ size: data.byteLength }).where(where);
  return mediaSource(storage, variantObjectKey(asset, key), { mimeType: output.mimeType, size: data.byteLength });
}

export async function mediaForDestination(db: Database, storage: Storage, provider: string, assets: Asset[], engine?: MediaEngine) {
  const sources: MediaSource[] = [];
  const bluesky = provider === 'bluesky';
  for (const asset of assets) {
    if (!engine || (!bluesky && (provider !== 'x' || !needsVariant(asset)))) {
      sources.push(mediaSource(storage, objectKey(asset), asset));
      continue;
    }
    sources.push(await ensureVariant(db, storage, asset, engine, bluesky));
  }
  return sources;
}

export async function warmMediaVariants(db: Database, storage: Storage, engine: MediaEngine, assetId: string) {
  const [asset] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, assetId));
  if (!asset || !imageTypes.has(asset.mimeType) || asset.size > maximumMediaBytes) return;
  await ensureVariant(db, storage, asset, engine, true);
  if (needsVariant(asset)) await ensureVariant(db, storage, asset, engine, false);
}
