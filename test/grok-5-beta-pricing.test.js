"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const pricing = require("../src/lib/pricing");
const { lookupPricing, normalizeCursorModel } = require("../src/lib/pricing/matcher");
const curated = require("../src/lib/pricing/curated-overrides.json");

// Official xAI / Grok Build beta pricing (50% off list during beta),
// verified 2027-01-01 against:
// - https://docs.grok.com/developers/models/grok-5-beta.md
// - https://docs.grok.com/developers/pricing.md
// - https://cursor.com/docs/models-and-pricing
// Standard (<256k): $1 / $0.10 / $3 per MTok (input / cached input / output)
// Long-context 576k (>=256k): $2 / $0.20 / $6 per MTok
// No cache-write rate is published, so cache_write stays 0 like other Grok entries.
const STANDARD = { input: 1, output: 3, cache_read: 0.1, cache_write: 0 };
const LONG_576K = { input: 2, output: 6, cache_read: 0.2, cache_write: 0 };

test("grok-5-beta and grok-5-beta-576k resolve to official beta rates across aliases, display names, and effort tiers", () => {
  const stdIds = [
    "grok-5-beta",
    "xai/grok-5-beta",
    "Grok 5 Beta",
    "grok-5-beta-low",
    "grok-5-beta-medium",
    "grok-5-beta-high",
    "grok-5-beta-max",
    "grok-5-beta-thinking",
  ];
  const longIds = [
    "grok-5-beta-576k",
    "xai/grok-5-beta-576k",
    "Grok 5 Beta 576k",
    "grok-5-beta-576k-low",
    "grok-5-beta-576k-medium",
    "grok-5-beta-576k-high",
    "grok-5-beta-576k-max",
    "grok-5-beta-576k-thinking",
  ];

  for (const source of ["grok", "cursor", "zcode", undefined]) {
    for (const model of stdIds) {
      const actual = pricing.getModelPricing(model, source ? { source } : undefined);
      for (const [k, v] of Object.entries(STANDARD)) {
        assert.equal(actual[k], v, `${source || "default"} ${model}: ${k}`);
      }
    }
    for (const model of longIds) {
      const actual = pricing.getModelPricing(model, source ? { source } : undefined);
      for (const [k, v] of Object.entries(LONG_576K)) {
        assert.equal(actual[k], v, `${source || "default"} ${model}: ${k}`);
      }
    }
  }

  // Curated entries win over stale LiteLLM snapshots for both bare ids and aliases.
  for (const [model, expected] of [
    ["grok-5-beta", STANDARD],
    ["xai/grok-5-beta", STANDARD],
    ["grok-5-beta-high", STANDARD],
    ["grok-5-beta-576k", LONG_576K],
    ["xai/grok-5-beta-576k", LONG_576K],
    ["grok-5-beta-576k-high", LONG_576K],
  ]) {
    const hit = lookupPricing(model, {
      curated,
      litellm: { [model]: { input: 99, output: 99 } },
    });
    assert.equal(hit.hit, true, model);
    assert.equal(hit.value.input, expected.input, model);
    assert.equal(hit.value.output, expected.output, model);
  }
});

test("normalizeCursorModel canonicalizes Grok 5 Beta display names and effort tiers without collapsing 576k", () => {
  assert.equal(normalizeCursorModel("grok-5-beta"), "grok-5-beta");
  assert.equal(normalizeCursorModel("Grok 5 Beta"), "grok-5-beta");
  assert.equal(normalizeCursorModel("grok-5-beta-max"), "grok-5-beta");
  assert.equal(normalizeCursorModel("grok-5-beta-thinking"), "grok-5-beta");
  assert.equal(normalizeCursorModel("grok-5-beta-576k"), "grok-5-beta-576k");
  assert.equal(normalizeCursorModel("Grok 5 Beta 576k"), "grok-5-beta-576k");
  assert.equal(normalizeCursorModel("grok-5-beta-576k-high"), "grok-5-beta-576k");
  assert.equal(normalizeCursorModel("grok-5-beta-576k-max"), "grok-5-beta-576k");
});

test("grok-5-beta and grok-5-beta-576k bill input, output, and cache reads, but not cache writes", () => {
  const stdCost = pricing.computeRowCost({
    source: "grok",
    model: "grok-5-beta",
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.ok(Math.abs(stdCost - 4.1) < 1e-9, `stdCost: ${stdCost} != 4.1`);

  const longCost = pricing.computeRowCost({
    source: "grok",
    model: "grok-5-beta-576k",
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.ok(Math.abs(longCost - 8.2) < 1e-9, `longCost: ${longCost} != 8.2`);
  assert.equal(longCost, 2 * stdCost);
});

test("grok-5-beta free, unverified delivery tiers, and unpublished SKUs stay zero/unpriced", () => {
  for (const model of [
    "grok-5-beta-free",
    "grok-5-beta-free-high",
    "grok-5-beta-576k-free",
    "grok-5-beta-576k-free-thinking",
    "cline-free/grok-5-beta",
  ]) {
    for (const source of ["grok", "cursor"]) {
      const p = pricing.getModelPricing(model, { source });
      assert.equal(p.input, 0, `${source} ${model}`);
      assert.equal(p.output, 0, `${source} ${model}`);
    }
  }
  for (const model of [
    "grok-5-beta-fast",
    "grok-5-betamax",
    "grok-5-beta-576k-preview",
    "grok-5-beta-batch",
    "grok-5-beta-flex",
    "grok-5-beta-576k-batch",
    "local/grok-5-beta",
  ]) {
    const hit = lookupPricing(model, {
      curated,
      litellm: {
        "grok-5-beta": { input: 99, output: 99 },
        "grok-5-beta-576k": { input: 199, output: 199 },
      },
    });
    assert.equal(hit.hit, false, model);
  }
});
