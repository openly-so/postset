import { z } from 'zod';
import type { Config } from '../config/index.ts';
import type { tiktokOptions, youtubeOptions } from '../contracts/publishing.ts';

export const credentialSchema = z.object({
  accessToken: z.string().min(1), refreshToken: z.string().min(1).optional(),
  scopes: z.array(z.string()), expiresAt: z.number().int().positive(),
  providerEnvironment: z.enum(['sandbox', 'production']).optional(),
});

export type Credential = z.infer<typeof credentialSchema>;
export type YoutubeOptions = z.infer<typeof youtubeOptions>;
export type TiktokOptions = z.infer<typeof tiktokOptions>;
export const candidateSchema = z.object({
  externalId: z.string().min(1).max(250), label: z.string().trim().min(1).max(250), username: z.string().max(250).optional(),
  credentials: credentialSchema,
});
export type Candidate = z.infer<typeof candidateSchema>;
export type MediaInfo = { mimeType: string; size: number };
export type PublicationError = 'reauthorization_required' | 'provider_rejected' | 'provider_rate_limited' | 'provider_unavailable' | 'media_unavailable'
  | 'provider_media_processing' | 'provider_media_timeout';
export type PublishResult =
  | { kind: 'published'; externalId: string }
  | { kind: 'retry'; reason: PublicationError; after?: number; providerMediaId?: string }
  | { kind: 'failed'; reason: PublicationError }
  | { kind: 'outcome_unknown'; externalId?: string; reason?: 'provider_processing' | 'provider_inbox_delivered' };
export type Delivery = { request: () => Promise<PublishResult> };
export type Preparation = Delivery | Exclude<PublishResult, { kind: 'published' | 'outcome_unknown' }>;
export type PrepareMedia = MediaInfo & { read: () => Promise<ArrayBuffer>; publicUrl?: string; cacheKey?: string; alt?: string | null };
export type PreuploadInput = { accountId: string; accountGeneration: number; externalId: string; credential: Credential; media: PrepareMedia[] };
export type Client = { id: string; secret: string; inboxPermissions?: boolean; messagingPermissions?: boolean; configurationId?: string; sandbox?: boolean; allowPublicVideo?: boolean;
  imagePermissions?: boolean; pinterestVideo?: boolean;
  tiktok?: { direct: boolean; upload: boolean; audited: boolean } };
/** `post` is the external id of the post a comment answers, when the provider reports it. */
export type InboundMessage = { id: string; thread: string; body: string; author: string; createdAt: Date; post?: string; reply?: boolean };
export type InboxSyncInput = { externalId: string; credential: Credential; newest?: string; page?: string };
type InboxPage<Message> = { messages: Message[]; next?: string; newest?: string };
export type InboxAdapter = {
  requiredScopes?: string[];
  permits(scopes: string[], client?: Client): boolean;
  validateReply?(body: string): string | null;
  sync(input: InboxSyncInput): Promise<InboxPage<InboundMessage>>;
  reply(input: { externalId: string; text: string; replyTo: string; credential: Credential }): Promise<PublishResult>;
};

export type DirectMessage = Omit<InboundMessage, 'post'> & {
  direction: 'inbound' | 'outbound'; participant?: string;
};
export type DirectMessageAdapter = {
  requiredScopes: { read: string[]; send: string[] };
  permits(scopes: string[], client: Client, operation: 'read' | 'send'): boolean;
  validateReply(body: string): string | null;
  windowMs?: number;
  sync(input: InboxSyncInput): Promise<InboxPage<DirectMessage>>;
  send(input: { externalId: string; thread: string; text: string; credential: Credential }): Promise<PublishResult>;
};
export type Adapter = {
  id: 'x' | 'linkedin' | 'threads' | 'bluesky' | 'facebook' | 'instagram' | 'pinterest' | 'youtube' | 'google_business' | 'tiktok';
  label: string;
  publishScope: string;
  providerDownloads?: boolean;
  discoveryMaximum?: number;
  inbox?: InboxAdapter;
  directMessages?: DirectMessageAdapter;
  permitsPublish?(scopes: string[], client: Client): boolean;
  status?(credential: Credential, reference: string): Promise<PublishResult>;
  authorize(client: Client, input: { redirect: string; state: string; challenge: string; xChat?: boolean }): URL;
  exchange(client: Client, input: { redirect: string; code: string; verifier: string }): Promise<Credential>;
  discover?(client: Client, credential: Credential): Promise<Candidate[]>;
  refresh(client: Client, credential: Credential): Promise<Credential>;
  identity(credential: Credential): Promise<{ externalId: string; label: string; username?: string }>;
  /** The URL of the account's profile picture, or null when the network says there is none. */
  avatar?(externalId: string, credential: Credential): Promise<string | null>;
  validate(body: string, media: MediaInfo[], scopes: string[], youtube?: YoutubeOptions, tiktok?: TiktokOptions, client?: Client): string | null;
  preupload?(input: PreuploadInput): Promise<void>;
  prepare(input: {
    body: string; externalId: string; credential: Credential; media: PrepareMedia[];
    youtube?: YoutubeOptions; tiktok?: TiktokOptions; client?: Client; providerMediaId?: string;
    accountId?: string; accountGeneration?: number; attempt?: number;
  }): Promise<Preparation>;
};
export type SocialAdapters = Partial<Record<string, Adapter>>;
export type EnabledSocial = Pick<Config, 'appUrl' | 'social'> & Partial<Pick<Config, 'mode' | 'policy' | 'xActivity' | 'xActivityApp'>>;

export class ProviderError extends Error {
  constructor(public temporary: boolean) {
    super('Provider authentication failed');
  }
}

export function endpoint(send: typeof fetch, url: string, init?: RequestInit) {
  const timeout = AbortSignal.timeout(10000);
  return send(url, { ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout });
}

export async function exchangeToken(send: typeof fetch, url: string, body: Record<string, string>, header?: string, fallback?: Credential) {
  let response: Response;
  try {
    response = await endpoint(send, url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(header ? { Authorization: header } : {}) },
      body: new URLSearchParams(body),
    });
  } catch {
    // A rotating refresh token may have been used even if the response did not arrive.
    throw new ProviderError(!fallback);
  }
  if (!response.ok) throw new ProviderError(response.status === 429 || (!fallback && response.status >= 500));
  const token = z.object({
    access_token: z.string().min(1), expires_in: z.number().int().positive(),
    scope: z.string().optional(), refresh_token: z.string().min(1).optional(),
  }).safeParse(await response.json().catch(() => undefined));
  if (!token.success) throw new ProviderError(false);
  return credentialSchema.parse({
    accessToken: token.data.access_token, refreshToken: token.data.refresh_token ?? fallback?.refreshToken,
    expiresAt: Date.now() + token.data.expires_in * 1000,
    scopes: token.data.scope?.split(/[\s,]+/).filter(Boolean) ?? fallback?.scopes ?? [],
    providerEnvironment: fallback?.providerEnvironment,
  });
}

function delay(headers: Headers) {
  const hint = headers.get('retry-after');
  const seconds = Number(hint);
  const retryMs = hint && Number.isFinite(seconds) ? seconds * 1000
    : hint ? Date.parse(hint) - Date.now() : Number(headers.get('x-rate-limit-reset')) * 1000 - Date.now();
  return Number.isFinite(retryMs) && retryMs > 0 ? Math.min(retryMs, 86400000) : undefined;
}

export function rejected(response: Response, sentPost: false): Exclude<PublishResult, { kind: 'published' | 'outcome_unknown' }>;
export function rejected(response: Response, sentPost: true): Exclude<PublishResult, { kind: 'published' }>;
export function rejected(response: Response, sentPost: boolean): Exclude<PublishResult, { kind: 'published' }> {
  if (response.status === 429) return { kind: 'retry', reason: 'provider_rate_limited', after: delay(response.headers) };
  if (response.status === 401) return { kind: 'failed', reason: 'reauthorization_required' };
  if (response.status === 408 || response.status >= 500 || (response.status >= 300 && response.status < 400)) {
    return sentPost ? { kind: 'outcome_unknown' } : { kind: 'retry', reason: 'provider_unavailable' };
  }
  return { kind: 'failed', reason: 'provider_rejected' };
}
