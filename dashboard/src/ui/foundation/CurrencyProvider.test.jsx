import React from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrencyProvider } from "./CurrencyProvider.jsx";
import { useCurrency } from "../../hooks/useCurrency.js";
import { persistCurrency, persistExchangeRates } from "../../lib/currency";
import { fetchUsdRates } from "../../lib/exchange-rate";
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
