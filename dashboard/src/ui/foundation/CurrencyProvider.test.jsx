import React from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrencyProvider } from "./CurrencyProvider.jsx";
import { useCurrency } from "../../hooks/useCurrency.js";
import { EXCHANGE_RATE_SNAPSHOT_STORAGE_KEY, getInitialExchangeRates, persistCurrency, persistExchangeRates } from "../../lib/currency";
import { EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY, fetchUsdRates } from "../../lib/exchange-rate";
vi.mock("../../lib/exchange-rate", async (importOriginal) => ({
  ...await importOriginal(), fetchUsdRates: vi.fn(),
}));
beforeEach(() => { localStorage.clear(); fetchUsdRates.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("CurrencyProvider source-date freshness", () => {
  it("refreshes a recently fetched previous-publication cache when provider next update is due", async () => {
    const now = Date.now();
    persistCurrency("CNY");
    persistExchangeRates({ rates: { USD: 1, CNY: 6.6916 }, source: "fetched", fetchedAt: now - 300000,
      sourceUpdatedAt: now - 86400000 - 60000, nextUpdateAt: now - 60000 });
    fetchUsdRates.mockResolvedValue({ rates: { USD: 1, CNY: 6.682196 }, fetchedAt: now,
      sourceUpdatedAt: now - 60000, nextUpdateAt: now + 86400000 - 60000 });
    const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
    await waitFor(() => expect(result.current.rate).toBe(6.682196));
    expect(result.current.rateFreshness).toBe("current");
    expect(result.current.rateSourceUpdatedAt).toBe(now - 60000);
    expect(result.current.refreshAvailable).toBe(false);
    await act(async () => { await result.current.refreshRates(); await result.current.refreshRates(); });
    expect(fetchUsdRates).toHaveBeenCalledTimes(1);
  });

  it("labels legacy cache unknown until the first successful timestamped update", async () => {
    persistCurrency("CNY");
    persistExchangeRates({ rates: { USD: 1, CNY: 6.6916 }, source: "fetched", fetchedAt: Date.now() });
    fetchUsdRates.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
    await waitFor(() => expect(result.current.refreshFailed).toBe(true));
    expect(result.current.rate).toBe(6.6916);
    expect(result.current.rateFreshness).toBe("unknown");
    expect(result.current.rateSourceUpdatedAt).toBeNull();
    await act(async () => { await result.current.refreshRates(); });
    expect(fetchUsdRates).toHaveBeenCalledTimes(1);
  });

  it("refreshes on focus at the next provider boundary and never overwrites a newer published rate with an old one", async () => {
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      persistCurrency("CNY");
      persistExchangeRates({ rates: { USD: 1, CNY: 6.68 }, source: "fetched", fetchedAt: now, sourceUpdatedAt: now - 86399000, nextUpdateAt: now + 1000 });
      fetchUsdRates.mockResolvedValue({ rates: { USD: 1, CNY: 7.1 }, fetchedAt: now + 1001,
        sourceUpdatedAt: now - 2 * 86400000, nextUpdateAt: now - 86400000 });
      const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
      expect(result.current.rateFreshness).toBe("current");
      expect(fetchUsdRates).not.toHaveBeenCalled();
      spy.mockReturnValue(now + 1001);
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await waitFor(() => expect(result.current.refreshFailed).toBe(true));
      expect(result.current.rate).toBe(6.68);
      expect(result.current.rateFreshness).toBe("stale");
    } finally { spy.mockRestore(); }
  });
});

describe("missing currencies and persisted cooldown", () => {
 it("uses a bundled rate without labeling it observed", async () => {
  const now=Date.now();
  persistCurrency("HKD");
  persistExchangeRates({rates:{USD:1,CNY:6.68},source:"fetched",fetchedAt:now,sourceUpdatedAt:now-1000,nextUpdateAt:now+86400000-1000});
  fetchUsdRates.mockResolvedValue({rates:{USD:1,CNY:6.69},fetchedAt:now,sourceUpdatedAt:now-1000,nextUpdateAt:now+86400000-1000});
  const {result,unmount}=renderHook(useCurrency,{wrapper:CurrencyProvider});
  await waitFor(()=>expect(result.current.refreshing).toBe(false));
  expect(result.current.rate).toBe(7.8);
  expect(result.current.rateSource).toBe("default");
  expect(result.current.rateFreshness).toBe("default");
  expect(result.current.rateSourceUpdatedAt).toBeNull();
  expect(fetchUsdRates).toHaveBeenCalledTimes(1);
  unmount();
  const again=renderHook(useCurrency,{wrapper:CurrencyProvider});
  await act(async()=>{await again.result.current.refreshRates();});
  expect(fetchUsdRates).toHaveBeenCalledTimes(1);
 });
});

describe("shared persistent state across providers", () => {
  it("shares the claim and result in one document while keeping currency selections local", async () => {
    const now = Date.now();
    const a = renderHook(useCurrency, { wrapper: CurrencyProvider });
    const b = renderHook(useCurrency, { wrapper: CurrencyProvider });
    let release;
    fetchUsdRates.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    let pending;
    await act(async () => { pending = a.result.current.refreshRates(); });
    expect(b.result.current.refreshAvailable).toBe(false);
    act(() => b.result.current.setCurrency("EUR"));
    await act(async () => {
      release({ rates: { USD: 1, CNY: 6.8 }, fetchedAt: now, sourceUpdatedAt: now - 1000 });
      await pending;
    });
    expect(a.result.current.currency).toBe("USD");
    expect(b.result.current.currency).toBe("EUR");
    expect(b.result.current.rates.CNY).toBe(6.8);
    expect(b.result.current.rateSource).toBe("default");
    expect(b.result.current.rateSourceUpdatedAt).toBeNull();
    expect(fetchUsdRates).toHaveBeenCalledTimes(1);
  });

  it.each(["storage", "focus", "online", "visibilitychange", "minute"])("recovers shared state on %s", (event) => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
      localStorage.setItem(EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY, String(now));
      persistExchangeRates({ rates: { USD: 1, CNY: 6.9 }, source: "fetched", fetchedAt: now, sourceUpdatedAt: now - 1000 });
      act(() => {
        if (event === "minute") vi.advanceTimersByTime(60000);
        else if (event === "storage") window.dispatchEvent(new StorageEvent(event, { key: EXCHANGE_RATE_SNAPSHOT_STORAGE_KEY }));
        else if (event === "visibilitychange") document.dispatchEvent(new Event(event));
        else window.dispatchEvent(new Event(event));
      });
      expect(result.current.rates.CNY).toBe(6.9);
      expect(result.current.refreshAvailable).toBe(false);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("disables refresh after a missed claim or an attempt-only storage event", async () => {
    const a = renderHook(useCurrency, { wrapper: CurrencyProvider });
    const b = renderHook(useCurrency, { wrapper: CurrencyProvider });
    localStorage.setItem(EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY, String(Date.now()));
    await act(async () => { await a.result.current.refreshRates(); });
    expect(a.result.current.refreshAvailable).toBe(false);
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY })));
    expect(b.result.current.refreshAvailable).toBe(false);
    expect(fetchUsdRates).not.toHaveBeenCalled();
  });

  it.each(["equal publication with an older fetch", "undated response"])("guards the claim and commit against a delayed %s", async (scenario) => {
    const now = Date.now();
    let held = false;
    const request = vi.fn(async (_name, update) => {
      held = true;
      try { return await update(); } finally { held = false; }
    });
    vi.stubGlobal("navigator", { locks: { request } });
    try {
      const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
      const peer = renderHook(useCurrency, { wrapper: CurrencyProvider });
      const latest = { rates: { USD: 1, CNY: 6.9 }, source: "fetched", fetchedAt: now, sourceUpdatedAt: now - 2000 };
      let lockedDuringFetch;
      fetchUsdRates.mockImplementation(async () => {
        lockedDuringFetch = held;
        persistExchangeRates(latest);
        return { rates: { USD: 1, CNY: 6.8 }, fetchedAt: now - 1000,
          sourceUpdatedAt: scenario === "undated response" ? null : latest.sourceUpdatedAt };
      });
      await act(async () => { await Promise.all([result.current.refreshRates(), peer.result.current.refreshRates()]); });
      expect(lockedDuringFetch).toBe(false);
      expect(fetchUsdRates).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledTimes(3);
      expect(result.current.rates.CNY).toBe(6.9);
      expect(getInitialExchangeRates().rates.CNY).toBe(6.9);
    } finally {
      vi.unstubAllGlobals();
    }
  });

 it("reconciles a second mounted provider after another refresh (including cooldown)", async () => {
  const now=Date.now();
  persistCurrency("CNY");
  persistExchangeRates({rates:{USD:1,CNY:6.7},source:"fetched",fetchedAt:now-1000,sourceUpdatedAt:now-2000,nextUpdateAt:now+3600000});
  fetchUsdRates.mockResolvedValue({rates:{USD:1,CNY:6.8},fetchedAt:now,sourceUpdatedAt:now-1000,nextUpdateAt:now+86400000-1000});
  const a=renderHook(useCurrency,{wrapper:CurrencyProvider}), b=renderHook(useCurrency,{wrapper:CurrencyProvider});
  expect(b.result.current.rate).toBe(6.7); expect(b.result.current.refreshAvailable).toBe(true);
  await act(async()=>{await a.result.current.refreshRates();});
  await act(async()=>{window.dispatchEvent(new StorageEvent("storage",{key:"tokentracker-exchange-rate-snapshot-v2",storageArea:localStorage}));window.dispatchEvent(new StorageEvent("storage",{key:"tokentracker-exchange-rate-last-attempt",storageArea:localStorage}));});
  expect(b.result.current.rate).toBe(6.8);
  expect(b.result.current.refreshAvailable).toBe(false);
 });
 it("rejects a delayed P1 response even if P2 was persisted elsewhere before the storage event", async () => {
  const now=Date.now();
  persistCurrency("CNY");
  persistExchangeRates({rates:{USD:1,CNY:6.7},source:"fetched",fetchedAt:now-2000,sourceUpdatedAt:now-3000,nextUpdateAt:now+3600000});
  let release;
  fetchUsdRates.mockImplementation(()=>new Promise(r=>{release=r;}));
  const {result}=renderHook(useCurrency,{wrapper:CurrencyProvider});
  let inFlight; act(()=>{inFlight=result.current.refreshRates();});
  await waitFor(()=>expect(release).toBeTypeOf("function"));
  persistExchangeRates({rates:{USD:1,CNY:6.9},source:"fetched",fetchedAt:now,sourceUpdatedAt:now-1000,nextUpdateAt:now+86400000-1000});
  await act(async()=>{release({rates:{USD:1,CNY:6.8},fetchedAt:now,sourceUpdatedAt:now-2000,nextUpdateAt:now+86400000-2000});await inFlight;});
  expect(result.current.rate).toBe(6.9);
  expect(result.current.refreshFailed).toBe(false);
  expect(JSON.parse(localStorage.getItem("tokentracker-exchange-rate-snapshot-v2")).rates.CNY).toBe(6.9);
 });
});

describe("fetch-time ordering after a system clock correction", () => {
  it("accepts an undated response when the persisted fetch and attempt were recorded in the future", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    persistCurrency("CNY");
    persistExchangeRates({ rates: { USD: 1, CNY: 7 }, source: "fetched",
      fetchedAt: now + 86400000, sourceUpdatedAt: null });
    localStorage.setItem(EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY, String(now + 86400000));
    fetchUsdRates.mockResolvedValue({ rates: { USD: 1, CNY: 6.8 }, fetchedAt: now,
      sourceUpdatedAt: null, nextUpdateAt: null });
    const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
    await waitFor(() => expect(result.current.refreshing).toBe(false));
    expect(result.current.rate).toBe(6.8);
    expect(result.current.rateFreshness).toBe("unknown");
    expect(result.current.refreshFailed).toBe(false);
    expect(result.current.refreshAvailable).toBe(false);
    expect(fetchUsdRates).toHaveBeenCalledTimes(1);
    expect(getInitialExchangeRates().fetchedAt).toBe(now);
    expect(Number(localStorage.getItem(EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY))).toBe(now);
    clock.mockRestore();
  });

  it("does not adopt a future fetchedAt from shared storage over a valid equal-publication snapshot", () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    persistExchangeRates({ rates: { USD: 1, CNY: 6.8 }, source: "fetched",
      fetchedAt: now - 1000, sourceUpdatedAt: now - 2000 });
    const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
    persistExchangeRates({ rates: { USD: 1, CNY: 7 }, source: "fetched",
      fetchedAt: now + 86400000, sourceUpdatedAt: now - 2000 });
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: EXCHANGE_RATE_SNAPSHOT_STORAGE_KEY })));
    expect(result.current.rates.CNY).toBe(6.8);
  });

  it("accepts a valid same-publication fetch from another window after a clock rollback", () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    persistExchangeRates({ rates: { USD: 1, CNY: 7 }, source: "fetched",
      fetchedAt: now + 86400000, sourceUpdatedAt: now - 2000 });
    const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
    persistExchangeRates({ rates: { USD: 1, CNY: 6.8 }, source: "fetched",
      fetchedAt: now, sourceUpdatedAt: now - 2000 });
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: EXCHANGE_RATE_SNAPSHOT_STORAGE_KEY })));
    expect(result.current.rates.CNY).toBe(6.8);
  });

  it("still rejects a genuinely older provider publication despite a future cached fetch time", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    persistExchangeRates({ rates: { USD: 1, CNY: 6.9 }, source: "fetched",
      fetchedAt: now + 86400000, sourceUpdatedAt: now - 1000 });
    fetchUsdRates.mockResolvedValue({ rates: { USD: 1, CNY: 7 }, fetchedAt: now,
      sourceUpdatedAt: now - 10000, nextUpdateAt: null });
    const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
    await act(async () => { await result.current.refreshRates(); });
    expect(result.current.rates.CNY).toBe(6.9);
    expect(result.current.refreshFailed).toBe(true);
    expect(getInitialExchangeRates().rates.CNY).toBe(6.9);
  });
});
