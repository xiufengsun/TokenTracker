import { describe, expect, it, vi } from "vitest";
import {
  LOCAL_DASHBOARD_REFRESH_OPTIONS,
  localSyncWarnings,
  refreshDashboardAggregates,
} from "./dashboard-refresh";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("dashboard refresh", () => {
  it("uses the bounded all-local sync profile", () => {
    expect(LOCAL_DASHBOARD_REFRESH_OPTIONS).toEqual({
      auto: true,
      background: true,
      allLocalSources: true,
    });
  });

  it("does not keep the visible refresh waiting for provider limits", async () => {
    const usage = deferred();
    const limits = deferred();
    const refreshUsageStats = vi.fn(() => usage.promise);
    const refreshUsageLimits = vi.fn(() => limits.promise);

    const refresh = refreshDashboardAggregates({ refreshUsageStats, refreshUsageLimits });
    expect(refreshUsageStats).toHaveBeenCalledOnce();
    expect(refreshUsageLimits).toHaveBeenCalledOnce();

    let settled = false;
    void refresh.then(() => {
      settled = true;
    });
    usage.resolve();
    await refresh;
    expect(settled).toBe(true);

    // The quota request is deliberately still pending at this point.
    limits.resolve();
  });
});

it("only shows known scan warnings once and never renders raw diagnostics", () => {
  expect(localSyncWarnings({ sync_warnings: ["unknown", "qoder_unreadable", "qoder_unreadable", "cursor_export_failed"],
    stderr: "private-account-or-path" })).toEqual(["qoder_unreadable", "cursor_export_failed"]);
  expect(localSyncWarnings({ sync_warnings: "cursor_export_failed" })).toEqual([]);
  expect(localSyncWarnings({ ok: true, stderr: "private" })).toEqual([]);
  expect(localSyncWarnings(null)).toEqual([]);
});

it("keeps notices across a skipped scan and clears them after a clean scan", () => {
  const previous = ["qoder_unreadable"];
  expect(localSyncWarnings({ ok: true, sync_skipped: true }, previous)).toEqual(previous);
  expect(localSyncWarnings({ ok: true }, previous)).toEqual([]);
});
