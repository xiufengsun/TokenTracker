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

// Official StepFun USD rates, verified 2026-12-20:
// https://platform.stepfun.ai/docs/en/guides/pricing/details.md
// CN cross-reference: https://platform.stepfun.com/docs/zh/guides/pricing/details.md (¥7 / ¥0.70 / ¥20)
const step5 = { input: 1, output: 2.7, cache_read: 0.1, cache_write: 1 };
const step37Flash = { input: 0.2, output: 1.15, cache_read: 0.04, cache_write: 0.2 };
const step35Flash = { input: 0.1, output: 0.3, cache_read: 0.02, cache_write: 0.1 };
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

const STEP5_IDS = [
  "step-5",
  "Step-5",
  "stepfun/step-5",
  "openrouter/stepfun/step-5",
  "step-5-preview",
  "STEP-5-PREVIEW",
  "stepfun/step-5-preview",
  "openrouter/stepfun/step-5-preview",
];

const UNRELATED_STEP5_IDS = [
  "step-50",
  "other/footstep-5",
  "step-5-pro",
  "step-5-preview-2026-12-20",
];

test("step-5 and step-5-preview resolve to official StepFun USD rates offline", () => {
  for (const name of STEP5_IDS) {
    const hit = lookupPricing(name, { curated, litellm: {} });
    assert.equal(hit.hit, true, name);
    assert.deepEqual(rates(hit.value), step5, name);
    assert.deepEqual(rates(pricing.getModelPricing(name)), step5, name);
  }
  assert.deepEqual(rates(pricing.getModelPricing("step-3.7-flash")), step37Flash);
  assert.deepEqual(rates(pricing.getModelPricing("stepfun/step-3.7-flash")), step37Flash);
  assert.deepEqual(rates(pricing.getModelPricing("step-3.5-flash")), step35Flash);
  assert.deepEqual(rates(pricing.getModelPricing("step-3.5-flash-2603")), step35Flash);
  assert.deepEqual(rates(pricing.getModelPricing("stepfun/other")), step37Flash);
});

test("step-5 and step-5-preview stay bounded and do not use loose curated fuzzy entries", () => {
  assert.equal(curated.fuzzy.some((e) => e.match === "step-5" || e.match === "step-5-preview"), false);
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const name of UNRELATED_STEP5_IDS) {
    const hit = lookupPricing(name, { curated, litellm: {} });
    assert.equal(hit.hit, false, "local lookup " + name);
    assert.deepEqual(rates(pricing.getModelPricing(name)), zero, "local " + name);
    assert.deepEqual(rates(account.getModelPricing(name)), zero, "account " + name);
    assert.deepEqual(rates(pub.getModelPricing(name)), zero, "public " + name);
    for (const slug of EDGE_SLUGS) {
      assert.deepEqual(rates(loadEdgePricing(slug).getModelPricing(name)), zero, slug + " " + name);
    }
  }
});

test("edge functions price step-5 and step-5-preview accurately", () => {
  for (const slug of EDGE_SLUGS) {
    const { MODEL_PRICING, getModelPricing } = loadEdgePricing(slug);
    assert.deepEqual(rates(MODEL_PRICING["step-5"]), step5, slug);
    assert.deepEqual(rates(MODEL_PRICING["step-5-preview"]), step5, slug);
    for (const name of STEP5_IDS) {
      assert.deepEqual(rates(getModelPricing(name)), step5, slug + " " + name);
    }
    assert.deepEqual(rates(getModelPricing("step-3.7-flash")), step37Flash, slug);
    assert.deepEqual(rates(getModelPricing("step-3.5-flash")), step35Flash, slug);
    assert.deepEqual(rates(getModelPricing("step-3.5-flash-2603")), step35Flash, slug);
    assert.deepEqual(rates(getModelPricing("stepfun/other")), step37Flash, slug);
  }
});

test("cloud account and public matchers price step-5 and step-5-preview accurately", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const w of [account, pub]) {
    for (const name of STEP5_IDS) {
      assert.deepEqual(rates(w.getModelPricing(name)), step5, name);
    }
    assert.deepEqual(rates(w.getModelPricing("step-3.7-flash")), step37Flash);
    assert.deepEqual(rates(w.getModelPricing("step-3.5-flash")), step35Flash);
    assert.deepEqual(rates(w.getModelPricing("step-3.5-flash-2603")), step35Flash);
    assert.deepEqual(rates(w.getModelPricing("stepfun/other")), step37Flash);
  }
});

test("free, gateway, and batch/flex step-5 ids stay unpriced", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const name of [
    "step-5-free",
    "step-5-preview-free",
    "stepfun/step-5-free",
    "cline-free/step-5",
    "cline-pass/step-5-preview",
    "batch/step-5",
    "flex/step-5-preview",
  ]) {
    assert.deepEqual(rates(account.getModelPricing(name)), zero, "account " + name);
    assert.deepEqual(rates(pub.getModelPricing(name)), zero, "public " + name);
    assert.deepEqual(rates(pricing.getModelPricing(name)), zero, "local " + name);
    for (const slug of EDGE_SLUGS) {
      assert.deepEqual(rates(loadEdgePricing(slug).getModelPricing(name)), zero, slug + " " + name);
    }
  }
});

test("step-5 and step-5-preview cache read and cache write billing precision", () => {
  // 1M new input ($1.00) + 2M cache read ($0.20) + 0.5M cache write ($0.50) + 1M output ($2.70) = $4.40
  for (const model of ["step-5", "step-5-preview", "stepfun/step-5"]) {
    const cost = pricing.computeRowCost({
      source: "claude-code",
      model,
      input_tokens: 1_000_000,
      cached_input_tokens: 2_000_000,
      cache_creation_input_tokens: 500_000,
      output_tokens: 1_000_000,
    });
    assert.ok(Math.abs(cost - 4.4) < 1e-9, model + ": expected 4.4, got " + cost);
  }
});

test("step-5 and step-5-preview stay in parity under source normalizers (cursor, antigravity, claude)", () => {
  for (const source of ["cursor", "antigravity", "claude"]) {
    for (const name of ["stepfun/step-5", "openrouter/stepfun/step-5-preview"]) {
      const hit = lookupPricing(name, { curated, litellm: {}, source });
      assert.equal(hit.hit, true, source + " " + name);
      assert.deepEqual(rates(hit.value), step5, source + " " + name);
    }
    for (const blocked of ["cline-free/step-5", "cline-pass/step-5-preview"]) {
      const hit = lookupPricing(blocked, { curated, litellm: {}, source });
      assert.deepEqual(rates(hit.value || zero), zero, source + " " + blocked);
    }
  }
  const thinkingHit = lookupPricing("step-5-preview-thinking", { curated, litellm: {}, source: "cursor" });
  assert.equal(thinkingHit.hit, false, "cursor step-5-preview-thinking must not match");
});

test("step-5 boundaries hold under zed normalization, populated LiteLLM catalog, and whitespace", () => {
  const populatedLitellm = {
    "step-5": step5,
    "step-5-preview": step5,
  };
  for (const name of [...UNRELATED_STEP5_IDS, "other/step-5-preview (thinking)"]) {
    const hit = lookupPricing(name, { curated, litellm: populatedLitellm, source: "zed" });
    assert.equal(hit.hit, false, "populated litellm + zed " + name);
  }
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const padded of ["stepfun/step-5 ", "  step-5-preview  "]) {
    assert.deepEqual(rates(pricing.getModelPricing(padded)), step5, "local " + padded);
    assert.deepEqual(rates(account.getModelPricing(padded)), step5, "account " + padded);
    assert.deepEqual(rates(pub.getModelPricing(padded)), step5, "public " + padded);
    for (const slug of EDGE_SLUGS) {
      assert.deepEqual(rates(loadEdgePricing(slug).getModelPricing(padded)), step5, slug + " " + padded);
    }
  }
});

test("stepfun-qualified non-exact step-5 ids fall back to step-3.7-flash even with populated LiteLLM", () => {
  const populatedLitellm = {
    "step-5": step5,
    "step-5-preview": step5,
    "stepfun/step-5-preview": step5,
  };
  for (const source of ["zed", "claude"]) {
    const decoratedHit = lookupPricing("stepfun/step-5-preview (thinking)", {
      curated,
      litellm: populatedLitellm,
      source,
    });
    assert.equal(decoratedHit.hit, true, source);
    assert.deepEqual(rates(decoratedHit.value), step37Flash, source);
  }

  for (const name of ["stepfun/step-50", "stepfun/step-5-pro"]) {
    const hit = lookupPricing(name, { curated, litellm: populatedLitellm, source: "claude" });
    assert.equal(hit.hit, true, name);
    assert.deepEqual(rates(hit.value), step37Flash, name);
  }
  const freeHit = lookupPricing("stepfun/step-5-free", {
    curated,
    litellm: populatedLitellm,
    source: "claude",
  });
  assert.equal(freeHit.hit, false);
});
