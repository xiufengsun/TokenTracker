import React from "react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAccountResponseCache, triggerLocalSync } from "../lib/api";
import { getLocalDayKey } from "../lib/timezone";
import { DashboardPage } from "./DashboardPage.jsx";
import { persistOverviewPeriod } from "../lib/overview-period-pref.js";

const mockState = vi.hoisted(() => ({
  latestViewProps: null,
  usage: {},
  heatmaps: 0,
  navigate: null,
  locationSearch: "",
  routeSeq: 0,
  accountView: false,
  refreshed: vi.fn(),
}));

vi.mock("../contexts/AccountViewContext.jsx", () => ({
  useAccountView: () => ({
    accountView: mockState.accountView,
    revision: 0,
    resolving: false,
    scopeSwitchable: false,
    setScopeOverride: vi.fn(),
  }),
}));

vi.mock("../hooks/useLocale.js", () => ({
  useLocale: () => ({ locale: "en", resolvedLocale: "en", setLocale: vi.fn() }),
}));

vi.mock("../hooks/useCurrency.js", () => ({
  useCurrency: () => ({ currency: "USD", rate: 1, rateSource: "default", rateFetchedAt: null, setCurrency: vi.fn() }),
}));

vi.mock("../hooks/useTokenFormat.js", () => ({
  useTokenFormat: () => ({
    mode: "compact",
    setMode: vi.fn(),
    unitSystem: "english",
    setUnitSystem: vi.fn(),
    grouping: "thousand",
    setGrouping: vi.fn(),
    formatTokens: (value) => String(value ?? 0),
    formatTokensTooltip: (value) => String(value ?? 0),
  }),
}));

vi.mock("../hooks/use-account-devices", () => ({
  useAccountDevices: () => ({
    devices: [],
    accountSources: [],
    refresh: async () => mockState.refreshed("devices"),
    loading: false,
    revision: 0,
    localReady: true,
  }),
}));

vi.mock("../hooks/use-usage-data", () => ({
  useUsageData: ({ includeSummary, from, to }) => {
    mockState.usage[includeSummary === false ? "daily" : "summary"] = { from, to };
    return {
      daily: [],
      summary: null,
      rolling: null,
      source: "local",
      loading: false,
      error: null,
      refresh: async () => mockState.refreshed(includeSummary === false ? "daily" : "summary"),
    };
  },
}));
vi.mock("../hooks/use-usage-model-breakdown", () => ({
  useUsageModelBreakdown: () => ({
    breakdown: { sources: [] },
    loading: false,
    refresh: async () => mockState.refreshed("models"),
  }),
}));

vi.mock("../hooks/use-project-usage-summary", () => ({
  useProjectUsageSummary: () => ({
    entries: [],
    loading: false,
    refresh: async () => mockState.refreshed("projects"),
  }),
}));

vi.mock("../hooks/use-trend-data", () => ({
  useTrendData: () => ({
    rows: [],
    from: "2026-04-01",
    to: "2026-04-30",
    loading: false,
    refresh: async () => mockState.refreshed("trend"),
  }),
}));

vi.mock("../hooks/use-activity-heatmap", () => ({
  useActivityHeatmap: ({ now }) => {
    mockState.heatmapNow = now;
    return {
      daily: [],
      heatmap: { weeks: [], active_days: 0 },
      loading: false,
      refresh: async () => mockState.refreshed("heatmap"),
    };
  },
}));

vi.mock("../hooks/use-usage-limits", () => ({
  useUsageLimits: () => ({
    data: null,
    refresh: async () => mockState.refreshed("limits"),
  }),
}));

vi.mock("../hooks/use-dashboard-card-order.js", () => ({
  useDashboardCardOrder: (leftDefaults, rightDefaults) => ({
    left: { order: leftDefaults, reorder: vi.fn() },
    right: { order: rightDefaults, reorder: vi.fn() },
  }),
}));

vi.mock("../lib/host-mode", () => ({
  isLocalDashboardHost: () => true,
  isProductionHost: () => false,
}));

vi.mock("../lib/api", () => ({
  getUserStatus: vi.fn(async () => null),
  invalidateAccountResponseCache: vi.fn(),
  invalidateSessionInsightsCache: vi.fn(),
  triggerLocalSync: vi.fn(async () => ({})),
  renameAccountDevice: vi.fn(async () => {}),
}));

vi.mock("../lib/local-usage-auto-refresh", () => ({
  startLocalUsageAutoRefresh: () => ({ stop: vi.fn() }),
}));

vi.mock("../lib/dashboard-preload.js", () => ({
  publishUsageLimitsPreloadState: vi.fn(),
}));

vi.mock("../ui/share/ShareModal", () => ({
  ShareModal: () => null,
}));

vi.mock("../ui/share/use-share-card-data", () => ({
  useShareCardData: () => ({}),
}));

vi.mock("../ui/dashboard/components/ActivityHeatmap.jsx", () => ({
  ActivityHeatmap: () => null,
}));

vi.mock("../ui/dashboard/components/DeviceUsageCard.jsx", () => ({
  DeviceUsageCard: () => null,
}));

vi.mock("../ui/dashboard/views/DashboardView.jsx", () => ({
  DashboardView: (props) => {
    mockState.latestViewProps = props;
    return (
      <div
        data-testid="dashboard-view"
        data-trend-chart="true"
        data-period={props.period}
        data-custom-open={String(props.customRangeOpen)}
        data-custom-from={props.customFrom ?? ""}
        data-custom-to={props.customTo ?? ""}
      />
    );
  },
}));

function RouterBridge() {
  mockState.navigate = useNavigate();
  mockState.locationSearch = useLocation().search;
  return null;
}

async function renderDashboard(props = {}, initialEntries) {
  const entries = initialEntries ?? [{ pathname: "/", key: `dashboard-${++mockState.routeSeq}` }];
  let utils;
  await act(async () => {
    utils = render(
      <MemoryRouter initialEntries={entries}>
        <RouterBridge />
        <Routes>
          <Route path="/" element={<DashboardPage baseUrl="http://127.0.0.1:7680" signedIn {...props} />} />
          <Route path="/sessions" element={<div data-testid="sessions-route" />} />
          <Route path="/settings" element={<div data-testid="settings-route" />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  return utils;
}


describe("DashboardPage day rollover", () => {
  let page;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 23, 58, 0));
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    mockState.usage = {};
    mockState.accountView = false;
    mockState.heatmapNow = undefined;
  });
  afterEach(() => {
    page?.unmount();
    page = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    mockState.accountView = false;
    window.history.replaceState({}, "", "/");
    window.localStorage.clear();
  });

  async function open(query) {
    page = await renderDashboard({}, [{ pathname: "/", search: query, key: `rollover-${++mockState.routeSeq}` }]);
  }

  it.each([false, true])("moves day, daily table, and heatmap to the new day (account view: %s)", async (accountView) => {
    mockState.accountView = accountView;
    await open("?period=day");
    expect(mockState.usage.summary).toEqual({ from: "2026-12-31", to: "2026-12-31" });
    expect(mockState.usage.daily.to).toBe("2026-12-31");

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mockState.usage.summary).toEqual({ from: "2026-12-31", to: "2026-12-31" });

    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(mockState.usage.summary).toEqual({ from: "2027-01-01", to: "2027-01-01" });
    expect(mockState.usage.daily).toEqual({ from: "2026-12-03", to: "2027-01-01" });
    expect(getLocalDayKey({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, date: mockState.heatmapNow })).toBe("2027-01-01");

    await act(async () => { await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000); });
    expect(mockState.usage.summary).toEqual({ from: "2027-01-02", to: "2027-01-02" });
  });

  it("moves the month view into the new month at midnight", async () => {
    await open("?period=month");
    expect(mockState.usage.summary).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    await act(async () => { await vi.advanceTimersByTimeAsync(121_000); });
    expect(mockState.usage.summary).toEqual({ from: "2027-01-01", to: "2027-01-31" });
  });

  it.each(["visibilitychange", "focus"])("catches up on %s after the computer slept", async (event) => {
    await open("?period=week");
    vi.setSystemTime(new Date(2027, 0, 4, 8, 58, 0));
    expect(mockState.usage.summary).toEqual({ from: "2026-12-28", to: "2027-01-03" });
    await act(async () => {
      if (event === "focus") window.dispatchEvent(new Event("focus"));
      else document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mockState.usage.summary).toEqual({ from: "2027-01-04", to: "2027-01-10" });
    expect(mockState.usage.daily.to).toBe("2027-01-04");

  });

  it("preserves a custom range while updating the daily table", async () => {
    await open("?period=custom&start=2026-11-01&end=2026-11-07");
    expect(mockState.usage.summary).toEqual({ from: "2026-11-01", to: "2026-11-07" });
    await act(async () => { await vi.advanceTimersByTimeAsync(121_000); });
    expect(mockState.usage.summary).toEqual({ from: "2026-11-01", to: "2026-11-07" });
    expect(mockState.usage.daily.to).toBe("2027-01-01");
  });
});
