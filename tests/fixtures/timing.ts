import { withDeliveryCache } from '../../packages/database/request-cache.ts';
import type { PublishTimingLog } from '../../packages/publishing/timing.ts';
import {
  finishPublishDestination, registerPublishDestination, runPublishTiming, setPublishComplete, setPublishResult,
  withPublishDestination, withPublishDestinationAccount,
} from '../../packages/publishing/timing.ts';

export type TestClock = { now: () => number; advance(ms: number): void };

export function testClock(start = 0): TestClock {
  let time = start;
  return { now: () => time, advance(ms: number) { time += ms; } };
}

type TimingOptions = {
  provider?: string;
  accountId?: string;
  media?: { mimeType: string; size: number }[];
  result?: string;
  reason?: string;
  complete?: boolean;
  clock?: TestClock;
  byAccount?: boolean;
};

export async function withTimedDestination<T>(options: TimingOptions, run: (clock: TestClock) => Promise<T> | T) {
  const clock = options.clock ?? testClock();
  const logs: PublishTimingLog[] = [];
  const jobId = 'job-1';
  const accountId = options.accountId ?? 'account-1';
  let value!: T;
  await runPublishTiming({ id: 'test-correlation', now: clock.now, emit: record => logs.push(record) }, () => withDeliveryCache(async () => {
    registerPublishDestination(jobId, { accountId, provider: options.provider ?? 'x', media: options.media ?? [] });
    const execute = () => run(clock);
    value = await (options.byAccount ? withPublishDestinationAccount(accountId, execute) : withPublishDestination(jobId, execute));
    setPublishResult(jobId, options.result ?? 'published', options.reason);
    setPublishComplete(jobId, options.complete ?? true);
    finishPublishDestination(jobId);
  }));
  return { value, log: logs[0], logs, clock };
}
