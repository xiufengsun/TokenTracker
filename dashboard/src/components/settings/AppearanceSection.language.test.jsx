import { afterEach, describe, expect, it } from "vitest";
import { buildLanguageOptions } from "./AppearanceSection.jsx";
import { copy, getCopyLocale, setCopyLocale } from "../../lib/copy";
import {
  SYSTEM_LOCALE, EN_LOCALE, ZH_CN_LOCALE, ZH_TW_LOCALE,
  JA_LOCALE, KO_LOCALE, DE_LOCALE, FR_LOCALE, RU_LOCALE,
} from "../../lib/locale";

const originalLocale = getCopyLocale();
const nativeNames = [
  [EN_LOCALE, "English"],
  [ZH_CN_LOCALE, "简体中文"],
  [ZH_TW_LOCALE, "繁體中文"],
  [JA_LOCALE, "日本語"],
  [KO_LOCALE, "한국어"],
  [DE_LOCALE, "Deutsch"],
  [FR_LOCALE, "Français"],
  [RU_LOCALE, "Русский"],
];

afterEach(() => setCopyLocale(originalLocale));

describe("language selector autonyms", () => {
  it.each(nativeNames.map(([locale]) => locale))("keeps language names readable in %s", (locale) => {
    setCopyLocale(locale);
    const options = buildLanguageOptions();
    expect(options[0]).toEqual({ value: SYSTEM_LOCALE, label: copy("settings.appearance.language.system") });
    expect(options.slice(1).map(({value,label}) => [value,label])).toEqual(nativeNames);
  });
});
