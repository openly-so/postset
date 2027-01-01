import { JoseKey, NodeOAuthClient, type Fetch, type NodeSavedSession, type NodeSavedState, type OAuthClientMetadataInput } from '@atproto/oauth-client-node';
import { and, eq, gt, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AppError, mutableWorkspace, workspaceAccess, type Human } from '../application/identity.ts';
import { tokenHash, type Vault } from '../auth/secrets.ts';
import type { Database } from '../database/index.ts';
import { auditLogs, blueskyAuthorizations, blueskySessions, socialAccounts } from '../database/schema.ts';
import { publishEvent } from '../publishing/state.ts';
import { blueskyChat, blueskyChatScopes } from './bluesky-chat.ts';
import { blueskyImageScope, type BlueskyConfig } from './bluesky-config.ts';
import { attachmentFormats, attachmentIssue } from '../contracts/publishing-formats.ts';
import { ProviderError, rejected, type Adapter, type Credential, type PublishResult } from './provider.ts';
import { lookup, memoize } from '../database/request-cache.ts';
import { countPublishUpload, markPublishConfirmed, measurePublishInterval } from '../publishing/timing.ts';

const scope = 'repo:app.bsky.feed.post?action=create';
const publishingScopes = ['atproto', scope];
const uploadedBlob = z.object({ blob: z.object({
  $type: z.literal('blob'), ref: z.object({ $link: z.string().regex(/^[a-z0-9]{10,120}$/) }),
  mimeType: z.literal('image/jpeg'), size: z.number().int().positive().max(attachmentFormats.blueskyImages.size),
}) });

function oauthScopes(config: BlueskyConfig, includeChat: boolean) {
  return [...publishingScopes, ...(config.imagePermissions ? [blueskyImageScope] : []),
    ...(includeChat ? blueskyChatScopes : [])].join(' ');
}
const callback = '/api/v1/social/callback/bluesky';
const protectedHosts = new Set(['bsky.social', 'public.api.bsky.app', 'api.bsky.app', 'plc.directory', 'entryway.bsky.social']);
type WorkspaceScope = { workspaceId: string; organizationId: string; userId?: string };

function hostedService(url: URL) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    (protectedHosts.has(url.hostname) || url.hostname.endsWith('.host.bsky.network'));
}

const hostedFetch: Fetch = (input, init) => {
  const request = new Request(input, { ...init, redirect: 'error' });
  if (!hostedService(new URL(request.url))) throw new ProviderError(false);
  return fetch(request);
};

export function blueskyMetadata(config: BlueskyConfig): OAuthClientMetadataInput {
  const origin = config.origin as `https://${string}`;
  return {
    client_id: origin + '/.well-known/bluesky-client.json', client_name: 'Postset', client_uri: origin,
    redirect_uris: [`${origin}${callback}`], application_type: 'web', token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_signing_alg: 'ES256', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    dpop_bound_access_tokens: true, jwks_uri: `${origin}/.well-known/bluesky-jwks.json`, scope: oauthScopes(config, true),
  };
}

export function blueskyJwks(config: BlueskyConfig) {
  const { kty, crv, alg, kid, x, y } = config.privateJwk;
  return { keys: [{ kty, crv, alg, kid, x, y, use: 'sig' }] };
}

export function blueskyProvider(db: Database, vault: Vault, config: BlueskyConfig, send: Fetch = hostedFetch) {
  async function client(flowId: string, context: WorkspaceScope) {
    const owned = and(eq(blueskySessions.id, flowId), eq(blueskySessions.workspaceId, context.workspaceId),
      eq(blueskySessions.organizationId, context.organizationId));
    const key = await JoseKey.fromJWK(config.privateJwk);
    return new NodeOAuthClient({
      clientMetadata: blueskyMetadata(config), keyset: [key], fetch: send,
      handleResolver: 'https://public.api.bsky.app',
      requestLock: (name, action) => db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${flowId + name}, 0))`);
        return action();
      }),
      stateStore: {
        async get(key) {
          const digest = await tokenHash(key);
          const [row] = await db.select().from(blueskyAuthorizations).where(and(eq(blueskyAuthorizations.digest, digest),
            eq(blueskyAuthorizations.flowId, flowId), gt(blueskyAuthorizations.expiresAt, new Date())));
          return row ? JSON.parse(await vault.open(row.secretState, 'bluesky:state:' + digest)) as NodeSavedState : undefined;
        },
        async set(key, state) {
          if (!context.userId) throw new AppError(403, 'An administrator must initiate this connection.');
          const digest = await tokenHash(key);
          await db.insert(blueskyAuthorizations).values({
            workspaceId: context.workspaceId, organizationId: context.organizationId, userId: context.userId, flowId, digest,
            secretState: await vault.seal(JSON.stringify(state), 'bluesky:state:' + digest), expiresAt: new Date(Date.now() + 10 * 60000),
          });
        },
        async del(key) {
          await db.delete(blueskyAuthorizations).where(and(eq(blueskyAuthorizations.digest, await tokenHash(key)), eq(blueskyAuthorizations.flowId, flowId)));
        },
      },
      sessionStore: {
        async get(did) {
          const [row] = await db.select().from(blueskySessions).where(and(owned, eq(blueskySessions.did, did)));
          return row ? JSON.parse(await vault.open(row.encrypted, 'bluesky:session:' + flowId)) as NodeSavedSession : undefined;
        },
        async set(did, session) {
          const encrypted = await vault.seal(JSON.stringify(session), 'bluesky:session:' + flowId);
          if (!context.userId) {
            const [saved] = await db.update(blueskySessions).set({ encrypted }).where(and(owned, eq(blueskySessions.did, did))).returning({ id: blueskySessions.id });
            if (!saved) throw new ProviderError(false);
          } else {
            await db.insert(blueskySessions).values({
              id: flowId, workspaceId: context.workspaceId, organizationId: context.organizationId, did, encrypted,
            }).onConflictDoUpdate({ target: blueskySessions.id, set: { encrypted }, setWhere: eq(blueskySessions.did, did) });
          }
        },
        async del(did) {
          await db.delete(blueskySessions).where(and(owned, eq(blueskySessions.did, did)));
        },
      },
    });
  }

  async function begin(human: Human, workspaceId: string, handle?: string) {
    const space = await workspaceAccess(db, human, workspaceId, 'manage');
    if (space.status !== 'active') throw new AppError(409, 'This workspace is archived.');
    const now = new Date();
    await db.delete(blueskyAuthorizations).where(and(eq(blueskyAuthorizations.workspaceId, workspaceId), lt(blueskyAuthorizations.expiresAt, now)));
    await db.delete(blueskySessions).where(and(eq(blueskySessions.workspaceId, workspaceId), isNull(blueskySessions.attachedAt),
      lt(blueskySessions.createdAt, new Date(now.getTime() - 30 * 60000))));
    const oauth = await client(crypto.randomUUID(), { workspaceId, organizationId: space.organizationId, userId: human.id });
    try {
      const url = await oauth.authorize(handle || 'https://bsky.social', {
        scope: oauthScopes(config, config.messagingPermissions), signal: AbortSignal.timeout(15000),
      });
      if (!hostedService(url)) throw new ProviderError(false);
      return url.href;
    } catch { throw new AppError(409, 'Bluesky could not authorize this managed account. Check the handle and try again.'); }
  }

  async function finish(human: Human, query: URLSearchParams) {
    const state = query.get('state');
    if (!state || state.length > 512 || !query.has('code')) throw new AppError(400, 'Invalid Bluesky callback.');
    const [attempt] = await db.update(blueskyAuthorizations).set({ claimedAt: new Date() }).where(and(
      eq(blueskyAuthorizations.digest, await tokenHash(state)), eq(blueskyAuthorizations.userId, human.id),
      gt(blueskyAuthorizations.expiresAt, new Date()), isNull(blueskyAuthorizations.claimedAt),
    )).returning();
    if (!attempt) throw new AppError(400, 'The Bluesky authorization is expired or already used.');
    await workspaceAccess(db, human, attempt.workspaceId, 'manage');
    const oauth = await client(attempt.flowId, { workspaceId: attempt.workspaceId, organizationId: attempt.organizationId, userId: human.id });
    let identity: { did: string; scopes: string[]; handle: string };
    try {
      const { session } = await oauth.callback(query);
      const info = await session.getTokenInfo(false);
      if (!session.did.startsWith('did:plc:')) throw new ProviderError(false);
      const profile = await send('https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=' + encodeURIComponent(session.did));
      const data = profile.ok ? z.object({ handle: z.string().max(253) }).safeParse(await profile.json()) : undefined;
      identity = { did: session.did, scopes: info.scope.split(' '), handle: data?.success ? data.data.handle : session.did };
    } catch { throw new AppError(409, 'The provider could not complete the Bluesky connection.'); }
    const credentials = await vault.seal(JSON.stringify({
      accessToken: attempt.flowId, scopes: identity.scopes, expiresAt: Date.now() + 365 * 86400000,
    }), `social:${attempt.workspaceId}:bluesky:${identity.did}`);
    return db.transaction(async tx => {
      const space = await mutableWorkspace(tx, human, attempt.workspaceId, 'manage');
      if (space.organizationId !== attempt.organizationId || space.status !== 'active') throw new AppError(409, 'The workspace changed during authorization.');
      const [session] = await tx.update(blueskySessions).set({ attachedAt: new Date() }).where(and(
        eq(blueskySessions.id, attempt.flowId), eq(blueskySessions.workspaceId, space.id), eq(blueskySessions.did, identity.did),
      )).returning({ id: blueskySessions.id });
      if (!session) throw new AppError(409, 'The Bluesky session expired.');
      await tx.delete(blueskySessions).where(and(eq(blueskySessions.workspaceId, space.id), eq(blueskySessions.did, identity.did),
        ne(blueskySessions.id, session.id), isNotNull(blueskySessions.attachedAt)));
      const fields = { label: identity.handle, username: identity.handle, scopes: identity.scopes, credentials,
        status: 'connected' as const, updatedAt: new Date(), refreshClaim: null, refreshUntil: null, metricsCheckedAt: null };
      const [account] = await tx.insert(socialAccounts).values({
        provider: 'bluesky', externalId: identity.did, workspaceId: space.id, organizationId: space.organizationId, ...fields,
      }).onConflictDoUpdate({ target: [socialAccounts.workspaceId, socialAccounts.provider, socialAccounts.externalId],
        set: { ...fields, generation: sql`${socialAccounts.generation} + 1` } }).returning({ id: socialAccounts.id });
      await tx.insert(auditLogs).values({ organizationId: space.organizationId, actorId: human.id, action: 'social.connected', subjectId: account.id });
      await publishEvent(tx, { id: account.id, workspaceId: space.id, organizationId: space.organizationId }, 'account.connected', { provider: 'bluesky', accountId: account.id });
      return { workspaceId: space.id, accountId: account.id };
    });
  }

  async function restore(externalId: string, flowId: string) {
    const [stored] = await db.select().from(blueskySessions).where(and(eq(blueskySessions.id, flowId),
      eq(blueskySessions.did, externalId), isNotNull(blueskySessions.attachedAt)));
    if (!stored) throw new ProviderError(false);
    return (await client(stored.id, stored)).restore(stored.did);
  }

  type PrepareFailure = Exclude<PublishResult, { kind: 'published' | 'outcome_unknown' }>;
  type BlueskyAuth = { session: Awaited<ReturnType<typeof restore>>; scopes: string[] } | { failure: PrepareFailure };
  type BlobOutcome = { blob: z.infer<typeof uploadedBlob>['blob'] } | { failed: true };

  async function authenticate(externalId: string, credential: Credential): Promise<BlueskyAuth> {
    let session;
    try { session = await restore(externalId, credential.accessToken); }
    catch {
      return { failure: { kind: 'failed', reason: 'reauthorization_required' } };
    }
    try {
      const info = await session.getTokenInfo(false);
      return { session, scopes: info.scope.split(' ') };
    } catch {
      return { failure: { kind: 'failed', reason: 'reauthorization_required' } };
    }
  }

  const authKey = (accountId: string, accountGeneration: number, externalId: string, credentialHash: string) =>
    `bluesky-auth:${accountId}:${accountGeneration}:${externalId}:${credentialHash}`;
  const blobKey = (accountId: string, accountGeneration: number, credentialHash: string, cacheKey: string) =>
    `bluesky-blob:${accountId}:${accountGeneration}:${credentialHash}:${cacheKey}`;

  const adapter: Adapter = {
    id: 'bluesky', label: 'Bluesky', publishScope: scope,
    directMessages: blueskyChat(async (externalId, flowId) => {
      const session = await restore(externalId, flowId);
      const info = await session.getTokenInfo();
      return { did: session.did, scopes: info.scope.split(' '), fetch: (path, init) => session.fetchHandler(path, init) };
    }),
    authorize() { throw new AppError(400, 'Enter a Bluesky account handle first.'); },
    async exchange() { throw new ProviderError(false); },
    async identity() { throw new ProviderError(false); },
    async refresh(_, credential) { return { ...credential, expiresAt: Date.now() + 365 * 86400000 }; },
    validate(body, media, granted) {
      if (!granted.includes(scope)) return 'Reconnect Bluesky and grant permission to create posts.';
      if ((!body.trim() && !media.length) || Array.from(new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(body)).length > 300 ||
        new TextEncoder().encode(body).length > 3000) return 'Bluesky needs an image or text up to 300 characters.';
      return media.length ? attachmentIssue('blueskyImages', media) : null;
    },
    async preupload({ accountId, accountGeneration, externalId, credential, media }) {
      if (!config.imagePermissions || !media.length || media.some(item => item.mimeType !== 'image/jpeg')) return;
      await measurePublishInterval('preload', async () => {
        const credentialHash = await tokenHash(credential.accessToken);
        const auth = memoize(authKey(accountId, accountGeneration, externalId, credentialHash), () => authenticate(externalId, credential));
        await Promise.all(media.map(item => {
          if (!item.cacheKey) return Promise.resolve();
          return memoize(blobKey(accountId, accountGeneration, credentialHash, item.cacheKey), async (): Promise<BlobOutcome> => {
            const authResult = await auth;
            if ('failure' in authResult || !authResult.scopes.includes(scope) || !authResult.scopes.includes(blueskyImageScope)) {
              return { failed: true };
            }
            try {
              const bytes = await measurePublishInterval('read', () => item.read());
              const response = await measurePublishInterval('upload', () => {
                countPublishUpload();
                return authResult.session.fetchHandler('/xrpc/com.atproto.repo.uploadBlob', {
                  method: 'POST', headers: { 'content-type': item.mimeType }, body: bytes, signal: AbortSignal.timeout(10000),
                });
              });
              if (!response.ok) {
                if (response.body) await response.body.cancel().catch(() => undefined);
                return { failed: true };
              }
              const { blob } = uploadedBlob.parse(await response.json());
              if (blob.size !== bytes.byteLength) return { failed: true };
              return { blob };
            } catch {
              return { failed: true };
            }
          });
        })).then(() => undefined);
      });
    },
    async prepare({ externalId, credential, body, media, accountId, accountGeneration, attempt }) {
      if (media.length && !config.imagePermissions) {
        return { kind: 'failed', reason: 'provider_rejected' };
      }
      if (media.some(asset => asset.mimeType !== 'image/jpeg')) {
        return { kind: 'failed', reason: 'media_unavailable' };
      }
      const reuse = attempt === 1 && accountId !== undefined && accountGeneration !== undefined
        ? { accountId, accountGeneration, credentialHash: await tokenHash(credential.accessToken) } : undefined;
      const authPromise: Promise<BlueskyAuth> = (async () => {
        if (reuse) {
          const cached = lookup<BlueskyAuth>(authKey(reuse.accountId, reuse.accountGeneration, externalId, reuse.credentialHash));
          if (cached) {
            const result = await cached;
            if (!('failure' in result)) return result;
          }
        }
        return authenticate(externalId, credential);
      })();
      const readPromises = media.map(async asset => {
        try {
          return { bytes: await measurePublishInterval('read', () => asset.read()) };
        } catch {
          return { bytes: undefined };
        }
      });
      const [auth, reads] = await Promise.all([authPromise, Promise.all(readPromises)]);
      if ('failure' in auth) {
        return auth.failure;
      }
      const scopes = auth.scopes;
      if (!scopes.includes(scope) || (media.length && !scopes.includes(blueskyImageScope))) {
        return { kind: 'failed', reason: 'reauthorization_required' };
      }
      if (reads.some(result => !result.bytes)) {
        return { kind: 'retry', reason: 'media_unavailable' };
      }
      const session = auth.session;
      const images: { alt: string; image: z.infer<typeof uploadedBlob>['blob'] }[] = [];
      if (media.length) {
        const outcomes = await Promise.all(media.map(async (asset, index):
          Promise<{ failure: PrepareFailure } | { image: { alt: string; image: z.infer<typeof uploadedBlob>['blob'] } }> => {
          const bytes = reads[index].bytes!;
          if (reuse && asset.cacheKey) {
            const cached = lookup<BlobOutcome>(blobKey(reuse.accountId, reuse.accountGeneration, reuse.credentialHash, asset.cacheKey));
            if (cached) {
              const pre = await measurePublishInterval('reuseWait', () => cached);
              if ('blob' in pre && pre.blob.size === bytes.byteLength) {
                return { image: { alt: asset.alt ?? '', image: pre.blob } };
              }
            }
          }
          try {
            const response = await measurePublishInterval('upload', () => {
              countPublishUpload();
              return session.fetchHandler('/xrpc/com.atproto.repo.uploadBlob', {
                method: 'POST', headers: { 'content-type': asset.mimeType }, body: bytes, signal: AbortSignal.timeout(10000),
              });
            });
            if (!response.ok) {
              return { failure: rejected(response, false) };
            }
            const { blob } = uploadedBlob.parse(await response.json());
            if (blob.size !== bytes.byteLength) {
              return { failure: { kind: 'failed' as const, reason: 'provider_rejected' as const } };
            }
            return { image: { alt: asset.alt ?? '', image: blob } };
          } catch {
            return { failure: { kind: 'retry' as const, reason: 'provider_unavailable' as const } };
          }
        }));
        for (const outcome of outcomes) {
          if ('failure' in outcome) {
            return outcome.failure;
          }
          images.push(outcome.image);
        }
      }
      return { async request() {
        try {
          const result = await measurePublishInterval('create', async () => {
            const response = await session.fetchHandler('/xrpc/com.atproto.repo.createRecord', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ repo: session.did, collection: 'app.bsky.feed.post',
                record: { $type: 'app.bsky.feed.post', text: body, createdAt: new Date().toISOString(),
                  ...(images.length ? { embed: { $type: 'app.bsky.embed.images', images } } : {}) } }),
            });
            if (!response.ok) return rejected(response, true);
            const { uri } = z.object({ uri: z.string().startsWith(`at://${session.did}/app.bsky.feed.post/`) }).parse(await response.json());
            return { kind: 'published' as const, externalId: uri };
          });
          if (result.kind === 'published') markPublishConfirmed();
          return result;
        } catch { return { kind: 'outcome_unknown' }; }
      } };
    },
  };
  return { adapter, begin, finish };
}
