import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import {
  BUNDLED_WHATS_NEW_ENTRIES,
  WHATS_NEW_ALL_LOCALES,
  WHATS_NEW_ITEM_TYPES,
  WHATS_NEW_REQUIRED_LOCALES,
  materializeBundledEntry,
  mergeWhatsNewEntries,
  relocalizeWhatsNewEntries,
  resolveLocalizedItemText,
  selectBundledSince,
} from "./whats-new-entries.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WHATS_NEW_DIR = path.resolve(__dirname, "../whats-new");

describe("bundled whats-new JSON entries", () => {
  it("validates every dashboard/src/whats-new/<version>.json file format and required locales", () => {
    const files = fs
      .readdirSync(WHATS_NEW_DIR)
      .filter((name) => name.endsWith(".json"))
      .sort();

    expect(files.length).toBeGreaterThanOrEqual(8);

    for (const filename of files) {
      const expectedVersion = filename.replace(/\.json$/, "");
      expect(expectedVersion).toMatch(/^\d+\.\d+\.\d+$/);

      const raw = JSON.parse(fs.readFileSync(path.join(WHATS_NEW_DIR, filename), "utf8"));
      expect(raw.version).toBe(expectedVersion);

      if (raw.publishedAt !== undefined) {
        expect(typeof raw.publishedAt).toBe("string");
        expect(Number.isNaN(Date.parse(raw.publishedAt))).toBe(false);
      }

      expect(Array.isArray(raw.items)).toBe(true);
      expect(raw.items.length).toBeLessThanOrEqual(4);

      for (const item of raw.items) {
        expect(WHATS_NEW_ITEM_TYPES).toContain(item.type);
        for (const reqLocale of WHATS_NEW_REQUIRED_LOCALES) {
          expect(typeof item[reqLocale]).toBe("string");
          expect(item[reqLocale].trim().length).toBeGreaterThan(0);
        }
        for (const key of Object.keys(item)) {
          if (key === "type") continue;
          expect(WHATS_NEW_ALL_LOCALES).toContain(key);
          expect(typeof item[key]).toBe("string");
          expect(item[key].trim().length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("loads bundled entries ordered from newest to oldest", () => {
    expect(BUNDLED_WHATS_NEW_ENTRIES.length).toBeGreaterThanOrEqual(8);
    const versions = fs.readdirSync(WHATS_NEW_DIR)
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
    expect(BUNDLED_WHATS_NEW_ENTRIES.map((entry) => entry.version)).toEqual(versions);
    expect(BUNDLED_WHATS_NEW_ENTRIES.some((e) => e.version === "1.5.51")).toBe(true);
    expect(BUNDLED_WHATS_NEW_ENTRIES.some((e) => e.version === "1.5.49")).toBe(true);
  });

  it("resolves locale fallbacks cleanly (zh-TW -> zh -> en, optional locales -> en)", () => {
    const itemEnZhOnly = {
      type: "fix",
      en: "Fix dark-mode glass borders",
      zh: "修复深色模式液态玻璃边框",
    };
    expect(resolveLocalizedItemText(itemEnZhOnly, "en")).toBe("Fix dark-mode glass borders");
    expect(resolveLocalizedItemText(itemEnZhOnly, "zh")).toBe("修复深色模式液态玻璃边框");
    expect(resolveLocalizedItemText(itemEnZhOnly, "zh-TW")).toBe("修复深色模式液态玻璃边框");
    expect(resolveLocalizedItemText(itemEnZhOnly, "ja")).toBe("Fix dark-mode glass borders");
    expect(resolveLocalizedItemText(itemEnZhOnly, "de")).toBe("Fix dark-mode glass borders");

    const itemWithTw = {
      ...itemEnZhOnly,
      "zh-TW": "修復深色模式液態玻璃邊框",
      ja: "ダークモードのガラス枠線を修正",
    };
    expect(resolveLocalizedItemText(itemWithTw, "zh-TW")).toBe("修復深色模式液態玻璃邊框");
    expect(resolveLocalizedItemText(itemWithTw, "ja")).toBe("ダークモードのガラス枠線を修正");
  });

  it("prefers bundled entries over remote entries, respects empty skip markers, and relocalizes on switch", () => {
    const bundled = selectBundledSince("1.5.54", "1.5.56", "zh");
    expect(bundled.map((e) => e.version)).toEqual(["1.5.56", "1.5.55"]);
    expect(bundled[0].items[0].text).toContain("液态玻璃");

    const remote = [
      {
        version: "1.5.56",
        tagName: "v1.5.56",
        summary: "English GitHub fallback for 1.5.56",
        items: [],
        hasNotes: true,
      },
      {
        version: "1.5.48",
        tagName: "v1.5.48",
        summary: "Older remote fallback entry",
        items: [],
        hasNotes: true,
      },
      {
        version: "1.5.47",
        tagName: "v1.5.47",
        summary: "Suppressed CI-only version",
        items: [],
        hasNotes: true,
      },
    ];

    const merged = mergeWhatsNewEntries(bundled, remote, {
      skipVersions: new Set(["1.5.47"]),
    });
    expect(merged.map((e) => e.version)).toEqual(["1.5.56", "1.5.55", "1.5.48"]);
    // Bundled Chinese entry overrides remote English fallback for 1.5.56.
    expect(merged[0].source).toBe("bundled");
    expect(merged[0].items[0].text).toContain("液态玻璃");
    // Remote fallback entry for older 1.5.48 is preserved.
    expect(merged[2].summary).toBe("Older remote fallback entry");

    // Switching UI locale updates bundled entries to English while keeping remote entries intact.
    const relocalized = relocalizeWhatsNewEntries(merged, "en");
    expect(relocalized[0].items[0].text).toContain("Liquid Glass");
    expect(relocalized[2].summary).toBe("Older remote fallback entry");
  });

  it("materializes empty-items entries with hasNotes=false", () => {
    const empty = materializeBundledEntry({ version: "1.5.99", items: [] }, "zh");
    expect(empty?.hasNotes).toBe(false);
    expect(empty?.items).toEqual([]);
  });
});

describe("fetchWhatsNew error and parser hardening", () => {
  it("reports fetchError=true and incomplete=true when local API returns non-OK in since mode", async () => {
    const { fetchWhatsNew } = await import("./whats-new.js");
    const result = await fetchWhatsNew({
      mode: "since",
      currentVersion: "1.5.56",
      locale: "zh",
      useLocalApi: true,
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        json: async () => ({ error: "unavailable" }),
      }),
    });
    expect(result.fetchError).toBe(true);
    expect(result.incomplete).toBe(true);
    expect(result.entries).toEqual([]);
  });

  it("keeps bundled notes visible while flagging remoteIncomplete when all-mode remote fails", async () => {
    const { fetchWhatsNew } = await import("./whats-new.js");
    const result = await fetchWhatsNew({
      mode: "all",
      currentVersion: "1.5.56",
      locale: "zh",
      useLocalApi: false,
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    expect(result.entries.length).toBeGreaterThanOrEqual(8);
    expect(result.fetchError).toBe(false);
    expect(result.remoteIncomplete).toBe(true);
  });

  it("drops pure-noise bullets in parseGitHubReleaseBody instead of restoring CI lines", async () => {
    const { parseGitHubReleaseBody } = await import("./whats-new.js");
    const parsed = parseGitHubReleaseBody(
      "## What's Changed\n* ci: rebuild installers by @bot in https://github.com/xiufengsun/TokenTracker/pull/1\n",
    );
    expect(parsed.hasNotes).toBe(false);
    expect(parsed.items).toEqual([]);
  });
});
