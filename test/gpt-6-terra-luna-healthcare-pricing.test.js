"use strict";
// GPT-6.1 Terra / GPT-6 Luna Healthcare configuration official rates,
// verified 2026-12-13 17:00 (Asia/Singapore):
// https://developers.openai.com/api/docs/pricing#healthcare-model-configurations
// OpenAI changelog Dec 11, 2026.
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

const models = {
  "gpt-6.1-terra-healthcare": { input: 1, output: 5, cache_read: 0.05, cache_write: 1.25 },
  "gpt-6-luna-healthcare": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
};
const terraVariants = (m) => [m, m.replace("6.1", "6-1"), m.toUpperCase(), `openai/${m}`, `codex/${m}`, `aihub-s108/${m}`, `${m}-low`, `${m}-high`, `${m}-max`, `${m}-xhigh-fast`, `${m}-fast`, `openai/${m}-medium`, `${m}high`, `${m}xhigh-fast`];
const lunaVariants = (m) => [m, m.toUpperCase(), `openai/${m}`, `codex/${m}`, `aihub-s108/${m}`, `${m}-low`, `${m}-high`, `${m}-max`, `${m}-xhigh-fast`, `${m}-fast`, `${m}high`];
const variants = (m) => (m.includes("terra") ? terraVariants(m) : lunaVariants(m));
const unknown = [
  "gpt-6.1-terra-healthcare-pro", "gpt-6.1-terra-healthcare-preview", "gpt-6.1-terra-healthcare-latest",
  "gpt-6.1-terra-healthcare-2026-12-11", "gpt-6.1-terra-healthcare:free", "gpt-6-1-terra-healthcare-pro",
  "gpt-6-luna-healthcare-pro", "gpt-6-luna-healthcare-preview", "gpt-6-luna-healthcare-latest",
  "gpt-6-luna-healthcare:free", "openai/gpt-6-luna-healthcare-preview",
  "gpt-6-luna-healthcarefast", "gpt-6.1-terra-healthcarefast", "gpt-6-1-terra-healthcarefast",
  "gpt-6-luna-healthcare-minimal", "gpt-6-luna-healthcare-thinking", "gpt-6.1-terra-healthcare-minimal", "gpt-6-1-terra-healthcare-thinking",
];
const delivery = ["gpt-6.1-terra-healthcare-batch", "batch/gpt-6.1-terra-healthcare", "gpt-6-luna-healthcare-flex", "batch/gpt-6-luna-healthcare"];

function edgeLookup(slug) {
  const source = fs.readFileSync(path.join(__dirname, "../dashboard/edge-patches", `${slug}.ts`), "utf8");
  const block = source.match(/const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/)[0];
  const c = vm.createContext({});
  vm.runInContext(transformSync(block, { loader: "ts", format: "cjs" }).code, c);
  return c.getModelPricing;
}

test("Terra/Luna Healthcare: local curated official rates, strict aliases, cache and Fast", async () => {
  // Pin the bundled seed catalog so results do not depend on the machine cache or live LiteLLM data.
  pricing.resetPricingForTests();
  for (const [model, rates] of Object.entries(models)) {
    for (const source of ["codex", "cursor", "claude", "antigravity", "zed", "zcode"]) for (const name of variants(model)) {
      const actual = pricing.getModelPricing(name, { source });
      for (const [k, v] of Object.entries(rates)) assert.equal(actual[k], v, `${source}/${name}/${k}`);
      assert.equal(actual.priority_multiplier, 2, `${source}/${name}/priority`);
      assert.equal(actual.ultrafast_multiplier, undefined, `${source}/${name}/ultrafast`);
      assert.equal(pricing.getModelPricingInfo(name, { source }).status, "priced", name);
    }
  }
  for (const model of unknown) {
    assert.equal(lookupPricing(model, { curated, litellm: null }).hit, false, model);
    assert.equal(pricing.getModelPricingInfo(model, { source: "codex" }).status, "unpriced", model);
  }
  for (const model of delivery) assert.equal(pricing.getModelPricing(model, { source: "codex" }).input, 0, model);
  for (const prefix of ["cline-free/", "cline-pass/", "cline-free-", "cline-pass-"]) for (const model of Object.keys(models)) {
    for (const source of ["cline", "codex", "antigravity", "claude"]) {
      assert.equal(pricing.getModelPricing(prefix + model, { source }).input, 0, `${source} ${prefix}${model}`);
    }
  }
  const state = pricing.__getStateForTests();
  const saved = state.litellmPerMillionMap;
  try {
    // A LiteLLM entry for the Healthcare id must not override the curated Fast multiplier or rates.
    state.litellmPerMillionMap = { ...saved, "gpt-6-luna-healthcare": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 }, "openai/gpt-6-luna-healthcare": { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 } };
    state.negativeCache.clear();
    for (const name of ["gpt-6-luna-healthcare", "openai/gpt-6-luna-healthcare"]) {
      assert.equal(pricing.getModelPricing(name, { source: "codex" }).priority_multiplier, 2, name);
      assert.equal(pricing.getModelPricing(name, { source: "codex" }).cache_write, 0.125, name);
    }
  } finally {
    state.litellmPerMillionMap = saved;
    state.negativeCache.clear();
  }
  // Base Terra/Luna and older unpriced Healthcare configs are unchanged.
  assert.equal(pricing.getModelPricing("gpt-6.1-terra").input, 1);
  assert.equal(pricing.getModelPricing("gpt-6-luna").input, 0.1);
  // Older Healthcare configs are not curated; whatever path prices them must be unchanged by this change.
  for (const model of ["gpt-6-astra-healthcare", "gpt-6.1-sol-healthcare"]) {
    assert.notEqual(lookupPricing(model, { curated, litellm: null }).source, "curated:healthcare", model);
  }
});

test("Terra/Luna Healthcare: billing units per token column and long-context subset", () => {
  const row = (model, extra) => ({ source: "codex", model, input_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, ...extra });
  for (const [model, r] of Object.entries(models)) {
    close(pricing.computeRowCost(row(model, { input_tokens: 1e6 })), r.input);
    close(pricing.computeRowCost(row(model, { output_tokens: 1e6 })), r.output);
    close(pricing.computeRowCost(row(model, { cached_input_tokens: 1e6 })), r.cache_read);
    close(pricing.computeRowCost(row(model, { cache_creation_input_tokens: 1e6 })), r.cache_write);
    close(pricing.computeRowCost(row(model, { input_tokens: 1e6, cached_input_tokens: 1e6, cache_creation_input_tokens: 1e6, output_tokens: 1e6 })), r.input + r.output + r.cache_read + r.cache_write);
  }
  // GPT-6.1 Terra long context (>272K input): 2x input/cache, 1.5x output; same for its Healthcare config.
  const long = (model) => pricing.computeRowCost(row(model, { input_tokens: 300000, long_context_input_tokens: 300000, output_tokens: 100000, long_context_output_tokens: 100000 }));
  close(long("gpt-6.1-terra-healthcare"), 0.3 * 2 + 0.1 * 7.5);
  close(long("gpt-6.1-terra-healthcare"), long("gpt-6.1-terra"));
  // Dashed Terra Healthcare and Luna Healthcare (and aliases) get the official long-context rates too.
  for (const model of ["gpt-6-1-terra-healthcare", "openai/gpt-6.1-terra-healthcare-high", "gpt-6.1-terra-healthcarehigh"]) close(long(model), 0.3 * 2 + 0.1 * 7.5, model);
  for (const model of ["gpt-6-luna-healthcare", "openai/gpt-6-luna-healthcare", "gpt-6-luna-healthcare-high", "gpt-6-luna-healthcarehigh"]) close(long(model), 0.3 * 0.2 + 0.1 * 0.75, model);
  // Fast on a long-context request bills the long rate times 2.
  const fastLong = (model) => pricing.computeRowCost(row(model, { input_tokens: 300000, long_context_input_tokens: 300000, output_tokens: 100000, long_context_output_tokens: 100000, priority_input_tokens: 300000, priority_output_tokens: 100000, priority_long_context_input_tokens: 300000, priority_long_context_output_tokens: 100000 }));
  close(fastLong("gpt-6-1-terra-healthcare"), 2 * (0.3 * 2 + 0.1 * 7.5));
  close(fastLong("gpt-6-luna-healthcare"), 2 * (0.3 * 0.2 + 0.1 * 0.75));
  // Cache columns use the long-context cache rates (2x).
  close(pricing.computeRowCost(row("gpt-6-luna-healthcare", { cached_input_tokens: 300000, long_context_cached_input_tokens: 300000, cache_creation_input_tokens: 300000, long_context_cache_creation_input_tokens: 300000 })), 0.3 * 0.02 + 0.3 * 0.25);
  // Pre-existing base-model behaviour is unchanged: dashed gpt-6-1-terra and base gpt-6-luna get no long premium.
  close(long("gpt-6-1-terra"), 0.3 * 1 + 0.1 * 5);
  close(long("gpt-6-luna"), 0.3 * 0.1 + 0.1 * 0.5);
});

for (const slug of slugs) test(`${slug}: Terra/Luna Healthcare Standard estimate and strict aliases`, () => {
  const get = edgeLookup(slug);
  for (const [model, rates] of Object.entries(models)) {
    for (const name of variants(model)) for (const [k, v] of Object.entries(rates)) assert.equal(get(name, "codex")[k], v, `${name}/${k}`);
  }
  for (const name of unknown) assert.equal(get(name, "codex").input, 0, name);
  for (const name of delivery) assert.equal(get(name, "codex").input, 0, name);
  assert.equal(get("cline-free/gpt-6.1-terra-healthcare", "codex").input, 0);
  for (const prefix of ["cline-free/", "cline-pass/", "cline-free-", "cline-pass-"]) for (const model of Object.keys(models)) assert.equal(get(prefix + model, "codex").input, 0, prefix + model);
  // Base models unchanged, including the pre-existing broad Terra alias behaviour.
  assert.equal(get("gpt-6.1-terra", "codex").input, 1);
  assert.equal(get("gpt-6.1-terra-high", "codex").input, 1);
  assert.equal(get("gpt-6-luna", "codex").input, 0.1);
  assert.equal(get("gpt-6.3-astra-healthcare", "codex").input, 8);
});

const { buildSync } = require("esbuild");
function workerBundle() {
  const out = buildSync({
    stdin: {
      contents: 'export { computeRowCost } from "./cloudflare/worker/src/report-pricing.ts";\nexport { publicRowCost } from "./cloudflare/worker/src/report-public-pricing.ts";\n',
      resolveDir: path.join(__dirname, ".."),
      loader: "ts",
    },
    bundle: true, write: false, format: "cjs", platform: "node", logLevel: "silent",
  });
  const module = { exports: {} };
  vm.runInNewContext(out.outputFiles[0].text, { module, exports: module.exports, require, console });
  return module.exports;
}

test("Cloudflare Worker: account pricing covers Terra/Luna Healthcare; public pricing keeps them unpriced", () => {
  const { computeRowCost: acct, publicRowCost: pub } = workerBundle();
  const row = (model, extra = {}) => ({ bucket: "", source: "codex", model, pricing_tier: "peak", input_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0, ...extra });
  const cols = { input_tokens: "input", output_tokens: "output", cached_input_tokens: "cache_read", cache_creation_input_tokens: "cache_write" };
  for (const [model, rates] of Object.entries(models)) {
    for (const name of variants(model)) for (const [col, k] of Object.entries(cols)) close(acct(row(name, { [col]: 1e6 })), rates[k], `${name}/${col}`);
    for (const name of variants(model)) close(pub(row(name, { input_tokens: 1e6 })), 0, `public ${name}`);
  }
  for (const name of [...unknown, ...delivery]) close(acct(row(name, { input_tokens: 1e6 })), 0, name);
  for (const prefix of ["cline-free/", "cline-pass/", "cline-free-", "cline-pass-"]) for (const model of Object.keys(models)) close(acct(row(prefix + model, { input_tokens: 1e6 })), 0, prefix + model);
  close(acct(row("gpt-6.1-terra", { input_tokens: 1e6 })), 1);
  close(acct(row("gpt-6-luna", { input_tokens: 1e6 })), 0.1);
});
