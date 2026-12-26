import { describe, expect, it } from "vitest";
import { formatChineseNumber, formatUsdCurrency } from "./format";

describe("formatUsdCurrency — null / empty handling", () => {
  it("returns '-' for null", () => {
    expect(formatUsdCurrency(null)).toBe("-");
  });

  it("returns '-' for undefined", () => {
    expect(formatUsdCurrency(undefined)).toBe("-");
  });

  it("returns '-' for empty string", () => {
    // Regression: pre-fix Number("") === 0 made this "$0.00", masking loading states.
    expect(formatUsdCurrency("")).toBe("-");
  });

  it("returns '-' for whitespace-only string", () => {
    expect(formatUsdCurrency("   ")).toBe("-");
  });
});

describe("formatUsdCurrency — numbers", () => {
  it("formats integer USD", () => {
    expect(formatUsdCurrency(0)).toBe("$0.00");
    expect(formatUsdCurrency(5)).toBe("$5.00");
  });

  it("formats decimal USD", () => {
    expect(formatUsdCurrency(1.5)).toBe("$1.50");
    expect(formatUsdCurrency(1.234567)).toBe("$1.23");
  });

  it("formats negative USD", () => {
    expect(formatUsdCurrency(-1.5)).toBe("-$1.50");
  });

  it("formats large USD with thousands separator", () => {
    expect(formatUsdCurrency(1234567.89)).toBe("$1,234,567.89");
  });
});

describe("formatUsdCurrency — string inputs", () => {
  it("formats numeric string", () => {
    expect(formatUsdCurrency("1.50")).toBe("$1.50");
    expect(formatUsdCurrency("1.234567")).toBe("$1.23");
  });

  it("returns the raw string for unparseable input", () => {
    expect(formatUsdCurrency("foo")).toBe("foo");
    expect(formatUsdCurrency("$1.50")).toBe("$1.50");
  });
});

describe("formatUsdCurrency — non-USD conversion", () => {
  it("uses ¥ symbol for CNY and applies rate", () => {
    expect(formatUsdCurrency(1, { currency: "CNY", rate: 7.2 })).toBe("¥7.20");
    expect(formatUsdCurrency(10, { currency: "CNY", rate: 7.18 })).toBe("¥71.80");
  });

  it("uses € for EUR, £ for GBP, ¥ for JPY, HK$ for HKD", () => {
    expect(formatUsdCurrency(1, { currency: "EUR", rate: 0.92 })).toBe("€0.92");
    expect(formatUsdCurrency(1, { currency: "GBP", rate: 0.79 })).toBe("£0.79");
    expect(formatUsdCurrency(1, { currency: "JPY", rate: 155 })).toBe("¥155.00");
    expect(formatUsdCurrency(1, { currency: "HKD", rate: 7.8 })).toBe("HK$7.80");
  });

  it.each([["SGD", 1.3, "S$13.00"], ["TWD", 33.03, "NT$330.30"], ["AUD", 1.53, "A$15.30"], ["CAD", 1.43, "CA$14.30"]])("formats the %s converted cost with an unambiguous symbol", (currency, rate, expected) => {
    expect(formatUsdCurrency(10, { currency: currency as string, rate: rate as number })).toBe(expected);
  });

  it("falls back to no conversion for invalid rate", () => {
    expect(formatUsdCurrency(1.5, { currency: "CNY", rate: 0 })).toBe("¥1.50");
    expect(formatUsdCurrency(1.5, { currency: "EUR", rate: -1 })).toBe("€1.50");
    expect(formatUsdCurrency(1.5, { currency: "GBP", rate: NaN })).toBe("£1.50");
  });

  it("preserves '-' for empty input regardless of currency", () => {
    expect(formatUsdCurrency("", { currency: "CNY", rate: 7.2 })).toBe("-");
  });

  it("falls back to $ for unknown currency codes", () => {
    expect(formatUsdCurrency(1, { currency: "BTC", rate: 0.00002 })).toBe("$0.00");
  });
});

describe("formatUsdCurrency — decimals option", () => {
  it("honors custom decimals", () => {
    expect(formatUsdCurrency(1.23456, { decimals: 4 })).toBe("$1.2345");
  });

  it("clamps decimals to 0-6", () => {
    expect(formatUsdCurrency(1.5, { decimals: 0 })).toBe("$1");
    expect(formatUsdCurrency(1.5, { decimals: 99 })).toBe("$1.500000");
  });
});

describe("formatUsdCurrency — edge cases", () => {
  it("handles bigint", () => {
    expect(formatUsdCurrency(BigInt(42))).toBe("$42.00");
  });

  it("returns a non-empty string for Infinity without throwing", () => {
    // Non-finite numbers fall through to String(value) rather than crashing
    // the row — readable text beats stack trace for one cell.
    const result = formatUsdCurrency(Infinity);
    expect(typeof result).toBe("string");
    expect(result.length).toBeGreaterThan(0);
  });
});

describe("formatChineseNumber — Wan/Yi scale", () => {
  it("keeps exact digits below one wan", () => {
    expect(formatChineseNumber(0)).toBe("0");
    expect(formatChineseNumber(999)).toBe("999");
    expect(formatChineseNumber(9_999)).toBe("9999");
  });

  it("formats wan for 1e4 up to 1e8", () => {
    expect(formatChineseNumber(10_000)).toBe("1万");
    expect(formatChineseNumber(12_345)).toBe("1.2万");
    expect(formatChineseNumber(99_960_000)).toBe("9996万");
  });

  it("formats yi for 1e8 and above", () => {
    expect(formatChineseNumber(100_000_000)).toBe("1亿");
    expect(formatChineseNumber(123_456_789)).toBe("1.2亿");
  });

  it("carries wan into yi when rounding reaches 10000 wan", () => {
    expect(formatChineseNumber(999_960_000)).toBe("10亿");
  });

  it("uses wanyi for 1e12 and above", () => {
    expect(formatChineseNumber(1_000_000_000_000)).toBe("1万亿");
    expect(formatChineseNumber(1_234_567_890_123)).toBe("1.2万亿");
  });

  it("handles negative and invalid inputs", () => {
    expect(formatChineseNumber(-12_345)).toBe("-1.2万");
    expect(formatChineseNumber("abc")).toBe("-");
    expect(formatChineseNumber(null)).toBe("-");
  });

  it("honors the decimals option and clamps it", () => {
    expect(formatChineseNumber(12_345, { decimals: 2 })).toBe("1.23万");
    expect(formatChineseNumber(12_345, { decimals: 0 })).toBe("1万");
    expect(formatChineseNumber(12_345, { decimals: 99 })).toBe("1.2345万");
  });
});
