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

// Official international rates verified 2026-12-05:
// https://platform.minimax.io/docs/pricing/overview
// https://platform.minimax.io/docs/guides/text-generation
// https://platform.minimax.io/docs/api-reference/text-prompt-caching
const m4 = { input: 0.8, output: 3.1, cache_read: 0.05, cache_write: 0.8 };
const m31 = { input: 0.15, output: 0.6, cache_read: 0.015, cache_write: 0.15 };
const m3 = { input: 0.3, output: 1.2, cache_read: 0.06, cache_write: 0 };

const rates = (model) => {
  const { input, output, cache_read, cache_write } = model;
  return { input, output, cache_read, cache_write };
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

test("MiniMax-M4 and MiniMax-M3.1-Flash official rates resolve offline", () => {
  for (const [name, expected] of [
    ["MiniMax-M4", m4],
    ["minimax-m4", m4],
    ["MiniMax-M3.1-Flash", m31],
    ["minimax-m3.1-flash", m31],
  ]) {
    const hit = lookupPricing(name, { curated, litellm: {} });
    assert.equal(hit.hit, true, name);
    assert.deepEqual(rates(hit.value), expected, name);
    assert.deepEqual(rates(pricing.getModelPricing(name)), expected, name);
    assert.equal(pricing.getModelPricingInfo(name).status, "priced", name);
  }
});

test("provider-qualified MiniMax M4 / M3.1-Flash aliases keep official rates", () => {
  for (const name of [
    "openrouter/minimax/MiniMax-M4",
    "openrouter/minimax-m4",
    "minimax/MiniMax-M3.1-Flash",
    "provider:minimax/MiniMax-M3.1-Flash",
  ]) {
    const hit = lookupPricing(name, { curated, litellm: {} });
    assert.equal(hit.hit, true, name);
    const expected = name.toLowerCase().includes("m3.1") ? m31 : m4;
    assert.deepEqual(rates(hit.value), expected, name);
  }
});

test("MiniMax-M3.1-Flash does not inherit MiniMax-M3 rates", () => {
  assert.deepEqual(rates(pricing.getModelPricing("MiniMax-M3.1-Flash")), m31);
  assert.deepEqual(rates(pricing.getModelPricing("minimax-m3")), m3);
  assert.notDeepEqual(rates(pricing.getModelPricing("MiniMax-M3.1-Flash")), m3);
  assert.deepEqual(rates(pricing.getModelPricing("MiniMax-M4")), m4);
});

test("cache hit bills at cache_read; new input bills at input (official MiniMax formula)", () => {
  // Official example for MiniMax-M3.1-Flash:
  // (400×0.15 + 800×0.015 + 300×0.60) / 1e6 = $0.000252
  const costFlash = pricing.computeRowCost({
    source: "minimax-code",
    model: "MiniMax-M3.1-Flash",
    input_tokens: 400,
    cached_input_tokens: 800,
    output_tokens: 300,
  });
  assert.ok(Math.abs(costFlash - 0.000252) < 1e-12, `got ${costFlash}`);

  // MiniMax-M4: 1M new input + 1M cache read + 1M output
  // = 0.8 + 0.05 + 3.1 = 3.95
  const costM4 = pricing.computeRowCost({
    source: "minimax-code",
    model: "MiniMax-M4",
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.ok(Math.abs(costM4 - 3.95) < 1e-9, `got ${costM4}`);

  // cache_write equals input: no write premium, but separately recorded
  // creation tokens (MiniMax Code / pi-shaped usage) still bill once at the
  // standard input rate. 1M new input + 1M cache creation = $1.60.
  const withWrite = pricing.computeRowCost({
    source: "minimax-code",
    model: "MiniMax-M4",
    input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    output_tokens: 0,
  });
  assert.ok(Math.abs(withWrite - 1.6) < 1e-9, `got ${withWrite}`);
});

test("edge getModelPricing covers MiniMax-M4 and MiniMax-M3.1-Flash before minimax-m3", () => {
  for (const slug of EDGE_SLUGS) {
    const { MODEL_PRICING, getModelPricing } = loadEdgePricing(slug);
    assert.deepEqual(rates(MODEL_PRICING["MiniMax-M4"]), m4, slug);
    assert.deepEqual(rates(MODEL_PRICING["MiniMax-M3.1-Flash"]), m31, slug);
    assert.deepEqual(rates(getModelPricing("MiniMax-M4")), m4, slug);
    assert.deepEqual(rates(getModelPricing("minimax-m4")), m4, slug);
    assert.deepEqual(rates(getModelPricing("MiniMax-M3.1-Flash")), m31, slug);
    assert.deepEqual(rates(getModelPricing("minimax-m3.1-flash")), m31, slug);
    assert.deepEqual(rates(getModelPricing("minimax-m3")), m3, slug);
    // substring guard: m3.1 must not fall through to m3
    assert.notDeepEqual(rates(getModelPricing("something-minimax-m3.1-flash-x")), m3, slug);
  }
});

test("curated fuzzy lists MiniMax-M3.1-Flash before minimax-m3", () => {
  const idxs = Object.fromEntries(
    curated.fuzzy.map((e, i) => [e.match, i]).filter(([m]) => String(m).includes("minimax")),
  );
  assert.ok(idxs["minimax-m3.1-flash"] < idxs["minimax-m3"]);
  assert.ok(idxs["minimax-m4"] < idxs["minimax-m3"]);
  assert.equal(curated.fuzzy[idxs["minimax-m3.1-flash"]].ref, "MiniMax-M3.1-Flash");
  assert.equal(curated.fuzzy[idxs["minimax-m4"]].ref, "MiniMax-M4");
});

test("Droid's dashed MiniMax-M3.1-Flash id does not inherit MiniMax-M3 rates", () => {
  assert.deepEqual(rates(pricing.getModelPricing("minimax-m3-1-flash")), m31);
  assert.deepEqual(rates(pricing.getModelPricing("minimax-m3-1-flash", { source: "droid" })), m31);
  for (const slug of EDGE_SLUGS) {
    const { getModelPricing } = loadEdgePricing(slug);
    assert.deepEqual(rates(getModelPricing("minimax-m3-1-flash")), m31, slug);
    assert.notDeepEqual(rates(getModelPricing("minimax-m3-1-flash")), m3, slug);
  }
});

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

test("cloud matchers accept the dashed M3.1-Flash id and treat minimax-m4-free as unpaid", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  assert.deepEqual(rates(account.getModelPricing("minimax-m3-1-flash")), m31);
  assert.deepEqual(rates(pub.getModelPricing("minimax-m3-1-flash")), m31);
  const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  assert.deepEqual(rates(account.getModelPricing("minimax-m4-free")), zero);
  assert.deepEqual(rates(pub.getModelPricing("minimax-m4-free")), zero);
  assert.deepEqual(rates(pricing.getModelPricing("minimax-m4-free")), zero);
});
