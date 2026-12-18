import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';

export type TimingPhase = 'schedule' | 'claim' | 'enabled' | 'permission' | 'reserve' | 'finish' | 'bluesky restore lock';

export type TimingStep = { name: string; ms: number };

export type PhaseTiming = {
  phase: TimingPhase;
  startedAt: number;
  steps: TimingStep[];
  acquireMs: number;
  lockMs: number;
  finished: boolean;
};

export type ScheduleMark = { name: string; epochMs: number; ms: number };

export type ScheduleTiming = {
  publicationId: string;
  handlerStart: number;
  handlerEpoch: number;
  phase: PhaseTiming;
  marks: ScheduleMark[];
  emitted: boolean;
};

const phases = new AsyncLocalStorage<PhaseTiming>();
const schedules = new AsyncLocalStorage<ScheduleTiming>();
const scheduleContexts = new Map<string, ScheduleTiming>();
const leaseWaits = new AsyncLocalStorage<{ waited: number }>();
const wrappedClients = new WeakSet<object>();

const roundMs = (value: number) => Math.round(value * 10) / 10;

function sqlLabel(text: string) {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized ? normalized.slice(0, 40) : 'query';
}

function isLockStatement(text: string) {
  const normalized = text.toLowerCase();
  return normalized.includes('for update') || normalized.includes('pg_advisory');
}

export function createPhase(phase: TimingPhase): PhaseTiming {
  return { phase, startedAt: performance.now(), steps: [], acquireMs: 0, lockMs: 0, finished: false };
}

export function withPhase<T>(phase: PhaseTiming, run: () => T): T {
  return phases.run(phase, run);
}

export function currentPhase() {
  return phases.getStore();
}

export function finishPhase(phase: PhaseTiming) {
  if (phase.finished) return;
  phase.finished = true;
  console.log('Postset db timing', {
    phase: phase.phase,
    count: phase.steps.length,
    steps: phase.steps,
    acquireMs: roundMs(phase.acquireMs),
    lockMs: roundMs(phase.lockMs),
    totalMs: roundMs(performance.now() - phase.startedAt),
  });
}

export async function runPhase<T>(phase: TimingPhase, run: () => Promise<T>): Promise<T> {
  const collector = createPhase(phase);
  try {
    return await withPhase(collector, run);
  } finally {
    finishPhase(collector);
  }
}

export function startScheduleTiming(publicationId: string, initialMark = 'handlerStart'): ScheduleTiming {
  const now = performance.now();
  const context: ScheduleTiming = {
    publicationId, handlerStart: now, handlerEpoch: Date.now(),
    phase: createPhase('schedule'), marks: [], emitted: false,
  };
  scheduleContexts.set(publicationId, context);
  markSchedule(context, initialMark);
  return context;
}

export function currentScheduleTiming() {
  return schedules.getStore();
}

export function getScheduleTiming(publicationId: string) {
  return scheduleContexts.get(publicationId);
}

export function withScheduleTiming<T>(context: ScheduleTiming, run: () => T): T {
  return schedules.run(context, () => withPhase(context.phase, run));
}

export function markSchedule(context: ScheduleTiming, name: string) {
  context.marks.push({
    name, epochMs: Date.now(),
    ms: roundMs(performance.now() - context.handlerStart),
  });
}

export function finalizeScheduleTiming(context: ScheduleTiming) {
  if (context.emitted) return;
  context.emitted = true;
  finishPhase(context.phase);
  scheduleContexts.delete(context.publicationId);
  console.log('Postset schedule timing', {
    publicationId: context.publicationId,
    startedAt: context.handlerEpoch,
    marks: context.marks,
    phase: context.phase.phase,
    count: context.phase.steps.length,
    steps: context.phase.steps,
    acquireMs: roundMs(context.phase.acquireMs),
    lockMs: roundMs(context.phase.lockMs),
  });
}

function recordQuery(phase: PhaseTiming | undefined, text: string, startedAt: number, acquiredAt: number | undefined) {
  if (!phase || phase.finished) return;
  const endedAt = performance.now();
  const acquire = acquiredAt === undefined ? 0 : Math.max(0, acquiredAt - startedAt);
  const total = Math.max(0, endedAt - startedAt);
  const ms = Math.max(0, total - acquire);
  phase.acquireMs += acquire;
  phase.steps.push({ name: sqlLabel(text), ms: roundMs(ms) });
  if (isLockStatement(text)) phase.lockMs += ms;
}

type QueryLike = {
  connection?: unknown;
  then: (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => PromiseLike<unknown>;
  cancel?: unknown;
  signal?: unknown;
};

function instrumentQuery(query: unknown, text: string, phase: PhaseTiming | undefined) {
  const target = query as QueryLike;
  const startedAt = performance.now();
  let acquiredAt: number | undefined;
  try {
    let connection = target.connection;
    Object.defineProperty(target, 'connection', {
      configurable: true, enumerable: true,
      get() { return connection; },
      set(value: unknown) {
        connection = value;
        if (value && acquiredAt === undefined) acquiredAt = performance.now();
      },
    });
  } catch {
    // Timing still records total query duration if the driver property cannot be intercepted.
  }
  let recorded = false;
  const record = () => {
    if (recorded) return;
    recorded = true;
    recordQuery(phase, text, startedAt, acquiredAt);
  };
  const originalThen = target.then.bind(target);
  target.then = (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => originalThen(
    (value: unknown) => { record(); return onFulfilled ? onFulfilled(value) : value; },
    (error: unknown) => { record(); if (onRejected) return onRejected(error); throw error; },
  );
  return query;
}

type DriverClient = {
  unsafe: (...args: unknown[]) => unknown;
  begin: (...args: unknown[]) => unknown;
  savepoint?: (...args: unknown[]) => unknown;
};

type TransactionPromise = Promise<unknown> & {
  cancel?: (...args: unknown[]) => unknown;
  signal?: (...args: unknown[]) => unknown;
};

function wrapClient(client: DriverClient) {
  if (wrappedClients.has(client)) return;
  wrappedClients.add(client);
  const originalUnsafe = client.unsafe.bind(client);
  client.unsafe = (...args: unknown[]) => {
    const phase = currentPhase();
    const text = typeof args[0] === 'string' ? args[0] : '';
    const typed = (client as { typed?: (value: unknown, type: number) => unknown }).typed;
    if (typed && args.length >= 2 && Array.isArray(args[1])) {
      const params = args[1].map(value => {
        if (value && typeof value === 'object' && 'type' in value && 'value' in value) return value;
        return typed(value, 705);
      });
      args = [args[0], params, ...args.slice(2)];
    }
    const query = originalUnsafe(...args);
    return instrumentQuery(query, text, phase);
  };
  const originalBegin = client.begin.bind(client);
  client.begin = (...args: unknown[]) => {
    const mode = typeof args[0] === 'string' ? args[0] : '';
    const run = (typeof args[0] === 'function' ? args[0] : args[1]) as (scoped: DriverClient) => unknown;
    const phase = currentPhase();
    const startedAt = performance.now();
    const lease = { waited: 0 };
    let callbackStartedAt: number | undefined;
    let callbackEndedAt: number | undefined;
    const transaction = leaseWaits.run(lease, () => originalBegin(mode, async (scoped: DriverClient) => {
      callbackStartedAt = performance.now();
      const waited = Math.max(0, lease.waited);
      if (phase && !phase.finished) {
        phase.acquireMs += waited;
        phase.steps.push({ name: 'begin', ms: roundMs(Math.max(0, callbackStartedAt - startedAt - waited)) });
      }
      wrapClient(scoped);
      try {
        const result = phase ? phases.run(phase, () => run(scoped)) : run(scoped);
        const value = await result;
        callbackEndedAt = performance.now();
        return value;
      } catch (error) {
        callbackEndedAt = performance.now();
        throw error;
      }
    })) as TransactionPromise;
    const finish = (name: 'commit' | 'rollback') => {
      if (!phase || phase.finished) return;
      const endedAt = performance.now();
      if (callbackStartedAt === undefined) {
        phase.steps.push({ name: 'begin', ms: roundMs(Math.max(0, endedAt - startedAt)) });
      } else {
        phase.steps.push({ name, ms: roundMs(callbackEndedAt === undefined ? 0 : Math.max(0, endedAt - callbackEndedAt)) });
      }
    };
    const result = transaction.then(
      (value: unknown) => { finish('commit'); return value; },
      (error: unknown) => { finish('rollback'); throw error; },
    ) as TransactionPromise;
    if (typeof transaction.cancel === 'function') result.cancel = transaction.cancel.bind(transaction);
    if (typeof transaction.signal === 'function') result.signal = transaction.signal.bind(transaction);
    return result;
  };
}

export function instrumentPostgres(client: unknown) {
  if (!client || (typeof client !== 'object' && typeof client !== 'function')) return;
  wrapClient(client as DriverClient);
}

subscribe('postgres:pool', (message: unknown) => {
  const event = message as { event?: string; waited?: number };
  if (event?.event !== 'lease' || !event.waited) return;
  const holder = leaseWaits.getStore();
  if (holder) holder.waited += event.waited;
});
