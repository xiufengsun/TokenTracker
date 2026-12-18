"use strict";

// Same order as the columns of wrapped/i18n/*.json. These travel with
// exported HTML, which must work without the dashboard or a network.
const wrappedLocales = ["en", "zh-CN", "zh-TW", "ja", "ko", "de", "fr"];

function normalizeWrappedLocale(value, fallback = "en") {
  if (typeof value !== "string") return fallback;
  const tag = value.trim().replace(/_/g, "-").split(/[.@]/)[0].toLowerCase();
  if (/^zh-(?:hant|tw|hk|mo)\b/.test(tag)) return "zh-TW";
  if (/^zh(?:-|$)/.test(tag)) return "zh-CN";
  const language = tag.split("-")[0];
  return wrappedLocales.includes(language) ? language : fallback;
}

module.exports = { normalizeWrappedLocale, wrappedLocales };
