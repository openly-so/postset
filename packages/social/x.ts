import { z } from 'zod';
import twitterText from 'twitter-text';
import { endpoint, exchangeToken, ProviderError, rejected, type Adapter, type InboxAdapter } from './provider.ts';

const api = 'https://api.x.com/2';
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const resultId = z.object({ data: z.object({ id: z.string().regex(/^\d+$/) }) });
const scopes = ['tweet.read', 'users.read', 'tweet.write', 'offline.access', 'media.write'];

const mentionId = z.string().regex(/^[0-9]{1,19}$/);
const mentionsSchema = z.object({
  data: z.array(z.object({
    id: mentionId, text: z.string(), author_id: mentionId,
    conversation_id: mentionId, created_at: z.iso.datetime({ offset: true }),
  })).default([]),
  includes: z.object({ users: z.array(z.object({ id: mentionId, username: z.string() })).default([]) }).optional(),
  meta: z.object({ next_token: z.string().optional(), newest_id: mentionId.optional() }).optional(),
});

function xInbox(send: typeof fetch): InboxAdapter {
  const requiredScopes = ['tweet.read', 'users.read', 'tweet.write'];
  return {
    requiredScopes,
    permits: scopes => requiredScopes.every(scope => scopes.includes(scope)),
    async sync({ externalId, credential, newest, page }) {
      const account = mentionId.parse(externalId);
      const url = new URL(api + `/users/${account}/mentions`);
      url.search = new URLSearchParams({
        max_results: '100', 'tweet.fields': 'author_id,created_at,conversation_id', 'user.fields': 'username',
        expansions: 'author_id', ...(newest ? { since_id: newest } : {}), ...(page ? { pagination_token: page } : {}),
      }).toString();
      const response = await endpoint(send, url.href, { headers: { Authorization: `Bearer ${credential.accessToken}` } });
      if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
      const items = mentionsSchema.parse(await response.json());
      const usernames = new Map(items.includes?.users.map(user => [user.id, `@${user.username}`]));
      return {
        messages: items.data.filter(post => post.author_id !== externalId).map(post => ({
          id: post.id, thread: post.conversation_id, post: post.conversation_id, body: post.text, createdAt: new Date(post.created_at),
          author: usernames.get(post.author_id) ?? 'X user',
        })),
        next: items.meta?.next_token, newest: items.meta?.newest_id,
      };
    },
    async reply({ text, replyTo, credential }) {
      const target = mentionId.safeParse(replyTo);
      if (!target.success || !twitterText.parseTweet(text).valid) return { kind: 'failed', reason: 'provider_rejected' };
      try {
        const response = await endpoint(send, api + '/tweets', {
          method: 'POST', headers: { Authorization: `Bearer ${credential.accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, reply: { in_reply_to_tweet_id: target.data } }),
        });
        if (!response.ok) return rejected(response, true);
        return { kind: 'published', externalId: resultId.parse(await response.json()).data.id };
      } catch {
        return { kind: 'outcome_unknown' };
      }
    },
  };
}

export function xAdapter(send: typeof fetch = (input, init) => fetch(input, init)): Adapter {
  return {
    id: 'x', label: 'X', publishScope: 'tweet.write', inbox: xInbox(send),
    authorize(client, { redirect, state, challenge }) {
      const url = new URL('https://x.com/i/oauth2/authorize');
      url.search = new URLSearchParams({
        response_type: 'code', client_id: client.id, redirect_uri: redirect, state,
        code_challenge: challenge, code_challenge_method: 'S256', scope: scopes.join(' '),
      }).toString();
      return url;
    },
    exchange(client, { redirect, code, verifier }) {
      const auth = 'Basic ' + Buffer.from(`${client.id}:${client.secret}`).toString('base64');
      return exchangeToken(send, api + '/oauth2/token', {
        grant_type: 'authorization_code', client_id: client.id, redirect_uri: redirect, code, code_verifier: verifier,
      }, auth);
    },
    refresh(client, credential) {
      if (!credential.refreshToken) throw new ProviderError(false);
      const auth = 'Basic ' + Buffer.from(`${client.id}:${client.secret}`).toString('base64');
      return exchangeToken(send, api + '/oauth2/token', {
        grant_type: 'refresh_token', refresh_token: credential.refreshToken, client_id: client.id,
      }, auth, credential);
    },
    async identity(credential) {
      const response = await endpoint(send, api + '/users/me', { headers: { Authorization: `Bearer ${credential.accessToken}` } });
      if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
      const { data } = z.object({ data: z.object({ id: z.string().regex(/^\d+$/), name: z.string(), username: z.string() }) }).parse(await response.json());
      return { externalId: data.id, label: data.name, username: data.username };
    },
    validate(body, media, scopes) {
      if (!twitterText.parseTweet(body).valid) return 'X requires text within the standard post length limit.';
      if (media.some(item => !imageTypes.has(item.mimeType) || item.size > 5_000_000)) return 'X accepts JPG, PNG or WebP images up to 5 MB in this composer.';
      if (media.length && !scopes.includes('media.write')) return 'Reconnect X and grant media write access.';
      return null;
    },
    async prepare({ body, credential, media }) {
      const headers = { Authorization: `Bearer ${credential.accessToken}`, 'Content-Type': 'application/json' };
      const mediaIds: string[] = [];
      for (const item of media) {
        try {
          const image = Buffer.from(await item.read()).toString('base64');
          const response = await endpoint(send, api + '/media/upload', {
            method: 'POST', headers, body: JSON.stringify({ media: image, media_category: 'tweet_image' }),
          });
          if (!response.ok) return rejected(response, false);
          mediaIds.push(resultId.parse(await response.json()).data.id);
        } catch {
          return { kind: 'retry', reason: 'media_unavailable' };
        }
      }
      return { async request() {
        try {
          const response = await endpoint(send, api + '/tweets', {
            method: 'POST', headers,
            body: JSON.stringify({ text: body, ...(mediaIds.length ? { media: { media_ids: mediaIds } } : {}) }),
          });
          if (!response.ok) return rejected(response, true);
          return { kind: 'published', externalId: resultId.parse(await response.json()).data.id };
        } catch {
          return { kind: 'outcome_unknown' };
        }
      } };
    },
  };
}
