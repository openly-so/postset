import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { objectKey } from '../packages/application/media.ts';
import { requirePublishingFormat } from '../packages/application/social.ts';
import type { Database } from '../packages/database/index.ts';
import { mediaAssets, mediaVariants } from '../packages/database/schema.ts';
import { mediaForDestination, MediaRejected, variantObjectKey, type MediaEngine } from '../packages/media/normalize.ts';
import { blueskyImageScope } from '../packages/social/bluesky-config.ts';
import type { Storage } from '../packages/storage/index.ts';
import { testJpeg } from './fixtures/jpeg.ts';

const blue = '/jpeg-bluesky-v1';
const x = '/jpeg-x-v1';
const exact = testJpeg(1, 2_000_000);
const over = testJpeg(2, 2_000_001);
const largeOriginal = testJpeg(3, 5_000_001);
const invalidSignature = new Uint8Array([0, 1, 2, 3]);
const signatureOnly = new Uint8Array([255, 216, 255, 217]);
const zeroHeight = testJpeg(4);
const frameStart = Buffer.from(zeroHeight).indexOf(Uint8Array.of(255, 192));
assert.ok(frameStart > 0);
zeroHeight.fill(0, frameStart + 5, frameStart + 7);
const withComment = testJpeg(5, testJpeg(5).length + 2);
withComment.set([255, 218], 7);
const scanStart = Buffer.from(withComment).indexOf(Uint8Array.of(255, 218), 9);
assert.ok(scanStart > 9);
const noScan = new Uint8Array(scanStart + 2);
noScan.set(withComment.subarray(0, scanStart));
noScan.set([255, 217], scanStart);
const jpegResponse = (bytes: Uint8Array<ArrayBuffer>) => () => new Response(bytes, { headers: { 'content-type': 'image/jpeg' } });
const status = (code: number, marker?: string) => () => new Response(null, {
  status: code, headers: marker ? { 'x-postset-media-error': marker } : undefined,
});
const missingRoute = status(404, 'route-not-found');
const timeout = () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
const engineError = { message: 'Media engine unavailable' };
const timeoutError = { name: 'TimeoutError' };
const dialect = new PgDialect();
type Step = [path: string, respond: () => Response];

function harness(original = largeOriginal, provider = 'bluesky') {
  const asset = {
    id: '00000000-0000-4000-8000-000000000001', organizationId: '00000000-0000-4000-8000-000000000002',
    workspaceId: '00000000-0000-4000-8000-000000000003', mimeType: 'image/jpeg',
    sha256: createHash('sha256').update(original).digest('hex'), size: original.length,
  } as typeof mediaAssets.$inferSelect;
  const originalKey = objectKey(asset);
  const files = new Map([[originalKey, original.slice()]]);
  const reads: string[] = [];
  const writes: [key: string, bytes: Uint8Array][] = [];
  const rows = new Map<string, { key: string; mimeType: string; size: number | null }>();
  const dbCalls: string[] = [];
  function specification(where: SQL) {
    const { sql, params } = dialect.sqlToQuery(where);
    assert.match(sql, /asset_id.*specification/);
    assert.equal(params[0], asset.id);
    const value = params[1];
    assert.ok(typeof value === 'string');
    return value;
  }
  const db = {
    select: () => ({ from(table: unknown) {
      assert.equal(table, mediaVariants);
      return { async where(where: SQL) {
        const name = specification(where);
        dbCalls.push('select');
        return rows.has(name) ? [rows.get(name)] : [];
      } };
    } }),
    insert(table: unknown) {
      assert.equal(table, mediaVariants);
      return { values: (row: typeof mediaVariants.$inferInsert) => ({ async onConflictDoNothing() {
        dbCalls.push('insert');
        assert.equal(row.assetId, asset.id);
        const key = createHash('sha256').update(asset.sha256 + ':' + row.specification).digest('hex');
        assert.equal(row.key, key);
        if (!rows.has(row.specification)) rows.set(row.specification, { key, mimeType: row.mimeType, size: null });
      } }) };
    },
    update(table: unknown) {
      assert.equal(table, mediaVariants);
      return { set: ({ size }: { size: number }) => ({ async where(where: SQL) {
        dbCalls.push('update');
        const row = rows.get(specification(where));
        assert.ok(row);
        row.size = size;
      } }) };
    },
  } as unknown as Database;
  const storage: Storage = {
    async get(key) {
      reads.push(key);
      const data = files.get(key);
      return data ? { size: data.length, stream: new Response(data).body! } : null;
    },
    async put(key, bytes, mimeType) {
      assert.notEqual(key, originalKey);
      assert.equal(mimeType, 'image/jpeg');
      const saved = Uint8Array.from(bytes);
      writes.push([key, saved]);
      files.set(key, saved);
    },
    async delete() { assert.fail('normalization must preserve the original'); },
  };
  const deliveries: Uint8Array[] = [];
  const paths: string[] = [];
  const engine = (steps: Step[]): MediaEngine => ({ async fetch(request) {
    const path = new URL(request.url).pathname;
    paths.push(path);
    const step = steps.shift();
    assert.ok(step, `Unexpected call to ${path}`);
    assert.equal(path, step[0]);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(new Uint8Array(await request.arrayBuffer()), original);
    assert.equal(request.signal.aborted, false);
    return step[1]();
  } });
  return {
    originalKey, asset, paths, reads, writes, rows, dbCalls, files, deliveries, engine,
    async deliver(mediaEngine?: MediaEngine) {
      const [source] = await mediaForDestination(db, storage, provider, [asset], mediaEngine);
      const bytes = new Uint8Array(await source.read());
      assert.equal(bytes.length, source.size);
      deliveries.push(bytes);
    },
  };
}

type Outcome = Uint8Array | typeof MediaRejected | typeof engineError | typeof timeoutError;
const cases: { name: string; steps: Step[]; outcome: Outcome; provider?: string }[] = [
  { name: 'direct Bluesky JPEG at the limit', steps: [[blue, jpegResponse(exact)]], outcome: exact },
  { name: 'historical empty 404 without a route code', steps: [[blue, () => new Response(null, {
    status: 404, headers: { 'cache-control': 'no-store', connection: 'close' },
  })]], outcome: engineError },
  { name: 'identified missing route and X JPEG at the limit', steps: [[blue, missingRoute], [x, jpegResponse(exact)]], outcome: exact },
  { name: 'X JPEG one byte over the Bluesky limit', steps: [[blue, missingRoute], [x, jpegResponse(over)]], outcome: MediaRejected },
  { name: 'direct Bluesky JPEG one byte over the limit', steps: [[blue, jpegResponse(over)]], outcome: MediaRejected },
  { name: 'unidentified 404', steps: [[blue, status(404)]], outcome: engineError },
  { name: '404 with an unrelated error code', steps: [[blue, status(404, 'container-not-found')]], outcome: engineError },
  { name: 'X returns another marked 404 without another fallback', steps: [[blue, missingRoute], [x, missingRoute]], outcome: engineError },
  { name: 'X rejects the image with 422', steps: [[blue, missingRoute], [x, status(422)]], outcome: MediaRejected },
  { name: 'Bluesky rejects the image with 422', steps: [[blue, status(422)]], outcome: MediaRejected },
  { name: 'Bluesky 500', steps: [[blue, status(500)]], outcome: engineError },
  { name: 'Bluesky 503 even with the missing-route marker', steps: [[blue, status(503, 'route-not-found')]], outcome: engineError },
  { name: 'X 503', steps: [[blue, missingRoute], [x, status(503)]], outcome: engineError },
  { name: 'Bluesky timeout', steps: [[blue, timeout]], outcome: timeoutError },
  { name: 'X timeout', steps: [[blue, missingRoute], [x, timeout]], outcome: timeoutError },
  { name: 'invalid JPEG signature', steps: [[blue, jpegResponse(invalidSignature)]], outcome: MediaRejected },
  { name: 'empty JPEG response', steps: [[blue, jpegResponse(new Uint8Array())]], outcome: MediaRejected },
  { name: 'wrong response type', steps: [[blue, () => new Response(exact)]], outcome: engineError },
  { name: 'four bytes with a JPEG signature', steps: [[blue, jpegResponse(signatureOnly)]], outcome: MediaRejected },
  { name: 'JPEG with zero height', steps: [[blue, jpegResponse(zeroHeight)]], outcome: MediaRejected },
  { name: 'JPEG with a frame header but no image scan', steps: [[blue, jpegResponse(noScan)]], outcome: MediaRejected },
  { name: 'four bytes with a JPEG signature from X', steps: [[blue, missingRoute], [x, jpegResponse(signatureOnly)]], outcome: MediaRejected },
  { name: 'actual X destination accepts a JPEG above the Bluesky limit', steps: [[x, jpegResponse(over)]], outcome: over, provider: 'x' },
  { name: 'actual X destination has no fallback', steps: [[x, missingRoute]], outcome: engineError, provider: 'x' },
];

for (const { name, steps, outcome, provider } of cases) {
  test(name, async () => {
    const h = harness(largeOriginal, provider);
    const remaining = [...steps];
    const delivered = h.deliver(h.engine(remaining));
    const specification = provider === 'x' ? 'jpeg-x-v1' : 'jpeg-bluesky-v1';
    const row = () => {
      assert.equal(h.rows.size, 1);
      const entry = h.rows.get(specification);
      assert.ok(entry);
      return entry;
    };
    if (outcome instanceof Uint8Array) {
      await delivered;
      const key = variantObjectKey(h.asset, row().key);
      assert.deepEqual(h.writes, [[key, outcome]]);
      assert.deepEqual(h.reads, [h.originalKey, key]);
      assert.deepEqual(h.deliveries, [outcome]);
      assert.equal(row().size, outcome.length);
      assert.deepEqual(h.dbCalls, ['select', 'insert', 'update']);
    } else {
      await assert.rejects(delivered, outcome);
      assert.deepEqual(h.writes, []);
      assert.deepEqual(h.reads, [h.originalKey]);
      assert.deepEqual(h.deliveries, []);
      assert.equal(row().size, null);
      assert.deepEqual(h.dbCalls, ['select', 'insert']);
    }
    assert.deepEqual(remaining, []);
    assert.deepEqual(h.paths, steps.map(([path]) => path));
    assert.deepEqual(h.files.get(h.originalKey), largeOriginal);
  });
}

test('no motor returns the original from normalization and blocks Bluesky images at the publication gate', async () => {
  const h = harness(over);
  await h.deliver();
  assert.deepEqual(h.deliveries, [over]);
  assert.deepEqual(h.files.get(h.originalKey), over);
  assert.deepEqual(h.reads, [h.originalKey]);
  assert.deepEqual(h.paths, []);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.dbCalls, []);
  const client = { id: 'fixture', secret: 'fixture', imagePermissions: true };
  const config = { appUrl: 'https://postset.fixture.invalid', social: {} };
  assert.throws(() => requirePublishingFormat('blueskyImages', 1, [blueskyImageScope], client, config, false), {
    code: 'provider_access_unavailable',
  });
});

test('a later attempt reads the cached Bluesky variant from X with no engine call or original read', async () => {
  const h = harness();
  const engine = h.engine([[blue, missingRoute], [x, jpegResponse(exact)]]);
  await h.deliver(engine);
  await h.deliver(engine);
  assert.deepEqual(h.paths, [blue, x]);
  assert.deepEqual(h.deliveries, [exact, exact]);
  assert.equal(h.writes.length, 1);
  const [key] = h.writes[0];
  assert.deepEqual(h.reads, [h.originalKey, key, key]);
  assert.deepEqual(h.dbCalls, ['select', 'insert', 'update', 'select']);
});

test('separate invocations retry Bluesky after a 503 and only fall back for the new marked 404', async () => {
  const h = harness();
  const engine = h.engine([[blue, status(503)], [blue, missingRoute], [x, jpegResponse(exact)]]);
  await assert.rejects(h.deliver(engine), engineError);
  assert.deepEqual(h.paths, [blue]);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.deliveries, []);
  await h.deliver(engine);
  assert.deepEqual(h.paths, [blue, blue, x]);
  assert.deepEqual(h.deliveries, [exact]);
  assert.equal(h.writes.length, 1);
  assert.equal(h.reads.filter(key => key === h.originalKey).length, 2);
});

test('the fallback shares the remaining Bluesky conversion deadline', async t => {
  const h = harness();
  const controller = new AbortController();
  const timer = t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 16_000);
    return controller.signal;
  });
  const calls: string[] = [];
  await assert.rejects(h.deliver({ async fetch(request) {
    const path = new URL(request.url).pathname;
    calls.push(path);
    assert.deepEqual(new Uint8Array(await request.arrayBuffer()), largeOriginal);
    if (path === blue) return missingRoute();
    assert.equal(path, x);
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    assert.equal(request.signal.aborted, true);
    throw request.signal.reason;
  } }), timeoutError);
  assert.deepEqual(calls, [blue, x]);
  assert.equal(timer.mock.callCount(), 1);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.deliveries, []);
});
