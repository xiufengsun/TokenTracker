"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { listSessionsForBrowser } = require("../src/lib/session-analytics");
const { computeRowCost } = require("../src/lib/pricing");
const { mergeBackendUsage } = require("../src/lib/claude-backend");
const { eventCostCoverage } = require("../src/lib/cost-provenance");

const BEFORE = "2026-12-30T12:00:00Z";
const AFTER = "2027-01-01T00:00:00Z";
const TOKENS = { input_tokens: 1e6, output_tokens: 1e6, cached_input_tokens: 1e6,
  cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 3e6 };
const close = (actual, expected, label) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} != ${expected}`);

function session(model, dates = [BEFORE], source = "opencode") {
  const tokens = Object.fromEntries(Object.entries(TOKENS).map(([key, value]) => [key, value * dates.length]));
  return {
    session_hash: "gemini-session", session_id: "gemini-session", source, model,
    started_at: dates[0], ended_at: dates.at(-1), tokens, total_tokens: tokens.total_tokens,
    model_usage: [{ model, ...tokens }],
    usage_buckets: dates.map((timestamp) => ({ model, timestamp, ...TOKENS })),
  };
}

function check(record, expected, options = {}) {
  const result = listSessionsForBrowser([record], { timeZone: "UTC", ...options }).sessions[0];
  assert.ok(result);
  close(result.cost_usd, expected, `${record.source}/${record.model}/session`);
  close(result.model_usage[0].cost_usd, expected, `${record.model}/model`);
  return result;
}

test("Gemini session totals use dated buckets across rollover for all scheduled Flash aliases", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-31T23:59:59.999Z") });
  for (const minor of [6, 7, 8]) {
    const base = `gemini-3.${minor}-flash`;
    for (const model of [base, base.toUpperCase(), `google/${base}`, base.replace("3.", "3-"),
      `Gemini 3.${minor} Flash`, `${base}-control`, `${base}-tiered-high`, `${base}-high-control`,
      `${base}-thinking-high`, `${base}-fast`]) {
      const source = model.includes(" ") ? "antigravity" : "opencode";
      const historical = session(model, [BEFORE], source);
      const future = session(model, [AFTER], source);
      const spanning = session(model, [BEFORE, AFTER], source);
      for (const now of ["2026-12-31T23:59:59.999Z", AFTER]) {
        t.mock.timers.setTime(Date.parse(now));
        check(historical, 4.575);
        check(future, 9.15);
        const result = check(spanning, 13.725);
        close(result.usage_buckets.reduce((sum, bucket) => sum + bucket.cost_usd, 0), 13.725, "bucket sum");
        check(spanning, 4.575, { from: "2026-12-30", to: "2026-12-30" });
        check(spanning, 9.15, { from: "2027-01-01", to: "2027-01-01" });
      }
    }
  }
});

test("Gemini sessions with missing or incomplete buckets fall back to their recorded date", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(AFTER) });
  for (const at of [BEFORE, AFTER]) {
    for (const buckets of [undefined, [], [{ model: "gemini-3.8-flash", timestamp: AFTER, input_tokens: 1 }]]) {
      const record = session("gemini-3.8-flash", [at]);
      record.usage_buckets = buckets;
      check(record, at === BEFORE ? 4.575 : 9.15);
      record.started_at = undefined;
      check(record, at === BEFORE ? 4.575 : 9.15);
    }
  }
});

test("Gemini routed sessions preserve paid, subscription and unassigned shares on each date", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(AFTER) });
  for (const minor of [6, 7, 8]) {
    const record = session(`google/gemini-3.${minor}-flash`, [BEFORE, BEFORE, AFTER, AFTER], "pi");
    for (const [index, source] of [[0, "pi-google"], [1, "pi-github-copilot"], [2, "pi-google"]]) {
      Object.assign(record.usage_buckets[index], { source, backend: source });
      mergeBackendUsage(record.model_usage[0], { backend_usage: [{ source, backend: source, ...TOKENS }] });
    }
    check(record, 22.875);
    check(record, 4.575, { from: "2026-12-30", to: "2026-12-30" });
    check(record, 18.3, { from: "2027-01-01", to: "2027-01-01" });
    // An older sidecar without complete minutes still has a session date.
    record.usage_buckets = [];
    check(record, 13.725);
  }
});

test("session repricing retains reported costs, zero-cost routes, unpriced variants and unrelated models", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(AFTER) });
  const model = "gemini-3.8-flash";
  for (const source of ["lmstudio", "ollama", "mlx", "pi-copilot", "pi-github-copilot"]) {
    check(session(model, [BEFORE, AFTER], source), 0);
  }
  for (const variant of [`${model}-free`, `cline-free/${model}`, `cline-pass/${model}`, `${model}:free`,
    `${model}-batch`, `${model}-flex`, `${model}-n`, `${model}-cyber`, `${model}-image`, `${model}-tts`,
    `${model}-live`, `${model}-control-control`]) {
    check(session(variant, [BEFORE, AFTER], "cline"), 0);
  }
  check(session(`local/${model}`, [BEFORE, AFTER], "unsloth"), 0);
  for (const reported of [0, 0.123]) {
    const record = session(model, [BEFORE, AFTER], "grok");
    Object.assign(record, { cost_source: "provider_reported", provider_cost_usd: reported });
    check(record, reported);
    record.usage_buckets.forEach((bucket) => {
      bucket.cost_coverage = eventCostCoverage(bucket, reported, "grok_usd");
    });
    check(record, 2 * reported);
  }
  const custom = session(model, [BEFORE, AFTER], "claude");
  const gateway = { backend: "custom", backend_origin: "https://gateway.example" };
  for (const bucket of custom.usage_buckets) bucket.backend_usage = [{ ...gateway, ...TOKENS }];
  custom.model_usage[0].backend_usage = [{ ...gateway, ...custom.tokens }];
  check(custom, 0);
  for (const other of ["gemini-3.5-flash", "gemini-3-flash-preview", "gemini-4-neon", "gpt-5.4", "claude-sonnet-4-6"]) {
    const record = session(other, [BEFORE, AFTER]);
    check(record, computeRowCost({ source: record.source, model: other, ...record.tokens }));
  }
});
