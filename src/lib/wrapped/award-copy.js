"use strict";

const { wrappedLocales } = require("../wrapped-locale");
const messages = require("./i18n/awards.json");

// The local and account readers know the facts behind a badge. Format them
// once here so the collection and offline prints can switch languages without
// parsing translated subtitles or inferring usage from the badge threshold.
function awardStrings(key, values = {}) {
  const row = messages["award." + key];
  return Object.fromEntries(wrappedLocales.map((locale, i) => {
    const text = row[i].replace(/\{(\w+)\}/g, (_, field) => {
      const value = values[field];
      if (field === "share") {
        return value.toLocaleString(locale, { style: "percent", maximumFractionDigits: 1 });
      }
      if (field === "volume") {
        const eastAsian = /^(zh|ja|ko)/.test(locale);
        return (value / (eastAsian ? 1e8 : 1e9)).toLocaleString(locale, {
          maximumFractionDigits: eastAsian ? 1 : 2,
        });
      }
      return value.toLocaleString(locale);
    });
    return [locale, text];
  }));
}

module.exports = { awardStrings };
