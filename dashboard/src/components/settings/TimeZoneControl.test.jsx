import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TimeZoneControl } from "./TimeZoneControl.jsx";
import { DISPLAY_TIMEZONE_KEY, getDisplayTimeZonePreference, setDisplayTimeZonePreference } from "../../lib/timezone";

vi.mock("../../lib/copy", () => ({ copy: (key) => key }));
vi.mock("../../hooks/useLocale.js", () => ({ useLocale: () => ({ locale: "system", resolvedLocale: "zh" }) }));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.removeItem(DISPLAY_TIMEZONE_KEY);
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  localStorage.removeItem(DISPLAY_TIMEZONE_KEY);
});

function setPref(value) {
  act(() => { setDisplayTimeZonePreference(value); });
}

describe("TimeZoneControl", () => {
  it("exposes the offset and a keyboard-focusable compact adjustment group", () => {
    setPref("fixed:330");
    render(<TimeZoneControl />);
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", "UTC+5:30");
    const group = screen.getByRole("group", { name: "settings.appearance.timezone.manualAdjust" });
    expect([...group.querySelectorAll("button")].map(b => b.textContent)).toEqual([
      "settings.appearance.timezone.minus1h", "settings.appearance.timezone.minus30m",
      "settings.appearance.timezone.plus30m", "settings.appearance.timezone.plus1h",
    ]);
    expect([...group.querySelectorAll("button")].every(b => b.classList.contains("tt-focus-ring"))).toBe(true);
    fireEvent.change(screen.getByRole("slider"), { target: { value: "345" } });
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", "UTC+5:45");
  });
  it("debounces slider changes, previews the offset and representative regions, and cancels stale timers on mode switches", () => {
    render(<TimeZoneControl />);
    const slider = screen.getByRole("slider");
    fireEvent.change(slider, { target: { value: "120" } });
    expect(screen.getByText("UTC+2")).toBeTruthy();
    expect(screen.getAllByText(/·/).length).toBeGreaterThan(0);
    act(() => { vi.advanceTimersByTime(299); });
    expect(getDisplayTimeZonePreference()).toBe("system");
    act(() => { vi.advanceTimersByTime(1); });
    expect(getDisplayTimeZonePreference()).toBe("fixed:120");

    fireEvent.change(screen.getByRole("slider"), { target: { value: "330" } });
    // Re-enabling automatic DST cancels the pending 330-minute commit.
    fireEvent.click(screen.getByRole("checkbox"));
    act(() => { vi.advanceTimersByTime(400); });
    expect(getDisplayTimeZonePreference()).toBe("system");
    expect(screen.queryByText("UTC+5:30")).toBeNull();
  });

  it("applies manual adjustment and region examples to the previewed offset, not the old saved value", () => {
    setPref("fixed:0");
    render(<TimeZoneControl />);
    fireEvent.change(screen.getByRole("slider"), { target: { value: "345" } });
    expect(screen.getByText("UTC+5:45")).toBeTruthy();
    expect(screen.getAllByText(/·/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText("settings.appearance.timezone.plus30m"));
    expect(getDisplayTimeZonePreference()).toBe("fixed:375");
    expect(screen.getByText("UTC+6:15")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(400); });
    expect(getDisplayTimeZonePreference()).toBe("fixed:375");
  });

  it("toggles automatic DST and keeps the selected IANA zone visible while searching", () => {
    setPref("fixed:120");
    render(<TimeZoneControl />);
    expect(screen.getByRole("slider")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(getDisplayTimeZonePreference()).toBe("system");
    expect(screen.getByRole("combobox")).toBeTruthy();
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "zzz-no-zone" } });
    const select = screen.getByRole("combobox");
    expect([...select.options].some((option) => option.value === "system")).toBe(true);
  });

  it("keeps the current IANA selection in the list even when the search filters it out", () => {
    setPref("Asia/Shanghai");
    render(<TimeZoneControl />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz-no-zone" } });
    const select = screen.getByRole("combobox");
    expect(select.value).toBe("Asia/Shanghai");
    expect([...select.options].some((option) => option.value === "Asia/Shanghai")).toBe(true);
  });

  it("uses the resolved system language and cancels an obsolete drag on external choice", () => {
    setPref("Asia/Shanghai");
    render(<TimeZoneControl />);
    expect(screen.getByText(/中国 ·/)).toBeTruthy();
    fireEvent.change(screen.getByRole("slider"), { target: { value: "120" } });
    setPref("Asia/Singapore");
    act(() => { vi.advanceTimersByTime(400); });
    expect(getDisplayTimeZonePreference()).toBe("Asia/Singapore");
    expect(screen.getByRole("combobox")).toHaveValue("Asia/Singapore");
  });

  it("makes manual adjustments reversible and clamped to the offset bounds", () => {
    setPref("fixed:0");
    render(<TimeZoneControl />);
    const buttons = screen.getAllByRole("button").map((button) => button.textContent);
    expect(buttons).toEqual(expect.arrayContaining([
      "settings.appearance.timezone.minus1h",
      "settings.appearance.timezone.minus30m",
      "settings.appearance.timezone.plus1h",
      "settings.appearance.timezone.plus30m",
    ]));
    fireEvent.click(screen.getByText("settings.appearance.timezone.plus1h"));
    expect(getDisplayTimeZonePreference()).toBe("fixed:60");
    fireEvent.click(screen.getByText("settings.appearance.timezone.minus30m"));
    expect(getDisplayTimeZonePreference()).toBe("fixed:30");
    fireEvent.click(screen.getByText("settings.appearance.timezone.plus30m"));
    expect(getDisplayTimeZonePreference()).toBe("fixed:60");
    fireEvent.click(screen.getByText("settings.appearance.timezone.minus1h"));
    expect(getDisplayTimeZonePreference()).toBe("fixed:0");

    setPref("fixed:840");
    fireEvent.click(screen.getByText("settings.appearance.timezone.plus1h"));
    expect(getDisplayTimeZonePreference()).toBe("fixed:840");
    fireEvent.click(screen.getByText("settings.appearance.timezone.minus1h"));
    expect(getDisplayTimeZonePreference()).toBe("fixed:780");
  });
});
