// Bounded LRU bookkeeping for the localStorage response caches used by the
// usage/trend hooks. Cache keys embed from/to/tz/device, so every period or
// device switch mints a new key; without an index they accumulate forever in
// long-lived installs (native WebViews). The index stores keys most-recent
// first; entries past the cap are evicted on each touch.
const DISPOSABLE_CACHE_PREFIXES = [
  "tokentracker.usage.",
  "tokentracker.modelBreakdown.",
  "tokentracker.trend.",
  "tokentracker.heatmap.",
];
const DISPOSABLE_CACHE_INDEX_KEYS = new Set([
  "tokentracker.usage-cache-index",
  "tokentracker.modelBreakdown-cache-index",
  "tokentracker.trend-cache-index",
  "tokentracker.heatmap-cache-index",
]);

// Reclaim space occupied by regenerable dashboard response caches (including
// legacy unindexed keys written before LRU caps existed) without touching user
// preferences, layout state, or dismissal flags.
export function evictDisposableDashboardCaches(
  storage: Pick<Storage, "length" | "key" | "removeItem"> | null | undefined,
): number {
  if (
    !storage ||
    typeof storage.length !== "number" ||
    typeof storage.key !== "function" ||
    typeof storage.removeItem !== "function"
  ) {
    return 0;
  }
  const keysToRemove: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (
      key &&
      (DISPOSABLE_CACHE_INDEX_KEYS.has(key) ||
        DISPOSABLE_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix)))
    ) {
      keysToRemove.push(key);
    }
  }
  for (const key of keysToRemove) {
    storage.removeItem(key);
  }
  return keysToRemove.length;
}

export function touchLocalStorageCacheKey(
  indexKey: string,
  storageKey: string,
  maxEntries: number,
): void {
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(indexKey);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(parsed)
      ? parsed.filter((k): k is string => typeof k === "string" && k !== indexKey)
      : [];
    const next = [storageKey, ...list.filter((k) => k !== storageKey)];
    const evicted = next.splice(maxEntries);
    for (const key of evicted) window.localStorage.removeItem(key);
    window.localStorage.setItem(indexKey, JSON.stringify(next));
  } catch {
    // Bookkeeping must never break the cache path (quota/private mode).
  }
}
