import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowUpRight, Power, X } from "lucide-react";
import { copy, setCopyLocale } from "./lib/copy";
import { getUsageSummary, getUsageHeatmap, getUsageLimits } from "./lib/api";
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

function StatCard({ title, value, subtitle }) {
  return (
    <div className="popover-card">
      <span className="popover-card-title">{title}</span>
      <strong className="popover-card-value">{value}</strong>
      <span className="popover-card-subtitle">{subtitle}</span>
    </div>
  );
}

export function TrayPopover() {
  const [context, setContext] = useState({
    locale: "en",
    light: false,
    currency: { symbol: "$", rate: 1 },
    tokenUnitSystem: "english",
  });
  const [data, setData] = useState({ today: null, total: null, heatmap: null, limits: null });
  const [error, setError] = useState(false);
  const [now, setNow] = useState(Date.now());
  const mounted = useRef(true);

  const load = useCallback(async () => {
    const current = new Date();
    const timeZone = getBrowserTimeZone();
    const tzOffsetMinutes = getBrowserTimeZoneOffsetMinutes(current);
    const today = getRangeForPeriod("day", { timeZone, offsetMinutes: tzOffsetMinutes, now: current });
    const total = getRangeForPeriod("total", { timeZone, offsetMinutes: tzOffsetMinutes, now: current });
    const [todayResult, totalResult, heatmapResult, limitsResult] = await Promise.allSettled([
      getUsageSummary({ from: today.from, to: today.to, timeZone, tzOffsetMinutes, rolling: true, account: true }),
      getUsageSummary({ from: total.from, to: total.to, timeZone, tzOffsetMinutes, account: true }),
      getUsageHeatmap({ weeks: 26, to: today.to, weekStartsOn: "sun", timeZone, tzOffsetMinutes, account: true }),
      getUsageLimits(),
    ]);
    if (!mounted.current) return;
    setData({
      today: todayResult.status === "fulfilled" ? todayResult.value : null,
      total: totalResult.status === "fulfilled" ? totalResult.value : null,
      heatmap: heatmapResult.status === "fulfilled" ? heatmapResult.value : null,
      limits: limitsResult.status === "fulfilled" ? limitsResult.value : null,
    });
    setError(todayResult.status !== "fulfilled" && totalResult.status !== "fulfilled");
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
  const todayTotals = data.today?.totals;
  const rolling7 = data.today?.rolling?.last_7d;
  const rolling30 = data.today?.rolling?.last_30d;
  const totalTotals = data.total?.totals;
  const rows = desktopQuotaRows(data.limits);
  const snapshotStale = now - Date.parse(data.limits?.fetched_at || "") > 180000;
  const compact = selectQuotaRows(rows, [], now, snapshotStale);
  const stale = snapshotStale || compact.some((row) => row.stale);
  const label = (row) => quotaPeriodLabel(row, locale) || row.label || copy(row.labelKey);
  const resetText = (row) => {
    if (snapshotStale || row.stale) return copy("quota.stale");
    if (!Number.isFinite(row.resetMs)) return copy("quota.no_reset");
    if (row.resetMs <= now) return copy("quota.awaiting");
    return copy("quota.reset_in", { time: quotaResetCountdown(row.resetMs, now, locale) });
  };
  const heatmapWeeks = Array.isArray(data.heatmap?.weeks) ? data.heatmap.weeks : [];
  const timeZone = getBrowserTimeZone() || "UTC";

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
        {error ? <p className="popover-error">{copy("popover.error")}</p> : null}
        <section className="popover-summary" aria-label={copy("popover.summary")}>
          <div className="popover-cards">
            <StatCard
              title={copy("widgets.preview.today")}
              value={formatTokens(billableTokens(todayTotals), tokenUnitSystem)}
              subtitle={formatCost(todayTotals?.total_cost_usd, currency.symbol, currency.rate)}
            />
            <StatCard
              title={copy("stats.period.last_7d")}
              value={formatTokens(billableTokens(rolling7?.totals), tokenUnitSystem)}
              subtitle={copy("popover.activeDays", { count: rolling7?.active_days ?? 0 })}
            />
            <StatCard
              title={copy("stats.period.last_30d")}
              value={formatTokens(billableTokens(rolling30?.totals), tokenUnitSystem)}
              subtitle={copy("popover.avgPerDay", {
                value: formatTokens(rolling30?.avg_per_active_day ?? 0, tokenUnitSystem),
              })}
            />
            <StatCard
              title={copy("usage.metric.total")}
              value={formatTokens(billableTokens(totalTotals), tokenUnitSystem)}
              subtitle={formatCost(totalTotals?.total_cost_usd, currency.symbol, currency.rate)}
            />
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
            <p className="popover-empty">{copy(data.limits ? "quota.empty" : "quota.loading")}</p>
          )}
          {stale && compact.length ? <p className="popover-stale">{copy("quota.stale")}</p> : null}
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
            <p className="popover-empty">{copy("heatmap.empty")}</p>
          )}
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
