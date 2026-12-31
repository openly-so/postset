import { AsyncLocalStorage } from 'node:async_hooks';

export type PublishNetwork = 'x' | 'bluesky' | 'other';
export type PublishStage = 'validation' | 'write' | 'wait' | 'fanout' | 'claim' | 'access' | 'credential' | 'preparation' | 'reservation' | 'send' | 'persistence';
export type PublishIntervalName = 'preload' | 'read' | 'upload' | 'reuseWait' | 'create';
export type PublishMarkName = 'ack' | 'txDone' | 'confirmed' | 'close';
export type PublishSize = { group: 'none' | 'small' | 'medium' | 'large'; format: 'none' | 'jpeg' | 'png' | 'webp' | 'video' | 'mixed' | 'other' };
export type PublishTimingSpan = { start: number; ms: number };

export type PublishTimingLog = {
  id: string;
  network: PublishNetwork;
  size: PublishSize;
  result: string;
  reason?: string;
  complete: boolean;
  missing: string[];
  counts: { images: number; uploads: number };
  at: { ack: number | null; confirmed: number | null; txDone: number | null; close: number | null };
  stages: Record<PublishStage, PublishTimingSpan | null>;
  intervals: Record<PublishIntervalName, PublishTimingSpan | null>;
};

export type PublishTimingOptions = {
  enabled?: boolean;
  id?: string;
  now?: () => number;
  emit?: (record: PublishTimingLog) => void;
};

export type PublishTimingContext = {
  id: string;
  start: number;
  now: () => number;
  emit: (record: PublishTimingLog) => void;
  destinations: Map<string, Destination>;
  ack?: number;
};

type Interval = { start: number; end: number };
type Destination = {
  jobId: string;
  accountId?: string;
  network: PublishNetwork;
  size: PublishSize;
  images: number;
  stages: Partial<Record<PublishStage, Interval[]>>;
  intervals: Partial<Record<PublishIntervalName, Interval[]>>;
  marks: Partial<Record<PublishMarkName, number>>;
  writeEnd?: number;
  uploads: number;
  result: string;
  reason?: string;
  complete: boolean;
  emitted: boolean;
};

const stages: PublishStage[] = ['validation', 'write', 'wait', 'fanout', 'claim', 'access', 'credential', 'preparation', 'reservation', 'send', 'persistence'];
const intervals: PublishIntervalName[] = ['preload', 'read', 'upload', 'reuseWait', 'create'];
const marks: PublishMarkName[] = ['ack', 'confirmed', 'txDone', 'close'];
const allowedResults: Record<string, true> = {
  published: true, failed: true, retry: true, outcome_unknown: true, queued: true, skipped: true, error: true, not_dispatched: true, unknown: true,
};

const requestTiming = new AsyncLocalStorage<PublishTimingContext>();
const destinationTiming = new AsyncLocalStorage<Destination>();

export function publishTimingEnabled(env: Record<string, unknown>) {
  const flag = String(env.POSTSET_PUBLISH_TIMING ?? '').toLowerCase();
  if (['off', '0', 'false', 'disabled'].includes(flag)) return false;
  if (['on', '1', 'true', 'enabled'].includes(flag)) return true;
  return env.POSTSET_MODE === 'cloud';
}

export function createPublishTiming(options: PublishTimingOptions = {}): PublishTimingContext | undefined {
  if (options.enabled === false) return undefined;
  try {
    const now = options.now ?? (() => performance.now());
    return {
      id: options.id ?? crypto.randomUUID(), start: now(), now,
      emit: options.emit ?? (record => console.log('Postset publish timing', record)),
      destinations: new Map(),
    };
  } catch {
    return undefined;
  }
}

export function withPublishTiming<T>(timing: PublishTimingContext | undefined, run: () => T): T {
  return timing ? requestTiming.run(timing, run) : run();
}

export function runPublishTiming<T>(options: PublishTimingOptions, run: () => T): T {
  return withPublishTiming(createPublishTiming(options), run);
}

function networkOf(provider: string): PublishNetwork {
  return provider === 'x' || provider === 'bluesky' ? provider : 'other';
}

function formatOf(mimeType: string) {
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return 'jpeg';
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType.startsWith('video/')) return 'video';
  return 'other';
}

function sizeOf(media: { mimeType: string; size: number }[]) {
  const images = media.length;
  const total = media.reduce((sum, item) => sum + (Number.isFinite(item.size) && item.size > 0 ? item.size : 0), 0);
  const group: PublishSize['group'] = images === 0 ? 'none' : total <= 1_000_000 ? 'small' : total <= 5_000_000 ? 'medium' : 'large';
  const formats = new Set(media.map(item => formatOf(item.mimeType)));
  const format: PublishSize['format'] = images === 0 ? 'none' : formats.size > 1 ? 'mixed' : [...formats][0] as PublishSize['format'];
  return { size: { group, format }, images };
}

function addInterval<T extends string>(target: Partial<Record<T, Interval[]>>, name: T, start: number, end: number) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
  const list = target[name] ?? (target[name] = []);
  list.push({ start, end });
}

function unionSpan(list: Interval[] | undefined): PublishTimingSpan | null {
  if (!list?.length) return null;
  const sorted = [...list].sort((a, b) => a.start - b.start);
  let total = 0;
  let start = sorted[0].start;
  let end = sorted[0].end;
  for (let index = 1; index < sorted.length; index++) {
    const next = sorted[index];
    if (next.start <= end) {
      if (next.end > end) end = next.end;
    } else {
      total += end - start;
      start = next.start;
      end = next.end;
    }
  }
  return { start: sorted[0].start, ms: total + (end - start) };
}

function currentContext() {
  return requestTiming.getStore();
}

function relativeNow(context: PublishTimingContext) {
  return context.now() - context.start;
}

export function registerPublishDestination(jobId: string, meta: { accountId?: string; provider: string; media: { mimeType: string; size: number }[] },
  initial?: Partial<Record<PublishStage, [number | undefined, number | undefined]>>) {
  try {
    const context = currentContext();
    if (!context || context.destinations.has(jobId)) return;
    const { size, images } = sizeOf(meta.media);
    const destination: Destination = {
      jobId, accountId: meta.accountId, network: networkOf(meta.provider), size, images,
      stages: {}, intervals: {}, marks: {}, uploads: 0, result: 'unknown', complete: false, emitted: false,
    };
    if (initial) {
      for (const [name, span] of Object.entries(initial)) {
        if (span) addInterval(destination.stages, name as PublishStage, span[0] ?? NaN, span[1] ?? NaN);
      }
      const writeEnd = initial.write?.[1];
      if (writeEnd !== undefined && Number.isFinite(writeEnd)) destination.writeEnd = writeEnd;
    }
    context.destinations.set(jobId, destination);
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}

export function withPublishDestination<T>(jobId: string, run: () => T): T {
  let destination: Destination | undefined;
  try {
    destination = currentContext()?.destinations.get(jobId);
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
  return destination ? destinationTiming.run(destination, run) : run();
}

export function withPublishDestinationAccount<T>(accountId: string, run: () => T): T {
  let destination: Destination | undefined;
  try {
    const context = currentContext();
    if (context) {
      for (const item of context.destinations.values()) {
        if (item.accountId === accountId && !item.emitted) { destination = item; break; }
      }
    }
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
  return destination ? destinationTiming.run(destination, run) : run();
}

export function publishTimingTime(): number | undefined {
  try {
    const context = currentContext();
    return context ? relativeNow(context) : undefined;
  } catch {
    return undefined;
  }
}

export function recordPublishWait(jobId: string, claimStart: number | undefined) {
  try {
    if (claimStart === undefined) return;
    const destination = currentContext()?.destinations.get(jobId);
    if (!destination || destination.writeEnd === undefined) return;
    addInterval(destination.stages, 'wait', destination.writeEnd, claimStart);
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}

export function recordPublishStage(jobId: string, stage: PublishStage, start: number | undefined, end: number | undefined) {
  try {
    if (start === undefined || end === undefined) return;
    const destination = currentContext()?.destinations.get(jobId);
    if (destination) addInterval(destination.stages, stage, start, end);
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}

export async function measurePublishStage<T>(jobId: string, stage: PublishStage, run: () => Promise<T>): Promise<T> {
  let context: PublishTimingContext | undefined;
  let destination: Destination | undefined;
  let start: number | undefined;
  try {
    context = currentContext();
    destination = context?.destinations.get(jobId);
    start = context ? relativeNow(context) : undefined;
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
  try {
    return await run();
  } finally {
    try {
      if (context && destination && start !== undefined) addInterval(destination.stages, stage, start, relativeNow(context));
    } catch {
      // Measurement is best-effort and must never affect publishing.
    }
  }
}

export async function measurePublishInterval<T>(name: PublishIntervalName, run: () => Promise<T>): Promise<T> {
  let context: PublishTimingContext | undefined;
  let destination: Destination | undefined;
  let start: number | undefined;
  try {
    context = currentContext();
    destination = destinationTiming.getStore();
    start = context ? relativeNow(context) : undefined;
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
  try {
    return await run();
  } finally {
    try {
      if (context && destination && start !== undefined) addInterval(destination.intervals, name, start, relativeNow(context));
    } catch {
      // Measurement is best-effort and must never affect publishing.
    }
  }
}


export function countPublishUpload() {
  try {
    const destination = destinationTiming.getStore();
    if (destination) destination.uploads++;
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}

function mark(jobId: string | undefined, name: PublishMarkName) {
  try {
    const context = currentContext();
    if (!context) return;
    const destination = jobId ? context.destinations.get(jobId) : destinationTiming.getStore();
    if (destination && destination.marks[name] === undefined) destination.marks[name] = relativeNow(context);
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}

export function markPublishAck() {
  try {
    const context = currentContext();
    if (context && context.ack === undefined) context.ack = relativeNow(context);
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}

export function markPublishConfirmed(jobId?: string) {
  mark(jobId, 'confirmed');
}

export function markPublishTxDone(jobId?: string) {
  mark(jobId, 'txDone');
}

export function setPublishResult(jobId: string, result: string, reason?: string) {
  try {
    const destination = currentContext()?.destinations.get(jobId);
    if (!destination) return;
    destination.result = allowedResults[result] ? result : 'unknown';
    if (reason && /^[a-z0-9_]{1,40}$/.test(reason)) destination.reason = reason;
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}

export function setPublishComplete(jobId: string, complete: boolean) {
  try {
    const destination = currentContext()?.destinations.get(jobId);
    if (destination) destination.complete = complete;
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}

function emitDestination(context: PublishTimingContext, destination: Destination) {
  if (destination.emitted) return;
  destination.emitted = true;
  try {
    const stageSpans = {} as Record<PublishStage, PublishTimingSpan | null>;
    for (const name of stages) stageSpans[name] = unionSpan(destination.stages[name]);
    const intervalSpans = {} as Record<PublishIntervalName, PublishTimingSpan | null>;
    for (const name of intervals) intervalSpans[name] = unionSpan(destination.intervals[name]);
    const at = {
      ack: context.ack ?? null,
      confirmed: destination.marks.confirmed ?? null,
      txDone: destination.marks.txDone ?? null,
      close: destination.marks.close ?? null,
    };
    const missing: string[] = [];
    for (const name of stages) if (stageSpans[name] === null) missing.push(name);
    for (const name of marks) if (at[name] === null) missing.push(name);
    const record: PublishTimingLog = {
      id: context.id, network: destination.network, size: destination.size, result: destination.result,
      ...(destination.reason ? { reason: destination.reason } : {}),
      complete: destination.complete, missing,
      counts: { images: destination.images, uploads: destination.uploads },
      at, stages: stageSpans, intervals: intervalSpans,
    };
    context.emit(record);
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}

export function finishPublishDestination(jobId: string, result?: string, reason?: string) {
  try {
    const context = currentContext();
    if (!context) return;
    const destination = context.destinations.get(jobId);
    if (!destination || destination.emitted) return;
    if (result !== undefined) setPublishResult(jobId, result, reason);
    if (destination.marks.close === undefined) destination.marks.close = relativeNow(context);
    emitDestination(context, destination);
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}

export function finishPendingPublishDestinations(result: string) {
  try {
    const context = currentContext();
    if (!context) return;
    for (const [jobId, destination] of context.destinations) {
      if (destination.emitted) continue;
      if (destination.result === 'unknown') setPublishResult(jobId, result);
      destination.complete = false;
      if (destination.marks.close === undefined) destination.marks.close = relativeNow(context);
      emitDestination(context, destination);
    }
  } catch {
    // Measurement is best-effort and must never affect publishing.
  }
}
