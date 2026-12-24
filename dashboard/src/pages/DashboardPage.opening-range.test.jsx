import React from "react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateAccountResponseCache, triggerLocalSync } from "../lib/api";
import { DashboardPage } from "./DashboardPage.jsx";
import { persistOverviewPeriod } from "../lib/overview-period-pref.js";

const mockState = vi.hoisted(() => ({
  latestViewProps: null,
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
  useUsageData: ({ includeSummary }) => ({
    daily: [],
    summary: null,
    rolling: null,
    source: "local",
    loading: false,
    error: null,
    refresh: async () => mockState.refreshed(includeSummary === false ? "daily" : "summary"),
  }),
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
  useActivityHeatmap: () => ({
    daily: [],
    heatmap: { weeks: [], active_days: 0 },
    loading: false,
    refresh: async () => mockState.refreshed("heatmap"),
  }),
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

describe("DashboardPage opening range", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    mockState.latestViewProps = null;
    mockState.navigate = null;
    mockState.locationSearch = "";
  });

  afterEach(() => {
    window.history.replaceState({}, "", "/");
    window.localStorage.clear();
    vi.clearAllMocks();
  });

  it("applies the saved opening range on a fresh mount", async () => {
    persistOverviewPeriod("week");
    await renderDashboard();

    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "week");
    expect(mockState.latestViewProps.periodsForDisplay).toEqual(["day", "week", "month", "total", "custom"]);
  });

  it("forces calendar month in publicMode even when a local opening range is saved", async () => {
    persistOverviewPeriod("day");
    await renderDashboard({ publicMode: true, publicToken: "share-token" });

    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "month");
  });

  it("forces total in screenshot mode even when a local opening range is saved", async () => {
    persistOverviewPeriod("day");
    window.history.replaceState({}, "", "/?screenshot=1");
    await renderDashboard();

    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "total");
  });

  it("restores a preset period on POP return from sessions over the saved opening range", async () => {
    persistOverviewPeriod("day");
    await renderDashboard();
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "day");

    act(() => {
      mockState.latestViewProps.setSelectedPeriod("total");
    });
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "total");

    await act(async () => {
      mockState.latestViewProps.onSessionDrilldown({
        button: 0,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        currentTarget: { closest: () => null },
      });
      mockState.navigate("/sessions");
    });
    expect(screen.getByTestId("sessions-route")).toBeInTheDocument();

    await act(async () => {
      mockState.navigate(-1);
    });
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "total");
  });

  it("restores a valid custom range on POP return from sessions and keeps prevPeriod non-custom", async () => {
    persistOverviewPeriod("week");
    await renderDashboard();

    act(() => {
      mockState.latestViewProps.onCustomRangeApply("2026-04-01", "2026-04-07");
    });
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "custom");

    await act(async () => {
      mockState.latestViewProps.onSessionDrilldown({
        button: 0,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        currentTarget: { closest: () => null },
      });
      mockState.navigate("/sessions");
    });
    expect(screen.getByTestId("sessions-route")).toBeInTheDocument();

    await act(async () => {
      mockState.navigate(-1);
    });

    const view = screen.getByTestId("dashboard-view");
    expect(view).toHaveAttribute("data-period", "custom");
    expect(view).toHaveAttribute("data-custom-from", "2026-04-01");
    expect(view).toHaveAttribute("data-custom-to", "2026-04-07");

    act(() => {
      mockState.latestViewProps.onCustomRangeApply("2026-04-01", null);
    });
    act(() => {
      mockState.latestViewProps.onCustomRangeOpenChange(false);
    });
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "week");
  });

  it("keeps the opening range when custom-range picker opens and cancels without applying", async () => {
    persistOverviewPeriod("day");
    await renderDashboard();

    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "day");

    act(() => {
      mockState.latestViewProps.setSelectedPeriod("custom");
    });
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-custom-open", "true");
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "day");

    act(() => {
      mockState.latestViewProps.onCustomRangeOpenChange(false);
    });
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-custom-open", "false");
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "day");
  });

  it("opens a fresh dashboard route on the newly saved opening range after visiting settings", async () => {
    await renderDashboard();
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "month");

    await act(async () => {
      mockState.navigate("/settings");
    });
    expect(screen.getByTestId("settings-route")).toBeInTheDocument();

    persistOverviewPeriod("total");

    await act(async () => {
      mockState.navigate("/");
    });
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "total");
  });

  it("initializes from period query param over saved opening range", async () => {
    persistOverviewPeriod("day");
    await renderDashboard({}, [{ pathname: "/", search: "?period=week", key: "url-preset" }]);

    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "week");
    expect(mockState.locationSearch).toBe("?period=week");
  });

  it("initializes custom range from query params including optional times", async () => {
    persistOverviewPeriod("day");
    await renderDashboard({}, [{
      pathname: "/",
      search: "?period=custom&start=2026-04-01&end=2026-04-07&start_time=09:00&end_time=17:30",
      key: "url-custom",
    }]);

    const view = screen.getByTestId("dashboard-view");
    expect(view).toHaveAttribute("data-period", "custom");
    expect(view).toHaveAttribute("data-custom-from", "2026-04-01");
    expect(view).toHaveAttribute("data-custom-to", "2026-04-07");
    expect(mockState.latestViewProps.customTimes).toEqual({ start: "09:00", end: "17:30" });
  });

  it("ignores period query param in publicMode and forces total in screenshot mode", async () => {
    const publicRender = await renderDashboard(
      { publicMode: true, publicToken: "share-token" },
      [{ pathname: "/", search: "?period=day", key: "url-public" }],
    );
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "month");
    publicRender.unmount();

    window.history.replaceState({}, "", "/?screenshot=1&period=day");
    await renderDashboard({}, [{ pathname: "/", search: "?screenshot=1&period=day", key: "url-screenshot" }]);
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "total");
  });

  it("syncs preset and custom range changes to query params while preserving unrelated params", async () => {
    await renderDashboard({}, [{ pathname: "/", search: "?app=1&from=menubar", key: "url-sync" }]);

    act(() => {
      mockState.latestViewProps.setSelectedPeriod("week");
    });
    expect(mockState.locationSearch).toBe("?app=1&from=menubar&period=week");

    act(() => {
      mockState.latestViewProps.onCustomRangeApply("2026-04-01", "2026-04-07", { start: "08:00", end: "12:00" });
    });
    expect(mockState.locationSearch).toBe(
      "?app=1&from=menubar&period=custom&start=2026-04-01&end=2026-04-07&start_time=08%3A00&end_time=12%3A00",
    );

    act(() => {
      mockState.latestViewProps.setSelectedPeriod("total");
    });
    expect(mockState.locationSearch).toBe("?app=1&from=menubar&period=total");

    act(() => {
      mockState.latestViewProps.setSelectedPeriod("custom");
    });
    expect(mockState.locationSearch).toBe(
      "?app=1&from=menubar&period=custom&start=2026-04-01&end=2026-04-07&start_time=08%3A00&end_time=12%3A00",
    );
  });

  it("leaves query params unchanged when custom-range picker opens and cancels without applying", async () => {
    persistOverviewPeriod("day");
    await renderDashboard({}, [{ pathname: "/", search: "?app=1", key: "url-cancel" }]);

    act(() => {
      mockState.latestViewProps.setSelectedPeriod("custom");
    });
    expect(mockState.locationSearch).toBe("?app=1");

    act(() => {
      mockState.latestViewProps.onCustomRangeOpenChange(false);
    });
    expect(mockState.locationSearch).toBe("?app=1");
    expect(screen.getByTestId("dashboard-view")).toHaveAttribute("data-period", "day");
  });
});

describe("DashboardPage account refresh", () => {
  it("refreshes the six account reads together, not the local projects, limits or sync", async () => {
    vi.useFakeTimers();
    mockState.accountView = true;
    vi.clearAllMocks();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    let page;
    const expectOneAggregate = () => {
      expect(mockState.refreshed.mock.calls.flat().sort()).toEqual([
        "daily", "devices", "heatmap", "models", "summary", "trend",
      ]);
      expect(triggerLocalSync).not.toHaveBeenCalled();
    };
    try {
      page = await renderDashboard({ auth: "fixture-account" });
      await act(async () => { await vi.advanceTimersByTimeAsync(299_999); });
      expect(mockState.refreshed).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expectOneAggregate();
      expect(invalidateAccountResponseCache).toHaveBeenCalledTimes(1);

      mockState.refreshed.mockClear();
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
      expect(mockState.refreshed).not.toHaveBeenCalled();
      visibility.mockReturnValue("visible");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      });
      expectOneAggregate();
      expect(invalidateAccountResponseCache).toHaveBeenCalledTimes(2);

      page.unmount();
      page = null;
      mockState.refreshed.mockClear();
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(600_000);
      expect(mockState.refreshed).not.toHaveBeenCalled();
    } finally {
      page?.unmount();
      visibility.mockRestore();
      vi.useRealTimers();
      mockState.accountView = false;
    }
  });
});
