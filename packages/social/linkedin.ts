import { z } from 'zod';
import { endpoint, exchangeToken, ProviderError, rejected, type Adapter } from './provider.ts';

const tokenUrl = 'https://www.linkedin.com/oauth/v2/accessToken';

export function linkedinAdapter(send: typeof fetch = (input, init) => fetch(input, init)): Adapter {
  return {
    id: 'linkedin', label: 'LinkedIn', publishScope: 'w_member_social',
    authorize(client, { state, redirect }) {
      const url = new URL('https://www.linkedin.com/oauth/v2/authorization');
      url.search = new URLSearchParams({
        response_type: 'code', client_id: client.id, redirect_uri: redirect,
        scope: 'openid profile w_member_social', state,
      }).toString();
      return url;
    },
    async exchange(client, { code, redirect }) {
      const tokens = await exchangeToken(send, tokenUrl, {
        grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: client.id, client_secret: client.secret,
      });
      // LinkedIn grants the requested application scopes in the authorization-code flow when scope is omitted.
      return tokens.scopes.length ? tokens : { ...tokens, scopes: ['openid', 'profile', 'w_member_social'] };
    },
    refresh(client, credential) {
      if (!credential.refreshToken) throw new ProviderError(false);
      return exchangeToken(send, tokenUrl, {
        grant_type: 'refresh_token', refresh_token: credential.refreshToken, client_id: client.id, client_secret: client.secret,
      }, undefined, credential);
    },
    async identity(credential) {
      const response = await endpoint(send, 'https://api.linkedin.com/v2/userinfo', { headers: { Authorization: `Bearer ${credential.accessToken}` } });
      if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
      const person = z.object({ sub: z.string().regex(/^[A-Za-z0-9_-]+$/), name: z.string().min(1) }).parse(await response.json());
      return { externalId: person.sub, label: person.name };
    },
    async avatar(_, credential) {
      const response = await endpoint(send, 'https://api.linkedin.com/v2/userinfo', { headers: { Authorization: `Bearer ${credential.accessToken}` } });
      if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
      return z.object({ picture: z.string().nullish() }).parse(await response.json()).picture || null;
    },
    validate(body, media) {
      if (!body.trim() || Array.from(body).length > 3000) return 'LinkedIn requires text up to 3,000 characters.';
      if (media.length) return 'Select text only for this LinkedIn connection.';
      return null;
    },
    async prepare({ body, externalId, credential }) {
      return { async request() {
        try {
          const response = await endpoint(send, 'https://api.linkedin.com/v2/ugcPosts', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${credential.accessToken}`, 'Content-Type': 'application/json',
              'X-Restli-Protocol-Version': '2.0.0',
            },
            body: JSON.stringify({
              author: `urn:li:person:${externalId}`, lifecycleState: 'PUBLISHED',
              specificContent: { 'com.linkedin.ugc.ShareContent': { shareCommentary: { text: body }, shareMediaCategory: 'NONE' } },
              visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC' },
            }),
          });
          if (!response.ok) return rejected(response, true);
          const id = response.headers.get('x-restli-id');
          return id && /^urn:li:(share|ugcPost):\d+$/.test(id) ? { kind: 'published', externalId: id } : { kind: 'outcome_unknown' };
        } catch {
          return { kind: 'outcome_unknown' };
        }
      } };
    },
  };
}
