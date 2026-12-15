import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OVERVIEW_PERIOD,
  OVERVIEW_PERIODS,
  OVERVIEW_PERIOD_CHANGED_EVENT,
  OVERVIEW_PERIOD_STORAGE_KEY,
  isOverviewPeriod,
  normalizeOverviewPeriod,
  persistOverviewPeriod,
  readOverviewPeriod,
  resolveDashboardOpeningPeriods,
} from "./overview-period-pref.js";

describe("overview opening period", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("validates and normalizes opening periods with calendar month as default", () => {
    for (const period of OVERVIEW_PERIODS) {
      expect(isOverviewPeriod(period)).toBe(true);
      expect(normalizeOverviewPeriod(period)).toBe(period);
    }

    expect(readOverviewPeriod()).toBe(DEFAULT_OVERVIEW_PERIOD);
    for (const invalid of [null, undefined, "", "custom", "year", 123, {}, [], true]) {
      expect(isOverviewPeriod(invalid)).toBe(false);
      expect(normalizeOverviewPeriod(invalid)).toBe("month");
    }
  });

  it("persists all four valid periods and dispatches a same-window change event", () => {
    const events = [];
    const listener = (event) => events.push(event.detail);
    window.addEventListener(OVERVIEW_PERIOD_CHANGED_EVENT, listener);

    try {
      for (const period of ["day", "week", "month", "total"]) {
        expect(persistOverviewPeriod(period)).toBe(period);
        expect(window.localStorage.getItem(OVERVIEW_PERIOD_STORAGE_KEY)).toBe(period);
        expect(readOverviewPeriod()).toBe(period);
      }
      expect(events).toEqual(["day", "week", "month", "total"]);
    } finally {
      window.removeEventListener(OVERVIEW_PERIOD_CHANGED_EVENT, listener);
    }
  });

  it("rejects invalid periods without overwriting storage or dispatching an event", () => {
    persistOverviewPeriod("week");
    const listener = vi.fn();
    window.addEventListener(OVERVIEW_PERIOD_CHANGED_EVENT, listener);

    try {
      for (const invalid of ["custom", "year", "", null, undefined, 42]) {
        expect(persistOverviewPeriod(invalid)).toBe("week");
      }
      expect(window.localStorage.getItem(OVERVIEW_PERIOD_STORAGE_KEY)).toBe("week");
      expect(listener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(OVERVIEW_PERIOD_CHANGED_EVENT, listener);
    }
  });

  it("recovers safely when localStorage getter, getItem, or setItem throws", () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    const listener = vi.fn();
    window.addEventListener(OVERVIEW_PERIOD_CHANGED_EVENT, listener);

    try {
      const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked read");
      });
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("blocked write");
      });

      expect(readOverviewPeriod()).toBe(DEFAULT_OVERVIEW_PERIOD);
      expect(persistOverviewPeriod("day")).toBe("day");
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0][0].detail).toBe("day");
      expect(persistOverviewPeriod("custom")).toBe(DEFAULT_OVERVIEW_PERIOD);
      expect(listener).toHaveBeenCalledTimes(1);

      getItemSpy.mockRestore();
      setItemSpy.mockRestore();

      Object.defineProperty(window, "localStorage", {
        configurable: true,
        get() {
          throw new DOMException("SecurityError", "SecurityError");
        },
      });

      expect(readOverviewPeriod()).toBe(DEFAULT_OVERVIEW_PERIOD);
      expect(persistOverviewPeriod("total")).toBe("total");
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener.mock.calls[1][0].detail).toBe("total");
    } finally {
      window.removeEventListener(OVERVIEW_PERIOD_CHANGED_EVENT, listener);
      if (descriptor) {
        Object.defineProperty(window, "localStorage", descriptor);
      }
    }
  });

  it("resolves dashboard opening periods across default, saved pref, publicMode, and trendReturn", () => {
    expect(resolveDashboardOpeningPeriods()).toEqual({
      openingPeriod: "month",
      selectedPeriod: "month",
      prevPeriod: "month",
    });

    persistOverviewPeriod("week");
    expect(resolveDashboardOpeningPeriods()).toEqual({
      openingPeriod: "week",
      selectedPeriod: "week",
      prevPeriod: "week",
    });

    expect(resolveDashboardOpeningPeriods({ publicMode: true })).toEqual({
      openingPeriod: "month",
      selectedPeriod: "month",
      prevPeriod: "month",
    });

    expect(
      resolveDashboardOpeningPeriods({
        trendReturn: { period: "total", from: null, to: null },
      }),
    ).toEqual({
      openingPeriod: "week",
      selectedPeriod: "total",
      prevPeriod: "total",
    });

    expect(
      resolveDashboardOpeningPeriods({
        trendReturn: { period: "custom", from: "2026-04-01", to: "2026-04-07" },
      }),
    ).toEqual({
      openingPeriod: "week",
      selectedPeriod: "custom",
      prevPeriod: "week",
    });

    expect(
      resolveDashboardOpeningPeriods({
        trendReturn: { period: "custom", from: "2026-04-01", to: null },
      }),
    ).toEqual({
      openingPeriod: "week",
      selectedPeriod: "week",
      prevPeriod: "week",
    });

    expect(
      resolveDashboardOpeningPeriods({
        trendReturn: { period: "custom", from: null, to: "2026-04-07" },
      }),
    ).toEqual({
      openingPeriod: "week",
      selectedPeriod: "week",
      prevPeriod: "week",
    });

    expect(
      resolveDashboardOpeningPeriods({
        trendReturn: { period: "year", from: null, to: null },
      }),
    ).toEqual({
      openingPeriod: "week",
      selectedPeriod: "week",
      prevPeriod: "week",
    });
  });
});
