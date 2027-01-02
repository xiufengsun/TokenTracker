import React from "react";
import { motion, useReducedMotion } from "motion/react";
import { ChevronRight, Maximize2 } from "lucide-react";
import { TabList, Tab } from "../../components/GlassControls.jsx";
import { copy, getCopyLocale } from "../../../lib/copy";
import { cn } from "../../../lib/cn";
import { useCurrency } from "../../../hooks/useCurrency.js";
import { useTokenFormat } from "../../../hooks/useTokenFormat.js";
import { formatUsdCurrency } from "../../../lib/format";
import { formatTokenCount } from "../../../lib/token-format.js";
import {
  axisTickIndexes,
  formatBucketRange,
  formatTickLabel,
  granularityFromPeriod,
  monthOverMonth,
  monthTicks,
  trailingAverage,
  trendTicks,
  TREND_COLOR_MODEL,
  TREND_COLOR_UNIFORM,
  modelColorSlices,
  readTrendColorMode,
  rememberTrendColorMode,
} from "../../../lib/trend-stats";
import { TrendCurve } from "./TrendCurve.jsx";
import { TrendMonitorZoomModal } from "./TrendMonitorZoomModal";
import { Link } from "react-router-dom";
import { sessionModelKey, trendSessionsPath } from "../../../lib/sessions-insights";

function interpolateQuantile(sortedValues, ratio) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0];
  const index = (sortedValues.length - 1) * ratio;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sortedValues[lower];
  const weight = index - lower;
  return sortedValues[lower] + (sortedValues[upper] - sortedValues[lower]) * weight;
}

export function getTrendMonitorScale(values, { clipOutliers = true } = {}) {
  const finiteValues = Array.isArray(values)
    ? values.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => a - b)
    : [];

  if (finiteValues.length === 0) {
    return {
      rawMax: 0,
      effectiveMax: 1,
      clippedValues: Array.isArray(values) ? values.map(() => 0) : [],
    };
  }

  const rawMax = finiteValues.at(-1) ?? 0;
  let effectiveMax = rawMax;

  if (clipOutliers && finiteValues.length >= 4) {
    const q1 = interpolateQuantile(finiteValues, 0.25);
    const q3 = interpolateQuantile(finiteValues, 0.75);
    const iqr = Math.max(q3 - q1, 0);
    const upperWhisker = q3 + iqr * 1.5;
    const hasOutlier = rawMax > upperWhisker;

    if (hasOutlier) {
      effectiveMax = Math.max(upperWhisker, q3, 1);
    }
  }

  return {
    rawMax,
    effectiveMax: Math.max(effectiveMax, 1),
    clippedValues: Array.isArray(values)
      ? values.map((value) => {
          if (!Number.isFinite(value) || value <= 0) return 0;
          return Math.min(value, Math.max(effectiveMax, 1));
        })
      : [],
  };
}

const STACK_COLORS = [
  "#f472b6", // 浅粉 (如儿子)
  "#38bdf8", // 天蓝 (如 OpenAI)
  "#34d399", // 绿色
  "#fbbf24", // 金黄
  "#a78bfa", // 浅紫
  "#fb7185", // 玫瑰红
  "#2dd4bf", // 青色
  "#f97316", // 橙色
  "#6366f1", // 靛蓝
  "#ec4899", // 洋红
  "#14b8a6", // 薄荷绿
  "#f59e0b", // 琥珀黄
];

const TOKEN_COLORS = {
  "Input": "#38bdf8",
  "Cached Input": "#14b8a6",
  "Output": "#a78bfa",
  "Reasoning Output": "#fb7185",
};

const MODEL_PROVIDER_COLORS = {
  codex: "#3b82f6",
  gpt: "#10b981",
  openai: "#10b981",
  
  claude: "#d97757",
  anthropic: "#d97757",
  
  gemini: "#2196f3",
  google: "#2196f3",
  
  kimi: "#a78bfa",
  moonshot: "#a78bfa",

  opencode: "#f59e0b",
  deepseek: "#f59e0b",
  
  droid: "#ef4444",
  
  kilo: "#facc15",
};

export function getModelColor(modelName) {
  const normalized = modelName.toLowerCase();
  for (const [key, color] of Object.entries(MODEL_PROVIDER_COLORS)) {
    if (normalized.includes(key)) {
      return color;
    }
  }

  let hash = 0;
  for (let i = 0; i < modelName.length; i++) {
    hash = modelName.charCodeAt(i) + ((hash << 5) - hash);
  }
  const index = Math.abs(hash) % STACK_COLORS.length;
  return STACK_COLORS[index];
}

/**
 * Collapse model keys that differ only by whitespace or letter case.
 *
 * Usage APIs preserve the model spelling emitted by each tool. A single trend
 * bucket can therefore contain both `GPT-5.5` and `gpt-5.5`; treating object
 * keys as case-sensitive makes the tooltip render two segments for one model.
 * Keep the most-used spelling for display while summing every variant into one
 * stable segment.
 */
export function mergeModelSegments(models) {
  if (!models || typeof models !== "object") return [];
  const byKey = new Map();
  for (const [rawName, rawValue] of Object.entries(models)) {
    const value = Number(rawValue);
    if (!Number.isFinite(value) || value <= 0) continue;
    const name = String(rawName).trim() || "unknown";
    const key = sessionModelKey(name);
    const current = byKey.get(key);
    if (!current) {
      byKey.set(key, { name, value, displayWeight: value });
      continue;
    }
    current.value += value;
    if (value > current.displayWeight) {
      current.name = name;
      current.displayWeight = value;
    }
  }
  return Array.from(byKey.values())
    .map(({ name, value }) => ({ type: "model", name, value }))
    .sort((a, b) => b.value - a.value);
}

function getBarSegments(row) {
  if (!row) return [];
  const segments = [];

  // 1. 如果有 models，且 models 相加大于 0，则按模型拆分
  if (row.models && typeof row.models === "object") {
    segments.push(...mergeModelSegments(row.models));
  }

  // 2. 如果没有 models，或者 models 分量之和为 0，我们尝试按 Token 类型拆分
  if (segments.length === 0) {
    const tokenTypes = [
      { name: "Input", key: "input_tokens" },
      { name: "Cached Input", key: "cached_input_tokens" },
      { name: "Output", key: "output_tokens" },
      { name: "Reasoning Output", key: "reasoning_output_tokens" },
    ];
    for (const type of tokenTypes) {
      const val = Number(row[type.key]);
      if (Number.isFinite(val) && val > 0) {
        segments.push({
          type: "token_type",
          name: type.name,
          value: val,
        });
      }
    }
  }

  // 按用量降序排列，以使得较大的段沉入底部渲染，小分量在上。
  return segments.sort((a, b) => b.value - a.value);
}

// Bar kinds:
//   - "real":      row carries a positive observed value; render stacked segments.
//   - "real_zero": row is observed but value is 0 (truly idle period); render a flat baseline.
//   - "predicted": row is `future`; render interpolated/extrapolated height as a faint preview.
//   - "unsynced":  row is `missing`; render interpolated/extrapolated height as a faint preview.
function getBarKind(row, value) {
  if (row?.future) return "predicted";
  if (row?.missing) return "unsynced";
  if (value > 0) return "real";
  return "real_zero";
}

const PREVIEW_OPACITY = 0.35;
const BASELINE_HEIGHT_PX = 2;
const PREVIEW_MIN_HEIGHT_PX = 4;

// Memoized so hover state in the parent (tooltip) doesn't re-render every
// bar on each mouseenter/mouseleave — props are all stable across hovers.
const TrendBar = React.memo(function TrendBar({
  value,
  displayValue,
  scale,
  index,
  row,
  totalBars,
  onMouseEnter,
  onMouseLeave,
  onSelect,
  label,
  active = false,
  colorMode = TREND_COLOR_UNIFORM,
}) {
  const shouldReduceMotion = useReducedMotion();
  const kind = getBarKind(row, value);
  const isPreview = kind === "predicted" || kind === "unsynced";

  const heightPercent = scale.effectiveMax > 0 ? (displayValue / scale.effectiveMax) * 100 : 0;

  let barHeight;
  let minHeight;
  if (kind === "real") {
    barHeight = `${Math.max(heightPercent, 2)}%`;
    minHeight = `${PREVIEW_MIN_HEIGHT_PX}px`;
  } else if (isPreview && heightPercent > 0) {
    barHeight = `${heightPercent}%`;
    minHeight = `${PREVIEW_MIN_HEIGHT_PX}px`;
  } else {
    // real_zero, or preview with no neighbours to extrapolate from.
    barHeight = `${BASELINE_HEIGHT_PX}px`;
    minHeight = `${BASELINE_HEIGHT_PX}px`;
  }

  // The tooltip always reads the breakdown. The bar stays one brand color
  // unless the user asked for model colors and this bucket really has them.
  const segments = kind === "real" ? getBarSegments(row) : [];
  const slices = kind === "real" ? modelColorSlices(segments, getModelColor, { colorMode, total: value }) : null;
  const clipped = kind === "real" && scale.effectiveMax < value;

  return (
    <motion.div
      className="group relative min-w-0 flex-1 cursor-pointer self-stretch"
      initial={{ opacity: 0, scaleY: 0 }}
      animate={{ opacity: 1, scaleY: 1 }}
      transition={{
        duration: shouldReduceMotion ? 0 : 0.3,
        delay: shouldReduceMotion ? 0 : index * 0.006,
        ease: [0.16, 1, 0.3, 1],
      }}
      style={{ originY: 1 }}
      onMouseEnter={(e) => onMouseEnter(e, row, value, segments, kind, displayValue)}
      onMouseLeave={onMouseLeave}
      role="button"
      tabIndex={0}
      aria-label={label}
      onClick={(e) => onSelect(e, row, value, segments, kind, displayValue)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(e, row, value, segments, kind, displayValue);
        }
      }}
    >
      <div
        className="pointer-events-none absolute bottom-0 left-1/2 w-full max-w-6 -translate-x-1/2 px-px"
        style={{
          height: barHeight,
          minHeight,
        }}
      >
        <div
          data-trend-bar="true"
          data-trend-kind={kind}
          data-trend-colors={slices ? "model" : kind === "real" ? "uniform" : undefined}
          className={cn(
            "relative flex h-full w-full flex-col-reverse overflow-hidden transition-opacity duration-150",
            kind === "real_zero" ? "rounded-full bg-oai-gray-200 dark:bg-oai-gray-800" : "rounded-t-[3px]",
            kind === "real" && !slices && "bg-oai-brand-600 dark:bg-oai-brand-500",
            isPreview && "bg-oai-gray-300 dark:bg-oai-gray-600",
            // Pointing at one bucket quiets the others; a pinned one stays lit.
            kind === "real" && !active && "group-hover/plot:opacity-40 group-hover:!opacity-100",
          )}
          style={isPreview ? { opacity: PREVIEW_OPACITY } : undefined}
        >
          {slices?.map((slice) => (
            <span
              key={slice.name}
              data-trend-slice={slice.name}
              className="block w-full"
              style={{ height: `${slice.share}%`, backgroundColor: slice.color }}
            />
          ))}
          {/* A taller-than-axis bar is cut, and says so. */}
          {clipped && (
            <span data-trend-clipped="true" className="absolute inset-x-0 top-2 h-0.5 -skew-y-12 bg-white dark:bg-oai-gray-900" />
          )}
        </div>
      </div>
    </motion.div>
  );
});

// Extract numeric tokens from a row, or null if the row carries no observation
// (missing/future, no field, or non-finite). Real zeros stay as `0` — they are
// observations, not gaps, and must NOT be interpolated over.
function readRowValue(row) {
  if (row?.missing || row?.future) return null;
  const raw = row?.billable_total_tokens ?? row?.total_tokens ?? row?.value;
  if (raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Predicted-bar curve tuning. We extrapolate at the mean of observed values
// and apply a mild decay across distance to suggest uncertainty without
// burying the bars. The nearest neighbour is intentionally NOT mixed in:
// the last real bar is often a partial current hour that would otherwise
// drag every future-hour prediction down for the rest of the day.
const EXTRAPOLATION_DECAY_PER_STEP = 0.98;

// Pure helper exported for unit testing. Returns one estimated value per index:
// observed values pass through unchanged; null gaps are linearly interpolated
// when bracketed by observations, and extrapolated at the mean of observed
// values with a mild distance-based decay when only one side has data.
// All-null input returns all zeros.
export function computeInterpolatedSeries(rawValues) {
  if (!Array.isArray(rawValues)) return [];
  const out = new Array(rawValues.length);
  for (let i = 0; i < rawValues.length; i++) {
    if (rawValues[i] !== null) {
      out[i] = rawValues[i];
      continue;
    }

    let leftVal = null;
    let leftIdx = -1;
    for (let j = i - 1; j >= 0; j--) {
      if (rawValues[j] !== null) {
        leftVal = rawValues[j];
        leftIdx = j;
        break;
      }
    }

    let rightVal = null;
    let rightIdx = -1;
    for (let j = i + 1; j < rawValues.length; j++) {
      if (rawValues[j] !== null) {
        rightVal = rawValues[j];
        rightIdx = j;
        break;
      }
    }

    if (leftVal !== null && rightVal !== null) {
      const ratio = (i - leftIdx) / (rightIdx - leftIdx);
      out[i] = leftVal + (rightVal - leftVal) * ratio;
    } else if (leftVal !== null) {
      let sum = 0;
      let count = 0;
      for (let j = 0; j <= leftIdx; j++) {
        if (rawValues[j] !== null) {
          sum += rawValues[j];
          count += 1;
        }
      }
      const base = count > 0 ? sum / count : leftVal;
      out[i] = base * Math.pow(EXTRAPOLATION_DECAY_PER_STEP, i - leftIdx);
    } else if (rightVal !== null) {
      let sum = 0;
      let count = 0;
      for (let j = rightIdx; j < rawValues.length; j++) {
        if (rawValues[j] !== null) {
          sum += rawValues[j];
          count += 1;
        }
      }
      const base = count > 0 ? sum / count : rightVal;
      out[i] = base * Math.pow(EXTRAPOLATION_DECAY_PER_STEP, rightIdx - i);
    } else {
      out[i] = 0;
    }
  }
  return out;
}

const TOOLTIP_GAP_PX = 10;
const TOOLTIP_EDGE_MARGIN_PX = 8;

// The vertical band (viewport coordinates) the tooltip may occupy: the window,
// narrowed by every ancestor that clips or scrolls (the app's main pane, modal
// bodies). A tooltip kept inside this band can never extend the scroll height
// of the container that hosts the chart.
function getTrendTooltipBand(el) {
  let top = 0;
  let bottom = document.documentElement.clientHeight || window.innerHeight;
  for (let node = el; node && node !== document.body; node = node.parentElement) {
    const overflowY = window.getComputedStyle(node).overflowY;
    if (!overflowY || overflowY === "visible") continue;
    const rect = node.getBoundingClientRect();
    top = Math.max(top, rect.top);
    bottom = Math.min(bottom, rect.bottom);
  }
  return { top: top + TOOLTIP_EDGE_MARGIN_PX, bottom: bottom - TOOLTIP_EDGE_MARGIN_PX };
}

// Below the chart is the preferred side. When the visible area below can't
// hold the tooltip it moves above the chart instead of overflowing: content
// hanging past the bottom grows the scroll height, so scrolling into it moves
// the bar out from under the cursor, the tooltip unmounts, the scroll height
// snaps back and the bar lands under the cursor again — an endless loop.
// `prefer: "above"` keeps a sweep above once it has moved there, so adjacent
// bars with different model counts don't alternate sides.
export function chooseTrendTooltipPlacement({ columnTop, columnBottom, height, band, prefer = null }) {
  const needed = height + TOOLTIP_GAP_PX;
  const spaceBelow = band.bottom - columnBottom;
  const spaceAbove = columnTop - band.top;
  if (prefer === "above" && spaceAbove >= needed) return { side: "above", maxHeight: null };
  if (spaceBelow >= needed) return { side: "below", maxHeight: null };
  if (spaceAbove >= needed) return { side: "above", maxHeight: null };
  // Neither side fits: use the roomier one and cap the height to stay visible.
  const side = spaceBelow >= spaceAbove ? "below" : "above";
  const space = side === "below" ? spaceBelow : spaceAbove;
  return { side, maxHeight: Math.max(0, Math.floor(space - TOOLTIP_GAP_PX)) };
}

function TrendStat({ label, value, title }) {
  return (
    <div className="min-w-0" title={title}>
      <dd className="text-lg font-semibold leading-none text-oai-black dark:text-white">{value}</dd>
      <dt className="mt-1 truncate text-[11px] leading-4 text-oai-gray-500 dark:text-oai-gray-400">{label}</dt>
    </div>
  );
}

// A month or longer reads as a curve once it holds a week of days to average;
// shorter ranges, and a month that has just begun, stay as bars.
const CURVE_MIN_SLOTS = 15;
const CURVE_MIN_DAYS = 7;

// The days right before the range, so its first averages also cover a full week.
function leadingValues(yearRows, firstDay) {
  const end = (yearRows || []).findIndex((row) => row.day >= firstDay);
  return end > 0 ? yearRows.slice(Math.max(0, end - 6), end).map((row) => readRowValue(row) ?? 0) : [];
}

const TREND_VIEW_KEY = "tt:trend-view";

// All-time reads best as a curve; shorter ranges as bars.
const defaultTrendView = (period) => (period === "total" ? "year" : "period");

function readTrendView(period) {
  try {
    if (window.localStorage?.getItem(TREND_VIEW_KEY) === "year") return "year";
  } catch { /* storage unavailable */ }
  return defaultTrendView(period);
}

function rememberTrendView(view) {
  try { window.localStorage?.setItem(TREND_VIEW_KEY, view); } catch { /* storage unavailable */ }
}

function readStoredTrendColorMode() {
  // The getter itself throws when the browser blocks site data, before the
  // helper's own try can run. Catch it here, the way readTrendView does.
  try {
    return readTrendColorMode(window.localStorage);
  } catch { /* storage unavailable */ }
  return readTrendColorMode(null);
}

function rememberStoredTrendColorMode(mode) {
  try {
    return rememberTrendColorMode(window.localStorage, mode);
  } catch { /* storage unavailable */ }
  // Saving failed, but the choice on screen still changes.
  return rememberTrendColorMode(null, mode);
}

export function TrendMonitor({
  rows,
  from,
  to,
  period,
  timeZoneLabel,
  showTimeZoneLabel = true,
  className = "",
  // When `true`, the trend renders bare: no outer card chrome (rounded
  // border + bg + padding), no inner heading. Use this when the host
  // already provides a section wrapper (e.g. the leaderboard profile
  // modal). Default keeps the standalone dashboard appearance.
  embedded = false,
  // Tailwind height class for the bar row. The hardcoded h-40 is the small
  // dashboard card; the zoom modal passes a tall class (e.g. h-[60vh]) so the
  // bars actually grow thick and readable.
  chartHeightClass = "h-40",
  // When `true`, render zoom-only affordances: an X-axis time-tick row under
  // the bars and extra tooltip fields (precise time range, cost, conversations).
  // The small dashboard card leaves this false and is byte-for-byte unchanged.
  isZoom = false,
  // useTrendData config (baseUrl/accessToken/cacheKey/timeZone/...) passed
  // through so the zoom modal can hold its OWN data instance for granularity
  // drill-down without mutating the dashboard's state. Only used (and only
  // present) on the standalone card; null disables the maximize button.
  zoomConfig = null,
  onSessionDrilldown = null,
  // A year of day rows (see yearTrendRows). Adds the Year curve beside the
  // selected period; `view` forces one of the two when the host owns the switch.
  yearRows = null,
  view: hostView = null,
}) {
  const hasYear = Array.isArray(yearRows) && yearRows.length > 0;
  const [storedView, setStoredView] = React.useState(() => readTrendView(period));
  const [colorMode, setColorMode] = React.useState(readStoredTrendColorMode);
  const selectColorMode = (next) => setColorMode(rememberStoredTrendColorMode(next));
  const isYear = hasYear && (hostView ?? (embedded ? "period" : storedView)) === "year";
  const selectView = (next) => {
    setStoredView(next);
    rememberTrendView(next);
  };
  // Choosing another range on the overview answers here too. Only custom
  // compares dates, since a day or week also rolls over by itself. The curve
  // Total brings up is not remembered: the page may reopen on another period.
  const rangeKey = period === "custom" ? `${from}|${to}` : period;
  const shownRange = React.useRef(rangeKey);
  React.useEffect(() => {
    if (shownRange.current === rangeKey) return;
    shownRange.current = rangeKey;
    setStoredView(defaultTrendView(period));
    rememberTrendView("period");
  }, [rangeKey, period]);
  const series = React.useMemo(() => {
    if (isYear) return yearRows;
    return Array.isArray(rows) && rows.length ? rows : [];
  }, [isYear, rows, yearRows]);
  const hasPredictions = React.useMemo(
    () => series.some((row) => row?.future),
    [series],
  );

  // rawValues: real observations (incl. 0) pass through; missing/future are null.
  // seriesValues: zero-padded view used for y-axis scaling so gaps don't skew the max.
  // interpolatedValues: per-index predicted height for missing/future gaps.
  const granularity = isYear ? "daily" : granularityFromPeriod(period);
  const { seriesValues, scale, interpolatedValues, averages, stats } = React.useMemo(() => {
    const raw = series.map(readRowValue);
    const padded = raw.map((v) => (v == null ? 0 : v));
    const observed = raw.filter((v) => v != null);
    const mean = observed.length ? observed.reduce((sum, v) => sum + v, 0) / observed.length : 0;
    const peak = Math.max(0, ...observed);
    const peakIndex = peak ? raw.indexOf(peak) : -1;
    const elapsed = padded.filter((_, i) => !series[i]?.future);
    const isCurve = isYear || ((!embedded || isZoom) && granularity === "daily" && Boolean(series[0]?.day) &&
      series.length >= CURVE_MIN_SLOTS && elapsed.length >= CURVE_MIN_DAYS);
    const lead = isCurve && !isYear ? leadingValues(yearRows, series[0].day) : [];
    const daily = isCurve ? trailingAverage([...lead, ...elapsed]).slice(lead.length) : null;
    let nextScale = getTrendMonitorScale(padded, { clipOutliers: !isYear && period !== "total" });
    if (daily && !isYear) {
      nextScale = { ...nextScale, effectiveMax: Math.max(nextScale.effectiveMax, ...daily) };
    } else if (daily) {
      // One extreme day must not press the average flat against the floor.
      nextScale = { ...nextScale, effectiveMax: Math.max(1, Math.min(nextScale.rawMax, Math.max(...daily) * 1.25)) };
    }
    return {
      seriesValues: padded,
      scale: nextScale,
      interpolatedValues: isCurve ? [] : computeInterpolatedSeries(raw),
      averages: daily,
      stats: { mean, peakIndex, peak, change: isYear ? monthOverMonth(padded) : null },
    };
  }, [series, period, isYear, yearRows, granularity, embedded, isZoom]);
  const isCurve = averages !== null;

  const ticks = trendTicks(scale.effectiveMax, isZoom ? 5 : 3);
  const hasRows = series.length > 0;
  const hasPeak = stats.peak > 0;
  const { currency, rate } = useCurrency();
  const { formatTokens, formatTokensTooltip } = useTokenFormat();
  const locale = getCopyLocale();
  const axis = React.useMemo(() => {
    if (isYear) return monthTicks(series, locale, isZoom ? 12 : 5);
    const max = isZoom ? 8 : granularity === "monthly" ? 3 : 4;
    return axisTickIndexes(series.length, max).map((index) => ({ index, label: formatTickLabel(series[index], granularity, locale) }));
  }, [granularity, isYear, isZoom, locale, series]);

  const [hoveredBar, setHoveredBar] = React.useState(null);
  const [tooltipPos, setTooltipPos] = React.useState({ x: 0, y: 0, shiftX: 0, flipDown: false, maxHeight: null });
  const [pinned, setPinned] = React.useState(false);
  const tooltipRef = React.useRef(null);
  const tooltipBoxRef = React.useRef(null);
  const anchorBarRef = React.useRef(null);
  const sweepSideRef = React.useRef(null);
  const selectedBarRef = React.useRef(null);
  const focusSessionLink = React.useRef(false);
  const sessionLinkRef = React.useRef(null);
  const sessionDay = onSessionDrilldown && pinned && granularity === "daily" &&
    hoveredBar?.kind === "real" && hoveredBar.row?.day;

  React.useLayoutEffect(() => {
    if (sessionDay && focusSessionLink.current) sessionLinkRef.current?.focus({ preventScroll: true });
    focusSessionLink.current = false;
  }, [sessionDay]);
  const [isZoomOpen, setIsZoomOpen] = React.useState(false);
  const containerRef = React.useRef(null);
  // `point` is set by the year curve, where one element spans every day: its
  // index, its average and its x offset stand in for a bar's own box.
  const showBar = React.useCallback((e, row, value, segments, kind, displayValue, point = null) => {
    setHoveredBar({ row, value, segments, timeLabel: formatBucketRange(row, granularity, locale), kind, displayValue, index: point?.index, average: point?.average });
    const rect = e.currentTarget.getBoundingClientRect();
    const container = containerRef.current;
    if (!container) return;
    anchorBarRef.current = e.currentTarget;
    const containerRect = container.getBoundingClientRect();
    const x = rect.left - containerRect.left + (point ? point.at : rect.width / 2);
    const halfWidth = Math.min(140, containerRect.width / 2);
    const shiftX = Math.max(halfWidth, Math.min(x, containerRect.width - halfWidth)) - x;
    // Anchor to the full-height column rather than the variable bar top.
    // Keep zoom details inside its scrollable chart pane. Elsewhere start below
    // the chart; the layout effect below may move it above once measured.
    setTooltipPos({ x, y: (isZoom ? rect.top : rect.bottom) - containerRect.top, shiftX, flipDown: true, maxHeight: null });
  }, [granularity, locale, isZoom]);

  // Runs before paint, so the user never sees the unmeasured placement.
  React.useLayoutEffect(() => {
    if (!hoveredBar || isZoom) return;
    const anchor = anchorBarRef.current;
    const container = containerRef.current;
    const box = tooltipBoxRef.current;
    if (!anchor || !container || !box) return;
    const rect = anchor.getBoundingClientRect();
    const { side, maxHeight } = chooseTrendTooltipPlacement({
      columnTop: rect.top,
      columnBottom: rect.bottom,
      height: box.offsetHeight,
      band: getTrendTooltipBand(container),
      prefer: sweepSideRef.current,
    });
    sweepSideRef.current = side;
    const y = (side === "below" ? rect.bottom : rect.top) - container.getBoundingClientRect().top;
    const flipDown = side === "below";
    setTooltipPos((prev) =>
      prev.y === y && prev.flipDown === flipDown && prev.maxHeight === maxHeight
        ? prev
        : { ...prev, y, flipDown, maxHeight },
    );
  }, [hoveredBar, isZoom]);

  const handleChartMouseLeave = React.useCallback(() => {
    sweepSideRef.current = null;
  }, []);

  const handleBarMouseEnter = React.useCallback((...args) => {
    if (!pinned) showBar(...args);
  }, [pinned, showBar]);
  const handleBarMouseLeave = React.useCallback(() => {
    if (!pinned) setHoveredBar(null);
  }, [pinned]);
  const handleBarSelect = React.useCallback((e, ...args) => {
    if (pinned && selectedBarRef.current === e.currentTarget) {
      setPinned(false);
      setHoveredBar(null);
      return;
    }
    selectedBarRef.current = e.currentTarget;
    focusSessionLink.current = e.type === "keydown";
    showBar(e, ...args);
    setPinned(true);
  }, [pinned, showBar]);

  const curvePoint = (e, { index, at }) => {
    const row = series[index];
    const value = seriesValues[index];
    return [e, row, value, getBarSegments(row), getBarKind(row, value), value, { index, at, average: averages[index] }];
  };

  // Geometry is measured when a bar is selected. Once an ancestor scrolls or
  // the viewport resizes, that placement may overflow again (including pinned
  // details). Close it rather than retaining a stale anchor. Scrolling inside
  // the details themselves must keep the pinned panel open.
  React.useEffect(() => {
    if (!hoveredBar || isZoom) return;
    const dismissStalePlacement = (event) => {
      if (event.type === "scroll" && event.target instanceof Node && tooltipRef.current?.contains(event.target)) return;
      setPinned(false);
      setHoveredBar(null);
      sweepSideRef.current = null;
    };
    window.addEventListener("resize", dismissStalePlacement);
    window.addEventListener("scroll", dismissStalePlacement, true);
    return () => {
      window.removeEventListener("resize", dismissStalePlacement);
      window.removeEventListener("scroll", dismissStalePlacement, true);
    };
  }, [hoveredBar, isZoom]);

  React.useEffect(() => {
    if (!pinned) return;
    const dismiss = (event) => {
      if (event.type === "keydown" ? event.key !== "Escape" :
        tooltipRef.current?.contains(event.target) || selectedBarRef.current?.contains(event.target)) return;
      if (event.type === "keydown" && tooltipRef.current?.contains(document.activeElement)) {
        selectedBarRef.current?.focus({ preventScroll: true });
      }
      setPinned(false);
      setHoveredBar(null);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, [pinned]);

  React.useEffect(() => {
    setPinned(false);
    setHoveredBar(null);
  }, [series, granularity, locale]);

  return (
    <div
      ref={containerRef}
      data-trend-chart={onSessionDrilldown ? "" : undefined}
      className={cn(
        "relative",
        !embedded &&
          "rounded-xl border border-oai-gray-200 dark:border-oai-gray-800 bg-white dark:bg-oai-gray-900 p-5",
        isZoom && "flex h-full flex-col",
        className,
      )}
    >
      {!embedded && (
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-medium text-oai-gray-500 dark:text-oai-gray-300 uppercase tracking-wide">
              {copy("trend.monitor.label")}
            </h3>
            {showTimeZoneLabel && timeZoneLabel && (
              <p className="text-xs text-oai-gray-500 dark:text-oai-gray-400 mt-0.5">{timeZoneLabel}</p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {!isCurve && (
              <TabList
                value={colorMode}
                role="tablist"
                aria-label={copy("trend.colors.aria")}
                className="flex shrink-0 rounded-md border border-oai-gray-200 p-0.5 text-[11px] dark:border-oai-gray-800"
              >
                {[TREND_COLOR_UNIFORM, TREND_COLOR_MODEL].map((key) => (
                  <Tab
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={colorMode === key}
                    onClick={() => selectColorMode(key)}
                    className={cn(
                      "tt-focus-ring whitespace-nowrap rounded px-2.5 py-1 transition-colors",
                      colorMode === key
                        ? "bg-oai-gray-100 font-medium text-oai-black dark:bg-oai-gray-800 dark:text-oai-white"
                        : "text-oai-gray-500 hover:text-oai-gray-700 dark:text-oai-gray-400 dark:hover:text-oai-gray-200",
                    )}
                  >
                    {copy(`trend.colors.${key}`)}
                  </Tab>
                ))}
              </TabList>
            )}
            {hasYear && (
              <TabList
                value={isYear ? "year" : "period"}
                role="tablist"
                aria-label={copy("trend.view.aria")}
                className="flex shrink-0 rounded-md border border-oai-gray-200 p-0.5 text-[11px] dark:border-oai-gray-800"
              >
                {["period", "year"].map((key) => (
                  <Tab
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={isYear === (key === "year")}
                    onClick={() => selectView(key)}
                    className={cn(
                      "whitespace-nowrap rounded px-2.5 py-1 transition-colors",
                      isYear === (key === "year")
                        ? "bg-oai-gray-100 font-medium text-oai-black dark:bg-oai-gray-800 dark:text-oai-white"
                        : "text-oai-gray-500 hover:text-oai-gray-700 dark:text-oai-gray-400 dark:hover:text-oai-gray-200",
                    )}
                  >
                    {copy(`trend.view.${key}`)}
                  </Tab>
                ))}
              </TabList>
            )}
            {zoomConfig && (
              <button
                type="button"
                onClick={() => setIsZoomOpen(true)}
                aria-label={copy("trend.zoom.open_aria")}
                title={copy("trend.zoom.open_aria")}
                className="-mr-1.5 shrink-0 p-1.5 rounded-md text-oai-gray-500 dark:text-oai-gray-400 hover:text-oai-gray-700 dark:hover:text-oai-gray-200 hover:bg-oai-gray-100 dark:hover:bg-oai-gray-800 transition-colors"
              >
                <Maximize2 size={14} />
              </button>
            )}
          </div>
        </div>
      )}
      {!embedded && hasPeak && (
        <dl className="mb-5 flex gap-6">
          <TrendStat label={copy(`trend.stat.average_${granularity}`)} value={formatTokenCount(stats.mean)} title={formatTokensTooltip(Math.round(stats.mean))} />
          <TrendStat label={copy("trend.stat.peak", { when: formatTickLabel(series[stats.peakIndex], granularity, locale) })}
            value={formatTokenCount(stats.peak)} title={formatTokensTooltip(stats.peak)} />
          {stats.change != null && (
            <TrendStat label={copy("trend.stat.change")} title={copy("trend.stat.change_hint")}
              value={`${stats.change >= 0 ? "+" : "−"}${Math.round(Math.abs(stats.change) * 100)}%`} />
          )}
        </dl>
      )}
      <div className={cn("space-y-3", isZoom && "flex flex-1 flex-col min-h-0 !space-y-0 gap-3")}>
        {hasRows ? (
          <div className={cn("flex flex-col", isZoom && "min-h-0 flex-1")}>
            <div className={cn("flex", isZoom ? "min-h-0 flex-1" : chartHeightClass)}>
              <div className="relative min-w-0 flex-1 border-b border-oai-gray-200 dark:border-oai-gray-700">
                {ticks.map((tick) => (
                  <div key={tick} aria-hidden className="pointer-events-none absolute inset-x-0 border-t border-oai-gray-100 dark:border-oai-gray-800"
                    style={{ bottom: `${(tick / scale.effectiveMax) * 100}%` }} />
                ))}
                {isCurve ? (
                  <TrendCurve
                    values={seriesValues.slice(0, averages.length)}
                    slots={series.length}
                    averages={averages}
                    weekly={isYear}
                    max={scale.effectiveMax}
                    cursor={hoveredBar?.index}
                    label={copy(isYear ? "trend.view.year_aria" : "trend.monitor.label")}
                    valueText={(index) => `${formatBucketRange(series[index], granularity, locale)}, ${formatTokenCount(seriesValues[index])}`}
                    onMove={(e, point) => handleBarMouseEnter(...curvePoint(e, point))}
                    onStep={(e, point) => handleBarMouseEnter(...curvePoint(e, point))}
                    onLeave={() => { handleBarMouseLeave(); handleChartMouseLeave(); }}
                    onSelect={(e, point) => handleBarSelect(...curvePoint(e, point))}
                  />
                ) : (
                  <div className="group/plot relative z-0 flex h-full items-end" onMouseLeave={handleChartMouseLeave}>
                    {seriesValues.map((value, index) => {
                      const row = series[index];
                      const isGap = row?.missing || row?.future;
                      // Real observations (incl. 0) use the y-clipped value so they
                      // stay proportional to neighbours. Only true gaps fall back to
                      // the predicted curve, clipped to the visible max.
                      const displayValue = isGap
                        ? Math.min(interpolatedValues[index] ?? 0, scale.effectiveMax)
                        : scale.clippedValues[index] ?? 0;
                      return (
                        <TrendBar
                          key={index}
                          value={value}
                          displayValue={displayValue}
                          scale={scale}
                          index={index}
                          row={row}
                          active={pinned && hoveredBar?.row === row}
                          onMouseEnter={handleBarMouseEnter}
                          onMouseLeave={handleBarMouseLeave}
                          onSelect={handleBarSelect}
                          label={formatBucketRange(row, granularity, locale)}
                          colorMode={colorMode}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
              <div aria-hidden className="relative w-9 shrink-0 text-[10px] tabular-nums text-oai-gray-500 dark:text-oai-gray-400">
                {ticks.map((tick) => (
                  <span key={tick} className="absolute right-0 translate-y-1/2 leading-none" style={{ bottom: `${(tick / scale.effectiveMax) * 100}%` }}>
                    {formatTokenCount(tick)}
                  </span>
                ))}
              </div>
            </div>
            <div className="relative mr-9 mt-2 h-3.5 select-none text-[10px] tabular-nums text-oai-gray-500 dark:text-oai-gray-400" data-trend-axis="true">
              {axis.map(({ index, label }, position) => {
                const edge = isYear ? null : index === 0 ? "start" : index === series.length - 1 ? "end" : null;
                return (
                  <span
                    key={index}
                    className={cn("absolute whitespace-nowrap leading-none", !edge && "-translate-x-1/2", isZoom && position % 2 === 1 && "hidden md:block")}
                    style={edge === "start" ? { left: 0 } : edge === "end" ? { right: 0 } : { left: `${((index + 0.5) / series.length) * 100}%` }}
                  >
                    {label}
                  </span>
                );
              })}
            </div>
          </div>
        ) : (
          <div className={cn("flex items-center justify-center", chartHeightClass)}>
            <p className="text-sm text-oai-gray-500 dark:text-oai-gray-400">{copy("trend.monitor.empty")}</p>
          </div>
        )}

        {isCurve && (
          <div className="flex items-center justify-end gap-4 text-[11px] text-oai-gray-500 dark:text-oai-gray-400">
            <span className="flex items-center gap-1.5">
              <span aria-hidden className="h-0.5 w-3.5 rounded-full bg-oai-brand-600 dark:bg-oai-brand-500" />
              {copy("trend.year.average")}
            </span>
            <span className="flex items-center gap-1.5">
              <span aria-hidden className="h-2.5 w-3 rounded-[2px] bg-oai-brand-600/25 dark:bg-oai-brand-500/25" />
              {copy("trend.year.daily")}
            </span>
          </div>
        )}

        {hasPredictions && !isCurve && (
          <div
            className="flex items-center justify-end gap-1.5 text-[11px] text-oai-gray-500 dark:text-oai-gray-400"
            data-trend-prediction-legend="true"
          >
            <span
              aria-hidden="true"
              className="h-2.5 w-3 rounded-[2px] bg-oai-gray-300 opacity-35 dark:bg-oai-gray-600"
            />
            <span>~ {copy("trend.monitor.predicted")}</span>
          </div>
        )}

      </div>

      {/* 2D 精致 Hover Tooltip */}
      {hoveredBar && (
        <div
          data-trend-tooltip="true"
          ref={tooltipRef}
          data-pinned={pinned}
          className={cn("absolute z-[9999] w-0 h-0", pinned ? "pointer-events-auto" : "pointer-events-none")}
          style={{
            left: `${tooltipPos.x}px`,
            top: `${tooltipPos.y}px`,
          }}
        >
          {/* Tooltip 玻璃外框（默认在图表下方；下方可见空间不足时移到图表上方，见 chooseTrendTooltipPlacement） */}
          <div
            ref={tooltipBoxRef}
            className={cn(
              "absolute left-0 backdrop-blur-md bg-white/95 dark:bg-oai-gray-900/95 border border-oai-gray-200/50 dark:border-oai-gray-800/50 shadow-xl rounded-xl p-3.5 max-w-[280px] min-w-[220px] flex flex-col gap-2 animate-in fade-in zoom-in-95 duration-100",
              tooltipPos.flipDown ? "top-[10px]" : "bottom-[10px]",
              tooltipPos.maxHeight != null && "overflow-y-auto",
            )}
            style={{
              transform: `translateX(calc(-50% + ${tooltipPos.shiftX}px))`,
              ...(tooltipPos.maxHeight != null && { maxHeight: `${tooltipPos.maxHeight}px` }),
            }}
          >
            {/* 顶栏 */}
            <div className="flex items-center justify-between gap-2 border-b border-oai-gray-100 dark:border-oai-gray-800/80 pb-1.5">
              <span className="text-[11px] font-semibold text-oai-gray-500 dark:text-oai-gray-400">
                {hoveredBar.timeLabel}
              </span>
              {sessionDay && (
                <Link
                  ref={sessionLinkRef}
                  to={trendSessionsPath(sessionDay)}
                  onClick={onSessionDrilldown}
                  aria-label={copy("trend.monitor.sessions")}
                  className="-my-1 inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-sm py-1 text-[10px] leading-4 text-oai-gray-500 hover:text-oai-gray-800 focus-visible:outline focus-visible:outline-1 focus-visible:outline-offset-2 dark:text-oai-gray-400 dark:hover:text-oai-gray-200"
                >
                  {copy("nav.sessions")}
                  <ChevronRight aria-hidden="true" className="size-3 rtl:rotate-180" />
                </Link>
              )}
              {hoveredBar.kind === "predicted" && (
                <span className="text-[9px] font-semibold uppercase tracking-wider text-oai-gray-500 dark:text-oai-gray-400">
                  {copy("trend.monitor.predicted")}
                </span>
              )}
              {hoveredBar.kind === "unsynced" && (
                <span className="text-[9px] font-semibold uppercase tracking-wider text-oai-gray-500 dark:text-oai-gray-400">
                  {copy("trend.monitor.unsynced")}
                </span>
              )}
            </div>

            {/* 内容 */}
            <div className="flex flex-col gap-2">
              <div className="flex items-baseline gap-1">
                <span
                  title={formatTokensTooltip(hoveredBar.kind === "predicted" || hoveredBar.kind === "unsynced" ? hoveredBar.displayValue : hoveredBar.value)}
                  className="text-lg font-bold text-oai-gray-900 dark:text-white leading-none"
                >
                  {hoveredBar.kind === "predicted" || hoveredBar.kind === "unsynced"
                    ? `~${formatTokens(Math.round(hoveredBar.displayValue ?? 0))}`
                    : formatTokens(hoveredBar.value)}
                </span>
                <span className="text-[10px] text-oai-gray-500 dark:text-oai-gray-400 uppercase tracking-wider font-semibold">
                  {copy("heatmap.unit.tokens")}
                </span>
              </div>

              {hoveredBar.average != null && (
                <p className="text-[11px] tabular-nums text-oai-gray-500 dark:text-oai-gray-400">
                  {copy("trend.year.average")} <span className="font-semibold text-oai-gray-700 dark:text-oai-gray-200">{formatTokens(Math.round(hoveredBar.average))}</span>
                </p>
              )}

              {isZoom &&
                (hoveredBar.row?.total_cost_usd != null ||
                  Number(hoveredBar.row?.conversation_count) > 0) && (
                  <div className="flex items-center gap-3 text-[11px] text-oai-gray-500 dark:text-oai-gray-400">
                    {hoveredBar.row?.total_cost_usd != null && (
                      <span>
                        <span className="font-semibold text-oai-gray-700 dark:text-oai-gray-200">
                          {formatUsdCurrency(hoveredBar.row.total_cost_usd, { currency, rate })}
                        </span>{" "}
                        {copy("trend.zoom.tooltip.cost")}
                      </span>
                    )}
                    {Number(hoveredBar.row?.conversation_count) > 0 && (
                      <span>
                        <span className="font-semibold text-oai-gray-700 dark:text-oai-gray-200">
                          {Number(hoveredBar.row.conversation_count).toLocaleString()}
                        </span>{" "}
                        {copy("trend.zoom.tooltip.conversations")}
                      </span>
                    )}
                  </div>
                )}

              {hoveredBar.segments && hoveredBar.segments.length > 0 ? (
                <div className="mt-1.5 border-t border-oai-gray-100 dark:border-oai-gray-800/60 pt-2 flex flex-col gap-1.5">
                  <div className="text-[10px] font-semibold text-oai-gray-500 dark:text-oai-gray-400 uppercase tracking-wider">
                    {hoveredBar.segments[0].type === "model"
                      ? copy("heatmap.tooltip.model_breakdown")
                      : copy("heatmap.tooltip.token_breakdown")}
                  </div>
                  <div className="flex flex-col gap-2 max-h-[150px] overflow-y-auto pr-1.5 oai-scrollbar">
                    {hoveredBar.segments.map(({ name, value: val, type }) => {
                      const total = hoveredBar.value || 1;
                      const pct = Math.round((val / total) * 100);
                      const color =
                        type === "token_type" ? TOKEN_COLORS[name] : getModelColor(name);
                      return (
                        <div key={name} className="flex flex-col gap-1">
                          <div className="flex items-center justify-between text-[11px] gap-3">
                            <span
                              className="font-medium text-oai-gray-750 dark:text-oai-gray-200 truncate max-w-[130px]"
                              title={name}
                            >
                              {sessionDay && type === "model" ? (
                                <Link to={trendSessionsPath(sessionDay, name)} onClick={onSessionDrilldown}
                                  aria-label={copy("trend.monitor.model_sessions", { model: name })}
                                  className="underline decoration-oai-gray-300 underline-offset-2 hover:text-oai-gray-900 dark:decoration-oai-gray-600 dark:hover:text-oai-gray-100">{name}</Link>
                              ) : name}
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <span
                                title={formatTokensTooltip(val)}
                                className="font-mono text-oai-gray-900 dark:text-oai-gray-100 font-semibold"
                              >
                                {formatTokens(val)}
                              </span>
                              <span className="text-[9px] text-oai-gray-450 dark:text-oai-gray-400 min-w-[28px] text-right font-medium">
                                {pct}%
                              </span>
                            </div>
                          </div>
                          <div className="w-full h-1 bg-oai-gray-100 dark:bg-oai-gray-800/85 rounded-full overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all duration-300"
                              style={{
                                width: `${pct}%`,
                                backgroundColor: color,
                              }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
            {!pinned && <p className="text-[10px] text-oai-gray-500 dark:text-oai-gray-400">{copy("trend.monitor.pin_hint")}</p>}
          </div>

          {/* 倒三角小尾巴 */}
          <div
            className={cn(
              "absolute left-0 -translate-x-1/2 w-2.5 h-2.5 rotate-45 bg-white dark:bg-oai-gray-900 border-oai-gray-200/50 dark:border-oai-gray-800/50 shadow-sm",
              tooltipPos.flipDown ? "top-[6px] border-l border-t" : "bottom-[6px] border-r border-b",
            )}
            style={tooltipPos.flipDown ? { marginTop: "1px" } : { marginBottom: "1px" }}
          />
        </div>
      )}

      {isZoomOpen && zoomConfig && (
        <TrendMonitorZoomModal
          zoomConfig={zoomConfig}
          period={period}
          from={from}
          to={to}
          timeZoneLabel={timeZoneLabel}
          yearRows={hasYear ? yearRows : null}
          startWithYear={isYear}
          onClose={() => setIsZoomOpen(false)}
          renderChart={(chartProps) => (
            <TrendMonitor embedded isZoom chartHeightClass="h-full" {...chartProps} />
          )}
        />
      )}
    </div>
  );
}
