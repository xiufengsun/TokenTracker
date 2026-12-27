import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCopyLocale } from "../../../lib/copy";
import { EN_LOCALE, ZH_CN_LOCALE } from "../../../lib/locale";
import { QualityPerDollarCard } from "./QualityPerDollarCard.jsx";

const endpoint = vi.hoisted(() => ({ data: null }));

vi.mock("../../../hooks/use-quality-per-dollar-pref.js", () => ({
  useQualityPerDollarPref: () => ({ enabled: true }),
}));
vi.mock("../../../hooks/use-quality-per-dollar", () => ({
  useQualityPerDollar: () => ({ data: endpoint.data, loading: false }),
}));

const row = {
  key: "claude-fable-5-1", cost_usd: 50, total_tokens: 1_000_000, accepted: 5, outcomes: 10,
  acceptance_rate: 0.5, quality_per_dollar: 0.1, effective_tokens: 500_000, effective_cost_usd: 25,
};
const none = { unmeasured: { cost_usd: 0, total_tokens: 0 }, unmatched: { accepted: 0, outcomes: 0 } };

function show(totals, by_model = [row]) {
  endpoint.data = { available: true, by_model, by_tool: [], totals };
  return render(<QualityPerDollarCard from="2026-06-30" to="2026-06-30" />);
}

describe("QualityPerDollarCard totals", () => {
  afterEach(() => setCopyLocale(EN_LOCALE));

  it("shows spend without outcomes next to the total, not in it", () => {
    show({ ...row, ...none, unmeasured: { cost_usd: 50, total_tokens: 1_000_000 } });
    expect(screen.getByText("Merged 5/10 PRs · Cost $50.00")).toBeInTheDocument();
    expect(screen.getByText("Not counted above: $50.00 (1M tokens) with no outcomes recorded")).toBeInTheDocument();
    expect(screen.queryByText(/no matching usage/)).toBeNull();
  });

  it("still names usage without outcomes when it cost nothing", () => {
    show({ ...row, ...none, unmeasured: { cost_usd: 0, total_tokens: 2_000_000 } });
    expect(screen.getByText("Not counted above: $0 (2M tokens) with no outcomes recorded")).toBeInTheDocument();
  });

  it("adds nothing when everything was measured, or the server is older", () => {
    for (const totals of [{ ...row, ...none }, { ...row }]) {
      const { container, unmount } = show(totals);
      expect(container).toHaveTextContent("Merged 5/10 PRs · Cost $50.00");
      expect(container).not.toHaveTextContent("Not counted above");
      unmount();
    }
  });

  it("shows dashes, not zero or NaN, when no outcome has matching usage", () => {
    const ghost = { ...row, cost_usd: 0, total_tokens: 0, accepted: 1, outcomes: 1, acceptance_rate: 1, quality_per_dollar: null, effective_tokens: 0, effective_cost_usd: 0 };
    const { container } = show({
      ...row, ...none, cost_usd: 0, total_tokens: 0, accepted: 0, outcomes: 0,
      acceptance_rate: null, quality_per_dollar: null, effective_tokens: null, effective_cost_usd: null,
      unmatched: { accepted: 1, outcomes: 1 },
    }, [ghost]);
    expect(screen.getByText("Effective: - (—)")).toBeInTheDocument();
    expect(screen.getByText("Not counted above: 1/1 PRs with no matching usage")).toBeInTheDocument();
    expect(container.innerHTML).not.toMatch(/NaN|null|undefined/);
  });

  it("uses the translated line", () => {
    setCopyLocale(ZH_CN_LOCALE);
    show({ ...row, ...none, unmeasured: { cost_usd: 50, total_tokens: 1_000_000 } });
    expect(screen.getByText(/没有结果记录/)).toHaveTextContent("$50.00");
  });
});
