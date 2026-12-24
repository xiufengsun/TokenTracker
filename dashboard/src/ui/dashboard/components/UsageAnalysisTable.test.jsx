import React from "react";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { setCopyLocale, copy } from "../../../lib/copy";
import { getModelTimings } from "../../../lib/api";
import { EN_LOCALE } from "../../../lib/locale";
import { DateRangePanel } from "../../components/DatePicker.jsx";
import { pickTime } from "../../../test/date-picker.js";
import { UsageAnalysisTable } from "./UsageAnalysisTable.jsx";

vi.mock("../../../lib/api", () => ({ getModelTimings: vi.fn() }));
beforeEach(() => { setCopyLocale(EN_LOCALE); vi.resetAllMocks(); });

const range = { from: "2026-12-14", to: "2026-12-14" };
const timeWindow = "2026-12-14T09:00/2026-12-14T11:00";
const click = key => fireEvent.click(screen.getByRole("button", { name: copy(key) }));

it("uses the old apply contract unless half-hour filtering is explicitly selected", async () => {
  const onApply = vi.fn();
  const picker = (allowTimes) => <DateRangePanel {...range} allowTimes={allowTimes} onApply={onApply} />;
  const { rerender } = render(picker(false));
  expect(screen.queryByRole("combobox")).toBeNull();
  click("shared.action.apply");
  expect(onApply).toHaveBeenCalledWith(range.from, range.to);
  rerender(picker(true));
  const set = (key, value) => pickTime(copy(key), value);
  await set("usage.time.start", "09:00");
  await set("usage.time.end", "09:00");
  expect(screen.getByRole("button", { name: copy("shared.action.apply") })).toBeDisabled();
  await set("usage.time.end", "11:00");
  click("shared.action.apply");
  expect(onApply).toHaveBeenLastCalledWith(range.from, range.to, { start: "09:00", end: "11:00" });
  await set("usage.time.start", "00:00");
  await set("usage.time.end", "24:00");
  click("shared.action.apply");
  expect(onApply).toHaveBeenLastCalledWith(range.from, range.to);
});

const fleet = [
  { source: "claude", usage: 400, cacheHitRate: 60, usd: 1.25, models: [
    { name: "Alpha", usage: 400, tokens: { input: 80, output: 200, cached: 120 }, cost: 1.25 },
  ] },
  { source: "codex", usage: 500, cacheHitRate: 30, usd: 0, models: [
    { name: "vendor/alpha", usage: 420, tokens: { input: 120, output: 200, cached: 50, cacheCreate: 50 },
      pricing: { status: "unpriced" }, cost: 0 },
    { name: '=HYPERLINK("x")', usage: 80, tokens: { input: 80 }, pricing: { status: "unpriced" }, cost: 0 },
  ] },
];

it("pools timed requests by canonical model, preserves partial cost, and exports the selected columns safely", async () => {
  vi.mocked(getModelTimings).mockResolvedValue({ models: [
    { model: "Alpha", output_tokens: 400, duration_ms: 5000 }, { model: "vendor/Alpha", output_tokens: 600, duration_ms: 15000 },
  ] });
  render(<UsageAnalysisTable fleet={fleet} query={{ ...range, timeWindow }} canTime />);
  expect(getModelTimings).not.toHaveBeenCalled();
  click("usage.analysis.model");
  await screen.findByText(copy("usage.analysis.tps", { value: "50.0" }));
  expect(getModelTimings).toHaveBeenCalledWith(expect.objectContaining({ ...range, timeWindow }));
  const row = screen.getByText("Alpha").closest("tr");
  expect(within(row).getByText("40%")).toBeInTheDocument();
  expect(within(row).getByText(/≥.*1\.25/)).toBeInTheDocument();
  expect(screen.getByText(copy("usage.analysis.no_sample"))).toBeInTheDocument();
  click("usage.analysis.csv");
  const preview = screen.getByRole("textbox");
  expect(preview.value).toContain("Alpha,820,400,40%,50,≥ 1.25");
  expect(preview.value).toContain(`"'=HYPERLINK(""x"")"`);
  fireEvent.click(screen.getByLabelText(copy("usage.analysis.cache_toggle")));
  expect(preview.value).not.toContain("40%");
  const link = screen.getByRole("link");
  expect(decodeURIComponent(link.getAttribute("href").split(",")[1]).replace(/^\uFEFF/, "").replaceAll("\r\n", "\n")).toBe(preview.value);
});

it("never retrieves local timings in account views and clears old results when the range changes", async () => {
  const pending = [];
  vi.mocked(getModelTimings).mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  const view = (canTime, timeWindow) => <UsageAnalysisTable fleet={fleet} query={{ ...range, timeWindow }} canTime={canTime} />;
  const { rerender } = render(view(false, ""));
  click("usage.analysis.model");
  expect(getModelTimings).not.toHaveBeenCalled();
  rerender(view(true, ""));
  rerender(view(true, timeWindow));
  expect(pending).toHaveLength(2);
  pending[1]({ models: [] });
  pending[0]({ models: [{ model: "alpha", output_tokens: 500, duration_ms: 1000 }] });
  await waitFor(() => expect(screen.getAllByText(copy("usage.analysis.no_sample"))).toHaveLength(2));
  expect(screen.queryByText(/500.0 tok/)).toBeNull();
});

it("follows up with awaitInflight when model timings return a stale SWR snapshot", async () => {
  let resolveFresh;
  vi.mocked(getModelTimings)
    .mockResolvedValueOnce({
      models: [{ model: "Alpha", output_tokens: 400, duration_ms: 8000 }],
      stale: true,
      refreshing: true,
    })
    .mockImplementationOnce(() => new Promise(resolve => { resolveFresh = resolve; }));

  render(<UsageAnalysisTable fleet={fleet} query={{ ...range, timeWindow }} canTime />);
  click("usage.analysis.model");

  await screen.findByText(copy("usage.analysis.tps", { value: "50.0" }));
  expect(getModelTimings).toHaveBeenNthCalledWith(1, expect.objectContaining({ ...range, timeWindow }));
  expect(getModelTimings).toHaveBeenNthCalledWith(2, expect.objectContaining({ ...range, timeWindow, awaitInflight: true }));

  resolveFresh({ models: [{ model: "Alpha", output_tokens: 800, duration_ms: 8000 }] });
  await screen.findByText(copy("usage.analysis.tps", { value: "100.0" }));
});
