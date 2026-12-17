import { z } from 'zod';

const coordinate = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const signingKey = z.object({
  kty: z.literal('EC'), crv: z.literal('P-256'), alg: z.literal('ES256'), kid: z.string().regex(/^[A-Za-z0-9_-]{4,80}$/),
  x: coordinate, y: coordinate, d: coordinate,
});

export function blueskyConfig(raw: unknown, origin: string, messagingPermissions = false) {
  if (!raw) return undefined;
  if (!origin.startsWith('https://')) throw new Error('Bluesky OAuth requires an HTTPS APP_URL');
  try { return { origin, messagingPermissions, privateJwk: signingKey.parse(JSON.parse(String(raw))) }; }
  catch { throw new Error('Invalid Bluesky OAuth signing key'); }
}

export type BlueskyConfig = NonNullable<ReturnType<typeof blueskyConfig>>;
