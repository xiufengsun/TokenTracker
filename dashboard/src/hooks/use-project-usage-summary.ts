import { useCallback, useEffect, useState } from "react";
import { isAccessTokenReady, resolveAuthAccessToken } from "../lib/auth-token";
import { isMockEnabled } from "../lib/mock-data";
import { getProjectUsageSummary } from "../lib/api";
import { isLocalDashboardHost } from "../lib/host-mode";
import { useLatestRequestGuard } from "./use-latest-request-guard";

// Always fetch the max the UI can show (TOP 10); the TOP 3/6/10 selector
// slices client-side so toggling it never refetches.
const FETCH_LIMIT = 10;

export function useProjectUsageSummary({
  baseUrl,
  accessToken,
  from,
  to,
  source,
  timeZone,
  tzOffsetMinutes,
  timeWindow,
}: any = {}) {
  const [entries, setEntries] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mockEnabled = isMockEnabled();
  const tokenReady = isAccessTokenReady(accessToken);

  const isLocalMode = isLocalDashboardHost();

  const beginRequest = useLatestRequestGuard([
    baseUrl,
    accessToken,
    from,
    to,
    source,
    timeZone,
    tzOffsetMinutes,
    timeWindow,
  ]);

  const refresh = useCallback(async () => {
    const isCurrent = beginRequest();
    const resolvedToken = await resolveAuthAccessToken(accessToken);
    if (!isCurrent()) return;
    // 本地模式允许空 token
    if (!resolvedToken && !mockEnabled && !isLocalMode) {
      setEntries([]);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await getProjectUsageSummary({
        baseUrl,
        accessToken: resolvedToken,
        limit: FETCH_LIMIT,
        from,
        to,
        source,
        timeZone,
        tzOffsetMinutes,
        ...(timeWindow ? { timeWindow } : {}),
      });
      if (!isCurrent()) return;
      setEntries(Array.isArray(res?.entries) ? res.entries : []);
    } catch (err) {
      if (!isCurrent()) return;
      const message = (err as any)?.message || String(err);
      setError(message);
      setEntries([]);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [accessToken, baseUrl, from, mockEnabled, source, timeZone, to, tzOffsetMinutes, timeWindow, isLocalMode, beginRequest]);

  useEffect(() => {
    // 本地模式跳过 token 检查
    if (!tokenReady && !mockEnabled && !isLocalMode) {
      setEntries([]);
      setError(null);
      setLoading(false);
      return;
    }
    setEntries([]);
    setError(null);
    setLoading(true);
    refresh();
  }, [mockEnabled, refresh, tokenReady, isLocalMode]);

  return { entries, loading, error, refresh };
}
