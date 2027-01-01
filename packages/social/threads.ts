import { z } from 'zod';
import { endpoint, ProviderError, rejected, type Adapter, type Client, type Credential, type Preparation } from './provider.ts';

const origin = 'https://graph.threads.com';
const version = origin + '/v1.0';
const publishScope = 'threads_content_publish';
const mentionScope = 'threads_manage_mentions';
const basicScope = 'threads_basic';
const inboxScopes = [basicScope, publishScope, mentionScope, 'threads_manage_replies'];
const identifier = z.string().regex(/^[0-9]{1,25}$/);
const token = z.object({ access_token: z.string().min(1) });
const result = z.object({ id: identifier });
const debug = z.object({ data: z.object({
  is_valid: z.literal(true), scopes: z.array(z.string()), expires_at: z.number().int().positive(),
  data_access_expires_at: z.number().int().optional(),
}) });
const profile = z.object({ id: identifier, username: z.string().min(1), name: z.string().optional() });
const pagination = z.object({ data: z.array(z.object({
  id: identifier, username: z.string().optional(), text: z.string().default(''), timestamp: z.iso.datetime({ offset: true }),
})), paging: z.object({ next: z.string().optional(), cursors: z.object({ after: z.string().max(2048).optional() }).optional() }).optional() });

function query(base: string, values: Record<string, string>) {
  const resolved = new URL(base);
  resolved.search = new URLSearchParams(values).toString();
  return resolved.href;
}

export function threadsAdapter(send: typeof fetch = (input, init) => fetch(input, init)): Adapter {
  async function json<T>(schema: z.ZodType<T>, url: string, init?: RequestInit) {
    let response: Response;
    try { response = await endpoint(send, url, init); } catch { throw new ProviderError(true); }
    if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ProviderError(false);
    return parsed.data;
  }

  async function inspect(client: Client, value: string): Promise<Credential> {
    const { data } = await json(debug, query(version + '/debug_token', {
      input_token: value, access_token: 'TH|' + client.id + '|' + client.secret,
    }));
    if (!data.scopes.includes(basicScope)) throw new ProviderError(false);
    const expiry = data.data_access_expires_at && data.data_access_expires_at > 0
      ? Math.min(data.data_access_expires_at, data.expires_at) : data.expires_at;
    return { accessToken: value, scopes: data.scopes, expiresAt: expiry * 1000 };
  }

  function post(path: string, accessToken: string, fields: Record<string, string>) {
    return endpoint(send, version + path, { method: 'POST', body: new URLSearchParams({ ...fields, access_token: accessToken }) });
  }

  async function preparation(account: string, credential: Credential, text: string, replyTo?: string): Promise<Preparation> {
    let id: string;
    try {
      const response = await post('/' + identifier.parse(account) + '/threads', credential.accessToken, {
        media_type: 'TEXT', text, ...(replyTo ? { reply_to_id: identifier.parse(replyTo) } : {}),
      });
      if (!response.ok) return rejected(response, false);
      id = result.parse(await response.json()).id;
      for (let attempt = 0; attempt < 4; attempt++) {
        const state = await json(z.object({ status: z.string() }), query(version + '/' + id, { fields: 'status' }), {
          headers: { authorization: 'Bearer ' + credential.accessToken },
        });
        if (state.status === 'FINISHED') {
          return { async request() {
            try {
              const published = await post('/' + account + '/threads_publish', credential.accessToken, { creation_id: id });
              if (!published.ok) return rejected(published, true);
              return { kind: 'published', externalId: result.parse(await published.json()).id };
            } catch { return { kind: 'outcome_unknown' }; }
          } };
        }
        if (state.status === 'ERROR' || state.status === 'EXPIRED') return { kind: 'failed', reason: 'provider_rejected' };
        if (state.status !== 'IN_PROGRESS') return { kind: 'failed', reason: 'provider_rejected' };
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    } catch (error) {
      if (error instanceof ProviderError && !error.temporary) return { kind: 'failed', reason: 'provider_rejected' };
    }
    return { kind: 'retry', reason: 'provider_unavailable' };
  }

  return {
    id: 'threads', label: 'Threads', publishScope,
    authorize(client, parameters) {
      const scopes = [basicScope, publishScope, ...(client.inboxPermissions ? [mentionScope, 'threads_read_replies', 'threads_manage_replies'] : [])];
      return new URL(query('https://threads.com/oauth/authorize', { client_id: client.id, redirect_uri: parameters.redirect,
        response_type: 'code', state: parameters.state, scope: scopes.join(',') }));
    },
    async exchange(client, { redirect, code }) {
      const fields = { client_id: client.id, client_secret: client.secret, code, redirect_uri: redirect, grant_type: 'authorization_code' };
      const short = await json(token, origin + '/oauth/access_token', { method: 'POST', body: new URLSearchParams(fields) });
      const long = await json(token, query(origin + '/access_token', {
        access_token: short.access_token, client_secret: client.secret, grant_type: 'th_exchange_token',
      }));
      return inspect(client, long.access_token);
    },
    async refresh(client, credential) {
      const renewed = await json(token, query(origin + '/refresh_access_token', {
        access_token: credential.accessToken, grant_type: 'th_refresh_token',
      }));
      return inspect(client, renewed.access_token);
    },
    async identity(credential) {
      const user = await json(profile, query(version + '/me', { fields: 'id,username,name' }), {
        headers: { authorization: 'Bearer ' + credential.accessToken },
      });
      return { externalId: user.id, username: user.username, label: user.name || user.username };
    },
    async avatar(_, credential) {
      const user = await json(z.object({ threads_profile_picture_url: z.string().nullish() }),
        query(version + '/me', { fields: 'threads_profile_picture_url' }), { headers: { authorization: 'Bearer ' + credential.accessToken } });
      return user.threads_profile_picture_url || null;
    },
    validate(body, media, scopes) {
      if (!scopes.includes(publishScope)) return 'Reconnect Threads and grant permission to publish.';
      if (!body.trim() || new TextEncoder().encode(body).length > 500) return 'Threads requires text within the standard post length limit.';
      if (media.length) return 'This Threads connection supports text posts.';
      return null;
    },
    prepare({ body, externalId, credential }) { return preparation(externalId, credential, body); },
    inbox: {
      requiredScopes: inboxScopes,
      permits(scopes) { return inboxScopes.every(scope => scopes.includes(scope)); },
      async sync({ externalId, credential, newest, page }) {
        const since = Number(newest);
        const data = await json(pagination, query(version + '/' + identifier.parse(externalId) + '/mentions', {
          fields: 'id,text,username,timestamp', limit: '50', ...(since ? { since: String(since - 1) } : {}), ...(page ? { after: page } : {}),
        }), { headers: { authorization: 'Bearer ' + credential.accessToken } });
        const messages = data.data.map(item => ({
          id: item.id, thread: item.id, body: item.text, author: item.username ? '@' + item.username : 'Threads user', createdAt: new Date(item.timestamp),
        }));
        return { messages, next: data.paging?.next ? data.paging.cursors?.after : undefined,
          newest: messages.length ? String(Math.floor(Math.max(...messages.map(item => item.createdAt.getTime())) / 1000)) : newest };
      },
      async reply({ externalId, text, replyTo, credential }) {
        const pending = await preparation(externalId, credential, text, replyTo);
        return 'request' in pending ? pending.request() : pending;
      },
    },
  };
}
