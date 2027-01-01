import { xAdapter } from '../../packages/social/x.ts';
import type { Credential, PrepareMedia } from '../../packages/social/provider.ts';

export const xScopes = ['tweet.read', 'users.read', 'tweet.write', 'offline.access', 'media.write'];

export function xCredential(accessToken = 'fixture-x-token', scopes = xScopes, expiresAt = Date.now() + 3600000, refreshToken?: string): Credential {
  return { accessToken, scopes, expiresAt, ...(refreshToken ? { refreshToken } : {}) };
}

export function xMedia(bytes: Uint8Array, cacheKey?: string, mimeType = 'image/jpeg'): PrepareMedia {
  return {
    mimeType, size: bytes.length, cacheKey,
    read: async () => Uint8Array.from(bytes).buffer,
  };
}

export function encoded(bytes: Uint8Array) {
  return Buffer.from(bytes).toString('base64');
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

export async function within<T>(promise: Promise<T>, ms = 500, label = 'operation') {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function flush(ms = 10) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

type UploadBody = { media: string; media_category: string };
type MetadataBody = { id: string; metadata: { alt_text: { text: string } } };
type TweetBody = { text: string; media?: { media_ids: string[] } };

export function mockX(options: {
  upload?: (body: UploadBody, index: number) => Promise<Response> | Response;
  metadata?: (body: MetadataBody, index: number) => Promise<Response> | Response;
  tweet?: (body: TweetBody, token: string) => Promise<Response> | Response;
  refresh?: (body: URLSearchParams, index: number) => Promise<Response> | Response;
} = {}) {
  const uploads: { media: string; token: string; category: string }[] = [];
  const metadata: { id: string; text: string; token: string; raw: string }[] = [];
  const tweets: { text: string; media?: string[]; token: string }[] = [];
  const refreshes: URLSearchParams[] = [];
  const events: string[] = [];
  let active = 0;
  let maxActive = 0;
  const adapter = xAdapter(async (input, init) => {
    const url = new URL(String(input));
    const token = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
    if (url.pathname === '/2/oauth2/token') {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body ?? ''));
      refreshes.push(body);
      return await (options.refresh?.(body, refreshes.length - 1) ?? Response.json({
        access_token: 'refreshed-token', refresh_token: 'rotated-refresh', expires_in: 3600, scope: xScopes.join(' '),
      }));
    }
    if (url.pathname === '/2/media/upload') {
      const body = JSON.parse(String(init?.body)) as UploadBody;
      const index = uploads.length;
      uploads.push({ media: body.media, token, category: body.media_category });
      events.push('upload');
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        return await (options.upload?.(body, index) ?? Response.json({ data: { id: String(100 + index) } }));
      } finally {
        active--;
      }
    }
    if (url.pathname === '/2/media/metadata') {
      const raw = String(init?.body);
      const body = JSON.parse(raw) as MetadataBody;
      const index = metadata.length;
      metadata.push({ id: body.id, text: body.metadata.alt_text.text, token, raw });
      events.push('metadata');
      return await (options.metadata?.(body, index) ?? Response.json({ data: { id: body.id } }));
    }
    if (url.pathname === '/2/tweets') {
      const body = JSON.parse(String(init?.body)) as TweetBody;
      tweets.push({ text: body.text, media: body.media?.media_ids, token });
      events.push('tweet');
      return await (options.tweet?.(body, token) ?? Response.json({ data: { id: '900' } }, { status: 201 }));
    }
    throw new Error(`Unexpected X request: ${url.pathname}`);
  });
  return { adapter, uploads, metadata, tweets, refreshes, events, maxActive: () => maxActive, active: () => active };
}
