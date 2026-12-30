import test from 'node:test';
import assert from 'node:assert/strict';
import { createChat } from '@xdevplatform/chat-xdk-server';
import { chatSession, directPair } from '../packages/social/x-chat.ts';
import { exerciseConnected } from './x-connected-fixture.ts';

test('Connected App signs, encrypts, verifies, accepts and rotates through the SDK', async () => {
  assert.deepEqual(await exerciseConnected(), { verified: true, posts: 1, accepts: 1, rotated: true });
});

test('isolated Connected App sessions import the configured identity and reject corrupt events', async () => {
  const owner = await createChat();
  owner.generateKeypairs();
  const keys = owner.exportKeys();
  const config = { enabled: true, webhook: '9', owner: '42', app: '13', version: '1', keys: Buffer.from(keys).toString('base64') };
  keys.fill(0);
  const session = await chatSession(config, '11-22', 'fixture', async () => { throw new Error('unexpected network'); });
  try {
    assert.deepEqual(session.getPublicKeys(), owner.getPublicKeys());
    const result = await session.decryptEventsAsync({ events: ['dW50cnVzdGVk'] });
    assert.equal(result.events.length, 0);
    assert.ok(Object.keys(result.errors).length);
    assert.equal(directPair('11-11', '11'), false);
    assert.equal(directPair('g123', '11'), false);
    assert.equal(directPair('11-22', '33'), false);
    assert.equal(directPair('11-22', '11'), true);
  } finally { session.free(); owner.free(); }
});

test('the real XDK encrypts text and signs each outbound operation with a fresh ID', async () => {
  const session = await createChat();
  try {
    session.generateKeypairs();
    session.setIdentity({ userId: '11', signingKeyVersion: '1' });
    const args = { conversationId: '11:22', text: 'synthetic-only', conversationKey: crypto.getRandomValues(new Uint8Array(32)), conversationKeyVersion: '1' };
    const first = session.encryptMessage(args);
    assert.notEqual(first.messageId, session.encryptMessage(args).messageId);
    assert.ok(first.encodedMessageEventSignature);
    assert.ok(first.requestBody.encoded_message_create_event);
    assert.ok(!JSON.stringify(first.requestBody).includes(args.text));
  } finally { session.free(); }
});
