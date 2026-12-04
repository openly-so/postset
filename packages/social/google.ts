import { exchangeToken, ProviderError, type Adapter } from './provider.ts';

const googleToken = 'https://oauth2.googleapis.com/token';

export function googleOAuth(send: typeof fetch, scopes: string[]): Pick<Adapter, 'authorize' | 'exchange' | 'refresh'> {
  return {
    authorize(client, { redirect, state, challenge }) {
      return new URL('https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: client.id, redirect_uri: redirect, state, response_type: 'code', access_type: 'offline', prompt: 'consent',
        scope: scopes.join(' '), code_challenge_method: 'S256', code_challenge: challenge,
      }));
    },
    exchange(client, { redirect, code, verifier }) {
      return exchangeToken(send, googleToken, { grant_type: 'authorization_code', redirect_uri: redirect,
        code, code_verifier: verifier, client_id: client.id, client_secret: client.secret });
    },
    refresh(client, credential) {
      if (!credential.refreshToken) throw new ProviderError(false);
      return exchangeToken(send, googleToken, { grant_type: 'refresh_token', refresh_token: credential.refreshToken,
        client_id: client.id, client_secret: client.secret }, undefined, credential);
    },
  };
}
