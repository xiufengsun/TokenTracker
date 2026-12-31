import { afterEach, describe, expect, it } from "vitest";
import registry from "virtual:tokentracker-copy-registry";
import { copy, getCopyLocale, setCopyLocale } from "./copy";
import { normalizeResolvedLocale, resolvePreferredLocale, SYSTEM_LOCALE } from "./locale";
import core from "../content/i18n/ja/core.json";
import dashboard from "../content/i18n/ja/dashboard.json";
import marketing from "../content/i18n/ja/marketing.json";
const original = getCopyLocale();
const source = registry as Record<string, string>;
const dict = { ...core, ...dashboard, ...marketing } as Record<string, string>;
const placeholders = (value: string) => [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
afterEach(() => setCopyLocale(original));
describe("Japanese dashboard copy", () => {
  it("has every current key and preserves every placeholder", () => {
    const keys = [...Object.keys(core), ...Object.keys(dashboard), ...Object.keys(marketing)];
    expect(new Set(keys).size).toBe(keys.length);
    expect(Object.keys(source).every((key) => keys.includes(key))).toBe(true);
    for (const [key, text] of Object.entries(source)) {
      expect(dict[key]?.trim(), key).toBeTruthy();
      expect(placeholders(dict[key]), key).toEqual(placeholders(text));
    }
  });
  it("selects the locale and reaches the entire translated registry", () => {
    expect(normalizeResolvedLocale("ja-JP")).toBe("ja");
    expect(resolvePreferredLocale(SYSTEM_LOCALE, ["ja_JP", "en-US"])).toBe("ja");
    setCopyLocale("ja");
    for (const key of Object.keys(source)) expect(copy(key), key).toBe(dict[key].replace(/\\n/g, "\n"));
  });
});
