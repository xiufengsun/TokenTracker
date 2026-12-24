import { useCallback, useEffect, useRef, useState } from "react";
import { resolveAuthAccessToken } from "../lib/auth-token";
import { fetchAccountDevices } from "../lib/api";
import { useLatestRequestGuard } from "./use-latest-request-guard";
import { isLocalDashboardHost } from "../lib/host-mode";
import { readLocalUsageDevices, LOCAL_USAGE_CHANGED_EVENT } from "../lib/local-usage-transfer";

/**
 * Lists range-bound device totals from the current cloud or local view.
 * Offline imports are read only from the local server, without cloud auth.
 */
export function useAccountDevices({
  from,
  to,
  timeZone,
  tzOffsetMinutes,
  timeWindow,
  accountView = false,
  accountAccessToken = null,
  accountRevision = 0,
  localView = false,
}: any = {}) {
  const local = localView && !accountView && isLocalDashboardHost();
  const enabled = Boolean(local || (accountView && accountAccessToken));
  const localScope = local ? JSON.stringify([from, to, timeZone, tzOffsetMinutes, timeWindow]) : null;
  const scopeKey = enabled
    ? JSON.stringify([local, from, to, timeZone, tzOffsetMinutes, timeWindow, accountAccessToken])
    : null;
  const prevScopeKeyRef = useRef<string | null>(scopeKey);
  const [verifiedLocalScope, setVerifiedLocalScope] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [devices, setDevices] = useState<any[]>([]);
  // Account-level sources (e.g. Cursor) have no device attribution; the edge
  // returns their account-wide totals separately so the card can still show
  // them (otherwise its total is short of the dashboard total by their share).
  const [accountSources, setAccountSources] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const beginRequest = useLatestRequestGuard([
    enabled,
    local,
    from,
    to,
    timeZone,
    tzOffsetMinutes,
    timeWindow,
    accountAccessToken,
    accountRevision,
  ]);

  const refresh = useCallback(async () => {
    const isCurrent = beginRequest();
    setVerifiedLocalScope(null);
    if (!enabled) {
      setDevices([]);
      setAccountSources([]);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const token = local ? null : await resolveAuthAccessToken(accountAccessToken);
      if (!isCurrent()) return;
      const res = local
        ? await readLocalUsageDevices({ from, to, timeZone, tzOffsetMinutes, ...(timeWindow ? { timeWindow } : {}) })
        : await fetchAccountDevices({ from, to, timeZone, tzOffsetMinutes, accessToken: token });
      if (!isCurrent()) return;
      setDevices(Array.isArray(res?.devices) ? res.devices : []);
      setAccountSources(Array.isArray(res?.account_sources) ? res.account_sources : []);
      setRevision(local ? Number(res?.revision) || 0 : 0);
      setVerifiedLocalScope(localScope);
    } catch (e: any) {
      if (!isCurrent()) return;
      // Preserve last known devices/accountSources on transient fetch errors so
      // background refreshes do not wipe the active device filter selection.
      setError(e?.message || String(e));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [enabled, local, localScope, accountAccessToken, from, to, timeZone, tzOffsetMinutes, timeWindow, accountRevision, beginRequest]);

  useEffect(() => {
    if (!local) return;
    window.addEventListener(LOCAL_USAGE_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(LOCAL_USAGE_CHANGED_EVENT, refresh);
  }, [local, refresh]);

  useEffect(() => {
    const scopeChanged = prevScopeKeyRef.current !== scopeKey;
    prevScopeKeyRef.current = scopeKey;
    if (!enabled || scopeChanged) {
      // Device totals are range-bound; clear them before loading a new range or
      // scope so the selector cannot expose an old range under the current period.
      setDevices([]);
      setAccountSources([]);
    }
    setError(null);
    if (enabled) setLoading(true);
    refresh();
  }, [enabled, scopeKey, refresh]);

  const localReady = localScope !== null && localScope === verifiedLocalScope;
  return { devices, accountSources, loading, error, refresh, revision, localReady };
}
