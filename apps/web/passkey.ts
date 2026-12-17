import { browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnError } from '@simplewebauthn/browser';
import { request } from './client.ts';

export const passkeysSupported = () => browserSupportsWebAuthn();

function explain(reason: unknown): Error {
  if (reason instanceof WebAuthnError || (reason instanceof Error && reason.name === 'NotAllowedError')) {
    return new Error('The passkey prompt was closed. Try again when you’re ready.');
  }
  return reason instanceof Error ? reason : new Error('Could not use the passkey.');
}

/** Signs in with any passkey registered on this device or a nearby phone. */
export async function signInWithPasskey() {
  const options = await request<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/api/auth/passkey/generate-authenticate-options');
  let response;
  try { response = await startAuthentication({ optionsJSON: options }); } catch (reason) { throw explain(reason); }
  await request('/api/auth/passkey/verify-authentication', { response });
}

/** Adds a passkey to the signed-in account. */
export async function registerPasskey(name?: string) {
  const options = await request<Parameters<typeof startRegistration>[0]['optionsJSON']>('/api/auth/passkey/generate-register-options');
  let response;
  try { response = await startRegistration({ optionsJSON: options }); } catch (reason) { throw explain(reason); }
  await request('/api/auth/passkey/verify-registration', { response, name });
}
