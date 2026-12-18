import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { copy } from "../../../lib/copy";
import { DashboardView } from "./DashboardView.jsx";

const loadingCard = vi.hoisted(() => ({ pending: true, mounts: 0, unmounts: 0 }));

vi.mock("../../components", () => ({ Shell: ({ children }) => <>{children}</>, Card: ({ children }) => <>{children}</> }));
vi.mock("../../foundation/FadeIn.jsx", () => ({ FadeIn: ({ children }) => <>{children}</> }));
vi.mock("../components/StatsPanel.jsx", () => ({ StatsPanel: () => <section data-testid="stats" /> }));
vi.mock("../components/UsageOverview.jsx", () => ({ UsageOverview: ({ cloudNotice }) => <section data-testid="usage">{cloudNotice}</section> }));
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

it.each(["mac", "windows"])("shows and persistently dismisses the iPhone card on %s without an empty drag handle", async (shell) => {
  const page = () => <MemoryRouter><DashboardView copy={copy} isLocalMode
    leftCardOrder={["statsPanel", "iphoneApp"]} rightCardOrder={["usageOverview"]} /></MemoryRouter>;
  try {
    localStorage.setItem("islandOnboardingDismissed", "1");
    if (shell === "mac") vi.stubGlobal("webkit", { messageHandlers: { nativeBridge: {} } });
    else {
      vi.stubGlobal("chrome", { webview: {} });
      localStorage.setItem("tokentracker_native_app", "1");
    }
    const view = render(page());
    const trigger = await screen.findByRole("button", { name: /TokenTracker APP/ });
    fireEvent.click(trigger);
    expect(await screen.findByRole("dialog")).toBeVisible();
    expect(screen.getByRole("link", { name: copy("iphone.sync_settings") })).toHaveAttribute("href", "/settings?section=cloud");
    fireEvent.click(screen.getByRole("button", { name: copy("shared.dialog.close") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: copy("iphone.card_dismiss") }));
    await waitFor(() => expect(trigger).not.toBeInTheDocument());
    view.unmount();
    render(page());
    expect(screen.getAllByRole("button", { name: copy("dashboard.overview.layout.drag_handle") })).toHaveLength(2);
    expect(localStorage.getItem("islandOnboardingDismissed")).toBe("1");
  } finally {
    vi.unstubAllGlobals();
    localStorage.clear();
  }
});

it("keeps promotional content out of browser, public, Linux and screenshot views", () => {
  const page = (extra = {}) => <DashboardView copy={copy} isLocalMode
    leftCardOrder={["statsPanel", "iphoneApp"]} rightCardOrder={["usageOverview"]} {...extra} />;
  const countHandles = () => screen.queryAllByRole("button", { name: copy("dashboard.overview.layout.drag_handle") }).length;
  const view = render(page());
  try {
    expect(countHandles()).toBe(2);
    vi.stubGlobal("webkit", { messageHandlers: { nativeBridge: {} } });
    view.rerender(page({ publicMode: true }));
    expect(countHandles()).toBe(2);
    view.rerender(page({ isLocalMode: false }));
    expect(countHandles()).toBe(2);
    view.rerender(page({ screenshotMode: true }));
    expect(screen.queryByText(copy("landing.v2.install.os_iphone"))).toBeNull();
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    view.rerender(page());
    expect(countHandles()).toBe(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
