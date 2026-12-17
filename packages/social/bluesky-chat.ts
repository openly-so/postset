import { z } from 'zod';
import { syncDirectHistory } from './direct-messages.ts';
import { ProviderError, rejected, type DirectMessage, type DirectMessageAdapter } from './provider.ts';

const chatService = 'did:web:api.bsky.chat#bsky_chat';
const chatScope = (method: string) => 'rpc:chat.bsky.convo.' + method + '?aud=' + chatService.replace('#', '%23');
const read = ['listConvos', 'getMessages'].map(chatScope);
const send = [...read, chatScope('sendMessage')];
export const blueskyChatScopes = send;

const message = z.object({
  id: z.string().min(1), text: z.string(), sender: z.object({ did: z.string() }), sentAt: z.coerce.date(),
});
const lastMessage = z.object({ sentAt: z.coerce.date() });
const conversation = z.object({
  id: z.string().min(1), members: z.array(z.object({ did: z.string(), handle: z.string(), displayName: z.string().optional() })),
  lastMessage: lastMessage.optional(),
});
type ChatSession = { did: string; scopes: string[]; fetch: (path: string, init?: RequestInit) => Promise<Response> };
type RestoreChat = (externalId: string, flowId: string) => Promise<ChatSession | undefined>;

export function blueskyChat(restore: RestoreChat): DirectMessageAdapter {
  const permits = (scopes: string[], operation: 'read' | 'send') =>
    (operation === 'read' ? read : send).every(scope => scopes.includes(scope));

  function chatFetch(session: ChatSession, path: string, init?: RequestInit) {
    return session.fetch('/xrpc/chat.bsky.convo.' + path, { ...init,
      headers: { 'atproto-proxy': chatService, ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(10000) });
  }

  async function get<T>(session: ChatSession, schema: z.ZodType<T>, method: string, query: Record<string, string>) {
    const response = await chatFetch(session, method + '?' + new URLSearchParams(query));
    if (!response.ok) throw new ProviderError(response.status === 429 || response.status >= 500);
    return schema.parse(await response.json());
  }

  return {
    requiredScopes: { read, send },
    permits: (scopes, client, operation) => !!client.messagingPermissions && permits(scopes, operation),
    validateReply(text) {
      return Array.from(new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)).length > 1000 ||
        new TextEncoder().encode(text).length > 10000 ? 'Bluesky direct messages support up to 1,000 characters.' : null;
    },
    async sync(input) {
      const session = await restore(input.externalId, input.credential.accessToken);
      if (!session || !permits(session.scopes, 'read')) throw new ProviderError(false);
      return syncDirectHistory(input, {
        async conversations(cursor) {
          const response = await get(session, z.object({ convos: z.array(conversation).max(1), cursor: z.string().optional() }),
            'listConvos', { limit: '1', ...(cursor ? { cursor } : {}) });
          const first = response.convos[0];
          if (!first) return { next: response.cursor };
          const names = Object.fromEntries(first.members.map(member => [member.did, member.displayName || member.handle]));
          const label = first.members.filter(member => member.did !== session.did).map(member => names[member.did]).join(', ');
          return { thread: { id: first.id, participants: { label, names }, updatedAt: first.lastMessage?.sentAt }, next: response.cursor };
        },
        async messages(thread, participants, cursor) {
          const response = await get(session, z.object({ messages: z.array(z.unknown()).max(50), cursor: z.string().optional() }),
            'getMessages', { convoId: thread, limit: '50', ...(cursor ? { cursor } : {}) });
          const items = response.messages.flatMap((value): DirectMessage[] => {
            const parsed = message.safeParse(value);
            if (!parsed.success) return [];
            const { id, text, sender, sentAt } = parsed.data;
            const own = sender.did === session.did;
            return [{ id, thread, body: text || 'Attachment', createdAt: sentAt, participant: participants?.label,
              author: participants?.names?.[sender.did] ?? sender.did, direction: own ? 'outbound' : 'inbound' }];
          });
          return { items, next: response.cursor };
        },
      });
    },
    async send({ externalId, thread, text, credential }) {
      const session = await restore(externalId, credential.accessToken).catch(() => undefined);
      if (!session || !permits(session.scopes, 'send')) return { kind: 'failed', reason: 'reauthorization_required' };
      try {
        const response = await chatFetch(session, 'sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ convoId: thread, message: { text } }) });
        if (!response.ok) return rejected(response, true);
        return { kind: 'published', externalId: message.parse(await response.json()).id };
      } catch { return { kind: 'outcome_unknown' }; }
    },
  };
}
