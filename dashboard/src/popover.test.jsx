import React from "react";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./lib/api", () => ({
  getUsageSummary: vi.fn(async ({ rolling }) => {
    if (rolling) {
      return {
        totals: { billable_total_tokens: 2000, total_tokens: 2500, total_cost_usd: "1.23" },
        rolling: {
          last_7d: { active_days: 4, totals: { billable_total_tokens: 1200000 } },
          last_30d: { active_days: 12, avg_per_active_day: 300000, totals: { billable_total_tokens: 5000000 } },
        },
      };
    }
    return { totals: { billable_total_tokens: 9000000, total_cost_usd: "4.56" } };
  }),
  getUsageHeatmap: vi.fn(async () => ({
    weeks: [Array.from({ length: 7 }, (_, index) => ({ day: `2026-01-0${index + 1}`, level: index % 5, billable_total_tokens: index * 100 }))],
  })),
  getUsageLimits: vi.fn(async () => ({
    fetched_at: new Date().toISOString(),
    codex: { configured: true, primary_window: { used_percent: 25, reset_at: Date.now() + 3600000 } },
  })),
}));

import { TrayPopover } from "./popover.jsx";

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
});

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
});
