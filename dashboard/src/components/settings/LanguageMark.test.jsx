import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { LanguageMark } from "./LanguageMark.jsx";

afterEach(cleanup);

describe("language marker regional policy", () => {
  it.each([
    ["en", "EN"],
    ["ja", "JA"],
    ["ko", "KO"],
    ["de", "DE"],
    ["fr", "FR"],
    ["es", "ES"],
    ["ru", "RU"],
    ["ar", "AR"],
    ["pt-BR", "PT"],
    ["zh", "ZH"],
    ["zh-Hant", "ZH"],
  ])("keeps %s neutral rather than inferring a country's flag", (locale, code) => {
    const { container } = render(<LanguageMark locale={locale} />);
    const mark = screen.getByText(code, { exact: true });
    expect(mark).toHaveAttribute("aria-hidden", "true");
    expect(mark).toHaveAttribute("dir", "ltr");
    expect(container.querySelector("img, [data-language-flag]")).toBeNull();
  });

  it.each(["zh-CN", "zh-TW"])("limits region artwork to the explicit %s tag", (locale) => {
    const { container } = render(<LanguageMark locale={locale} />);
    const decoration = container.querySelector("img[data-language-flag]");
    expect(decoration).toHaveAttribute("data-language-flag", locale);
    expect(decoration).toHaveAttribute("alt", "");
    expect(decoration).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("keeps system selection neutral and decorative", () => {
    const { container } = render(<LanguageMark locale="system" />);
    expect(container.querySelector(".lucide-globe")).toHaveAttribute("aria-hidden", "true");
    expect(container.querySelector("img, [data-language-flag]")).toBeNull();
  });
});
