import assert from 'node:assert/strict';
import test from 'node:test';
import { directPreuploadAccounts } from '../apps/api/cloudflare.ts';
import { withDeliveryCache } from '../packages/database/request-cache.ts';
import {
  finishPublishDestination, registerPublishDestination, runPublishTiming, withPublishDestination,
} from '../packages/publishing/timing.ts';
import type { Preparation } from '../packages/social/provider.ts';
import { deferred, encoded, flush, mockX, within, xCredential, xMedia, xScopes } from './fixtures/x.ts';
import { testClock, withTimedDestination } from './fixtures/timing.ts';

const first = new Uint8Array([1, 2, 3, 4]);
const second = new Uint8Array([5, 6, 7, 8]);
const third = new Uint8Array([9, 10, 11, 12]);
const fourth = new Uint8Array([13, 14, 15, 16]);

function requestOf(prepared: Preparation) {
  assert.ok('request' in prepared);
  return prepared.request;
}

test('X direct pre-upload accounts do not depend on the media engine binding', () => {
  const accounts = [{ provider: 'x' }, { provider: 'bluesky' }, { provider: 'facebook' }];
  assert.deepEqual(directPreuploadAccounts(accounts, false).map(account => account.provider), ['x']);
  assert.deepEqual(directPreuploadAccounts(accounts, true).map(account => account.provider), ['x', 'bluesky']);
});

test('X accepts the media scope alias for validation and pre-upload', async () => {
  const media = [xMedia(first, 'asset-1')];
  const mediaScopes = ['tweet.read', 'users.read', 'tweet.write', 'offline.access', 'media'];
  const x = mockX({ upload: () => Response.json({ data: { id: '101' } }) });
  assert.equal(x.adapter.validate('With image', media, mediaScopes), null);
  assert.equal(x.adapter.validate('With image', media, xScopes), null);
  assert.equal(x.adapter.validate('With image', media, ['tweet.read', 'tweet.write']), 'Reconnect X and grant media write access.');
  await withDeliveryCache(async () => {
    await x.adapter.preupload!({ accountId: 'account-media', accountGeneration: 1, externalId: '1',
      credential: xCredential('token-media', mediaScopes), media });
  });
  assert.equal(x.uploads.length, 1);
  assert.equal(x.uploads[0].token, 'token-media');
});

test('X prepare keeps the text-only path without upload requests', async () => {
  const x = mockX();
  const prepared = await x.adapter.prepare({ body: 'Hello X', externalId: '1', credential: xCredential(), media: [] });
  assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  assert.equal(x.uploads.length, 0);
  assert.equal(x.tweets.length, 1);
  assert.equal(x.tweets[0].media, undefined);
});

test('X prepare uploads normally without a pre-upload', async () => {
  const x = mockX({ upload: () => Response.json({ data: { id: '101' } }) });
  const media = [xMedia(first, 'asset-1')];
  await withDeliveryCache(async () => {
    const prepared = await x.adapter.prepare({ body: 'With image', externalId: '1', credential: xCredential(), media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(x.uploads.length, 1);
  assert.equal(x.uploads[0].media, encoded(first));
  assert.equal(x.uploads[0].category, 'tweet_image');
  assert.deepEqual(x.tweets[0].media, ['101']);
});

test('X pre-upload before prepare shares the resolved upload', async () => {
  const x = mockX({ upload: () => Response.json({ data: { id: '101' } }) });
  const media = [xMedia(first, 'asset-1')];
  const credential = xCredential();
  await withDeliveryCache(async () => {
    await x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media });
    const prepared = await x.adapter.prepare({ body: 'With image', externalId: '1', credential, media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(x.uploads.length, 1);
  assert.equal(x.tweets.length, 1);
  assert.deepEqual(x.tweets[0].media, ['101']);
});

test('X prepare first shares its in-flight upload with a later pre-upload', async () => {
  const started = deferred();
  const gate = deferred();
  const x = mockX({ upload: async () => { started.resolve(); await gate.promise; return Response.json({ data: { id: '101' } }); } });
  const media = [xMedia(first, 'asset-1')];
  const credential = xCredential();
  try {
    await withDeliveryCache(async () => {
      const preparedPromise = x.adapter.prepare({ body: 'With image', externalId: '1', credential, media,
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      await within(started.promise, 500, 'first X upload');
      const preuploadPromise = x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media });
      await flush();
      assert.equal(x.uploads.length, 1);
      gate.resolve();
      await preuploadPromise;
      assert.deepEqual(await requestOf(await preparedPromise)(), { kind: 'published', externalId: '900' });
    });
  } finally {
    gate.resolve();
  }
  assert.equal(x.uploads.length, 1);
  assert.equal(x.tweets.length, 1);
  assert.deepEqual(x.tweets[0].media, ['101']);
});

test('X pre-upload first shares its in-flight upload with a later prepare', async () => {
  const started = deferred();
  const gate = deferred();
  const x = mockX({ upload: async () => { started.resolve(); await gate.promise; return Response.json({ data: { id: '101' } }); } });
  const media = [xMedia(first, 'asset-1')];
  const credential = xCredential();
  try {
    await withDeliveryCache(async () => {
      const preuploadPromise = x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media });
      await within(started.promise, 500, 'first X upload');
      const preparedPromise = x.adapter.prepare({ body: 'With image', externalId: '1', credential, media,
        accountId: 'account-1', accountGeneration: 1, attempt: 1 });
      await flush();
      assert.equal(x.uploads.length, 1);
      gate.resolve();
      await preuploadPromise;
      assert.deepEqual(await requestOf(await preparedPromise)(), { kind: 'published', externalId: '900' });
    });
  } finally {
    gate.resolve();
  }
  assert.equal(x.uploads.length, 1);
  assert.equal(x.tweets.length, 1);
  assert.deepEqual(x.tweets[0].media, ['101']);
});

test('X uploads four images two at a time, keeps original media order, and sends one tweet', async () => {
  const images = [first, second, third, fourth];
  const byEncoded = new Map(images.map((bytes, index) => [encoded(bytes), index]));
  const started = images.map(() => deferred());
  const gate = images.map(() => deferred());
  const completion: number[] = [];
  const x = mockX({ upload: async body => {
    const index = byEncoded.get(body.media);
    assert.notEqual(index, undefined);
    started[index!].resolve();
    await gate[index!].promise;
    completion.push(index!);
    return Response.json({ data: { id: String(100 + index!) } });
  } });
  const media = images.map((bytes, index) => xMedia(bytes, `asset-${index}`));
  try {
    await withDeliveryCache(async () => {
      const preparedPromise = x.adapter.prepare({ body: 'Four images', externalId: '1', credential: xCredential(), media });
      await within(started[0].promise, 500, 'first upload');
      await within(started[1].promise, 500, 'second upload');
      await flush();
      assert.equal(x.uploads.length, 2);
      assert.equal(x.maxActive(), 2);
      gate[1].resolve();
      await within(started[2].promise, 500, 'third upload');
      gate[0].resolve();
      await within(started[3].promise, 500, 'fourth upload');
      gate[3].resolve();
      gate[2].resolve();
      const prepared = await preparedPromise;
      assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
    });
  } finally {
    for (const item of gate) item.resolve();
  }
  assert.equal(x.uploads.length, 4);
  assert.equal(x.maxActive(), 2);
  assert.notDeepEqual(completion, [0, 1, 2, 3]);
  assert.equal(x.tweets.length, 1);
  assert.deepEqual(x.tweets[0].media, ['100', '101', '102', '103']);
});

test('X upload failure stops pending images and sends no tweet', async () => {
  const images = [first, second, third, fourth];
  const byEncoded = new Map(images.map((bytes, index) => [encoded(bytes), index]));
  const started = images.map(() => deferred());
  const gate = images.map(() => deferred());
  const x = mockX({ upload: async body => {
    const index = byEncoded.get(body.media)!;
    started[index].resolve();
    await gate[index].promise;
    return index === 0 ? new Response(null, { status: 500 }) : Response.json({ data: { id: String(100 + index) } });
  } });
  const media = images.map((bytes, index) => xMedia(bytes, `asset-${index}`));
  try {
    await withDeliveryCache(async () => {
      const preparedPromise = x.adapter.prepare({ body: 'Will fail', externalId: '1', credential: xCredential(), media });
      await within(started[0].promise, 500, 'first upload');
      await within(started[1].promise, 500, 'second upload');
      gate[0].resolve();
      await flush();
      gate[1].resolve();
      const prepared = await preparedPromise;
      assert.deepEqual(prepared, { kind: 'retry', reason: 'provider_unavailable' });
    });
  } finally {
    for (const item of gate) item.resolve();
  }
  assert.equal(x.uploads.length, 2);
  assert.equal(x.tweets.length, 0);
});

test('X pre-upload failure is preserved for the first attempt without a second upload', async () => {
  const x = mockX({ upload: () => new Response(null, { status: 429, headers: { 'Retry-After': '7' } }) });
  const media = [xMedia(first, 'asset-1')];
  const credential = xCredential();
  await withDeliveryCache(async () => {
    await x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media });
    const prepared = await x.adapter.prepare({ body: 'Rate limited', externalId: '1', credential, media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    assert.deepEqual(prepared, { kind: 'retry', reason: 'provider_rate_limited', after: 7000 });
  });
  assert.equal(x.uploads.length, 1);
  assert.equal(x.tweets.length, 0);
});

test('X upload preserves 401 and transient network outcomes without tweeting', async () => {
  const unauthorized = mockX({ upload: () => new Response(null, { status: 401 }) });
  const network = mockX({ upload: () => Promise.reject(new Error('fixture network failure')) });
  const media = [xMedia(first, 'asset-1')];
  for (const [x, expected] of [
    [unauthorized, { kind: 'failed', reason: 'reauthorization_required' }],
    [network, { kind: 'retry', reason: 'media_unavailable' }],
  ] as const) {
    await withDeliveryCache(async () => {
      const prepared = await x.adapter.prepare({ body: 'Failure', externalId: '1', credential: xCredential(), media });
      assert.deepEqual(prepared, expected);
    });
    assert.equal(x.uploads.length, 1);
    assert.equal(x.tweets.length, 0);
  }
});

test('X upload cache is isolated by request, account, generation, credential, and attempt', async () => {
  const x = mockX();
  const media = [xMedia(first, 'asset-1')];
  const one = xCredential('token-one');
  const two = xCredential('token-two');
  async function run(
    pre: { accountId: string; accountGeneration: number; credential: ReturnType<typeof xCredential> },
    prepared: { accountId: string; accountGeneration: number; credential: ReturnType<typeof xCredential>; attempt: number },
  ) {
    await withDeliveryCache(async () => {
      await x.adapter.preupload!({ ...pre, externalId: '1', media });
      const result = await x.adapter.prepare({ ...prepared, body: 'Cache', externalId: '1', media });
      assert.ok('request' in result);
    });
  }
  const same = { accountId: 'account-a', accountGeneration: 1, credential: one };
  await run(same, { ...same, attempt: 1 });
  assert.equal(x.uploads.length, 1);
  await run(same, { ...same, attempt: 1 });
  assert.equal(x.uploads.length, 2);
  await run(same, { ...same, credential: two, attempt: 1 });
  assert.equal(x.uploads.length, 4);
  await run(same, { ...same, accountGeneration: 2, attempt: 1 });
  assert.equal(x.uploads.length, 6);
  await run(same, { ...same, accountId: 'account-b', attempt: 1 });
  assert.equal(x.uploads.length, 8);
  await run(same, { ...same, attempt: 2 });
  assert.equal(x.uploads.length, 10);
  assert.equal(x.tweets.length, 0);
});

test('X does not reuse an expired media id', async () => {
  const x = mockX({ upload: (_, index) => Response.json({
    data: { id: String(100 + index), ...(index === 0 ? { expires_after_secs: 0 } : {}) },
  }) });
  const media = [xMedia(first, 'asset-1')];
  const credential = xCredential();
  await withDeliveryCache(async () => {
    await x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media });
    const prepared = await x.adapter.prepare({ body: 'Expired id', externalId: '1', credential, media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(x.uploads.length, 2);
  assert.deepEqual(x.tweets[0].media, ['101']);
});

test('X does not tweet when a media id expires before sending', async () => {
  const immediate = mockX({ upload: () => Response.json({ data: { id: '101', expires_after_secs: 0 } }) });
  await withDeliveryCache(async () => {
    const prepared = await immediate.adapter.prepare({ body: 'Expired id', externalId: '1', credential: xCredential(),
      media: [xMedia(first, 'asset-1')] });
    assert.deepEqual(prepared, { kind: 'retry', reason: 'media_unavailable' });
  });
  assert.equal(immediate.uploads.length, 1);
  assert.equal(immediate.tweets.length, 0);

  const delayed = mockX({ upload: () => Response.json({ data: { id: '102', expires_after_secs: 0.5 } }) });
  await withDeliveryCache(async () => {
    const prepared = await delayed.adapter.prepare({ body: 'Expires before send', externalId: '1', credential: xCredential(),
      media: [xMedia(first, 'asset-2')] });
    const request = requestOf(prepared);
    await flush(600);
    assert.deepEqual(await request(), { kind: 'retry', reason: 'media_unavailable' });
  });
  assert.equal(delayed.uploads.length, 1);
  assert.equal(delayed.tweets.length, 0);
});

test('X preserves the strongest concurrent upload failure regardless of completion order', async () => {
  const images = [first, second];
  const byEncoded = new Map(images.map((bytes, index) => [encoded(bytes), index]));
  const cases = [
    { statuses: [429, 500], headers: { 'Retry-After': '7' }, expected: { kind: 'retry', reason: 'provider_rate_limited', after: 7000 } },
    { statuses: [401, 500], headers: {}, expected: { kind: 'failed', reason: 'reauthorization_required' } },
  ] as const;
  for (const testCase of cases) {
    const started = images.map(() => deferred());
    const gate = images.map(() => deferred());
    const x = mockX({ upload: async body => {
      const index = byEncoded.get(body.media)!;
      started[index].resolve();
      await gate[index].promise;
      return new Response(null, { status: testCase.statuses[index], headers: testCase.headers });
    } });
    const media = images.map((bytes, index) => xMedia(bytes, `asset-${index}`));
    try {
      await withDeliveryCache(async () => {
        const preparedPromise = x.adapter.prepare({ body: 'Concurrent failures', externalId: '1', credential: xCredential(), media });
        await within(started[0].promise, 500, 'first failure upload');
        await within(started[1].promise, 500, 'second failure upload');
        gate[1].resolve();
        await flush();
        gate[0].resolve();
        assert.deepEqual(await preparedPromise, testCase.expected);
      });
    } finally {
      for (const item of gate) item.resolve();
    }
    assert.equal(x.tweets.length, 0);
  }
});

test('X skips unkeyed media in pre-upload and uploads it once in prepare', async () => {
  const x = mockX();
  const media = [xMedia(first)];
  const credential = xCredential();
  await withDeliveryCache(async () => {
    await x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media });
    const prepared = await x.adapter.prepare({ body: 'Unkeyed', externalId: '1', credential, media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(x.uploads.length, 1);
  assert.equal(x.tweets.length, 1);
});

test('X failure stops a queued image sharing the limiter with another account', async () => {
  const byEncoded = new Map([[encoded(first), 'a0'], [encoded(second), 'a1'], [encoded(third), 'b0'], [encoded(fourth), 'b1']]);
  const started = { a0: deferred(), a1: deferred(), b0: deferred(), b1: deferred() };
  const gate = { a0: deferred(), a1: deferred() };
  const x = mockX({ upload: async body => {
    const key = byEncoded.get(body.media)! as keyof typeof started;
    started[key].resolve();
    if (key === 'a0' || key === 'a1') {
      await gate[key].promise;
      return Response.json({ data: { id: key === 'a0' ? '100' : '101' } });
    }
    if (key === 'b0') return new Response(null, { status: 500 });
    return Response.json({ data: { id: '301' } });
  } });
  const credential = xCredential();
  const mediaA = [xMedia(first, 'a-0'), xMedia(second, 'a-1')];
  const mediaB = [xMedia(third, 'b-0'), xMedia(fourth, 'b-1')];
  try {
    await withDeliveryCache(async () => {
      const preuploadPromise = x.adapter.preupload!({ accountId: 'account-a', accountGeneration: 1, externalId: '1', credential, media: mediaA });
      await within(started.a0.promise, 500, 'account A first upload');
      await within(started.a1.promise, 500, 'account A second upload');
      const preparedPromise = x.adapter.prepare({ body: 'Account B', externalId: '2', credential, media: mediaB,
        accountId: 'account-b', accountGeneration: 1, attempt: 1 });
      await flush();
      assert.equal(x.uploads.length, 2);
      gate.a0.resolve();
      await within(started.b0.promise, 500, 'account B first upload');
      await flush();
      gate.a1.resolve();
      await flush();
      assert.deepEqual(await preparedPromise, { kind: 'retry', reason: 'provider_unavailable' });
      await preuploadPromise;
    });
  } finally {
    for (const item of Object.values(gate)) item.resolve();
  }
  assert.equal(x.uploads.length, 3);
  assert.equal(x.maxActive(), 2);
  assert.equal(x.tweets.length, 0);
});

test('X pre-upload and prepare share the two-upload limit in one request', async () => {
  const byEncoded = new Map([[encoded(first), 'a0'], [encoded(second), 'a1'], [encoded(third), 'b0']]);
  const started = { a0: deferred(), a1: deferred(), b0: deferred() };
  const gate = { a0: deferred(), a1: deferred(), b0: deferred() };
  const x = mockX({ upload: async body => {
    const key = byEncoded.get(body.media)! as keyof typeof started;
    started[key].resolve();
    await gate[key].promise;
    return Response.json({ data: { id: key === 'b0' ? '300' : key === 'a0' ? '100' : '101' } });
  } });
  const credential = xCredential();
  const mediaA = [xMedia(first, 'a-0'), xMedia(second, 'a-1')];
  const mediaB = [xMedia(third, 'b-0')];
  try {
    await withDeliveryCache(async () => {
      const preuploadPromise = x.adapter.preupload!({ accountId: 'account-a', accountGeneration: 1, externalId: '1', credential, media: mediaA });
      await within(started.a0.promise, 500, 'account A first upload');
      await within(started.a1.promise, 500, 'account A second upload');
      const preparedPromise = x.adapter.prepare({ body: 'Account B', externalId: '2', credential, media: mediaB,
        accountId: 'account-b', accountGeneration: 1, attempt: 1 });
      await flush();
      assert.equal(x.uploads.length, 2);
      gate.a0.resolve();
      await within(started.b0.promise, 500, 'account B upload');
      gate.a1.resolve();
      gate.b0.resolve();
      await preuploadPromise;
      const prepared = await preparedPromise;
      assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
    });
  } finally {
    for (const item of Object.values(gate)) item.resolve();
  }
  assert.equal(x.uploads.length, 3);
  assert.equal(x.maxActive(), 2);
  assert.deepEqual(x.tweets[0].media, ['300']);
});

test('X text-only timing records creation and confirmation without upload intervals', async () => {
  const clock = testClock();
  const x = mockX({ tweet: () => { clock.advance(7); return Response.json({ data: { id: '900' } }, { status: 201 }); } });
  const { log } = await withTimedDestination({ clock, media: [] }, async () => {
    const prepared = await x.adapter.prepare({ body: 'Hello X', externalId: '1', credential: xCredential(), media: [] });
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(log.counts.uploads, 0);
  assert.equal(log.intervals.upload, null);
  assert.equal(log.intervals.read, null);
  assert.equal('convert' in log.intervals, false);
  assert.deepEqual(log.intervals.create, { start: 0, ms: 7 });
  assert.notEqual(log.at.confirmed, null);
  assert.equal(log.missing.includes('confirmed'), false);
});

test('X image timing records read, upload and confirmation', async () => {
  const clock = testClock();
  const bytes = first;
  const media = [{
    mimeType: 'image/jpeg', size: bytes.length, cacheKey: 'asset-1',
    read: async () => { clock.advance(2); return bytes.buffer.slice(0) as ArrayBuffer; },
  }];
  const x = mockX({
    upload: () => { clock.advance(11); return Response.json({ data: { id: '101' } }); },
    tweet: () => { clock.advance(5); return Response.json({ data: { id: '900' } }, { status: 201 }); },
  });
  const { log } = await withTimedDestination({ clock, media: [{ mimeType: 'image/jpeg', size: bytes.length }] }, async () => {
    const prepared = await x.adapter.prepare({ body: 'With image', externalId: '1', credential: xCredential(), media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(log.counts.uploads, 1);
  assert.deepEqual(log.intervals.read, { start: 0, ms: 2 });
  assert.deepEqual(log.intervals.upload, { start: 2, ms: 11 });
  assert.deepEqual(log.intervals.create, { start: 13, ms: 5 });
  assert.notEqual(log.at.confirmed, null);
});

test('X pre-upload reuse counts one upload and records the reuse wait', async () => {
  const clock = testClock();
  const started = deferred();
  const gate = deferred();
  const media = [{
    mimeType: 'image/jpeg', size: first.length, cacheKey: 'asset-1',
    read: async () => first.buffer.slice(0) as ArrayBuffer,
  }];
  const x = mockX({
    upload: async () => { started.resolve(undefined); await gate.promise; return Response.json({ data: { id: '101' } }); },
    tweet: () => { clock.advance(3); return Response.json({ data: { id: '900' } }, { status: 201 }); },
  });
  const credential = xCredential();
  const { log } = await withTimedDestination({ clock, media: [{ mimeType: 'image/jpeg', size: first.length }] }, async () => {
    const preupload = x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media });
    await within(started.promise, 500, 'pre-upload');
    clock.advance(5);
    const preparedPromise = x.adapter.prepare({ body: 'With image', externalId: '1', credential, media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    await flush();
    clock.advance(7);
    gate.resolve(undefined);
    await preupload;
    const prepared = await preparedPromise;
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(log.counts.uploads, 1);
  assert.deepEqual(log.intervals.upload, { start: 0, ms: 12 });
  assert.deepEqual(log.intervals.reuseWait, { start: 5, ms: 7 });
  assert.deepEqual(log.intervals.create, { start: 12, ms: 3 });
});

test('X multiple image timing counts each upload once and unions parallel upload intervals', async () => {
  const clock = testClock();
  const images = [first, second, third];
  const media = images.map((bytes, index) => ({
    mimeType: 'image/jpeg', size: bytes.length, cacheKey: `asset-${index}`,
    read: async () => bytes.buffer.slice(0) as ArrayBuffer,
  }));
  const gates = images.map(() => deferred());
  const started = images.map(() => deferred());
  const byEncoded = new Map(images.map((bytes, index) => [encoded(bytes), index]));
  const x = mockX({
    upload: async body => {
      const index = byEncoded.get(body.media)!;
      started[index].resolve(undefined);
      await gates[index].promise;
      return Response.json({ data: { id: String(100 + index) } });
    },
    tweet: () => { clock.advance(4); return Response.json({ data: { id: '900' } }, { status: 201 }); },
  });
  const { log } = await withTimedDestination({ clock, media: images.map(bytes => ({ mimeType: 'image/jpeg', size: bytes.length })) }, async () => {
    const preparedPromise = x.adapter.prepare({ body: 'Three images', externalId: '1', credential: xCredential(), media });
    await within(started[0].promise, 500, 'first upload');
    await within(started[1].promise, 500, 'second upload');
    await flush();
    clock.advance(10);
    gates[1].resolve(undefined);
    await within(started[2].promise, 500, 'third upload');
    clock.advance(10);
    gates[0].resolve(undefined);
    await flush();
    clock.advance(10);
    gates[2].resolve(undefined);
    const prepared = await preparedPromise;
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(log.counts.uploads, 3);
  assert.deepEqual(log.intervals.upload, { start: 0, ms: 30 });
  assert.deepEqual(x.tweets[0].media, ['100', '101', '102']);
});

test('X pre-upload failure timing counts the attempted upload once and omits confirmation', async () => {
  const clock = testClock();
  const media = [xMedia(first, 'asset-1')];
  const x = mockX({ upload: () => { clock.advance(6); return new Response(null, { status: 429, headers: { 'Retry-After': '7' } }); } });
  const credential = xCredential();
  const { log, value } = await withTimedDestination({
    clock, media: [{ mimeType: 'image/jpeg', size: first.length }], result: 'retry', reason: 'provider_rate_limited',
  }, async () => {
    await x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media });
    return x.adapter.prepare({ body: 'Failure', externalId: '1', credential, media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
  });
  assert.deepEqual(value, { kind: 'retry', reason: 'provider_rate_limited', after: 7000 });
  assert.equal(x.uploads.length, 1);
  assert.equal(x.tweets.length, 0);
  assert.equal(log.counts.uploads, 1);
  assert.notEqual(log.intervals.upload, null);
  assert.equal(log.intervals.create, null);
  assert.equal(log.at.confirmed, null);
  assert.ok(log.missing.includes('confirmed'));
});

test('X expired cached upload timing counts both actual uploads once', async () => {
  const clock = testClock();
  const x = mockX({
    upload: (_, index) => {
      clock.advance(4);
      return Response.json({ data: { id: String(100 + index), ...(index === 0 ? { expires_after_secs: 0 } : {}) } });
    },
    tweet: () => { clock.advance(2); return Response.json({ data: { id: '900' } }, { status: 201 }); },
  });
  const media = [xMedia(first, 'asset-1')];
  const credential = xCredential();
  const { log } = await withTimedDestination({ clock, media: [{ mimeType: 'image/jpeg', size: first.length }] }, async () => {
    await x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media });
    const prepared = await x.adapter.prepare({ body: 'Expired id', externalId: '1', credential, media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(log.counts.uploads, 2);
  assert.deepEqual(log.intervals.upload, { start: 0, ms: 8 });
  assert.notEqual(log.intervals.reuseWait, null);
  assert.notEqual(log.at.confirmed, null);
});

test('X final creation timing records 429 and uncertain outcomes without confirmation', async () => {
  const clock = testClock();
  const limited = mockX({ tweet: () => { clock.advance(3); return new Response(null, { status: 429, headers: { 'Retry-After': '5' } }); } });
  const { log: limitedLog, value: limitedValue } = await withTimedDestination({
    clock, media: [], result: 'retry', reason: 'provider_rate_limited',
  }, async () => {
    const prepared = await limited.adapter.prepare({ body: 'Limited', externalId: '1', credential: xCredential(), media: [] });
    return requestOf(prepared)();
  });
  assert.deepEqual(limitedValue, { kind: 'retry', reason: 'provider_rate_limited', after: 5000 });
  assert.deepEqual(limitedLog.intervals.create, { start: 0, ms: 3 });
  assert.equal(limitedLog.at.confirmed, null);
  assert.ok(limitedLog.missing.includes('confirmed'));

  const unknownClock = testClock();
  const unknown = mockX({ tweet: () => { unknownClock.advance(6); return Promise.reject(new Error('fixture tweet transport failure')); } });
  const { log: unknownLog, value: unknownValue } = await withTimedDestination({
    clock: unknownClock, media: [], result: 'outcome_unknown',
  }, async () => {
    const prepared = await unknown.adapter.prepare({ body: 'Unknown', externalId: '1', credential: xCredential(), media: [] });
    return requestOf(prepared)();
  });
  assert.deepEqual(unknownValue, { kind: 'outcome_unknown' });
  assert.deepEqual(unknownLog.intervals.create, { start: 0, ms: 6 });
  assert.equal(unknownLog.at.confirmed, null);
  assert.ok(unknownLog.missing.includes('confirmed'));
});

test('active X timing adds no measurable overhead to a simulated publish', async () => {
  const iterations = 100;
  async function batch(timed: boolean) {
    const x = mockX();
    const start = performance.now();
    for (let index = 0; index < iterations; index++) {
      const execute = async () => {
        const prepared = await x.adapter.prepare({ body: 'Hello X', externalId: '1', credential: xCredential(), media: [] });
        await requestOf(prepared)();
      };
      if (timed) {
        await runPublishTiming({ id: 'bench', now: () => performance.now(), emit: () => {} }, async () => {
          registerPublishDestination('job', { accountId: 'account', provider: 'x', media: [] });
          await withPublishDestination('job', execute);
          finishPublishDestination('job');
        });
      } else {
        await execute();
      }
    }
    return { elapsed: performance.now() - start, uploads: x.uploads.length, tweets: x.tweets.length };
  }
  const controlBatch = await batch(false);
  const activeBatch = await batch(true);
  assert.equal(controlBatch.tweets, iterations);
  assert.equal(activeBatch.tweets, iterations);
  assert.equal(activeBatch.uploads, controlBatch.uploads);
  const control: number[] = [];
  const active: number[] = [];
  for (let round = 0; round < 3; round++) {
    control.push((await batch(false)).elapsed);
    active.push((await batch(true)).elapsed);
  }
  control.sort((a, b) => a - b);
  active.sort((a, b) => a - b);
  assert.ok(active[1] <= control[1] + Math.max(100, control[1] * 0.5), `active timing median ${active[1]}ms vs control ${control[1]}ms`);
});

test('X tweet failures preserve rate limits and outcome_unknown', async () => {
  const limited = mockX({ tweet: () => new Response(null, { status: 429, headers: { 'Retry-After': '5' } }) });
  const preparedLimited = await limited.adapter.prepare({ body: 'Limited', externalId: '1', credential: xCredential(), media: [] });
  assert.deepEqual(await requestOf(preparedLimited)(), { kind: 'retry', reason: 'provider_rate_limited', after: 5000 });
  const unknown = mockX({ tweet: () => Promise.reject(new Error('fixture tweet transport failure')) });
  const preparedUnknown = await unknown.adapter.prepare({ body: 'Unknown', externalId: '1', credential: xCredential(), media: [] });
  assert.deepEqual(await requestOf(preparedUnknown)(), { kind: 'outcome_unknown' });
});

test('X sends image metadata with the exact body between upload and post', async () => {
  const x = mockX({ upload: () => Response.json({ data: { id: '101' } }) });
  const media = [{ ...xMedia(first, 'asset-1'), alt: 'A cat on a sofa' }];
  const prepared = await x.adapter.prepare({ body: 'With alt', externalId: '1', credential: xCredential('alt-token'), media });
  assert.ok('request' in prepared);
  assert.equal(x.metadata.length, 1);
  assert.equal(x.metadata[0].raw, JSON.stringify({ id: '101', metadata: { alt_text: { text: 'A cat on a sofa' } } }));
  assert.equal(x.metadata[0].token, 'alt-token');
  assert.deepEqual(x.events, ['upload', 'metadata']);
  assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  assert.deepEqual(x.events, ['upload', 'metadata', 'tweet']);
  assert.deepEqual(x.tweets[0].media, ['101']);
});

test('X skips metadata when alt is empty', async () => {
  for (const alt of [undefined, null, '']) {
    const x = mockX({ upload: () => Response.json({ data: { id: '101' } }) });
    const media = [{ ...xMedia(first, 'asset-1'), alt }];
    await withDeliveryCache(async () => {
      const prepared = await x.adapter.prepare({ body: 'No alt', externalId: '1', credential: xCredential(), media });
      assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
    });
    assert.equal(x.uploads.length, 1);
    assert.equal(x.metadata.length, 0);
    assert.deepEqual(x.events, ['upload', 'tweet']);
  }
});

test('X pre-upload with alt shares one upload and one metadata call with prepare', async () => {
  const x = mockX({ upload: (_, index) => Response.json({ data: { id: String(100 + index) } }) });
  const media = [{ ...xMedia(first, 'asset-1'), alt: 'Shared description' }];
  const credential = xCredential();
  await withDeliveryCache(async () => {
    await x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media });
    const prepared = await x.adapter.prepare({ body: 'With alt', externalId: '1', credential, media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(x.uploads.length, 1);
  assert.equal(x.metadata.length, 1);
  assert.equal(x.tweets.length, 1);
  assert.deepEqual(x.events, ['upload', 'metadata', 'tweet']);
  assert.deepEqual(x.tweets[0].media, ['100']);
});

test('X does not reuse a media id uploaded with a different alt', async () => {
  const x = mockX({ upload: (_, index) => Response.json({ data: { id: String(100 + index) } }) });
  const credential = xCredential();
  const firstMedia = [{ ...xMedia(first, 'asset-1'), alt: 'First description' }];
  const secondMedia = [{ ...xMedia(first, 'asset-1'), alt: 'Second description' }];
  await withDeliveryCache(async () => {
    await x.adapter.preupload!({ accountId: 'account-1', accountGeneration: 1, externalId: '1', credential, media: firstMedia });
    const prepared = await x.adapter.prepare({ body: 'Different alt', externalId: '1', credential, media: secondMedia,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(x.uploads.length, 2);
  assert.equal(x.metadata.length, 2);
  assert.deepEqual(x.metadata.map(item => item.text), ['First description', 'Second description']);
  assert.deepEqual(x.tweets[0].media, ['101']);
});

test('X metadata failures prevent the post and preserve the failure result', async () => {
  const cases = [
    { response: () => new Response(null, { status: 429, headers: { 'Retry-After': '7' } }),
      expected: { kind: 'retry', reason: 'provider_rate_limited', after: 7000 } },
    { response: () => new Response(null, { status: 500 }),
      expected: { kind: 'retry', reason: 'provider_unavailable' } },
    { response: () => new Response(null, { status: 400 }),
      expected: { kind: 'failed', reason: 'provider_rejected' } },
    { response: () => new Response(null, { status: 401 }),
      expected: { kind: 'failed', reason: 'reauthorization_required' } },
    { response: () => Promise.reject(new Error('fixture metadata network failure')),
      expected: { kind: 'retry', reason: 'media_unavailable' } },
  ] as const;
  for (const testCase of cases) {
    const x = mockX({ metadata: testCase.response });
    const prepared = await x.adapter.prepare({ body: 'Metadata failure', externalId: '1', credential: xCredential(),
      media: [{ ...xMedia(first, 'asset-1'), alt: 'A description' }] });
    assert.deepEqual(prepared, testCase.expected);
    assert.equal(x.uploads.length, 1);
    assert.equal(x.metadata.length, 1);
    assert.equal(x.tweets.length, 0);
    assert.deepEqual(x.events, ['upload', 'metadata']);
  }
});

test('X metadata confirmation requires the uploaded media id', async () => {
  for (const response of [() => Response.json({ data: {} }), () => Response.json({ data: { id: '999' } }), () => Response.json({})]) {
    const x = mockX({ metadata: response });
    const prepared = await x.adapter.prepare({ body: 'Mismatched metadata', externalId: '1', credential: xCredential(),
      media: [{ ...xMedia(first, 'asset-1'), alt: 'A description' }] });
    assert.deepEqual(prepared, { kind: 'failed', reason: 'provider_rejected' });
    assert.equal(x.uploads.length, 1);
    assert.equal(x.metadata.length, 1);
    assert.equal(x.tweets.length, 0);
  }
});

test('X image metadata timing counts inside the upload interval without adding an upload', async () => {
  const clock = testClock();
  const media = [{
    mimeType: 'image/jpeg', size: first.length, cacheKey: 'asset-1', alt: 'Timed description',
    read: async () => first.buffer.slice(0) as ArrayBuffer,
  }];
  const x = mockX({
    upload: () => { clock.advance(11); return Response.json({ data: { id: '101' } }); },
    metadata: () => { clock.advance(4); return Response.json({ data: { id: '101' } }); },
    tweet: () => { clock.advance(5); return Response.json({ data: { id: '900' } }, { status: 201 }); },
  });
  const { log } = await withTimedDestination({ clock, media: [{ mimeType: 'image/jpeg', size: first.length }] }, async () => {
    const prepared = await x.adapter.prepare({ body: 'Timed alt', externalId: '1', credential: xCredential(), media,
      accountId: 'account-1', accountGeneration: 1, attempt: 1 });
    assert.deepEqual(await requestOf(prepared)(), { kind: 'published', externalId: '900' });
  });
  assert.equal(log.counts.uploads, 1);
  assert.deepEqual(log.intervals.upload, { start: 0, ms: 15 });
  assert.deepEqual(log.intervals.create, { start: 15, ms: 5 });
  assert.notEqual(log.at.confirmed, null);
});
