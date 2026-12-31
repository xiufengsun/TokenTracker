import { afterEach, describe, expect, it } from "vitest";
import registry from "virtual:tokentracker-copy-registry";
import { copy, getCopyLocale, setCopyLocale } from "./copy";
import { normalizeResolvedLocale, resolvePreferredLocale, SYSTEM_LOCALE } from "./locale";
import core from "../content/i18n/ar/core.json";
import dashboard from "../content/i18n/ar/dashboard.json";
import marketing from "../content/i18n/ar/marketing.json";
const original = getCopyLocale();
const source = registry as Record<string, string>;
const dict = { ...core, ...dashboard, ...marketing } as Record<string, string>;
const placeholders = (value: string) => [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
afterEach(() => setCopyLocale(original));
describe("Arabic dashboard copy", () => {
  it("has every current key and preserves every placeholder", () => {
    const keys = [...Object.keys(core), ...Object.keys(dashboard), ...Object.keys(marketing)];
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.sort()).toEqual(Object.keys(source).sort());
    for (const [key, text] of Object.entries(source)) {
      expect(dict[key]?.trim(), key).toBeTruthy();
      expect(placeholders(dict[key]), key).toEqual(placeholders(text));
    }
  });
  it("selects the locale and reaches the entire translated registry", () => {
    expect(normalizeResolvedLocale("ar-SA")).toBe("ar");
    expect(resolvePreferredLocale(SYSTEM_LOCALE, ["ar_SA", "en-US"])).toBe("ar");
    setCopyLocale("ar");
    for (const key of Object.keys(source)) expect(copy(key), key).toBe(dict[key].replace(/\\n/g, "\n"));
  });
});
