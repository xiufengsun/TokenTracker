import { describe, expect, it } from "vitest";
import { safeSetItem } from "./safe-browser";

function createQuotaStorage(initial: Record<string, string>, maxEntries: number) {
  const map = new Map(Object.entries(initial));
  const storage = {
    get length() {
      return map.size;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      if (!map.has(key) && map.size >= maxEntries) {
        const error = new Error("Quota exceeded");
        error.name = "QuotaExceededError";
        throw error;
      }
      map.set(key, value);
    },
  };
  return { storage, map };
}

describe("safeSetItem quota recovery", () => {
  it("evicts disposable dashboard caches and retries while preserving preferences", () => {
    const { storage, map } = createQuotaStorage(
      {
        "tokentracker.usage.local.1": "{}",
        "tokentracker.modelBreakdown.local.1": "{}",
        "tokentracker.trend.local.1": "{}",
        "tokentracker.heatmap.local.1": "{}",
        "tokentracker.usage-cache-index": "[]",
        "tokentracker-theme": "dark",
      },
      6,
    );

    const saved = safeSetItem("tokentracker-wrapped-announced-year", "2026", { storage });
    expect(saved).toBe(true);
    expect(map.get("tokentracker-wrapped-announced-year")).toBe("2026");
    expect(map.get("tokentracker-theme")).toBe("dark");
    expect(map.has("tokentracker.usage.local.1")).toBe(false);
    expect(map.has("tokentracker.modelBreakdown.local.1")).toBe(false);
    expect(map.has("tokentracker.trend.local.1")).toBe(false);
    expect(map.has("tokentracker.heatmap.local.1")).toBe(false);
    expect(map.has("tokentracker.usage-cache-index")).toBe(false);
  });

  it("returns false when no disposable caches exist to reclaim", () => {
    const { storage, map } = createQuotaStorage({ "tokentracker-theme": "dark" }, 1);
    expect(safeSetItem("tokentracker-wrapped-announced-year", "2026", { storage })).toBe(false);
    expect(map.get("tokentracker-theme")).toBe("dark");
  });
});
