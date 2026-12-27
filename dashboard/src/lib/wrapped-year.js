import { displayDayKey } from "./timezone";
import { useSyncExternalStore } from "react";
import { safeGetItem } from "./safe-browser";

export const WRAPPED_YEAR_CHANGED = "tt.wrappedYearChanged";
export const WRAPPED_ANNOUNCED_PATH = "/functions/tokentracker-wrapped/announced";
const SEEN_YEAR = "tokentracker-wrapped-announced-year";
const TOOLBAR_YEAR = "tokentracker-wrapped-toolbar-year";

function normalizeAnnouncedYear(value) {
  const num = Number(value);
  return Number.isInteger(num) && num >= 2000 && num <= 2100 ? num : 0;
}

function scopedYearKey(base, { scope, owner }) {
  if (scope === "local") return base;
  // Only an opaque dismissal preference belongs in the browser store.
  let hash = 2166136261;
  for (const char of owner) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return base + "." + (hash >>> 0).toString(36);
}

export function seenYearKey(source) {
  return scopedYearKey(SEEN_YEAR, source);
}

export function toolbarYearKey(source) {
  return scopedYearKey(TOOLBAR_YEAR, source);
}

export async function fetchWrappedAnnouncedYear(key, { fetchImpl = fetch, signal } = {}) {
  try {
    const res = await fetchImpl(`${WRAPPED_ANNOUNCED_PATH}?key=${encodeURIComponent(key)}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal,
    });
    if (!res.ok) return 0;
    const data = await res.json().catch(() => null);
    if (!data || data.ok !== true) return 0;
    return normalizeAnnouncedYear(data.year);
  } catch {
    return 0;
  }
}

export async function ackWrappedAnnouncedYear(key, year, { fetchImpl = fetch } = {}) {
  const normYear = normalizeAnnouncedYear(year);
  if (!key || !normYear) return { ok: false, year: 0 };
  try {
    const { clearLocalApiAuthToken, getLocalApiAuthHeaders } = await import("./local-api-auth");
    const postOnce = async () => {
      const headers = await getLocalApiAuthHeaders(fetchImpl);
      return fetchImpl(WRAPPED_ANNOUNCED_PATH, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...headers,
        },
        cache: "no-store",
        body: JSON.stringify({ key, year: normYear }),
      });
    };
    let res = await postOnce();
    if (res.status === 401) {
      clearLocalApiAuthToken();
      res = await postOnce();
    }
    if (!res.ok) return { ok: false, year: normYear };
    const data = await res.json().catch(() => null);
    return { ok: true, year: normalizeAnnouncedYear(data?.year) || normYear };
  } catch {
    return { ok: false, year: normYear };
  }
}

function subscribe(listener) {
  window.addEventListener(WRAPPED_YEAR_CHANGED, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(WRAPPED_YEAR_CHANGED, listener);
    window.removeEventListener("storage", listener);
  };
}

// The announcement already resolves the most recent year with usage.
// Reuse its account-scoped year without fetching another annual report.
export function useWrappedYear(source) {
  const key = seenYearKey(source);
  const current = Number(displayDayKey().slice(0, 4));
  const seen = useSyncExternalStore(subscribe, () => Number(safeGetItem(key)), () => 0);
  return Number.isInteger(seen) && seen >= 2000 && seen <= current ? seen : current;
}
