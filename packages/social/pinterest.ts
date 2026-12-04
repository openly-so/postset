import { z } from 'zod';
import { endpoint, exchangeToken, ProviderError, rejected, type Adapter } from './provider.ts';

const auth = 'https://api.pinterest.com/v5/oauth/token';
const boardId = z.string().regex(/^[0-9]{1,25}$/);
const tokenScopes = ['boards:read', 'pins:write', 'user_accounts:read'];

export function pinterestAdapter(send: typeof fetch = (input, init) => fetch(input, init)): Adapter {
  const credentialHeader = (clientId: string, secret: string) => 'Basic ' + Buffer.from(clientId + ':' + secret).toString('base64');
  return {
    id: 'pinterest', label: 'Pinterest', publishScope: 'pins:write', discoveryMaximum: 1,
    authorize(client, { redirect, state }) {
      return new URL('https://www.pinterest.com/oauth/?' + new URLSearchParams({
        client_id: client.id, redirect_uri: redirect, state, response_type: 'code', scope: tokenScopes.join(','),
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
    validate(body, media, scopes) {
      if (!scopes.includes('pins:write')) return 'Connect a Pinterest account authorized to publish Pins.';
      if (Array.from(body).length > 800) return 'Pinterest descriptions support up to 800 characters.';
      if (media.length !== 1 || media.some(item => item.size > 10_000_000 || !['image/jpeg','image/png'].includes(item.mimeType))) {
        return 'Select one JPG or PNG up to 10 MB for Pinterest.';
      }
      return null;
    },
    async prepare({ externalId, body, media, credential }) {
      let image: string;
      try { image = Buffer.from(await media[0].read()).toString('base64'); }
      catch { return { kind: 'retry', reason: 'media_unavailable' }; }
      const root = credential.providerEnvironment === 'sandbox' ? 'https://api-sandbox.pinterest.com/v5' : 'https://api.pinterest.com/v5';
      return { async request() {
        try {
          const result = await endpoint(send, root + '/pins', {
            method: 'POST', headers: { authorization: 'Bearer ' + credential.accessToken, 'content-type': 'application/json' },
            body: JSON.stringify({ board_id: boardId.parse(externalId), description: body,
              media_source: { source_type: 'image_base64', content_type: media[0].mimeType, data: image } }),
          });
          if (!result.ok) return rejected(result, true);
          return { kind: 'published', externalId: z.object({ id: boardId }).parse(await result.json()).id };
        } catch { return { kind: 'outcome_unknown' }; }
      } };
    },
  };
}
