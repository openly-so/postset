import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<Map<string, unknown>>();

export function withRequestCache<T>(run: () => T): T {
  if (storage.getStore()) return run();
  return storage.run(new Map(), run);
}

export function memoize<T>(key: string, load: () => Promise<T>): Promise<T> {
  const cache = storage.getStore();
  if (!cache) return load();
  if (cache.has(key)) return cache.get(key) as Promise<T>;
  const pending = load();
  cache.set(key, pending);
  return pending;
}

export function remember<T>(key: string, value: T) {
  storage.getStore()?.set(key, Promise.resolve(value));
}

export async function recall<T>(key: string): Promise<T | undefined> {
  const entry = storage.getStore()?.get(key);
  return entry === undefined ? undefined : await (entry as Promise<T>);
}

export function forget(key: string) {
  storage.getStore()?.delete(key);
}
