import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteDraft } from '../packages/ai/index.ts';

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
