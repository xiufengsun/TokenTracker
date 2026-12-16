export const LOCAL_DASHBOARD_REFRESH_OPTIONS = Object.freeze({
  auto: true,
  background: true,
  allLocalSources: true,
});

interface DashboardAggregateRefreshers {
  refreshUsageStats: () => Promise<unknown>;
  refreshUsageLimits: () => Promise<unknown>;
}

// Provider limits can involve several network-bound readers. Start that work
// with the local aggregates, but let the visible dashboard refresh settle as
// soon as local usage is ready.
export async function refreshDashboardAggregates({
  refreshUsageStats,
  refreshUsageLimits,
}: DashboardAggregateRefreshers) {
  const usagePromise = refreshUsageStats();
  void refreshUsageLimits();
  await usagePromise;
}

// Only stable codes are UI data. Never show child-process diagnostics, which
// may contain account details or absolute paths, on the dashboard.
export function localSyncWarnings(result: unknown, previous: string[] = []): string[] {
  if ((result as { sync_skipped?: unknown } | null)?.sync_skipped === true) return previous;
  const warnings = (result as { sync_warnings?: unknown } | null)?.sync_warnings;
  if (!Array.isArray(warnings)) return [];
  return ["qoder_unreadable", "cursor_export_failed"].filter((code) => warnings.includes(code));
}
