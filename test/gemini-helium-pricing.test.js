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

// Official Standard paid-tier rates verified 2026-12-19:
// https://ai.google.dev/gemini-api/docs/pricing#gemini-helium
// https://ai.google.dev/gemini-api/docs/changelog.md
// https://ai.google.dev/gemini-api/docs/models/gemini-helium
// https://aistudio.google.com/docs/whats-new-gemini-helium
// https://cursor.com/docs/models
const helium = { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 };
const neon = { input: 3, output: 15, cache_read: 0.15, cache_write: 0 };
const hydrogen = { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 };
const carbon = { input: 2, output: 10, cache_read: 0.1, cache_write: 0 };
const argon = { input: 2, output: 10, cache_read: 0.1, cache_write: 0 };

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

test("gemini-helium official Standard rates resolve offline for published thinking levels", () => {
  for (const name of [
    "gemini-helium",
    "gemini-helium-minimal",
    "gemini-helium-low",
    "gemini-helium-medium",
    "gemini-helium-high",
    "gemini-helium-xhigh",
  ]) {
    const hit = lookupPricing(name, { curated, litellm: {}, source: "cursor" });
    assert.equal(hit.hit, true, name);
    assert.deepEqual(rates(hit.value), helium, name);
    assert.deepEqual(rates(pricing.getModelPricing(name, { source: "cursor" })), helium, name);
    assert.equal(pricing.getModelPricingInfo(name, { source: "cursor" }).status, "priced", name);
  }
});

test("provider-qualified official Helium aliases price locally at Standard rates", () => {
  for (const source of ["cursor", "antigravity", "opencode"]) {
    for (const name of [
      "google/gemini-helium",
      "google/gemini-helium-minimal",
      "google/gemini-helium-low",
      "google/gemini-helium-medium",
      "google/gemini-helium-high",
      "google/gemini-helium-xhigh",
      "openrouter/google/gemini-helium",
      "openrouter/google/gemini-helium-medium",
    ]) {
      const hit = lookupPricing(name, { curated, litellm: {}, source });
      assert.equal(hit.hit, true, `${source} ${name}`);
      assert.deepEqual(rates(hit.value), helium, `${source} ${name}`);
      assert.ok(Math.abs(pricing.computeRowCost({
        source,
        model: name,
        input_tokens: 1_000_000,
        cached_input_tokens: 1_000_000,
        output_tokens: 1_000_000,
      }) - 9.075) < 1e-9, `${source} ${name}`);
    }
  }
});

test("gemini-helium does not alter sibling Gemini 4 rates", () => {
  const actual = rates(pricing.getModelPricing("gemini-helium", { source: "cursor" }));
  assert.deepEqual(actual, helium);
  assert.notDeepEqual(actual, neon);
  assert.notDeepEqual(actual, carbon);
  assert.notDeepEqual(actual, argon);
  assert.deepEqual(rates(pricing.getModelPricing("gemini-4-neon", { source: "cursor" })), neon);
  assert.deepEqual(rates(pricing.getModelPricing("gemini-4-hydrogen", { source: "cursor" })), hydrogen);
  assert.deepEqual(rates(pricing.getModelPricing("gemini-4-carbon", { source: "cursor", at: "2026-11-30T23:59:59Z" })), carbon);
  assert.deepEqual(rates(pricing.getModelPricing("gemini-4-argon", { source: "cursor", at: "2026-11-30T23:59:59Z" })), argon);
});

test("Cline gateway namespaces and -free suffix keep official Helium ids at zero cost", () => {
  for (const name of [
    "cline-free/gemini-helium",
    "cline-pass/google/gemini-helium",
    "cline-free/gemini-helium-high",
    "cline-free/gemini-helium-control",
    "cline-pass/gemini-helium-tiered",
  ]) {
    const hit = lookupPricing(name, { curated, litellm: {}, source: "cline" });
    assert.equal(hit.hit, true, name);
    assert.equal(hit.value.input, 0, name);
    assert.equal(pricing.computeRowCost({
      source: "cline",
      model: name,
      total_cost_usd: 0,
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 1_000_000,
    }), 0, name);
  }
  for (const name of [
    "gemini-helium-free",
    "gemini-helium-control-free",
  ]) {
    const hit = lookupPricing(name, { curated, litellm: {}, source: "opencode" });
    assert.equal(hit.hit, true, name);
    assert.equal(hit.value.input, 0, name);
  }
});

test("unpublished Helium suffixes and Batch/Flex/Priority SKUs stay unpriced (even with live LiteLLM cache)", () => {
  const names = [
    "gemini-helium-lite",
    "gemini-helium-cyber",
    "gemini-helium-for-cyber",
    "gemini-helium-batch",
    "gemini-helium-flex",
    "gemini-helium-priority",
    "gemini-helium-control-lite",
    "gemini-helium-control-cyber",
    "gemini-helium-control-priority",
    "gemini-helium-tiered-lite",
    "gemini-helium-tiered-batch",
    "gemini-helium-control-foo",
    "gemini-helium-control-control",
    "gemini-helium-tiered-tiered",
    "gemini-helium-control-tiered",
    "gemini-helium-tiered-control",
    "gemini-helium-control-high-control",
    "google/gemini-helium-lite",
    "google/gemini-helium-cyber",
    "google/gemini-helium-for-cyber",
    "google/gemini-helium-batch",
    "google/gemini-helium-flex",
    "google/gemini-helium-priority",
    "google/gemini-helium-control-lite",
    "openrouter/google/gemini-helium-batch",
  ];
  const liveLitellm = {
    "gemini-helium": { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 },
  };
  for (const source of ["cursor", "antigravity"]) {
    for (const name of names) {
      const hit = lookupPricing(name, { curated, litellm: liveLitellm, source });
      assert.equal(hit.hit, false, `${source} ${name}`);
      const info = pricing.getModelPricingInfo(name, { source });
      assert.equal(info.status, "unpriced", `${source} ${name}`);
      assert.equal(pricing.computeRowCost({
        source,
        model: name,
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cached_input_tokens: 1_000_000,
      }), 0, `${source} ${name}`);
    }
  }
});

test("Antigravity -control and -tiered serving-arm variants price at Standard Gemini Helium rates", () => {
  const cases = [
    "gemini-helium-control",
    "gemini-helium-tiered",
    "gemini-helium-xhigh-control",
    "gemini-helium-control-xhigh",
    "gemini-helium-tiered-high",
    "gemini-helium-minimal",
    "google/gemini-helium-control",
    "google/gemini-helium-tiered",
  ];
  for (const source of ["antigravity", "cursor", undefined]) {
    for (const name of cases) {
      const hit = lookupPricing(name, { curated, litellm: {}, source });
      assert.equal(hit.hit, true, `${source || "default"} ${name}`);
      assert.deepEqual(rates(hit.value), helium, `${source || "default"} ${name}`);
      assert.equal(pricing.getModelPricingInfo(name, source ? { source } : {}).status, "priced", `${source || "default"} ${name}`);
    }
  }
});

test("1MTok Helium row cost matches official Standard rates at 1e-9 precision with zero cache_write", () => {
  const cost = pricing.computeRowCost({
    source: "cursor",
    model: "gemini-helium",
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.ok(Math.abs(cost - 9.075) < 1e-9, cost);
  const noCache = pricing.computeRowCost({
    source: "cursor",
    model: "gemini-helium-xhigh",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.ok(Math.abs(noCache - 9) < 1e-9, noCache);
});

for (const slug of EDGE_SLUGS) {
  test(`${slug}: official gemini-helium Standard rates are priced in the cloud`, () => {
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

    for (const model of [
      "gemini-helium",
      "gemini-helium-minimal",
      "gemini-helium-low",
      "gemini-helium-medium",
      "gemini-helium-high",
      "gemini-helium-xhigh",
      "gemini-helium-control",
      "gemini-helium-tiered",
      "gemini-helium-xhigh-control",
      "gemini-helium-control-xhigh",
      "gemini-helium-tiered-high",
      "google/gemini-helium",
      "google/gemini-helium-xhigh",
      "google/gemini-helium-control",
      "openrouter/google/gemini-helium",
    ]) {
      const actual = context.getModelPricing(model);
      assert.deepEqual(rates(actual), helium, `${slug} ${model}`);
    }

    for (const name of [
      "gemini-helium-lite",
      "gemini-helium-cyber",
      "gemini-helium-for-cyber",
      "gemini-helium-batch",
      "gemini-helium-flex",
      "gemini-helium-priority",
      "gemini-helium-fast",
      "gemini-helium-control-lite",
      "gemini-helium-control-cyber",
      "gemini-helium-control-control",
      "gemini-helium-tiered-control",
      "gemini-helium-control-high-control",
      "gemini-helium-free",
      "gemini-helium-control-free",
      "cline-free/gemini-helium",
      "cline-pass/gemini-helium-tiered",
    ]) {
      assert.equal(context.getModelPricing(name).input, 0, `${slug} ${name}`);
    }
  });
}

test("Cloudflare Worker account and public pricing cover Gemini Helium and guard unpublished variants", () => {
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

  for (const model of [
    "gemini-helium",
    "gemini-helium-minimal",
    "gemini-helium-low",
    "gemini-helium-medium",
    "gemini-helium-high",
    "gemini-helium-xhigh",
    "gemini-helium-control",
    "gemini-helium-tiered",
    "gemini-helium-control-xhigh",
    "gemini-helium-xhigh-control",
    "gemini-helium-tiered-high",
    "google/gemini-helium",
    "google/gemini-helium-control",
    "google/gemini-helium-tiered",
    "openrouter/google/gemini-helium",
  ]) {
    const info = account.getUsageModelPricing(model, "antigravity");
    assert.equal(info.status, "priced", `account status ${model}`);
    assert.deepEqual(rates(info), helium, `account rates ${model}`);
    assert.ok(
      Math.abs(account.computeRowCost(row(model)) - 9.075) < 1e-9,
      `account computeRowCost ${model}`,
    );
    assert.ok(
      Math.abs(pub.publicRowCost(row(model)) - 9.075) < 1e-9,
      `public publicRowCost ${model}`,
    );
  }

  for (const name of [
    "gemini-helium-lite",
    "gemini-helium-cyber",
    "gemini-helium-for-cyber",
    "gemini-helium-batch",
    "gemini-helium-flex",
    "gemini-helium-priority",
    "gemini-helium-fast",
    "gemini-helium-control-lite",
    "gemini-helium-control-cyber",
    "gemini-helium-control-priority",
    "gemini-helium-control-control",
    "gemini-helium-tiered-tiered",
    "gemini-helium-control-tiered",
    "gemini-helium-tiered-control",
    "gemini-helium-control-high-control",
    "gemini-helium-free",
    "gemini-helium-control-free",
    "cline-free/gemini-helium",
    "cline-free/gemini-helium-control",
    "cline-pass/gemini-helium-tiered",
  ]) {
    const src = name.startsWith("cline-") ? "cline" : "antigravity";
    assert.equal(account.computeRowCost(row(name, src)), 0, `account guard ${name}`);
    assert.equal(pub.publicRowCost(row(name, src)), 0, `public guard ${name}`);
  }
});
