import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { nodeMediaEngine } from '../packages/media/node.ts';
import { MediaContainer } from '../packages/media/worker.ts';

const image = new Uint8Array([255, 216, 255, 217]);

function normalizationRequest(path: string) {
  return new Request('http://media-engine:8080' + path, {
    method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: image,
  });
}

test('the Worker forwards both image transforms and rejects paths outside its allowlist', async () => {
  let healthChecks = 0;
  const forwarded: string[] = [];
  const bridge = new MediaContainer({ container: {
    running: true,
    images: { base: 'fixture' },
    start() { assert.fail('The fixture container is already running.'); },
    async setInactivityTimeout() {},
    getTcpPort(port) {
      assert.equal(port, 8080);
      return { async fetch(request) {
        const url = new URL(request.url);
        assert.equal(url.origin, 'http://container');
        if (url.pathname === '/health') {
          assert.equal(request.method, 'GET');
          healthChecks++;
          return new Response(null, { status: 204 });
        }
        forwarded.push(url.pathname);
        assert.equal(request.method, 'POST');
        assert.equal(request.headers.get('content-type'), 'image/jpeg');
        assert.deepEqual(new Uint8Array(await request.arrayBuffer()), image);
        return new Response(image, { headers: { 'content-type': 'image/jpeg' } });
      } };
    },
  } });

  for (const path of ['/jpeg-x-v1', '/jpeg-bluesky-v1']) {
    const response = await bridge.fetch(normalizationRequest(path));
    assert.equal(response.status, 200, path);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), image);
  }
  assert.equal((await bridge.fetch(new Request('http://media-engine:8080/health'))).status, 204);
  const allowedHealthChecks = healthChecks;
  for (const path of ['/jpeg-bluesky-v1/', '/jpeg-other-v1', '/']) {
    assert.equal((await bridge.fetch(normalizationRequest(path))).status, 404, path);
  }
  assert.deepEqual(forwarded, ['/jpeg-x-v1', '/jpeg-bluesky-v1']);
  assert.equal(healthChecks, allowedHealthChecks);
});

test('the Node media engine sends the Bluesky transform to the configured HTTP origin', async t => {
  const requests: { path?: string; method?: string; type?: string; bytes: Buffer }[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, method: request.method, type: request.headers['content-type'], bytes: Buffer.concat(chunks) });
    response.writeHead(200, { 'content-type': 'image/jpeg' });
    response.end(image);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const engine = nodeMediaEngine('http://127.0.0.1:' + address.port);
  assert.ok(engine);

  const response = await engine.fetch(normalizationRequest('/jpeg-bluesky-v1'));
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), image);
  assert.deepEqual(requests, [{ path: '/jpeg-bluesky-v1', method: 'POST', type: 'image/jpeg', bytes: Buffer.from(image) }]);
});
