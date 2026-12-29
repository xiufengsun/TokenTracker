import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowUpRight, Power, X } from "lucide-react";
import { copy, setCopyLocale } from "./lib/copy";
import { getUsageSummaryWithScope, getUsageHeatmapWithScope, getUsageLimits } from "./lib/api";
import {
  initialPopoverState,
  applySummaryOutcome,
  applyHeatmapOutcome,
  applyLimitsOutcome,
  visibleSection,
} from "./lib/popover-sections";
import { getRangeForPeriod } from "./lib/date-range";
import { getBrowserTimeZone, getBrowserTimeZoneOffsetMinutes } from "./lib/timezone";
import { desktopQuotaRows, selectQuotaRows, quotaPeriodLabel, quotaResetCountdown } from "./lib/desktop-quota.js";
import { limitProviderName } from "./lib/limits-providers.js";
import { formatTokenCount, TOKEN_UNIT_SYSTEMS } from "./lib/token-format";
import "./popover.css";

function send(message) {
  window.chrome?.webview?.postMessage(message);
}

function billableTokens(totals) {
  const billable = Number(totals?.billable_total_tokens);
  if (Number.isFinite(billable) && billable > 0) return billable;
  const total = Number(totals?.total_tokens);
  return Number.isFinite(total) ? total : 0;
}

function formatCost(usd, symbol, rate) {
  const value = Number(usd);
  if (!Number.isFinite(value)) return "-";
  const converted = value * (Number.isFinite(rate) && rate > 0 ? rate : 1);
  const [whole, fraction] = converted.toFixed(2).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${symbol || "$"}${grouped}.${fraction}`;
}

function formatTokens(value, unitSystem) {
  return formatTokenCount(value, {
    mode: "compact",
    unitSystem: unitSystem === TOKEN_UNIT_SYSTEMS.CHINESE ? TOKEN_UNIT_SYSTEMS.CHINESE : TOKEN_UNIT_SYSTEMS.ENGLISH,
    decimals: 1,
  });
}

function settleOutcome(result) {
  if (result.status !== "fulfilled") return { ok: false };
  return { ok: true, value: result.value?.data, scope: result.value?.scope };
}

// getUsageLimits resolves the snapshot directly (it is always this-machine data).
function settleLimitsOutcome(result) {
  if (result.status !== "fulfilled") return { ok: false };
  return { ok: true, value: result.value };
}

function StatCard({ title, value, subtitle, stale, unavailable, loading }) {
  return (
    <div className={`popover-card ${unavailable ? "unavailable" : ""} ${stale && !unavailable && !loading ? "stale" : ""}`}>
      <span className="popover-card-title">
        {title}
        {stale && !unavailable && !loading ? <span className="popover-card-stale">{copy("quota.stale")}</span> : null}
      </span>
      <strong className="popover-card-value">
        {loading ? "…" : unavailable ? copy("popover.unavailable") : value}
      </strong>
      <span className="popover-card-subtitle">{unavailable || loading ? "" : subtitle}</span>
    </div>
  );
}

function sectionStatus(section) {
  const hasValue = section.value != null;
  if (hasValue) return "value";
  if (section.failed || section.authority != null) return "unavailable";
  return "loading";
}

export function TrayPopover() {
  const [context, setContext] = useState({
    locale: "en",
    light: false,
    currency: { symbol: "$", rate: 1 },
    tokenUnitSystem: "english",
  });
  const [state, setState] = useState(initialPopoverState);
  const [now, setNow] = useState(Date.now());
  const mounted = useRef(true);
  const generation = useRef(0);

  const load = useCallback(() => {
    const current = new Date();
    const timeZone = getBrowserTimeZone();
    const tzOffsetMinutes = getBrowserTimeZoneOffsetMinutes(current);
    const today = getRangeForPeriod("day", { timeZone, offsetMinutes: tzOffsetMinutes, now: current });
    const total = getRangeForPeriod("total", { timeZone, offsetMinutes: tzOffsetMinutes, now: current });
    const loadGeneration = ++generation.current;

    // Each request updates its own section as soon as it settles, so a slow
    // limits call never holds back the summary cards or the heatmap. The day
    // range (today, its rolling total, and the heatmap ending at today) can
    // change at a day boundary, so a response from an older load is dropped
    // instead of overwriting the newer one. Limits are not range-scoped.
    const applyOutcome = (fn, settled) => {
      if (!mounted.current) return;
      setState((prev) => fn(prev, settled));
    };
    const isLatestLoad = () => loadGeneration === generation.current;
    const settle = (request, fn, outcome = settleOutcome, isLatest = () => true) => request.then(
      (value) => {
        if (isLatest()) applyOutcome(fn, outcome({ status: "fulfilled", value }));
      },
      (reason) => {
        if (isLatest()) applyOutcome(fn, outcome({ status: "rejected", reason }));
      },
    );
    settle(
      getUsageSummaryWithScope({ from: today.from, to: today.to, timeZone, tzOffsetMinutes, rolling: true }),
      (prev, outcome) => applySummaryOutcome(prev, "today", outcome),
      settleOutcome,
      isLatestLoad,
    );
    settle(
      getUsageSummaryWithScope({ from: total.from, to: total.to, timeZone, tzOffsetMinutes }),
      (prev, outcome) => applySummaryOutcome(prev, "total", outcome),
      settleOutcome,
      isLatestLoad,
    );
    settle(
      getUsageHeatmapWithScope({ weeks: 26, to: today.to, weekStartsOn: "sun", timeZone, tzOffsetMinutes }),
      (prev, outcome) => applyHeatmapOutcome(prev, outcome, prev.pairAuthority),
      settleOutcome,
      isLatestLoad,
    );
    settle(getUsageLimits(), applyLimitsOutcome, settleLimitsOutcome);
  }, []);

  useEffect(() => {
    mounted.current = true;
    const receive = (event) => {
      if (event.data?.type !== "popover:context") return;
      setCopyLocale(event.data.locale);
      setContext({
        locale: event.data.locale || "en",
        light: Boolean(event.data.light),
        currency: event.data.currency || { symbol: "$", rate: 1 },
        tokenUnitSystem: event.data.tokenUnitSystem || "english",
      });
    };
    window.chrome?.webview?.addEventListener("message", receive);
    send("popover:ready");
    load();
    const refreshTimer = setInterval(load, 60000);
    const nowTimer = setInterval(() => setNow(Date.now()), 30000);
    const onKey = (event) => {
      if (event.key === "Escape") send("popover:close");
    };
    document.addEventListener("keydown", onKey);
    return () => {
      mounted.current = false;
      clearInterval(refreshTimer);
      clearInterval(nowTimer);
      document.removeEventListener("keydown", onKey);
      window.chrome?.webview?.removeEventListener("message", receive);
    };
  }, [load]);

  const { locale, light, currency, tokenUnitSystem } = context;
  const todaySection = visibleSection(state.today, state.pairAuthority);
  const totalSection = visibleSection(state.total, state.pairAuthority);
  const heatmapSection = visibleSection(state.heatmap, state.pairAuthority);
  const todayTotals = todaySection.value?.totals;
  const rolling7 = todaySection.value?.rolling?.last_7d;
  const rolling30 = todaySection.value?.rolling?.last_30d;
  const totalTotals = totalSection.value?.totals;
  const limits = state.limits.value;
  const rows = desktopQuotaRows(limits);
  const snapshotStale = now - Date.parse(limits?.fetched_at || "") > 180000;
  const compact = selectQuotaRows(rows, [], now, snapshotStale);
  const limitsStale = state.limits.stale || snapshotStale;
  const stale = snapshotStale || compact.some((row) => row.stale);
  const label = (row) => quotaPeriodLabel(row, locale) || row.label || copy(row.labelKey);
  const resetText = (row) => {
    if (snapshotStale || row.stale) return copy("quota.stale");
    if (!Number.isFinite(row.resetMs)) return copy("quota.no_reset");
    if (row.resetMs <= now) return copy("quota.awaiting");
    return copy("quota.reset_in", { time: quotaResetCountdown(row.resetMs, now, locale) });
  };
  const heatmapWeeks = Array.isArray(heatmapSection.value?.weeks) ? heatmapSection.value.weeks : [];
  const timeZone = getBrowserTimeZone() || "UTC";
  const card = (section, title, value, subtitle) => {
    const status = sectionStatus(section);
    return (
      <StatCard
        title={title}
        loading={status === "loading"}
        unavailable={status === "unavailable"}
        stale={section.stale || section.degraded || section.failed}
        value={value}
        subtitle={subtitle}
      />
    );
  };

  return (
    <main className={`popover ${light ? "light" : ""}`}>
      <header>
        <span className="popover-title">{copy("shared.app_name")}</span>
        <button
          className="popover-close"
          aria-label={copy("popover.close")}
          title={copy("popover.close")}
          onClick={() => send("popover:close")}
        >
          <X size={14} />
        </button>
      </header>
      <div className="popover-body">
        <section className="popover-summary" aria-label={copy("popover.summary")}>
          <div className="popover-cards">
            {card(
              todaySection,
              copy("widgets.preview.today"),
              formatTokens(billableTokens(todayTotals), tokenUnitSystem),
              formatCost(todayTotals?.total_cost_usd, currency.symbol, currency.rate),
            )}
            {card(
              todaySection,
              copy("stats.period.last_7d"),
              formatTokens(billableTokens(rolling7?.totals), tokenUnitSystem),
              copy("popover.activeDays", { count: rolling7?.active_days ?? 0 }),
            )}
            {card(
              todaySection,
              copy("stats.period.last_30d"),
              formatTokens(billableTokens(rolling30?.totals), tokenUnitSystem),
              copy("popover.avgPerDay", {
                value: formatTokens(rolling30?.avg_per_active_day ?? 0, tokenUnitSystem),
              }),
            )}
            {card(
              totalSection,
              copy("usage.metric.total"),
              formatTokens(billableTokens(totalTotals), tokenUnitSystem),
              formatCost(totalTotals?.total_cost_usd, currency.symbol, currency.rate),
            )}
          </div>
        </section>
        <section className="popover-limits" aria-label={copy("quota.title")}>
          <h2>{copy("quota.title")}</h2>
          {compact.length ? (
            compact.map((row) => (
              <div className={`popover-limit ${row.remaining <= 10 ? "low" : ""}`} key={row.id}>
                <div className="popover-limit-head">
                  <span className="popover-limit-name">{limitProviderName(row.provider)}</span>
                  <span className="popover-limit-window">{label(row)}</span>
                  <span className="popover-limit-value">
                    {Math.round(row.remaining)}
                    <small>{copy("quota.percent")}</small>
                  </span>
                </div>
                <div
                  className="popover-track"
                  role="meter"
                  aria-label={`${limitProviderName(row.provider)} ${label(row)}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={row.remaining}
                >
                  <span style={{ width: `${row.remaining}%` }} />
                </div>
                <div className="popover-limit-reset">{resetText(row)}</div>
              </div>
            ))
          ) : (
            <p className="popover-empty">
              {copy(
                state.limits.failed
                  ? "popover.unavailable"
                  : state.limits.authority == null
                    ? "quota.loading"
                    : "quota.empty",
              )}
            </p>
          )}
          {(stale || limitsStale) && compact.length ? <p className="popover-stale">{copy("quota.stale")}</p> : null}
        </section>
        <section className="popover-heatmap" aria-label={copy("heatmap.title")}>
          <h2>{copy("heatmap.title")}</h2>
          {heatmapWeeks.length ? (
            <div className="popover-heatmap-grid" role="img" aria-label={copy("heatmap.title")}>
              {heatmapWeeks.map((week, weekIndex) => (
                <div className="popover-heatmap-week" key={weekIndex}>
                  {week.map((cell) => (
                    <span
                      key={cell.day}
                      className={`popover-heat-cell level-${cell.level}`}
                      title={copy("heatmap.tooltip", {
                        day: cell.day,
                        value: formatTokens(cell.billable_total_tokens || cell.total_tokens, tokenUnitSystem),
                        unit: copy("heatmap.unit.tokens"),
                        tz: timeZone,
                      })}
                    />
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <p className="popover-empty">
              {copy(
                heatmapSection.failed
                  ? "popover.unavailable"
                  : heatmapSection.value != null
                    ? "heatmap.empty"
                    : heatmapSection.authority == null
                      ? "quota.loading"
                      : "popover.unavailable",
              )}
            </p>
          )}
          {(heatmapSection.stale || heatmapSection.degraded) && heatmapWeeks.length ? (
            <p className="popover-stale">{copy("quota.stale")}</p>
          ) : null}
        </section>
      </div>
      <footer>
        <button className="popover-dashboard" onClick={() => send("popover:dashboard")}>
          <ArrowUpRight size={14} />
          <span>{copy("quota.dashboard")}</span>
        </button>
        <button className="popover-quit" onClick={() => send("popover:quit")}>
          <Power size={14} />
          <span>{copy("popover.quit")}</span>
        </button>
      </footer>
    </main>
  );
}

const root = document.getElementById("popover-root");
if (root) createRoot(root).render(<TrayPopover />);
