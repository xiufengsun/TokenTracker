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

// Official Z.AI USD pay-as-you-go rates, retrieved 2026-12-19 17:10 (UTC+8):
// https://docs.z.ai/guides/overview/pricing
// https://docs.z.ai/guides/llm/glm-5.4.md (model code: glm-5.4)
// https://docs.z.ai/guides/vlm/glm-5.3-flash.md (model codes: glm-5.3-flash / glm-5.3-flashx / glm-5.3-flashx-legal)
// CN page https://docs.bigmodel.cn/cn/guide/start/pricing.md lists 8/28/2 CNY (GLM-5.4) and 2/7/0.57 CNY (GLM-5.3-FlashX & Legal).
const glm54 = { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 };
const flashX = { input: 0.37, output: 1.25, cache_read: 0.075, cache_write: 0 };
const flash = { input: 0.15, output: 0.5, cache_read: 0.03, cache_write: 0 };
const glm53 = { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 };
const glm5 = { input: 1.0, output: 3.2, cache_read: 0.2, cache_write: 0 };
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
    path.join(__dirname, "..", "dashboard", "edge-patches", slug + ".ts"),
    "utf8",
  );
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
  const src = fs.readFileSync(
    path.join(__dirname, "..", "cloudflare", "worker", "src", name),
    "utf8",
  );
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

const GLM54_IDS = ["glm-5.4", "GLM-5.4", "zai/glm-5.4", "zhipuai/glm-5.4", "openrouter/z-ai/glm-5.4"];
const FLASHX_IDS = [
  "glm-5.3-flashx",
  "GLM-5.3-FlashX",
  "zai/glm-5.3-flashx",
  "glm-5.3-flashx-legal",
  "GLM-5.3-FlashX-Legal",
  "zai/glm-5.3-flashx-legal",
];

test("GLM-5.4 and GLM-5.3-FlashX/Legal resolve to official Z.AI USD rates offline", () => {
  for (const name of GLM54_IDS) {
    const hit = lookupPricing(name, { curated, litellm: {} });
    assert.equal(hit.hit, true, name);
    assert.deepEqual(rates(hit.value), glm54, name);
    assert.deepEqual(rates(pricing.getModelPricing(name)), glm54, name);
  }
  for (const name of FLASHX_IDS) {
    const hit = lookupPricing(name, { curated, litellm: {} });
    assert.equal(hit.hit, true, name);
    assert.deepEqual(rates(hit.value), flashX, name);
    assert.deepEqual(rates(pricing.getModelPricing(name)), flashX, name);
  }
  assert.deepEqual(rates(pricing.getModelPricing("glm-5.3-flash")), flash);
  assert.deepEqual(rates(pricing.getModelPricing("glm-5.3")), glm53);
  assert.deepEqual(rates(pricing.getModelPricing("glm-5")), glm5);
});

test("curated fuzzy orders glm-5.4 and glm-5.3-flashx variants ahead of shorter prefixes", () => {
  const idx = (m) => curated.fuzzy.findIndex((e) => e.match === m);
  assert.ok(idx("glm-5.4") >= 0);
  assert.ok(idx("glm-5.4") < idx("glm-5"));
  assert.ok(idx("glm-5.3-flashx-legal") >= 0);
  assert.ok(idx("glm-5.3-flashx-legal") < idx("glm-5.3-flashx"));
  assert.ok(idx("glm-5.3-flashx") < idx("glm-5.3-flash"));
  assert.ok(idx("glm-5.3-flash") < idx("glm-5.3"));
});

test("edge functions price GLM-5.4 and GLM-5.3-FlashX/Legal separately", () => {
  for (const slug of EDGE_SLUGS) {
    const { MODEL_PRICING, getModelPricing } = loadEdgePricing(slug);
    assert.deepEqual(rates(MODEL_PRICING["glm-5.4"]), glm54, slug);
    assert.deepEqual(rates(MODEL_PRICING["glm-5.3-flashx"]), flashX, slug);
    assert.deepEqual(rates(MODEL_PRICING["glm-5.3-flashx-legal"]), flashX, slug);
    for (const name of GLM54_IDS) assert.deepEqual(rates(getModelPricing(name)), glm54, slug + " " + name);
    for (const name of FLASHX_IDS) assert.deepEqual(rates(getModelPricing(name)), flashX, slug + " " + name);
    assert.deepEqual(rates(getModelPricing("glm-5.3-flash")), flash, slug);
    assert.deepEqual(rates(getModelPricing("glm-5.3")), glm53, slug);
    assert.deepEqual(rates(getModelPricing("glm-5")), glm5, slug);
  }
});

test("cloud account and public matchers price GLM-5.4 and GLM-5.3-FlashX/Legal separately", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const w of [account, pub]) {
    for (const name of GLM54_IDS) assert.deepEqual(rates(w.getModelPricing(name)), glm54, name);
    for (const name of FLASHX_IDS) assert.deepEqual(rates(w.getModelPricing(name)), flashX, name);
    assert.deepEqual(rates(w.getModelPricing("glm-5.3-flash")), flash);
    assert.deepEqual(rates(w.getModelPricing("glm-5.3")), glm53);
    assert.deepEqual(rates(w.getModelPricing("glm-5")), glm5);
  }
});

test("free, gateway, and batch/flex GLM-5.4 and GLM-5.3-FlashX ids stay unpriced", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const name of [
    "glm-5.4-free",
    "glm-5.3-flashx-free",
    "cline-free/glm-5.4",
    "cline-pass/glm-5.4",
    "cline-free/glm-5.3-flashx",
    "cline-pass/glm-5.3-flashx-legal",
    "batch/glm-5.4",
    "flex/glm-5.3-flashx",
  ]) {
    assert.deepEqual(rates(account.getModelPricing(name)), zero, "account " + name);
    assert.deepEqual(rates(pub.getModelPricing(name)), zero, "public " + name);
    assert.deepEqual(rates(pricing.getModelPricing(name)), zero, "local " + name);
    for (const slug of EDGE_SLUGS) {
      assert.deepEqual(rates(loadEdgePricing(slug).getModelPricing(name)), zero, slug + " " + name);
    }
  }
});

test("GLM-5.4 and GLM-5.3-FlashX billing precision", () => {
  // 1M new input + 2M cache read + 0.5M output = 1.40 + 0.52 + 2.20 = 4.12
  const c54 = pricing.computeRowCost({
    source: "claude-code",
    model: "glm-5.4",
    input_tokens: 1_000_000,
    cached_input_tokens: 2_000_000,
    output_tokens: 500_000,
  });
  assert.ok(Math.abs(c54 - 4.12) < 1e-9, "expected 4.12, got " + c54);

  // 1M new input + 1M cache read + 1M output = 0.37 + 0.075 + 1.25 = 1.695
  const cfx = pricing.computeRowCost({
    source: "claude-code",
    model: "glm-5.3-flashx",
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.ok(Math.abs(cfx - 1.695) < 1e-9, "expected 1.695, got " + cfx);

  const cfxLegal = pricing.computeRowCost({
    source: "claude-code",
    model: "glm-5.3-flashx-legal",
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.ok(Math.abs(cfxLegal - 1.695) < 1e-9, "expected 1.695, got " + cfxLegal);
});
