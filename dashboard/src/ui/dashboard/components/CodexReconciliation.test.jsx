import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CodexReconciliation, compareDay } from "./CodexReconciliation.jsx";

const auth = vi.hoisted(() => ({
  getLocalApiAuthHeaders: vi.fn(async () => ({})),
  clearLocalApiAuthToken: vi.fn(),
}));

vi.mock("../../../lib/local-api-auth", () => auth);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  auth.getLocalApiAuthHeaders.mockClear();
  auth.clearLocalApiAuthToken.mockClear();
});

const day = { day: "2026-06-18", official: 100, local: 101, complete: true };

it("preserves signed deltas and treats 1% as an inclusive display threshold", () => {
  expect(compareDay(day, true)).toEqual({ state: "aligned", diff: -1, ratio: 0.01 });
  expect(compareDay({ ...day, local: 0 }, true)).toEqual({ state: "mismatch", diff: 100, ratio: 1 });
});

it.each([
  [{ complete: false }, true, "incomplete"],
  [{ local: null, invalidLocal: true }, true, "invalid"],
  [{ local: null }, true, "noLocal"],
  [{ official: null }, true, "noOfficial"],
  [{ official: 0 }, true, "noOfficial"],
  [{}, false, "unverified"],
])("does no arithmetic for %j when confirmation is %s", (changes, confirmed, state) => {
  expect(compareDay({ ...day, ...changes }, confirmed)).toEqual({ state });
});

it("loads only on request and forgets account confirmation for every fresh snapshot", async () => {
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ days: [day] }) }));
  vi.stubGlobal("fetch", fetch);
  render(<CodexReconciliation copy={(key) => key} />);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button"));
  expect(await screen.findByText("dashboard.codex_compare.unverified")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByText("dashboard.codex_compare.aligned")).toBeTruthy();
  fireEvent.click(screen.getByRole("button"));
  expect(await screen.findByText("dashboard.codex_compare.unverified")).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("labels absent local records even when the day is incomplete or the account total is zero", async () => {
  const days = [
    { ...day, local: null, official: 0 },
    { ...day, day: "2026-06-19", local: null, complete: false },
  ];
  vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ days }) }));
  render(<CodexReconciliation copy={(key) => key} />);
  fireEvent.click(screen.getByRole("button"));
  expect(await screen.findAllByText("dashboard.codex_compare.noLocal")).toHaveLength(2);
  expect(screen.getByText("dashboard.codex_compare.incomplete")).toBeTruthy();
  expect(screen.getByText("dashboard.codex_compare.noOfficial")).toBeTruthy();
});

it("keeps local days visible when official buckets are missing and reports invalid totals", async () => {
  const days = [
    { day: "2026-06-18", official: null, local: 12, complete: true },
    { day: "2026-06-17", official: 20, local: null, invalidLocal: true, complete: true },
  ];
  vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ days }) }));
  render(<CodexReconciliation copy={(key) => key} />);
  fireEvent.click(screen.getByRole("button"));
  expect(await screen.findByText("12")).toBeTruthy();
  expect(screen.getByText("dashboard.codex_compare.invalid")).toBeTruthy();
  expect(screen.getByText("dashboard.codex_compare.noOfficial")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.queryByText("dashboard.codex_compare.aligned")).toBeNull();
  expect(screen.queryByText("dashboard.codex_compare.mismatch")).toBeNull();
});

it("shows a local read error instead of an empty comparison", async () => {
  vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ error: "localRead" }) }));
  render(<CodexReconciliation copy={(key) => key} />);
  fireEvent.click(screen.getByRole("button"));
  expect(await screen.findByText("dashboard.codex_compare.localRead")).toBeTruthy();
  expect(screen.queryByRole("table")).toBeNull();
});

it("refreshes the local auth token after 401 and shows an auth reload message", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: "Unauthorized" }) })
    .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ error: "Unauthorized" }) });
  vi.stubGlobal("fetch", fetch);
  render(<CodexReconciliation copy={(key) => key} />);
  fireEvent.click(screen.getByRole("button"));
  expect(await screen.findByText("dashboard.codex_compare.auth")).toBeTruthy();
  expect(auth.clearLocalApiAuthToken).toHaveBeenCalledTimes(1);
  expect(auth.getLocalApiAuthHeaders).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("dashboard.codex_compare.unavailable")).toBeNull();
});
