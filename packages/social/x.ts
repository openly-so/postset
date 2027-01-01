import { z } from 'zod';
import twitterText from 'twitter-text';
import { tokenHash } from '../auth/secrets.ts';
import { forget, lookup, memoize } from '../database/request-cache.ts';
import { countPublishUpload, markPublishConfirmed, measurePublishInterval } from '../publishing/timing.ts';
import { endpoint, exchangeToken, ProviderError, rejected, type Adapter, type Credential, type InboxAdapter, type MediaInfo, type PrepareMedia, type PublishResult } from './provider.ts';

const api = 'https://api.x.com/2';
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const resultId = z.object({ data: z.object({ id: z.string().regex(/^\d+$/), expires_after_secs: z.number().nonnegative().optional() }) });
const metadataResult = z.object({ data: z.object({ id: z.string().min(1) }) });
const scopes = ['tweet.read', 'users.read', 'tweet.write', 'offline.access', 'media.write'];
export const chatScopes = [...scopes, 'dm.read', 'dm.write'];
// X returns `media` for the deprecated `media.write` alias.
export const xGranted = (granted: string[], required: string[]) => required.every(scope =>
  granted.includes(scope) || scope === 'media.write' && granted.includes('media'));
const imageLimit = 5_000_000;

export function xImageIssue(media: MediaInfo[]) {
  return media.some(item => !imageTypes.has(item.mimeType) || item.size > imageLimit)
    ? 'X accepts JPG, PNG or WebP images up to 5 MB in this composer.' : null;
}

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
  type PrepareFailure = Exclude<PublishResult, { kind: 'published' | 'outcome_unknown' }>;
  type UploadOutcome = { mediaId: string; expiresAt?: number } | { failure: PrepareFailure };
  type UploadState = { failure?: PrepareFailure };
  type UploadLimiter = <T>(task: () => Promise<T>) => Promise<T>;
  type BatchResult = { failure: PrepareFailure } | { outcomes: UploadOutcome[] };
  const uploadLimitKey = 'x-media-upload-limit';

  function failurePriority(failure: PrepareFailure) {
    switch (failure.reason) {
      case 'reauthorization_required': return 5;
      case 'provider_rejected': return 4;
      case 'provider_rate_limited': return 3;
      case 'provider_unavailable': return 2;
      case 'media_unavailable': return 1;
      default: return 0;
    }
  }

  function pickFailure(current: PrepareFailure | undefined, next: PrepareFailure): PrepareFailure {
    if (!current) return next;
    const difference = failurePriority(next) - failurePriority(current);
    if (difference) return difference > 0 ? next : current;
    if (current.kind === 'retry' && next.kind === 'retry' && current.reason === 'provider_rate_limited' &&
        next.reason === 'provider_rate_limited' && (next.after ?? 0) > (current.after ?? 0)) return next;
    return current;
  }

  function createUploadLimiter(max: number): UploadLimiter {
    let active = 0;
    const waiters: (() => void)[] = [];
    return async task => {
      if (active < max) active++;
      else await new Promise<void>(resolve => waiters.push(resolve));
      try { return await task(); }
      finally {
        const next = waiters.shift();
        if (next) next();
        else active--;
      }
    };
  }

  function uploadLimiter() {
    return memoize(uploadLimitKey, async () => createUploadLimiter(2));
  }

  async function uploadKey(accountId: string, accountGeneration: number, credentialHash: string, cacheKey: string, index: number,
    alt?: string | null) {
    const key = `x-media-upload:${accountId}:${accountGeneration}:${credentialHash}:${cacheKey}:${index}`;
    return alt ? `${key}:${await tokenHash(alt)}` : key;
  }

  async function uploadImage(item: PrepareMedia, credential: Credential, limiter: UploadLimiter, state: UploadState): Promise<UploadOutcome> {
    return limiter(async () => {
      if (state.failure) return { failure: state.failure };
      try {
        const bytes = await measurePublishInterval('read', () => item.read());
        const image = Buffer.from(bytes).toString('base64');
        const response = await measurePublishInterval('upload', () => {
          countPublishUpload();
          return endpoint(send, api + '/media/upload', {
            method: 'POST',
            headers: { Authorization: `Bearer ${credential.accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ media: image, media_category: 'tweet_image' }),
          });
        });
        if (!response.ok) {
          const failure = rejected(response, false);
          state.failure = pickFailure(state.failure, failure);
          return { failure };
        }
        const data = resultId.parse(await response.json()).data;
        if (item.alt) {
          const metadata = await measurePublishInterval('upload', () => endpoint(send, api + '/media/metadata', {
            method: 'POST',
            headers: { Authorization: `Bearer ${credential.accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: data.id, metadata: { alt_text: { text: item.alt } } }),
          }));
          if (!metadata.ok) {
            const failure = rejected(metadata, false);
            state.failure = pickFailure(state.failure, failure);
            return { failure };
          }
          const confirmed = metadataResult.safeParse(await metadata.json());
          if (!confirmed.success || confirmed.data.data.id !== data.id) {
            const failure: PrepareFailure = { kind: 'failed', reason: 'provider_rejected' };
            state.failure = pickFailure(state.failure, failure);
            return { failure };
          }
        }
        return { mediaId: data.id,
          ...(data.expires_after_secs !== undefined ? { expiresAt: Date.now() + data.expires_after_secs * 1000 } : {}) };
      } catch {
        const failure: PrepareFailure = { kind: 'retry', reason: 'media_unavailable' };
        state.failure = pickFailure(state.failure, failure);
        return { failure };
      }
    });
  }

  async function resolveUpload(item: PrepareMedia, index: number, credential: Credential, limiter: UploadLimiter,
    state: UploadState, reuse?: { accountId: string; accountGeneration: number; credentialHash: string }): Promise<UploadOutcome> {
    if (!reuse || !item.cacheKey) return uploadImage(item, credential, limiter, state);
    const key = await uploadKey(reuse.accountId, reuse.accountGeneration, reuse.credentialHash, item.cacheKey, index, item.alt);
    const existing = lookup<UploadOutcome>(key);
    if (existing) {
      const outcome = await measurePublishInterval('reuseWait', () => existing);
      if (!('mediaId' in outcome) || outcome.expiresAt === undefined || outcome.expiresAt > Date.now()) return outcome;
      if (lookup(key) === existing) forget(key);
    }
    return memoize(key, () => uploadImage(item, credential, limiter, state));
  }

  async function uploadBatch(count: number, run: (position: number, state: UploadState) => Promise<UploadOutcome>): Promise<BatchResult> {
    const outcomes = new Array<UploadOutcome>(count);
    const state: UploadState = {};
    let next = 0;
    async function worker() {
      while (!state.failure) {
        const index = next++;
        if (index >= count) return;
        const outcome = await run(index, state);
        outcomes[index] = outcome;
        if ('failure' in outcome) {
          state.failure = pickFailure(state.failure, outcome.failure);
          return;
        }
        await Promise.resolve();
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, count) }, () => worker()));
    return state.failure ? { failure: state.failure } : { outcomes };
  }

  return {
    id: 'x', label: 'X', publishScope: 'tweet.write', inbox: xInbox(send),
    authorize(client, { redirect, state, challenge, xChat }) {
      const url = new URL('https://x.com/i/oauth2/authorize');
      url.search = new URLSearchParams({
        response_type: 'code', client_id: client.id, redirect_uri: redirect, state,
        code_challenge: challenge, code_challenge_method: 'S256', scope: (xChat ? chatScopes : scopes).join(' '),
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
      const issue = xImageIssue(media);
      if (issue) return issue;
      if (media.length && !xGranted(scopes, ['media.write'])) return 'Reconnect X and grant media write access.';
      return null;
    },
    async preupload({ accountId, accountGeneration, credential, media }) {
      if (!media.length || xImageIssue(media) || !xGranted(credential.scopes, ['tweet.write', 'media.write'])) return;
      const keyed = media.flatMap((item, index) => item.cacheKey ? [{ item, index }] : []);
      if (!keyed.length) return;
      await measurePublishInterval('preload', async () => {
        const credentialHash = await tokenHash(credential.accessToken);
        const limiter = await uploadLimiter();
        await uploadBatch(keyed.length, (position, state) => {
          const { item, index } = keyed[position];
          return resolveUpload(item, index, credential, limiter, state,
            { accountId, accountGeneration, credentialHash });
        });
      });
    },
    async prepare({ body, credential, media, accountId, accountGeneration, attempt }) {
      const headers = { Authorization: `Bearer ${credential.accessToken}`, 'Content-Type': 'application/json' };
      const images: { mediaId: string; expiresAt?: number }[] = [];
      if (media.length) {
        const reuse = attempt === 1 && accountId !== undefined && accountGeneration !== undefined
          ? { accountId, accountGeneration, credentialHash: await tokenHash(credential.accessToken) } : undefined;
        const limiter = await uploadLimiter();
        const batch = await uploadBatch(media.length, (index, state) =>
          resolveUpload(media[index], index, credential, limiter, state, reuse));
        if ('failure' in batch) return batch.failure;
        for (const outcome of batch.outcomes) {
          if ('failure' in outcome) return outcome.failure;
          if (outcome.expiresAt !== undefined && outcome.expiresAt <= Date.now()) {
            return { kind: 'retry', reason: 'media_unavailable' };
          }
          images.push(outcome);
        }
      }
      return { async request() {
        if (images.some(image => image.expiresAt !== undefined && image.expiresAt <= Date.now())) {
          return { kind: 'retry', reason: 'media_unavailable' };
        }
        const mediaIds = images.map(image => image.mediaId);
        try {
          const result = await measurePublishInterval('create', async () => {
            const response = await endpoint(send, api + '/tweets', {
              method: 'POST', headers,
              body: JSON.stringify({ text: body, ...(mediaIds.length ? { media: { media_ids: mediaIds } } : {}) }),
            });
            if (!response.ok) return rejected(response, true);
            return { kind: 'published' as const, externalId: resultId.parse(await response.json()).data.id };
          });
          if (result.kind === 'published') markPublishConfirmed();
          return result;
        } catch {
          return { kind: 'outcome_unknown' };
        }
      } };
    },
  };
}
