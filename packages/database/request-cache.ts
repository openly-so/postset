import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<Map<string, unknown>>();
const delivery = new AsyncLocalStorage<boolean>();

export function withRequestCache<T>(run: () => T): T {
  if (storage.getStore()) return run();
  return storage.run(new Map(), run);
}

export function withDeliveryCache<T>(run: () => T): T {
  return withRequestCache(() => delivery.run(true, run));
}

export function inDeliveryCache() {
  return delivery.getStore() === true;
}

export function clearRequestCache() {
  storage.getStore()?.clear();
}

function isTransaction(db: unknown) {
  return !!db && typeof db === 'object' && typeof (db as { rollback?: unknown }).rollback === 'function';
}

export function memoize<T>(key: string, load: () => Promise<T>, options?: { db?: unknown; inTransaction?: boolean }): Promise<T> {
  const cache = storage.getStore();
  if (!cache) return load();
  if (isTransaction(options?.db) && !options?.inTransaction) return load();
  if (cache.has(key)) return cache.get(key) as Promise<T>;
  const pending = load();
  cache.set(key, pending);
  return pending;
}

export function remember<T>(key: string, value: T) {
  storage.getStore()?.set(key, Promise.resolve(value));
}

export function lookup<T>(key: string): Promise<T> | undefined {
  return storage.getStore()?.get(key) as Promise<T> | undefined;
}

export async function recall<T>(key: string): Promise<T | undefined> {
  const entry = lookup<T>(key);
  return entry === undefined ? undefined : await entry;
}

export function forget(key: string) {
  storage.getStore()?.delete(key);
}
