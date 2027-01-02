import { describe, expect, it } from "vitest";
import {
  axisTickIndexes,
  computeZoomStats,
  formatBucketRange,
  formatTickLabel,
  getTrendInsightKey,
  granularityFromPeriod,
  monthOverMonth,
  modelColorSlices,
  monthTicks,
  trailingAverage,
  trendTicks,
  yearTrendRows,
} from "./trend-stats";

describe("granularityFromPeriod", () => {
  it("maps period to trend granularity (mirrors use-trend-data mode)", () => {
    expect(granularityFromPeriod("day")).toBe("hourly");
    expect(granularityFromPeriod("total")).toBe("monthly");
    expect(granularityFromPeriod("week")).toBe("daily");
    expect(granularityFromPeriod("month")).toBe("daily");
    expect(granularityFromPeriod("custom")).toBe("daily");
  });
});

describe("computeZoomStats", () => {
  it("sums tokens / billable / conversations / cost over observed buckets", () => {
    const rows = [
      { day: "2026-05-01", total_tokens: 100, billable_total_tokens: 80, total_cost_usd: 1, conversation_count: 2 },
      { day: "2026-05-02", total_tokens: 300, billable_total_tokens: 200, total_cost_usd: 3, conversation_count: 5 },
    ];
    const s = computeZoomStats(rows);
    expect(s.totalTokens).toBe(400);
    expect(s.billableTokens).toBe(280);
    expect(s.totalCostUsd).toBe(4);
    expect(s.conversationCount).toBe(7);
    expect(s.bucketCount).toBe(2);
    expect(s.activeBuckets).toBe(2);
    expect(s.peak).toEqual({ value: 200, label: "2026-05-02" });
  });

  it("returns null cost when no row carries cost data (avoid misleading $0)", () => {
    const rows = [{ day: "2026-05-01", total_tokens: 100, billable_total_tokens: 100 }];
    expect(computeZoomStats(rows).totalCostUsd).toBeNull();
  });

  it("ignores missing/future rows", () => {
    const rows = [
      { day: "2026-05-01", total_tokens: 100, billable_total_tokens: 100, total_cost_usd: 1 },
      { day: "2026-05-02", missing: true, total_tokens: 999 },
      { day: "2026-05-03", future: true, total_tokens: 999 },
    ];
    const s = computeZoomStats(rows);
    expect(s.totalTokens).toBe(100);
    expect(s.bucketCount).toBe(1);
    expect(s.totalCostUsd).toBe(1);
  });

  it("handles empty / non-array input", () => {
    expect(computeZoomStats([]).totalTokens).toBe(0);
    expect(computeZoomStats(null).peak).toBeNull();
    expect(computeZoomStats(undefined).totalCostUsd).toBeNull();
  });
});

describe("formatBucketRange", () => {
  it("hourly -> 30-min range with end = start + 30min", () => {
    expect(formatBucketRange({ hour: "2026-05-29T14:00:00" }, "hourly", "en-US")).toBe("May 29, 2026 14:00–14:30");
    expect(formatBucketRange({ hour: "2026-05-29T14:30:00" }, "hourly", "zh-CN")).toBe("2026年5月29日 14:30–15:00");
  });

  it("hourly makes a midnight rollover explicit", () => {
    expect(formatBucketRange({ hour: "2026-05-29T23:30:00" }, "hourly", "en-US")).toBe("May 29, 2026 23:30–May 30, 2026 00:00");
  });

  it("localizes daily and monthly bucket keys", () => {
    expect(formatBucketRange({ day: "2026-05-29" }, "daily", "en-US")).toBe("May 29, 2026");
    expect(formatBucketRange({ month: "2026-05" }, "monthly", "zh-CN")).toBe("2026年5月");
  });

  it("falls back to raw label for unparseable / missing input", () => {
    expect(formatBucketRange({ hour: "garbage" }, "hourly")).toBe("garbage");
    expect(formatBucketRange(null, "hourly")).toBe("");
  });
});

describe("axis helpers", () => {
  it("puts gridlines on clean values inside the axis", () => {
    expect(trendTicks(2.9e9)).toEqual([1e9, 2e9]);
    expect(trendTicks(100)).toEqual([50, 100]);
    expect(trendTicks(0)).toEqual([]);
  });

  it("keeps the last label without crowding its neighbour", () => {
    expect(axisTickIndexes(48, 4)).toEqual([0, 12, 24, 36, 47]);
    expect(axisTickIndexes(31, 4)).toEqual([0, 8, 16, 30]);
    expect(axisTickIndexes(1, 4)).toEqual([0]);
    expect(axisTickIndexes(0, 4)).toEqual([]);
  });
});

describe("year curve", () => {
  const days = (count, value) => Array.from({ length: count }, (_, i) => ({
    day: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
    billable_total_tokens: value(i),
  }));

  it("averages the days it has at the start, then a full week", () => {
    expect(trailingAverage([7, 1, 1, 1, 1, 1, 1, 8])).toEqual([7, 4, 3, 2.5, 2.2, 2, 13 / 7, 2]);
  });

  it("cuts the days before first use but keeps at least eight weeks", () => {
    const rows = days(364, (i) => (i >= 100 ? 5 : 0));
    const weeks = [rows.slice(0, 7), rows.slice(7)];
    expect(yearTrendRows({ weeks })[0].day).toBe(rows[100].day);
    expect(yearTrendRows({ weeks: [days(364, (i) => (i >= 360 ? 5 : 0))] })).toHaveLength(56);
    expect(yearTrendRows({ weeks: [days(364, () => 0)] })).toEqual([]);
    expect(yearTrendRows(null, rows)).toHaveLength(264);
    expect(yearTrendRows(null, null)).toEqual([]);
  });

  it("compares the last 30 days with the 30 before, only when both exist", () => {
    expect(monthOverMonth([...Array(30).fill(2), ...Array(30).fill(3)])).toBeCloseTo(0.5);
    expect(monthOverMonth(Array(59).fill(1))).toBeNull();
    expect(monthOverMonth([...Array(30).fill(0), ...Array(30).fill(3)])).toBeNull();
  });

  it("labels month starts and thins them from the newest back", () => {
    const rows = days(364, () => 1);
    expect(monthTicks(rows, "en-US", 12)).toHaveLength(12);
    expect(monthTicks(rows, "en-US", 5).map((tick) => tick.label)).toEqual(["Mar", "Jun", "Sep", "Dec"]);
  });
});

describe("getTrendInsightKey", () => {
  it("returns the empty key when no buckets are active", () => {
    expect(getTrendInsightKey({ activeBuckets: 0 })).toBe("trend.zoom.insight.empty");
    expect(getTrendInsightKey(null)).toBe("trend.zoom.insight.empty");
  });

  it("tiers the insight by total volume", () => {
    expect(getTrendInsightKey({ activeBuckets: 3, totalTokens: 5_000_000 })).toBe("trend.zoom.insight.calm");
    expect(getTrendInsightKey({ activeBuckets: 3, totalTokens: 100_000_000 })).toBe("trend.zoom.insight.steady");
    expect(getTrendInsightKey({ activeBuckets: 3, totalTokens: 1_000_000_000 })).toBe("trend.zoom.insight.heavy");
    expect(getTrendInsightKey({ activeBuckets: 3, totalTokens: 10_000_000_000 })).toBe("trend.zoom.insight.massive");
  });
});

describe("modelColorSlices", () => {
  const color = () => "#000";
  const models = (values) => values.map((value, index) => ({ type: "model", name: `m${index}`, value }));

  it("splits three equal models into thirds that fill the bar", () => {
    const slices = modelColorSlices(models([1, 1, 1]), color, { colorMode: "model" });
    expect(slices.map((slice) => slice.share)).toEqual([33.3, 33.4, 33.3]);
    expect(slices.reduce((sum, slice) => sum + slice.share, 0)).toBeCloseTo(100, 5);
  });

  it("keeps a height for a tiny last model", () => {
    const slices = modelColorSlices(models([167, 167, 167, 167, 167, 166, 1]), color, { colorMode: "model" });
    expect(slices.every((slice) => slice.share > 0)).toBe(true);
    expect(slices.reduce((sum, slice) => sum + slice.share, 0)).toBeCloseTo(100, 5);
  });

  it("stays one color when the models do not add up to the bar", () => {
    expect(modelColorSlices(models([70, 30]), color, { colorMode: "model", total: 200 })).toBeNull();
  });
});

describe("formatTickLabel", () => {
  it("emits short localized labels per granularity", () => {
    expect(formatTickLabel({ hour: "2026-05-29T14:30:00" }, "hourly", "zh-CN")).toBe("14:30");
    expect(formatTickLabel({ day: "2026-05-29" }, "daily", "zh-CN")).toBe("5月29日");
    expect(formatTickLabel({ month: "2026-05" }, "monthly", "en-US")).toBe("May 2026");
  });

  it("returns empty string for null row", () => {
    expect(formatTickLabel(null, "daily")).toBe("");
  });
});
