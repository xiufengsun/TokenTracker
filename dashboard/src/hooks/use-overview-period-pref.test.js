import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OVERVIEW_PERIOD,
  OVERVIEW_PERIOD_CHANGED_EVENT,
  OVERVIEW_PERIOD_STORAGE_KEY,
  persistOverviewPeriod,
} from "../lib/overview-period-pref.js";
import { useOverviewPeriodPref } from "./use-overview-period-pref.js";

describe("useOverviewPeriodPref", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("reads the initial preference and updates valid values", () => {
    persistOverviewPeriod("week");
    const { result } = renderHook(() => useOverviewPeriodPref());

    expect(result.current.period).toBe("week");

    act(() => {
      result.current.setOverviewPeriod("day");
    });

    expect(result.current.period).toBe("day");
    expect(window.localStorage.getItem(OVERVIEW_PERIOD_STORAGE_KEY)).toBe("day");
  });

  it("treats invalid updates as a no-op even when localStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked read");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked write");
    });

    const { result } = renderHook(() => useOverviewPeriodPref());
    expect(result.current.period).toBe(DEFAULT_OVERVIEW_PERIOD);

    act(() => {
      result.current.setOverviewPeriod("day");
    });
    expect(result.current.period).toBe("day");

    act(() => {
      result.current.setOverviewPeriod("custom");
      result.current.setOverviewPeriod("year");
      result.current.setOverviewPeriod(null);
    });
    expect(result.current.period).toBe("day");
  });

  it("syncs with cross-tab storage events and ignores unrelated keys", () => {
    const { result } = renderHook(() => useOverviewPeriodPref());
    expect(result.current.period).toBe("month");

    act(() => {
      window.localStorage.setItem(OVERVIEW_PERIOD_STORAGE_KEY, "total");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: OVERVIEW_PERIOD_STORAGE_KEY,
          newValue: "total",
        }),
      );
    });
    expect(result.current.period).toBe("total");

    act(() => {
      window.localStorage.setItem(OVERVIEW_PERIOD_STORAGE_KEY, "week");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "tt.theme",
          newValue: "dark",
        }),
      );
    });
    expect(result.current.period).toBe("total");

    act(() => {
      window.localStorage.removeItem(OVERVIEW_PERIOD_STORAGE_KEY);
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: OVERVIEW_PERIOD_STORAGE_KEY,
          newValue: null,
        }),
      );
    });
    expect(result.current.period).toBe("month");

    act(() => {
      window.localStorage.setItem(OVERVIEW_PERIOD_STORAGE_KEY, "day");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: OVERVIEW_PERIOD_STORAGE_KEY,
          newValue: "day",
        }),
      );
    });
    expect(result.current.period).toBe("day");

    act(() => {
      window.localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));
    });
    expect(result.current.period).toBe("month");
  });

  it("reads live localStorage on stale storage events and non-localStorage clears", () => {
    const { result } = renderHook(() => useOverviewPeriodPref());
    expect(result.current.period).toBe("month");

    act(() => {
      window.localStorage.setItem(OVERVIEW_PERIOD_STORAGE_KEY, "day");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: OVERVIEW_PERIOD_STORAGE_KEY,
          newValue: "week",
        }),
      );
    });
    expect(result.current.period).toBe("day");

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null, newValue: null }));
    });
    expect(result.current.period).toBe("day");
  });

  it("syncs two hook instances in the same window even when storage writes fail", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("private mode");
    });

    const first = renderHook(() => useOverviewPeriodPref());
    const second = renderHook(() => useOverviewPeriodPref());

    expect(first.result.current.period).toBe("month");
    expect(second.result.current.period).toBe("month");

    act(() => {
      first.result.current.setOverviewPeriod("week");
    });

    expect(first.result.current.period).toBe("week");
    expect(second.result.current.period).toBe("week");

    act(() => {
      second.result.current.setOverviewPeriod("total");
    });

    expect(first.result.current.period).toBe("total");
    expect(second.result.current.period).toBe("total");
  });

  it("falls back to reading storage when a custom change event carries invalid detail", () => {
    persistOverviewPeriod("week");
    const { result } = renderHook(() => useOverviewPeriodPref());
    expect(result.current.period).toBe("week");

    window.localStorage.setItem(OVERVIEW_PERIOD_STORAGE_KEY, "day");
    act(() => {
      window.dispatchEvent(new CustomEvent(OVERVIEW_PERIOD_CHANGED_EVENT, { detail: "custom" }));
    });
    expect(result.current.period).toBe("day");
  });

  it("removes window event listeners on unmount", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");

    const { unmount } = renderHook(() => useOverviewPeriodPref());

    const addedStorage = addSpy.mock.calls.find(([type]) => type === "storage");
    const addedCustom = addSpy.mock.calls.find(([type]) => type === OVERVIEW_PERIOD_CHANGED_EVENT);
    expect(addedStorage).toBeTruthy();
    expect(addedCustom).toBeTruthy();

    unmount();

    expect(removeSpy).toHaveBeenCalledWith("storage", addedStorage[1]);
    expect(removeSpy).toHaveBeenCalledWith(OVERVIEW_PERIOD_CHANGED_EVENT, addedCustom[1]);
  });
});
