import { useCallback, useEffect, useMemo, useState } from "react";

function readStored(storageKey) {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((k) => typeof k === "string") : null;
  } catch {
    return null;
  }
}

function writeStored(storageKey, order) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(order));
  } catch {
    /* quota / privacy mode — ignore */
  }
}

/**
 * Merge stored order with the current schema:
 *  - keep stored keys that still exist (preserves user intent)
 *  - append new keys unless they have a preferred neighbor
 *  - drop stored keys that have been removed from the schema
 */
function mergeOrder(stored, defaults, insertAfter) {
  if (!stored) return defaults;
  const defaultSet = new Set(defaults);
  const kept = stored.filter((k) => defaultSet.has(k));
  for (const key of defaults) {
    if (kept.includes(key)) continue;
    const anchor = kept.indexOf(insertAfter?.[key]);
    if (anchor < 0) kept.push(key);
    else kept.splice(anchor + 1, 0, key);
  }
  return kept;
}

/**
 * Manage an ordered list of string ids with localStorage persistence, keyed
 * by `storageKey`. Returns stable callbacks and syncs automatically when
 * `defaults` changes.
 */
export function useOrderedList(storageKey, defaults, insertAfter) {
  const defaultsKey = useMemo(() => defaults.join("|"), [defaults]);

  const [order, setOrder] = useState(() => mergeOrder(readStored(storageKey), defaults, insertAfter));

  // If schema changed (new/removed keys), re-merge and persist the new shape.
  useEffect(() => {
    setOrder((prev) => {
      const merged = mergeOrder(prev, defaults, insertAfter);
      const unchanged =
        merged.length === prev.length && merged.every((k, i) => k === prev[i]);
      if (unchanged) return prev;
      writeStored(storageKey, merged);
      return merged;
    });
    // defaultsKey captures the shape change; defaults itself is a fresh array each render.
  }, [defaultsKey, defaults, storageKey, insertAfter]);

  const reorder = useCallback(
    (activeKey, overKey) => {
      if (!activeKey || !overKey || activeKey === overKey) return;
      setOrder((prev) => {
        const from = prev.indexOf(activeKey);
        const to = prev.indexOf(overKey);
        if (from === -1 || to === -1) return prev;
        const next = prev.slice();
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        writeStored(storageKey, next);
        return next;
      });
    },
    [storageKey],
  );

  const reset = useCallback(() => {
    writeStored(storageKey, defaults);
    setOrder(defaults);
  }, [storageKey, defaults]);

  return { order, reorder, reset };
}
