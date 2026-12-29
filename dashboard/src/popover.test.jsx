import React from "react";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { summary, heatmap, limits } = vi.hoisted(() => ({
  summary: vi.fn(),
  heatmap: vi.fn(),
  limits: vi.fn(),
}));
vi.mock("./lib/api", () => ({
  getUsageSummaryWithScope: summary,
  getUsageHeatmapWithScope: heatmap,
  getUsageLimits: limits,
}));

import { TrayPopover } from "./popover.jsx";

const account = { kind: "account", transient: false, reason: "" };
const localTransient = { kind: "local", transient: true, reason: "transient-network" };
const localPermanent = { kind: "local", transient: false, reason: "signed-out" };

function usage(rolling) {
  return rolling
    ? {
      totals: { billable_total_tokens: 2000, total_tokens: 2500, total_cost_usd: "1.23" },
      rolling: {
        last_7d: { active_days: 4, totals: { billable_total_tokens: 1200000 } },
        last_30d: { active_days: 12, avg_per_active_day: 300000, totals: { billable_total_tokens: 5000000 } },
      },
    }
    : { totals: { billable_total_tokens: 9000000, total_cost_usd: "4.56" } };
}

function defaultFetches() {
  summary.mockReset();
  heatmap.mockReset();
  limits.mockReset();
  summary.mockImplementation(async ({ rolling }) => ({ data: usage(rolling), scope: account }));
  heatmap.mockResolvedValue({
    data: { weeks: [Array.from({ length: 7 }, (_, index) => ({ day: `2026-01-0${index + 1}`, level: index % 5, billable_total_tokens: index * 100 }))] },
    scope: account,
  });
  limits.mockResolvedValue({
    fetched_at: new Date().toISOString(),
    codex: { configured: true, primary_window: { used_percent: 25, reset_at: Date.now() + 3600000 } },
  });
}

function installWebview() {
  let receive;
  const postMessage = vi.fn();
  window.chrome = {
    webview: {
      postMessage,
      addEventListener: (_, callback) => {
        receive = callback;
      },
      removeEventListener: vi.fn(),
    },
  };
  return { receive: (data) => act(() => receive({ data })), postMessage };
}

afterEach(() => {
  delete window.chrome;
  defaultFetches();
});

defaultFetches();

describe("tray popover", () => {
  it("announces readiness and renders summary, limits and footer actions", async () => {
    const { postMessage } = installWebview();
    render(<TrayPopover />);
    expect(postMessage).toHaveBeenCalledWith("popover:ready");
    await waitFor(() => expect(screen.getByText("75")).toBeInTheDocument());
    expect(screen.getByText("$1.23")).toBeInTheDocument();
    expect(screen.getByText("4 active days")).toBeInTheDocument();
    expect(screen.getByText("~300K/day")).toBeInTheDocument();
    expect(screen.getByRole("meter")).toHaveAttribute("aria-valuenow", "75");
    expect(screen.getByRole("img", { name: "Activity Heatmap" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open dashboard" }));
    fireEvent.click(screen.getByRole("button", { name: "Quit" }));
    expect(postMessage).toHaveBeenCalledWith("popover:dashboard");
    expect(postMessage).toHaveBeenCalledWith("popover:quit");
  });

  it("applies native locale, theme and currency context and closes on Escape", async () => {
    const { receive, postMessage } = installWebview();
    render(<TrayPopover />);
    await waitFor(() => screen.getByText("$1.23"));
    receive({ type: "popover:context", locale: "en", light: true, currency: { symbol: "JPY ", rate: 150 }, tokenUnitSystem: "chinese" });
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/JPY\s*184/)).toBeInTheDocument());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(postMessage).toHaveBeenCalledWith("popover:close");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(postMessage).toHaveBeenCalledWith("popover:close");
  });

  it("renders summary and heatmap before a slow limits request resolves", async () => {
    let resolveLimits;
    limits.mockReturnValue(new Promise((resolve) => { resolveLimits = resolve; }));
    installWebview();
    render(<TrayPopover />);
    await waitFor(() => expect(screen.getByText("$1.23")).toBeInTheDocument());
    expect(screen.getByRole("img", { name: "Activity Heatmap" })).toBeInTheDocument();
    expect(screen.getByText("Loading limits…")).toBeInTheDocument();
    await act(async () => {
      resolveLimits({ fetched_at: new Date().toISOString() });
    });
    await waitFor(() => expect(screen.getByText("Limits")).toBeInTheDocument());
  });

  it("marks one failed card unavailable while keeping the other card visible", async () => {
    summary.mockImplementation(async ({ rolling }) => {
      if (rolling) throw new Error("today failed");
      return { data: usage(false), scope: account };
    });
    installWebview();
    render(<TrayPopover />);
    await waitFor(() => expect(screen.getByText("$4.56")).toBeInTheDocument());
    expect(screen.getAllByText("Unavailable")).toHaveLength(3);
    expect(screen.getByRole("img", { name: "Activity Heatmap" })).toBeInTheDocument();
  });

  it("shows empty-state messages for successful responses without rows", async () => {
    summary.mockResolvedValue({ data: { totals: null }, scope: account });
    heatmap.mockResolvedValue({ data: { weeks: [] }, scope: account });
    limits.mockResolvedValue({ fetched_at: new Date().toISOString() });
    installWebview();
    render(<TrayPopover />);
    await waitFor(() => expect(screen.getByText("Connect a provider in the dashboard")).toBeInTheDocument());
    expect(screen.getByText("No activity data yet.")).toBeInTheDocument();
  });

  it("drops a today response from a superseded load", async () => {
    let calls = 0;
    let resolveOld;
    summary.mockImplementation(({ rolling }) => {
      calls++;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveOld = resolve;
        });
      }
      if (rolling) return Promise.resolve({ data: usage(true), scope: account });
      return Promise.resolve({ data: usage(false), scope: account });
    });
    installWebview();
    const realSetInterval = globalThis.setInterval;
    const intervals = [];
    globalThis.setInterval = (callback, delay) => {
      intervals.push({ callback, delay });
      return realSetInterval(callback, delay);
    };
    try {
      render(<TrayPopover />);
      await waitFor(() => expect(screen.getByText("$4.56")).toBeInTheDocument());
      // A newer load is scheduled on the same timer; the first load's today
      // request is still pending and resolves later with zeroed data.
      const refresh = intervals.find((entry) => entry.delay === 60000);
      await act(async () => {
        refresh.callback();
      });
      await waitFor(() => expect(screen.getByText("$1.23")).toBeInTheDocument());
      await act(async () => {
        resolveOld({ data: { totals: null }, scope: account });
      });
      expect(screen.getByText("$1.23")).toBeInTheDocument();
    } finally {
      globalThis.setInterval = realSetInterval;
    }
  });

  it("drops superseded total and heatmap responses", async () => {
    let totalCalls = 0;
    let heatmapCalls = 0;
    let resolveOldTotal;
    let resolveOldHeatmap;
    summary.mockImplementation(async ({ rolling }) => {
      if (!rolling) {
        totalCalls++;
        if (totalCalls === 1) {
          return new Promise((resolve) => {
            resolveOldTotal = resolve;
          });
        }
      }
      return { data: usage(rolling), scope: account };
    });
    const week = Array.from({ length: 7 }, (_, index) => ({ day: `2026-01-0${index + 1}`, level: index % 5, billable_total_tokens: index * 100 }));
    heatmap.mockImplementation(() => {
      heatmapCalls++;
      if (heatmapCalls === 1) {
        return new Promise((resolve) => {
          resolveOldHeatmap = resolve;
        });
      }
      return Promise.resolve({ data: { weeks: [week] }, scope: account });
    });
    installWebview();
    const realSetInterval = globalThis.setInterval;
    const intervals = [];
    globalThis.setInterval = (callback, delay) => {
      intervals.push({ callback, delay });
      return realSetInterval(callback, delay);
    };
    try {
      render(<TrayPopover />);
      await waitFor(() => expect(screen.getByText("$1.23")).toBeInTheDocument());
      const refresh = intervals.find((entry) => entry.delay === 60000);
      await act(async () => {
        refresh.callback();
      });
      await waitFor(() => expect(screen.getByText("$4.56")).toBeInTheDocument());
      expect(screen.getByRole("img", { name: "Activity Heatmap" })).toBeInTheDocument();
      await act(async () => {
        resolveOldTotal({ data: { totals: { billable_total_tokens: 10, total_cost_usd: "9.99" } }, scope: account });
        resolveOldHeatmap({ data: { weeks: [] }, scope: account });
      });
      expect(screen.getByText("$4.56")).toBeInTheDocument();
      expect(screen.getByRole("img", { name: "Activity Heatmap" })).toBeInTheDocument();
    } finally {
      globalThis.setInterval = realSetInterval;
    }
  });

  it("keeps the previous account snapshot when a refresh falls back to local transiently", async () => {
    let calls = 0;
    summary.mockImplementation(async ({ rolling }) => {
      calls++;
      if (calls <= 2) return { data: usage(rolling), scope: account };
      return { data: usage(rolling), scope: localTransient };
    });
    installWebview();
    const realSetInterval = globalThis.setInterval;
    const intervals = [];
    globalThis.setInterval = (callback, delay) => {
      intervals.push({ callback, delay });
      return realSetInterval(callback, delay);
    };
    try {
      render(<TrayPopover />);
      await waitFor(() => expect(screen.getByText("$1.23")).toBeInTheDocument());
      const refresh = intervals.find((entry) => entry.delay === 60000);
      expect(refresh).toBeTruthy();
      await act(async () => {
        refresh.callback();
      });
      await waitFor(() => expect(summary.mock.calls.length).toBeGreaterThan(2));
      expect(screen.getByText("$1.23")).toBeInTheDocument();
      expect(screen.getAllByText("Update delayed").length).toBeGreaterThan(0);
    } finally {
      globalThis.setInterval = realSetInterval;
    }
  });
});
