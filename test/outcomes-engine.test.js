"use strict";

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  sanitizeOutcome,
  readOutcomesData,
  computeQualityPerDollar,
  resolveOutcomesPath,
} = require("../src/lib/outcomes-engine");
const { computeRowCost } = require("../src/lib/pricing");

function tmpFile(contents) {
  const p = path.join(
    os.tmpdir(),
    `tt-outcomes-${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`,
  );
  fs.writeFileSync(p, contents, "utf8");
  return p;
}

test("resolveOutcomesPath points at the sidecar, never queue.jsonl", () => {
  const p = resolveOutcomesPath();
  assert.ok(p.endsWith(path.join(".tokentracker", "tracker", "outcomes.jsonl")));
  assert.ok(!p.includes("queue.jsonl"));
});

test("readOutcomesData returns [] for a missing file (degrades to cost-only)", () => {
  const missing = path.join(os.tmpdir(), `tt-nope-${Math.random().toString(36).slice(2)}.jsonl`);
  assert.deepStrictEqual(readOutcomesData(missing), []);
});

test("sanitizeOutcome enforces the metadata-only privacy invariant", () => {
  const rec = sanitizeOutcome({
    timestamp: "2026-06-30T12:00:00Z",
    model: "claude-opus-4-8",
    tool: "claude",
    accepted: true,
    task_type: "feature",
    // Everything below MUST be dropped — never surfaced to the dashboard.
    pr_body: "secret PR description",
    diff: "- old\n+ new",
    message: "commit message text",
    prompt: "the user's private prompt",
  });
  assert.deepStrictEqual(Object.keys(rec).sort(), ["accepted", "model", "task_type", "timestamp", "tool"]);
  const blob = JSON.stringify(rec);
  for (const leak of ["secret", "old", "commit message", "private prompt"]) {
    assert.ok(!blob.includes(leak), `leaked: ${leak}`);
  }
});

test("sanitizeOutcome: accepted is strictly boolean true", () => {
  assert.strictEqual(sanitizeOutcome({ timestamp: "t", accepted: true }).accepted, true);
  for (const v of ["true", 1, "yes", {}, null, undefined]) {
    assert.strictEqual(sanitizeOutcome({ timestamp: "t", accepted: v }).accepted, false);
  }
});

test("sanitizeOutcome: drops records with no timestamp (can't join to $)", () => {
  assert.strictEqual(sanitizeOutcome({ model: "x", accepted: true }), null);
  assert.strictEqual(sanitizeOutcome(null), null);
  assert.strictEqual(sanitizeOutcome([]), null);
});

test("sanitizeOutcome: tool falls back to source, then 'unknown'", () => {
  assert.strictEqual(sanitizeOutcome({ timestamp: "t", source: "codex" }).tool, "codex");
  assert.strictEqual(sanitizeOutcome({ timestamp: "t" }).tool, "unknown");
  assert.strictEqual(sanitizeOutcome({ timestamp: "t" }).model, "unknown");
});

test("readOutcomesData parses jsonl, skips malformed, strips free-text", () => {
  const p = tmpFile(
    [
      JSON.stringify({ timestamp: "2026-06-30T10:00:00Z", model: "kimi-k2.6", tool: "opencode", accepted: true, diff: "SHOULD_NOT_APPEAR" }),
      "{ this is not json",
      JSON.stringify({ model: "no-timestamp", accepted: true }), // dropped
      "",
      JSON.stringify({ timestamp: "2026-06-30T11:00:00Z", model: "kimi-k2.6", tool: "opencode", accepted: false }),
    ].join("\n"),
  );
  try {
    const rows = readOutcomesData(p);
    assert.strictEqual(rows.length, 2);
    assert.ok(!JSON.stringify(rows).includes("SHOULD_NOT_APPEAR"));
    assert.strictEqual(rows[0].accepted, true);
    assert.strictEqual(rows[1].accepted, false);
  } finally {
    fs.unlinkSync(p);
  }
});

test("computeQualityPerDollar: join math (qpd, acceptance, effective tokens)", () => {
  // Two queue rows for one model/tool with a known curated price.
  // kimi-k2.6 = input $0.95 / MTok. 2,000,000 input tokens => $1.90.
  const queueRows = [
    { source: "opencode", model: "kimi-k2.6", hour_start: "2026-06-30T10:00:00Z", input_tokens: 1_000_000, total_tokens: 1_000_000 },
    { source: "opencode", model: "kimi-k2.6", hour_start: "2026-06-30T11:00:00Z", input_tokens: 1_000_000, total_tokens: 1_000_000 },
  ];
  const expectedCost = computeRowCost(queueRows[0]) + computeRowCost(queueRows[1]);
  assert.ok(Math.abs(expectedCost - 1.9) < 1e-9, `sanity: expected ~$1.90, got ${expectedCost}`);

  const outcomes = [
    { timestamp: "2026-06-30T10:30:00Z", model: "kimi-k2.6", tool: "opencode", accepted: true },
    { timestamp: "2026-06-30T10:40:00Z", model: "kimi-k2.6", tool: "opencode", accepted: true },
    { timestamp: "2026-06-30T11:30:00Z", model: "kimi-k2.6", tool: "opencode", accepted: false },
  ];

  const res = computeQualityPerDollar(queueRows, outcomes, {});
  assert.strictEqual(res.available, true);
  assert.strictEqual(res.by_model.length, 1);
  const m = res.by_model[0];
  assert.strictEqual(m.key, "kimi-k2.6");
  assert.strictEqual(m.accepted, 2);
  assert.strictEqual(m.outcomes, 3);
  assert.ok(Math.abs(m.acceptance_rate - 2 / 3) < 1e-9);
  assert.ok(Math.abs(m.cost_usd - 1.9) < 1e-9);
  assert.ok(Math.abs(m.quality_per_dollar - 2 / 1.9) < 1e-9); // accepted / $
  assert.ok(Math.abs(m.effective_tokens - 2_000_000 * (2 / 3)) < 1e-6);
  assert.ok(Math.abs(m.effective_cost_usd - 1.9 * (2 / 3)) < 1e-9);

  // tool aggregation mirrors model aggregation here (single tool).
  assert.strictEqual(res.by_tool[0].key, "opencode");
  assert.strictEqual(res.by_tool[0].accepted, 2);

  // totals
  assert.strictEqual(res.totals.accepted, 2);
  assert.strictEqual(res.totals.outcomes, 3);
  assert.ok(Math.abs(res.totals.quality_per_dollar - 2 / 1.9) < 1e-9);
});

test("computeQualityPerDollar: degrades to cost-only when no outcomes", () => {
  const queueRows = [
    { source: "opencode", model: "kimi-k2.6", hour_start: "2026-06-30T10:00:00Z", input_tokens: 1_000_000, total_tokens: 1_000_000 },
  ];
  const res = computeQualityPerDollar(queueRows, [], {});
  assert.strictEqual(res.available, false);
  // Cost rows still present, but with no quality signal (null, not 0).
  const m = res.by_model[0];
  assert.strictEqual(m.outcomes, 0);
  assert.strictEqual(m.acceptance_rate, null);
  assert.strictEqual(m.quality_per_dollar, null);
  assert.strictEqual(m.effective_tokens, null);
});

test("computeQualityPerDollar: quality_per_dollar is null when cost is zero", () => {
  // No matching token/$ rows for the model the outcome references.
  const res = computeQualityPerDollar([], [
    { timestamp: "2026-06-30T10:00:00Z", model: "ghost-model", tool: "x", accepted: true },
  ], {});
  const m = res.by_model.find((r) => r.key === "ghost-model");
  assert.strictEqual(m.cost_usd, 0);
  assert.strictEqual(m.quality_per_dollar, null); // can't divide by zero spend
  assert.strictEqual(m.accepted, 1);
});

test("computeQualityPerDollar: tolerates null/garbage queue rows", () => {
  const queueRows = [
    null,
    42,
    { source: "opencode", model: "kimi-k2.6", hour_start: "2026-06-30T10:00:00Z", input_tokens: 1_000_000, total_tokens: 1_000_000 },
  ];
  const outcomes = [
    { timestamp: "2026-06-30T10:30:00Z", model: "kimi-k2.6", tool: "opencode", accepted: true },
  ];
  // Must not throw, and must price only the one valid row.
  const res = computeQualityPerDollar(queueRows, outcomes, {});
  assert.ok(Math.abs(res.totals.cost_usd - 0.95) < 1e-9);
  assert.strictEqual(res.totals.accepted, 1);
});

test("computeQualityPerDollar: respects the [from,to] day window", () => {
  const queueRows = [
    { source: "opencode", model: "kimi-k2.6", hour_start: "2026-06-28T10:00:00Z", input_tokens: 1_000_000, total_tokens: 1_000_000 },
    { source: "opencode", model: "kimi-k2.6", hour_start: "2026-06-30T10:00:00Z", input_tokens: 1_000_000, total_tokens: 1_000_000 },
  ];
  const outcomes = [
    { timestamp: "2026-06-28T10:30:00Z", model: "kimi-k2.6", tool: "opencode", accepted: false },
    { timestamp: "2026-06-30T10:30:00Z", model: "kimi-k2.6", tool: "opencode", accepted: true },
  ];
  const res = computeQualityPerDollar(queueRows, outcomes, { from: "2026-06-30", to: "2026-06-30" });
  assert.strictEqual(res.totals.outcomes, 1);
  assert.strictEqual(res.totals.accepted, 1);
  assert.ok(Math.abs(res.totals.cost_usd - 0.95) < 1e-9); // only the 6-30 row
});

// --- totals: only usage that has outcomes ---------------------------------
// Both models cost $50 per million output tokens, so each usage() is $50 and
// 1M tokens. Every expected figure below is worked out by hand from that.
const FABLE = "claude-fable-5-1";
const ASTRA = "gpt-6-astra";

function usage(source, model, extra = {}) {
  return { source, model, hour_start: "2026-06-30T10:00:00Z", output_tokens: 1_000_000, total_tokens: 1_000_000, ...extra };
}

function results(tool, model, accepted, total) {
  return Array.from({ length: total }, (_, i) => ({
    timestamp: `2026-06-30T10:${String(i).padStart(2, "0")}:00Z`, tool, model, accepted: i < accepted,
  }));
}

function near(actual, expected, label) {
  assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-6, `${label}: expected ${expected}, got ${actual}`);
}

function assertTotals(totals, { cost, tokens, accepted, outcomes, unmeasured = [0, 0], unmatched = [0, 0] }) {
  near(totals.cost_usd, cost, "cost_usd");
  near(totals.total_tokens, tokens, "total_tokens");
  assert.strictEqual(totals.accepted, accepted);
  assert.strictEqual(totals.outcomes, outcomes);
  near(totals.unmeasured.cost_usd, unmeasured[0], "unmeasured.cost_usd");
  near(totals.unmeasured.total_tokens, unmeasured[1], "unmeasured.total_tokens");
  assert.deepStrictEqual(totals.unmatched, { accepted: unmatched[0], outcomes: unmatched[1] });
}

test("totals: a tool with no outcomes does not dilute the ones that have them", () => {
  const rows = [usage("claude", FABLE), usage("cursor", ASTRA)];
  for (const row of rows) near(computeRowCost(row), 50, "sanity: price");
  const { totals, by_tool } = computeQualityPerDollar(rows, results("claude", FABLE, 5, 10));
  assertTotals(totals, { cost: 50, tokens: 1_000_000, accepted: 5, outcomes: 10, unmeasured: [50, 1_000_000] });
  near(totals.quality_per_dollar, 0.1, "quality_per_dollar"); // 5 / $50, not 5 / $100
  near(totals.effective_tokens, 500_000, "effective_tokens");
  near(totals.effective_cost_usd, 25, "effective_cost_usd");
  // The rows keep every tool, with or without outcomes.
  assert.deepStrictEqual(by_tool.map((r) => [r.key, r.cost_usd]), [["claude", 50], ["cursor", 50]]);
});

test("totals: unchanged when every tool has outcomes", () => {
  const { totals } = computeQualityPerDollar(
    [usage("claude", FABLE), usage("cursor", ASTRA)],
    [...results("claude", FABLE, 5, 10), ...results("cursor", ASTRA, 1, 2)],
  );
  assertTotals(totals, { cost: 100, tokens: 2_000_000, accepted: 6, outcomes: 12 });
  near(totals.quality_per_dollar, 0.06, "quality_per_dollar");
  near(totals.effective_tokens, 1_000_000, "effective_tokens");
});

test("totals: no ratio when nothing was measured, and the spend is still reported", () => {
  const { totals } = computeQualityPerDollar([usage("claude", FABLE), usage("cursor", ASTRA)], []);
  assertTotals(totals, { cost: 0, tokens: 0, accepted: 0, outcomes: 0, unmeasured: [100, 2_000_000] });
  for (const key of ["acceptance_rate", "quality_per_dollar", "effective_tokens", "effective_cost_usd"]) {
    assert.strictEqual(totals[key], null, key);
  }
});

test("totals: one model used in two tools counts only in the tool that has outcomes", () => {
  const { totals, by_model } = computeQualityPerDollar(
    [usage("claude", FABLE), usage("cursor", FABLE)],
    results("claude", FABLE, 5, 10),
  );
  assertTotals(totals, { cost: 50, tokens: 1_000_000, accepted: 5, outcomes: 10, unmeasured: [50, 1_000_000] });
  near(by_model[0].cost_usd, 100, "the model's row still adds up both tools");
});

test("totals: outcomes with no matching usage stay out of the rate and are counted apart", () => {
  const { totals, by_model } = computeQualityPerDollar(
    [usage("claude", FABLE)],
    [
      ...results("claude", FABLE, 1, 2),
      ...results("claude", "unknown", 3, 4), // no model recorded
      ...results("cursor", FABLE, 1, 1), // a tool that spent nothing on this model
    ],
  );
  assertTotals(totals, { cost: 50, tokens: 1_000_000, accepted: 1, outcomes: 2, unmatched: [4, 5] });
  near(totals.quality_per_dollar, 0.02, "quality_per_dollar"); // 1 / $50
  near(totals.effective_tokens, 500_000, "effective_tokens");
  assert.strictEqual(by_model.find((r) => r.key === "unknown").accepted, 3);
});

test("totals: a session with several models counts for all the models of its tool", () => {
  const { totals } = computeQualityPerDollar(
    [usage("opencode", FABLE), usage("opencode", ASTRA), usage("cursor", ASTRA)],
    [...results("opencode", FABLE, 3, 3), ...results("opencode", "mixed", 4, 5)],
  );
  assertTotals(totals, { cost: 100, tokens: 2_000_000, accepted: 7, outcomes: 8, unmeasured: [50, 1_000_000] });
  near(totals.quality_per_dollar, 0.07, "quality_per_dollar"); // 7 / $100
});

test("totals: an outcome without a tool counts for its model in every tool", () => {
  const { totals } = computeQualityPerDollar(
    [usage("claude", FABLE), usage("cursor", FABLE), usage("cursor", ASTRA)],
    [sanitizeOutcome({ timestamp: "2026-06-30T10:30:00Z", model: FABLE, accepted: true })],
  );
  assertTotals(totals, { cost: 100, tokens: 2_000_000, accepted: 1, outcomes: 1, unmeasured: [50, 1_000_000] });
});

test("totals: session labels reach the finer labels of the usage queue", () => {
  const { totals } = computeQualityPerDollar(
    [usage("claude@work", FABLE), usage("pi-anthropic", FABLE), usage("pi-anthropic", ASTRA)],
    [...results("claude", FABLE, 1, 2), ...results("pi", FABLE, 1, 2)],
  );
  assertTotals(totals, { cost: 100, tokens: 2_000_000, accepted: 2, outcomes: 4, unmeasured: [50, 1_000_000] });
  // Pi Roam is a separate tool, not one of pi's backends.
  const roam = computeQualityPerDollar(
    [usage("pi-anthropic", FABLE), usage("pi-roam", FABLE)],
    results("pi", FABLE, 1, 1),
  );
  assertTotals(roam.totals, { cost: 50, tokens: 1_000_000, accepted: 1, outcomes: 1, unmeasured: [50, 1_000_000] });
  // A named profile is only that profile.
  const named = computeQualityPerDollar(
    [usage("claude@work", FABLE), usage("claude", FABLE)],
    results("claude@work", FABLE, 1, 1),
  );
  assertTotals(named.totals, { cost: 50, tokens: 1_000_000, accepted: 1, outcomes: 1, unmeasured: [50, 1_000_000] });
});

test("totals: usage outside the window is neither measured nor unmeasured", () => {
  const { totals } = computeQualityPerDollar(
    [usage("claude", FABLE), usage("cursor", ASTRA), usage("cursor", ASTRA, { hour_start: "2026-06-29T10:00:00Z" })],
    [...results("claude", FABLE, 1, 1), { timestamp: "2026-06-29T10:00:00Z", tool: "cursor", model: ASTRA, accepted: true }],
    { from: "2026-06-30", to: "2026-06-30" },
  );
  assertTotals(totals, { cost: 50, tokens: 1_000_000, accepted: 1, outcomes: 1, unmeasured: [50, 1_000_000] });
});

test("totals: free local usage keeps its tokens on the right side", () => {
  const { totals } = computeQualityPerDollar(
    [usage("lmstudio", "local-a"), usage("lmstudio", "local-b")],
    results("lmstudio", "local-a", 1, 2),
  );
  assertTotals(totals, { cost: 0, tokens: 1_000_000, accepted: 1, outcomes: 2, unmeasured: [0, 1_000_000] });
  assert.strictEqual(totals.quality_per_dollar, null);
  near(totals.effective_tokens, 500_000, "effective_tokens");
});

test("totals: an empty usage bucket is not usage to match", () => {
  const { totals } = computeQualityPerDollar(
    [usage("claude", FABLE), usage("cursor", ASTRA, { output_tokens: 0, total_tokens: 0 })],
    [...results("claude", FABLE, 1, 2), ...results("cursor", ASTRA, 1, 1)],
  );
  assertTotals(totals, { cost: 50, tokens: 1_000_000, accepted: 1, outcomes: 2, unmatched: [1, 1] });
});

test("totals: names that contain a separator do not merge two outcome groups", () => {
  const { totals } = computeQualityPerDollar(
    [usage("a|b", "c")],
    [...results("a|b", "c", 1, 1), ...results("a", "b|c", 0, 1)],
  );
  near(totals.total_tokens, 1_000_000, "total_tokens");
  assert.deepStrictEqual([totals.accepted, totals.outcomes], [1, 1]);
  assert.deepStrictEqual(totals.unmatched, { accepted: 0, outcomes: 1 });
});

test("totals: names that contain a separator do not merge two usage groups", () => {
  const { totals } = computeQualityPerDollar(
    [usage("a|b", "c"), usage("a", "b|c")],
    results("a|b", "c", 1, 1),
  );
  near(totals.total_tokens, 1_000_000, "total_tokens");
  near(totals.unmeasured.total_tokens, 1_000_000, "unmeasured.total_tokens");
  assert.strictEqual(totals.outcomes, 1);
});
