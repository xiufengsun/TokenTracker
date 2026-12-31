import { describe, expect, it, vi } from "vitest";
import { fetchUsdRates, shouldRefetch, EXCHANGE_RATE_TTL_MS, rateRefreshDue, canRefreshRates } from "./exchange-rate";

describe("shouldRefetch", () => {
  it("returns true when never fetched", () => {
    expect(shouldRefetch(null)).toBe(true);
    expect(shouldRefetch(undefined)).toBe(true);
    expect(shouldRefetch(0)).toBe(true);
  });

  it("returns false within TTL", () => {
    const now = 1_700_000_000_000;
    expect(shouldRefetch(now - 1000, EXCHANGE_RATE_TTL_MS, now)).toBe(false);
  });

  it("returns true after TTL", () => {
    const now = 1_700_000_000_000;
    expect(shouldRefetch(now - EXCHANGE_RATE_TTL_MS - 1, EXCHANGE_RATE_TTL_MS, now)).toBe(true);
  });
});

describe("fetchUsdRates", () => {
  it("picks supported rates from API response", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        rates: { CNY: 7.0987, EUR: 0.92, GBP: 0.79, JPY: 155, HKD: 7.8, BTC: 0.00002 },
      }),
    });
    const result = await fetchUsdRates({ fetchImpl: fetchImpl as any });
    expect(result.rates.CNY).toBe(7.0987);
    expect(result.rates.EUR).toBe(0.92);
    expect(result.rates.GBP).toBe(0.79);
    expect(result.rates.JPY).toBe(155);
    expect(result.rates.HKD).toBe(7.8);
    expect(result.rates.USD).toBe(1);
    // Unsupported codes are filtered out.
    expect(result.rates.BTC).toBeUndefined();
    expect(typeof result.fetchedAt).toBe("number");
  });

  it("throws when response is not ok", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    await expect(fetchUsdRates({ fetchImpl: fetchImpl as any })).rejects.toThrow();
  });

  it("throws when rates payload missing", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    await expect(fetchUsdRates({ fetchImpl: fetchImpl as any })).rejects.toThrow();
  });

  it("throws when no supported currencies present", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ rates: { BTC: 0.00002 } }),
    });
    await expect(fetchUsdRates({ fetchImpl: fetchImpl as any })).rejects.toThrow();
  });

  it("respects custom url and codes", async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ rates: { EUR: 0.9, JPY: 150 } }),
    });
    const r = await fetchUsdRates({
      fetchImpl: fetchImpl as any,
      url: "https://example.com/r",
      codes: ["EUR", "JPY"],
    });
    expect(fetchImpl.mock.calls[0][0]).toBe("https://example.com/r");
    expect(r.rates.EUR).toBe(0.9);
    expect(r.rates.JPY).toBe(150);
    expect(r.rates.CNY).toBeUndefined();
  });
});

describe("provider publication timestamps", () => {
  it("keeps source time distinct from the local fetch time", async () => {
    const now = Date.now();
    const source = Math.floor((now - 12 * 3600000) / 1000);
    const next = source + 86400;
    const f = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      result: "success", base_code: "USD", time_last_update_unix: source, time_next_update_unix: next,
      rates: { CNY: 6.682196 },
    }) });
    const result = await fetchUsdRates({ fetchImpl: f as any });
    expect(result.sourceUpdatedAt).toBe(source * 1000);
    expect(result.nextUpdateAt).toBe(next * 1000);
    expect(result.fetchedAt).toBeGreaterThan(result.sourceUpdatedAt!);
    expect(rateRefreshDue(result.sourceUpdatedAt, result.nextUpdateAt, next * 1000 - 1)).toBe(false);
    expect(rateRefreshDue(result.sourceUpdatedAt, result.nextUpdateAt, next * 1000)).toBe(true);
    expect(rateRefreshDue(null, null, now)).toBe(true);
  });
  it("does not invent publication times from missing/future metadata", async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      result: "success", base_code: "USD", time_last_update_unix: Math.floor(Date.now() / 1000) + 86400,
      rates: { CNY: 6.68 },
    }) });
    const result = await fetchUsdRates({ fetchImpl: f as any });
    expect(result.sourceUpdatedAt).toBeNull();
    expect(result.nextUpdateAt).toBeNull();
  });
  it("rejects non-USD results and guards refresh frequency", async () => {
    const f = vi.fn().mockResolvedValue({ ok: true, json: async () => ({
      result: "success", base_code: "EUR", rates: { CNY: 7 },
    }) });
    await expect(fetchUsdRates({ fetchImpl: f as any })).rejects.toThrow();
    const now = Date.now();
    expect(canRefreshRates(now - 3599999, now)).toBe(false);
    expect(canRefreshRates(now - 3600000, now)).toBe(true);
  });
});
