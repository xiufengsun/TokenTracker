import { describe, expect, it } from "vitest";
import {
  LEADERBOARD_TOKEN_COLUMNS,
  SUPPORTED_TOOL_SOURCES,
  matchesTool,
  toolColumn,
  lbStickyTdRank,
  lbStickyTdUser,
  rankTools,
  toolValue,
} from "../leaderboard-columns.js";
import { AGENT_LOGOS } from "../../ui/marketing/agent-logos";

describe("LEADERBOARD_TOKEN_COLUMNS", () => {
  it("includes every marketed tool plus the CLI's extra local and regional sources", () => {
    const expected = AGENT_LOGOS.map(({ provider }) => {
      if (provider === "kilocode") return "kilo-code";
      if (provider === "dots") return "pi-dots";
      return provider;
    });
    expect(SUPPORTED_TOOL_SOURCES).toEqual(expect.arrayContaining([...expected, "qoder-cn", "mlx", "ollama"]));
    expect(new Set(SUPPORTED_TOOL_SOURCES).size).toBe(SUPPORTED_TOOL_SOURCES.length);
    for (const source of SUPPORTED_TOOL_SOURCES) {
      const tool = toolColumn(source);
      expect(tool.label).toBeTruthy();
      expect(matchesTool(tool, source)).toBe(true);
    }
    expect(matchesTool(toolColumn("antigravity"), "Anti-Gravity")).toBe(true);
    expect(matchesTool(toolColumn("claude"), "Claude Code")).toBe(true);
    expect(matchesTool(toolColumn("kilo-code"), "Kilo Code")).toBe(true);
    expect(toolColumn("workbuddy-ai").label).toBe("WorkBuddy AI");
  });

  it("ranks live tools by either metric and reads their own values without borrowing Other", () => {
    const stats = [
      { source: "next-cli", tokens: 2, users: 2 },
      { source: "antigravity", tokens: 80, users: 1 },
      { source: "other", tokens: 900, users: 1 },
      { source: "broken]", tokens: 3, users: 1 },
    ];
    const tokens = rankTools(stats, "tokens");
    expect(tokens.map(t => t.source)).toEqual(["antigravity", "next-cli"]);
    expect(rankTools(stats, "users").map(t => t.source)).toEqual(["next-cli", "antigravity"]);
    expect(toolValue({ other_tokens: 91, tool_tokens: { antigravity: 80 } }, tokens[0])).toBe(80);
    expect(toolValue({ other_tokens: 91 }, tokens[0])).toBe(0);
  });

  it("uses the bundled Hermes brand logo for the Hermes leaderboard column", () => {
    const hermesColumn = LEADERBOARD_TOKEN_COLUMNS.find((col) => col.key === "hermes_tokens");

    expect(hermesColumn?.icon).toBe("/brand-logos/hermes.svg");
  });
});

describe("leaderboard sticky row cells", () => {
  it("uses opaque dark hover backgrounds so scrolled values cannot bleed through", () => {
    for (const className of [lbStickyTdRank(false), lbStickyTdUser(false)]) {
      expect(className).toContain("dark:group-hover:bg-oai-gray-900");
      expect(className).not.toContain("dark:group-hover:bg-oai-gray-900/60");
    }
  });
});
