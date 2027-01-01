import { z } from 'zod';
import { endpoint, ProviderError, rejected, type Adapter } from './provider.ts';

import { googleOAuth } from './google.ts';
const uploadScope = 'https://www.googleapis.com/auth/youtube.upload';
const readScope = 'https://www.googleapis.com/auth/youtube.readonly';
const channelId = z.string().regex(/^UC[A-Za-z0-9_-]{22}$/);
const videoId = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
const uploadEndpoint = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';

export function youtubeAdapter(send: typeof fetch = (input, init) => fetch(input, init)): Adapter {
  return {
    id: 'youtube', label: 'YouTube', publishScope: uploadScope,
    ...googleOAuth(send, [uploadScope, readScope]),
    async identity(credential) {
      const response = await endpoint(send, 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
        headers: { authorization: 'Bearer ' + credential.accessToken },
      });
      if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
      const data = z.object({ items: z.array(z.object({ id: channelId,
        snippet: z.object({ title: z.string().min(1), customUrl: z.string().optional() }) })).length(1) }).parse(await response.json());
      const [channel] = data.items;
      return { externalId: channel.id, label: channel.snippet.title, username: channel.snippet.customUrl?.replace(/^@/, '') };
    },
    async avatar(_, credential) {
      const response = await endpoint(send, 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
        headers: { authorization: 'Bearer ' + credential.accessToken },
      });
      if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
      const thumbnail = z.object({ url: z.string() }).optional();
      const { items: [channel] } = z.object({ items: z.array(z.object({
        snippet: z.object({ thumbnails: z.object({ medium: thumbnail, default: thumbnail }).optional() }) })).length(1) }).parse(await response.json());
      const { medium, default: small } = channel.snippet.thumbnails ?? {};
      return medium?.url || small?.url || null;
    },
    validate(body, media, scopes, options) {
      if (!scopes.includes(uploadScope)) return 'Grant YouTube permission to upload videos.';
      if (!options) return 'Enter a YouTube title, visibility and audience.';
      if (new TextEncoder().encode(body).length > 5000 || /[<>]/.test(body)) return 'YouTube requires a description within 5,000 bytes without angle brackets.';
      if (media.length !== 1 || media[0].mimeType !== 'video/mp4') return 'Attach one MP4 video for YouTube.';
      return null;
    },
    async prepare({ body, credential, media, externalId, youtube }) {
      if (!youtube || !media[0] || !channelId.safeParse(externalId).success) return { kind: 'failed', reason: 'provider_rejected' };
      const headers = { authorization: 'Bearer ' + credential.accessToken };
      let file: ArrayBuffer;
      let location: URL;
      try {
        file = await media[0].read();
        const response = await endpoint(send, uploadEndpoint, {
          method: 'POST', headers: { ...headers, 'content-type': 'application/json; charset=utf-8',
            'x-upload-content-type': 'video/mp4', 'x-upload-content-length': String(file.byteLength) },
          body: JSON.stringify({ snippet: { title: youtube.title, description: body, categoryId: '22' },
            status: { privacyStatus: youtube.visibility, selfDeclaredMadeForKids: youtube.madeForKids } }),
        });
        if (!response.ok) return rejected(response, false);
        location = new URL(response.headers.get('location') ?? '');
        if (location.origin !== 'https://www.googleapis.com' || location.pathname !== '/upload/youtube/v3/videos' ||
          location.username || location.password || !location.searchParams.has('upload_id')) return { kind: 'failed', reason: 'provider_rejected' };
      } catch { return { kind: 'retry', reason: 'media_unavailable' }; }
      return { async request() {
        try {
          const response = await send(location.href, {
            method: 'PUT', headers: { ...headers, 'content-type': 'video/mp4', 'content-length': String(file.byteLength) }, body: file,
            redirect: 'manual', signal: AbortSignal.timeout(60000),
          });
          if (response.status === 308) return { kind: 'outcome_unknown' };
          if (!response.ok) return rejected(response, true);
          const created = z.object({ id: videoId, snippet: z.object({ channelId }) }).parse(await response.json());
          if (created.snippet.channelId !== externalId) return { kind: 'outcome_unknown' };
          return { kind: 'published', externalId: created.id };
        } catch { return { kind: 'outcome_unknown' }; }
      } };
    },
  };
}
