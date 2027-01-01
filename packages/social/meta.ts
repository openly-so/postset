import { z } from 'zod';
import { attachmentIssue, attachmentFormats } from '../contracts/publishing-formats.ts';
import { syncDirectHistory } from './direct-messages.ts';
import { endpoint, ProviderError, rejected, type Adapter, type Client, type DirectMessage, type Credential, type PublishResult } from './provider.ts';

const graph = 'https://graph.facebook.com/v27.0';
const numeric = z.string().regex(/^[0-9]{1,25}$/);
const objectId = z.string().regex(/^[0-9]{1,25}(?:_[0-9]{1,25})?$/);
const token = z.object({ access_token: z.string().min(1) });
const debug = z.object({ data: z.object({
  is_valid: z.literal(true), scopes: z.array(z.string()), expires_at: z.number().int().nonnegative(),
  data_access_expires_at: z.number().int().optional(),
  granular_scopes: z.array(z.object({ scope: z.string(), target_ids: z.array(z.string()).optional() })).optional(),
}) });
const page = z.object({
  id: numeric, name: z.string(), tasks: z.array(z.string()), access_token: z.string().min(1),
  instagram_business_account: z.object({ id: numeric, username: z.string().optional(), name: z.string().optional() }).optional(),
});
const pageList = z.object({ data: z.array(page),
  paging: z.object({ next: z.string().optional(), cursors: z.object({ after: z.string().max(2048).optional() }).optional() }).optional(),
});
const facebookScope = 'pages_manage_posts';
const instagramScope = 'instagram_content_publish';

function graphUrl(path: string, values: Record<string, string>) {
  return graph + path + '?' + new URLSearchParams(values);
}

const messagingId = z.string().min(1).max(512).regex(/^[A-Za-z0-9_+=:/-]+$/);
const messagingTime = z.union([z.string().min(1), z.number()]).transform(value => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? new Date(numeric < 10000000000 ? numeric * 1000 : numeric) : new Date(value);
}).pipe(z.date());
const messagingParty = z.object({ id: numeric, name: z.string().optional(), username: z.string().optional() });
const messagingParties = z.object({ data: z.array(messagingParty).max(10) });
const messagingConversation = z.object({ id: messagingId, updated_time: messagingTime.optional(),
  participants: messagingParties.optional() });
const messagingMessage = z.object({
  id: messagingId, from: messagingParty.optional(), message: z.string().optional(), created_time: messagingTime,
});
const messagingPaging = z.object({
  next: z.string().optional(), cursors: z.object({ after: z.string().max(4096).optional() }).optional(),
}).optional();

export function metaAdapter(id: 'facebook' | 'instagram', send: typeof fetch = (input, init) => fetch(input, init)): Adapter {
  const instagram = id === 'instagram';
  const publishScope = instagram ? instagramScope : facebookScope;
  const inboxScopes = instagram ? ['instagram_manage_comments', 'pages_read_engagement'] :
    ['pages_manage_engagement', 'pages_read_engagement', 'pages_read_user_content'];
  const messagingScope = instagram ? 'instagram_manage_messages' : 'pages_messaging';
  const messagingScopes = ['pages_manage_metadata', messagingScope, instagram ? 'instagram_basic' : 'pages_read_engagement'];
  const permitsMessaging = (scopes: string[], client: Client) =>
    !!client.messagingPermissions && messagingScopes.every(scope => scopes.includes(scope));
  const pageId = (externalId: string, credential: Credential) => instagram
    ? get(z.object({ id: numeric }), graphUrl('/me', { fields: 'id' }), credential.accessToken).then(page => page.id)
    : Promise.resolve(numeric.parse(externalId));

  async function get<T>(schema: z.ZodType<T>, url: string, value?: string) {
    let response: Response;
    try { response = await endpoint(send, url, value ? { headers: { authorization: 'Bearer ' + value } } : undefined); }
    catch { throw new ProviderError(true); }
    if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ProviderError(false);
    return parsed.data;
  }

  return {
    id, label: instagram ? 'Instagram' : 'Facebook Pages', publishScope, providerDownloads: instagram,
    authorize(client, { redirect, state }) {
      return new URL('https://www.facebook.com/v27.0/dialog/oauth?' + new URLSearchParams({
        client_id: client.id, redirect_uri: redirect, state, response_type: 'code',
        scope: [...new Set(['pages_show_list', 'pages_read_engagement', publishScope,
          ...(instagram ? ['instagram_basic'] : []), ...(client.inboxPermissions ? inboxScopes : []),
          ...(client.messagingPermissions ? messagingScopes : [])])].join(','),
        ...(instagram && client.configurationId ? { config_id: client.configurationId } : {}),
      }));
    },
    async exchange(client, { redirect, code }) {
      const first = await get(token, graphUrl('/oauth/access_token', {
        client_id: client.id, client_secret: client.secret, redirect_uri: redirect, code,
      }));
      const long = await get(token, graphUrl('/oauth/access_token', {
        client_id: client.id, client_secret: client.secret, grant_type: 'fb_exchange_token', fb_exchange_token: first.access_token,
      }));
      const { data } = await get(debug, graphUrl('/debug_token', {
        input_token: long.access_token,
      }), client.id + '|' + client.secret);
      if (!data.scopes.includes('pages_show_list')) throw new ProviderError(false);
      return { accessToken: long.access_token, scopes: data.scopes, expiresAt: Math.min(
        data.expires_at || Infinity, data.data_access_expires_at || Infinity, Math.floor(Date.now() / 1000) + 60 * 86400,
      ) * 1000 };
    },
    async discover(client, user) {
      const result = [];
      let after: string | undefined;
      for (let count = 0; count < 10; count++) {
        const response = await get(pageList, graphUrl('/me/accounts', {
          fields: 'id,name,tasks,access_token' + (instagram ? ',instagram_business_account{id,username,name}' : ''),
          limit: '100', ...(after ? { after } : {}),
        }), user.accessToken);
        for (const candidate of response.data) {
          const canCreate = candidate.tasks.some(task => task === 'CREATE_CONTENT' || task === 'MANAGE');
          const mayModerate = !!client.inboxPermissions && candidate.tasks.some(task => task === 'MODERATE' || task === 'MANAGE');
          const mayMessage = !!client.messagingPermissions && candidate.tasks.includes('MESSAGING');
          if (!canCreate && !mayModerate && !mayMessage) continue;
          const account = candidate.instagram_business_account;
          if (instagram && !account) continue;
          try {
            const { data } = await get(debug, graphUrl('/debug_token', { input_token: candidate.access_token }), client.id + '|' + client.secret);
            const scopes = data.scopes.filter(scope => {
              const allowed = data.granular_scopes?.find(item => item.scope === scope)?.target_ids;
              return (!allowed || allowed.some(value => value === candidate.id || value === account?.id)) &&
                (scope !== publishScope || canCreate) && (!inboxScopes.includes(scope) || scope === 'pages_read_engagement' || mayModerate) &&
                (!client.messagingPermissions || scope !== messagingScope || mayMessage);
            });
            const eligible = scopes.includes(publishScope) || (mayModerate && inboxScopes.every(scope => scopes.includes(scope))) || permitsMessaging(scopes, client);
            const candidateExpiry = Math.min(data.expires_at || Infinity, data.data_access_expires_at || Infinity,
              Math.floor(Date.now() / 1000) + 180 * 86400);
            if (eligible && candidateExpiry * 1000 > Date.now() + 120000) {
              const credentials: Credential = { accessToken: candidate.access_token, expiresAt: candidateExpiry * 1000, scopes };
              result.push(instagram && account
                ? { externalId: account.id, label: account.name || account.username || candidate.name, username: account.username, credentials }
                : { externalId: candidate.id, label: candidate.name, credentials });
            }
          } catch (error) {
            if (!(error instanceof ProviderError) || error.temporary) throw error;
          }
          if (result.length >= 30) return result;
        }
        after = response.paging?.next ? response.paging.cursors?.after : undefined;
        if (!after) break;
      }
      return result;
    },
    async refresh() { throw new ProviderError(false); },
    async identity() { throw new ProviderError(false); },
    async avatar(externalId, credential) {
      const account = '/' + numeric.parse(externalId);
      if (instagram) {
        const profile = await get(z.object({ profile_picture_url: z.string().nullish() }),
          graphUrl(account, { fields: 'profile_picture_url' }), credential.accessToken);
        return profile.profile_picture_url || null;
      }
      const { data } = await get(z.object({ data: z.object({ url: z.string().nullish(), is_silhouette: z.boolean().optional() }) }),
        graphUrl(account + '/picture', { redirect: '0', type: 'large' }), credential.accessToken);
      return data.is_silhouette ? null : data.url || null;
    },
    inbox: {
      requiredScopes: inboxScopes,
      permits(scopes, client) { return !!client?.inboxPermissions && inboxScopes.every(scope => scopes.includes(scope)); },
      validateReply(body) { return Array.from(body).length > (instagram ? 2200 : 8000) ? 'Shorten this reply for the selected account.' : null; },
      async sync({ externalId, credential }) {
        const account = numeric.parse(externalId);
        const posts = await get(z.object({ data: z.array(z.object({ id: objectId })).max(12) }),
          graphUrl('/' + account + (instagram ? '/media' : '/posts'), { fields: 'id', limit: '12' }), credential.accessToken);
        const comment = z.object({ id: objectId, message: z.string().optional(), text: z.string().optional(),
          created_time: z.string().optional(), timestamp: z.string().optional(), can_comment: z.boolean().optional(),
          username: z.string().optional(), from: z.object({ id: numeric.optional(), username: z.string().optional(), name: z.string().optional() }).optional(),
        });
        const threads = await Promise.all(posts.data.map(async ({ id: postId }) => {
          const comments = await get(z.object({ data: z.array(comment).max(25) }), graphUrl('/' + postId + '/comments', {
            fields: instagram ? 'id,text,timestamp,username,from' : 'id,message,created_time,from,can_comment', limit: '25',
            ...(instagram ? {} : { filter: 'toplevel', order: 'reverse_chronological' }),
          }), credential.accessToken);
          return comments.data.flatMap(item => {
            const createdAt = new Date(item.created_time ?? item.timestamp ?? '');
            const body = item.text ?? item.message;
            if (!body || !Number.isFinite(createdAt.getTime()) || item.from?.id === account || item.can_comment === false) return [];
            return [{ id: item.id, thread: item.id, body, createdAt, author: item.from?.name || item.from?.username || item.username || (instagram ? 'Instagram user' : 'Facebook user') }];
          });
        }));
        return { messages: threads.flat() };
      },
      async reply({ credential, replyTo, text }) {
        const comment = objectId.safeParse(replyTo);
        if (!comment.success) return { kind: 'failed', reason: 'provider_rejected' };
        try {
          const response = await endpoint(send, graph + '/' + comment.data + (instagram ? '/replies' : '/comments'), {
            method: 'POST', headers: { authorization: 'Bearer ' + credential.accessToken }, body: new URLSearchParams({ message: text }),
          });
          if (!response.ok) return rejected(response, true);
          return { kind: 'published', externalId: z.object({ id: objectId }).parse(await response.json()).id };
        } catch { return { kind: 'outcome_unknown' }; }
      },
    },
    directMessages: {
      requiredScopes: { read: messagingScopes, send: messagingScopes },
      permits: permitsMessaging,
      windowMs: 86400000,
      validateReply(text) {
        return Array.from(text).length > 1000 ? 'Direct messages for this account support up to 1,000 characters.' : null;
      },
      async sync(input) {
        const { credential, externalId } = input;
        const page = await pageId(externalId, credential);
        const ours = (id: string) => id === externalId || id === page;
        const partyName = (party: z.infer<typeof messagingParty>) => party.name || party.username || (instagram ? 'Instagram user' : 'Facebook user');
        return syncDirectHistory(input, {
          async conversations(cursor) {
            const response = await get(z.object({ data: z.array(messagingConversation).max(1), paging: messagingPaging }),
              graphUrl('/' + page + '/conversations', { platform: instagram ? 'instagram' : 'messenger',
                fields: 'id,updated_time,participants', limit: '1', ...(cursor ? { after: cursor } : {}) }), credential.accessToken);
            const first = response.data[0];
            const participant = first?.participants?.data.find(party => !ours(party.id));
            return { thread: first && { id: first.id, updatedAt: first.updated_time, participants: participant ? { label: partyName(participant) } : undefined },
              next: response.paging?.next ? response.paging.cursors?.after : undefined };
          },
          async messages(thread, participants, cursor) {
            const response = await get(z.object({ data: z.array(messagingMessage).max(25), paging: messagingPaging }),
              graphUrl('/' + encodeURIComponent(messagingId.parse(thread)) + '/messages', { fields: 'id,from,created_time,message',
                limit: '25', ...(cursor ? { after: cursor } : {}) }), credential.accessToken);
            const items = response.data.flatMap((message): DirectMessage[] => {
              if (!message.from) return [];
              return [{ id: message.id, thread, body: message.message || 'Attachment', createdAt: message.created_time,
                author: partyName(message.from), participant: participants?.label, direction: ours(message.from.id) ? 'outbound' : 'inbound' }];
            });
            return { items, next: response.paging?.next ? response.paging.cursors?.after : undefined };
          },
        });
      },
      async send({ externalId, thread, text, credential }) {
        let page: string;
        let recipient: string;
        try {
          page = await pageId(externalId, credential);
          const { participants } = await get(z.object({ participants: messagingParties }),
            graphUrl('/' + encodeURIComponent(messagingId.parse(thread)), { fields: 'participants' }), credential.accessToken);
          const others = participants.data.filter(party => party.id !== externalId && party.id !== page);
          if (others.length !== 1) return { kind: 'failed', reason: 'provider_rejected' };
          recipient = others[0].id;
        } catch (error) {
          return error instanceof ProviderError && error.temporary
            ? { kind: 'retry', reason: 'provider_unavailable' } : { kind: 'failed', reason: 'provider_rejected' };
        }
        try {
          const response = await endpoint(send, graph + '/' + page + '/messages', {
            method: 'POST', headers: { authorization: 'Bearer ' + credential.accessToken, 'content-type': 'application/json' },
            body: JSON.stringify({ recipient: { id: recipient }, message: { text }, ...(!instagram ? { messaging_type: 'RESPONSE' } : {}) }),
          });
          if (!response.ok) return rejected(response, true);
          return { kind: 'published', externalId: z.object({ message_id: messagingId }).parse(await response.json()).message_id };
        } catch { return { kind: 'outcome_unknown' }; }
      },
    },
    validate(body, media, scopes) {
      if (instagram) {
        if (!scopes.includes(instagramScope)) return 'Connect an Instagram professional account with permission to publish.';
        if (Array.from(body).length > 2200) return 'Instagram captions support up to 2,200 characters.';
        if (media.length > 1) return attachmentIssue('instagramCarousel', media);
        if (media.length !== 1 || media.some(item => item.mimeType !== 'image/jpeg' || item.size < 1 || item.size > attachmentFormats.instagramCarousel.size)) {
          return 'Select one JPG image up to 8 MB for this Instagram account.';
        }
        return null;
      }
      if (!scopes.includes(facebookScope)) return 'Connect a Facebook Page with permission to publish.';
      if (!body.trim() && !media.length) return 'Add a message or a photo for Facebook.';
      if (media.length > 1 || media.some(item => item.size > 10_000_000 || !['image/jpeg','image/png'].includes(item.mimeType))) {
        return 'Select at most one JPG or PNG image under 10 MB for this Facebook Page.';
      }
      return null;
    },
    async prepare({ body, media, externalId, credential }) {
      const account = numeric.parse(externalId);
      const asset = media[0];
      if (instagram) {
        const urls = media.flatMap(item => item.publicUrl ? [item.publicUrl] : []);
        if (!urls.length || urls.length !== media.length) return { kind: 'failed', reason: 'media_unavailable' };
        const headers = { authorization: 'Bearer ' + credential.accessToken };
        const signal = AbortSignal.timeout(70000);
        const create = (fields: Record<string, string>) => endpoint(send, graph + '/' + account + '/media', {
          method: 'POST', headers, signal, body: new URLSearchParams(fields),
        });
        let container: string;
        try {
          let fields = { image_url: urls[0], caption: body } as Record<string, string>;
          if (urls.length > 1) {
            const children: string[] = [];
            for (const url of urls) {
              const child = await create({ image_url: url, is_carousel_item: 'true' });
              if (!child.ok) return rejected(child, false);
              children.push(z.object({ id: numeric }).parse(await child.json()).id);
            }
            fields = { media_type: 'CAROUSEL', children: children.join(','), caption: body };
          }
          const response = await create(fields);
          if (!response.ok) return rejected(response, false);
          container = z.object({ id: numeric }).parse(await response.json()).id;
          for (let attempt = 0; attempt < 5; attempt++) {
            const status = await get(z.object({ status_code: z.string() }), graphUrl('/' + container, { fields: 'status_code' }), credential.accessToken);
            if (status.status_code === 'FINISHED') {
              return { async request() {
                try {
                  const published = await endpoint(send, graph + '/' + account + '/media_publish', { method: 'POST', headers,
                    body: new URLSearchParams({ creation_id: container }) });
                  if (!published.ok) return rejected(published, true);
                  return { kind: 'published', externalId: z.object({ id: numeric }).parse(await published.json()).id };
                } catch { return { kind: 'outcome_unknown' }; }
              } };
            }
            if (status.status_code === 'ERROR' || status.status_code === 'EXPIRED') return { kind: 'failed', reason: 'provider_rejected' };
            if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 3000));
          }
          return { kind: 'retry', reason: 'provider_unavailable' };
        } catch { return { kind: 'retry', reason: 'provider_unavailable' }; }
      }
      let image: ArrayBuffer | undefined;
      try { image = await asset?.read(); }
      catch { return { kind: 'retry', reason: 'media_unavailable' }; }
      return { async request(): Promise<PublishResult> {
        try {
          const endpointName = image ? '/photos' : '/feed';
          const form = image ? new FormData() : new URLSearchParams({ message: body });
          if (image && form instanceof FormData) {
            form.set('caption', body);
            form.set('source', new Blob([image], { type: asset.mimeType }), asset.mimeType === 'image/png' ? 'post.png' : 'post.jpg');
          }
          const response = await endpoint(send, graph + '/' + account + endpointName, {
            method: 'POST', headers: { authorization: 'Bearer ' + credential.accessToken }, body: form,
          });
          if (!response.ok) {
            if (response.status === 400) {
              const error = z.object({ error: z.object({ code: z.number() }) }).safeParse(await response.clone().json().catch(() => undefined));
              if (error.success && error.data.error.code === 190) return { kind: 'failed', reason: 'reauthorization_required' };
            }
            return rejected(response, true);
          }
          const id = z.string().regex(/^[0-9_]{1,60}$/);
          const confirmed = z.object({ id, post_id: id.optional() }).parse(await response.json());
          return { kind: 'published', externalId: confirmed.post_id ?? confirmed.id };
        } catch { return { kind: 'outcome_unknown' }; }
      } };
    },
  };
}
