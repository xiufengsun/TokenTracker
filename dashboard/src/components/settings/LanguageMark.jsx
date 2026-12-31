import React from "react";
import { Globe } from "lucide-react";
import { SYSTEM_LOCALE, ZH_CN_LOCALE, ZH_TW_LOCALE } from "../../lib/locale";
import zhCnFlag from "./flags/zh-CN.svg";
import zhTwFlag from "./flags/zh-TW.svg";

// A language is not a country: many languages are shared across several regions.
// A flag is an optional visual marker only for an explicitly selected regional
// locale, never a claim about nationality, sovereignty, or political affiliation.
// Regional flags can still be ambiguous, so generic language tags stay neutral.
// Autonyms are authoritative and marks are decorative; do not infer a flag from
// a language code alone.
const FLAGS = { [ZH_CN_LOCALE]: zhCnFlag, [ZH_TW_LOCALE]: zhTwFlag };

export function LanguageMark({ locale }) {
  const code = typeof locale === "string" ? locale.split("-")[0].toUpperCase() : "";
  if (locale === SYSTEM_LOCALE || !/^[A-Z]{2,3}$/.test(code)) {
    return <Globe className="h-4 w-[21px] opacity-75" aria-hidden="true" />;
  }
  if (Object.hasOwn(FLAGS, locale)) {
    return <img data-language-flag={locale} src={FLAGS[locale]} alt="" aria-hidden="true" className="h-3.5 w-[21px] shrink-0 rounded-[2px] object-contain ring-1 ring-black/10 dark:ring-white/15" />;
  }
  return (
    <span dir="ltr" aria-hidden="true" className="inline-flex h-3.5 min-w-[21px] items-center justify-center rounded bg-black/[0.06] px-0.5 text-[10px] font-semibold leading-none dark:bg-white/10">
      {code}
    </span>
  );
}
