import { useSyncExternalStore } from "react";
import { safeGetItem } from "./safe-browser";

export const WRAPPED_YEAR_CHANGED = "tt.wrappedYearChanged";
const SEEN_YEAR = "tokentracker-wrapped-announced-year";

export function seenYearKey({ scope, owner }) {
  if (scope === "local") return SEEN_YEAR;
  // Only an opaque dismissal preference belongs in the browser store.
  let hash = 2166136261;
  for (const char of owner) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return SEEN_YEAR + "." + (hash >>> 0).toString(36);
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
  const current = new Date().getFullYear();
  const seen = useSyncExternalStore(subscribe, () => Number(safeGetItem(key)), () => 0);
  return Number.isInteger(seen) && seen >= 2000 && seen <= current ? seen : current;
}
