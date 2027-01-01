import { displayDayKey } from "../lib/timezone";
import { useEffect, useMemo, useState } from "react";
import { useInsforgeAuth } from "../contexts/InsforgeAuthContext.jsx";
import { isLocalDashboardHost } from "../lib/host-mode";
import { getInsforgeInstanceFingerprint } from "../lib/insforge-config";
import { isMockEnabled } from "../lib/mock-mode";
import { getBrowserTimeZoneOffsetMinutes } from "../lib/timezone";

// The dashboard's device picker, sync preference and selected profile are not
// report filters. A signed-in viewer always starts with the whole account.
export function useWrappedSource() {
  const auth = useInsforgeAuth();
  const localHost = isLocalDashboardHost();
  const pending = auth?.loading && !auth?.reconnecting;
  const signedIn = Boolean(auth?.enabled && auth?.signedIn);
  const userId = signedIn ? auth.user?.id : null;
  const getAccessToken = signedIn ? auth.getAccessToken : null;
  const instance = signedIn ? getInsforgeInstanceFingerprint() : null;
  const scope = pending ? "loading"
    : signedIn || auth?.reconnecting || !localHost ? "account" : "local";
  const reconnecting = Boolean(auth?.reconnecting);
  return useMemo(() => ({
    scope, localHost, reconnecting,
    owner: scope === "account" ? `${instance}:${userId}` : scope,
    auth: userId && getAccessToken ? { userId, getAccessToken } : null,
  }), [scope, localHost, reconnecting, instance, userId, getAccessToken]);
}

async function loadLocal({ mode, year, tzOffsetMinutes, signal }) {
  const notice = mode === "announcement";
  const path = notice ? "tokentracker-achievements" : "tokentracker-wrapped";
  const params = new URLSearchParams(notice
    ? { annual_only: "1", tz_offset_minutes: String(tzOffsetMinutes) }
    : { tz: String(tzOffsetMinutes) });
  if (year) params.set("year", String(year));
  const response = await fetch(`/functions/${path}?${params}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  if (notice) return { award: body.award };
  return { summary: body };
}

async function loadAccount({
  mode, year, auth, tzOffsetMinutes, signal, currentYear, seenYear, lang, handle, startAtAward,
}) {
  if (!auth) throw new Error("account_unavailable");
  const [{ fetchWrappedCloud }, runtime] = await Promise.all([
    import("../lib/wrapped-cloud"),
    import("virtual:wrapped-runtime"),
  ]);
  const { annualCatalog, aggregateAccountWrapped } = runtime;
  // Ask for the selected year only. The collection also needs the prior
  // annual award, while the launch notice stops at the latest usable year.
  const years = [currentYear, currentYear - 1];
  const awards = [];
  for (const target of year ? [year] : years) {
    if (signal.aborted || target <= seenYear) break;
    const report = await fetchWrappedCloud({
      auth, year: target, tzOffsetMinutes, includeCommunity: mode === "film",
    });
    if (signal.aborted) break;
    const summary = aggregateAccountWrapped(report, { tzOffsetMinutes });
    if (!summary.totals.tokens) continue;
    if (mode === "film") {
      summary.community = report.community;
      summary.available_years = years.includes(target) ? years : [target, ...years];
      const html = await runtime.renderWrappedHtml(summary, { lang, handle, startAtAward });
      return { summary, html };
    }
    const { persona, totals } = summary;
    if (mode === "announcement") {
      const design = annualCatalog.find((item) => item.id === persona.id);
      return { award: { ...design, year: target } };
    }
    awards.push({
      year: target, id: `wrapped:${target}`, persona,
      tokens: totals.tokens, active_days: totals.active_days, conversations: totals.conversations,
    });
  }
  return { annualAwards: awards, annualCatalog };
}

// Render results only for the active identity and request. Effect cleanup
// discards late responses, including downloads finishing after a sign-out.
export function useWrappedReport(source, {
  mode = "film", year = null, localOnly = false, seenYear = 0, enabled = true,
  lang = "en", handle = "", startAtAward = false,
} = {}) {
  const [result, setResult] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const currentYear = Number(displayDayKey().slice(0, 4));
  const tzOffsetMinutes = getBrowserTimeZoneOffsetMinutes();
  const scope = localOnly && source.localHost ? "local" : source.scope;
  const request = useMemo(() => ({
    mode, year, scope, source, currentYear, tzOffsetMinutes, seenYear, enabled,
    lang, handle, startAtAward, attempt,
  }), [mode, year, scope, source, currentYear, tzOffsetMinutes, seenYear, enabled,
    lang, handle, startAtAward, attempt]);

  useEffect(() => {
    setResult(null);
    if (!request.enabled || request.scope === "loading" || isMockEnabled()) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = request.scope === "account" ? loadAccount : loadLocal;
    load({ ...request, signal, auth: request.source.auth }).then(
      (data) => {
        if (!signal.aborted) setResult({ request, data, status: "ready" });
      },
      (error) => {
        if (!signal.aborted) setResult({ request, status: "error", error });
      },
    );
    return () => controller.abort();
  }, [request]);

  const active = result?.request === request ? result : null;
  return {
    ...active?.data, scope, error: active?.error,
    status: active?.status || (isMockEnabled() ? "empty" : "loading"),
    retry: () => setAttempt((n) => n + 1),
  };
}
