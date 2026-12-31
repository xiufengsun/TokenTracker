import React from "react";
import { ZH_CN_LOCALE, ZH_TW_LOCALE } from "../../lib/locale";
import zhCnFlag from "./flags/zh-CN.svg";
import zhTwFlag from "./flags/zh-TW.svg";

// A language is not a country: many languages are shared across several regions.
// A flag is an optional visual marker only for an explicitly selected regional
// locale, never a claim about nationality, sovereignty, or political affiliation.
// Regional flags can still be ambiguous. Generic language cards use only their
// autonyms; do not infer a flag from a language code alone.
const FLAGS = { [ZH_CN_LOCALE]: zhCnFlag, [ZH_TW_LOCALE]: zhTwFlag };

export function hasRegionMark(locale) {
  return Object.hasOwn(FLAGS, locale);
}

export function LanguageMark({ locale }) {
  if (!hasRegionMark(locale)) return null;
  return (
    <img
      data-language-flag={locale}
      src={FLAGS[locale]}
      alt=""
      aria-hidden="true"
      className="h-4 w-6 shrink-0 rounded-[2px] object-contain ring-1 ring-black/10 dark:ring-white/20"
    />
  );
}
