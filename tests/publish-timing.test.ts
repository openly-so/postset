import assert from 'node:assert/strict';
import test from 'node:test';
import {
  finishPendingPublishDestinations, finishPublishDestination, markPublishAck, markPublishConfirmed, markPublishTxDone,
  measurePublishInterval, measurePublishStage, publishTimingEnabled, publishTimingTime, recordPublishStage, recordPublishWait,
  registerPublishDestination, runPublishTiming, setPublishComplete, setPublishResult, withPublishDestination,
  withPublishDestinationAccount, type PublishTimingLog,
} from '../packages/publishing/timing.ts';
import { deferred } from './fixtures/x.ts';
import { testClock } from './fixtures/timing.ts';

test('publish timing is a no-op when disabled', async () => {
  const logs: PublishTimingLog[] = [];
  const clock = testClock();
  await runPublishTiming({ enabled: false, now: clock.now, emit: record => logs.push(record) }, async () => {
    registerPublishDestination('job', { accountId: 'acct', provider: 'x', media: [] });
    assert.equal(publishTimingTime(), undefined);
    assert.equal(await measurePublishStage('job', 'access', async () => { clock.advance(5); return 'ok'; }), 'ok');
    finishPublishDestination('job');
  });
  assert.deepEqual(logs, []);
});

test('controlled clock records relative stages, separate marks, and parallel upload union', async () => {
  const logs: PublishTimingLog[] = [];
  const clock = testClock();
  await runPublishTiming({ id: 'corr-1', now: clock.now, emit: record => logs.push(record) }, async () => {
    const validationStart = publishTimingTime()!;
    clock.advance(3);
    const validationEnd = publishTimingTime()!;
    clock.advance(4);
    const writeEnd = publishTimingTime()!;
    registerPublishDestination('job-1', { accountId: 'acct', provider: 'x', media: [{ mimeType: 'image/jpeg', size: 1000 }] },
      { validation: [validationStart, validationEnd], write: [validationEnd, writeEnd] });
    clock.advance(5);
    markPublishAck();
    assert.equal(logs.length, 0);
    await withPublishDestination('job-1', async () => {
      await measurePublishInterval('preload', async () => { clock.advance(2); });
      const gate = deferred();
      const first = measurePublishInterval('upload', () => gate.promise);
      clock.advance(50);
      const second = measurePublishInterval('upload', async () => { clock.advance(50); });
      await second;
      clock.advance(50);
      gate.resolve(undefined);
      await first;
      await measurePublishStage('job-1', 'send', async () => { clock.advance(10); });
      markPublishConfirmed();
      clock.advance(2);
      markPublishTxDone();
    });
    assert.equal(logs.length, 0);
    setPublishResult('job-1', 'published');
    setPublishComplete('job-1', true);
    clock.advance(1);
    finishPublishDestination('job-1');
  });
  assert.equal(logs.length, 1);
  const record = logs[0];
  assert.equal(record.id, 'corr-1');
  assert.equal(record.network, 'x');
  assert.deepEqual(record.size, { group: 'small', format: 'jpeg' });
  assert.equal(record.result, 'published');
  assert.equal(record.complete, true);
  assert.equal(record.counts.images, 1);
  assert.equal(record.counts.uploads, 0);
  assert.deepEqual(record.at, { ack: 12, confirmed: 174, txDone: 176, close: 177 });
  assert.deepEqual(record.stages.validation, { start: 0, ms: 3 });
  assert.deepEqual(record.stages.write, { start: 3, ms: 4 });
  assert.deepEqual(record.stages.send, { start: 164, ms: 10 });
  assert.deepEqual(record.intervals.preload, { start: 12, ms: 2 });
  assert.deepEqual(record.intervals.upload, { start: 14, ms: 150 });
  assert.equal('convert' in record.intervals, false);
  assert.equal(record.missing.includes('wait'), true);
  assert.equal(record.missing.includes('fanout'), true);
  assert.equal(record.missing.includes('confirmed'), false);
  assert.equal(record.missing.includes('ack'), false);
});

test('concurrent requests keep separate timing contexts', async () => {
  const logs: PublishTimingLog[] = [];
  const a = testClock();
  const b = testClock();
  const interleave = deferred();
  await Promise.all([
    runPublishTiming({ id: 'req-a', now: a.now, emit: record => logs.push(record) }, async () => {
      registerPublishDestination('job-a', { accountId: 'acct-a', provider: 'x', media: [] });
      a.advance(5);
      await interleave.promise;
      a.advance(5);
      await measurePublishStage('job-a', 'access', async () => { a.advance(10); });
      setPublishResult('job-a', 'published');
      setPublishComplete('job-a', true);
      finishPublishDestination('job-a');
    }),
    runPublishTiming({ id: 'req-b', now: b.now, emit: record => logs.push(record) }, async () => {
      registerPublishDestination('job-b', { accountId: 'acct-b', provider: 'bluesky', media: [] });
      b.advance(20);
      await measurePublishStage('job-b', 'access', async () => { b.advance(30); });
      setPublishResult('job-b', 'failed', 'provider_rejected');
      setPublishComplete('job-b', true);
      finishPublishDestination('job-b');
      interleave.resolve(undefined);
    }),
  ]);
  assert.equal(logs.length, 2);
  const recordA = logs.find(record => record.id === 'req-a')!;
  const recordB = logs.find(record => record.id === 'req-b')!;
  assert.equal(recordA.network, 'x');
  assert.deepEqual(recordA.stages.access, { start: 10, ms: 10 });
  assert.equal(recordA.at.close, 20);
  assert.equal(recordB.network, 'bluesky');
  assert.deepEqual(recordB.stages.access, { start: 20, ms: 30 });
  assert.equal(recordB.at.close, 50);
  assert.equal(recordB.reason, 'provider_rejected');
});

test('unobserved stages stay null and queued work is incomplete', async () => {
  const logs: PublishTimingLog[] = [];
  const clock = testClock();
  await runPublishTiming({ id: 'req-q', now: clock.now, emit: record => logs.push(record) }, () => {
    registerPublishDestination('job-q', { accountId: 'acct', provider: 'x', media: [] }, { validation: [0, 0] });
    finishPendingPublishDestinations('queued');
  });
  assert.equal(logs.length, 1);
  const record = logs[0];
  assert.equal(record.complete, false);
  assert.equal(record.result, 'queued');
  assert.deepEqual(record.stages.validation, { start: 0, ms: 0 });
  assert.equal(record.stages.wait, null);
  assert.equal(record.stages.send, null);
  assert.equal(record.at.confirmed, null);
  assert.ok(record.missing.includes('wait'));
  assert.ok(record.missing.includes('send'));
  assert.ok(record.missing.includes('confirmed'));
});

test('destination context never runs work twice when it throws synchronously', () => {
  const logs: PublishTimingLog[] = [];
  let calls = 0;
  runPublishTiming({ id: 'throw', emit: record => logs.push(record) }, () => {
    registerPublishDestination('job', { accountId: 'acct', provider: 'x', media: [] });
    assert.throws(() => withPublishDestination('job', () => { calls++; throw new Error('work failed'); }), /work failed/);
    assert.throws(() => withPublishDestinationAccount('acct', () => { calls++; throw new Error('work failed'); }), /work failed/);
  });
  assert.equal(calls, 2);
  assert.equal(logs.length, 0);
});

test('measurement failures never break the measured work', async () => {
  const clock = testClock();
  await runPublishTiming({ now: clock.now, emit: () => { throw new Error('sink down'); } }, async () => {
    registerPublishDestination('job', { accountId: 'acct', provider: 'x', media: [] });
    const value = await measurePublishStage('job', 'send', async () => { clock.advance(1); return 'published'; });
    assert.equal(value, 'published');
    assert.doesNotThrow(() => finishPublishDestination('job'));
    assert.doesNotThrow(() => finishPendingPublishDestinations('queued'));
  });
});

test('emitted records exclude identifiers and group media sizes categorically', async () => {
  const logs: PublishTimingLog[] = [];
  const clock = testClock();
  await runPublishTiming({ id: 'random-corr', now: clock.now, emit: record => logs.push(record) }, () => {
    registerPublishDestination('job-secret-id', { accountId: 'account-secret', provider: 'x', media: [{ mimeType: 'image/png', size: 2_000_000 }] });
    setPublishResult('job-secret-id', 'published');
    setPublishComplete('job-secret-id', true);
    finishPublishDestination('job-secret-id');
  });
  const json = JSON.stringify(logs);
  assert.equal(json.includes('job-secret-id'), false);
  assert.equal(json.includes('account-secret'), false);
  assert.deepEqual(logs[0].size, { group: 'medium', format: 'png' });
  assert.equal(logs[0].counts.images, 1);
});

test('account destination context routes adapter intervals to the matching destination', async () => {
  const logs: PublishTimingLog[] = [];
  const clock = testClock();
  await runPublishTiming({ id: 'req-route', now: clock.now, emit: record => logs.push(record) }, async () => {
    registerPublishDestination('job-x', { accountId: 'acct-x', provider: 'x', media: [] });
    registerPublishDestination('job-b', { accountId: 'acct-b', provider: 'bluesky', media: [] });
    await withPublishDestinationAccount('acct-b', () => measurePublishInterval('upload', async () => { clock.advance(7); }));
    finishPendingPublishDestinations('queued');
  });
  const recordX = logs.find(record => record.network === 'x')!;
  const recordB = logs.find(record => record.network === 'bluesky')!;
  assert.equal(recordX.intervals.upload, null);
  assert.deepEqual(recordB.intervals.upload, { start: 0, ms: 7 });
});

test('two destinations keep independent spans and overlapping intervals use the union start and duration', async () => {
  const logs: PublishTimingLog[] = [];
  const clock = testClock();
  await runPublishTiming({ id: 'two', now: clock.now, emit: record => logs.push(record) }, () => {
    registerPublishDestination('job-a', { accountId: 'acct-a', provider: 'x', media: [] }, { validation: [0, 2], write: [2, 5] });
    registerPublishDestination('job-b', { accountId: 'acct-b', provider: 'bluesky', media: [] }, { validation: [0, 1], write: [1, 3] });
    recordPublishStage('job-a', 'send', 10, 20);
    recordPublishStage('job-a', 'send', 15, 30);
    recordPublishWait('job-a', 7);
    recordPublishStage('job-b', 'send', 4, 9);
    recordPublishWait('job-b', 6);
    finishPendingPublishDestinations('queued');
  });
  const recordA = logs.find(record => record.network === 'x')!;
  const recordB = logs.find(record => record.network === 'bluesky')!;
  assert.deepEqual(recordA.stages.send, { start: 10, ms: 20 });
  assert.deepEqual(recordA.stages.wait, { start: 5, ms: 2 });
  assert.deepEqual(recordB.stages.send, { start: 4, ms: 5 });
  assert.deepEqual(recordB.stages.wait, { start: 3, ms: 3 });
});

test('wait is null when either write end or claim start is missing', async () => {
  const logs: PublishTimingLog[] = [];
  const clock = testClock();
  await runPublishTiming({ id: 'wait-missing', now: clock.now, emit: record => logs.push(record) }, () => {
    registerPublishDestination('job-no-write', { accountId: 'acct-a', provider: 'x', media: [] });
    recordPublishWait('job-no-write', 5);
    registerPublishDestination('job-no-claim', { accountId: 'acct-b', provider: 'bluesky', media: [] }, { write: [0, 2] });
    recordPublishWait('job-no-claim', undefined);
    finishPendingPublishDestinations('queued');
  });
  assert.equal(logs.length, 2);
  for (const record of logs) assert.equal(record.stages.wait, null);
});

test('publish timing defaults on for cloud and can be disabled', () => {
  assert.equal(publishTimingEnabled({ POSTSET_MODE: 'cloud' }), true);
  assert.equal(publishTimingEnabled({ POSTSET_MODE: 'cloud', POSTSET_PUBLISH_TIMING: 'off' }), false);
  assert.equal(publishTimingEnabled({ POSTSET_MODE: 'self-hosted' }), false);
  assert.equal(publishTimingEnabled({ POSTSET_MODE: 'self-hosted', POSTSET_PUBLISH_TIMING: 'on' }), true);
});
