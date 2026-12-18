import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it } from "vitest";
import { copy, getCopyLocale, setCopyLocale } from "../../../lib/copy";
import { AnnualRibbon } from "./AnnualRibbon.jsx";

const initialLocale = getCopyLocale();
afterEach(() => {
  cleanup();
  setCopyLocale(initialLocale);
});

it.each(["en", "zh-CN", "zh-TW", "ja", "ko", "de", "fr"])("offers the current year's recap and desktop installer in %s", locale => {
  setCopyLocale(locale);
  render(<MemoryRouter><AnnualRibbon copy={copy} /></MemoryRouter>);
  const [recap, download] = screen.getAllByRole("link");
  expect(recap).toHaveTextContent(String(new Date().getFullYear()));
  expect(recap).toHaveAttribute("href", "/wrapped");
  expect(download).toHaveAccessibleName(copy("landing.v2.install.desktop_cta"));
  expect(download).toHaveAttribute("href", "#desktop-download");
});
