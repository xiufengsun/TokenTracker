import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { hasLanguageMark, LanguageMark } from "./LanguageMark.jsx";

afterEach(cleanup);

describe("representative language card artwork", () => {
  it.each(["en", "zh-CN", "zh-TW", "ja", "ko", "de", "fr", "es", "pt-BR", "ru", "ar"])(
    "renders only the deliberate artwork for %s as a decorative icon",
    (locale) => {
      const { container } = render(<LanguageMark locale={locale} />);
      expect(hasLanguageMark(locale)).toBe(true);
      const mark = container.querySelector("img[data-language-flag]");
      expect(mark).toHaveAttribute("data-language-flag", locale);
      expect(mark).toHaveAttribute("alt", "");
      expect(mark).toHaveAttribute("aria-hidden", "true");
      expect(mark).toHaveAttribute("width", "24");
      expect(mark).toHaveAttribute("height", "16");
      expect(screen.queryByRole("img")).toBeNull();
    },
  );

  it.each(["system", "en-CA", "zh", "zh-Hant", "fr-CA", "ar-EG", "it", "__proto__"])(
    "does not infer an unlisted artwork for %s",
    (locale) => {
      const { container } = render(<LanguageMark locale={locale} />);
      expect(hasLanguageMark(locale)).toBe(false);
      expect(container).toBeEmptyDOMElement();
    },
  );
});
