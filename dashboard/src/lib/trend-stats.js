// Pure helpers for the Usage Trend zoom view. Kept dependency-free and in a
// standalone module so both TrendMonitor.jsx and TrendMonitorZoomModal.jsx can
// import them without creating a component<->modal import cycle.

// Map the dashboard `period` to the trend granularity (mirrors the `mode`
// derivation in use-trend-data.ts: day -> hourly, total -> monthly, else daily).
export function granularityFromPeriod(period) {
  if (period === "day") return "hourly";
  if (period === "total") return "monthly";
  return "daily";
}

// True only for observed buckets — missing/future rows are previews, not data.
function isObserved(row) {
  return !!row && !row.missing && !row.future;
}

// Numeric tokens for a row, preferring the billable figure used for cost.
function rowBillable(row) {
  const raw = row?.billable_total_tokens ?? row?.total_tokens ?? row?.value;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function rowTotal(row) {
  const raw = row?.total_tokens ?? row?.billable_total_tokens ?? row?.value;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// Aggregate stats over the observed buckets of a trend series. Cost is null when
// no row carries cost data, so callers can hide the row instead of rendering a
// misleading $0.00.
export function computeZoomStats(rows) {
  const list = Array.isArray(rows) ? rows.filter(isObserved) : [];

  let totalTokens = 0;
  let billableTokens = 0;
  let conversationCount = 0;
  let costSum = 0;
  let anyCost = false;
  let activeBuckets = 0;
  let peakValue = -1;
  let peakRow = null;

  for (const row of list) {
    const total = rowTotal(row);
    const billable = rowBillable(row);
    totalTokens += total;
    billableTokens += billable;

    const conv = Number(row?.conversation_count);
    if (Number.isFinite(conv) && conv > 0) conversationCount += conv;

    const cost = Number(row?.total_cost_usd);
    if (Number.isFinite(cost)) {
      anyCost = true;
      costSum += cost;
    }

    if (billable > 0) activeBuckets += 1;
    if (billable > peakValue) {
      peakValue = billable;
      peakRow = row;
    }
  }

  return {
    totalTokens,
    billableTokens,
    conversationCount,
    totalCostUsd: anyCost ? costSum : null,
    bucketCount: list.length,
    activeBuckets,
    peak: peakRow && peakValue > 0
      ? { value: peakValue, label: peakRow.hour || peakRow.day || peakRow.month || "" }
      : null,
  };
}

// Pad "1" -> "01".
function pad2(n) {
  return String(n).padStart(2, "0");
}

function resolveDateLocale(locale) {
  return typeof locale === "string" && locale.trim() ? locale : "en-US";
}

function parseDayKey(value) {
  const raw = String(value || "");
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return null;
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    date.getUTCFullYear() !== Number(year)
    || date.getUTCMonth() + 1 !== Number(month)
    || date.getUTCDate() !== Number(day)
  ) {
    return null;
  }
  return date;
}

function formatDayKey(value, locale, includeYear = true) {
  const date = parseDayKey(value);
  if (!date || typeof Intl === "undefined" || !Intl.DateTimeFormat) return String(value || "");
  try {
    return new Intl.DateTimeFormat(resolveDateLocale(locale), {
      ...(includeYear ? { year: "numeric" } : {}),
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(date);
  } catch {
    return String(value || "");
  }
}

function formatMonthKey(value, locale) {
  const raw = String(value || "");
  const match = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(raw);
  if (!match) return raw;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  if (date.getUTCFullYear() !== Number(match[1]) || date.getUTCMonth() + 1 !== Number(match[2])) {
    return raw;
  }
  try {
    return new Intl.DateTimeFormat(resolveDateLocale(locale), {
      year: "numeric",
      month: "short",
      timeZone: "UTC",
    }).format(date);
  } catch {
    return raw;
  }
}

function addUtcDays(dayKey, amount) {
  const date = parseDayKey(dayKey);
  if (!date) return dayKey;
  date.setUTCDate(date.getUTCDate() + amount);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

// Precise time RANGE label for a hovered bucket, by granularity:
//   hourly  "YYYY-MM-DDTHH:MM:00" -> localized date + "HH:MM–HH:MM"
//   daily   "YYYY-MM-DD"          -> localized full date
//   monthly "YYYY-MM"             -> localized month + year
// Falls back to the raw label (or "") for anything unparseable.
export function formatBucketRange(row, granularity, locale) {
  if (!row) return "";

  if (granularity === "hourly") {
    const raw = String(row.hour || row.label || "");
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(raw);
    if (!m) return raw;
    const [, date, hh, mm] = m;
    const startMinutes = Number(hh) * 60 + Number(mm);
    const endMinutes = startMinutes + 30;
    const endH = Math.floor(endMinutes / 60) % 24;
    const endM = endMinutes % 60;
    const startDate = formatDayKey(date, locale);
    if (endMinutes >= 24 * 60) {
      const endDate = formatDayKey(addUtcDays(date, 1), locale);
      return `${startDate} ${hh}:${mm}–${endDate} ${pad2(endH)}:${pad2(endM)}`;
    }
    return `${startDate} ${hh}:${mm}–${pad2(endH)}:${pad2(endM)}`;
  }

  if (granularity === "monthly") {
    const raw = String(row.month || row.label || "");
    return formatMonthKey(raw, locale);
  }

  // daily
  const raw = String(row.day || row.label || "");
  return formatDayKey(raw, locale);
}

// One-line insight copy key for the zoom stats panel, tiered by total volume so
// the line reads like a character note rather than a number it just restated.
// The caller passes formatted params to copy(): { active, peak }.
export function getTrendInsightKey(stats) {
  if (!stats || stats.activeBuckets === 0) return "trend.zoom.insight.empty";
  const total = stats.totalTokens || 0;
  if (total < 10_000_000) return "trend.zoom.insight.calm";
  if (total < 500_000_000) return "trend.zoom.insight.steady";
  if (total < 5_000_000_000) return "trend.zoom.insight.heavy";
  return "trend.zoom.insight.massive";
}

// Short localized axis-tick label for a bucket (no unnecessary date noise).
export function formatTickLabel(row, granularity, locale) {
  if (!row) return "";
  if (granularity === "hourly") {
    const m = /T(\d{2}:\d{2})/.exec(String(row.hour || row.label || ""));
    return m ? m[1] : "";
  }
  if (granularity === "monthly") {
    return formatMonthKey(String(row.month || row.label || ""), locale);
  }
  const day = String(row.day || row.label || "");
  return formatDayKey(day, locale, false);
}

// Gridline values at or below `max`, on clean 1 / 2 / 2.5 / 5 steps.
export function trendTicks(max, count = 3) {
  if (!(max > 0)) return [];
  const rough = max / count;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].find((n) => n * magnitude >= rough) * magnitude;
  return Array.from({ length: Math.floor(max / step + 1e-9) }, (_, i) => (i + 1) * step);
}

// Trailing mean: each point averages itself and up to `size - 1` days before it.
export function trailingAverage(values, size = 7) {
  let sum = 0;
  return values.map((value, i) => {
    sum += value - (i >= size ? values[i - size] : 0);
    return Math.max(0, sum) / Math.min(i + 1, size);
  });
}

const YEAR_MIN_DAYS = 56;

// Day rows for the year curve, from the heatmap already on the page (its weeks,
// or the daily fallback). Days before the first recorded one are cut, down to
// eight weeks, so a new account does not start with months of flat zero.
export function yearTrendRows(heatmap, daily) {
  const cells = Array.isArray(heatmap?.weeks) && heatmap.weeks.length ? heatmap.weeks.flat() : daily;
  if (!Array.isArray(cells)) return [];
  const rows = cells.filter((cell) => cell?.day).sort((a, b) => (a.day < b.day ? -1 : 1));
  const first = rows.findIndex((row) => rowBillable(row) > 0);
  if (first < 0) return [];
  return rows.slice(Math.max(0, Math.min(first, rows.length - YEAR_MIN_DAYS)));
}

// Last 30 days against the 30 before, as a signed ratio; null without both.
export function monthOverMonth(values) {
  if (values.length < 60) return null;
  const sum = (list) => list.reduce((total, value) => total + value, 0);
  const previous = sum(values.slice(-60, -30));
  return previous > 0 ? sum(values.slice(-30)) / previous - 1 : null;
}

// Indexes that carry an x-axis label: evenly spaced, always including the last
// bucket unless it would sit on top of its neighbour.
export function axisTickIndexes(length, max) {
  if (length <= 0) return [];
  const step = Math.max(1, Math.ceil((length - 1) / max));
  const indexes = [];
  for (let i = 0; i < length; i += step) indexes.push(i);
  const last = length - 1;
  if (indexes.at(-1) !== last) {
    if (last - indexes.at(-1) < step * 0.85 && indexes.length > 1) indexes.pop();
    indexes.push(last);
  }
  return indexes;
}

// The first day of each month in a run of day rows, thinned to at most `max`.
export function monthTicks(rows, locale, max) {
  const starts = rows.flatMap((row, index) => (/-01$/.test(row.day) ? [{ index, day: row.day }] : []));
  const step = Math.max(1, Math.ceil(starts.length / max));
  const text = new Intl.DateTimeFormat(resolveDateLocale(locale), { month: "short", timeZone: "UTC" });
  return starts
    .filter((_, i) => (starts.length - 1 - i) % step === 0)
    .map(({ index, day }) => ({ index, label: text.format(parseDayKey(day)) }));
}

// Optional model colors for the short-period bars. Uniform stays the default;
// only an explicit saved "model" choice stacks a bar, and only when that
// bucket names its models. Token-type fallbacks and empty breakdowns stay one
// color, because a missing split is never invented. Slice heights are shares
// of the bar (largest first); the last slice absorbs rounding so the stack
// still fills the bar without changing the bucket total.
export const TREND_COLOR_KEY = "tt:trend-colors";
export const TREND_COLOR_UNIFORM = "uniform";
export const TREND_COLOR_MODEL = "model";

export function readTrendColorMode(storage) {
  try {
    if (storage?.getItem(TREND_COLOR_KEY) === TREND_COLOR_MODEL) return TREND_COLOR_MODEL;
  } catch { /* storage unavailable */ }
  return TREND_COLOR_UNIFORM;
}

export function rememberTrendColorMode(storage, mode) {
  const next = mode === TREND_COLOR_MODEL ? TREND_COLOR_MODEL : TREND_COLOR_UNIFORM;
  try { storage?.setItem(TREND_COLOR_KEY, next); } catch { /* storage unavailable */ }
  return next;
}

export function modelColorSlices(segments, colorForModel, { colorMode = TREND_COLOR_UNIFORM, total: barTotal = null } = {}) {
  if (colorMode !== TREND_COLOR_MODEL || !Array.isArray(segments) || segments.length === 0) return null;
  if (typeof colorForModel !== "function") return null;
  if (segments.some((segment) => segment?.type !== "model")) return null;
  const total = segments.reduce((sum, segment) => sum + (Number(segment.value) || 0), 0);
  if (!(total > 0)) return null;
  // A breakdown that does not account for the whole bar would paint a split
  // the tooltip does not agree with. Keep the plain bar instead.
  if (barTotal != null && Number(barTotal) !== total) return null;
  // Heights come from the running total, so rounding never spends the bar
  // before the last slice and a tiny last model still keeps a height.
  let consumed = 0;
  return segments.map((segment, index) => {
    consumed += Number(segment.value) || 0;
    const edge = index === segments.length - 1 ? 100 : Math.round((consumed / total) * 1000) / 10;
    const start = index === 0 ? 0 : Math.round(((consumed - (Number(segment.value) || 0)) / total) * 1000) / 10;
    const share = Math.round(Math.max(0, edge - start) * 10) / 10;
    return { name: segment.name, value: segment.value, share, color: colorForModel(segment.name) };
  });
}
