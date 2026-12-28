import React from "react";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { copy } from "../../../lib/copy";
import { useDashboardCardOrder } from "../../../hooks/use-dashboard-card-order";
import { WRAPPED_YEAR_CHANGED } from "../../../lib/wrapped-year";
import { DashboardView } from "./DashboardView.jsx";

const loadingCard = vi.hoisted(() => ({ pending: true, mounts: 0, unmounts: 0 }));

vi.mock("../../components", () => ({ Shell: ({ children }) => <>{children}</>, Card: ({ children }) => <>{children}</> }));
const authState = vi.hoisted(() => ({ value: null }));
vi.mock("../../../contexts/InsforgeAuthContext.jsx", () => ({
  useInsforgeAuth: () => authState.value,
}));
vi.mock("../../foundation/FadeIn.jsx", () => ({ FadeIn: ({ children }) => <>{children}</> }));
vi.mock("../components/StatsPanel.jsx", () => ({ StatsPanel: () => <section data-testid="stats" /> }));
vi.mock("../components/UsageOverview.jsx", () => ({
  UsageOverview: ({ cloudNotice, wrappedHref }) => (
    <section data-testid="usage" data-wrapped={wrappedHref}>{cloudNotice}</section>
  ),
}));
vi.mock("../components/CostAnalysisModal.jsx", () => ({ CostAnalysisModal: () => null }));
vi.mock("../components/QualityPerDollarCard.jsx", async () => {
  const { useEffect } = await import("react");
  return { QualityPerDollarCard: function Card() {
    useEffect(() => {
      loadingCard.mounts++;
      return () => { loadingCard.unmounts++; };
    }, []);
    if (loadingCard.pending) return null;
    return <section data-testid="quality" />;
  } };
});

afterEach(cleanup);

it("retains an annual entry after the announcement or an empty period without exposing it in shared views", () => {
  const page = (props = {}) => (
    <MemoryRouter>
      <DashboardView copy={copy} isLocalMode activeDays={0} summaryTotalTokensRaw={0}
        leftCardOrder={["statsPanel", "annualReview"]} {...props} />
    </MemoryRouter>
  );
  const banner = () => screen.queryByRole("link", { name: new RegExp(copy("wrapped.open")) });
  const seen = "tokentracker-wrapped-announced-year";
  const year = new Date().getFullYear();
  try {
    authState.value = null;
    localStorage.setItem(seen, String(year - 1));
    vi.stubEnv("VITE_TOKENTRACKER_MOCK", "0");
    vi.stubGlobal("__TOKENTRACKER_RUNTIME_CONFIG__", {baseUrl:"https://api.tokentracker.cc",anonKey:`anon_${"a".repeat(40)}`});
    const view = render(page());
    expect(banner().href).toMatch(/^https:\/\/www\.tokentracker\.cc\/wrapped\?from=dashboard&lang=/);
    expect(banner()).toHaveTextContent(String(year - 1));
    localStorage.setItem(seen, String(year));
    act(() => window.dispatchEvent(new Event(WRAPPED_YEAR_CHANGED)));
    expect(banner()).toHaveTextContent(String(year));
    authState.value = { enabled: true, signedIn: true, user: { id: "user-1" } };
    view.rerender(page({ isLocalMode: false, accountView: true }));
    expect(banner().href).toMatch(/^https:\/\/www\.tokentracker\.cc\/wrapped\?from=dashboard&lang=/);
    for (const hidden of [{ publicMode: true }, { screenshotMode: true }, { isLocalMode: false }]) {
      view.rerender(page(hidden));
      expect(banner()).toBeNull();
    }
    vi.stubEnv("VITE_TOKENTRACKER_MOCK", "1");
    view.rerender(page());
    expect(banner()).toBeNull();
  } finally {
    localStorage.removeItem(seen);
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("hides the annual banner and toolbar on nonofficial backends in local account view", () => {
  try {
    authState.value = null;
    vi.stubEnv("VITE_TOKENTRACKER_MOCK", "0");
    vi.stubGlobal("__TOKENTRACKER_RUNTIME_CONFIG__", {baseUrl:"https://tracker.example.com",anonKey:`anon_${"a".repeat(40)}`});
    render(
      <MemoryRouter>
        <DashboardView copy={copy} isLocalMode accountView activeDays={12}
          leftCardOrder={["statsPanel", "annualReview"]} rightCardOrder={["usageOverview"]} />
      </MemoryRouter>
    );
    expect(screen.queryByRole("link", { name: new RegExp(copy("wrapped.open")) })).toBeNull();
    expect(screen.getByTestId("usage")).not.toHaveAttribute("data-wrapped");
  } finally {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("inserts the banner below stats once and respects subsequent reordering", () => {
  const key = "tokentracker.dashboard.leftCardOrder.v1";
  const left = ["statsPanel", "annualReview", "installCopy", "activityHeatmap"];
  const useOrder = () => useDashboardCardOrder(left, ["usageOverview"]).left;
  try {
    localStorage.setItem(key, JSON.stringify(["installCopy", "statsPanel", "activityHeatmap"]));
    const first = renderHook(useOrder);
    expect(first.result.current.order).toEqual(["installCopy", "statsPanel", "annualReview", "activityHeatmap"]);
    act(() => first.result.current.reorder("annualReview", "installCopy"));
    first.unmount();
    expect(renderHook(useOrder).result.current.order).toEqual(["annualReview", "installCopy", "statsPanel", "activityHeatmap"]);
  } finally {
    localStorage.removeItem(key);
  }
});

it("offers the annual film with account or local usage, including on an empty day", () => {
  const page = (props = {}) => <DashboardView copy={copy} isLocalMode activeDays={12}
    summaryTotalTokensRaw={0} rightCardOrder={["usageOverview"]} {...props} />;
  const entry = () => screen.getByTestId("usage").getAttribute("data-wrapped");
  try {
    vi.stubEnv("VITE_TOKENTRACKER_MOCK", "0");
    vi.stubGlobal("__TOKENTRACKER_RUNTIME_CONFIG__", {baseUrl:"https://api.tokentracker.cc",anonKey:`anon_${"a".repeat(40)}`});
    const view = render(page());
    expect(entry()).toBe("/wrapped?from=dashboard");
    view.rerender(page({ activeDays: 0, summaryTotalTokensRaw: 8 }));
    expect(entry()).toBe("/wrapped?from=dashboard");
    view.rerender(page({ isLocalMode: false, accountView: true }));
    expect(entry()).toBe("/wrapped?from=dashboard");
    for (const hidden of [
      { activeDays: 0 }, { isLocalMode: false },
      { publicMode: true }, { screenshotMode: true },
    ]) {
      view.rerender(page(hidden));
      expect(entry()).toBeNull();
    }
    vi.stubEnv("VITE_TOKENTRACKER_MOCK", "1");
    view.rerender(page());
    expect(entry()).toBeNull();
  } finally {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("keeps the Cloud notice inside the right-side usage card", () => {
  render(<DashboardView copy={copy} isLocalMode cloudNotice={<p role="status" aria-label="Cloud notice">{copy("cloud.notice.expired.title")}</p>}
    leftCardOrder={["statsPanel"]} rightCardOrder={["usageOverview"]} />);
  expect(screen.getByTestId("usage")).toContainElement(screen.getByRole("status", { name: "Cloud notice" }));
  expect(screen.getByTestId("stats")).not.toContainElement(screen.getByRole("status", { name: "Cloud notice" }));
});

it("ignores removed promotional cards in saved layouts without leaving draggable empty slots", () => {
  render(<DashboardView copy={copy} isLocalMode
    leftCardOrder={["islandOnboarding", "linuxPetCard", "macAppBanner", "widgetOnboarding", "linuxTopBarCard", "statsPanel"]}
    rightCardOrder={["usageOverview"]} />);
  expect(screen.getByTestId("stats")).toBeInTheDocument();
  expect(screen.getByTestId("usage")).toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: copy("dashboard.overview.layout.drag_handle") })).toHaveLength(2);
});

it("keeps an async data card mounted while empty so its loaded result can appear", () => {
  loadingCard.pending = true;
  loadingCard.mounts = loadingCard.unmounts = 0;
  const page = () => <DashboardView copy={copy} isLocalMode
    leftCardOrder={["qualityPerDollar"]} rightCardOrder={["usageOverview"]} />;
  const view = render(page());
  expect(screen.queryByTestId("quality")).toBeNull();
  expect(loadingCard.mounts).toBe(1);
  expect(loadingCard.unmounts).toBe(0);
  loadingCard.pending = false;
  view.rerender(page());
  expect(screen.getByTestId("quality")).toBeInTheDocument();
  expect(loadingCard.mounts).toBe(1);
  expect(loadingCard.unmounts).toBe(0);
});
