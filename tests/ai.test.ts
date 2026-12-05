import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteDraft, suggestReply } from '../packages/ai/index.ts';

const config = {
  AI_BASE_URL: 'https://gateway.example.test/v1',
  AI_MODEL: 'primary',
  BACKUP_AI_MODEL: 'secondary',
  AI_API_KEY: 'test-fixture',
};

test('a recoverable AI failure uses the same endpoint and API key for the backup', async () => {
  const called: string[] = [];
  const text = await rewriteDraft(config, 'The draft', async (url, request) => {
    assert.equal(String(url), 'https://gateway.example.test/v1/chat/completions');
    assert.equal(new Headers(request?.headers).get('authorization'), 'Bearer test-fixture');
    called.push(JSON.parse(String(request?.body)).model);
    return called.length === 1 ? new Response(null, { status: 429 }) : Response.json({
      choices: [{ message: { content: 'Revised draft' } }],
    });
  });
  assert.equal(text, 'Revised draft');
  assert.deepEqual(called, ['primary', 'secondary']);
});

test('authorization failures never retry with the backup model', async () => {
  let calls = 0;
  await assert.rejects(rewriteDraft(config, 'The draft', async () => {
    calls++;
    return new Response(null, { status: 401 });
  }));
  assert.equal(calls, 1);
});

const conversation = {
  workspace: 'Acme Studio', provider: 'x', post: '40% off today only.', style: 'draft' as const,
  messages: [{ direction: 'inbound' as const, author: 'maya', text: 'Does the 40% apply to annual plans?' }],
};

test('a suggested reply returns the drafted text and the label of the latest message', async () => {
  let prompt = '';
  const result = await suggestReply(config, conversation, async (_url, request) => {
    prompt = JSON.parse(String(request?.body)).messages[1].content;
    return Response.json({ choices: [{ message: { content: 'Sure!\n{"reply": "Yes, annual plans too.", "label": "question"}' } }] });
  });
  assert.deepEqual(result, { reply: 'Yes, annual plans too.', label: 'question' });
  assert.match(prompt, /Our post:\n40% off today only\./);
  assert.match(prompt, /maya: Does the 40% apply/);
});

test('a suggestion that is not JSON is used as the reply without a label', async () => {
  const result = await suggestReply(config, { ...conversation, style: 'shorter', text: 'Yes it does apply.' },
    async () => Response.json({ choices: [{ message: { content: 'Yes, it applies.' } }] }));
  assert.deepEqual(result, { reply: 'Yes, it applies.', label: null });
});
