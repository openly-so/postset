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

test('the media HTTP server marks missing POST routes and leaves other errors unmarked', async t => {
  const moduleUrl = new URL('../apps/media/server.mjs', import.meta.url);
  const { server } = await import(moduleUrl.href) as { server: ReturnType<typeof createServer> };
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const engine = nodeMediaEngine('http://127.0.0.1:' + address.port);
  assert.ok(engine);

  const missing = await engine.fetch(normalizationRequest('/jpeg-unknown-v1'));
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('x-postset-media-error'), 'route-not-found');
  const wrongMethod = await engine.fetch(new Request('http://media-engine:8080/jpeg-bluesky-v1'));
  assert.equal(wrongMethod.status, 404);
  assert.equal(wrongMethod.headers.get('x-postset-media-error'), null);
  const invalid = await engine.fetch(new Request('http://media-engine:8080/jpeg-bluesky-v1', { method: 'POST' }));
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get('x-postset-media-error'), null);
});

test('the Worker preserves the route code from the server and leaves an absent container unmarked', async () => {
  const container = new MediaContainer({ container: {
    running: true,
    images: { base: 'fixture' },
    start() { assert.fail('The fixture container is already running.'); },
    async setInactivityTimeout() {},
    getTcpPort() {
      return { async fetch(request: Request) {
        if (new URL(request.url).pathname === '/health') return new Response(null, { status: 204 });
        return new Response(null, { status: 404, headers: { 'x-postset-media-error': 'route-not-found' } });
      } };
    },
  } });
  const marked = await container.fetch(normalizationRequest('/jpeg-bluesky-v1'));
  assert.equal(marked.status, 404);
  assert.equal(marked.headers.get('x-postset-media-error'), 'route-not-found');
  assert.deepEqual([...marked.headers].filter(([name]) => name === 'x-postset-media-error'),
    [['x-postset-media-error', 'route-not-found']]);

  const absent = await new MediaContainer({}).fetch(normalizationRequest('/jpeg-bluesky-v1'));
  assert.equal(absent.status, 404);
  assert.equal(absent.headers.get('x-postset-media-error'), null);
});

test('the Worker marks empty 404 responses from the running container for known POST transforms', async () => {
  const forwarded: string[] = [];
  const container = new MediaContainer({ container: {
    running: true,
    images: { base: 'fixture' },
    start() { assert.fail('The fixture container is already running.'); },
    async setInactivityTimeout() {},
    getTcpPort() {
      return { async fetch(request: Request) {
        const path = new URL(request.url).pathname;
        if (path === '/health') return new Response(null, { status: 204 });
        forwarded.push(path);
        return new Response(null, { status: 404, headers: { 'cache-control': 'no-store', connection: 'close' } });
      } };
    },
  } });
  for (const path of ['/jpeg-bluesky-v1', '/jpeg-x-v1']) {
    const response = await container.fetch(normalizationRequest(path));
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('x-postset-media-error'), 'route-not-found', path);
    assert.equal(await response.text(), '', path);
  }
  assert.deepEqual(forwarded, ['/jpeg-bluesky-v1', '/jpeg-x-v1']);
});

test('the Worker does not mark GET requests, health checks or unknown routes', async () => {
  const forwarded: string[] = [];
  const container = new MediaContainer({ container: {
    running: true,
    images: { base: 'fixture' },
    start() { assert.fail('The fixture container is already running.'); },
    async setInactivityTimeout() {},
    getTcpPort() {
      return { async fetch(request: Request) {
        const path = new URL(request.url).pathname;
        if (request.method === 'GET' && path === '/health') return new Response(null, { status: 204 });
        forwarded.push(request.method + ' ' + path);
        return new Response(null, { status: 404 });
      } };
    },
  } });
  const get = await container.fetch(new Request('http://media-engine:8080/jpeg-bluesky-v1'));
  assert.equal(get.status, 404);
  assert.equal(get.headers.get('x-postset-media-error'), null);
  const healthPost = await container.fetch(new Request('http://media-engine:8080/health', { method: 'POST' }));
  assert.equal(healthPost.status, 404);
  assert.equal(healthPost.headers.get('x-postset-media-error'), null);
  const unknown = await container.fetch(normalizationRequest('/jpeg-other-v1'));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get('x-postset-media-error'), null);
  assert.deepEqual(forwarded, ['GET /jpeg-bluesky-v1', 'POST /health']);
});
