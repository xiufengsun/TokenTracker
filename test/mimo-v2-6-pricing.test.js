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

// Official Xiaomi MiMo Overseas Real-time API USD rates, verified 2026-12-20:
// https://mimo.mi.com/docs/en-US/pricing
// CN cross-reference: https://mimo.mi.com/docs/zh-CN/pricing
// Cache Write: Limited-time Free -> 0; Batch API excluded from single-rate table.
const mimoV26Pro = { input: 0.435, output: 0.87, cache_read: 0.0036, cache_write: 0 };
const mimoV26Flash = { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0 };
const mimoV26ProUltraspeed = { input: 4.35, output: 8.7, cache_read: 0.036, cache_write: 0 };
const mimoV25Pro = { input: 1, output: 3, cache_read: 0.2, cache_write: 0 };
const mimoV25 = { input: 0.4, output: 2, cache_read: 0.08, cache_write: 0 };
const mimoV2Flash = { input: 0.1, output: 0.3, cache_read: 0.02, cache_write: 0 };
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

const CASES = [
  {
    expected: mimoV26Pro,
    ids: [
      "mimo-v2.6-pro",
      "MiMo-V2.6-Pro",
      "xiaomi/mimo-v2.6-pro",
      "openrouter/xiaomi/mimo-v2.6-pro",
    ],
  },
  {
    expected: mimoV26Flash,
    ids: [
      "mimo-v2.6-flash",
      "MIMO-V2.6-FLASH",
      "xiaomi/mimo-v2.6-flash",
      "openrouter/xiaomi/mimo-v2.6-flash",
    ],
  },
  {
    expected: mimoV26ProUltraspeed,
    ids: [
      "mimo-v2.6-pro-ultraspeed",
      "MiMo-V2.6-Pro-Ultraspeed",
      "xiaomi/mimo-v2.6-pro-ultraspeed",
      "openrouter/xiaomi/mimo-v2.6-pro-ultraspeed",
    ],
  },
];

const UNRELATED_OR_BLOCKED_IDS = [
  "mimo-v2.6",
  "mimo-v2.6-ultra",
  "mimo-v2.6-pro-2026-12-20",
  "mimo-v2.6-flash-lite",
  "other-mimo-v2.6-pro",
  "mimo-v2.6-pro-free",
  "mimo-v2.6-flash-free",
  "xiaomi/mimo-v2.6-pro:free",
  "mimo-v2.6-pro-batch",
  "batch/mimo-v2.6-pro",
  "mimo-v2.6-flash-flex",
];

test("mimo-v2.6-pro, mimo-v2.6-flash, and mimo-v2.6-pro-ultraspeed resolve to official USD rates offline", () => {
  for (const group of CASES) {
    for (const name of group.ids) {
      const hit = lookupPricing(name, { curated, litellm: {} });
      assert.equal(hit.hit, true, name);
      assert.deepEqual(rates(hit.value), group.expected, name);
      assert.deepEqual(rates(pricing.getModelPricing(name)), group.expected, name);
    }
  }
  assert.deepEqual(rates(pricing.getModelPricing("mimo-v2.5-pro")), mimoV25Pro);
  assert.deepEqual(rates(pricing.getModelPricing("mimo-v2.5")), mimoV25);
  assert.deepEqual(rates(pricing.getModelPricing("mimo-v2-pro-free")), zero);
});

test("mimo-v2.6 variants stay strictly bounded across local, worker, and edge matchers", () => {
  assert.equal(
    curated.fuzzy.some((e) => String(e.match).includes("mimo-v2.6")),
    false,
  );
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const name of UNRELATED_OR_BLOCKED_IDS) {
    const hit = lookupPricing(name, { curated, litellm: {} });
    assert.equal(hit.hit, false, "local lookup " + name);
    assert.deepEqual(rates(pricing.getModelPricing(name)), zero, "local " + name);
    assert.deepEqual(rates(account.getModelPricing(name)), zero, "account " + name);
    assert.deepEqual(rates(pub.getModelPricing(name)), zero, "public " + name);
    for (const slug of EDGE_SLUGS) {
      assert.deepEqual(rates(loadEdgePricing(slug).getModelPricing(name)), zero, slug + " " + name);
    }
  }

  // Cline gateways must remain zero-priced
  for (const gw of ["cline-free/mimo-v2.6-pro", "cline-pass/xiaomi/mimo-v2.6-flash", "cline-free/mimo-v2.6-pro-ultraspeed"]) {
    const hit = lookupPricing(gw, { curated, litellm: {}, source: "cline" });
    assert.equal(hit.hit, true, gw);
    assert.deepEqual(rates(hit.value), zero, gw);
    assert.deepEqual(rates(pricing.getModelPricing(gw, "cline")), zero, gw);
  }

  // Unsloth local/unpriced routes and Claude-decorated IDs must stay unpriced
  const unslothHit = lookupPricing("local/mimo-v2.6-pro", { curated, litellm: {}, source: "unsloth" });
  assert.equal(unslothHit.hit, false);
  const claudeDecorated = lookupPricing("xiaomi/mimo-v2.6-pro (thinking)", { curated, litellm: {}, source: "claude" });
  assert.equal(claudeDecorated.hit, false);

  // Hyphenated Cline gateway prefixes must stay zero across local, worker, and edge
  for (const gw of [
    "cline-free-xiaomi/mimo-v2.6-pro",
    "cline-pass-xiaomi/mimo-v2.6-pro-ultraspeed",
    "cline-free-xiaomi/mimo-v2.6-flash",
  ]) {
    assert.deepEqual(rates(pricing.getModelPricing(gw, "cline")), zero, "local " + gw);
    assert.deepEqual(rates(account.getModelPricing(gw, "cline")), zero, "account " + gw);
    assert.deepEqual(rates(pub.getModelPricing(gw, "cline")), zero, "public " + gw);
    for (const slug of EDGE_SLUGS) {
      assert.deepEqual(rates(loadEdgePricing(slug).getModelPricing(gw, "cline")), zero, slug + " " + gw);
    }
  }

  // Dot-restored hyphenated/decorated IDs must stay unpriced across local and cloud
  for (const [id, src] of [
    ["mimo-v2-6-pro (thinking)", "claude"],
    ["mimo-v2-6-pro-high", "cursor"],
    ["mimo-v2-6-flash (thinking)", "claude"],
    ["mimo-v2-6-pro-ultraspeed-high", "cursor"],
  ]) {
    const hit = lookupPricing(id, { curated, litellm: {}, source: src });
    assert.equal(hit.hit, false, src + " " + id);
    assert.deepEqual(rates(pricing.getModelPricing(id, src)), zero, "local " + src + " " + id);
    assert.deepEqual(rates(account.getModelPricing(id, src)), zero, "account " + src + " " + id);
    assert.deepEqual(rates(pub.getModelPricing(id, src)), zero, "public " + src + " " + id);
  }
});

test("edge functions and cloud worker account/public matchers price mimo-v2.6 accurately", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const slug of EDGE_SLUGS) {
    const { MODEL_PRICING, getModelPricing } = loadEdgePricing(slug);
    assert.deepEqual(rates(MODEL_PRICING["mimo-v2.6-pro"]), mimoV26Pro, slug);
    assert.deepEqual(rates(MODEL_PRICING["mimo-v2.6-flash"]), mimoV26Flash, slug);
    assert.deepEqual(rates(MODEL_PRICING["mimo-v2.6-pro-ultraspeed"]), mimoV26ProUltraspeed, slug);
    for (const group of CASES) {
      for (const name of group.ids) {
        assert.deepEqual(rates(getModelPricing(name)), group.expected, slug + " " + name);
      }
    }
  }
  for (const w of [account, pub]) {
    for (const group of CASES) {
      for (const name of group.ids) {
        assert.deepEqual(rates(w.getModelPricing(name)), group.expected, name);
      }
    }
    assert.deepEqual(rates(w.getModelPricing("mimo-v2.5-pro")), mimoV25Pro);
    assert.deepEqual(rates(w.getModelPricing("mimo-v2.5")), mimoV25);
    assert.deepEqual(rates(w.getModelPricing("mimo-v2-flash")), mimoV2Flash);
    assert.deepEqual(rates(w.getModelPricing("mimo-v2-pro-free")), zero);
  }
});

test("mimo-v2.6 cache read and cache write billing precision", () => {
  // Cache write is Limited-time Free ($0/M).
  // 1M new input + 2M cache read + 0.5M cache write + 1M output:
  // pro:        0.435 + 2*0.0036 + 0 + 0.87 = 1.3122
  // flash:      0.14  + 2*0.0028 + 0 + 0.28 = 0.4256
  // ultraspeed: 4.35  + 2*0.036  + 0 + 8.70 = 13.122
  const expectedByModel = [
    ["mimo-v2.6-pro", 1.3122],
    ["xiaomi/mimo-v2.6-pro", 1.3122],
    ["mimo-v2.6-flash", 0.4256],
    ["openrouter/xiaomi/mimo-v2.6-flash", 0.4256],
    ["mimo-v2.6-pro-ultraspeed", 13.122],
    ["xiaomi/mimo-v2.6-pro-ultraspeed", 13.122],
  ];
  for (const [model, expected] of expectedByModel) {
    const cost = pricing.computeRowCost({
      source: "claude-code",
      model,
      input_tokens: 1_000_000,
      cached_input_tokens: 2_000_000,
      cache_creation_input_tokens: 500_000,
      output_tokens: 1_000_000,
    });
    assert.ok(Math.abs(cost - expected) < 1e-9, model + ": expected " + expected + ", got " + cost);
  }
});

test("mimo-v2.6 stays in parity under source normalizers (cursor, antigravity, claude, zed)", () => {
  for (const source of ["cursor", "antigravity", "claude", "zed"]) {
    for (const group of CASES) {
      for (const name of group.ids) {
        const hit = lookupPricing(name, { curated, litellm: {}, source });
        assert.equal(hit.hit, true, source + " " + name);
        assert.deepEqual(rates(hit.value), group.expected, source + " " + name);
      }
    }
  }
});
