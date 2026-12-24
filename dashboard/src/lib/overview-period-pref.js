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

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_HM_RE = /^\d{2}:\d{2}$/;

function isIsoDateParam(value) {
  return typeof value === "string" && ISO_DATE_RE.test(value);
}

function isTimeParam(value) {
  return typeof value === "string" && TIME_HM_RE.test(value);
}

export function parseOverviewRangeFromSearch(search = "") {
  const params = search instanceof URLSearchParams ? search : new URLSearchParams(search || "");
  const period = params.get("period");
  if (period === "custom") {
    const start = params.get("start");
    const end = params.get("end");
    if (!isIsoDateParam(start) || !isIsoDateParam(end) || start > end) return null;
    const startTime = params.get("start_time");
    const endTime = params.get("end_time");
    const times = isTimeParam(startTime) && isTimeParam(endTime)
      ? { start: startTime, end: endTime }
      : null;
    return { period: "custom", from: start, to: end, times };
  }
  if (isOverviewPeriod(period)) {
    return { period, from: null, to: null, times: null };
  }
  return null;
}

export function applyOverviewRangeToSearchParams(searchParams, nextRange = {}) {
  const params = new URLSearchParams(searchParams);
  const { period, from, to, times } = nextRange || {};
  if (period === "custom") {
    if (!isIsoDateParam(from) || !isIsoDateParam(to) || from > to) return params;
    params.set("period", "custom");
    params.set("start", from);
    params.set("end", to);
    if (isTimeParam(times?.start) && isTimeParam(times?.end)) {
      params.set("start_time", times.start);
      params.set("end_time", times.end);
    } else {
      params.delete("start_time");
      params.delete("end_time");
    }
    return params;
  }
  if (isOverviewPeriod(period)) {
    params.set("period", period);
    params.delete("start");
    params.delete("end");
    params.delete("start_time");
    params.delete("end_time");
  }
  return params;
}

export function resolveDashboardOpeningPeriods({ publicMode = false, trendReturn = null, search = "" } = {}) {
  const openingPeriod = publicMode ? DEFAULT_OVERVIEW_PERIOD : readOverviewPeriod();
  const urlRange = publicMode ? null : parseOverviewRangeFromSearch(search);
  let selectedPeriod = openingPeriod;
  if (urlRange) {
    selectedPeriod = urlRange.period;
  } else {
    const returned = trendReturn?.period;
    if (returned === "custom") {
      if (trendReturn?.from && trendReturn?.to) {
        selectedPeriod = "custom";
      }
    } else if (isOverviewPeriod(returned)) {
      selectedPeriod = returned;
    }
  }
  const prevPeriod = isOverviewPeriod(selectedPeriod) ? selectedPeriod : openingPeriod;
  return { openingPeriod, selectedPeriod, prevPeriod };
}
