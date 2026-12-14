export const OVERVIEW_PERIOD_STORAGE_KEY = "tt.overviewPeriod";
export const OVERVIEW_PERIOD_CHANGED_EVENT = "tt:overview-period-changed";
export const DEFAULT_OVERVIEW_PERIOD = "month";
export const OVERVIEW_PERIODS = Object.freeze(["day", "week", "month", "total"]);

export function isOverviewPeriod(value) {
  return OVERVIEW_PERIODS.includes(value);
}

export function normalizeOverviewPeriod(value) {
  return isOverviewPeriod(value) ? value : DEFAULT_OVERVIEW_PERIOD;
}

export function readOverviewPeriod() {
  if (typeof window === "undefined") return DEFAULT_OVERVIEW_PERIOD;
  try {
    return normalizeOverviewPeriod(window.localStorage?.getItem(OVERVIEW_PERIOD_STORAGE_KEY));
  } catch (_error) {
    return DEFAULT_OVERVIEW_PERIOD;
  }
}

export function persistOverviewPeriod(value) {
  if (!isOverviewPeriod(value)) return readOverviewPeriod();
  if (typeof window === "undefined") return value;
  try {
    window.localStorage?.setItem(OVERVIEW_PERIOD_STORAGE_KEY, value);
  } catch (_error) {
    // localStorage can be unavailable in private/locked-down browser contexts.
  }
  if (typeof CustomEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent(OVERVIEW_PERIOD_CHANGED_EVENT, { detail: value }));
    } catch (_error) {
      // Ignore dispatch failures in restricted browser environments.
    }
  }
  return value;
}

export function resolveDashboardOpeningPeriods({ publicMode = false, trendReturn = null } = {}) {
  const openingPeriod = publicMode ? DEFAULT_OVERVIEW_PERIOD : readOverviewPeriod();
  const returned = trendReturn?.period;
  let selectedPeriod = openingPeriod;
  if (returned === "custom") {
    if (trendReturn?.from && trendReturn?.to) {
      selectedPeriod = "custom";
    }
  } else if (isOverviewPeriod(returned)) {
    selectedPeriod = returned;
  }
  const prevPeriod = isOverviewPeriod(selectedPeriod) ? selectedPeriod : openingPeriod;
  return { openingPeriod, selectedPeriod, prevPeriod };
}
