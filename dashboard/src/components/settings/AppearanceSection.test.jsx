import React from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceSection } from "./AppearanceSection.jsx";
import * as appearance from "../../ui/foundation/AppearanceProvider.jsx";
import * as kit from "../../ui/foundation/glass-kit.js";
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
  useLocale() {
    const [locale, setLocale] = React.useState("system");
    return { locale, resolvedLocale: locale === "system" ? "en" : locale, setLocale };
  },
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

describe("Appearance language", () => {
  const originalPopover = HTMLElement.prototype.showPopover;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (!originalPopover) delete HTMLElement.prototype.showPopover;
  });

  it.each(["classic", "glass"])("keeps marks separate from labels in %s", async (mode) => {
    vi.stubGlobal("PointerEvent", MouseEvent);
    if (mode === "glass") {
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
      if (!originalPopover) HTMLElement.prototype.showPopover = vi.fn();
      vi.spyOn(appearance, "useGlass").mockReturnValue({
        ...kit,
        useGlassPopup: () => ({}),
        GlassPopupAnchor: () => null,
        GlassPopupSurface: () => null,
      });
    }
    const user = userEvent.setup();
    render(<AppearanceSection />);
    const trigger = screen.getByRole("combobox", { name: /settings.appearance.language.label/ });
    expect(Boolean(trigger.closest(".tt-glass-select"))).toBe(mode === "glass");
    expect(trigger.querySelector('[aria-hidden="true"] .lucide-globe')).toBeTruthy();
    expect(screen.getByRole("combobox", { name: /currency.label/ }).querySelector("span[aria-hidden]")).toBeNull();
    await user.click(trigger);
    for (const [name, code] of [["English", "EN"], ["日本語", "JA"], ["한국어", "KO"], ["Deutsch", "DE"], ["Français", "FR"]]) {
      const option = await screen.findByRole("option", { name });
      expect(within(option).getByText(code).closest('[aria-hidden="true"]')).toBeTruthy();
    }
    expect(screen.getByRole("option", { name: "简体中文" }).querySelector('img[data-language-flag="zh-CN"][alt=""][aria-hidden="true"]')).toBeTruthy();
    expect(screen.getByRole("option", { name: "繁體中文" }).querySelector('img[data-language-flag="zh-TW"][alt=""][aria-hidden="true"]')).toBeTruthy();
    await user.keyboard("deu{Enter}");
    expect(within(trigger).getByText("DE").closest('[aria-hidden="true"]')).toBeTruthy();
    expect(within(trigger).getByText("Deutsch")).toBeInTheDocument();
  });
});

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
