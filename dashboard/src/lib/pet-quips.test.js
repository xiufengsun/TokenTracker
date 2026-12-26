import { describe, expect, it } from "vitest";
import { getCopyLocale, setCopyLocale } from "./copy";
import { ZH_CN_LOCALE } from "./locale";
import {
  agentActivityLabel,
  formatCompactTokens,
  buildPetLimitSummary,
  buildPetLimitSummaries,
  buildQuipPool,
  formatPetLimitSummary,
  normalizePetLocale,
  petLabels,
} from "./pet-quips.js";

describe("desktop pet limit dialogue", () => {
  it("lists every used provider window that is not full", () => {
    const limits = {
      claude: {
        configured: true,
        error: null,
        five_hour: { utilization: 61, resets_at: "2099-01-01T00:00:00Z" },
      },
      codex: {
        configured: true,
        error: null,
        primary_window: { used_percent: 87, reset_at: 4102444800 },
      },
      cursor: {
        configured: true,
        error: null,
        primary_window: { used_percent: 0, reset_at: 4102444800 },
        tertiary_window: { used_percent: 100, reset_at: 4102444800 },
      },
    };

    const readings = buildPetLimitSummaries(limits);
    expect(readings.map(({ provider, window }) => `${provider} ${window}`)).toEqual([
      "Codex 5h",
      "Claude 5h",
    ]);

    const reading = buildPetLimitSummary(limits);

    expect(reading).toMatchObject({ provider: "Codex", window: "5h", usedPercent: 87 });
    expect(formatPetLimitSummary("zh-CN", reading)).toContain("Codex 5h · 接近上限");
    expect(formatPetLimitSummary("en", reading)).toContain(" · in ");
    expect(formatPetLimitSummary("en", reading)).not.toContain("↻");
    const atLimit = formatPetLimitSummary("en", { ...reading, usedPercent: 100 });
    expect(atLimit).toContain("Codex 5h · at limit");
    expect(atLimit).not.toMatch(/\d+%/);
  });

  it("names ZCode windows by plan kind and start-plan bucket labels", () => {
    const zcodeStart = {
      configured: true,
      error: null,
      plan_kind: "start-plan",
      primary_window: { used_percent: 40, reset_at: "2099-01-01T00:00:00Z" },
      buckets: [
        { label: "GLM-5.3", window: { used_percent: 40, reset_at: "2099-01-01T00:00:00Z" } },
        { label: "GLM-5.3-Flash · ZCode Weekend Build", window: { used_percent: 20, reset_at: "2099-01-03T00:00:00Z" } },
      ],
    };
    expect(buildPetLimitSummaries({ zcode: zcodeStart }).map(({ window }) => window)).toEqual([
      "GLM-5.3",
      "GLM-5.3-Flash · ZCode Weekend Build",
    ]);

    const zcodeCoding = {
      configured: true,
      error: null,
      plan_kind: "coding-plan",
      primary_window: { used_percent: 30, reset_at: "2099-01-01T00:00:00Z" },
    };
    expect(buildPetLimitSummaries({ zcode: zcodeCoding }).map(({ window }) => window)).toEqual(["5h"]);
  });

  it("surfaces Command Code 5h/weekly windows when they are partially used", () => {
    const limits = {
      commandCode: {
        configured: true,
        error: null,
        primary_window: { used_percent: 42, reset_at: "2099-01-01T00:00:00Z" },
        secondary_window: { used_percent: 3, reset_at: "2099-01-02T00:00:00Z" },
      },
      // A configured-but-empty provider contributes no pet line.
      opencodeGo: { configured: true, error: null, primary_window: { used_percent: 0, reset_at: 0 } },
    };

    const readings = buildPetLimitSummaries(limits);
    expect(readings.map(({ provider, window }) => `${provider} ${window}`)).toEqual([
      "Command Code 5h",
      "Command Code Weekly",
    ]);
  });

  it("resolves Command Code labels through the copy registry per locale (review 594)", () => {
    const prevLocale = getCopyLocale();
    try {
      setCopyLocale(ZH_CN_LOCALE);
      const limits = {
        commandCode: {
          configured: true,
          error: null,
          primary_window: { used_percent: 42, reset_at: "2099-01-01T00:00:00Z" },
          secondary_window: { used_percent: 3, reset_at: "2099-01-02T00:00:00Z" },
        },
      };

      const readings = buildPetLimitSummaries(limits);
      // The provider name stays the brand; the weekly window must come from
      // the zh-CN registry (每周), not a hardcoded English literal.
      expect(readings.map(({ provider, window }) => `${provider} ${window}`)).toEqual([
        "Command Code 5h",
        "Command Code 每周",
      ]);
    } finally {
      setCopyLocale(prevLocale);
    }
  });

  it("labels OpenKodo rolling caps with expiry wording while the month keeps reset wording", () => {
    const limits = {
      openkodo: {
        configured: true,
        error: null,
        primary_window: {
          used_percent: 42,
          reset_at: Math.floor(Date.parse("2099-01-01T00:00:00Z") / 1000),
        },
        secondary_window: {
          used_percent: 3,
          reset_at: Math.floor(Date.parse("2099-01-02T00:00:00Z") / 1000),
        },
        tertiary_window: {
          used_percent: 8,
          reset_at: Math.floor(Date.parse("2099-02-01T00:00:00Z") / 1000),
        },
      },
    };

    const prevLocale = getCopyLocale();
    try {
      const readings = buildPetLimitSummaries(limits);
      const rolling = readings.find((reading) => reading.window === "5h");
      const weekly = readings.find((reading) => reading.window === "Weekly");
      const monthly = readings.find((reading) => reading.window === "Monthly");

      expect(rolling).toMatchObject({ provider: "OpenKodo", timeKind: "expiry" });
      expect(weekly).toMatchObject({ provider: "OpenKodo", timeKind: "expiry" });
      expect(formatPetLimitSummary("en", rolling)).toContain(" · expires in ");
      expect(formatPetLimitSummary("en", rolling)).not.toContain(" · in ");
      expect(formatPetLimitSummary("en", weekly)).toContain(" · expires in ");

      // The monthly plan pool is a real billing period, so it keeps reset wording.
      expect(monthly).not.toHaveProperty("timeKind");
      expect(formatPetLimitSummary("en", monthly)).toContain(" · in ");
      expect(formatPetLimitSummary("en", monthly)).not.toContain("expires in");

      setCopyLocale(ZH_CN_LOCALE);
      expect(formatPetLimitSummary("zh-CN", rolling)).toContain("后到期");
      expect(formatPetLimitSummary("zh-CN", monthly)).toContain("后重置");
    } finally {
      setCopyLocale(prevLocale);
    }
  });

  it("surfaces Devin daily/weekly windows with localized labels", () => {
    const prevLocale = getCopyLocale();
    try {
      setCopyLocale(ZH_CN_LOCALE);
      const limits = {
        devin: {
          configured: true,
          error: null,
          primary_window: { used_percent: 60, reset_at: "2099-01-01T00:00:00Z" },
          secondary_window: { used_percent: 10, reset_at: "2099-01-02T00:00:00Z" },
        },
      };

      const readings = buildPetLimitSummaries(limits);
      expect(readings.map(({ provider, window }) => `${provider} ${window}`)).toEqual([
        "Devin 每日",
        "Devin 每周",
      ]);
    } finally {
      setCopyLocale(prevLocale);
    }
  });

  it("surfaces Doubao credit windows with localized labels", () => {
    const prevLocale = getCopyLocale();
    try {
      setCopyLocale(ZH_CN_LOCALE);
      const limits = {
        doubao: {
          configured: true,
          error: null,
          primary_window: { used_percent: 70, reset_at: "2099-01-01T00:00:00Z" },
          secondary_window: { used_percent: 20, reset_at: "2099-01-02T00:00:00Z" },
          tertiary_window: { used_percent: 5, reset_at: "2099-02-01T00:00:00Z" },
        },
      };

      const readings = buildPetLimitSummaries(limits);
      expect(readings.map(({ provider, window }) => `${provider} ${window}`)).toEqual([
        "Doubao 5h",
        "Doubao 7d",
        "Doubao 每月",
      ]);

      const freeReadings = buildPetLimitSummaries({
        doubao: {
          configured: true,
          error: null,
          credit_window: { used_percent: 6, reset_at: null, used_credits: 129, limit_credits: 2200, remaining_credits: 2071 },
        },
      });
      expect(freeReadings.map(({ provider, window }) => `${provider} ${window}`)).toEqual([
        "Doubao 额度",
      ]);
    } finally {
      setCopyLocale(prevLocale);
    }
  });

  it("adds the limit line to the tap conversation without replacing token quips", () => {
    const pool = buildQuipPool("en", {
      tokens: 1200,
      tokensText: "1.2K",
      costText: "$0.12",
      costValue: 0.12,
      limitText: "Codex 5h · near limit · in 2h",
    });

    expect(pool).toContain("Codex 5h · near limit · in 2h");
    expect(pool.some((line) => line.includes("1.2K"))).toBe(true);
  });
});

describe("desktop pet bubble labels", () => {
  it("has a localized label for usage no model is attributed to", () => {
    for (const locale of ["en", "zh-CN", "zh-TW", "ja", "ko"]) {
      expect(petLabels(locale).newUsage, locale).toBeTruthy();
    }
    expect(petLabels("en").newUsage).toBe("New usage");
  });
});

describe("formatCompactTokens unit system", () => {
  it("keeps K/M/B by default and switches to 万/亿 for the chinese unit system", () => {
    expect(formatCompactTokens(12_345)).toBe("12.3K");
    expect(formatCompactTokens(12_345, { unitSystem: "english" })).toBe("12.3K");
    expect(formatCompactTokens(12_345, { unitSystem: "chinese" })).toBe("1.2万");
    expect(formatCompactTokens(123_456_789, { unitSystem: "chinese" })).toBe("1.2亿");
  });

  it("threads the unit system into rolling-total quips", () => {
    const pool = buildQuipPool("en", { last7dTokens: 123_456_789, unitSystem: "chinese" });
    expect(pool.some((line) => line.includes("1.2亿"))).toBe(true);
    expect(pool.some((line) => line.includes("123.5M"))).toBe(false);
  });
});

describe("French pet copy", () => {
  it("speaks French for fr locales", () => {
    expect(normalizePetLocale("fr-FR")).toBe("fr");
    expect(petLabels("fr").today).toBe("Aujourd'hui");
    expect(buildQuipPool("fr", { tokens: 0 }).some((line) => line.includes("tokens"))).toBe(true);
  });
});

describe("agent activity bubble", () => {
  it("uses the waiting provider, never the latest unrelated working provider", () => {
    expect(agentActivityLabel("zh-CN", { activeSessions: 2, waitingSessions: 1, latestSource: "codex", waitingSource: "workbuddy" })).toBe("WorkBuddy 在等你回复 👋");
    expect(agentActivityLabel("ja", { activeSessions: 1, latestTool: "Bash", latestSource: "gemini" })).toBe("Gemini · コマンド実行中 💻");
    expect(agentActivityLabel("zh-CN", { activeSessions: 0, completedSource: "codex" })).toBe("Codex 已完成一轮回复 ✓");
    expect(agentActivityLabel("en", { activeSessions: 1, latestSource: "private-message", latestTool: "__proto__" })).toBe("AI · Using a tool 🔧");
    expect(agentActivityLabel("fr", { activeSessions: 1, latestSource: "private-message" })).toContain("IA");
  });
  it("names the kind of tool a working agent uses, never more", () => {
    expect(agentActivityLabel("en", { activeSessions: 0, latestTool: "Bash" })).toBeNull();
    expect(agentActivityLabel("en", { activeSessions: 1, latestTool: null })).toBe("Claude is thinking…");
    expect(agentActivityLabel("en", { activeSessions: 1, latestTool: "Edit" })).toBe("Claude · Writing code ✍️");
    expect(agentActivityLabel("en", { activeSessions: 2, latestTool: "mcp" })).toBe("×2 · Claude · Using a tool 🔧");
    expect(agentActivityLabel("en", { activeSessions: 2, latestTool: "Bash", waitingSessions: 1 })).toBe("Claude is waiting for you 👋");
  });
});
