import React from "react";
import { cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrencyProvider } from "./CurrencyProvider.jsx";
import { useCurrency } from "../../hooks/useCurrency.js";
import { persistCurrency, persistExchangeRates, DEFAULT_RATES } from "../../lib/currency";
import { fetchUsdRates } from "../../lib/exchange-rate";
import { formatUsdCurrency } from "../../lib/format";

vi.mock("../../lib/native-bridge.js", () => ({
  isNativeEmbed: () => false,
  setNativeSetting: vi.fn(),
}));
vi.mock("../../lib/exchange-rate", async importOriginal => ({
  ...await importOriginal(),
  fetchUsdRates: vi.fn(),
}));

beforeEach(() => {
  window.localStorage.clear();
  fetchUsdRates.mockReset();
});
afterEach(cleanup);

describe("CurrencyProvider currency expansion", () => {
  it("fetches the newly selected rate even when old-version cache is recent", async () => {
    persistCurrency("SGD");
    persistExchangeRates({ rates: { USD: 1, EUR: .91 }, source: "fetched", fetchedAt: Date.now() });
    fetchUsdRates.mockResolvedValue({ rates: { USD: 1, SGD: 1.35 }, fetchedAt: Date.now() });
    const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
    await waitFor(() => expect(result.current.rate).toBe(1.35));
    expect(result.current.rateSource).toBe("fetched");
    expect(fetchUsdRates).toHaveBeenCalledTimes(1);
    expect(formatUsdCurrency(10, result.current)).toBe("S$13.50");
  });

  it("uses the bundled rate labelled default if an expanded currency is absent from the live response", async () => {
    persistCurrency("TWD");
    persistExchangeRates({ rates: { USD: 1, EUR: .91 }, source: "fetched", fetchedAt: Date.now() });
    fetchUsdRates.mockResolvedValue({ rates: { USD: 1, EUR: .93 }, fetchedAt: Date.now() });
    const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
    await waitFor(() => expect(result.current.rates.EUR).toBe(.93));
    expect(result.current.rate).toBe(DEFAULT_RATES.TWD);
    expect(result.current.rateSource).toBe("default");
    expect(result.current.rateFetchedAt).toBeNull();
    expect(fetchUsdRates).toHaveBeenCalledTimes(1);
    expect(JSON.parse(window.localStorage.getItem("tokentracker-exchange-rates")).TWD).toBeUndefined();
  });

  it("retains a valid cached selected rate on network failure", async () => {
    persistCurrency("CAD");
    persistExchangeRates({ rates: { USD: 1, CAD: 1.42 }, source: "fetched", fetchedAt: Date.now() - 2 * 24 * 60 * 60 * 1000 });
    fetchUsdRates.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(useCurrency, { wrapper: CurrencyProvider });
    await waitFor(() => expect(fetchUsdRates).toHaveBeenCalledTimes(1));
    expect(result.current.rate).toBe(1.42);
    expect(result.current.rateSource).toBe("fetched");
  });
});
