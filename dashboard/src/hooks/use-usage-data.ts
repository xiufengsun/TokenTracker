import { useCallback, useEffect, useRef, useState } from "react";
import { isAccessTokenReady, resolveAuthAccessToken } from "../lib/auth-token";
import { formatDateLocal, formatDateUTC } from "../lib/date-range";
import { isMockEnabled } from "../lib/mock-data";
import { getLocalDayKey, getTimeZoneCacheKey } from "../lib/timezone";
import {
  fetchCloudUsageDaily,
  fetchCloudUsageSummary,
  getUsageDaily,
  getUsageSummary,
} from "../lib/api";
import { useLatestRequestGuard } from "./use-latest-request-guard";
import { touchLocalStorageCacheKey } from "../lib/local-storage-lru";
import { isLocalDashboardHost } from "../lib/host-mode";

// Bounds the per-range response cache keys (they embed from/to/tz/device, so
// every period/device switch mints one) — see lib/local-storage-lru.ts.
const USAGE_CACHE_INDEX_KEY = "tokentracker.usage-cache-index";
const USAGE_CACHE_MAX_ENTRIES = 24;

function isAccessDenied(error: unknown) {
  const response = error as { status?: number; statusCode?: number } | null;
  return [401, 402, 403].includes(Number(response?.status ?? response?.statusCode));
}

export function useUsageData({
  baseUrl,
  accessToken,
  guestAllowed = false,
  from,
  to,
  includeDaily = true,
  includeSummary = true,
  cacheKey,
  timeZone,
  tzOffsetMinutes,
  timeWindow = "",
  now,
  accountView = false,
  accountAccessToken = null,
  accountRevision = 0,
  accountViewResolving = false,
  deviceId = null,
  profile = null,
}: any = {}) {
  const useCloud = Boolean(accountView && accountAccessToken);
  const scopeKey = useCloud ? "cloud" : timeWindow ? `local.${timeWindow}` : "local";
  const [daily, setDaily] = useState<any[]>([]);
  const [summary, setSummary] = useState<any | null>(null);
  const [rolling, setRolling] = useState<any | null>(null);
  const [source, setSource] = useState<string>("edge");
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const mockEnabled = isMockEnabled();
  const tokenReady = isAccessTokenReady(accessToken);
  const cacheAllowed = !guestAllowed && !mockEnabled;

  const deviceScope = `${deviceId || "all"}${profile ? `.p-${profile}` : ""}`;
  const storageKey = (() => {
    if (!cacheKey) return null;
    const host = safeHost(baseUrl) || "default";
    const dataKey = includeDaily
      ? includeSummary ? "daily-summary" : "daily-only"
      : "summary";
    const tzKey = getTimeZoneCacheKey({ timeZone, offsetMinutes: tzOffsetMinutes });
    return `tokentracker.usage.${cacheKey}.${scopeKey}.${host}.${from}.${to}.${dataKey}.${tzKey}.${deviceScope}${useCloud || !accountRevision ? "" : `.r${accountRevision}`}`;
  })();

  // Wipe state when the scope flips so the previously-rendered local data
  // doesn't visually persist while the cloud fetch is in flight (and vice
  // versa). The dependent fetcher will repopulate via refresh() below.
  const lastScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (lastScopeRef.current === scopeKey) return;
    lastScopeRef.current = scopeKey;
    setDaily([]);
    setSummary(null);
    setRolling(null);
    setSource("edge");
    setFetchedAt(null);
    setError(null);
    setErrorCode(null);
    setLoading(true);
  }, [scopeKey]);

  const readCache = useCallback(() => {
    if (!storageKey || typeof window === "undefined") return null;
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const hasRequestedData = includeSummary
        ? Boolean(parsed?.summary)
        : Array.isArray(parsed?.daily);
      if (!parsed || !hasRequestedData) return null;
      touchLocalStorageCacheKey(USAGE_CACHE_INDEX_KEY, storageKey, USAGE_CACHE_MAX_ENTRIES);
      return parsed;
    } catch (_e) {
      return null;
    }
  }, [includeSummary, storageKey]);

  const writeCache = useCallback(
    (payload: any) => {
      if (!storageKey || typeof window === "undefined") return;
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(payload));
        touchLocalStorageCacheKey(USAGE_CACHE_INDEX_KEY, storageKey, USAGE_CACHE_MAX_ENTRIES);
      } catch (_e) {
        // ignore write errors (quota/private mode)
      }
    },
    [storageKey],
  );

  const clearCache = useCallback(() => {
    if (!storageKey || typeof window === "undefined") return;
    try {
      window.localStorage.removeItem(storageKey);
    } catch (_e) {
      // ignore remove errors (quota/private mode)
    }
  }, [storageKey]);

  const isLocalMode = isLocalDashboardHost();

  const beginRequest = useLatestRequestGuard([
    baseUrl,
    from,
    to,
    includeDaily,
    includeSummary,
    scopeKey,
    accessToken,
    accountAccessToken,
    accountRevision,
    deviceId,
    profile,
    timeZone,
    tzOffsetMinutes,
    timeWindow,
    // These gates change which source is allowed to render. Invalidate an
    // in-flight response when auth/mock/scope resolution changes so a late
    // local response cannot leak into a guest or cloud view.
    guestAllowed,
    mockEnabled,
    cacheAllowed,
    accountViewResolving,
    tokenReady,
    isLocalMode,
  ]);

  const refresh = useCallback(async () => {
    const isCurrent = beginRequest();
    const resolvedToken = await resolveAuthAccessToken(useCloud ? accountAccessToken : accessToken);
    if (!isCurrent()) return;
    // 本地模式允许空 token；云端模式必须 resolve 到一个 JWT 字符串
    if (!resolvedToken && !mockEnabled && !isLocalMode && !useCloud) return;
    if (useCloud && !resolvedToken) {
      // Cloud scope but the JWT could not be resolved/refreshed (refresh token
      // also dead). Surface an explicit error + stop loading instead of a bare
      // return, which previously left the panel stuck in a silent spinner.
      setError("Your session expired. Please sign in again to view account data.");
      setErrorCode("session_expired");
      setLoading(false);
      return;
    }
    const dailyFetcher = useCloud ? fetchCloudUsageDaily : getUsageDaily;
    const summaryFetcher = useCloud ? fetchCloudUsageSummary : getUsageSummary;
    setLoading(true);
    setError(null);
    setErrorCode(null);
    try {
      let dailyRes = null;
      let summaryRes = null;
      const params = {
        baseUrl, accessToken: resolvedToken, from, to, device: deviceId,
        profile: useCloud ? null : profile, timeZone, tzOffsetMinutes,
        ...(timeWindow && !useCloud ? { timeWindow } : {}),
      };
      if (includeDaily && includeSummary && !useCloud) {
        const [dailyResult, summaryResult] = await Promise.allSettled([
          dailyFetcher(params),
          summaryFetcher({ ...params, rolling: true }),
        ]);
        if (dailyResult.status === "rejected") throw dailyResult.reason;
        dailyRes = dailyResult.value;
        if (summaryResult.status === "fulfilled") summaryRes = summaryResult.value;
      } else if (includeDaily) {
        dailyRes = await dailyFetcher({
          ...params, ...(useCloud && includeSummary ? { includeSummary: true } : {}),
        });
      } else if (includeSummary) {
        summaryRes = await summaryFetcher({ ...params, rolling: true });
      }
      if (!isCurrent()) return;

      let nextDaily = includeDaily && Array.isArray(dailyRes?.data) ? dailyRes.data : [];
      if (includeDaily) {
        nextDaily = fillDailyGaps(nextDaily, from, to, {
          timeZone,
          offsetMinutes: tzOffsetMinutes,
          now,
        });
      }
      let nextSummary = includeSummary
        ? summaryRes?.totals || dailyRes?.summary?.totals || null
        : null;
      let nextRolling = includeSummary
        ? summaryRes?.rolling || dailyRes?.summary?.rolling || null
        : null;
      if (useCloud && includeSummary && includeDaily && !nextSummary) {
        try {
          // Older Workers ignore include_summary. Only those need the second request.
          const fallback = await summaryFetcher({ ...params, rolling: true });
          nextSummary = fallback?.totals || null;
          nextRolling = fallback?.rolling || nextRolling;
        } catch (error) {
          if (isAccessDenied(error)) throw error;
          // A temporary summary failure still permits the daily view.
        }
      }
      const nowIso = new Date().toISOString();

      if (!isCurrent()) return;

      setDaily(nextDaily);
      setSummary(nextSummary);
      setRolling(nextRolling);
      setSource("edge");
      setFetchedAt(nowIso);

      if ((nextSummary || (!includeSummary && includeDaily)) && cacheAllowed) {
        writeCache({
          summary: nextSummary,
          rolling: nextRolling,
          daily: nextDaily,
          from,
          to,
          includeDaily,
          includeSummary,
          fetchedAt: nowIso,
        });
      } else if (!cacheAllowed) {
        clearCache();
      }
    } catch (e) {
      if (!isCurrent()) return;
      const err = e as any;
      const accessDenied = isAccessDenied(err);
      if (cacheAllowed && !accessDenied) {
        const cached = readCache();
        if (cached?.summary || (!includeSummary && Array.isArray(cached?.daily))) {
          setSummary(cached.summary);
          setRolling(cached.rolling || null);
          const cachedDaily = Array.isArray(cached.daily) ? cached.daily : [];
          const filledDaily = includeDaily
            ? fillDailyGaps(cachedDaily, cached.from || from, cached.to || to, {
                timeZone,
                offsetMinutes: tzOffsetMinutes,
                now,
              })
            : cachedDaily;
          setDaily(filledDaily);
          setSource("cache");
          setFetchedAt(cached.fetchedAt || null);
          setError(null);
          setErrorCode(null);
        } else {
          setError(err?.message || String(err));
          setErrorCode(typeof err?.code === "string" ? err.code : null);
          setDaily([]);
          setSummary(null);
          setRolling(null);
          setSource("edge");
          setFetchedAt(null);
        }
      } else {
        if (accessDenied) clearCache();
        setError(err?.message || String(err));
        setErrorCode(typeof err?.code === "string" ? err.code : null);
        setDaily([]);
        setSummary(null);
        setRolling(null);
        setSource("edge");
        setFetchedAt(null);
      }
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [
    accessToken,
    baseUrl,
    from,
    includeDaily,
    includeSummary,
    mockEnabled,
    guestAllowed,
    cacheAllowed,
    now,
    readCache,
    tokenReady,
    timeZone,
    to,
    tzOffsetMinutes,
    timeWindow,
    clearCache,
    writeCache,
    isLocalMode,
    useCloud,
    accountAccessToken,
    accountRevision,
    deviceId,
    profile,
    beginRequest,
  ]);

  useEffect(() => {
    if (accountViewResolving) {
      // Scope not yet resolved (auth loading, cloud likely). Hold a loading
      // state without reading the local cache or firing the local fetch, so we
      // don't paint local data that the cloud flip would immediately wipe.
      setLoading(true);
      return;
    }
    const isLocalModeCheck = isLocalDashboardHost();
    if (!tokenReady && !guestAllowed && !mockEnabled && !isLocalModeCheck && !useCloud) {
      setDaily([]);
      setSummary(null);
      setRolling(null);
      setError(null);
      setErrorCode(null);
      setLoading(false);
      setSource("edge");
      setFetchedAt(null);
      return;
    }
    if (!cacheAllowed) {
      clearCache();
      setDaily([]);
      setSummary(null);
      setRolling(null);
      setError(null);
      setErrorCode(null);
      setSource("edge");
      setFetchedAt(null);
    } else {
      const cached = readCache();
      if (cached?.summary || (!includeSummary && Array.isArray(cached?.daily))) {
        setSummary(cached.summary);
        setRolling(cached.rolling || null);
        const cachedDaily = Array.isArray(cached.daily) ? cached.daily : [];
        const filledDaily = includeDaily
          ? fillDailyGaps(cachedDaily, cached.from || from, cached.to || to, {
              timeZone,
              offsetMinutes: tzOffsetMinutes,
              now,
            })
          : cachedDaily;
        setDaily(filledDaily);
        setSource("cache");
        setFetchedAt(cached.fetchedAt || null);
        setError(null);
        setErrorCode(null);
      } else {
        // The selected range has no matching cache. Remove the previous
        // range immediately so its numbers never render under the new tab.
        setDaily([]);
        setSummary(null);
        setRolling(null);
        setSource("edge");
        setFetchedAt(null);
        setError(null);
        setErrorCode(null);
      }
    }
    setLoading(true);
    refresh();
  }, [
    accessToken,
    mockEnabled,
    readCache,
    refresh,
    tokenReady,
    guestAllowed,
    cacheAllowed,
    clearCache,
    isLocalMode,
    accountViewResolving,
    includeSummary,
  ]);

  // Auto-refresh when the dashboard regains focus / becomes visible again.
  // Usage data otherwise only re-fetches on param changes, so a left-open
  // dashboard never picks up usage that synced after page load — the user had
  // to manually reload (the "open dashboard shows stale numbers" report).
  // Upload itself is already near-real-time (the notify hook runs `sync` at
  // most every ~20s); this closes the *display* refresh gap. Throttled so
  // rapid window switches don't hammer the edge.
  useEffect(() => {
    // DashboardPage refreshes account totals, daily rows and the other cards
    // together. Avoid a second pair of per-hook reads on the same focus event.
    if (accountView || typeof window === "undefined" || typeof document === "undefined") return;
    const MIN_GAP_MS = 15_000;
    let lastAt = Date.now(); // mount already fired the initial fetch above
    const maybeRefresh = () => {
      if (document.visibilityState !== "visible") return;
      const nowMs = Date.now();
      if (nowMs - lastAt < MIN_GAP_MS) return;
      lastAt = nowMs;
      void refresh();
    };
    window.addEventListener("focus", maybeRefresh);
    document.addEventListener("visibilitychange", maybeRefresh);
    return () => {
      window.removeEventListener("focus", maybeRefresh);
      document.removeEventListener("visibilitychange", maybeRefresh);
    };
  }, [accountView, refresh]);

  const normalizedSource = mockEnabled ? "mock" : source;

  return {
    daily,
    summary,
    rolling,
    source: normalizedSource,
    fetchedAt,
    loading,
    error,
    errorCode,
    refresh,
  };
}

function safeHost(baseUrl: any) {
  try {
    const u = new URL(baseUrl);
    return u.host;
  } catch (_e) {
    return null;
  }
}

function parseUtcDate(yyyyMmDd: any) {
  if (!yyyyMmDd) return null;
  const raw = String(yyyyMmDd).trim();
  const parts = raw.split("-");
  if (parts.length !== 3) return null;
  const y = Number(parts[0]);
  const m = Number(parts[1]) - 1;
  const d = Number(parts[2]);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    return null;
  }
  const dt = new Date(Date.UTC(y, m, d));
  if (!Number.isFinite(dt.getTime())) return null;
  return formatDateUTC(dt) === raw ? dt : null;
}

function addUtcDays(date: Date, days: number) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days));
}

function fillDailyGaps(
  rows: any[],
  from: any,
  to: any,
  { timeZone, offsetMinutes, now }: any = {},
) {
  const start = parseUtcDate(from);
  const end = parseUtcDate(to);
  if (!start || !end || end < start) return Array.isArray(rows) ? rows : [];

  const baseDate = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const todayKey = getLocalDayKey({ timeZone, offsetMinutes, date: baseDate });
  const today = parseUtcDate(todayKey);
  const todayTime = today ? today.getTime() : baseDate.getTime();

  const byDay = new Map();
  for (const row of rows || []) {
    if (row?.day) byDay.set(row.day, row);
  }

  const filled = [];
  for (let cursor = start; cursor <= end; cursor = addUtcDays(cursor, 1)) {
    const day = formatDateUTC(cursor);
    const existing = byDay.get(day);
    const isFuture = cursor.getTime() > todayTime;
    if (existing) {
      filled.push({ ...existing, missing: false, future: isFuture });
      continue;
    }
    filled.push({
      day,
      total_tokens: null,
      billable_total_tokens: null,
      input_tokens: null,
      cached_input_tokens: null,
      output_tokens: null,
      reasoning_output_tokens: null,
      missing: !isFuture,
      future: isFuture,
    });
  }

  return filled;
}
