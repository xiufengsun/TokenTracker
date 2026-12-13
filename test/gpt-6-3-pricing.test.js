"use strict";
// GPT-6.3 Astra official rates, verified 2026-12-13 (Asia/Singapore):
// https://developers.openai.com/api/docs/models/gpt-6.3-astra
// https://developers.openai.com/api/docs/pricing
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");
const { lookupPricing } = require("../src/lib/pricing/matcher");
const curated = require("../src/lib/pricing/curated-overrides.json");
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const slugs = ["tokentracker-leaderboard-refresh", "tokentracker-account-daily", "tokentracker-account-summary", "tokentracker-account-model-breakdown", "tokentracker-leaderboard-profile"];
const rates = { input: 8, output: 40, cache_read: 0.4, cache_write: 10 };
const variants = (model) => [model, model.replace("6.3", "6-3"), model.toUpperCase(), `openai/${model}`, `codex/${model}`, `aihub-s108/${model}`, `bitwiseplus/${model}`, `openrouter/openai/${model}-high`, `${model}high`, `${model}-max`, `${model}-xhigh-fast`];
const unknown = ["gpt-6.3", "gpt-6.3-sol", "gpt-6.3-astra-pro", "gpt-6.3-astra-effort", "gpt-6.3-astra-effort-max", "gpt-6.3-astra-latest", "gpt-6.3-astra-2026-12-11", "gpt-6.3-astral", "openai/gpt-6.3-astra-preview", "gpt-6-3-astra-pro", "gpt-6.3-astra-healthcare-preview"];

function edgeLookup(slug) {
  const source = fs.readFileSync(path.join(__dirname, "../dashboard/edge-patches", `${slug}.ts`), "utf8");
  const block = source.match(/const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/)[0];
  const c = vm.createContext({});
  vm.runInContext(transformSync(block, { loader: "ts", format: "cjs" }).code, c);
  return c.getModelPricing;
}

test("gpt-6.3-astra: curated official rates win over LiteLLM and work offline", () => {
  pricing.resetPricingForTests();
  for (const source of ["codex", "cursor", "claude", "zed", "zcode"]) for (const name of variants("gpt-6.3-astra")) {
    const actual = pricing.getModelPricing(name, { source });
    for (const [k, v] of Object.entries(rates)) assert.equal(actual[k], v, `${source}/${name}/${k}`);
    assert.equal(actual.priority_multiplier, 2, `${source}/${name}/priority`);
    assert.equal(actual.ultrafast_multiplier, undefined, `${source}/${name}/ultrafast`);
    assert.equal(pricing.getModelPricingInfo(name, { source }).status, "priced", name);
  }
  const stale = lookupPricing("gpt-6.3-astra", { curated, litellm: { "gpt-6.3-astra": { input: 999, output: 999 } } });
  assert.equal(stale.value.input, 8);
  assert.equal(stale.source, "curated:exact");
  const row = { source: "codex", model: "gpt-6.3-astra", input_tokens: 1e6, cached_input_tokens: 1e6, cache_creation_input_tokens: 1e6, output_tokens: 1e6 };
  close(pricing.computeRowCost(row), 8 + 0.4 + 10 + 40);
  for (const prefix of ["cline-free/", "cline-pass/"]) close(pricing.computeRowCost({ ...row, model: prefix + "gpt-6.3-astra", source: "cline" }), 0);
});

test("gpt-6.3-astra: observed long context and Fast compose; no Ultrafast; large aggregate is not long", () => {
  const model = "gpt-6.3-astra";
  // 300K input + 100K output, all observed long-context: 0.3*16 + 0.1*60 = 10.8
  const long = { source: "codex", model, input_tokens: 300000, long_context_input_tokens: 300000, output_tokens: 100000, long_context_output_tokens: 100000 };
  close(pricing.computeRowCost(long), 10.8);
  close(pricing.computeRowCost({ ...long, model: "codex/gpt-6.3-astra" }), 10.8);
  close(pricing.computeRowCost({ ...long, model: "gpt-6-3-astra" }), 10.8);
  close(pricing.computeRowCost({ ...long, model: "gpt-6.2-astra" }), 10.8);
  // Batch/Flex delivery ids priced at Standard through the pre-existing LiteLLM
  // canonical-provider lookup must not gain the long premium (same as origin/main).
  const state = pricing.__getStateForTests();
  const saved = state.litellmPerMillionMap;
  try {
    state.litellmPerMillionMap = { ...saved, "gpt-6.3-astra": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 } };
    state.negativeCache.clear();
    close(pricing.computeRowCost({ ...long, model: "batch/openai/gpt-6.3-astra" }), 0.3 * 8 + 0.1 * 40);
    close(pricing.computeRowCost({ ...long, model: "flex/openai/gpt-6.3-astra" }), 0.3 * 8 + 0.1 * 40);
    close(pricing.computeRowCost({ ...long, model: "openai/gpt-6.3-astra" }), 10.8);
  } finally {
    state.litellmPerMillionMap = saved;
    state.negativeCache.clear();
  }
  // 1M input on Fast: 8 * 2 = 16
  close(pricing.computeRowCost({ source: "codex", model, input_tokens: 1000000, priority_input_tokens: 1000000 }), 16);
  close(pricing.computeRowCost({ source: "codex", model: "codex/gpt-6.3-astra", input_tokens: 1000000, priority_input_tokens: 1000000 }), 16);
  // Long + Fast: 10.8 * 2
  close(pricing.computeRowCost({ ...long, priority_input_tokens: 300000, priority_output_tokens: 100000, priority_long_context_input_tokens: 300000, priority_long_context_output_tokens: 100000 }), 21.6);
  // GPT-6.3 Astra does not support Ultrafast: observed ultrafast subset stays Standard.
  close(pricing.computeRowCost({ source: "codex", model, input_tokens: 1000000, ultrafast_input_tokens: 1000000 }), 8);
  // Cache reads/writes in the long subset: 2x cache rates.
  close(pricing.computeRowCost({ source: "codex", model, input_tokens: 300000, cached_input_tokens: 100000, cache_creation_input_tokens: 100000, long_context_input_tokens: 300000, long_context_cached_input_tokens: 100000, long_context_cache_creation_input_tokens: 100000 }),
    2 * pricing.computeRowCost({ source: "codex", model, input_tokens: 300000, cached_input_tokens: 100000, cache_creation_input_tokens: 100000 }));
  close(pricing.computeRowCost({ source: "codex", model, input_tokens: 300000, output_tokens: 100000 }), 0.3 * 8 + 0.1 * 40, "large aggregate alone is not proof of long requests");
});

test("gpt-6.3-astra-healthcare: official Standard/context rates and Fast 2x, never Ultrafast", () => {
  const model = "gpt-6.3-astra-healthcare";
  for (const name of [model, `openai/${model}`, `codex/${model}`, model.replace("6.3", "6-3"), `${model}-high`]) {
    const actual = pricing.getModelPricing(name);
    for (const [k, v] of Object.entries(rates)) assert.equal(actual[k], v, `${name}/${k}`);
    assert.equal(actual.priority_multiplier, 2, name);
    assert.equal(actual.ultrafast_multiplier, undefined, name);
    assert.equal(pricing.getModelPricingInfo(name).status, "priced", name);
  }
  close(pricing.computeRowCost({ source: "codex", model, input_tokens: 300000, long_context_input_tokens: 300000 }), 4.8);
  const short = { source: "codex", model, input_tokens: 100000, cached_input_tokens: 50000, output_tokens: 10000 };
  const base = 0.1 * 8 + 0.05 * 0.4 + 0.01 * 40;
  close(pricing.computeRowCost(short), base);
  close(pricing.computeRowCost({ ...short, priority_input_tokens: 100000, priority_cached_input_tokens: 50000, priority_output_tokens: 10000 }), base * 2);
  close(pricing.computeRowCost({ ...short, ultrafast_input_tokens: 100000, ultrafast_cached_input_tokens: 50000, ultrafast_output_tokens: 10000 }), base);
  for (const old of ["gpt-6-astra-healthcare", "gpt-6.1-sol-healthcare"]) assert.equal(pricing.getModelPricingInfo(old).status, "unpriced", old);
});

test("Unpublished GPT-6.3 SKUs/snapshots stay unpriced and do not inherit via LiteLLM fuzzy", () => {
  const litellm = { "gpt-6.3-astra": { input: 8, output: 40, cache_read: 0.4, cache_write: 10 } };
  for (const model of unknown) {
    assert.equal(lookupPricing(model, { curated, litellm }).hit, false, model);
    assert.equal(pricing.getModelPricingInfo(model).status, "unpriced", model);
    assert.equal(pricing.getModelPricing(model).input, 0, model);
  }
  for (const model of ["gpt-6.3-astra-batch", "batch/gpt-6.3-astra", "gpt-6.3-astra-flex"]) {
    assert.equal(pricing.getModelPricing(model).input, 0, model);
  }
  // GPT-6.2 behaviour is unchanged.
  assert.equal(pricing.getModelPricing("gpt-6.2-astra", { at: "2026-12-13T00:00:00Z" }).ultrafast_multiplier, 3);
  assert.equal(pricing.getModelPricingInfo("gpt-6.2-astra-effort").status, "unpriced");
});

for (const slug of slugs) test(`${slug}: GPT-6.3 Standard estimate and strict aliases`, () => {
  const get = edgeLookup(slug);
  for (const model of ["gpt-6.3-astra", "gpt-6.3-astra-healthcare"]) {
    for (const name of variants(model)) for (const [k, v] of Object.entries(rates)) assert.equal(get(name)[k], v, `${name}/${k}`);
  }
  for (const name of unknown) assert.equal(get(name).input, 0, name);
  assert.equal(get("gpt-6.3-astra-batch").input, 0);
  assert.equal(get("gpt-6.2-astra").input, 8);
  assert.equal(get("gpt-6-astra").input, 10);
});

test("GPT-6.3 long-context premium follows only confirmed Astra aliases", () => {
  const long = (model) => pricing.computeRowCost({ source: "codex", model, input_tokens: 300000, long_context_input_tokens: 300000 });
  for (const model of ["gpt-6.3-astra", "codex/gpt-6.3-astra", "gpt-6-3-astra", "gpt-6.3-astra-high", "gpt-6.3-astra-xhigh-fast", "gpt-6.3-astra-healthcare", "openai/gpt-6.3-astra-healthcare-max"]) {
    close(long(model), 0.3 * 16, model);
  }
  // A separately priced future SKU must not pick up Astra's 2x long-context input.
  const state = pricing.__getStateForTests();
  const saved = state.litellmPerMillionMap;
  try {
    state.litellmPerMillionMap = { ...saved, "gpt-6.3-astra-pro": { input: 1, output: 1, cache_read: 0, cache_write: 0 } };
    state.negativeCache.clear();
    const { lookupPricing } = require("../src/lib/pricing/matcher");
    const hit = lookupPricing("gpt-6.3-astra-pro", { curated, litellm: state.litellmPerMillionMap });
    assert.equal(hit.source, "litellm:exact", "explicit exact LiteLLM entry prices the SKU");
    close(long("gpt-6.3-astra-pro"), 0.3 * 1);
  } finally {
    state.litellmPerMillionMap = saved;
    state.negativeCache.clear();
  }
});

test("D1 migration 0060 repairs only zero-rate confirmed GPT-6.3 Astra alias rows", () => {
  let DatabaseSync;
  try { ({ DatabaseSync } = require("node:sqlite")); } catch (_e) { return; }
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE report_model_rates (source TEXT NOT NULL, model TEXT NOT NULL, pricing_tier TEXT NOT NULL, input REAL NOT NULL, output REAL NOT NULL, cached REAL NOT NULL, creation REAL NOT NULL, reasoning REAL NOT NULL, PRIMARY KEY(source,model,pricing_tier)) STRICT, WITHOUT ROWID");
  const zero = [
    ["antigravity", "gpt-6.3-astra"], ["antigravity", "gpt-6.3-astra-effort"], ["antigravity", "gpt-6.3-astra-effort-max"],
    ["capy", "openai/gpt-6.3-astra"], ["codex", "aihub-s108/gpt-6.3-astra"], ["codex", "gpt-6.3-astra"],
    ["zcode", "codex/gpt-6.3-astra"], ["codex", "bitwiseplus/gpt-6.3-astra"], ["codex", "gpt-6-3-astra"],
    ["codex", "gpt-6.3-astra-high"], ["codex", "gpt-6.3-astra-xhigh-fast"], ["codex", "gpt-6.3-astra-pro"],
    ["codex", "gpt-6.3-astra-healthcare"], ["codex", "gpt-6.3-astra-2026-12-11"], ["codex", "gpt-6.3-astra-batch"],
    ["codex", "gpt-6.3-astra-latest"], ["codex", "gpt-6.2-astra"],
    ["codex", "gpt-6.3-astramedium"], ["codex", "gpt-6.3-astrahigh-fast"], ["claude", "group/auto-gpt-6-3-astra"],
    ["codex", "gpt-6.3-astra-ultrafast"], ["codex", "gpt-6.3-astra-pro-high"], ["cline", "cline-free/gpt-6.3-astra"],
    ["lmstudio", "gpt-6.3-astra"], ["pi-github-copilot", "gpt-6.3-astra"], ["codex", "gpt-6.3-astra:free"],
    ["codex", "batch/openai/gpt-6.3-astra"], ["codex", "openai/flex/gpt-6.3-astra-high"],
    ["unsloth", "local/gpt-6.3-astra"], ["ollama", "gpt-6.3-astra"], ["mlx", "gpt-6.3-astra"],
    ["codex", "batch-gpt-6.3-astra"], ["codex", "openai/flex-gpt-6.3-astra"], ["grok", "free-tier/gpt-6.3-astra"],
  ];
  const ins = db.prepare("INSERT INTO report_model_rates VALUES (?, ?, 'peak', 0, 0, 0, 0, 0)");
  for (const [s, m] of zero) ins.run(s, m);
  db.prepare("INSERT INTO report_model_rates VALUES ('omp', 'gpt-6.3-astra', 'peak', 9, 9, 9, 9, 9)").run();
  db.exec(fs.readFileSync(path.join(__dirname, "../cloudflare/migrations/0060_gpt_6_3_astra_report_rates.sql"), "utf8"));
  const get = (s, m) => db.prepare("SELECT input, output, cached, creation, reasoning FROM report_model_rates WHERE source=? AND model=?").get(s, m);
  const priced = (reasoning) => ({ input: 8, output: 40, cached: 0.4, creation: 10, reasoning });
  const zeros = { input: 0, output: 0, cached: 0, creation: 0, reasoning: 0 };
  for (const [s, m, reasoning] of [
    ["antigravity", "gpt-6.3-astra", 40], ["capy", "openai/gpt-6.3-astra", 40], ["zcode", "codex/gpt-6.3-astra", 40],
    ["codex", "aihub-s108/gpt-6.3-astra", 0], ["codex", "gpt-6.3-astra", 0], ["codex", "bitwiseplus/gpt-6.3-astra", 0],
    ["codex", "gpt-6-3-astra", 0], ["codex", "gpt-6.3-astra-high", 0], ["codex", "gpt-6.3-astra-xhigh-fast", 0],
    ["codex", "gpt-6.3-astramedium", 0], ["codex", "gpt-6.3-astrahigh-fast", 0], ["claude", "group/auto-gpt-6-3-astra", 40],
  ])
 assert.deepEqual({ ...get(s, m) }, priced(reasoning), `${s}/${m}`);
  for (const [s, m] of [
    ["antigravity", "gpt-6.3-astra-effort"], ["antigravity", "gpt-6.3-astra-effort-max"], ["codex", "gpt-6.3-astra-pro"],
    ["codex", "gpt-6.3-astra-healthcare"], ["codex", "gpt-6.3-astra-2026-12-11"], ["codex", "gpt-6.3-astra-batch"],
    ["codex", "gpt-6.3-astra-latest"], ["codex", "gpt-6.2-astra"],
    ["codex", "gpt-6.3-astra-ultrafast"], ["codex", "gpt-6.3-astra-pro-high"], ["cline", "cline-free/gpt-6.3-astra"],
    ["lmstudio", "gpt-6.3-astra"], ["pi-github-copilot", "gpt-6.3-astra"], ["codex", "gpt-6.3-astra:free"],
    ["codex", "batch/openai/gpt-6.3-astra"], ["codex", "openai/flex/gpt-6.3-astra-high"],
    ["unsloth", "local/gpt-6.3-astra"], ["ollama", "gpt-6.3-astra"], ["mlx", "gpt-6.3-astra"],
    ["codex", "batch-gpt-6.3-astra"], ["codex", "openai/flex-gpt-6.3-astra"], ["grok", "free-tier/gpt-6.3-astra"],
  ]) assert.deepEqual({ ...get(s, m) }, zeros, `${s}/${m}`);
  assert.deepEqual({ ...get("omp", "gpt-6.3-astra") }, { input: 9, output: 9, cached: 9, creation: 9, reasoning: 9 }, "nonzero untouched");
});
