/**
 * Lightweight client-side SWR + LRU + in-flight deduplication cache.
 * Enables 0ms switching between dossiers, tabs, and hover/adjacent prefetching.
 */
interface CacheEntry<T> {
  data: T;
  ts: number;
}

const MAX_ENTRIES = 160;
const store = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();

function touchLru(key: string, entry: CacheEntry<unknown>) {
  store.delete(key);
  store.set(key, entry);
  if (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
}

export function getCached<T>(key: string, maxAgeMs = 5 * 60_000): T | undefined {
  const entry = store.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.ts > maxAgeMs) {
    store.delete(key);
    return undefined;
  }
  touchLru(key, entry);
  return entry.data as T;
}

export function isCacheFresh(key: string, staleTimeMs = 20_000): boolean {
  const entry = store.get(key);
  if (!entry) return false;
  return Date.now() - entry.ts <= staleTimeMs;
}

export function setCached<T>(key: string, data: T): void {
  touchLru(key, { data, ts: Date.now() });
}

export function fetchCached<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts: { force?: boolean; staleTimeMs?: number } = {},
): Promise<T> {
  const { force = false, staleTimeMs = 15_000 } = opts;
  if (!force && isCacheFresh(key, staleTimeMs)) {
    const hit = getCached<T>(key);
    if (hit !== undefined) return Promise.resolve(hit);
  }
  const existing = inflight.get(key);
  if (existing && !force) return existing as Promise<T>;

  const p = fetcher()
    .then((data) => {
      if (inflight.get(key) === p) setCached(key, data);
      return data;
    })
    .finally(() => {
      if (inflight.get(key) === p) inflight.delete(key);
    });

  inflight.set(key, p);
  return p;
}

export function prefetchCached<T>(
  key: string,
  fetcher: () => Promise<T>,
  staleTimeMs = 45_000,
): void {
  if (isCacheFresh(key, staleTimeMs) || inflight.has(key)) return;
  void fetchCached(key, fetcher, { staleTimeMs }).catch(() => undefined);
}

export function invalidateCache(prefix?: string): void {
  for (const cache of [store, inflight]) {
    for (const key of cache.keys()) {
      if (!prefix || key.startsWith(prefix)) cache.delete(key);
    }
  }
}
