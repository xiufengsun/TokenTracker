"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");
const { lookupPricing } = require("../src/lib/pricing/matcher");
const curated = require("../src/lib/pricing/curated-overrides.json");

// Official international rates, retrieved 2026-12-14 17:05 (UTC+8):
// https://platform.minimax.io/docs/guides/pricing
// https://platform.minimax.io/docs/pricing/overview
// https://platform.minimax.io/docs/guides/text-generation (official id MiniMax-M4-Highspeed)
// CN page https://platform.minimaxi.com/docs/guides/pricing lists 10.00 / 40.00 / 0.60 CNY.
// Cache creation bills at the input rate (official MiniMax cost formula:
// new input tokens x input price), as for MiniMax-M4.
const hs = { input: 1.6, output: 6.2, cache_read: 0.1, cache_write: 1.6 };
const m4 = { input: 0.8, output: 3.1, cache_read: 0.05, cache_write: 0.8 };
const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

const rates = (model) => {
  const { input, output, cache_read, cache_write } = model;
  return { input, output, cache_read, cache_write: cache_write ?? 0 };
};

const EDGE_SLUGS = [
  "tokentracker-leaderboard-refresh",
  "tokentracker-account-daily",
  "tokentracker-account-summary",
  "tokentracker-account-model-breakdown",
  "tokentracker-leaderboard-profile",
];

function loadEdgePricing(slug) {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "dashboard", "edge-patches", `${slug}.ts`),
    "utf8",
  );
  const m = src.match(
    /const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/,
  );
  assert.ok(m, `${slug}: pricing block missing`);
  const { code } = transformSync(m[0], { loader: "ts", format: "cjs" });
  const sandbox = { module: { exports: {} }, exports: {}, console };
  vm.runInNewContext(`${code}\nmodule.exports = { MODEL_PRICING, getModelPricing };`, sandbox);
  return sandbox.module.exports;
}

function loadWorkerPricing(name, pricingIdent) {
  const src = fs.readFileSync(
    path.join(__dirname, "..", "cloudflare", "worker", "src", name),
    "utf8",
  );
  const start = src.indexOf(`const ${pricingIdent}`);
  const fn = src.indexOf("\nfunction getModelPricing(", start);
  const end = src.indexOf("\n}", fn);
  assert.ok(start >= 0 && fn >= 0 && end >= 0, `${name}: pricing block missing`);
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
  vm.runInNewContext(`${code}\nmodule.exports = { ${pricingIdent}, getModelPricing };`, sandbox);
  return sandbox.module.exports;
}

const HS_IDS = [
  "MiniMax-M4-Highspeed",
  "minimax-m4-highspeed",
  "MiniMax-M4-highspeed",
  "minimax/MiniMax-M4-Highspeed",
  "openrouter/minimax/minimax-m4-highspeed",
  "minimax-cn/MiniMax-M4-Highspeed",
];

test("MiniMax-M4-Highspeed resolves to its own official rates offline, not MiniMax-M4", () => {
  for (const name of HS_IDS) {
    const hit = lookupPricing(name, { curated, litellm: {} });
    assert.equal(hit.hit, true, name);
    assert.deepEqual(rates(hit.value), hs, name);
    assert.deepEqual(rates(pricing.getModelPricing(name)), hs, name);
  }
  assert.deepEqual(rates(pricing.getModelPricing("MiniMax-M4")), m4);
  assert.deepEqual(rates(pricing.getModelPricing("minimax-m4")), m4);
});

test("curated fuzzy lists minimax-m4-highspeed before minimax-m4", () => {
  const idx = (m) => curated.fuzzy.findIndex((e) => e.match === m);
  assert.ok(idx("minimax-m4-highspeed") >= 0);
  assert.ok(idx("minimax-m4-highspeed") < idx("minimax-m4"));
  assert.equal(curated.fuzzy[idx("minimax-m4-highspeed")].ref, "MiniMax-M4-Highspeed");
  assert.deepEqual(rates(curated.exact["MiniMax-M4-Highspeed"]), hs);
});

test("edge functions price MiniMax-M4-Highspeed separately from MiniMax-M4", () => {
  for (const slug of EDGE_SLUGS) {
    const { MODEL_PRICING, getModelPricing } = loadEdgePricing(slug);
    assert.deepEqual(rates(MODEL_PRICING["MiniMax-M4-Highspeed"]), hs, slug);
    for (const name of HS_IDS) assert.deepEqual(rates(getModelPricing(name)), hs, `${slug} ${name}`);
    assert.deepEqual(rates(getModelPricing("MiniMax-M4")), m4, slug);
    assert.deepEqual(rates(getModelPricing("minimax-m4")), m4, slug);
  }
});

test("cloud account and public matchers price MiniMax-M4-Highspeed separately", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const w of [account, pub]) {
    for (const name of HS_IDS) assert.deepEqual(rates(w.getModelPricing(name)), hs, name);
    assert.deepEqual(rates(w.getModelPricing("MiniMax-M4")), m4);
  }
});

test("free, gateway and batch/flex MiniMax-M4-Highspeed ids stay unpriced", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const name of [
    "minimax-m4-highspeed-free",
    "cline-free/MiniMax-M4-Highspeed",
    "cline-pass/MiniMax-M4-Highspeed",
    "batch/minimax-m4-highspeed",
    "flex/minimax-m4-highspeed",
    "minimax-m4-highspeed-flex",
  ]) {
    assert.deepEqual(rates(account.getModelPricing(name)), zero, `account ${name}`);
    assert.deepEqual(rates(pub.getModelPricing(name)), zero, `public ${name}`);
    assert.deepEqual(rates(pricing.getModelPricing(name)), zero, `local ${name}`);
    for (const slug of EDGE_SLUGS) {
      assert.deepEqual(rates(loadEdgePricing(slug).getModelPricing(name)), zero, `${slug} ${name}`);
    }
  }
});

test("MiniMax-M4-Highspeed billing: cache hits at cache_read, creation at input rate", () => {
  // 1M new input + 1M cache read + 1M output = 1.6 + 0.1 + 6.2 = 7.9
  const cost = pricing.computeRowCost({
    source: "minimax-code",
    model: "MiniMax-M4-Highspeed",
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.ok(Math.abs(cost - 7.9) < 1e-9, `got ${cost}`);
  // 1M new input + 1M cache creation = 3.2
  const withWrite = pricing.computeRowCost({
    source: "minimax-code",
    model: "minimax/MiniMax-M4-Highspeed",
    input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    output_tokens: 0,
  });
  assert.ok(Math.abs(withWrite - 3.2) < 1e-9, `got ${withWrite}`);
});
