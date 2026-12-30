import { createChat, type PublicKeyRecords, type SendPayload } from '@xdevplatform/chat-xdk-server';
import { z } from 'zod';
import type { Config } from '../config/index.ts';

const id = z.string().regex(/^[1-9]\d{0,19}$/);
const pair = z.string().regex(/^[1-9]\d{0,19}-[1-9]\d{0,19}$/);
export function directPair(value: string, user: string) {
  if (!pair.safeParse(value).success) return false;
  const [a,b] = value.split('-');
  return BigInt(a) < BigInt(b) && (user === a || user === b);
}
export const chatPayload = z.object({ id, conversation_id: pair, created_at: z.iso.datetime({ offset: true }), sender_id: id,
  conversation_key_change_event: z.string().min(1).max(480000).optional(),
  encoded_event: z.string().min(1).max(480000), is_message_request: z.boolean().default(false), conversation_key_version: z.string().optional() });
export type Payload = z.infer<typeof chatPayload>;
type Settings = Config['xActivity'];
type Session = { settings: Settings; token: string; conversation: string; user: string; beforeRead?: () => Promise<void> };
function guarded(send: typeof fetch, check?: Session['beforeRead']): typeof fetch {
  return check ? async (input, init) => { await check(); return send(input, init); } : send;
}
type Prepared = Pick<SendPayload, 'messageId' | 'requestBody'> & { eventB64?: string };
export type Decoded = { text: string; messageId?: string; edit?: string; deleted?: string[]; expiresAt?: Date; attachment?: boolean };
export type Chat = {
  decode(input: Session, payload: Payload): Promise<Decoded>;
  prepare(input: Session, text: string): Promise<Prepared>;
  send(input: Session, prepared: Prepared): Promise<string | undefined>;
};
export class Rejected extends Error {}

async function call(send: typeof fetch, token: string, path: string, body?: object) {
  const response = await send('https://api.x.com/2/' + path, { method: body ? 'POST' : 'GET', redirect: 'error',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
    body: body && JSON.stringify(body) });
  if ([400,401,403,404,422,429].includes(response.status)) throw new Rejected();
  if (!response.ok) throw new Error('Chat outcome unknown');
  return response;
}

export async function chatSession(settings: Settings, conversation: string, token: string, send: typeof fetch = fetch) {
  const chat = await createChat({
    async resolvePublicKeys(users) {
      const records: PublicKeyRecords = {};
      if (users.length > 10) throw new Rejected();
      for (const user of users) {
        const result = await (await call(send, token, `users/${id.parse(user)}/public_keys`)).json();
        records[user] = z.object({ data: z.array(z.record(z.string(), z.unknown())) }).parse(result).data;
      }
      return records;
    },
    async resolveConversationKeys(target, versions) {
      if (conversation !== target || versions.length > 20) throw new Rejected();
      const query = versions.length ? `?key_versions=${versions.map(value => id.parse(value)).join(',')}` : '';
      const result = await (await call(send, token, `chat/conversations/${pair.parse(target)}/keys${query}`)).json();
      return z.object({ data: z.array(z.object({ key_version: id, conversation_id: z.literal(target), encoded_event: z.string() })) }).parse(result).data;
    },
  });
  const bytes = Buffer.from(settings.keys, 'base64');
  try {
    chat.importKeys({ keys: bytes, signingKeyVersion: settings.version });
    chat.setIdentity({ userId: id.parse(settings.owner), signingKeyVersion: settings.version, clientAppId: id.parse(settings.app) });
    return chat;
  } catch { chat.free(); throw new Rejected(); }
  finally { bytes.fill(0); }
}

export function connectedChat(send: typeof fetch = fetch): Chat {
  return {
    async decode({ settings, token, conversation, beforeRead }, payload) {
      const chat = await chatSession(settings, conversation, token, guarded(send, beforeRead));
      try {
        if (payload.conversation_key_change_event) {
          if (payload.is_message_request) throw new Rejected();
          const result = await chat.decryptEventsAsync({ events: [payload.conversation_key_change_event] });
          const key = result.events[0]?.event;
          const canonical = conversation.replace('-', ':');
          if (result.events.length !== 1 || key?.type !== 'keyChange' || key.conversationId !== canonical ||
            !conversation.split('-').includes(key.senderId ?? '') || !key.conversationKeyVersion ||
            !result.conversationKeys.keysByConversation[canonical]?.[key.conversationKeyVersion] ||
            Object.keys(result.unverifiedKeyChanges).length || Object.keys(result.undecryptableKeyChanges).length) throw new Rejected();
        }
        const { events } = await chat.decryptEventsAsync({ events: [payload.encoded_event] });
        const event = events.length === 1 && (!events[0].originalB64 || events[0].originalB64 === payload.encoded_event)
          ? events[0].event : undefined;
        if (!event || event.conversationId?.replace(':','-') !== conversation || event.senderId !== payload.sender_id ||
            (event.sequenceId && event.sequenceId !== payload.id) ||
            (payload.is_message_request ? event.conversationKeyVersion || payload.conversation_key_version : !event.verified)) throw new Rejected();
        if (event.type === 'messageDeleted' && event.verified && event.sequenceIds) return { text: '', deleted: event.sequenceIds };
        if (event.type !== 'message') throw new Rejected();
        const content = event.content;
        if (content?.contentType === 'edit' && event.verified && content.targetMessageSequenceId && content.updatedText !== undefined) {
          return { text: content.updatedText, edit: content.targetMessageSequenceId };
        }
        if (content?.contentType !== 'text' || (!payload.is_message_request && !event.conversationKeyVersion)) throw new Rejected();
        const ttl = Number(event.messageTtlMsec ?? event.ttlMsec);
        return { text: content.text ?? '', messageId: event.id, attachment: !!(event.attachments?.length || content.attachments?.length),
          expiresAt: ttl > 0 ? new Date(Date.parse(payload.created_at) + ttl) : undefined };
      } finally { chat.free(); }
    },
    async prepare({ settings, token, conversation, user, beforeRead }, text) {
      const chat = await chatSession(settings, conversation, token, guarded(send, beforeRead));
      try {
        const payload = await chat.encryptMessageAsync({ conversationId: conversation.replace('-', ':'), senderId: user, text });
        if (payload.restConversationId !== conversation || !payload.requestBody.encoded_message_create_event ||
          !payload.requestBody.encoded_message_event_signature || payload.requestBody.content) throw new Rejected();
        return payload;
      } finally { chat.free(); }
    },
    async send({ token, conversation }, prepared) {
      const response = await call(send, token, `chat/conversations/${pair.parse(conversation)}/messages`, prepared.requestBody);
      return z.object({ data: z.object({ id: id.optional(), is_message_request: z.literal(false) }) }).parse(await response.json()).data.id;
    },
  };
}

// Manual review never imports new messages or fills activation gaps.
export async function recentChanges({ settings, token, conversation, beforeRead }: Session, transport: typeof fetch = fetch) {
  const send = guarded(transport, beforeRead);
  const response = await call(send, token, `chat/conversations/${pair.parse(conversation)}/events?max_results=50`);
  const page = z.object({ data: z.array(z.object({ encoded_event: z.string() })),
    meta: z.object({ conversation_key_events: z.array(z.string()).optional() }).optional() }).parse(await response.json());
  const chat = await chatSession(settings, conversation, token, send);
  try {
    const { events } = await chat.decryptEventsAsync({ events: [...page.meta?.conversation_key_events ?? [], ...page.data.map(row => row.encoded_event)] });
    const changes: (Decoded & { sender?: string; sequence?: string; createdAt?: number })[] = [];
    for (const { event } of events.reverse()) {
      if (!event.verified || event.conversationId?.replace(':','-') !== conversation || !conversation.split('-').includes(event.senderId ?? '')) continue;
      const position = { sender: event.senderId, sequence: event.sequenceId, createdAt: event.createdAtMsec };
      if (event.type === 'messageDeleted') changes.push({ ...position, text: '', deleted: event.sequenceIds });
      if (event.content?.contentType === 'edit' && event.content.updatedText !== undefined) changes.push({
        ...position, text: event.content.updatedText, edit: event.content.targetMessageSequenceId,
      });
    }
    return changes;
  } finally { chat.free(); }
}

export async function acceptRequest(input: Session, send: typeof fetch = fetch) {
  await call(send, input.token, `chat/message_requests/${pair.parse(input.conversation)}/accept`, {});
}

export async function installKeys(input: Session, send: typeof fetch, beforePost: () => Promise<void>) {
  const { conversation, token, settings, user } = input;
  const chat = await chatSession(settings, conversation, token, guarded(send, input.beforeRead));
  try {
    const change = await chat.prepareConversationKeyChangeAsync({ conversationId: conversation.replace('-', ':'), senderId: user });
    if (change.skippedConnectedApps?.length || !change.connectedAppConversationKeys?.length || change.restConversationId !== conversation) throw new Rejected();
    await beforePost();
    await call(send, token, `chat/conversations/${conversation}/keys`, change.requestBody);
  } finally { chat.free(); }
}
