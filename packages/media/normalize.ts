import { and, eq } from 'drizzle-orm';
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

export class MediaRejected extends Error {}

export async function mediaForDestination(db: Database, storage: Storage, provider: string, assets: Asset[], engine?: MediaEngine) {
  const sources: MediaSource[] = [];
  for (const asset of assets) {
    const source = mediaSource(storage, objectKey(asset), asset);
    const bluesky = provider === 'bluesky';
    const transform = bluesky ? 'jpeg-bluesky-v1' : 'jpeg-x-v1';
    const output = bluesky ? blueskyImage : normalized;
    if (!engine || (!bluesky && (provider !== 'x' || !needsVariant(asset)))) {
      sources.push(source);
      continue;
    }
    const keyMaterial = new TextEncoder().encode(`${asset.sha256}:${transform}`);
    const key = Buffer.from(await crypto.subtle.digest('SHA-256', keyMaterial)).toString('hex');
    const where = and(eq(mediaVariants.assetId, asset.id), eq(mediaVariants.specification, transform));
    const [prior] = await db.select().from(mediaVariants).where(where);
    if (prior?.size) {
      sources.push(mediaSource(storage, variantObjectKey(asset, key), { mimeType: prior.mimeType, size: prior.size }));
      continue;
    }
    await db.insert(mediaVariants).values({ assetId: asset.id, specification: transform, key, mimeType: output.mimeType }).onConflictDoNothing();
    const result = await engine.fetch(new Request('http://media-engine:8080/' + transform, {
      method: 'POST', headers: { 'content-type': asset.mimeType }, body: await source.read(), signal: AbortSignal.timeout(bluesky ? 16000 : 42000),
    }));
    if (result.status === 422) throw new MediaRejected('The image could not be normalized for this destination.');
    if (!result.ok || result.headers.get('content-type') !== output.mimeType) throw new Error('Media engine unavailable');
    const data = new Uint8Array(await result.arrayBuffer());
    if (!data.byteLength || data.byteLength > output.size || detectMediaType(data) !== output.mimeType) {
      throw new MediaRejected('The media engine produced an invalid image.');
    }
    await storage.put(variantObjectKey(asset, key), data, output.mimeType);
    await db.update(mediaVariants).set({ size: data.byteLength }).where(where);
    sources.push(mediaSource(storage, variantObjectKey(asset, key), { mimeType: output.mimeType, size: data.byteLength }));
  }
  return sources;
}
