import React from "react";
import enFlag from "./flags/en.svg";
import zhCnFlag from "./flags/zh-CN.svg";
import zhTwFlag from "./flags/zh-TW.svg";
import jaFlag from "./flags/ja.svg";
import koFlag from "./flags/ko.svg";
import deFlag from "./flags/de.svg";
import frFlag from "./flags/fr.svg";
import esFlag from "./flags/es.svg";
import ptBrFlag from "./flags/pt-BR.svg";
import ruFlag from "./flags/ru.svg";
import arFlag from "./flags/ar.svg";

// A language is not a country: many languages are shared across regions.
// These are deliberately chosen representative visuals from the card design,
// not an assertion of language exclusivity, nationality, sovereignty, political
// affiliation or status. Flag imagery can be ambiguous. Autonyms provide the
// authoritative and accessible labels. Never infer an artwork from an unknown
// locale or dynamically register an option here; only existing options render.
const FLAGS = {
  en: enFlag,
  "zh-CN": zhCnFlag,
  "zh-TW": zhTwFlag,
  ja: jaFlag,
  ko: koFlag,
  de: deFlag,
  fr: frFlag,
  es: esFlag,
  "pt-BR": ptBrFlag,
  ru: ruFlag,
  ar: arFlag,
};

export function hasLanguageMark(locale) {
  return Object.hasOwn(FLAGS, locale);
}

export function LanguageMark({ locale }) {
  if (!hasLanguageMark(locale)) return null;
  return (
    <img
      data-language-flag={locale}
      src={FLAGS[locale]}
      alt=""
      aria-hidden="true"
      width="24"
      height="16"
      className="h-4 w-6 overflow-hidden rounded-[2px] ring-1 ring-black/10 dark:ring-white/20"
    />
  );
}
