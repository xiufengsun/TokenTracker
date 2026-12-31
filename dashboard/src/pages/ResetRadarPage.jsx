import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Bell,
  BellOff,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
} from "lucide-react";
import { copy, getCopyLocale } from "../lib/copy";
import { cn } from "../lib/cn";
import { isLocalDashboardHost } from "../lib/host-mode";
import { isNativeEmbed, postNativeMessage } from "../lib/native-bridge.js";
import {
  RADAR_CACHE_STORAGE_KEY,
  dispatchResetRadarUpdated,
  resolveEventStage,
  sendWebResetRadarAlerts,
} from "../lib/reset-radar-alerts.js";
import { useResetRadarAlertPrefs } from "../hooks/use-reset-radar-alert-prefs.js";
import { useLocale } from "../hooks/useLocale.js";
import { radarLanguage, subscribeRadarTranslationReady, watchRadarTranslation } from "../lib/reset-radar-translation.js";
import { Control } from "../ui/components/GlassControls.jsx";
import { SegmentedControl } from "../components/settings/Controls.jsx";
import { RadarScopeCanvas } from "../components/RadarScopeCanvas.jsx";
import { ProviderIcon } from "../ui/dashboard/components/ProviderIcon.jsx";
import { FadeIn } from "../ui/foundation/FadeIn.jsx";

const PUBLIC_RADAR_FALLBACK_URL = "https://api.tokentracker.cc/functions/tokentracker-reset-radar";
const RESET_BEACON_URL = "https://resetbeacon.com";
const MACOS_NOTIFICATION_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.notifications";
const PROVIDER_FILTERS = ["all", "codex", "claude", "antigravity"];
const MAX_STALE_RETRIES = 2;

const PROVIDER_LABELS = {
  codex: "Codex",
  claude: "Claude",
  antigravity: "Antigravity",
};

function safeHttpUrl(raw, fallback = null) {
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // Reject invalid or non-http(s) URLs.
  }
  return fallback;
}

const SKELETON_ROWS = [
  { dateW: "w-12", titleW: "w-28", lineW: "w-4/5" },
  { dateW: "w-12", titleW: "w-24", lineW: "w-3/4" },
  { dateW: "w-12", titleW: "w-36", lineW: "w-2/3" },
  { dateW: "w-12", titleW: "w-24", lineW: "w-5/6" },
  { dateW: "w-12", titleW: "w-32", lineW: "w-3/5" },
];

function readCachedPayload() {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(RADAR_CACHE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && parsed.schema_version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

function writeCachedPayload(data) {
  if (typeof window === "undefined") return;
  const isHealthy =
    data?.upstream_ok === true ||
    Number(data?.healthy_sources ?? 0) > 0 ||
    (Array.isArray(data?.sources) && data.sources.some((s) => s?.ok));
  if (!isHealthy) return;
  try {
    window.localStorage.setItem(RADAR_CACHE_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Ignore storage errors.
  }
}

function toMonthKey(year, monthIndex) {
  return `${year}-${String(monthIndex + 1).padStart(2, "0")}`;
}

function toDateKey(year, monthIndex, day) {
  return `${year}-${String(monthIndex + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function getLocalTodayKey(date = new Date()) {
  return toDateKey(date.getFullYear(), date.getMonth(), date.getDate());
}

/**
 * Derive a single canonical local-timezone YYYY-MM-DD key from each record so
 * calendar dots and event-log dates always agree regardless of UTC offset.
 */
function resolveLocalDateKey(item) {
  const iso = item?.announced_at;
  if (iso) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) {
      const local = new Date(ms);
      return toDateKey(local.getFullYear(), local.getMonth(), local.getDate());
    }
  }
  return typeof item?.date === "string" ? item.date.slice(0, 10) : "";
}

function parseDateKeyLocal(dateKey) {
  if (typeof dateKey !== "string" || dateKey.length < 10) return null;
  const year = Number(dateKey.slice(0, 4));
  const month = Number(dateKey.slice(5, 7)) - 1;
  const day = Number(dateKey.slice(8, 10));
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  return new Date(year, month, day, 12, 0, 0);
}

function formatLocalTimestamp(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  try {
    return new Intl.DateTimeFormat(getCopyLocale(), {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

function formatLocalTimeOnly(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  try {
    return new Intl.DateTimeFormat(getCopyLocale(), {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(ms));
  } catch {
    return "";
  }
}

function formatDateKeyShort(dateKey) {
  const local = parseDateKeyLocal(dateKey);
  if (!local) return dateKey || "";
  try {
    return new Intl.DateTimeFormat(getCopyLocale(), {
      month: "short",
      day: "numeric",
    }).format(local);
  } catch {
    return dateKey || "";
  }
}

function formatDateKeyFull(dateKey) {
  const local = parseDateKeyLocal(dateKey);
  if (!local) return dateKey || "";
  try {
    return new Intl.DateTimeFormat(getCopyLocale(), {
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(local);
  } catch {
    return dateKey || "";
  }
}

function formatMonthLabel(year, monthIndex) {
  const d = new Date(Date.UTC(year, monthIndex, 15));
  try {
    return new Intl.DateTimeFormat(getCopyLocale(), {
      year: "numeric",
      month: "long",
      timeZone: "UTC",
    }).format(d);
  } catch {
    return `${year}-${String(monthIndex + 1).padStart(2, "0")}`;
  }
}

function getWeekdayLabels() {
  const locale = getCopyLocale();
  const labels = [];
  // 2026-02-01 is Sunday.
  for (let i = 0; i < 7; i += 1) {
    const d = new Date(Date.UTC(2026, 1, 1 + i));
    try {
      labels.push(
        new Intl.DateTimeFormat(locale, { weekday: "narrow", timeZone: "UTC" }).format(d),
      );
    } catch {
      labels.push(String(i));
    }
  }
  return labels;
}

function buildCalendarCells(year, monthIndex) {
  const firstDow = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const prevMonthDays = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate();
  const cells = [];

  for (let i = firstDow - 1; i >= 0; i -= 1) {
    const day = prevMonthDays - i;
    const prevDate = new Date(Date.UTC(year, monthIndex - 1, day));
    cells.push({
      key: toDateKey(prevDate.getUTCFullYear(), prevDate.getUTCMonth(), day),
      day,
      inMonth: false,
    });
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    cells.push({
      key: toDateKey(year, monthIndex, day),
      day,
      inMonth: true,
    });
  }
  const trailing = (7 - (cells.length % 7)) % 7;
  for (let day = 1; day <= trailing; day += 1) {
    const nextDate = new Date(Date.UTC(year, monthIndex + 1, day));
    cells.push({
      key: toDateKey(nextDate.getUTCFullYear(), nextDate.getUTCMonth(), day),
      day,
      inMonth: false,
    });
  }
  return cells;
}

function summarizeDayItems(dayItems) {
  const hasItems = dayItems.length !== 0;
  let hasCodexSuccess = false;
  let hasClaude = false;
  let hasAntigravity = false;
  for (const item of dayItems) {
    if (item.status === "missed") continue;
    if (item.provider === "claude") hasClaude = true;
    else if (item.provider === "antigravity") hasAntigravity = true;
    else hasCodexSuccess = true;
  }
  const hasLanded = hasCodexSuccess || hasClaude || hasAntigravity;
  return {
    hasItems,
    hasLanded,
    hasCodexSuccess,
    hasClaude,
    hasAntigravity,
    hasMissedOnly: hasItems && !hasLanded,
  };
}

function groupHistoryByDate(items) {
  const groups = [];
  const map = new Map();
  for (const item of items) {
    const dateKey = item._localDate || resolveLocalDateKey(item);
    if (!dateKey) continue;
    let group = map.get(dateKey);
    if (!group) {
      group = { dateKey, items: [] };
      map.set(dateKey, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

function stageTheme(stage) {
  if (stage === "confirmed") {
    return {
      dot: "bg-emerald-300",
      ping: "bg-emerald-400",
      badge: "bg-emerald-400/15 text-emerald-200 ring-1 ring-emerald-300/30 backdrop-blur-sm",
      label: copy("radar.stage.confirmed"),
    };
  }
  if (stage === "rolling_out") {
    return {
      dot: "bg-amber-300",
      ping: "bg-amber-300",
      badge: "bg-white/[0.08] text-amber-200 ring-1 ring-amber-300/30 backdrop-blur-sm",
      label: copy("radar.stage.rolling_out"),
    };
  }
  return {
    dot: "bg-sky-300",
    ping: "bg-sky-300",
    badge: "bg-white/[0.08] text-sky-200 ring-1 ring-sky-300/30 backdrop-blur-sm",
    label: copy("radar.stage.announced"),
  };
}

function historyStatusMeta(status) {
  if (status === "completed") {
    return {
      isMissed: false,
      dot: "bg-emerald-500",
      pill: "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
      label: copy("radar.status.completed"),
    };
  }
  if (status === "recorded") {
    return {
      isMissed: false,
      dot: "bg-sky-500",
      pill: "bg-sky-500/10 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300",
      label: copy("radar.status.recorded"),
    };
  }
  if (status === "missed") {
    return {
      isMissed: true,
      dot: "bg-oai-gray-300 dark:bg-oai-gray-600",
      pill: "text-oai-gray-400 dark:text-oai-gray-500",
      label: copy("radar.status.missed"),
    };
  }
  if (status === "in_progress") {
    return {
      isMissed: false,
      dot: "bg-amber-500",
      pill: "bg-amber-500/10 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
      label: copy("radar.status.in_progress"),
    };
  }
  return {
    isMissed: false,
    dot: "bg-sky-500",
    pill: "bg-sky-500/10 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300",
    label: copy("radar.status.scheduled"),
  };
}

function providerIconKey(provider) {
  if (provider === "codex") return "CODEX";
  if (provider === "claude") return "CLAUDE";
  if (provider === "antigravity") return "ANTIGRAVITY";
  return "CODEX";
}

function providerDisplayName(provider) {
  return PROVIDER_LABELS[provider] || PROVIDER_LABELS.codex;
}

function providerFilterLabel(key) {
  if (key === "codex") return PROVIDER_LABELS.codex;
  if (key === "claude") return PROVIDER_LABELS.claude;
  if (key === "antigravity") return PROVIDER_LABELS.antigravity;
  return copy("radar.filter.all");
}

function TopScanBar({ active }) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-3 top-0 z-20 h-0.5 overflow-hidden rounded-full transition-opacity duration-200",
        active ? "opacity-100" : "opacity-0",
      )}
      aria-hidden
    >
      {active ? (
        <div className="tt-radar-scan-bar absolute inset-y-0 w-1/3 rounded-full bg-emerald-500/80 dark:bg-emerald-400/80" />
      ) : null}
    </div>
  );
}

function useRadarTranslation(summary, title = "") {
  const { resolvedLocale } = useLocale();
  const fields = useMemo(() => [summary || "", title || ""], [summary, title]);
  const [translationState, setTranslationState] = useState(null);
  const result = translationState?.fields === fields && translationState.locale === resolvedLocale
    ? translationState.result : null;
  const stop = useRef();

  const start = useCallback((activated) => {
    stop.current?.();
    const update = (result) => setTranslationState({ fields, locale: resolvedLocale, result });
    if (activated || !/^en\b/i.test(resolvedLocale)) update({ status: "loading" });
    stop.current = watchRadarTranslation(fields, resolvedLocale, update, activated);
  }, [fields, resolvedLocale]);

  useEffect(() => {
    start(false);
    return () => stop.current?.();
  }, [start]);

  useEffect(() => {
    if (result?.status !== "downloadable" && result?.status !== "downloading") return undefined;
    return subscribeRadarTranslationReady((target) => {
      if (target === radarLanguage(resolvedLocale)) start(false);
    });
  }, [result?.status, resolvedLocale, start]);

  const translated = result?.status === "translated" && !result.original;
  const [shownSummary, shownTitle] = translated ? result.fields : fields;
  return {
    summary: shownSummary,
    title: shownTitle,
    lang: translated ? resolvedLocale : result?.sourceLanguage,
    control: result && (
      <RadarTranslationControl
        result={result}
        onRetry={() => start(true)}
        onToggle={() => setTranslationState({ fields, locale: resolvedLocale, result: { ...result, original: !result.original } })}
      />
    ),
  };
}

function RadarTranslationControl({ result, onRetry, onToggle }) {
  const { status, original } = result;
  const ready = status === "translated";
  let label = copy("radar.translation.retry");
  if (status === "downloadable") label = copy("radar.translation.translate");
  if (ready) label = original ? copy("radar.translation.show") : copy("radar.translation.original");
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-xs" aria-live="polite">
      {status === "loading" && copy("radar.translation.loading")}
      {status === "unavailable" && copy("radar.translation.unavailable")}
      {status === "downloading" && copy("radar.translation.downloading")}
      {status !== "loading" && (
        <button
          type="button"
          className="tt-focus-ring rounded py-1 font-medium underline underline-offset-2"
          aria-pressed={ready ? Boolean(original) : undefined}
          onClick={ready ? onToggle : onRetry}
        >
          {label}
        </button>
      )}
    </span>
  );
}

function RadarHeroSignalRow({ event }) {
  const translation = useRadarTranslation(event.summary, event.title);
  const theme = stageTheme(resolveEventStage(event));
  const effectiveLabel = formatLocalTimestamp(event.effective_at);
  const safeSourceUrl = safeHttpUrl(event.source_url);

  return (
    <div className="flex min-h-[152px] items-center px-5 py-5 sm:min-h-[164px] sm:px-7 sm:py-6">
      <div className="flex max-w-[540px] min-w-0 items-start gap-4">
        <div className="tt-radar-hero-icon mt-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-xl">
          <ProviderIcon provider={providerIconKey(event.provider)} size={21} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 lang={translation.lang} dir="auto" className="text-[15px] font-semibold tracking-tight text-white">
              {translation.title}
            </h2>
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium",
                theme.badge,
              )}
            >
              <span className="relative flex h-1.5 w-1.5" aria-hidden>
                <span
                  className={cn(
                    "absolute inline-flex h-full w-full animate-ping motion-reduce:hidden rounded-full opacity-75",
                    theme.ping,
                  )}
                />
                <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", theme.dot)} />
              </span>
              <span>{theme.label}</span>
            </span>
          </div>
          <p lang={translation.lang} dir="auto" className="mt-1.5 text-pretty text-[13px] leading-relaxed text-emerald-50/75">
            {translation.summary}
          </p>
          <div className="mt-3.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
            {effectiveLabel ? (
              <span className="tabular-nums text-emerald-100/75">
                {copy("radar.event.effective_at", { time: effectiveLabel })}
              </span>
            ) : null}
            {safeSourceUrl ? (
              <a
                href={safeSourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="tt-radar-hero-link tt-focus-ring group/link inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium text-emerald-200 no-underline transition-colors hover:text-emerald-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500"
              >
                <span>{event.source_handle}</span>
                <ArrowUpRight
                  className="h-3 w-3 opacity-75 transition-transform duration-150 group-hover/link:-translate-y-0.5 group-hover/link:translate-x-0.5 group-hover/link:opacity-100"
                  aria-hidden
                />
              </a>
            ) : null}
            {translation.control && <span className="text-emerald-100">{translation.control}</span>}
          </div>
        </div>
      </div>
    </div>
  );
}

function CalendarDayCell({ cell, dayItems, isSelected, isToday, onToggle }) {
  const {
    hasItems,
    hasLanded,
    hasCodexSuccess,
    hasClaude,
    hasAntigravity,
    hasMissedOnly,
  } = summarizeDayItems(dayItems);
  const clickable = cell.inMonth && hasItems;
  const fullDateLabel = formatDateKeyFull(cell.key);
  const cellAriaLabel = hasItems
    ? `${fullDateLabel}, ${copy("radar.calendar.count", { count: dayItems.length })}`
    : fullDateLabel;

  let surfaceClass = "text-oai-gray-500 dark:text-oai-gray-400";
  if (!cell.inMonth) {
    surfaceClass = "text-oai-gray-300/75 dark:text-oai-gray-700/80";
  } else if (isSelected) {
    surfaceClass = "cursor-pointer bg-oai-black font-semibold text-white dark:bg-white dark:text-oai-black";
  } else if (hasLanded) {
    if (hasCodexSuccess) {
      surfaceClass =
        "cursor-pointer bg-emerald-500/[0.09] font-semibold text-oai-black hover:bg-emerald-500/[0.16] dark:bg-emerald-500/[0.15] dark:text-white dark:hover:bg-emerald-500/[0.24]";
    } else if (hasAntigravity) {
      surfaceClass =
        "cursor-pointer bg-sky-500/[0.10] font-semibold text-oai-black hover:bg-sky-500/[0.18] dark:bg-sky-500/[0.16] dark:text-white dark:hover:bg-sky-500/[0.25]";
    } else {
      surfaceClass =
        "cursor-pointer bg-amber-500/[0.10] font-semibold text-oai-black hover:bg-amber-500/[0.18] dark:bg-amber-500/[0.16] dark:text-white dark:hover:bg-amber-500/[0.25]";
    }
  } else if (hasMissedOnly) {
    surfaceClass =
      "cursor-pointer font-medium text-oai-gray-700 hover:bg-oai-gray-200/70 dark:text-oai-gray-300 dark:hover:bg-oai-gray-800/80";
  }

  return (
    <button
      type="button"
      disabled={!clickable}
      onClick={clickable ? () => onToggle(cell.key) : undefined}
      aria-label={cellAriaLabel}
      aria-pressed={clickable ? isSelected : undefined}
      className={cn(
        "tt-focus-ring relative flex h-11 flex-col items-center justify-center rounded-xl text-[13px] tabular-nums transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500",
        surfaceClass,
        isToday &&
          !isSelected &&
          "font-semibold text-oai-black ring-1 ring-inset ring-oai-black/25 dark:text-white dark:ring-white/30",
      )}
    >
      <span className="leading-none">{cell.day}</span>
      <span className="mt-1.5 flex h-1.5 items-center justify-center gap-1" aria-hidden>
        {cell.inMonth && hasCodexSuccess ? (
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              isSelected ? "bg-emerald-300 dark:bg-emerald-600" : "bg-emerald-500",
            )}
          />
        ) : null}
        {cell.inMonth && hasClaude ? (
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              isSelected ? "bg-amber-300 dark:bg-amber-600" : "bg-amber-500",
            )}
          />
        ) : null}
        {cell.inMonth && hasAntigravity ? (
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              isSelected ? "bg-sky-300 dark:bg-sky-600" : "bg-sky-500",
            )}
          />
        ) : null}
        {cell.inMonth && hasMissedOnly ? (
          <span
            className={cn(
              "h-1 w-1 rounded-full",
              isSelected ? "bg-white/60 dark:bg-oai-black/50" : "bg-oai-gray-400/80 dark:bg-oai-gray-500",
            )}
          />
        ) : null}
      </span>
    </button>
  );
}

function HistoryEntryRow({ item }) {
  const translation = useRadarTranslation(item.summary, item.title);
  const st = historyStatusMeta(item.status);
  const href = safeHttpUrl(item.source_url) || safeHttpUrl(item.evidence_url) || RESET_BEACON_URL;
  const timeText = formatLocalTimeOnly(item.announced_at);
  const heading = translation.title || providerDisplayName(item.provider);

  return (
    <div className="py-1">
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="tt-focus-ring group block rounded-xl px-2.5 py-2.5 text-inherit no-underline transition-colors duration-150 hover:bg-oai-gray-50 dark:hover:bg-oai-gray-800/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500"
      >
        <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className={cn("shrink-0", st.isMissed && "opacity-60")}>
              <ProviderIcon provider={providerIconKey(item.provider)} size={16} />
            </span>
            <span
              lang={item.title ? translation.lang : undefined}
              dir="auto"
              className={cn(
                "text-[13px] tracking-tight sm:truncate",
                st.isMissed
                  ? "font-medium text-oai-gray-600 dark:text-oai-gray-400"
                  : "font-semibold text-oai-black dark:text-white",
              )}
            >
              {heading}
            </span>
            {st.isMissed ? (
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-oai-gray-400 dark:text-oai-gray-500">
                <span className={cn("h-1 w-1 rounded-full", st.dot)} aria-hidden />
                <span>{st.label}</span>
              </span>
            ) : (
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium",
                  st.pill,
                )}
              >
                <span className={cn("h-1.5 w-1.5 rounded-full", st.dot)} aria-hidden />
                <span>{st.label}</span>
              </span>
            )}
          </div>

          <div className="hidden shrink-0 items-center gap-2 text-xs tabular-nums text-oai-gray-400 dark:text-oai-gray-500 sm:flex">
            {timeText ? <span>{timeText}</span> : null}
            <span className="inline-flex items-center gap-0.5 font-medium transition-colors group-hover:text-oai-black dark:group-hover:text-white">
              <span>{item.source_handle}</span>
              <ArrowUpRight
                className="h-3.5 w-3.5 opacity-50 transition-all duration-150 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:opacity-100"
                aria-hidden
              />
            </span>
          </div>
        </div>

        <p
          lang={translation.lang}
          dir="auto"
          className={cn(
            "mt-1.5 line-clamp-2 max-w-[65ch] pl-6 text-pretty text-[13px] leading-relaxed",
            st.isMissed
              ? "text-oai-gray-500 dark:text-oai-gray-400/90"
              : "text-oai-gray-700 dark:text-oai-gray-300",
          )}
        >
          {translation.summary}
        </p>

        <div className="mt-1.5 flex items-center gap-2 pl-6 text-[11px] tabular-nums text-oai-gray-400 dark:text-oai-gray-500 sm:hidden">
          {timeText ? <span>{timeText}</span> : null}
          <span className="inline-flex items-center gap-0.5 font-medium">
            <span>{item.source_handle}</span>
            <ArrowUpRight className="h-3 w-3 opacity-60" aria-hidden />
          </span>
        </div>
      </a>
      {translation.control && (
        <div className="pl-[34px] text-oai-gray-600 dark:text-oai-gray-300">{translation.control}</div>
      )}
    </div>
  );
}

export function ResetRadarPage() {
  const { resolvedLocale } = useLocale();
  const [payload, setPayload] = useState(() => readCachedPayload());
  const [loading, setLoading] = useState(() => payload === null);
  const [refreshing, setRefreshing] = useState(false);
  const [providerFilter, setProviderFilter] = useState("all");
  const alerts = useResetRadarAlertPrefs();

  const [todayKey, setTodayKey] = useState(() => getLocalTodayKey());
  const todayYear = Number(todayKey.slice(0, 4));
  const todayMonth = Number(todayKey.slice(5, 7)) - 1;
  const [viewYear, setViewYear] = useState(() => todayYear);
  const [viewMonth, setViewMonth] = useState(() => todayMonth);
  const [selectedDate, setSelectedDate] = useState(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef(null);
  const staleRetryRef = useRef(null);
  const staleRetryCountRef = useRef(0);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    let midnightTimer = null;

    const syncToday = () => {
      const nextKey = getLocalTodayKey();
      setTodayKey((prev) => (prev === nextKey ? prev : nextKey));
    };

    const scheduleNextMidnight = () => {
      window.clearTimeout(midnightTimer);
      const now = new Date();
      const nextMidnight = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate() + 1,
        0,
        0,
        1,
        0,
      );
      const delay = Math.max(1000, nextMidnight.getTime() - now.getTime());
      midnightTimer = window.setTimeout(() => {
        syncToday();
        scheduleNextMidnight();
      }, delay);
    };

    const onVisibilityChange = () => {
      if (!document.hidden) {
        syncToday();
        scheduleNextMidnight();
      }
    };

    scheduleNextMidnight();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearTimeout(midnightTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  const loadFeed = useCallback(async (force = false, { isStaleRetry = false } = {}) => {
    if (!isStaleRetry) {
      staleRetryCountRef.current = 0;
    }
    if (staleRetryRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(staleRetryRef.current);
      staleRetryRef.current = null;
    }
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;

    setRefreshing(true);
    const endpoint = isLocalDashboardHost()
      ? `/functions/tokentracker-reset-radar${force ? "?refresh=1" : ""}`
      : `${PUBLIC_RADAR_FALLBACK_URL}${force ? "?refresh=1" : ""}`;
    try {
      const res = await fetch(endpoint, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (res.ok) {
        const data = await res.json();
        if (!mountedRef.current || requestSeqRef.current !== seq || controller.signal.aborted) {
          return;
        }
        setPayload(data);
        writeCachedPayload(data);
        dispatchResetRadarUpdated(data);
        if (data?.stale && !force && typeof window !== "undefined") {
          if (staleRetryCountRef.current < MAX_STALE_RETRIES) {
            staleRetryCountRef.current += 1;
            staleRetryRef.current = window.setTimeout(() => {
              staleRetryRef.current = null;
              if (mountedRef.current) {
                void loadFeed(false, { isStaleRetry: true });
              }
            }, 2200);
          }
        } else {
          staleRetryCountRef.current = 0;
        }
      }
    } catch {
      // Keep cached payload or fall back to offline state.
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadFeed(false);
    const id = window.setInterval(() => void loadFeed(false), 5 * 60_000);
    return () => {
      mountedRef.current = false;
      window.clearInterval(id);
      if (staleRetryRef.current !== null) {
        window.clearTimeout(staleRetryRef.current);
        staleRetryRef.current = null;
      }
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, [loadFeed]);

  const rawEvents = useMemo(() => {
    const list = Array.isArray(payload?.events) ? payload.events : [];
    const nowMs = Date.now();
    return list
      .filter((ev) => ev && typeof ev === "object")
      .map((ev) => ({
        ...ev,
        stage: resolveEventStage(ev, nowMs),
      }));
  }, [payload]);

  useEffect(() => {
    if (alerts.enabled && rawEvents.length !== 0) {
      sendWebResetRadarAlerts(rawEvents);
    }
  }, [alerts.enabled, rawEvents]);

  const normalizedHistory = useMemo(() => {
    const list = Array.isArray(payload?.history) ? payload.history : [];
    return list.map((item) => ({
      ...item,
      _localDate: resolveLocalDateKey(item),
    }));
  }, [payload]);

  const activeEvents = useMemo(
    () =>
      providerFilter === "all"
        ? rawEvents
        : rawEvents.filter((ev) => ev.provider === providerFilter),
    [rawEvents, providerFilter],
  );

  const filteredHistory = useMemo(
    () =>
      providerFilter === "all"
        ? normalizedHistory
        : normalizedHistory.filter((item) => item.provider === providerFilter),
    [normalizedHistory, providerFilter],
  );

  const historyByDate = useMemo(() => {
    const map = new Map();
    for (const item of filteredHistory) {
      const key = item._localDate;
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(item);
    }
    return map;
  }, [filteredHistory]);

  const currentMonthKey = toMonthKey(viewYear, viewMonth);

  const monthItems = useMemo(
    () => filteredHistory.filter((item) => item._localDate.startsWith(currentMonthKey)),
    [filteredHistory, currentMonthKey],
  );

  const monthLandedCount = useMemo(
    () => monthItems.filter((item) => item.status !== "missed").length,
    [monthItems],
  );

  const visibleHistory = useMemo(() => {
    if (selectedDate) return historyByDate.get(selectedDate) || [];
    return monthItems;
  }, [selectedDate, historyByDate, monthItems]);

  const visibleGroups = useMemo(() => groupHistoryByDate(visibleHistory), [visibleHistory]);

  const latestRecordMonth = useMemo(() => {
    let maxDate = "";
    for (const item of filteredHistory) {
      const d = item?._localDate || "";
      if (d.length >= 7 && d > maxDate) {
        maxDate = d;
      }
    }
    if (!maxDate) return null;
    const y = Number(maxDate.slice(0, 4));
    const m = Number(maxDate.slice(5, 7)) - 1;
    if (!Number.isFinite(y) || !Number.isFinite(m)) return null;
    return { year: y, month: m };
  }, [filteredHistory]);

  const calendarCells = useMemo(() => buildCalendarCells(viewYear, viewMonth), [viewYear, viewMonth]);
  const weekdayLabels = useMemo(() => getWeekdayLabels(), [resolvedLocale]);
  const filterOptions = useMemo(
    () =>
      PROVIDER_FILTERS.map((key) => ({
        value: key,
        label: providerFilterLabel(key),
      })),
    [resolvedLocale],
  );

  const sources = Array.isArray(payload?.sources) ? payload.sources : [];
  const onlineSources = sources.filter((s) => s.ok);
  const isSourceOnline = Boolean(onlineSources.length || Number(payload?.healthy_sources ?? 0));
  const updatedLabel = formatLocalTimestamp(payload?.fetched_at);

  const handleFilterChange = useCallback((next) => {
    setProviderFilter(next);
    setSelectedDate(null);
  }, []);

  const handleRefresh = useCallback(() => {
    void loadFeed(true);
  }, [loadFeed]);

  const handleToggleAlerts = useCallback(() => {
    void alerts.setEnabled(!alerts.enabled);
  }, [alerts]);

  const openNotificationSettings = useCallback(() => {
    if (!isNativeEmbed()) return;
    postNativeMessage({
      type: "action",
      name: "openURL",
      value: MACOS_NOTIFICATION_SETTINGS_URL,
    });
  }, []);

  const shiftMonth = useCallback(
    (delta) => {
      const d = new Date(Date.UTC(viewYear, viewMonth + delta, 1));
      setViewYear(d.getUTCFullYear());
      setViewMonth(d.getUTCMonth());
      setSelectedDate(null);
    },
    [viewYear, viewMonth],
  );

  const jumpToMonth = useCallback((year, month) => {
    setViewYear(year);
    setViewMonth(month);
    setSelectedDate(null);
  }, []);

  const jumpToToday = useCallback(() => {
    jumpToMonth(todayYear, todayMonth);
  }, [jumpToMonth, todayYear, todayMonth]);

  const toggleDateSelection = useCallback((dateKey) => {
    setSelectedDate((prev) => (prev === dateKey ? null : dateKey));
  }, []);

  const clearSelectedDate = useCallback(() => {
    setSelectedDate(null);
  }, []);

  const jumpToLatestMonth = useCallback(() => {
    if (!latestRecordMonth) return;
    jumpToMonth(latestRecordMonth.year, latestRecordMonth.month);
  }, [latestRecordMonth, jumpToMonth]);

  const isViewingCurrentMonth = viewYear === todayYear && viewMonth === todayMonth;
  const showJumpLatest =
    Boolean(latestRecordMonth) &&
    (latestRecordMonth.year !== viewYear || latestRecordMonth.month !== viewMonth);

  const hasConfirmedActive = activeEvents.some((ev) => ev.stage === "confirmed");
  const radarMode = hasConfirmedActive ? "pulse" : "sweep";
  const radarSpeed = refreshing ? 1.85 : activeEvents.length !== 0 ? 1.0 : 0.72;
  const radarTargets = activeEvents.length !== 0 ? Math.min(8, activeEvents.length + 5) : 5;

  const alertButtonLabel = alerts.enabled
    ? copy("radar.alert.disable")
    : copy("radar.alert.enable");
  const showBlockedHint = alerts.enabled && alerts.permissionBlocked;
  const nativeEmbed = isNativeEmbed();

  const subtitleText = isSourceOnline
    ? updatedLabel
      ? copy("radar.source.updated", { updatedAt: updatedLabel })
      : ""
    : loading || refreshing
      ? copy("radar.feed.loading")
      : copy("radar.source.offline");

  return (
    <div className="flex flex-1 flex-col font-oai text-oai-black antialiased dark:text-oai-white">
      <main className="flex-1 pb-12 pt-8 sm:pb-16 sm:pt-10">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <FadeIn y={6}>
            {/* A plain div, not a <header> element: the macOS app injects
                `.native-app header { padding-top: 36px }`, which would push this
                title below every other page's. */}
            <div className="mb-7 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
              <div className="min-w-0">
                <h1 className="text-balance text-2xl font-semibold tracking-tight text-oai-black dark:text-white sm:text-4xl">
                  {copy("radar.page.title")}
                </h1>
                {subtitleText ? (
                  <div className="mt-2 flex items-center gap-2 text-xs text-oai-gray-500 dark:text-oai-gray-400 sm:text-sm">
                    <span className="relative flex h-2 w-2 shrink-0" aria-hidden>
                      {loading || refreshing ? (
                        <span className="absolute inline-flex h-full w-full animate-ping motion-reduce:hidden rounded-full bg-emerald-400 opacity-75" />
                      ) : null}
                      <span
                        className={cn(
                          "relative inline-flex h-2 w-2 rounded-full",
                          isSourceOnline
                            ? "bg-emerald-500"
                            : loading || refreshing
                              ? "bg-emerald-400"
                              : "bg-oai-gray-300 dark:bg-oai-gray-700",
                        )}
                      />
                    </span>
                    <span className="tabular-nums">{subtitleText}</span>
                  </div>
                ) : null}
                {showBlockedHint ? (
                  nativeEmbed ? (
                    <button
                      type="button"
                      onClick={openNotificationSettings}
                      className="tt-focus-ring mt-1.5 inline-flex items-center gap-1 rounded text-left text-xs font-medium text-amber-700 transition-colors hover:text-amber-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:text-amber-400 dark:hover:text-amber-300"
                    >
                      <span>{copy("radar.alert.blocked")}</span>
                      <ArrowUpRight className="h-3 w-3 shrink-0" aria-hidden />
                    </button>
                  ) : (
                    <p className="mt-1.5 text-xs font-medium text-amber-700 dark:text-amber-400">
                      {copy("radar.alert.blocked")}
                    </p>
                  )
                ) : null}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <SegmentedControl
                  value={providerFilter}
                  ariaLabel={copy("radar.filter.label")}
                  onChange={handleFilterChange}
                  options={filterOptions}
                />
                <Control
                  type="button"
                  onClick={handleToggleAlerts}
                  aria-label={alertButtonLabel}
                  title={alertButtonLabel}
                  aria-pressed={alerts.enabled}
                  className={cn(
                    "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-oai-gray-200 transition-colors hover:bg-oai-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:border-oai-gray-800 dark:hover:bg-oai-gray-800",
                    alerts.enabled && alerts.permissionBlocked
                      ? "text-amber-600 dark:text-amber-400"
                      : alerts.enabled
                        ? "text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300"
                        : "text-oai-gray-500 hover:text-oai-black dark:text-oai-gray-400 dark:hover:text-white",
                  )}
                >
                  {alerts.enabled ? (
                    <Bell className="h-4 w-4" aria-hidden />
                  ) : (
                    <BellOff className="h-4 w-4" aria-hidden />
                  )}
                </Control>
                <Control
                  type="button"
                  disabled={refreshing}
                  aria-label={copy("radar.action.refresh")}
                  title={copy("radar.action.refresh")}
                  onClick={handleRefresh}
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-oai-gray-200 text-oai-gray-600 transition-colors hover:bg-oai-gray-100 hover:text-oai-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 disabled:opacity-50 dark:border-oai-gray-800 dark:text-oai-gray-400 dark:hover:bg-oai-gray-800 dark:hover:text-white"
                >
                  <RefreshCw className={cn("h-4 w-4", refreshing && "animate-spin")} aria-hidden />
                </Control>
              </div>
            </div>

          {/* Dark Obsidian Optical Radar Hero & Active Signals */}
          <section
            className="tt-radar-hero mb-6 overflow-hidden rounded-2xl text-white"
            aria-label={copy("radar.feed.title")}
          >
            <TopScanBar active={loading || refreshing} />

            {/* Full-fidelity React Bits WebGL2 phosphor radar stage */}
            <div
              className="tt-radar-hero-stage pointer-events-none absolute inset-0 z-0 opacity-75 sm:opacity-100"
              aria-hidden="true"
            >
              <RadarScopeCanvas
                mode={radarMode}
                speed={radarSpeed}
                targets={radarTargets}
                tilt={42}
                scale={1.58}
                centerX={0.77}
                centerY={0.62}
                ringCount={6}
                spokeCount={12}
                clutter={0.3}
                glow={1.25}
                brightness={1.12}
                gridOpacity={0.92}
                trail={0.42}
                fade={0.24}
                grain={0.03}
                opacity={1}
              />
            </div>

            <div className="relative z-10">
              {loading ? (
                <div
                  aria-busy="true"
                  aria-label={copy("radar.feed.loading")}
                  className="flex min-h-[152px] items-center gap-4 px-5 py-5 sm:min-h-[164px] sm:px-7"
                >
                  <div className="h-11 w-11 shrink-0 animate-pulse rounded-xl bg-white/[0.08]" />
                  <div className="flex-1 space-y-2.5">
                    <div className="h-4 w-48 animate-pulse rounded bg-white/[0.12]" />
                    <div className="h-3.5 w-80 max-w-full animate-pulse rounded bg-white/[0.07]" />
                  </div>
                </div>
              ) : null}

              {!loading && activeEvents.length === 0 ? (
                <div className="flex min-h-[132px] items-center gap-4 px-5 py-5 sm:min-h-[144px] sm:px-7">
                  <div className="tt-radar-hero-icon flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-emerald-300">
                    <CheckCircle2 className="h-4 w-4" aria-hidden />
                  </div>
                  <p className="text-sm font-medium text-emerald-50/90">
                    {copy("radar.feed.empty")}
                  </p>
                </div>
              ) : null}

              {!loading && activeEvents.length !== 0 ? (
                <div className="divide-y divide-white/[0.08]">
                  {activeEvents.map((event) => (
                    <RadarHeroSignalRow key={JSON.stringify([event.id, resolvedLocale, event.title, event.summary])} event={event} />
                  ))}
                </div>
              ) : null}
            </div>
          </section>

          {/* Unified Master-Detail Panel: Sticky Calendar + Natural-Flow Date-Grouped Log */}
          <section
            aria-label={formatMonthLabel(viewYear, viewMonth)}
            className="relative rounded-2xl border border-oai-gray-200/90 bg-white dark:border-oai-gray-800 dark:bg-oai-gray-900"
          >
            <div className="grid grid-cols-1 divide-y divide-oai-gray-200/80 dark:divide-oai-gray-800 lg:grid-cols-[356px_minmax(0,1fr)] lg:divide-x lg:divide-y-0">
              {/* Left Pane: Sticky Month Calendar */}
              <div className="rounded-t-2xl bg-oai-gray-50/55 dark:bg-oai-gray-950/35 lg:rounded-l-2xl lg:rounded-tr-none">
                <div className="lg:sticky lg:top-0">
                  <div className="flex min-h-14 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-oai-gray-200/70 px-5 py-2 dark:border-oai-gray-800/80 sm:px-6">
                    <h2 className="min-w-0 truncate text-[15px] font-semibold tracking-tight tabular-nums text-oai-black dark:text-white">
                      {formatMonthLabel(viewYear, viewMonth)}
                    </h2>

                    <div className="flex shrink-0 items-center gap-0.5">
                      {!isViewingCurrentMonth || selectedDate ? (
                        <button
                          type="button"
                          onClick={jumpToToday}
                          className="tt-focus-ring mr-1 shrink-0 whitespace-nowrap rounded-lg px-2 py-1 text-xs font-medium text-oai-gray-500 transition-colors hover:bg-oai-gray-200/60 hover:text-oai-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:text-oai-gray-400 dark:hover:bg-oai-gray-800 dark:hover:text-white"
                        >
                          {copy("radar.calendar.today")}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => shiftMonth(-1)}
                        aria-label={copy("radar.calendar.prev_month")}
                        className="tt-focus-ring inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-oai-gray-500 transition-colors hover:bg-oai-gray-200/60 hover:text-oai-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:text-oai-gray-400 dark:hover:bg-oai-gray-800 dark:hover:text-white"
                      >
                        <ChevronLeft className="h-4 w-4" aria-hidden />
                      </button>
                      <button
                        type="button"
                        onClick={() => shiftMonth(1)}
                        aria-label={copy("radar.calendar.next_month")}
                        className="tt-focus-ring inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-oai-gray-500 transition-colors hover:bg-oai-gray-200/60 hover:text-oai-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:text-oai-gray-400 dark:hover:bg-oai-gray-800 dark:hover:text-white"
                      >
                        <ChevronRight className="h-4 w-4" aria-hidden />
                      </button>
                    </div>
                  </div>

                  <div className="p-5 sm:p-6">
                    {/* Weekday Labels */}
                    <div className="mb-2 grid grid-cols-7 gap-1 text-center text-[11px] font-medium text-oai-gray-400 dark:text-oai-gray-500">
                      {weekdayLabels.map((label, idx) => (
                        <span key={idx} className="py-1">
                          {label}
                        </span>
                      ))}
                    </div>

                    {/* Day Grid */}
                    <div className="grid grid-cols-7 gap-x-1 gap-y-1.5">
                      {calendarCells.map((cell) => (
                        <CalendarDayCell
                          key={cell.key}
                          cell={cell}
                          dayItems={historyByDate.get(cell.key) || []}
                          isSelected={selectedDate === cell.key}
                          isToday={cell.key === todayKey}
                          onToggle={toggleDateSelection}
                        />
                      ))}
                    </div>

                    {/* Calendar Legend & Month Summary */}
                    <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-oai-gray-200/75 pt-4 text-[11px] text-oai-gray-500 dark:border-oai-gray-800 dark:text-oai-gray-400">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden />
                          <span>{PROVIDER_LABELS.codex}</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden />
                          <span>{PROVIDER_LABELS.claude}</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-1.5 w-1.5 rounded-full bg-sky-500" aria-hidden />
                          <span>{PROVIDER_LABELS.antigravity}</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-1 w-1 rounded-full bg-oai-gray-400/80 dark:bg-oai-gray-500" aria-hidden />
                          <span>{copy("radar.status.missed")}</span>
                        </span>
                      </div>
                      {monthLandedCount !== 0 ? (
                        <span className="font-medium tabular-nums text-emerald-700 dark:text-emerald-400">
                          {copy("radar.calendar.landed_count", { count: monthLandedCount })}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>

              {/* Right Pane: Synchronized Date-Grouped Reset Log */}
              <div className="flex min-w-0 flex-col rounded-b-2xl bg-white dark:bg-oai-gray-900 lg:rounded-r-2xl lg:rounded-bl-none">
                <div className="flex min-h-14 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-oai-gray-200/70 px-5 py-2 dark:border-oai-gray-800/80 sm:px-6">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <h2 className="min-w-0 truncate text-[15px] font-semibold tracking-tight tabular-nums text-oai-black dark:text-white">
                      {selectedDate
                        ? formatDateKeyShort(selectedDate)
                        : formatMonthLabel(viewYear, viewMonth)}
                    </h2>
                    <span className="inline-flex shrink-0 items-center rounded-full bg-oai-gray-100 px-2 py-0.5 text-[11px] font-medium tabular-nums text-oai-gray-600 dark:bg-oai-gray-800 dark:text-oai-gray-300">
                      {copy("radar.calendar.count", { count: visibleHistory.length })}
                    </span>
                  </div>

                  {selectedDate ? (
                    <button
                      type="button"
                      onClick={clearSelectedDate}
                      className="tt-focus-ring shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1 text-xs font-medium text-oai-gray-500 transition-colors hover:bg-oai-gray-100 hover:text-oai-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:text-oai-gray-400 dark:hover:bg-oai-gray-800 dark:hover:text-white"
                    >
                      {copy("radar.calendar.show_month")}
                    </button>
                  ) : null}
                </div>

                {loading ? (
                  <div className="divide-y divide-oai-gray-100 px-5 dark:divide-oai-gray-800/80 sm:px-6">
                    {SKELETON_ROWS.map((row, idx) => (
                      <div
                        key={idx}
                        className="grid grid-cols-1 gap-2 py-4 sm:grid-cols-[76px_minmax(0,1fr)] sm:gap-4"
                        style={{ opacity: 1 - idx * 0.14 }}
                      >
                        <div className={cn("h-3.5 animate-pulse rounded bg-oai-gray-100 dark:bg-oai-gray-800", row.dateW)} />
                        <div className="space-y-2">
                          <div className="flex items-center gap-2">
                            <div className="h-4 w-4 animate-pulse rounded-full bg-oai-gray-200 dark:bg-oai-gray-800" />
                            <div className={cn("h-3.5 animate-pulse rounded bg-oai-gray-200 dark:bg-oai-gray-800", row.titleW)} />
                          </div>
                          <div className={cn("h-3 animate-pulse rounded bg-oai-gray-100 dark:bg-oai-gray-800", row.lineW)} />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}

                {!loading && visibleGroups.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-16 text-center">
                    <p className="text-sm text-oai-gray-500 dark:text-oai-gray-400">
                      {copy("radar.calendar.empty_month")}
                    </p>
                    {showJumpLatest ? (
                      <button
                        type="button"
                        onClick={jumpToLatestMonth}
                        className="tt-focus-ring rounded-lg border border-oai-gray-200 bg-white px-3.5 py-1.5 text-xs font-medium text-oai-black transition-colors hover:bg-oai-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:border-oai-gray-700 dark:bg-oai-gray-800 dark:text-white dark:hover:bg-oai-gray-700"
                      >
                        {copy("radar.calendar.jump_latest")}
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {!loading && visibleGroups.length !== 0 ? (
                  <div className="divide-y divide-oai-gray-100 px-5 dark:divide-oai-gray-800/80 sm:px-6">
                    {visibleGroups.map((group) => (
                      <div
                        key={group.dateKey}
                        className="grid grid-cols-1 gap-x-3 py-2 sm:grid-cols-[76px_minmax(0,1fr)]"
                      >
                        <div className="px-2.5 pt-3 sm:px-0 sm:pb-3">
                          <button
                            type="button"
                            onClick={() => toggleDateSelection(group.dateKey)}
                            aria-pressed={selectedDate === group.dateKey}
                            className={cn(
                              "tt-focus-ring rounded-md text-left text-xs font-semibold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500",
                              selectedDate === group.dateKey
                                ? "text-emerald-700 dark:text-emerald-400"
                                : "text-oai-gray-500 hover:text-oai-black dark:text-oai-gray-400 dark:hover:text-white",
                            )}
                          >
                            {formatDateKeyShort(group.dateKey)}
                          </button>
                        </div>

                        <div className="min-w-0 divide-y divide-oai-gray-100/80 dark:divide-oai-gray-800/60">
                          {group.items.map((item) => (
                            <HistoryEntryRow key={JSON.stringify([item.id, resolvedLocale, item.summary])} item={item} />
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          </section>

          {/* Subtle Source Attribution Footer */}
          {sources.length !== 0 ? (
            <footer className="mt-5 flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-oai-gray-400 dark:text-oai-gray-500">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span>{copy("radar.source.from")}</span>
                {sources.map((src) => (
                  <a
                    key={src.id}
                    href={safeHttpUrl(src.url, RESET_BEACON_URL)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="tt-focus-ring inline-flex items-center gap-1.5 rounded-sm text-oai-gray-500 no-underline transition-colors hover:text-oai-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:text-oai-gray-400 dark:hover:text-white"
                  >
                    <span
                      className={cn(
                        "h-1.5 w-1.5 rounded-full",
                        src.ok ? "bg-emerald-500" : "bg-oai-gray-300 dark:bg-oai-gray-700",
                      )}
                      aria-hidden
                    />
                    <span>{src.label}</span>
                    <ArrowUpRight className="h-3 w-3 opacity-60" aria-hidden />
                  </a>
                ))}
              </div>
              {filteredHistory.length !== 0 ? (
                <span className="tabular-nums">
                  {copy("radar.calendar.count", { count: filteredHistory.length })}
                </span>
              ) : null}
            </footer>
          ) : null}
          </FadeIn>
        </div>
      </main>
    </div>
  );
}
