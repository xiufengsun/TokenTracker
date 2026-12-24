import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { pickTime, pressDay } from "../../test/date-picker.js";
import { DateField, DateRangeField, DateRangePanel, formatDateRange, formatDateShort, getDateFnsLocale } from "./DatePicker.jsx";

const click = (name) => fireEvent.click(screen.getByRole("button", { name }));

it("starts a new range on the first click and orders the two ends", () => {
  const onApply = vi.fn();
  render(<DateRangePanel from="2026-03-01" to="2026-03-31" max="2026-04-20" onApply={onApply} />);
  pressDay("2026-03-20");
  pressDay("2026-03-05");
  click("Apply");
  expect(onApply).toHaveBeenCalledWith("2026-03-05", "2026-03-20");
});

it("applies a single pressed day as a one-day range", () => {
  const onApply = vi.fn();
  render(<DateRangePanel from="2026-03-01" to="2026-03-31" max="2026-04-20" onApply={onApply} />);
  pressDay("2026-03-20");
  click("Apply");
  expect(onApply).toHaveBeenCalledWith("2026-03-20", "2026-03-20");
});

it("counts presets back from the newest selectable day", () => {
  const onApply = vi.fn();
  render(<DateRangePanel max="2026-03-05" onApply={onApply} />);
  for (const name of ["Last 7 days", "Last month", "This year", "Last 12 months"]) click(name);
  expect(onApply.mock.calls).toEqual([
    ["2026-02-27", "2026-03-05"],
    ["2026-02-01", "2026-02-28"],
    ["2026-01-01", "2026-03-05"],
    ["2025-03-06", "2026-03-05"],
  ]);
});

it("stops at max: later days are disabled and a longer range is trimmed", () => {
  const onApply = vi.fn();
  render(<DateRangePanel from="2026-03-01" to="2026-03-31" max="2026-03-05" onApply={onApply} />);
  expect(document.querySelector('[data-day="2026-03-06"] button')).toBeDisabled();
  expect(screen.getByRole("button", { name: "Next month" })).toBeDisabled();
  click("Apply");
  expect(onApply).toHaveBeenCalledWith("2026-03-01", "2026-03-05");
});

it("closes a plain day field on selection", () => {
  const onChange = vi.fn();
  render(<DateField value="2026-03-10" max="2026-03-31" onChange={onChange} aria-label="Day" />);
  click("Day");
  pressDay("2026-02-14");
  expect(onChange).toHaveBeenCalledWith("2026-02-14");
  expect(screen.queryByRole("grid")).not.toBeInTheDocument();
});

it("keeps the saved time, including an odd minute, when only the day changes", async () => {
  function Host() {
    const [value, setValue] = React.useState("2026-01-31T10:07");
    return <DateField withTime value={value} onChange={setValue} aria-label="When" />;
  }
  render(<Host />);
  const field = screen.getByRole("button", { name: "When" });
  fireEvent.click(field);
  pressDay("2026-01-20");
  expect(field.value).toBe("2026-01-20T10:07");
  await pickTime("Hour", "23");
  expect(field.value).toBe("2026-01-20T23:07");
});

it("shows an open-ended range instead of dropping the missing end", () => {
  render(<DateRangeField from="2025-07-23" to="" onChange={vi.fn()} aria-label="Range" />);
  expect(screen.getByRole("button", { name: "Range" })).toHaveTextContent("Jul 23, 2025 → …");
  expect(formatDateRange("", "")).toBe("");
});

it("writes short dates in the reader's language", () => {
  expect(formatDateShort("2026-03-01", getDateFnsLocale("en"))).toBe("Mar 1");
  expect(formatDateShort("2026-03-01", getDateFnsLocale("zh-CN"))).toBe("3月1日");
  expect(formatDateShort("2026-03-01", getDateFnsLocale("de"))).toBe("1. März");
});
