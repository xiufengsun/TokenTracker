import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { copy } from "../lib/copy";
import { useLocale } from "../hooks/useLocale.js";
import { ResetRadarPage } from "./ResetRadarPage.jsx";

vi.mock("../hooks/useLocale.js", () => ({ useLocale: vi.fn() }));
vi.mock("../hooks/use-reset-radar-alert-prefs.js", () => ({
  useResetRadarAlertPrefs: () => ({ enabled: false }),
}));
vi.mock("../components/RadarScopeCanvas.jsx", () => ({ RadarScopeCanvas: () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fixture(locale, summary, withEvent = false) {
  const item = {
    id: "history",
    provider: "codex",
    announced_at: new Date().toISOString(),
    source_url: "https://example.org/post",
    source_handle: "@fixture",
    summary,
  };
  const events = withEvent ? [{ ...item, id: "event", title: "Weekly reset" }] : [];
  vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ history: [item], events }) }));
  useLocale.mockReturnValue({ resolvedLocale: locale });
  return render(<ResetRadarPage />);
}

function translator(translate, availability = "available") {
  const destroy = vi.fn();
  const create = vi.fn(async () => ({ translate, destroy }));
  vi.stubGlobal("Translator", { availability: async () => availability, create });
  return { create, destroy };
}

it("switches each entry independently and keeps the source link outside the toggle", async () => {
  const translate = vi.fn(async (text) => text === "Weekly reset" ? "Réinitialisation" : "Limites rétablies");
  const { create, destroy } = translator(translate);
  fixture("fr", "Limits restored", true);
  expect(await screen.findByText("Réinitialisation")).toHaveAttribute("lang", "fr");
  const rows = await screen.findAllByText("Limites rétablies");
  const link = rows.find((row) => row.closest("a")).closest("a");
  expect(link).toHaveAttribute("href", "https://example.org/post");
  expect(link).toHaveAttribute("target", "_blank");
  expect(link.querySelector("button")).toBeNull();
  const button = link.parentElement.querySelector("button");
  fireEvent.click(button);
  expect(link).toHaveTextContent("Limits restored");
  expect(screen.getByText("Limites rétablies")).toBeInTheDocument();
  fireEvent.click(button);
  expect(link).toHaveTextContent("Limites rétablies");
  expect(link).toHaveAttribute("href", "https://example.org/post");
  expect(translate.mock.calls.map(([text]) => text).sort()).toEqual(["Limits restored", "Limits restored", "Weekly reset"]);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ sourceLanguage: "en", targetLanguage: "fr" }));
  expect(destroy).toHaveBeenCalledTimes(2);
});

it("requires a click to download and retries a failed translation", async () => {
  const translate = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue("更新済み");
  const { create } = translator(translate, "downloadable");
  fixture("ja", "Updated limits");
  const button = await screen.findByRole("button", { name: copy("radar.translation.translate") });
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await screen.findByText(copy("radar.translation.unavailable"))).toBeVisible();
  expect(screen.getByText("Updated limits")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: copy("radar.translation.retry") }));
  expect(await screen.findByText("更新済み")).toBeVisible();
});

it("ignores a late result after a locale change, including a return to English", async () => {
  let finish;
  const { create } = translator(vi.fn()
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValue("초기화"));
  const page = fixture("de", "New reset");
  await waitFor(() => expect(finish).toBeDefined());
  useLocale.mockReturnValue({ resolvedLocale: "ko" });
  page.rerender(<ResetRadarPage />);
  expect(await screen.findByText("초기화")).toHaveAttribute("dir", "auto");
  await act(async () => finish("Zurückgesetzt"));
  expect(screen.queryByText("Zurückgesetzt")).toBeNull();
  useLocale.mockReturnValue({ resolvedLocale: "en" });
  page.rerender(<ResetRadarPage />);
  expect(screen.getByText("New reset")).toBeVisible();
  expect(create).toHaveBeenCalledTimes(2);
});


it("after a trusted preparation click, automatically translates the other visible announcement", async () => {
  let ready = false;
  const translate = vi.fn(async (text) => "Translated " + text);
  const create = vi.fn(async () => {
    ready = true;
    return { translate, destroy: vi.fn() };
  });
  vi.stubGlobal("Translator", { availability: async () => ready ? "available" : "downloadable", create });
  fixture("de", "Second reset notice", true);
  await waitFor(() => expect(screen.getAllByRole("button", { name: copy("radar.translation.translate") })).toHaveLength(2));
  fireEvent.click(screen.getAllByRole("button", { name: copy("radar.translation.translate") })[0]);
  await waitFor(() => expect(screen.getAllByText("Translated Second reset notice")).toHaveLength(2));
  expect(screen.queryByRole("button", { name: copy("radar.translation.translate") })).toBeNull();
});
