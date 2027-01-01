import { z } from 'zod';
import { tiktokPrivacy } from '../contracts/publishing.ts';
import { endpoint, exchangeToken, ProviderError, rejected, type Adapter, type Client, type Credential, type PublishResult } from './provider.ts';

const host = 'https://open.tiktokapis.com';
const token = host + '/v2/oauth/token/';
const directScope = 'video.publish';
const draftScope = 'video.upload';
const reference = z.string().regex(/^[A-Za-z0-9._~-]{1,64}$/);
const envelope = z.object({ data: z.unknown(), error: z.object({ code: z.string() }) });
const preferences = z.object({
  creator_nickname: z.string().min(1).max(250), privacy_level_options: z.array(tiktokPrivacy).max(4),
  comment_disabled: z.boolean(), duet_disabled: z.boolean(), stitch_disabled: z.boolean(),
  max_video_post_duration_sec: z.number().int().positive(),
});

function post(send: typeof fetch, path: string, credential: Credential, data: unknown) {
  return endpoint(send, host + path, { method: 'POST', headers: {
    authorization: 'Bearer ' + credential.accessToken, 'content-type': 'application/json; charset=UTF-8',
  }, body: JSON.stringify(data) });
}

export async function tiktokCreator(send: typeof fetch, credential: Credential, client: Client) {
  const allowed = client.tiktok;
  const draft = !!allowed?.upload && credential.scopes.includes(draftScope);
  if (!allowed?.direct || !credential.scopes.includes(directScope)) return { draft, direct: null };
  const response = await post(send, '/v2/post/publish/creator_info/query/', credential, {});
  if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
  const result = envelope.parse(await response.json());
  if (result.error.code !== 'ok') throw new ProviderError(false);
  const creator = preferences.parse(result.data);
  return { draft, direct: {
    nickname: creator.creator_nickname, maxDuration: creator.max_video_post_duration_sec,
    privacy: creator.privacy_level_options.filter(mode => allowed.audited || mode === 'SELF_ONLY'),
    comment: !creator.comment_disabled, duet: !creator.duet_disabled, stitch: !creator.stitch_disabled,
  } };
}

// Read movie duration from the ISO BMFF movie header. Reject files without an explicit duration.
function mp4Duration(file: ArrayBuffer) {
  const view = new DataView(file);
  const boxes = (begin: number, end: number, type: number) => {
    for (let cursor = begin; cursor + 8 <= end;) {
      let size = view.getUint32(cursor);
      let header = 8;
      if (size === 1 && cursor + 16 <= end) { size = Number(view.getBigUint64(cursor + 8)); header = 16; }
      if (size === 0) size = end - cursor;
      if (size < header || cursor + size > end) return;
      if (view.getUint32(cursor + 4) === type) return { start: cursor + header, end: cursor + size };
      cursor += size;
    }
  };
  const movie = boxes(0, view.byteLength, 0x6d6f6f76);
  const header = movie && boxes(movie.start, movie.end, 0x6d766864);
  if (!header || header.end - header.start < 20) return;
  const version = view.getUint8(header.start);
  if (version !== 0 && (version !== 1 || header.end - header.start < 32)) return;
  const timescale = view.getUint32(header.start + (version === 0 ? 12 : 20));
  const units = version === 0 ? view.getUint32(header.start + 16) : Number(view.getBigUint64(header.start + 24));
  return timescale && units ? units / timescale : undefined;
}

export function tiktokAdapter(send: typeof fetch = (input, init) => fetch(input, init)): Adapter {
  return {
    id: 'tiktok', label: 'TikTok', publishScope: directScope, providerDownloads: true,
    permitsPublish(scopes, client) {
      return (!!client.tiktok?.direct && scopes.includes(directScope)) || (!!client.tiktok?.upload && scopes.includes(draftScope));
    },
    authorize(client, { redirect, state }) {
      const url = new URL('https://www.tiktok.com/v2/auth/authorize/');
      const scopes = ['user.info.basic'];
      if (client.tiktok?.direct) scopes.push(directScope);
      if (client.tiktok?.upload) scopes.push(draftScope);
      url.search = new URLSearchParams({ client_key: client.id, redirect_uri: redirect, state, response_type: 'code', scope: scopes.join(',') }).toString();
      return url;
    },
    exchange(client, { redirect, code }) {
      return exchangeToken(send, token, { client_key: client.id, client_secret: client.secret, grant_type: 'authorization_code', redirect_uri: redirect, code });
    },
    refresh(client, credential) {
      if (!credential.refreshToken) throw new ProviderError(false);
      return exchangeToken(send, token, { client_key: client.id, client_secret: client.secret,
        grant_type: 'refresh_token', refresh_token: credential.refreshToken }, undefined, credential);
    },
    async identity(credential) {
      const result = await endpoint(send, host + '/v2/user/info/?fields=open_id,display_name', {
        headers: { authorization: 'Bearer ' + credential.accessToken },
      });
      if (!result.ok) throw new ProviderError(result.status === 429 || result.status >= 500);
      const response = envelope.parse(await result.json());
      if (response.error.code !== 'ok') throw new ProviderError(false);
      const { user } = z.object({ user: z.object({ open_id: z.string().min(1), display_name: z.string().min(1) }) }).parse(response.data);
      return { externalId: user.open_id, label: user.display_name };
    },
    async avatar(_, credential) {
      const result = await endpoint(send, host + '/v2/user/info/?fields=avatar_url_100,avatar_url', {
        headers: { authorization: 'Bearer ' + credential.accessToken },
      });
      if (!result.ok) throw new ProviderError(result.status === 429 || result.status >= 500);
      const response = envelope.parse(await result.json());
      if (response.error.code !== 'ok') throw new ProviderError(false);
      const { user } = z.object({ user: z.object({ avatar_url_100: z.string().nullish(), avatar_url: z.string().nullish() }) }).parse(response.data);
      return user.avatar_url_100 || user.avatar_url || null;
    },
    validate(body, media, scopes, _youtube, options, client) {
      if (!options) return 'Choose how to share the video to TikTok and confirm the upload.';
      if (media.length !== 1 || media[0].mimeType !== 'video/mp4') return 'Attach one MP4 video for TikTok.';
      if (options.mode === 'draft') {
        return client?.tiktok?.upload && scopes.includes(draftScope) ? null : 'Grant TikTok permission to upload drafts.';
      }
      if (!client?.tiktok?.direct || !scopes.includes(directScope)) return 'Grant TikTok permission to publish videos.';
      if (options.privacy !== 'SELF_ONLY' && !client.tiktok.audited) return 'This TikTok app supports only private direct posts.';
      if (body.length > 2200) return 'Keep the TikTok caption within 2,200 characters.';
      return null;
    },
    async prepare({ body, credential, media, tiktok, client }) {
      const video = media[0];
      if (!tiktok || !video?.publicUrl || !client) return { kind: 'failed', reason: 'provider_rejected' };
      if (tiktok.mode === 'direct') {
        try {
          const { direct } = await tiktokCreator(send, credential, client);
          if (!direct?.privacy.includes(tiktok.privacy) || (tiktok.comment && !direct.comment) ||
            (tiktok.duet && !direct.duet) || (tiktok.stitch && !direct.stitch)) return { kind: 'failed', reason: 'provider_rejected' };
          const duration = mp4Duration(await video.read());
          if (!duration || duration > direct.maxDuration) return { kind: 'failed', reason: 'media_unavailable' };
        } catch { return { kind: 'retry', reason: 'provider_unavailable' }; }
      }
      return { async request() {
        const path = tiktok.mode === 'draft' ? '/v2/post/publish/inbox/video/init/' : '/v2/post/publish/video/init/';
        const postInfo = tiktok.mode === 'direct' ? { post_info: {
          title: body, privacy_level: tiktok.privacy, disable_comment: !tiktok.comment,
          disable_duet: !tiktok.duet, disable_stitch: !tiktok.stitch, brand_organic_toggle: tiktok.ownBrand,
          brand_content_toggle: tiktok.paidPartnership, is_aigc: tiktok.aiGenerated,
        } } : {};
        try {
          const response = await post(send, path, credential, { ...postInfo,
            source_info: { source: 'PULL_FROM_URL', video_url: video.publicUrl },
          });
          if (!response.ok) return rejected(response, true);
          const result = envelope.parse(await response.json());
          if (result.error.code !== 'ok') return { kind: 'failed', reason: 'provider_rejected' };
          const id = z.object({ publish_id: reference }).parse(result.data).publish_id;
          return { kind: 'outcome_unknown', reason: 'provider_processing', externalId: id };
        } catch { return { kind: 'outcome_unknown' }; }
      } };
    },
    async status(credential, id): Promise<PublishResult> {
      try {
        const response = await post(send, '/v2/post/publish/status/fetch/', credential, { publish_id: reference.parse(id) });
        if (!response.ok) return response.status === 429 || response.status >= 500 ? rejected(response, false) : { kind: 'outcome_unknown' };
        const result = envelope.parse(await response.json());
        if (result.error.code !== 'ok') return { kind: 'outcome_unknown' };
        const { status } = z.object({ status: z.string() }).parse(result.data);
        if (status === 'PUBLISH_COMPLETE') return { kind: 'published', externalId: id };
        if (status === 'FAILED') return { kind: 'failed', reason: 'provider_rejected' };
        if (status === 'SEND_TO_USER_INBOX') return { kind: 'outcome_unknown', reason: 'provider_inbox_delivered', externalId: id };
        return { kind: 'outcome_unknown', reason: 'provider_processing', externalId: id };
      } catch { return { kind: 'retry', reason: 'provider_unavailable' }; }
    },
  };
}
