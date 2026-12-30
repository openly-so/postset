import { createChat, type ActionSignature } from '@xdevplatform/chat-xdk-server';
import { chatSession, connectedChat, acceptRequest } from '../packages/social/x-chat.ts';

// Synthetic server envelope following XDK tests/frame.mjs and thrift/event.thrift.
// The SDK alone produces the encrypted detail, signature and key material.
function deliveredKey(action: ActionSignature, sequence: string) {
  function field(id: number, value: string | Buffer) {
    if (typeof value !== 'string') return Buffer.concat([Buffer.from([12, 0, id]), value]);
    const bytes = Buffer.from(value);
    const header = Buffer.from([11, 0, id, 0, 0, 0, 0]);
    header.writeUInt32BE(bytes.length, 3);
    return Buffer.concat([header, bytes]);
  }
  const signature = action.messageEventSignature;
  const end = Buffer.alloc(1);
  return Buffer.concat([field(1, sequence), field(2, action.messageId), field(3, '22'), field(4, '11:22'),
    field(7, Buffer.from(action.encodedMessageEventDetail, 'base64')),
    field(9, Buffer.concat([field(1, signature.signature!), field(2, signature.publicKeyVersion!),
      field(3, signature.signatureVersion!), end])), end]).toString('base64');
}

// Also run inside the Wrangler output. The transport only knows the synthetic resources below.
export async function exerciseConnected() {
  const owner = await createChat();
  const user = await createChat();
  const peer = await createChat();
  const make = (sdk: typeof owner, version = '1') => {
    const { publicKey: key } = sdk.generateKeypairs();
    return { public_key: key.publicKey, signing_public_key: key.signingPublicKey,
      identity_public_key_signature: key.identityPublicKeySignature, public_key_version: version };
  };
  const app = { ...make(owner), client_app_id: '13', owner_id: '42' };
  const people = { '11': [{ ...make(user), connected_apps: [app] }], '22': [make(peer)] };
  const keys = owner.exportKeys();
  const settings = { enabled: true, webhook: '9', owner: '42', app: '13', version: '1', keys: Buffer.from(keys).toString('base64') };
  keys.fill(0);
  let accepts = 0, posts = 0, keyReads = 0;
  let record: { conversation_id: string; key_version: string; encoded_event: string };
  const session = { settings, token: 'fixture', user: '11', conversation: '11-22' };
  const send: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (new Headers(init?.headers).get('authorization') !== 'Bearer fixture') throw new Error('Wrong principal');
    if (pathname === '/2/chat/conversations/11-22/keys') {
      keyReads++;
      return Response.json({ data: [record] });
    }
    if (pathname === '/2/users/11/public_keys') return Response.json({ data: people['11'] });
    if (pathname === '/2/users/22/public_keys') return Response.json({ data: people['22'] });
    if (pathname === '/2/chat/message_requests/11-22/accept' && init?.method === 'POST') {
      accepts++; return new Response(null, { status: 204 });
    }
    if (pathname === '/2/chat/conversations/11-22/messages' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (body.content || !body.encoded_message_event_signature || !body.encoded_message_create_event) throw new Error('Unsigned send');
      posts++; return Response.json({ data: { id: '101', is_message_request: false } });
    }
    throw new Error('Unexpected request');
  };
  const open = () => chatSession(settings, session.conversation, session.token, send);
  const verifier = await open();
  const params = { conversationId: '11:22', senderId: '11' };
  try {
    await acceptRequest(session, send);
    const adapter = connectedChat(send);
    const incoming = (version: string, sequence: string) => {
      peer.setIdentity({ userId: '22', signingKeyVersion: version });
      peer.addPublicKeys(people);
      const change = peer.prepareConversationKeyChange({ conversationId: params.conversationId });
      if (!change.connectedAppConversationKeys?.length) throw new Error('Missing application key');
      record = { conversation_id: session.conversation, key_version: change.conversationKeyVersion,
        encoded_event: deliveredKey(change.actionSignatures[0], sequence) };
      const message = peer.encryptMessage({ conversationId: params.conversationId, text: 'synthetic-incoming',
        conversationKey: change.conversationKey, conversationKeyVersion: change.conversationKeyVersion });
      return { payload: { id: '102', conversation_id: '11-22', sender_id: '22', created_at: new Date().toISOString(),
        is_message_request: false, encoded_event: message.eventB64 }, id: message.messageId, key: record.encoded_event,
        conversationKeys: { [change.conversationKeyVersion]: change.conversationKey } };
    };
    const first = incoming('1', '2100000000000000000');
    const inline = await adapter.decode(session, { ...first.payload, conversation_key_change_event: first.key });
    if (inline.messageId !== first.id || inline.text !== 'synthetic-incoming' || keyReads) throw new Error('Inline change failed');
    const fallback = await adapter.decode(session, first.payload);
    if (fallback.messageId !== first.id || fallback.text !== inline.text || !keyReads) throw new Error('Cold recovery failed');
    const conversationKeys = first.conversationKeys;
    const prepared = await adapter.prepare(session, 'synthetic-only');
    verifier.addPublicKeys(people);
    const event = verifier.decryptEvent({ eventB64: prepared.eventB64!, conversationKeys });
    if (!event.verified || event.content?.text !== 'synthetic-only' || event.senderId !== '11') throw new Error('Verification failed');
    if (await adapter.send(session, prepared) !== '101' || posts !== 1 || accepts !== 1) throw new Error('Unexpected delivery');
    people['22'] = [make(peer, '2')];
    const second = incoming('2', '2100000000000000002');
    const rotated = await adapter.decode(session, { ...second.payload, conversation_key_change_event: second.key });
    if (rotated.messageId !== second.id || rotated.text !== inline.text) throw new Error('Rotation failed');
    for (const invalid of [{ ...second.payload, conversation_key_change_event: 'dW50cnVzdGVk' },
      { ...second.payload, conversation_key_change_event: second.key, encoded_event: 'dW50cnVzdGVk' }]) {
      let refused = false;
      try { await adapter.decode(session, invalid); } catch { refused = true; }
      if (!refused) throw new Error('Unauthenticated delivery accepted');
    }
    const recovered = await verifier.recoverSendAsync({ ...params, problem: 'recipientKeyChanged', publicKeys: people });
    if (!recovered.keyChange?.connectedAppConversationKeys?.length || !recovered.keyChange.actionSignatures[0].messageEventSignature.thirdPartyAppSignature) {
      throw new Error('Missing signed replacement');
    }
    const invalid = await verifier.decryptEventsAsync({ events: ['dW50cnVzdGVk'] });
    if (invalid.events.length || !Object.keys(invalid.errors).length) throw new Error('Invalid event accepted');
    return { verified: true, posts, accepts, rotated: true };
  } finally { owner.free(); user.free(); peer.free(); verifier.free(); }
}
