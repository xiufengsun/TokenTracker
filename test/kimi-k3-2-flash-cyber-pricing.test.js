"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");
const curated = require("../src/lib/pricing/curated-overrides.json");

// Official rates, verified 2026-12-22:
// https://www.kimi.com/en/resources/kimi-k3-2-flash-pricing
//   kimi-k3.2-flash $0.30 input / $1.20 output / $0.006 cached input /
//   $0.30 5m cache write ($0.60 1h write), flat 1M context.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
//   Kimi Code model id k3.2-flash.
// https://developers.openai.com/api/docs/pricing (Cyber models)
//   gpt-6.2-cyber short 40/200/2/50, long 80/300/4/100
//   gpt-6-cyber   short 20/100/2/25, long 40/150/4/50
//   gpt-5.6-cyber short 12.50/75/1.25/15.625, long "-"
//   None of the Cyber models appears in the Fast or Ultrafast tables.
const KIMI_FLASH = { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 };
const CYBER_62 = { input: 40, output: 200, cache_read: 2, cache_write: 50 };
const CYBER_6 = { input: 20, output: 100, cache_read: 2, cache_write: 25 };
const CYBER_56 = { input: 12.5, output: 75, cache_read: 1.25, cache_write: 15.625 };
const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

const rates = (model) => {
  const { input, output, cache_read, cache_write } = model || {};
  return { input: input || 0, output: output || 0, cache_read: cache_read || 0, cache_write: cache_write ?? 0 };
};
const close = (actual, expected, label) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, (label || "") + ": expected " + expected + ", got " + actual);

const EDGE_SLUGS = [
  "tokentracker-leaderboard-refresh",
  "tokentracker-account-daily",
  "tokentracker-account-summary",
  "tokentracker-account-model-breakdown",
  "tokentracker-leaderboard-profile",
];

function loadEdgePricing(slug) {
  const src = fs.readFileSync(path.join(__dirname, "..", "dashboard", "edge-patches", slug + ".ts"), "utf8");
  const m = src.match(
    /const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/,
  );
  assert.ok(m, slug + ": pricing block missing");
  const { code } = transformSync(m[0], { loader: "ts", format: "cjs" });
  const sandbox = { module: { exports: {} }, exports: {}, console };
  vm.runInNewContext(code + "\nmodule.exports = { MODEL_PRICING, getModelPricing };", sandbox);
  return sandbox.module.exports;
}

function loadWorkerPricing(name, pricingIdent) {
  const src = fs.readFileSync(path.join(__dirname, "..", "cloudflare", "worker", "src", name), "utf8");
  const start = src.indexOf("const " + pricingIdent);
  const fn = src.indexOf("\nfunction getModelPricing(", start);
  const end = src.indexOf("\n}", fn);
  assert.ok(start >= 0 && fn >= 0 && end >= 0, name + ": pricing block missing");
  const block = src.slice(start, end + 3);
  const { code } = transformSync(block, { loader: "ts", format: "cjs" });
  const sandbox = {
    module: { exports: {} },
    exports: {},
    console,
    MODEL_PRICING: undefined,
    ZERO_PRICING: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    IFLYTEK_MAAS_MODEL_PRICING: {},
    normalizeIFlytekMaasModel(model) { return String(model || "").toLowerCase(); },
  };
  if (name === "report-public-pricing.ts") {
    sandbox.MODEL_PRICING = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING").MODEL_PRICING;
  }
  vm.runInNewContext(code + "\nmodule.exports = { " + pricingIdent + ", getModelPricing };", sandbox);
  return sandbox.module.exports;
}

const KIMI_IDS = [
  "kimi-k3.2-flash",
  "kimi-k3-2-flash",
  "k3.2-flash",
  "k3-2-flash",
  "KIMI-K3.2-FLASH",
  "moonshot/kimi-k3.2-flash",
  "moonshotai/kimi-k3.2-flash",
  "kimi/k3.2-flash",
  "kimi-code/k3.2-flash",
  "openrouter/moonshotai/kimi-k3.2-flash",
  "kimi-k3.2-flash-low",
  "k3.2-flash-high",
  "kimi-k3.2-flash-max",
  "Kimi K3.2 Flash",
];
const CYBER_62_IDS = [
  "gpt-6.2-cyber",
  "gpt-6-2-cyber",
  "GPT-6.2-CYBER",
  "openai/gpt-6.2-cyber",
  "openai/gpt-6-2-cyber",
  "codex/gpt-6.2-cyber",
  "gpt-6.2-cyber-low",
  "gpt-6.2-cyber-high",
  "gpt-6-2-cyber-xhigh",
];
const CYBER_6_IDS = [
  "gpt-6-cyber",
  "GPT-6-CYBER",
  "openai/gpt-6-cyber",
  "codex/gpt-6-cyber",
  "gpt-6-cyber-medium",
  "gpt-6-cyber-max",
];
const CYBER_56_IDS = [
  "gpt-5.6-cyber",
  "gpt-5-6-cyber",
  "GPT-5.6-CYBER",
  "openai/gpt-5.6-cyber",
  "openai/gpt-5-6-cyber",
  "gpt-5.6-cyber-high",
];
const POSITIVE = [
  ...KIMI_IDS.map((id) => [id, KIMI_FLASH]),
  ...CYBER_62_IDS.map((id) => [id, CYBER_62]),
  ...CYBER_6_IDS.map((id) => [id, CYBER_6]),
  ...CYBER_56_IDS.map((id) => [id, CYBER_56]),
];
const UNPRICED_IDS = [
  "kimi-k3.2-flash-latest",
  "kimi-k3.2-flash-preview",
  "k3.2-flash-preview",
  "kimi-k3.2-flash-fast",
  "k3.2-flash-20261222",
  "batch/kimi-k3.2-flash",
  "flex/k3.2-flash",
  "local/k3.2-flash",
  "unpriced/kimi-k3.2-flash",
  "gpt-6.2-cyber-latest",
  "gpt-6.2-cyber-preview",
  "gpt-6-cyber-fast",
  "gpt-6-cyber-priority",
  "gpt-5.6-cyber-fast",
  "gpt-5.6-cyber-preview",
  "batch/gpt-6-cyber",
  "flex/gpt-6.2-cyber",
  "local/gpt-5.6-cyber",
];
const FREE_IDS = [
  "kimi-k3.2-flash-free",
  "k3.2-flash-free",
  "cline-free/k3.2-flash",
  "cline-pass/kimi-k3.2-flash",
  "gpt-6.2-cyber-free",
  "cline-free/gpt-6-cyber",
  "cline-pass/gpt-5.6-cyber",
  "gpt-5.6-cyber:free",
];
// Neighbouring SKUs keep their existing rates.
const NEIGHBOURS = [
  ["kimi-k3", { input: 3, output: 15, cache_read: 0.3, cache_write: 0 }],
  ["k3", { input: 3, output: 15, cache_read: 0.3, cache_write: 0 }],
  ["kimi-k3.1-pro", { input: 2, output: 10, cache_read: 0.2, cache_write: 2 }],
  ["k3.1-pro-highspeed", { input: 4, output: 20, cache_read: 0.2, cache_write: 4 }],
  ["gpt-6.2-astra", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
  ["gpt-6.2-astra-law", { input: 8, output: 40, cache_read: 0.4, cache_write: 10 }],
  ["gpt-6-astra", { input: 10, output: 50, cache_read: 1, cache_write: 12.5 }],
  ["gpt-5.6-sol", { input: 4, output: 20, cache_read: 0.4, cache_write: 5 }],
];

test("curated exact keys pin the official Kimi K3.2 Flash and Cyber rates", () => {
  for (const key of ["kimi-k3.2-flash", "kimi-k3-2-flash", "k3.2-flash", "k3-2-flash"]) {
    assert.deepEqual(rates(curated.exact[key]), KIMI_FLASH, key);
  }
  for (const key of ["gpt-6.2-cyber", "gpt-6-2-cyber"]) assert.deepEqual(rates(curated.exact[key]), CYBER_62, key);
  assert.deepEqual(rates(curated.exact["gpt-6-cyber"]), CYBER_6);
  for (const key of ["gpt-5.6-cyber", "gpt-5-6-cyber"]) assert.deepEqual(rates(curated.exact[key]), CYBER_56, key);
  for (const key of ["gpt-6.2-cyber", "gpt-6-cyber", "gpt-5.6-cyber"]) {
    assert.equal(curated.exact[key].priority_multiplier, undefined, key + " has no Fast multiplier");
  }
});

test("local pricing resolves Kimi K3.2 Flash and Cyber ids, aliases and effort decorations", () => {
  for (const [id, expected] of POSITIVE) {
    assert.deepEqual(rates(pricing.getModelPricing(id)), expected, id);
  }
  for (const source of ["kimi", "moonshot", "codex", "openai", "cursor", "openrouter"]) {
    assert.deepEqual(rates(pricing.getModelPricing("k3.2-flash", { source })), KIMI_FLASH, source + " k3.2-flash");
    assert.deepEqual(rates(pricing.getModelPricing("gpt-5.6-cyber", { source })), CYBER_56, source + " gpt-5.6-cyber");
  }
});

test("local pricing keeps unverified suffixes and blocked routes unpriced or free", () => {
  for (const id of UNPRICED_IDS) assert.deepEqual(rates(pricing.getModelPricing(id)), zero, id);
  for (const id of FREE_IDS) assert.deepEqual(rates(pricing.getModelPricing(id)), zero, id);
  assert.deepEqual(rates(pricing.getModelPricing("local/k3.2-flash", { source: "unsloth" })), zero);
  assert.deepEqual(rates(pricing.getModelPricing("cline-free/gpt-6.2-cyber", { source: "cline" })), zero);
});

test("neighbouring Kimi and GPT SKUs keep their rates", () => {
  for (const [id, expected] of NEIGHBOURS) assert.deepEqual(rates(pricing.getModelPricing(id, id === "gpt-5.6-sol" ? { at: "2026-11-30T23:59:59Z" } : undefined)), expected, id);
});

test("cost calculation uses the new cache rates and the Cyber long-context tier", () => {
  close(pricing.computeRowCost({
    source: "kimi", model: "k3.2-flash",
    input_tokens: 1e6, output_tokens: 1e6, cached_input_tokens: 1e6, cache_creation_input_tokens: 1e6,
  }), 0.3 + 1.2 + 0.006 + 0.3, "kimi cache");
  const base = { source: "codex", input_tokens: 300000, output_tokens: 100000 };
  const long = { long_context_input_tokens: 300000, long_context_output_tokens: 100000 };
  close(pricing.computeRowCost({ ...base, model: "gpt-6.2-cyber" }), 32, "6.2 short");
  close(pricing.computeRowCost({ ...base, ...long, model: "gpt-6.2-cyber" }), 54, "6.2 long");
  close(pricing.computeRowCost({ ...base, ...long, model: "openai/gpt-6-2-cyber-high" }), 54, "6.2 long alias");
  close(pricing.computeRowCost({ ...base, model: "gpt-6-cyber" }), 16, "6 short");
  close(pricing.computeRowCost({ ...base, ...long, model: "gpt-6-cyber" }), 27, "6 long");
  close(pricing.computeRowCost({ ...base, model: "gpt-5.6-cyber" }), 11.25, "5.6 short");
  close(pricing.computeRowCost({ ...base, ...long, model: "gpt-5.6-cyber" }), 11.25, "5.6 no long tier");
  // A long aggregate without observed long-context subsets stays at short rates.
  close(pricing.computeRowCost({ ...base, model: "gpt-6-cyber" }), 16, "aggregate");
  // No Fast multiplier for Cyber.
  close(pricing.computeRowCost({ source: "codex", model: "gpt-6.2-cyber", input_tokens: 1e6, priority_input_tokens: 1e6 }), 40, "priority");
});

test("worker account/public matchers and all five edge copies price the new SKUs", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  const clouds = [
    ["worker account", account, "MODEL_PRICING"],
    ["worker public", pub, "PUBLIC_MODEL_PRICING"],
    ...EDGE_SLUGS.map((slug) => [slug, loadEdgePricing(slug), "MODEL_PRICING"]),
  ];
  for (const [label, mod, ident] of clouds) {
    for (const [key, expected] of [
      ["kimi-k3.2-flash", KIMI_FLASH], ["k3.2-flash", KIMI_FLASH],
      ["gpt-6.2-cyber", CYBER_62], ["gpt-6-cyber", CYBER_6], ["gpt-5.6-cyber", CYBER_56],
    ]) {
      assert.deepEqual(rates(mod[ident][key]), expected, label + " exact " + key);
    }
    for (const [id, expected] of POSITIVE) assert.deepEqual(rates(mod.getModelPricing(id)), expected, label + " " + id);
    for (const id of UNPRICED_IDS) assert.deepEqual(rates(mod.getModelPricing(id)), zero, label + " unpriced " + id);
    for (const id of FREE_IDS) assert.deepEqual(rates(mod.getModelPricing(id)), zero, label + " free " + id);
    // Public leaderboard pricing intentionally keeps the older Kimi K3.1 fallback.
    const neighbours = label === "worker public" ? NEIGHBOURS.filter(([id]) => !id.includes("k3.1")) : NEIGHBOURS;
    for (const [id, expected] of neighbours) assert.deepEqual(rates(mod.getModelPricing(id)), expected, label + " neighbour " + id);
  }
});

test("five edge pricing blocks stay byte-identical", () => {
  const blockRe = /const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/;
  const dir = path.join(__dirname, "../dashboard/edge-patches");
  const canonical = fs.readFileSync(path.join(dir, EDGE_SLUGS[0] + ".ts"), "utf8").match(blockRe)[0];
  for (const slug of EDGE_SLUGS.slice(1)) {
    assert.equal(fs.readFileSync(path.join(dir, slug + ".ts"), "utf8").match(blockRe)[0], canonical, slug);
  }
});
