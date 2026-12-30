import assert from 'node:assert/strict';
import test from 'node:test';
import { outsideRect } from '../apps/web/views/modal-dismiss.ts';
import { deliversDirectly } from '../packages/publishing/worker.ts';
import {
  finishPublishDestination, markPublishAck, registerPublishDestination, runPublishTiming, setPublishComplete,
  setPublishResult, type PublishTimingLog,
} from '../packages/publishing/timing.ts';
import { deferred } from './fixtures/x.ts';

const now = new Date('2026-12-18T12:00:00Z');

test('only fresh jobs without video are delivered directly', () => {
  assert.equal(deliversDirectly({ createdAt: new Date(now.getTime() - 1000), hasVideo: false }, now), true);
  assert.equal(deliversDirectly({ createdAt: new Date(now.getTime() - 15000), hasVideo: false }, now), true);
  assert.equal(deliversDirectly({ createdAt: new Date(now.getTime() - 1000), hasVideo: true }, now), false);
  assert.equal(deliversDirectly({ createdAt: new Date(now.getTime() - 16000), hasVideo: false }, now), false);
});

test('a point is outside only when it is beyond an edge of the dialog', () => {
  const rect = { left: 100, right: 300, top: 50, bottom: 250 };
  assert.equal(outsideRect(rect, 200, 150), false);
  for (const [x, y] of [[100, 150], [300, 150], [200, 50], [200, 250], [100, 50], [300, 250]]) assert.equal(outsideRect(rect, x, y), false);
  assert.equal(outsideRect(rect, 99, 150), true);
  assert.equal(outsideRect(rect, 301, 150), true);
  assert.equal(outsideRect(rect, 200, 49), true);
  assert.equal(outsideRect(rect, 200, 251), true);
});

test('request memoization deduplicates within one scope and does not leak across scopes', async () => {
  const { withRequestCache, memoize, remember, recall } = await import('../packages/database/request-cache.ts');
  let loads = 0;
  const load = () => { loads++; return new Promise<number>(resolve => setTimeout(() => resolve(loads), 5)); };
  const [a, b] = await withRequestCache(async () => {
    remember('remembered', { ok: true });
    return Promise.all([memoize('key', load), memoize('key', load)]);
  });
  assert.equal(a, 1);
  assert.equal(b, 1);
  assert.equal(loads, 1);
  assert.equal(await withRequestCache(() => memoize('key', load)), 2);
  assert.deepEqual(await withRequestCache(() => recall('remembered')), undefined);
  assert.deepEqual(await withRequestCache(async () => { remember('remembered', { ok: true }); return recall('remembered'); }), { ok: true });
});

test('publish timing records the acknowledgement before background work closes', async () => {
  const logs: PublishTimingLog[] = [];
  let time = 100;
  const gate = deferred();
  const work = deferred();
  const run = runPublishTiming({ id: 'ack', now: () => time, emit: record => logs.push(record) }, async () => {
    registerPublishDestination('job', { accountId: 'account', provider: 'x', media: [] });
    time += 4;
    markPublishAck();
    const pending = (async () => {
      work.resolve(undefined);
      await gate.promise;
      time += 6;
      setPublishResult('job', 'published');
      setPublishComplete('job', true);
      finishPublishDestination('job');
    })();
    await work.promise;
    assert.equal(logs.length, 0);
    gate.resolve(undefined);
    await pending;
  });
  await run;
  assert.equal(logs.length, 1);
  assert.equal(logs[0].at.ack, 4);
  assert.equal(logs[0].at.close, 10);
});

test('rate-limit consumption rejects more than four buckets', async () => {
  const { consumeRateLimits } = await import('../packages/database/rate-limits.ts');
  await assert.rejects(consumeRateLimits({} as never, [
    { key: 'a', limit: 1 }, { key: 'b', limit: 1 }, { key: 'c', limit: 1 }, { key: 'd', limit: 1 }, { key: 'e', limit: 1 },
  ], 60), /at most 4 buckets/);
});
