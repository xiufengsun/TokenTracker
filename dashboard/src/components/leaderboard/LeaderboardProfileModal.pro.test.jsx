import React from "react";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { ProfileContent, ProfileSkeleton } from "./LeaderboardProfileModal.jsx";
import { isNativeApp } from "../../lib/native-bridge.js";

vi.mock("../../contexts/InsforgeAuthContext.jsx", () => ({ useInsforgeAuth: () => ({ signedIn: true, user: { id: "another-user" } }) }));
vi.mock("../../ui/dashboard/components/LikeButton.jsx", () => ({ LikeButton: () => null }));
vi.mock("../../ui/dashboard/components/TrendMonitorZoomModal", () => ({ TrendMonitorZoomModal: () => null }));
vi.mock("../../lib/native-bridge.js", async importOriginal => ({
  ...await importOriginal(),
  isNativeApp: vi.fn(() => false),
}));

const profile = {
  user: { user_id: "profile-user", display_name: "Dana Doe", github_url: "https://github.com/dana", rank: 2 },
  totals: {}, streak: {}, models: {}, by_provider: [], heatmap: [], badges: [], period: {},
};

describe("Pro identity in shared public profile content", () => {
  it("shows expandable per-model token types supplied by the public profile endpoint", () => {
    const { container } = render(<MemoryRouter><ProfileContent data={{ ...profile, models: { breakdown: [{
      model_name: "claude-opus-5-5", total_tokens: 150, estimated_cost_usd: .01,
      input_tokens: 10, output_tokens: 20, cached_input_tokens: 100, cache_creation_input_tokens: 15, reasoning_output_tokens: 5,
    }] } }} currency="USD" rate={1} /></MemoryRouter>);
    expect(screen.getByText("claude-opus-5-5")).toBeInTheDocument();
    const detail = container.querySelector("details");
    expect(detail).not.toHaveAttribute("open");
    expect(detail.querySelectorAll("dt")).toHaveLength(5);
    expect([...detail.querySelectorAll("dd")].map((item) => item.getAttribute("title"))).toEqual(["10", "100", "15", "20", "5"]);
  });
  it.each(["modal", "page"])("uses only the target server flag in the %s profile", (variant) => {
    const { container, rerender } = render(<MemoryRouter><ProfileContent data={{ ...profile, user: { ...profile.user, pro_active: true } }} currency="USD" rate={1} variant={variant} /></MemoryRouter>);
    expect(screen.getByRole("img", { name: "TokenTracker Pro member" })).toBeInTheDocument();
    expect(container.querySelector(".leaderboard-pro-avatar")).not.toBeNull();
    expect(screen.getByRole("heading", { name: "Dana Doe" })).toBeInTheDocument();
    rerender(<MemoryRouter><ProfileContent data={profile} currency="USD" rate={1} variant={variant} /></MemoryRouter>);
    expect(screen.queryByRole("img", { name: "TokenTracker Pro member" })).not.toBeInTheDocument();
    expect(container.querySelector(".leaderboard-pro-avatar")).toBeNull();
  });
});

describe("profile totals and activity windows", () => {
  it.each([
    ["week", "?period=week"],
    ["month", "?period=month"],
    ["total", ""],
    [undefined, ""],
    ["other&ref=unknown", ""],
  ])("keeps the %s window when opening a full profile on web and desktop", (kind, query) => {
    const view = () => <MemoryRouter>
      <ProfileContent data={{ ...profile, period: { kind } }} currency="USD" rate={1} onClose={() => {}} />
    </MemoryRouter>;
    const { container, rerender } = render(view());
    const path = "/u/profile-user" + query;
    expect(container.querySelector('a[href^="/u/"]')).toHaveAttribute("href", path);
    vi.mocked(isNativeApp).mockReturnValueOnce(true);
    rerender(view());
    const external = container.querySelector('a[href^="https://www.tokentracker.cc/u/"]');
    expect(external).toHaveAttribute("href", "https://www.tokentracker.cc" + path);
    expect(external).toHaveAttribute("target", "_blank");
  });

  it.each(["modal", "page"])("identifies lifetime totals separately from activity in the %s profile", (variant) => {
    render(<MemoryRouter><ProfileContent data={{ ...profile,
      period: { kind: "total", from: "2025-10-29", to: "2026-10-28" },
      totals: { source: "leaderboard_snapshot", total_tokens: 9000, estimated_cost_usd: 123.45, active_days: 2, avg_per_day_usd: 2 / 365 },
    }} currency="USD" rate={1} variant={variant} /></MemoryRouter>);
    expect(screen.getByText("Totals: all time. Active days, daily average and breakdowns: 2025-10-29 to 2026-10-28.")).toBeInTheDocument();
    expect(screen.getByText("$123.45")).toBeInTheDocument();
    expect(screen.getByTitle("Window cost divided by 365 calendar days, including days without usage.")).toHaveTextContent("Avg/Day");
  });

  it("uses selected currency units and converted thresholds in profile totals", () => {
    render(<MemoryRouter><ProfileContent data={{ ...profile,
      totals: { estimated_cost_usd: 100, avg_per_day_usd: .0001 },
    }} currency="TWD" rate={33.03} /></MemoryRouter>);
    expect(screen.getByText("NT$3.3K")).toBeInTheDocument();
    expect(screen.getByText("\u003cNT$0.01")).toBeInTheDocument();
  });
  it("does not mark a converted amount above one cent as a sub-cent USD value", () => {
    render(<MemoryRouter><ProfileContent data={{ ...profile,
      totals: { estimated_cost_usd: .005 },
    }} currency="TWD" rate={33.03} /></MemoryRouter>);
    expect(screen.getByText("NT$0.16")).toBeInTheDocument();
  });

  it("does not display a missing lifetime snapshot as zero", () => {
    const { container } = render(<MemoryRouter><ProfileContent data={{ ...profile,
      period: { kind: "total", from: "2025-10-29", to: "2026-10-28" },
      totals: { source: "leaderboard_snapshot", total_tokens: null, estimated_cost_usd: null },
    }} currency="USD" rate={1} /></MemoryRouter>);
    const totals = container.querySelector('.grid');
    expect(totals.children[0]).toHaveTextContent('--');
    expect(totals.children[1]).toHaveTextContent('--');
  });

  it("labels older edge responses as windowed data rather than lifetime totals", () => {
    render(<MemoryRouter><ProfileContent data={{ ...profile,
      period: { kind: "total", from: "2025-10-29", to: "2026-10-28" },
    }} currency="USD" rate={1} /></MemoryRouter>);
    expect(screen.getByText("Stats: 2025-10-29 to 2026-10-28.")).toBeInTheDocument();
  });
});


it.each(["modal", "page"])("renders the %s loading skeleton without profile data", (variant) => {
  const { container } = render(<ProfileSkeleton variant={variant} />);
  expect(container.querySelector(".tt-shimmer-bar")).not.toBeNull();
});
