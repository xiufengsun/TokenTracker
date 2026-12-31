import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { hasRegionMark, LanguageMark } from "./LanguageMark.jsx";

afterEach(cleanup);

describe("language marker regional policy", () => {
  it.each(["en", "ja", "ko", "de", "fr", "es", "ru", "ar", "pt-BR", "zh", "zh-Hant", "system"])(
    "keeps %s name-only rather than inferring a country's flag or a neutral badge",
    (locale) => {
      const { container } = render(<LanguageMark locale={locale} />);
      expect(hasRegionMark(locale)).toBe(false);
      expect(container).toBeEmptyDOMElement();
    },
  );

  it.each(["zh-CN", "zh-TW"])("limits region artwork to the explicit %s tag", (locale) => {
    const { container } = render(<LanguageMark locale={locale} />);
    expect(hasRegionMark(locale)).toBe(true);
    const decoration = container.querySelector("img[data-language-flag]");
    expect(decoration).toHaveAttribute("data-language-flag", locale);
    expect(decoration).toHaveAttribute("alt", "");
    expect(decoration).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("img")).toBeNull();
  });
});
