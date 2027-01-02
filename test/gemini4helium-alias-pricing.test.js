"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { buildSync, transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");
const { lookupPricing } = require("../src/lib/pricing/matcher");
const curated = require("../src/lib/pricing/curated-overrides.json");

// Gemini4Helium is an alias of Gemini Helium and shares its official Standard
// paid-tier rates: $1.50/$7.50 per MTok input/output, $0.075 cache read.
const helium = { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 };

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

const ALIAS_PRICED = [
  "Gemini4Helium",
  "gemini4helium",
  "google/Gemini4Helium",
  "openrouter/google/gemini4helium",
  "gemini4helium-minimal",
  "gemini4helium-low",
  "gemini4helium-medium",
  "gemini4helium-high",
  "gemini4helium-xhigh",
  "gemini4helium-control",
  "gemini4helium-tiered",
  "gemini4helium-control-xhigh",
  "gemini4helium-xhigh-control",
  "gemini4helium-tiered-high",
  "google/gemini4helium-control",
  "Gemini-4-Helium",
  "gemini-4-helium",
  "gemini-4helium",
  "gemini4-helium",
  "gemini-4-helium-control",
];

const ALIAS_GUARDED = [
  "geminihelium",
  "gemini4helium-lite",
  "gemini4helium-cyber",
  "gemini4helium-batch",
  "gemini4helium-flex",
  "gemini4helium-priority",
  "gemini4helium-control-lite",
  "gemini4helium-control-control",
  "gemini4helium-tiered-control",
  "gemini4helium-control-high-control",
  "gemini4helium-free",
  "gemini4helium-control-free",
  "batch/gemini4helium",
  "flex/gemini4helium",
  "google/gemini4helium-lite",
  "cline-free/gemini4helium",
  "cline-free/Gemini4Helium",
  "cline-pass/gemini4helium-tiered",
  "gemini-4-helium-lite",
];

const rowCost = (source, model) => pricing.computeRowCost({
  source,
  model,
  input_tokens: 1_000_000,
  cached_input_tokens: 1_000_000,
  output_tokens: 1_000_000,
});

test("Gemini4Helium alias resolves locally to official Gemini Helium Standard rates", () => {
  for (const source of ["cursor", "antigravity", "opencode", "zed", undefined]) {
    const opts = source ? { source } : {};
    for (const name of ALIAS_PRICED) {
      const label = `${source || "default"} ${name}`;
      const hit = lookupPricing(name, { curated, litellm: {}, source });
      assert.equal(hit.hit, true, label);
      assert.deepEqual(rates(hit.value), helium, label);
      assert.deepEqual(rates(pricing.getModelPricing(name, opts)), helium, label);
      assert.equal(pricing.getModelPricingInfo(name, opts).status, "priced", label);
      assert.ok(Math.abs(rowCost(source || "cursor", name) - 9.075) < 1e-9, label);
    }
  }
});

test("Gemini4Helium alias keeps the gemini-helium guards for variants, free and gateway SKUs", () => {
  const liveLitellm = {
    "gemini-helium": { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 },
  };
  for (const source of ["cursor", "antigravity", "opencode"]) {
    for (const name of ALIAS_GUARDED) {
      const label = `${source} ${name}`;
      const hit = lookupPricing(name, { curated, litellm: liveLitellm, source });
      if (hit.hit) assert.equal(hit.value.input, 0, label);
      assert.equal(rowCost(source, name), 0, label);
    }
  }
  // Cline gateways resolve to the zero-cost gateway entry, same as gemini-helium.
  for (const name of ["cline-free/gemini4helium", "cline-pass/gemini4helium-tiered"]) {
    const hit = lookupPricing(name, { curated, litellm: {}, source: "cline" });
    assert.equal(hit.value.input, 0, name);
  }
});

test("Gemini4Helium alias does not change sibling Gemini 4 or gemini-helium rates", () => {
  assert.deepEqual(rates(pricing.getModelPricing("gemini-helium", { source: "cursor" })), helium);
  assert.deepEqual(rates(pricing.getModelPricing("gemini-4-hydrogen", { source: "cursor" })), helium);
  assert.deepEqual(rates(pricing.getModelPricing("gemini-4-neon", { source: "cursor" })), { input: 3, output: 15, cache_read: 0.15, cache_write: 0 });
  assert.deepEqual(rates(pricing.getModelPricing("gemini-4-carbon", { source: "cursor", at: "2026-11-30T23:59:59Z" })), { input: 2, output: 10, cache_read: 0.1, cache_write: 0 });
});

for (const slug of EDGE_SLUGS) {
  test(`${slug}: Gemini4Helium alias is priced in the cloud with the same guards`, () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../dashboard/edge-patches", `${slug}.ts`),
      "utf8",
    );
    const block = source.match(
      /const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/,
    );
    assert.ok(block, `${slug}: pricing block is present`);
    const context = vm.createContext({});
    vm.runInContext(transformSync(block[0], { loader: "ts", format: "cjs" }).code, context);

    for (const model of ALIAS_PRICED) {
      assert.deepEqual(rates(context.getModelPricing(model)), helium, `${slug} ${model}`);
    }
    for (const name of [...ALIAS_GUARDED, "gemini4helium-fast"]) {
      assert.equal(context.getModelPricing(name).input, 0, `${slug} ${name}`);
    }
  });
}

test("Cloudflare Worker account and public pricing cover the Gemini4Helium alias and its guards", () => {
  const loadWorkerModule = (fileName) => {
    const out = buildSync({
      entryPoints: [path.join(__dirname, "../cloudflare/worker/src", fileName)],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "node",
    });
    const sandbox = { module: { exports: {} }, exports: {}, console };
    vm.runInNewContext(out.outputFiles[0].text, sandbox);
    return sandbox.module.exports;
  };
  const account = loadWorkerModule("report-pricing.ts");
  const pub = loadWorkerModule("report-public-pricing.ts");
  const row = (model, source = "antigravity") => ({
    bucket: "",
    source,
    model,
    pricing_tier: "peak",
    conversations: 1,
    total_tokens: 3_000_000,
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    reasoning_output_tokens: 0,
  });

  for (const model of ALIAS_PRICED) {
    const info = account.getUsageModelPricing(model, "antigravity");
    assert.equal(info.status, "priced", `account status ${model}`);
    assert.deepEqual(rates(info), helium, `account rates ${model}`);
    assert.ok(Math.abs(account.computeRowCost(row(model)) - 9.075) < 1e-9, `account ${model}`);
    assert.ok(Math.abs(pub.publicRowCost(row(model)) - 9.075) < 1e-9, `public ${model}`);
  }
  for (const name of [...ALIAS_GUARDED, "gemini4helium-fast"]) {
    const src = name.startsWith("cline-") ? "cline" : "antigravity";
    assert.equal(account.computeRowCost(row(name, src)), 0, `account guard ${name}`);
    assert.equal(pub.publicRowCost(row(name, src)), 0, `public guard ${name}`);
  }
});
