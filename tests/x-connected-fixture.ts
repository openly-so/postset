import { createChat } from '@xdevplatform/chat-xdk-server';
import { chatSession, connectedChat, acceptRequest } from '../packages/social/x-chat.ts';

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
  let accepts = 0, posts = 0;
  const session = { settings, token: 'fixture', user: '11', conversation: '11-22' };
  const send: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (new Headers(init?.headers).get('authorization') !== 'Bearer fixture') throw new Error('Wrong principal');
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
    let conversationKeys: Record<string, Uint8Array> = {};
    const adapter = connectedChat(send, async () => {
      const live = await open();
      const change = await live.prepareConversationKeyChangeAsync(params);
      if (!change.connectedAppConversationKeys?.length || !change.actionSignatures[0].messageEventSignature.thirdPartyAppSignature) {
        throw new Error('Missing Connected App signature');
      }
      conversationKeys = { [change.conversationKeyVersion]: change.conversationKey };
      return live;
    });
    const prepared = await adapter.prepare(session, 'synthetic-only');
    verifier.addPublicKeys(people);
    const event = verifier.decryptEvent({ eventB64: prepared.eventB64!, conversationKeys });
    if (!event.verified || event.content?.text !== 'synthetic-only' || event.senderId !== '11') throw new Error('Verification failed');
    if (await adapter.send(session, prepared) !== '101' || posts !== 1 || accepts !== 1) throw new Error('Unexpected delivery');
    // A real participant signs an incoming event using the key cached by the Connected App.
    // X normally adds a server sequence and envelopes the event. The SDK's local event has neither.
    const receiver = await open();
    const shared = await receiver.prepareConversationKeyChangeAsync(params);
    peer.setIdentity({ userId: '22', signingKeyVersion: '1' });
    const incoming = peer.encryptMessage({ conversationId: params.conversationId, text: 'synthetic-incoming',
      conversationKey: shared.conversationKey, conversationKeyVersion: shared.conversationKeyVersion });
    receiver.addPublicKeys(people);
    const decoded = await connectedChat(send, async () => receiver).decode(session, { id: '102', conversation_id: '11-22',
      sender_id: '22', created_at: new Date().toISOString(), is_message_request: false, encoded_event: incoming.eventB64 });
    if (decoded.text !== 'synthetic-incoming') throw new Error('Incoming text was not authenticated');
    people['22'] = [make(peer, '2')];
    const recovered = await verifier.recoverSendAsync({ ...params, problem: 'recipientKeyChanged', publicKeys: people });
    if (!recovered.keyChange?.connectedAppConversationKeys?.length || !recovered.keyChange.actionSignatures[0].messageEventSignature.thirdPartyAppSignature) {
      throw new Error('Missing signed replacement');
    }
    const invalid = await verifier.decryptEventsAsync({ events: ['dW50cnVzdGVk'] });
    if (invalid.events.length || !Object.keys(invalid.errors).length) throw new Error('Invalid event accepted');
    return { verified: true, posts, accepts, rotated: true };
  } finally { owner.free(); user.free(); peer.free(); verifier.free(); }
}
