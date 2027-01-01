import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceSection } from "./AppearanceSection.jsx";
import { OVERVIEW_PERIOD_STORAGE_KEY } from "../../lib/overview-period-pref.js";

const segmentedControlCalls = [];

vi.mock("./Controls.jsx", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    SegmentedControl: function SpySegmentedControl(props) {
      segmentedControlCalls.push(props);
      return <actual.SegmentedControl {...props} />;
    },
  };
});

vi.mock("../../hooks/useTheme.js", () => ({
  useTheme: () => ({ theme: "system", setTheme: vi.fn() }),
}));

vi.mock("../../hooks/useLocale.js", () => ({
  useLocale: () => ({ locale: "system", setLocale: vi.fn() }),
}));

vi.mock("../../hooks/useCurrency.js", () => ({
  useCurrency: () => ({
    currency: "USD",
    rate: 1,
    rateSource: "default",
    rateFetchedAt: null,
    setCurrency: vi.fn(),
  }),
}));

vi.mock("../../hooks/useTokenFormat.js", () => ({
  useTokenFormat: () => ({
    mode: "compact",
    setMode: vi.fn(),
    unitSystem: "english",
    setUnitSystem: vi.fn(),
    grouping: "thousand",
    setGrouping: vi.fn(),
  }),
}));

vi.mock("../../lib/copy", () => ({
  copy: (key) => key,
}));

describe("AppearanceSection opening range", () => {
  beforeEach(() => {
    window.localStorage.clear();
    segmentedControlCalls.length = 0;
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("defaults to month, offers only the four opening periods, and passes ariaLabel", () => {
    render(<AppearanceSection />);

    expect(screen.getByText("settings.appearance.overview_period.label")).toBeInTheDocument();
    expect(screen.getByText("settings.appearance.overview_period.hint")).toBeInTheDocument();

    const day = screen.getByRole("button", { name: "usage.period.day" });
    const week = screen.getByRole("button", { name: "usage.period.week" });
    const month = screen.getByRole("button", { name: "usage.period.month" });
    const total = screen.getByRole("button", { name: "usage.period.total" });

    expect(day).toHaveAttribute("aria-pressed", "false");
    expect(week).toHaveAttribute("aria-pressed", "false");
    expect(month).toHaveAttribute("aria-pressed", "true");
    expect(total).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: "usage.period.custom" })).not.toBeInTheDocument();

    const openingControl = segmentedControlCalls.find(
      (call) => call.ariaLabel === "settings.appearance.overview_period.label",
    );
    expect(openingControl).toBeTruthy();
    expect(openingControl.options.map((opt) => opt.value)).toEqual(["day", "week", "month", "total"]);
  });

  it("persists click selection and updates pressed state", async () => {
    const user = userEvent.setup();
    render(<AppearanceSection />);

    const month = screen.getByRole("button", { name: "usage.period.month" });
    const day = screen.getByRole("button", { name: "usage.period.day" });

    await user.click(day);

    expect(day).toHaveAttribute("aria-pressed", "true");
    expect(month).toHaveAttribute("aria-pressed", "false");
    expect(window.localStorage.getItem(OVERVIEW_PERIOD_STORAGE_KEY)).toBe("day");
  });

  it("syncs selection when another tab changes localStorage", () => {
    render(<AppearanceSection />);

    const month = screen.getByRole("button", { name: "usage.period.month" });
    const week = screen.getByRole("button", { name: "usage.period.week" });
    expect(month).toHaveAttribute("aria-pressed", "true");

    act(() => {
      window.localStorage.setItem(OVERVIEW_PERIOD_STORAGE_KEY, "week");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: OVERVIEW_PERIOD_STORAGE_KEY,
          newValue: "week",
        }),
      );
    });

    expect(week).toHaveAttribute("aria-pressed", "true");
    expect(month).toHaveAttribute("aria-pressed", "false");

    act(() => {
      window.localStorage.removeItem(OVERVIEW_PERIOD_STORAGE_KEY);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: OVERVIEW_PERIOD_STORAGE_KEY,
          newValue: null,
        }),
      );
    });

    expect(month).toHaveAttribute("aria-pressed", "true");
    expect(week).toHaveAttribute("aria-pressed", "false");
  });
});

describe("AppearanceSection timezone preference", () => {
  it("defaults to system, previews the UTC slider, stores fixed offsets and optional IANA refinement", async () => {
    window.localStorage.removeItem("tokentracker.display_timezone");
    const user = userEvent.setup();
    render(<AppearanceSection />);
    const slider = screen.getByRole("slider", { name: "settings.appearance.timezone.slider" });
    const autoDst = screen.getByRole("checkbox", { name: "settings.appearance.timezone.autoDst" });
    const region = screen.getByRole("combobox", { name: "settings.appearance.timezone.region" });
    expect(autoDst).toBeChecked();
    expect(region).toHaveValue("system");
    expect(slider).toBeInTheDocument();

    await user.selectOptions(region, "Asia/Singapore");
    expect(region).toHaveValue("Asia/Singapore");
    expect(window.localStorage.getItem("tokentracker.display_timezone")).toBe("Asia/Singapore");
    act(() => {
      window.localStorage.setItem("tokentracker.display_timezone", "UTC");
      window.dispatchEvent(new StorageEvent("storage", {key: "tokentracker.display_timezone", newValue:"UTC"}));
    });
    expect(region).toHaveValue("UTC");
    expect(slider).toHaveValue("0");

    // Dragging the slider previews the offset immediately and commits a fixed
    // offset after the 300ms debounce.
    fireEvent.change(slider, { target: { value: "120" } });
    expect(screen.getByText("UTC+2")).toBeInTheDocument();
    await waitFor(() => {
      expect(window.localStorage.getItem("tokentracker.display_timezone")).toBe("fixed:120");
    });
    expect(autoDst).not.toBeChecked();

    // Re-enabling automatic DST restores region selection and allows system.
    await user.click(autoDst);
    expect(window.localStorage.getItem("tokentracker.display_timezone")).toBe("UTC");
    await user.selectOptions(screen.getByRole("combobox", { name: "settings.appearance.timezone.region" }), "system");
    expect(window.localStorage.getItem("tokentracker.display_timezone")).toBe("system");
    window.localStorage.removeItem("tokentracker.display_timezone");
  });
});


it("previews a paused pointer drag without committing or changing the surrounding layout", async () => {
  vi.useFakeTimers();
  try {
    window.localStorage.setItem("tokentracker.display_timezone", "fixed:0");
    render(<AppearanceSection />);
    const slider = screen.getByRole("slider", { name: "settings.appearance.timezone.slider" });
    const stableRow = slider.closest("[class*=\"sm:items-start\"]");
    expect(stableRow).toBeTruthy();
    expect(stableRow.querySelector("[class*=\"sm:w-1/2\"]")).toBeTruthy();
    const slot = slider.parentElement.querySelector(".h-8");
    expect(slot).toBeTruthy();
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: "480" } });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(window.localStorage.getItem("tokentracker.display_timezone")).toBe("fixed:0");
    expect(screen.getByText("UTC+8")).toBeInTheDocument();
    fireEvent.change(slider, { target: { value: "-720" } });
    expect(slider.parentElement.querySelector(".h-8")).toBe(slot);
    fireEvent.pointerUp(window);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(window.localStorage.getItem("tokentracker.display_timezone")).toBe("fixed:-720");
  } finally {
    vi.useRealTimers();
    window.localStorage.removeItem("tokentracker.display_timezone");
  }
});
