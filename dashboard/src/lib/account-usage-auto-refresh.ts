// Account usage has no local queue signal when another device syncs. Refresh
// at the cloud cache cadence, even on a visible but unfocused second monitor.
export const ACCOUNT_USAGE_REFRESH_INTERVAL_MS = 5 * 60_000;

export function startAccountUsageAutoRefresh(
  refresh: () => Promise<unknown>,
  onError: (error: unknown) => void,
) {
  let dueAt = Date.now() + ACCOUNT_USAGE_REFRESH_INTERVAL_MS;
  let timer: number | undefined;
  let running = false;
  let stopped = false;

  const check = () => {
    window.clearTimeout(timer);
    if (stopped || running || document.visibilityState !== "visible") return;
    const remaining = dueAt - Date.now();
    if (remaining > 0) {
      timer = window.setTimeout(check, remaining);
      return;
    }
    running = true;
    void Promise.resolve().then(refresh).catch(onError).finally(() => {
      running = false;
      dueAt = Date.now() + ACCOUNT_USAGE_REFRESH_INTERVAL_MS;
      check();
    });
  };

  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", check);
  check(); // mounting hooks already fetch: only schedule here
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", check);
  };
}
