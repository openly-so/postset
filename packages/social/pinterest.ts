import { z } from 'zod';
import { attachmentIssue } from '../contracts/publishing-formats.ts';
import { endpoint, exchangeToken, ProviderError, rejected, type Adapter, type Credential, type Preparation } from './provider.ts';

const auth = 'https://api.pinterest.com/v5/oauth/token';
const boardId = z.string().regex(/^[0-9]{1,25}$/);
const tokenScopes = ['boards:read', 'pins:write', 'user_accounts:read'];
export const pinterestVideoScope = 'pins:read';
const uploadEndpoint = z.url().transform(value => new URL(value)).refine(url =>
  url.origin === 'https://pinterest-media-upload.s3-accelerate.amazonaws.com' &&
  url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password);
const videoUpload = z.object({
  media_id: boardId,
  upload_url: uploadEndpoint,
  upload_parameters: z.record(z.string().regex(/^[A-Za-z0-9-]{1,60}$/), z.string().max(16384))
    .refine(fields => Object.keys(fields).length <= 24 && !!fields.policy && !!fields.key && !Object.hasOwn(fields, 'file')),
});
const mediaStatus = z.object({ media_id: boardId, media_type: z.literal('video'),
  status: z.enum(['registered', 'processing', 'succeeded', 'failed']) });

const apiRoot = (credential: Credential) =>
  credential.providerEnvironment === 'sandbox' ? 'https://api-sandbox.pinterest.com/v5' : 'https://api.pinterest.com/v5';

function mediaProcessing(providerMediaId: string, after?: number): Preparation {
  return { kind: 'retry', reason: 'provider_media_processing', providerMediaId, after: after ?? 15000 };
}

export function pinterestAdapter(send: typeof fetch = (input, init) => fetch(input, init)): Adapter {
  const credentialHeader = (clientId: string, secret: string) => 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64');
  return {
    id: 'pinterest', label: 'Pinterest', publishScope: 'pins:write', discoveryMaximum: 1,
    authorize(client, { redirect, state }) {
      return new URL('https://www.pinterest.com/oauth/?' + new URLSearchParams({
        client_id: client.id, redirect_uri: redirect, state, response_type: 'code',
        scope: (client.pinterestVideo ? [...tokenScopes, pinterestVideoScope] : tokenScopes).join(','),
      }));
    },
    exchange(client, { code, redirect }) {
      return exchangeToken(send, auth, { grant_type: 'authorization_code', redirect_uri: redirect, code }, credentialHeader(client.id, client.secret));
    },
    refresh(client, credential) {
      if (!credential.refreshToken) throw new ProviderError(false);
      return exchangeToken(send, auth, { grant_type: 'refresh_token', refresh_token: credential.refreshToken },
        credentialHeader(client.id, client.secret), credential);
    },
    async discover(client, credential) {
      if (!tokenScopes.every(scope => credential.scopes.includes(scope))) throw new ProviderError(false);
      const root = client.sandbox ? 'https://api-sandbox.pinterest.com/v5' : 'https://api.pinterest.com/v5';
      const authorization = { authorization: 'Bearer ' + credential.accessToken };
      const identity = await endpoint(send, root + '/user_account', { headers: authorization });
      if (!identity.ok) throw new ProviderError(identity.status === 429 || identity.status >= 500);
      const username = z.object({ username: z.string().min(1) }).parse(await identity.json()).username;
      const results = [];
      let bookmark: string | null | undefined;
      for (let count = 0; count < 10; count++) {
        const path = '/boards?' + new URLSearchParams({ page_size: '25', ...(bookmark ? { bookmark } : {}) });
        const response = await endpoint(send, root + path, { headers: authorization });
        if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
        const data = z.object({ items: z.array(z.object({ id: boardId, name: z.string().min(1),
          privacy: z.string(), owner: z.object({ username: z.string() }).optional() })), bookmark: z.string().nullish() }).parse(await response.json());
        for (const board of data.items) {
          if (board.privacy !== 'PUBLIC' || (board.owner && board.owner.username !== username)) continue;
          results.push({ externalId: board.id, label: board.name, username,
            credentials: { ...credential, providerEnvironment: client.sandbox ? 'sandbox' as const : 'production' as const } });
          if (results.length >= 30) return results;
        }
        bookmark = data.bookmark;
        if (!bookmark) break;
      }
      return results;
    },
    async identity() { throw new ProviderError(false); },
    // The connected item is a board, so this is its owner's picture.
    async avatar(_, credential) {
      const response = await endpoint(send, apiRoot(credential) + '/user_account', { headers: { authorization: 'Bearer ' + credential.accessToken } });
      if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
      return z.object({ profile_image: z.string().nullish() }).parse(await response.json()).profile_image || null;
    },
    validate(body, media, scopes, _youtube, _tiktok, client) {
      if (!scopes.includes('pins:write')) return 'Connect a Pinterest account authorized to publish Pins.';
      if (Array.from(body).length > 800) return 'Pinterest descriptions support up to 800 characters.';
      if (media.some(item => item.mimeType.startsWith('video/'))) {
        if (!client?.pinterestVideo) return 'Pinterest video Pins are disabled on this installation.';
        if (!scopes.includes(pinterestVideoScope)) return 'Reconnect Pinterest and grant permission to check video processing.';
        return attachmentIssue('pinterestVideo', media);
      }
      if (media.length !== 1 || media.some(item => item.size > 10_000_000 || !['image/jpeg','image/png'].includes(item.mimeType))) {
        return 'Select one JPG or PNG up to 10 MB for Pinterest.';
      }
      return null;
    },
    async prepare({ externalId, body, media, credential, client, providerMediaId }) {
      const root = apiRoot(credential);
      const headers = { authorization: 'Bearer ' + credential.accessToken, 'content-type': 'application/json' };
      const board = boardId.safeParse(externalId);
      if (!board.success) return { kind: 'failed', reason: 'provider_rejected' };
      const asset = media[0];
      if (!asset) return { kind: 'failed', reason: 'media_unavailable' };
      let mediaSource;
      if (asset.mimeType === 'video/mp4') {
        if (!client?.pinterestVideo) return { kind: 'failed', reason: 'provider_rejected' };
        if (!credential.scopes.includes(pinterestVideoScope) || !!client.sandbox !== (credential.providerEnvironment === 'sandbox')) {
          return { kind: 'failed', reason: 'reauthorization_required' };
        }
        if (!providerMediaId) {
          let bytes: ArrayBuffer;
          try { bytes = await asset.read(); }
          catch { return { kind: 'retry', reason: 'media_unavailable' }; }
          let upload: z.infer<typeof videoUpload>;
          try {
            const response = await endpoint(send, root + '/media', { method: 'POST', headers,
              body: JSON.stringify({ media_type: 'video' }) });
            if (!response.ok) return rejected(response, false);
            upload = videoUpload.parse(await response.json());
          } catch { return { kind: 'retry', reason: 'provider_unavailable' }; }
          const form = new FormData();
          for (const [key, value] of Object.entries(upload.upload_parameters)) form.set(key, value);
          form.set('file', new Blob([bytes], { type: 'video/mp4' }), 'pin.mp4');
          try {
            // A fixed-length body is required by the presigned upload endpoint.
            const multipart = new Response(form);
            const response = await send(upload.upload_url.href, {
              method: 'POST', headers: multipart.headers, body: await multipart.arrayBuffer(),
              redirect: 'error', signal: AbortSignal.timeout(45000),
            });
            if (!response.ok && response.status < 500 && response.status !== 408) {
              if (response.status === 429) return rejected(response, false);
              return { kind: 'failed', reason: 'provider_rejected' };
            }
          } catch {
            // The upload may have arrived. Poll its existing media ID before attempting any Pin.
            return mediaProcessing(upload.media_id);
          }
          return mediaProcessing(upload.media_id);
        }
        const reference = boardId.safeParse(providerMediaId);
        if (!reference.success) return { kind: 'failed', reason: 'provider_rejected' };
        try {
          const response = await endpoint(send, root + '/media/' + reference.data, { headers });
          if (!response.ok) {
            const issue = rejected(response, false);
            return issue.kind === 'retry' ? mediaProcessing(reference.data, issue.after) : issue;
          }
          const result = mediaStatus.safeParse(await response.json());
          if (!result.success || result.data.media_id !== reference.data) return mediaProcessing(reference.data);
          if (result.data.status === 'failed') return { kind: 'failed', reason: 'provider_rejected' };
          if (result.data.status !== 'succeeded') return mediaProcessing(reference.data);
        } catch { return mediaProcessing(reference.data); }
        mediaSource = { source_type: 'video_id', media_id: reference.data, cover_image_key_frame_time: 0 };
      } else {
        let image: string;
        try { image = Buffer.from(await asset.read()).toString('base64'); }
        catch { return { kind: 'retry', reason: 'media_unavailable' }; }
        mediaSource = { source_type: 'image_base64', content_type: asset.mimeType, data: image };
      }
      return { async request() {
        try {
          const result = await endpoint(send, root + '/pins', {
            method: 'POST', headers, body: JSON.stringify({ board_id: board.data, description: body, media_source: mediaSource }),
          });
          if (!result.ok) return rejected(result, true);
          if (asset.mimeType === 'video/mp4' && result.status !== 201) return { kind: 'outcome_unknown' };
          return { kind: 'published', externalId: z.object({ id: boardId }).parse(await result.json()).id };
        } catch { return { kind: 'outcome_unknown' }; }
      } };
    },
  };
}
