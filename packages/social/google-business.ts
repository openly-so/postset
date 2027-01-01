import { z } from 'zod';
import { googleOAuth } from './google.ts';
import { endpoint, ProviderError, rejected, type Adapter, type Credential } from './provider.ts';

const scope = 'https://www.googleapis.com/auth/business.manage';
const accountsHost = 'https://mybusinessaccountmanagement.googleapis.com/v1';
const locationsHost = 'https://mybusinessbusinessinformation.googleapis.com/v1';
const postsHost = 'https://mybusiness.googleapis.com/v4/';
const account = z.string().regex(/^accounts\/[0-9]+$/);
const location = z.string().regex(/^locations\/[0-9]+$/);
const fullLocation = z.string().regex(/^accounts\/[0-9]+\/locations\/[0-9]+$/);
const review = z.string().regex(/^[A-Za-z0-9_-]{1,250}$/);
const tokenPage = z.string().max(2048).optional();
const rating: Record<string, string> = { ONE: '1', TWO: '2', THREE: '3', FOUR: '4', FIVE: '5' };

export function googleBusinessAdapter(send: typeof fetch = (input, init) => fetch(input, init)): Adapter {
  const headers = (credential: Credential) => ({ authorization: 'Bearer ' + credential.accessToken, 'content-type': 'application/json' });
  async function get<T>(schema: z.ZodType<T>, url: string, credential: Credential) {
    let response: Response;
    try { response = await endpoint(send, url, { headers: headers(credential) }); } catch { throw new ProviderError(true); }
    if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ProviderError(false);
    return parsed.data;
  }

  return {
    id: 'google_business', label: 'Google Business Profile', publishScope: scope, discoveryMaximum: 1, providerDownloads: true,
    ...googleOAuth(send, [scope]),
    async discover(_, credential) {
      if (!credential.scopes.includes(scope)) throw new ProviderError(false);
      const accounts = z.object({ accounts: z.array(z.object({ name: account })).default([]), nextPageToken: tokenPage });
      const locations = z.object({ locations: z.array(z.object({ name: location, title: z.string().min(1),
        metadata: z.object({ canOperateLocalPost: z.boolean().optional() }).optional() })).default([]), nextPageToken: tokenPage });
      const results = [];
      let page: string | undefined;
      for (let count = 0; count < 10; count++) {
        const options = new URLSearchParams({ pageSize: '20', ...(page ? { pageToken: page } : {}) });
        const response = await get(accounts, accountsHost + '/accounts?' + options, credential);
        for (const owner of response.accounts) {
          let next: string | undefined;
          for (let cursor = 0; cursor < 5; cursor++) {
            const filter = new URLSearchParams({ readMask: 'name,title,metadata', pageSize: '30', ...(next ? { pageToken: next } : {}) });
            const items = await get(locations, locationsHost + '/' + owner.name + '/locations?' + filter, credential);
            for (const place of items.locations) {
              if (place.metadata?.canOperateLocalPost === false) continue;
              results.push({ externalId: owner.name + '/' + place.name, label: place.title, credentials: credential });
              if (results.length >= 30) return results;
            }
            next = items.nextPageToken;
            if (!next) break;
          }
        }
        page = response.nextPageToken;
        if (!page) break;
      }
      return results;
    },
    async identity() { throw new ProviderError(false); },
    async avatar(externalId, credential) {
      const { mediaItems } = await get(z.object({ mediaItems: z.array(z.object({
        locationAssociation: z.object({ category: z.string().optional() }).optional(),
        thumbnailUrl: z.string().optional(), googleUrl: z.string().optional(),
      })).default([]) }), postsHost + fullLocation.parse(externalId) + '/media', credential);
      const find = (category: string) => mediaItems.find(item => item.locationAssociation?.category === category);
      const picture = find('PROFILE') ?? find('LOGO');
      return picture?.thumbnailUrl || picture?.googleUrl || null;
    },
    validate(body, media, scopes) {
      if (!scopes.includes(scope)) return 'Grant Google Business Profile permission to manage this location.';
      if (!body.trim() || Array.from(body).length > 1500) return 'Enter a Business Profile update up to 1,500 characters.';
      if (media.length > 1 || media.some(item => item.size > 5_000_000 || !['image/jpeg','image/png'].includes(item.mimeType))) {
        return 'Select at most one JPG or PNG image under 5 MB.';
      }
      return null;
    },
    async prepare({ externalId, body, media, credential }) {
      const parent = fullLocation.safeParse(externalId);
      if (!parent.success || (media.length && !media[0].publicUrl)) return { kind: 'failed', reason: 'provider_rejected' };
      return { async request() {
        try {
          const result = await endpoint(send, postsHost + parent.data + '/localPosts', {
            method: 'POST', headers: headers(credential),
            body: JSON.stringify({ languageCode: 'en', topicType: 'STANDARD', summary: body, ...(media[0] ?
              { media: [{ mediaFormat: 'PHOTO', sourceUrl: media[0].publicUrl }] } : {}) }),
          });
          if (!result.ok) return rejected(result, true);
          const created = z.object({ name: z.string().startsWith(parent.data + '/localPosts/'), state: z.string().optional() }).parse(await result.json());
          if (created.state === 'REJECTED') return { kind: 'failed', reason: 'provider_rejected' };
          if (created.state && created.state !== 'LIVE') return { kind: 'outcome_unknown' };
          return { kind: 'published', externalId: created.name };
        } catch { return { kind: 'outcome_unknown' }; }
      } };
    },
    inbox: {
      requiredScopes: [scope],
      permits(scopes) { return scopes.includes(scope); },
      async sync({ externalId, credential, newest, page }) {
        const place = fullLocation.parse(externalId);
        const query = new URLSearchParams({ pageSize: '50', orderBy: 'updateTime desc', ...(page ? { pageToken: page } : {}) });
        const result = await get(z.object({ reviews: z.array(z.object({ reviewId: review,
          reviewer: z.object({ displayName: z.string().optional() }).optional(), starRating: z.string(),
          comment: z.string().optional(), createTime: z.iso.datetime(), updateTime: z.iso.datetime(),
        })).default([]), nextPageToken: tokenPage }), postsHost + place + '/reviews?' + query, credential);
        const watermark = Math.max(newest ? Date.parse(newest) : 0, Date.now() - 29 * 86400000);
        const fresh = result.reviews.filter(item => Date.parse(item.updateTime) >= watermark);
        return { messages: fresh.map(item => ({
          id: item.reviewId, thread: item.reviewId,
          body: (rating[item.starRating] ? rating[item.starRating] + '/5' : 'Review') + (item.comment ? '\n' + item.comment : ''),
          author: item.reviewer?.displayName || 'Google user', createdAt: new Date(item.updateTime),
        })), next: fresh.length === result.reviews.length ? result.nextPageToken : undefined, newest: fresh[0]?.updateTime ?? newest };
      },
      async reply({ externalId, replyTo, text, credential }) {
        const parent = fullLocation.safeParse(externalId);
        const id = review.safeParse(replyTo);
        if (!parent.success || !id.success) return { kind: 'failed', reason: 'provider_rejected' };
        try {
          const result = await endpoint(send, postsHost + parent.data + '/reviews/' + id.data + '/reply', {
            method: 'PUT', headers: headers(credential), body: JSON.stringify({ comment: text }),
          });
          if (!result.ok) return rejected(result, true);
          return { kind: 'published', externalId: id.data };
        } catch { return { kind: 'outcome_unknown' }; }
      },
    },
  };
}
