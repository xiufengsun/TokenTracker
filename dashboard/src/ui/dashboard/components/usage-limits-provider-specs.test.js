import { describe, expect, it } from "vitest";
import { copy } from "../../../lib/copy";
import { PROVIDER_LIMIT_SPECS } from "./usage-limits-provider-specs.js";

describe("PROVIDER_LIMIT_SPECS.antigravity", () => {
  it("lists 5h above 7d per model group while keeping each label on its own slot", () => {
    const data = {
      primary_window: { used_percent: 89 }, // 3p-weekly
      secondary_window: { used_percent: 0 }, // 3p-5h
      tertiary_window: { used_percent: 26 }, // gemini-weekly
      quaternary_window: { used_percent: 100 }, // gemini-5h
    };
    const rows = PROVIDER_LIMIT_SPECS.antigravity
      .windows(data)
      .map(({ key, labelKey, window }) => [key, labelKey, window.used_percent]);
    expect(rows).toEqual([
      ["claude-5h", "limits.label.antigravity_claude_5h", 0],
      ["claude-weekly", "limits.label.antigravity_claude_weekly", 89],
      ["gemini-5h", "limits.label.antigravity_gemini_5h", 100],
      ["gemini-weekly", "limits.label.antigravity_gemini_weekly", 26],
    ]);
  });
});

describe("PROVIDER_LIMIT_SPECS.kimi", () => {
  it("labels the third window as monthly and leaves weekly empty for monthly plans", () => {
    const rows = PROVIDER_LIMIT_SPECS.kimi.windows({
      primary_window: null,
      secondary_window: { used_percent: 100 },
      tertiary_window: { used_percent: 7.44 },
    });
    expect(rows.filter((row) => row.window).map(({ key, labelKey }) => [key, copy(labelKey)])).toEqual([
      ["5h", "5h"],
      ["total", "Monthly"],
    ]);
  });
});

describe("PROVIDER_LIMIT_SPECS.commandCode", () => {
  it("lists the derived monthly window after 5h and weekly with credit detail", () => {
    const rows = PROVIDER_LIMIT_SPECS.commandCode.windows({
      primary_window: { used_percent: 5 },
      secondary_window: { used_percent: 20 },
      tertiary_window: { used_percent: 38.5 },
    });
    expect(rows.map(({ key, labelKey, window }) => [key, labelKey, window.used_percent])).toEqual([
      ["5h", "limits.label.command_code_5h", 5],
      ["weekly", "limits.label.command_code_weekly", 20],
      ["monthly", "limits.label.command_code_monthly", 38.5],
    ]);
    expect(rows[2]).toMatchObject({ showCreditDetail: true, creditPrecision: 2 });
    expect(rows[0]).not.toHaveProperty("showCreditDetail");
  });
});
