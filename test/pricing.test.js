// Pricing resolver — unit tests for the LiteLLM + curated-overrides hybrid.
//
// Network is mocked via a fetchImpl injection so these tests are deterministic
// and offline-safe.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const matcher = require("../src/lib/pricing/matcher");
const fetcher = require("../src/lib/pricing/litellm-fetcher");
const pricing = require("../src/lib/pricing");
const curatedPricing = require("../src/lib/pricing/curated-overrides.json");

test("Claude 5.5 SKUs use official rates and Claude thinking is already billed in output (#762)", () => {
  pricing.resetPricingForTests();
  for (const [model, expected] of [
    ["claude-opus-5-5", 29.2], ["claude-opus-5.5", 29.2],
    ["claude-sonnet-5", 14.7], ["claude-sonnet-5-5", 14.6],
  ]) {
    const row = { source: "claude", model, input_tokens: 1e6, output_tokens: 5e5,
      cached_input_tokens: 1e6, cache_creation_input_tokens: 1e6, reasoning_output_tokens: 5e5 };
    assert.ok(Math.abs(pricing.computeRowCost(row) - expected) < 1e-9, model);
    assert.equal(pricing.computeRowCost(row), pricing.computeRowCost({ ...row, output_tokens: 1e6, reasoning_output_tokens: 0 }));
  }
  const litellm = { "claude-opus-5-5": { input: 4, output: 20 } };
  const result = matcher.lookupPricing("claude-opus-5-5", { curated: { exact: { "claude-opus-5": { input: 5, output: 25 } } }, litellm });
  assert.equal(result.source, "litellm:exact");
  assert.equal(matcher.lookupPricing("anthropic/claude-opus-5-5", { curated: { exact: { "claude-opus-5": { input: 5, output: 25 } } }, litellm: {} }).hit, false);
  assert.deepEqual(pricing.getModelPricing("k3-256k"), pricing.getModelPricing("k3"));
});

test("free-pi reasoning is a subset of output and is never billed twice", () => {
  pricing.resetPricingForTests();
  const row = { source: "free-pi", model: "claude-sonnet-5", input_tokens: 0,
    output_tokens: 60, reasoning_output_tokens: 20 };
  assert.equal(
    pricing.computeRowCost(row),
    pricing.computeRowCost({ ...row, reasoning_output_tokens: 0 }),
  );
  assert.ok(pricing.computeRowCost(row) > 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers

function tmpCachePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pricing-"));
  return path.join(dir, "pricing.json");
}

function makeFetchImpl(payload, { delayMs = 0, fail = false } = {}) {
  return async () => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (fail) throw new Error("simulated network failure");
    return payload;
  };
}

// Sample LiteLLM-shape data covering the cases tests will assert on.
const FIXTURE_LITELLM = {
  "claude-sonnet-4-6": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 1.5e-5,
    cache_read_input_token_cost: 3e-7,
    cache_creation_input_token_cost: 3.75e-6,
  },
  "claude-opus-4-6": {
    input_cost_per_token: 5e-6,
    output_cost_per_token: 2.5e-5,
    cache_read_input_token_cost: 5e-7,
    cache_creation_input_token_cost: 6.25e-6,
  },
  "claude-haiku-4-5-20251001": {
    input_cost_per_token: 1e-6,
    output_cost_per_token: 5e-6,
    cache_read_input_token_cost: 1e-7,
    cache_creation_input_token_cost: 1.25e-6,
  },
  "gpt-5.4": {
    input_cost_per_token: 2.5e-6,
    output_cost_per_token: 1.5e-5,
    cache_read_input_token_cost: 2.5e-7,
  },
  "gpt-5-codex": {
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 1e-5,
    cache_read_input_token_cost: 1.25e-7,
  },
  "gpt-4o": {
    input_cost_per_token: 2.5e-6,
    output_cost_per_token: 1e-5,
  },
  "gemini-2.5-pro": {
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 1e-5,
    cache_read_input_token_cost: 1.25e-7,
  },
  // Make sure the seed includes an entry CURATED also defines, so we can
  // assert CURATED wins.
  "kiro-cli-agent": {
    input_cost_per_token: 999e-6,
    output_cost_per_token: 999e-6,
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// matcher.js — pure logic, no I/O

test("matcher: lookupPricing returns CURATED.exact match before LiteLLM", () => {
  const curated = {
    exact: { foo: { input: 1, output: 2 } },
    alias: {},
    fuzzy: [],
  };
  const litellm = { foo: { input: 999, output: 999 } };
  const r = matcher.lookupPricing("foo", { curated, litellm });
  assert.equal(r.hit, true);
  assert.equal(r.source, "curated:exact");
  assert.equal(r.value.input, 1);
});

test("matcher: lookupPricing falls back to LiteLLM exact when CURATED has no entry", () => {
  const curated = { exact: {}, alias: {}, fuzzy: [] };
  const litellm = { "gpt-5.4": { input: 2.5, output: 15 } };
  const r = matcher.lookupPricing("gpt-5.4", { curated, litellm });
  assert.equal(r.hit, true);
  assert.equal(r.source, "litellm:exact");
});

test("matcher: lookupPricing handles CURATED alias (literal mapping)", () => {
  const curated = {
    exact: { "composer-1": { input: 1.25, output: 10 } },
    alias: { auto: "composer-1" },
    fuzzy: [],
  };
  const r = matcher.lookupPricing("auto", { curated, litellm: {} });
  assert.equal(r.hit, true);
  assert.equal(r.source, "curated:alias");
  assert.equal(r.value.input, 1.25);
});

test("matcher: lookupPricing handles CURATED fuzzy substring (kiro-future-xyz → kiro-cli-agent)", () => {
  const curated = {
    exact: { "kiro-cli-agent": { input: 3, output: 15 } },
    alias: {},
    fuzzy: [{ match: "kiro", ref: "kiro-cli-agent" }],
  };
  const r = matcher.lookupPricing("kiro-future-xyz", { curated, litellm: {} });
  assert.equal(r.hit, true);
  assert.equal(r.source, "curated:fuzzy");
});

test("matcher: GPT-5.6 codex tiers resolve to their real curated rates (not the gpt-5 fallback)", () => {
  const curated = require("../src/lib/pricing/curated-overrides.json");
  // LiteLLM has no gpt-5.6 yet; simulate that so curated must win.
  const litellm = { "gpt-5": { input: 1.25, output: 10, cache_read: 0.125 } };
  const cases = [
    ["gpt-5.6-sol", 4, 20, "curated:exact"],
    ["gpt-5.6-terra", 2, 12, "curated:exact"],
    ["gpt-5.6-luna", 0.2, 1.2, "curated:exact"],
    // reasoning-effort variants codex appends must still land on the right tier
    ["gpt-5.6-sol-high", 4, 20, null],
    ["gpt-5.6-solhigh", 4, 20, "curated:fuzzy"],
    ["gpt-5.6-terrahigh", 2, 12, "curated:fuzzy"],
    // The public bare alias resolves to Sol, never the older gpt-5 entry.
    ["gpt-5.6", 4, 20, "curated:fuzzy"],
  ];
  for (const [model, input, output, source] of cases) {
    const r = matcher.lookupPricing(model, { curated, litellm, source: "codex" });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.value.input, input, `${model} input`);
    assert.equal(r.value.output, output, `${model} output`);
    if (source) assert.equal(r.source, source, `${model} source`);
  }
});

test("matcher: Kimi K3 aliases resolve to curated k3 rates (not the kimi-k2.5 fallback)", () => {
  const curated = require("../src/lib/pricing/curated-overrides.json");
  // LiteLLM has no k3 yet; simulate that so curated must win.
  const litellm = {};
  const cases = [
    // Kimi Code records the bare alias "k3" (modelAlias "kimi-code/k3")
    ["k3", 3, 15, "curated:exact"],
    ["kimi-k3", 3, 15, "curated:exact"],
    // suffixed variants still land on k3, never the generic "kimi" → k2.5 fuzzy
    ["kimi-k3-thinking", 3, 15, "curated:fuzzy"],
  ];
  for (const [model, input, output, source] of cases) {
    const r = matcher.lookupPricing(model, { curated, litellm, source: "kimi" });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.value.input, input, `${model} input`);
    assert.equal(r.value.output, output, `${model} output`);
    assert.equal(r.value.cache_read, 0.3, `${model} cache_read`);
    if (source) assert.equal(r.source, source, `${model} source`);
  }
});

test("matcher: Kimi K3.1 Pro / Highspeed resolve to official rates (not kimi-k3 fuzzy)", () => {
  const curated = require("../src/lib/pricing/curated-overrides.json");
  const litellm = {};
  const pro = [
    "kimi-k3.1-pro",
    "KIMI-K3.1-PRO",
    "k3.1-pro",
    "k3.1pro",
    "moonshot/kimi-k3.1-pro",
    "openrouter/moonshotai/kimi-k3.1-pro",
  ];
  const highspeed = [
    "kimi-k3.1-pro-highspeed",
    "k3.1-pro-highspeed",
    "k3.1pro-highspeed",
    "moonshot/kimi-k3.1-pro-highspeed",
  ];
  for (const model of pro) {
    const r = matcher.lookupPricing(model, { curated, litellm, source: "kimi" });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.value.input, 2, `${model} input`);
    assert.equal(r.value.output, 10, `${model} output`);
    assert.equal(r.value.cache_read, 0.2, `${model} cache_read`);
    assert.equal(r.value.cache_write, 2, `${model} cache_write`);
    assert.notEqual(r.value.input, 3, `${model} must not inherit kimi-k3 $3 input`);
  }
  for (const model of highspeed) {
    const r = matcher.lookupPricing(model, { curated, litellm, source: "kimi" });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.value.input, 4, `${model} input`);
    assert.equal(r.value.output, 20, `${model} output`);
    assert.equal(r.value.cache_read, 0.2, `${model} cache_read`);
    assert.equal(r.value.cache_write, 4, `${model} cache_write`);
  }
  // Regression: plain k3 still at k3 rates
  const k3 = matcher.lookupPricing("kimi-k3", { curated, litellm });
  assert.equal(k3.value.input, 3);
  assert.equal(k3.value.output, 15);
});

test("index: Kimi K3.1 Pro and gemini-4-argon priced via public API", () => {
  const pricing = require("../src/lib/pricing");
  const pro = pricing.getModelPricingInfo("kimi-k3.1-pro");
  assert.equal(pro.status, "priced");
  assert.equal(pro.input, 2);
  assert.equal(pro.output, 10);
  const hs = pricing.getModelPricingInfo("kimi-k3.1-pro-highspeed");
  assert.equal(hs.status, "priced");
  assert.equal(hs.input, 4);
  assert.equal(hs.output, 20);
  // Gemini 4 Argon already curated at Google introductory list rate
  const argon = pricing.getModelPricingInfo("gemini-4-argon", { at: "2026-11-30T23:59:59Z" });
  assert.equal(argon.status, "priced");
  assert.equal(argon.input, 2);
  assert.equal(argon.output, 10);
  assert.equal(argon.cache_read, 0.1);
});

test("index: Antigravity gemini-4-argon backend variants inherit the published Argon rate (#1072)", () => {
  const pricing = require("../src/lib/pricing");
  const expected = { input: 2, output: 10, cache_read: 0.1 };
  // Backend telemetry suffixes (-b, -trial) and the dotted spelling are the
  // same Gemini 4 Argon public list rate already curated on the base id.
  // Do not invent a new SKU; match Cloud Edge's substring matcher.
  for (const model of ["gemini-4-argon-b", "gemini-4-argon-trial", "gemini-4.argon-b"]) {
    for (const source of [undefined, "antigravity", "cursor"]) {
      const info = pricing.getModelPricingInfo(model, source ? { source, at: "2026-11-30T23:59:59Z" } : { at: "2026-11-30T23:59:59Z" });
      assert.equal(info.status, "priced", `${model} ${source || "no-source"}`);
      assert.equal(info.input, expected.input, `${model} input`);
      assert.equal(info.output, expected.output, `${model} output`);
      assert.equal(info.cache_read, expected.cache_read, `${model} cache_read`);
    }
  }
  const base = pricing.getModelPricingInfo("gemini-4-argon", { source: "antigravity", at: "2026-11-30T23:59:59Z" });
  assert.equal(base.status, "priced");
  assert.equal(base.input, 2);
});

test("index: Antigravity Gemini 3.6/3.7/3.8 Flash use published Standard promo rates (#1063)", () => {
  const pricing = require("../src/lib/pricing");
  const flash25 = { input: 0.3, output: 2.5, cache_read: 0.03 };
  for (const model of ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"]) {
    const info = pricing.getModelPricingInfo(model, { source: "antigravity", at: "2026-12-31T00:00:00Z" });
    assert.equal(info.status, "priced", model);
    assert.equal(info.input, 0.75, model);
    assert.equal(info.output, 3.75, model);
    assert.equal(info.cache_read, 0.075, model);
    assert.notDeepEqual(
      { input: info.input, output: info.output, cache_read: info.cache_read },
      flash25,
      `${model} must not inherit gemini-2.5-flash rates`,
    );
  }
  const named = pricing.getModelPricingInfo("Gemini 3.8 Flash", { source: "antigravity", at: "2026-12-31T00:00:00Z" });
  assert.equal(named.status, "priced");
  assert.equal(named.input, 0.75);
  assert.equal(named.output, 3.75);
  assert.equal(named.cache_read, 0.075);

  const flash35 = pricing.getModelPricingInfo("gemini-3.5-flash", { source: "antigravity", at: "2026-12-31T00:00:00Z" });
  assert.equal(flash35.status, "priced");
  assert.equal(flash35.source, "curated:exact");
  assert.equal(flash35.input, 1.5);
  assert.equal(flash35.output, 9);
  assert.equal(flash35.cache_read, 0.15);

  // No independent official rate for the -n suffix; leave it unaliased rather
  // than inventing a number or silently inheriting another SKU.
  const suffixN = pricing.getModelPricingInfo("gemini-3.8-flash-n", { source: "antigravity", at: "2026-12-31T00:00:00Z" });
  assert.equal(suffixN.status, "unpriced");
  assert.equal(suffixN.input, 0);
  assert.equal(suffixN.output, 0);
  const effort = pricing.getModelPricingInfo("gemini-3.8-flash-high", { source: "antigravity", at: "2026-12-31T00:00:00Z" });
  assert.equal(effort.status, "priced");
  assert.equal(effort.input, 0.75);
  for (const variant of [
    "gemini-3.8-flash-control",
    "gemini-3.7-flash-control",
    "gemini-3.6-flash-control",
    "gemini-3.7-flash-tiered",
    "gemini-3.7-flash-tiered-high",
    "gemini-3.8-flash-minimal",
  ]) {
    const info = pricing.getModelPricingInfo(variant, { source: "antigravity", at: "2026-12-31T00:00:00Z" });
    assert.equal(info.status, "priced", variant);
    assert.equal(info.input, 0.75, variant);
    assert.equal(info.output, 3.75, variant);
    assert.equal(info.cache_read, 0.075, variant);
  }
  // Cline gateway namespaces bill at zero even when the Flash suffix is
  // otherwise unpriced (e.g. -n), while ordinary gemini-3.8-flash-n stays unpriced.
  for (const gatewayId of [
    "cline-free/gemini-3.8-flash-n",
    "cline-pass/gemini-3.8-flash-n",
    "cline-free/gemini-3.8-flash-control",
    "cline-pass/google/gemini-3.7-flash-lite",
  ]) {
    const info = pricing.getModelPricingInfo(gatewayId, { source: "cline" });
    assert.equal(info.status, "free", gatewayId);
    assert.equal(info.source, "curated:cline-gateway", gatewayId);
    assert.equal(info.input, 0, gatewayId);
    assert.equal(info.output, 0, gatewayId);
  }
});

test("matcher: lookupPricing fuzzy match restores `digit-digit` to `digit.digit` (droid GLM parity)", () => {
  // Droid dash-normalizes upstream `GLM-5.1` to `glm-5-1`, but curated keys
  // are dot-delimited. The matcher must retry a dot-restored variant of the
  // input so dash-form inputs still resolve to the dot-form curated entry.
  const curated = {
    exact: { "glm-5.1": { input: 1.4, output: 4.4, cache_read: 0.26 } },
    alias: {},
    fuzzy: [{ match: "glm-5.1", ref: "glm-5.1" }],
  };
  const r = matcher.lookupPricing("glm-5-1-0", { curated, litellm: {} });
  assert.equal(r.hit, true, "expected dot-form fuzzy fallback to hit");
  assert.equal(r.source, "curated:exact-dot");
  assert.equal(r.value.input, 1.4);
});

test("matcher: GLM-5.3 and GLM-5.3-Flash resolve to their own curated rates (not the glm-5 fallback)", () => {
  const curated = require("../src/lib/pricing/curated-overrides.json");
  // LiteLLM keys the GLM-5.3 family only under provider prefixes
  // (`zai/glm-5.3`, `zai/glm-5.3-flash`), so bare queue names must resolve
  // via curated. Before these exact entries existed both ids fell through to
  // the "glm-5" fuzzy needle, billing the flash SKU at $1.0/$3.2 per MTok —
  // 6.7x its real rate.
  const litellm = {};
  const cases = [
    // flagship 5.3 keeps the 5.2 list rate (LiteLLM `zai/glm-5.3`)
    ["glm-5.3", 1.4, 4.4, 0.26, "curated:exact"],
    // flash SKU mirrors LiteLLM `zai/glm-5.3-flash`
    ["glm-5.3-flash", 0.15, 0.5, 0.03, "curated:exact"],
    // cased / suffixed variants land on the flash entry via fuzzy
    ["GLM-5.3-Flash", 0.15, 0.5, 0.03, "curated:fuzzy"],
    ["glm-5.3-flash-thinking", 0.15, 0.5, 0.03, "curated:fuzzy"],
    // droid dash-forms restore the dot and hit exact-dot
    ["glm-5-3-flash", 0.15, 0.5, 0.03, "curated:exact-dot"],
    ["glm-5-3", 1.4, 4.4, 0.26, "curated:exact-dot"],
  ];
  for (const [model, input, output, cache_read, source] of cases) {
    const r = matcher.lookupPricing(model, { curated, litellm });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.value.input, input, `${model} input`);
    assert.equal(r.value.output, output, `${model} output`);
    assert.equal(r.value.cache_read, cache_read, `${model} cache_read`);
    if (source) assert.equal(r.source, source, `${model} source`);
  }
});

test("matcher: lookupPricing strips a LiteLLM provider prefix for bare queue models", () => {
  // Queue rows store bare model names; LiteLLM keys are provider-qualified.
  const curated = { exact: {}, alias: {}, fuzzy: [] };
  const litellm = { "openrouter/xiaomi/mimo-v2.5-pro": { input: 1, output: 3, cache_read: 0.2 } };
  const r = matcher.lookupPricing("mimo-v2.5-pro", { curated, litellm });
  assert.equal(r.hit, true);
  assert.equal(r.source, "litellm:prefix-strip");
  assert.equal(r.value.input, 1);
});

test("matcher: conflicting provider aliases stay unpriced independent of ordering", () => {
  const entries = { "zprovider/ambiguous-model": { input: 1 }, "aprovider/ambiguous-model": { input: 2 } };
  for (const litellm of [entries, Object.fromEntries(Object.entries(entries).reverse())]) {
    const result = matcher.lookupPricing("ambiguous-model", { curated: { exact: {}, alias: {}, fuzzy: [] }, litellm });
    assert.equal(result.hit, false);
    assert.equal(result.source, "ambiguous");
  }
});

test("matcher: CURATED alias beats a LiteLLM provider-prefixed bare collision (auto → composer-1)", () => {
  // Regression: a `*/auto` LiteLLM entry must NOT hijack Cursor's "auto".
  // Alias (step 3) runs before prefix-strip (step 5b), so "auto" stays composer-1.
  const curated = {
    exact: { "composer-1": { input: 1.25, output: 10 } },
    alias: { auto: "composer-1" },
    fuzzy: [],
  };
  const litellm = { "openrouter/openrouter/auto": { input: 0, output: 0 } };
  const r = matcher.lookupPricing("auto", { curated, litellm });
  assert.equal(r.source, "curated:alias");
  assert.equal(r.value.input, 1.25);
});

test("matcher: LiteLLM exact beats prefix-strip when a canonical bare key exists", () => {
  const curated = { exact: {}, alias: {}, fuzzy: [] };
  const litellm = {
    "gpt-4": { input: 30, output: 60 },
    "azure/gpt-4": { input: 10, output: 30 },
  };
  const r = matcher.lookupPricing("gpt-4", { curated, litellm });
  assert.equal(r.source, "litellm:exact");
  assert.equal(r.value.input, 30, "canonical bare key wins over a provider-prefixed one");
});

test("matcher: lookupPricing dot-form fallback covers exact-only Droid model ids", () => {
  const curated = {
    exact: { "MiniMax-M2.1": { input: 0.5, output: 3, cache_read: 0.05 } },
    alias: {},
    fuzzy: [],
  };
  const r = matcher.lookupPricing("minimax-m2-1-0", { curated, litellm: {} });
  assert.equal(r.hit, true, "expected dot-form exact fallback to hit");
  assert.equal(r.source, "curated:exact-dot");
  assert.equal(r.value.output, 3);
});

test("matcher: lookupPricing dot-form fallback covers LiteLLM exact ids", () => {
  const r = matcher.lookupPricing("vendor-model-2-1", {
    curated: { exact: {}, alias: {}, fuzzy: [] },
    litellm: { "vendor-model-2.1": { input: 0.2, output: 0.8 } },
  });
  assert.equal(r.hit, true);
  assert.equal(r.source, "litellm:exact-dot");
  assert.equal(r.value.input, 0.2);
});

test("matcher: lookupPricing dot-form fallback does NOT corrupt models without digit-digit pairs", () => {
  // Regression: ensure `claude-3-7-sonnet` doesn't accidentally land on a
  // hypothetical `claude-3.7-sonnet` fuzzy entry if one ever exists. The
  // regex is digit-dash-digit only; the original lookup must run first.
  const curated = {
    exact: { "claude-3-7-sonnet": { input: 3, output: 15 } },
    alias: {},
    fuzzy: [],
  };
  const r = matcher.lookupPricing("claude-3-7-sonnet", {
    curated,
    litellm: {},
  });
  assert.equal(r.hit, true);
  assert.equal(r.source, "curated:exact");
});

test("matcher: lookupPricing strips reasoning effort suffix to find LiteLLM base model", () => {
  const litellm = { "gpt-5-codex": { input: 1.25, output: 10 } };
  const r = matcher.lookupPricing("gpt-5-codex-high-fast", {
    curated: { exact: {}, alias: {}, fuzzy: [] },
    litellm,
  });
  assert.equal(r.hit, true);
  assert.equal(r.source, "litellm:strip");
  assert.equal(r.value.input, 1.25);
});

test("matcher: lookupPricing reverse-substring picks longest matching key", () => {
  const litellm = {
    "gpt-5": { input: 1, output: 1 },
    "gpt-5-codex": { input: 2, output: 2 },
  };
  const r = matcher.lookupPricing("gpt-5-codex-experimental", {
    curated: { exact: {}, alias: {}, fuzzy: [] },
    litellm,
  });
  assert.equal(r.hit, true);
  // Longest match wins — gpt-5-codex over gpt-5.
  assert.equal(r.source, "litellm:fuzzy");
  assert.equal(r.value.input, 2);
});

test("matcher: lookupPricing returns miss for completely unknown model", () => {
  const r = matcher.lookupPricing("totally-unknown-xyz-2099", {
    curated: { exact: {}, alias: {}, fuzzy: [] },
    litellm: { "gpt-5": { input: 1 } },
  });
  assert.equal(r.hit, false);
});

test("matcher: Antigravity model aliases only apply to Antigravity source", () => {
  const litellm = { "gpt-4o": { input: 999, output: 999 } };
  const curated = {
    exact: { "antigravity-gpt-oss-120b": { input: 2.5, output: 10 } },
    alias: {},
    fuzzy: [],
  };
  const generic = matcher.lookupPricing("gpt-oss-120b", {
    curated,
    litellm,
    source: "openrouter",
  });
  assert.equal(generic.hit, false);

  const antigravity = matcher.lookupPricing("gpt-oss-120b", {
    curated,
    litellm,
    source: "antigravity",
  });
  assert.equal(antigravity.hit, true);
  assert.equal(antigravity.source, "curated:exact");
  assert.equal(antigravity.value.input, 2.5);
});

test("matcher: Antigravity model normalization covers families without gpt-4o fallback", () => {
  assert.equal(matcher.normalizeAntigravityModel("Gemini 3.5 Pro"), "gemini-2.5-pro");
  assert.equal(matcher.normalizeAntigravityModel("Gemini 3.5 Flash"), "gemini-3.5-flash");
  assert.equal(matcher.normalizeAntigravityModel("Claude Haiku 4.6"), "claude-haiku-4-6");
  assert.equal(
    matcher.normalizeAntigravityModel("gpt-oss-120b"),
    "antigravity-gpt-oss-120b",
  );
  assert.notEqual(matcher.normalizeAntigravityModel("gpt-oss-20b"), "gpt-4o");
});

test("matcher: Antigravity Gemini 3.x Flash keeps published names and rates (#1063)", () => {
  assert.equal(matcher.normalizeAntigravityModel("gemini-3.8-flash"), "gemini-3.8-flash");
  assert.equal(matcher.normalizeAntigravityModel("Gemini 3.8 Flash"), "gemini-3.8-flash");
  assert.equal(matcher.normalizeAntigravityModel("gemini-3.7-flash"), "gemini-3.7-flash");
  assert.equal(matcher.normalizeAntigravityModel("gemini-3.6-flash"), "gemini-3.6-flash");
  assert.equal(matcher.normalizeAntigravityModel("gemini-3.5-flash"), "gemini-3.5-flash");
  // No independent official SKU was published for the -n suffix; do not invent
  // a dedicated rate or a special alias. The raw normalized id is preserved.
  assert.equal(matcher.normalizeAntigravityModel("gemini-3.8-flash-n"), "gemini-3.8-flash-n");
  // Effort level `minimal` strips cleanly like low/medium/high/xhigh.
  assert.equal(matcher.normalizeAntigravityModel("gemini-4-hydrogen-minimal"), "gemini-4-hydrogen");
  assert.equal(matcher.normalizeAntigravityModel("gemini-4-carbon-minimal"), "gemini-4-carbon");
  assert.equal(matcher.normalizeAntigravityModel("gemini-4-neon-minimal"), "gemini-4-neon");
  // -free suffix must survive normalization so the free-suffix guard runs.
  assert.equal(matcher.normalizeAntigravityModel("gpt-oss-120b-free"), "gpt-oss-120b-free");
  assert.equal(matcher.normalizeAntigravityModel("gemini-gpt-oss-120b-free"), "gpt-oss-120b-free");
  // Confirmed Claude / gpt-oss aliases are unchanged.
  assert.equal(matcher.normalizeAntigravityModel("Gemini 3.5 Pro"), "gemini-2.5-pro");
});

test("matcher: Zed model normalization maps display names + ids to pricing keys", () => {
  // Display names with "(Preview)" / spaces.
  assert.equal(matcher.normalizeZedModel("Claude Sonnet 4"), "claude-sonnet-4");
  assert.equal(matcher.normalizeZedModel("GPT-5 (Preview)"), "gpt-5");
  assert.equal(matcher.normalizeZedModel("Gemini 3 Pro (Preview)"), "gemini-3-pro");
  // "fast" must NOT be stripped (it is part of grok-code-fast-1).
  assert.equal(matcher.normalizeZedModel("Grok Code Fast 1 (Preview)"), "grok-code-fast-1");
  // Claude minors hyphenate; GPT minors keep the dot.
  assert.equal(matcher.normalizeZedModel("Claude Opus 4.5"), "claude-opus-4-5");
  assert.equal(matcher.normalizeZedModel("claude-opus-4.8"), "claude-opus-4-8");
  assert.equal(matcher.normalizeZedModel("GPT-5.2"), "gpt-5.2");
  assert.equal(matcher.normalizeZedModel("gpt-5.5"), "gpt-5.5");
  // Slash-style ids pass through.
  assert.equal(matcher.normalizeZedModel("openai/gpt-oss-20b"), "openai/gpt-oss-20b");
});

test("matcher: Claude normalization maps dotted display names to curated keys", () => {
  assert.equal(matcher.normalizeClaudeModel("Claude Opus 4.8"), "claude-opus-4-8");
  assert.equal(matcher.normalizeClaudeModel("claude-opus-4.8"), "claude-opus-4-8");
  assert.equal(matcher.normalizeClaudeModel("claude-opus-4.8-20260601"), "claude-opus-4-8-20260601");
  assert.equal(matcher.normalizeClaudeModel("opus-4-6"), "claude-opus-4-6");
  assert.equal(matcher.normalizeClaudeModel("opus-4.6"), "claude-opus-4-6");
  assert.equal(matcher.normalizeClaudeModel("opus8[1m]"), "opus8-1m");
  assert.equal(matcher.normalizeClaudeModel("4.6"), "4.6");
});

test("matcher: Claude normalization handles relay/gateway ids (#212)", () => {
  // Provider path prefix is stripped; standard OpenRouter order is preserved.
  assert.equal(matcher.normalizeClaudeModel("anthropic/claude-opus-4.6"), "claude-opus-4-6");
  assert.equal(
    matcher.normalizeClaudeModel("openrouter/anthropic/claude-opus-4.6"),
    "claude-opus-4-6",
  );
  // Inverted tier/version order from relays (the #212 model name), with date.
  assert.equal(
    matcher.normalizeClaudeModel("anthropic/claude-4.6-opus-20260205"),
    "claude-opus-4-6-20260205",
  );
  assert.equal(matcher.normalizeClaudeModel("claude-4-6-opus"), "claude-opus-4-6");
  assert.equal(matcher.normalizeClaudeModel("anthropic/claude-4.6-sonnet"), "claude-sonnet-4-6");
  // Claude 3.x is genuinely version-first and must NOT be reordered.
  assert.equal(
    matcher.normalizeClaudeModel("claude-3-5-sonnet-20241022"),
    "claude-3-5-sonnet-20241022",
  );
  assert.equal(matcher.normalizeClaudeModel("claude-3-7-sonnet"), "claude-3-7-sonnet");
  assert.equal(matcher.normalizeClaudeModel("claude-3-opus-20240229"), "claude-3-opus-20240229");
  // Fable joins the hyphenation so claude-fable-5.2 reaches the curated key.
  // The -latest alias is left untouched: it is not pinned to a version.
  assert.equal(matcher.normalizeClaudeModel("claude-fable-5.2"), "claude-fable-5-2");
  assert.equal(
    matcher.normalizeClaudeModel("openrouter/anthropic/claude-fable-5.2"),
    "claude-fable-5-2",
  );
  assert.equal(
    matcher.normalizeClaudeModel("anthropic/claude-fable-5.2-20261109"),
    "claude-fable-5-2-20261109",
  );
  assert.equal(matcher.normalizeClaudeModel("claude-fable-5.2-fast"), "claude-fable-5-2-fast");
  assert.equal(matcher.normalizeClaudeModel("vertex_ai/claude-fable-latest"), "claude-fable-latest");
});

test("matcher: Cursor normalization preserves Grok Fast and canonicalizes Claude aliases", () => {
  assert.equal(
    matcher.normalizeCursorModel("composer-2-fast"),
    "composer-2-fast",
  );
  assert.equal(
    matcher.normalizeCursorModel("claude-opus-5-fast"),
    "claude-opus-5-fast",
  );
  assert.equal(
    matcher.normalizeCursorModel("cursor-grok-4.5-high-fast"),
    "cursor-grok-4.5-fast",
  );
  assert.equal(
    matcher.normalizeCursorModel("cursor-grok-4.5-high"),
    "cursor-grok-4.5",
  );
  assert.equal(
    matcher.normalizeCursorModel("grok-4.7-high-fast"),
    "cursor-grok-4.7-fast",
  );
  assert.equal(
    matcher.normalizeCursorModel("grok-4.6-medium"),
    "cursor-grok-4.6",
  );
  assert.equal(
    matcher.normalizeCursorModel("gemini-4-argon-high"),
    "gemini-4-argon",
  );
  assert.equal(
    matcher.normalizeCursorModel("claude-4.6-opus-medium-thinking"),
    "claude-opus-4-6",
  );
  assert.equal(
    matcher.normalizeCursorModel("claude-4.5-haiku-thinking"),
    "claude-haiku-4-5",
  );
});

test("matcher: Zed normalization only applies to the zed source", () => {
  const litellm = { "claude-opus-4-8": { input: 5, output: 25 } };
  const curated = { exact: {}, alias: {}, fuzzy: [] };
  // Under source=zed the display/dotted name resolves via normalization.
  const zed = matcher.lookupPricing("Claude Opus 4.8 (Preview)", { curated, litellm, source: "zed" });
  assert.equal(zed.hit, true);
  assert.equal(zed.value.input, 5);
  // Other sources do not get the Zed normalization (dotted name won't match).
  const other = matcher.lookupPricing("Claude Opus 4.8 (Preview)", { curated, litellm, source: "openrouter" });
  assert.equal(other.hit, false);
});

test("matcher: convertLitellmEntry rounds away float drift (1e-7 * 1e6 must be 0.1)", () => {
  const out = matcher.convertLitellmEntry({
    input_cost_per_token: 1e-6,
    cache_read_input_token_cost: 1e-7,
  });
  assert.equal(out.input, 1);
  assert.equal(out.cache_read, 0.1, "0.09999... must round to 0.1");
});

test("matcher: buildLitellmPerMillionMap skips _meta and entries without cost fields", () => {
  const map = matcher.buildLitellmPerMillionMap({
    _meta: { source: "x", cached_at: "now" },
    "gpt-5": { input_cost_per_token: 1.25e-6, output_cost_per_token: 1e-5 },
    "info-only": { mode: "chat", max_tokens: 100 },
  });
  assert.deepEqual(Object.keys(map), ["gpt-5"]);
});

// ─────────────────────────────────────────────────────────────────────────────
// litellm-fetcher.js — disk cache + seed fallback

test("fetcher: fresh disk cache is loaded without invoking fetch", async () => {
  const cachePath = tmpCachePath();
  await fsp.writeFile(
    cachePath,
    JSON.stringify({
      _meta: { source: "test", cached_at: new Date().toISOString() },
      "fake-model": { input_cost_per_token: 1e-6 },
    }),
  );
  let fetchCalls = 0;
  const result = await fetcher.loadLitellmData({
    cachePath,
    fetchImpl: async () => {
      fetchCalls++;
      return {};
    },
  });
  assert.equal(result.source, "disk-cache");
  assert.equal(fetchCalls, 0);
  assert.ok(result.data["fake-model"], "data round-trips through cache");
});

test("fetcher: stale disk cache triggers fetch, writes new cache", async () => {
  const cachePath = tmpCachePath();
  // Write a "stale" file (mtime 25h ago).
  await fsp.writeFile(cachePath, JSON.stringify({ _meta: {}, "old-model": {} }));
  const stale = Date.now() - 25 * 60 * 60 * 1000;
  await fsp.utimes(cachePath, new Date(stale), new Date(stale));

  const result = await fetcher.loadLitellmData({
    cachePath,
    fetchImpl: makeFetchImpl({
      "fresh-model": { input_cost_per_token: 2e-6 },
    }),
  });
  assert.equal(result.source, "upstream");
  assert.ok(result.data["fresh-model"]);
  // Cache file rewritten:
  const onDisk = JSON.parse(await fsp.readFile(cachePath, "utf8"));
  assert.ok(onDisk["fresh-model"]);
  assert.ok(!onDisk["old-model"], "stale entry replaced");
});

test("fetcher: fetch failure with no cache falls back to seed snapshot", async () => {
  const cachePath = tmpCachePath();
  // Don't pre-populate; ensure ENOENT path.
  const result = await fetcher.loadLitellmData({
    cachePath,
    fetchImpl: makeFetchImpl(null, { fail: true }),
  });
  assert.equal(result.source, "seed-snapshot");
  // Seed bundles ~2k models; spot-check a known one.
  assert.ok(result.data["gpt-5"], "seed must contain gpt-5");
});

test("fetcher: fetch failure with stale cache prefers stale cache over seed", async () => {
  const cachePath = tmpCachePath();
  await fsp.writeFile(
    cachePath,
    JSON.stringify({ _meta: {}, "stale-but-real": { input_cost_per_token: 5e-6 } }),
  );
  const stale = Date.now() - 25 * 60 * 60 * 1000;
  await fsp.utimes(cachePath, new Date(stale), new Date(stale));

  const result = await fetcher.loadLitellmData({
    cachePath,
    fetchImpl: makeFetchImpl(null, { fail: true }),
  });
  assert.equal(result.source, "stale-cache");
  assert.ok(result.data["stale-but-real"]);
});

// ─────────────────────────────────────────────────────────────────────────────
// index.js — public API + negative cache + computeRowCost contract

test("index: ensurePricingLoaded + getModelPricing returns CURATED for kiro entries", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const kiro = pricing.getModelPricing("kiro-cli-agent");
  // CURATED says 3 / 15; LiteLLM fixture intentionally has 999/999 to verify
  // CURATED wins the race.
  assert.equal(kiro.input, 3);
  assert.equal(kiro.output, 15);
  assert.equal(kiro.cache_read, 0.3);
  assert.equal(kiro.cache_write, 3.75);
});

test("index: getModelPricing resolves claude-fable-5 from CURATED (not yet in LiteLLM)", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // Fable 5 is Anthropic's top tier ($10/$50) and absent from LiteLLM, so the
  // curated exact entry must win or the dashboard renders $0 cost.
  const fable = pricing.getModelPricing("claude-fable-5");
  assert.equal(fable.input, 10);
  assert.equal(fable.output, 50);
  assert.equal(fable.cache_read, 1);
  assert.equal(fable.cache_write, 12.5);
  // End-to-end: a row must produce non-zero cost.
  const cost = pricing.computeRowCost({
    source: "claude",
    model: "claude-fable-5",
    input_tokens: 1_000_000,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  });
  assert.equal(cost, 10);
});

test("index: Claude Fable 5.2 standard ids price at $8/$40 and never fall through to Fable 5", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // Standard tier, verified 2026-11-10 against the Anthropic pricing page:
  // $8 input, $40 output, $0.20 cache hits, $10 5-minute cache writes.
  const standard = { input: 8, output: 40, cache_read: 0.2, cache_write: 10 };
  const ids = [
    "claude-fable-5-2",
    "claude-fable-5.2",
    "Claude Fable 5.2",
    "Fable 5.2",
    "anthropic/claude-fable-5.2",
    "anthropic/claude-fable-5.2-20261109",
    "anthropic/claude-fable-5-2",
    "anthropic.claude-fable-5-2",
    "global.anthropic.claude-fable-5-2",
    "us.anthropic.claude-fable-5-2",
    "eu.anthropic.claude-fable-5-2",
    "vertex_ai/claude-fable-5-2",
    "vertex_ai/claude-fable-5-2@default",
    "azure_ai/claude-fable-5-2",
    "github_copilot/claude-fable-5.2",
    "bedrock/claude_platform/claude-fable-5-2",
    "openrouter/anthropic/claude-fable-5.2",
  ];
  for (const id of ids) {
    const got = pricing.getModelPricing(id, { source: "claude" });
    for (const field of Object.keys(standard)) {
      assert.equal(got[field], standard[field], `${id}.${field}`);
    }
  }
  // Without the claude normalizer the provider prefix stays, so the exact keys
  // and the fable-5.2 fuzzy needle have to carry these on their own.
  for (const id of ["anthropic/claude-fable-5.2", "bedrock/us-gov-east-1/anthropic.claude-fable-5-2", "Fable 5.2", "Claude Fable 5.2"]) {
    const got = pricing.getModelPricing(id);
    assert.equal(got.input, 8, id);
    assert.equal(got.output, 40, id);
  }
  // Fable 5 stays on its own rate.
  assert.equal(pricing.getModelPricing("claude-fable-5").input, 10);
  // The 5.2 needle is version-bounded. A dated Fable 5 id dot-restores to
  // something containing "fable-5.2", and fable-5-20 contains "fable-5-2";
  // neither is 5.2. On origin/main these ids are unpriced.
  for (const id of ["claude-fable-5-20250901", "claude-fable-5-20261109", "fable-5-20", "claude-fable-5-20"]) {
    assert.equal(pricing.getModelPricingInfo(id).status, "unpriced", id);
  }
});

test("index: Claude Fable 5.2 fast is its own 2x SKU and -latest stays unpriced", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // Fast input/output are published ($16/$80). Cache dollars are not: the
  // pricing page only says caching multipliers stack on fast pricing, so the
  // Fable 5.2 0.025x read and 1.25x 5-minute write are applied to the $16 input.
  const fast = { input: 16, output: 80, cache_read: 0.4, cache_write: 20 };
  for (const id of [
    "claude-fable-5-2-fast",
    "claude-fable-5.2-fast",
    "azure_ai/claude-fable-5-2-fast",
    "anthropic/claude-fable-5.2-fast",
  ]) {
    const got = pricing.getModelPricing(id, { source: "claude" });
    for (const field of Object.keys(fast)) {
      assert.equal(got[field], fast[field], `${id}.${field}`);
    }
  }
  // Checked 2026-11-10: Anthropic does not document claude-fable-latest as an
  // alias of 5.2, and the alias retargets on each release, so it stays unpriced.
  for (const id of ["claude-fable-latest", "anthropic/claude-fable-latest", "vertex_ai/claude-fable-latest", "bedrock/claude-fable-latest"]) {
    const info = pricing.getModelPricingInfo(id, { source: "claude" });
    assert.equal(info.status, "unpriced", id);
  }
});

test("index: getModelPricing resolves GLM-5.2 from CURATED for ZCode rows", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // ZCode (Z.ai) reports its own GLM usage as model "GLM-5.2" (uppercase,
  // dotted). It's absent from LiteLLM, so the curated exact key must win or the
  // dashboard renders $0 cost. Z.ai list rates: $1.4 / $4.4 / $0.26 per 1M.
  const glm = pricing.getModelPricing("GLM-5.2", { source: "zcode" });
  assert.equal(glm.input, 1.4);
  assert.equal(glm.output, 4.4);
  assert.equal(glm.cache_read, 0.26);
  // End-to-end: a ZCode row must produce non-zero cost.
  const cost = pricing.computeRowCost({
    source: "zcode",
    model: "GLM-5.2",
    input_tokens: 1_000_000,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  });
  assert.equal(cost, 1.4);
});

test("index: iFlytek MaaS 使用附件中的完整来源级价格表", () => {
  pricing.resetPricingForTests();
  const iFlytekMaasPricing = curatedPricing.source_exact.acode;
  assert.equal(Object.keys(iFlytekMaasPricing).length, 67);
  assert.equal(curatedPricing.source_alias?.acode, undefined);
  for (const [model, value] of Object.entries(iFlytekMaasPricing)) {
    for (const field of ["input", "output", "cache_read", "cache_write"]) {
      assert.ok(Number.isFinite(value[field]) && value[field] >= 0, `${model}.${field} 价格无效`);
      assert.equal(value[field], Math.round(value[field] * 100) / 100, `${model}.${field} 超过两位小数`);
    }
  }

  const cases = [
    ["xopglm53", { input: 1.11, output: 3.89, cache_read: 0.28, cache_write: 1.11 }],
    ["xopglm52", { input: 1.11, output: 3.89, cache_read: 0.28, cache_write: 1.11 }],
    ["xminimaxm25", { input: 0.29, output: 1.17, cache_read: 0.29, cache_write: 0.29 }],
    ["xopkimik26", { input: 0.9, output: 3.75, cache_read: 0.18, cache_write: 0.9 }],
    ["xopdeepseekv4pro", { input: 1.67, output: 3.33, cache_read: 0.14, cache_write: 1.67 }],
    ["xopdeepseekv4flash0731", { input: 0.14, output: 0.28, cache_read: 0.03, cache_write: 0.14 }],
    ["xopqwen36v35b", { input: 0.15, output: 0.9, cache_read: 0.15, cache_write: 0.15 }],
    ["Spark Mini", { input: 0.28, output: 1.11, cache_read: 0.28, cache_write: 0.28 }],
    ["spark-x2.5", { input: 0.13, output: 0.5, cache_read: 0.02, cache_write: 0.13 }],
    ["Spark-X2.5", { input: 0.13, output: 0.5, cache_read: 0.02, cache_write: 0.13 }],
    ["spark-x2.5-4b", { input: 0, output: 0, cache_read: 0, cache_write: 0 }],
    ["spark-x2.6", { input: 0.13, output: 0.5, cache_read: 0.01, cache_write: 0.13 }],
    ["Spark-X2.6", { input: 0.13, output: 0.5, cache_read: 0.01, cache_write: 0.13 }],
    ["spark-x2.6-4b", { input: 0, output: 0, cache_read: 0, cache_write: 0 }],
    ["spark-x2.6-1.7b", { input: 0, output: 0, cache_read: 0, cache_write: 0 }],
  ];
  for (const [model, expected] of cases) {
    assert.deepEqual(pricing.getModelPricing(model, { source: "acode" }), expected);
  }

  assert.deepEqual(pricing.getModelPricing("xsparkx2agent", { source: "acode" }), iFlytekMaasPricing.xsparkx2);
  assert.ok(!curatedPricing.source_exclusive?.includes("acode"));
  assert.deepEqual(
    pricing.getModelPricing("gpt-5.4", { source: "acode" }),
    pricing.getModelPricing("gpt-5.4"),
  );
  assert.deepEqual(
    pricing.getModelPricing("user-custom-model-never-listed", { source: "acode" }),
    pricing.ZERO_PRICING,
  );

  // Verify Spark-X2.6 billing math & units (cache_read/cache_write included, reasoning not double-billed for acode)
  const sparkX26Cost = pricing.computeRowCost({
    source: "acode",
    model: "spark-x2.6",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    reasoning_output_tokens: 500_000,
  });
  assert.ok(Math.abs(sparkX26Cost - 0.77) < 1e-12, `expected 0.77 USD, got ${sparkX26Cost}`);
  for (const freeModel of ["spark-x2.6-4b", "spark-x2.6-1.7b"]) {
    assert.equal(
      pricing.computeRowCost({
        source: "acode",
        model: freeModel,
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cached_input_tokens: 1_000_000,
        cache_creation_input_tokens: 1_000_000,
      }),
      0,
      freeModel,
    );
  }

  // AStudio source-specific prices must not override public prices for same-named
  // models from other sources, and Spark-X2.6 remains acode-scoped.
  assert.deepEqual(pricing.getModelPricing("GLM-5.2"), { input: 1.4, output: 4.4, cache_read: 0.26 });
  assert.deepEqual(pricing.getModelPricing("spark-x2.6"), pricing.ZERO_PRICING);
  assert.deepEqual(pricing.getModelPricing("spark-x2.6", { source: "cursor" }), pricing.ZERO_PRICING);
});

test("index: unresolved AStudio routers stay unpriced without affecting other sources", () => {
  pricing.resetPricingForTests();
  for (const model of [
    "auto", "something-auto", "astronclaw-auto", "future-auto",
    "glm-5.3-auto", " AUTO ", " Something-AUTO ",
  ]) {
    const row = {
      source: "acode",
      model,
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
      reasoning_output_tokens: 1_000_000,
    };
    const lookup = matcher.lookupPricing(model, {
      source: "ACODE",
      curated: curatedPricing,
      litellm: { [model.trim()]: { input: 99, output: 99 } },
    });
    assert.equal(lookup.hit, false, model);
    assert.deepEqual(pricing.getModelPricing(model, { source: "acode" }), pricing.ZERO_PRICING, model);
    assert.equal(pricing.computeRowCost(row), 0, model);
    assert.equal(row.model, model);
  }
  assert.equal(pricing.getModelPricing("auto", { source: "cursor" }).input, 1.25);
  assert.deepEqual(
    pricing.getModelPricing("auto", { source: "workbuddy" }),
    pricing.getModelPricing("hy3-preview-agent"),
  );
});

test("index: iFlytek MaaS reasoning 已计入输出且不继承 DeepSeek 分时折扣", () => {
  pricing.resetPricingForTests();
  const base = {
    source: "acode",
    model: "xopglm52",
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 1_000_000,
    reasoning_output_tokens: 1_000_000,
  };
  assert.equal(pricing.computeRowCost(base), 3.89);

  const offPeak = pricing.getRowPricing({
    source: "acode",
    model: "xopdeepseekv4pro",
    hour_start: "2026-08-31T04:00:00.000Z",
  });
  assert.equal(offPeak.input, 1.67);
  assert.equal(offPeak.output, 3.33);
});

test("index: getModelPricing resolves glm-5.3-flash at the LiteLLM flash rate, not glm-5", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // GLM-5.3-Flash reported by Claude Code-compatible GLM endpoints reaches
  // the queue as a bare model name. It previously resolved through the
  // "glm-5" fuzzy fallback ($1.0/$3.2 per MTok — 6.7x the real flash rate)
  // because LiteLLM only keys it under the provider prefix `zai/glm-5.3-flash`.
  const flash = pricing.getModelPricing("glm-5.3-flash", { source: "claude" });
  assert.equal(flash.input, 0.15);
  assert.equal(flash.output, 0.5);
  assert.equal(flash.cache_read, 0.03);
  // End-to-end: 1M input + 1M output must cost $0.65, not the $4.20 the
  // glm-5 fallback charged.
  const cost = pricing.computeRowCost({
    source: "claude",
    model: "glm-5.3-flash",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  });
  assert.equal(cost, 0.65);
});

test("index: getModelPricing resolves Sakana Fugu Ultra from CURATED (issue #214)", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // Fugu is an OpenAI-compatible API used through Codex/Cursor/Cline/ZCode etc.;
  // its model id reaches the queue in several shapes. All must resolve to the
  // curated $5/$30 rate or the dashboard renders $0 cost (it's absent from
  // LiteLLM). OpenRouter list rates: $5 / $30 / $0.5 per 1M in/out/cache_read.
  const exact = pricing.getModelPricing("sakana/fugu-ultra");
  assert.equal(exact.input, 5);
  assert.equal(exact.output, 30);
  assert.equal(exact.cache_read, 0.5);
  // Bare name, official dated id, and provider-prefixed form all hit the "fugu"
  // curated fuzzy match.
  for (const id of ["fugu-ultra", "fugu-ultra-20260615", "openrouter/sakana/fugu-ultra"]) {
    const p = pricing.getModelPricing(id);
    assert.equal(p.input, 5, `${id} input`);
    assert.equal(p.output, 30, `${id} output`);
  }
  // End-to-end: a Fugu row carried by ZCode (issue #216) bills non-zero.
  const cost = pricing.computeRowCost({
    source: "zcode",
    model: "fugu-ultra",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  });
  assert.equal(cost, 35); // 5 (input) + 30 (output)
});

test("index: getModelPricing resolves Claude Opus 4.8 aliases from CURATED", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });

  const dotted = pricing.getModelPricing("claude-opus-4.8", { source: "claude" });
  assert.equal(dotted.input, 5);
  assert.equal(dotted.output, 25);
  assert.equal(dotted.cache_read, 0.5);
  assert.equal(dotted.cache_write, 6.25);

  const typo = pricing.getModelPricing("opus8[1m]", { source: "claude" });
  assert.equal(typo.input, 0);
  assert.equal(typo.output, 0);

  const dated = pricing.getModelPricing("claude-opus-4.8-20260601", { source: "claude" });
  assert.equal(dated.input, 5);
  assert.equal(dated.output, 25);

  const familyOnlyDash = pricing.getModelPricing("opus-4-6", { source: "claude" });
  assert.equal(familyOnlyDash.input, 5);
  assert.equal(familyOnlyDash.output, 25);

  const familyOnlyDot = pricing.getModelPricing("opus-4.6", { source: "claude" });
  assert.equal(familyOnlyDot.input, 5);
  assert.equal(familyOnlyDot.output, 25);

  const bareVersion = pricing.getModelPricing("4.6", { source: "claude" });
  assert.equal(bareVersion.input, 0);
  assert.equal(bareVersion.output, 0);

  // Regression for GitHub #178: the reporter's latest-version row previously
  // rendered zero because the model id used a dotted minor (`4.8`).
  const issueRowCost = pricing.computeRowCost({
    source: "claude",
    model: "claude-opus-4.8",
    hour_start: "2026-06-12T00:30:00.000Z",
    input_tokens: 846_877,
    cached_input_tokens: 2_750_316,
    cache_creation_input_tokens: 568_789,
    output_tokens: 13_169,
    reasoning_output_tokens: 0,
    total_tokens: 4_179_151,
    billable_total_tokens: 4_179_151,
    conversation_count: 2,
  });
  assert.equal(issueRowCost, 9.49369925);
});

test("index: getModelPricing resolves Cursor Grok and version-first Claude aliases (#358)", () => {
  const rates = (model) => {
    const { input, output, cache_read, cache_write } = model;
    return { input, output, cache_read, cache_write };
  };
  assert.deepEqual(
    rates(pricing.getModelPricing("cursor-grok-4.5-high-fast", { source: "cursor" })),
    { input: 4, output: 18, cache_read: 1, cache_write: 0 },
  );
  assert.deepEqual(
    rates(pricing.getModelPricing("cursor-grok-4.5-high", { source: "cursor" })),
    { input: 2, output: 6, cache_read: 0.5, cache_write: 0 },
  );
  assert.deepEqual(
    rates(pricing.getModelPricing("claude-4.6-opus-medium-thinking", { source: "cursor" })),
    { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  );
  assert.deepEqual(
    rates(pricing.getModelPricing("claude-4.5-haiku-thinking", { source: "cursor" })),
    { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
  );
});

test("index: DeepSeek V4 pricing follows official UTC peak and off-peak windows (#491)", () => {
  pricing.resetPricingForTests();
  const row = (model, hour_start) => ({
    source: "dsh",
    model,
    hour_start,
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    reasoning_output_tokens: 0,
  });

  assert.deepEqual(
    pricing.getModelPricing("deepseek-v4-flash"),
    { input: 0.44, output: 1.32, cache_read: 0.014, cache_write: 0.44 },
  );
  assert.deepEqual(
    pricing.getModelPricing("deepseek-v4-pro"),
    { input: 1.32, output: 3.96, cache_read: 0.044, cache_write: 1.32 },
  );
  assert.deepEqual(
    pricing.getModelPricing("deepseek-v4-flash-vision-exp"),
    { input: 0.44, output: 1.32, cache_read: 0.014, cache_write: 0.44 },
  );

  assert.equal(pricing.computeRowCost(row("deepseek-v4-flash", "2026-08-21T01:00:00Z")), 2.214);
  assert.equal(pricing.computeRowCost(row("deepseek-v4-flash", "2026-08-21T03:30:00Z")), 2.214);
  assert.equal(pricing.computeRowCost(row("deepseek-v4-flash", "2026-08-21T04:00:00Z")), 1.107);
  assert.equal(pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-21T06:00:00Z")), 6.644);
  assert.equal(pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-21T10:00:00Z")), 3.322);

  assert.equal(
    pricing.computeRowCost({ ...row("deepseek-v4-pro", null), pricing_tier: "off_peak" }),
    3.322,
  );
  assert.equal(
    pricing.computeRowCost({ ...row("deepseek-v4-pro", "2026-08-21T12:00:00Z"), pricing_tier: "peak" }),
    6.644,
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "invalid")),
    6.644,
    "missing/invalid timestamps fail closed to peak pricing",
  );

  // From 00:00 Beijing time on 2026-08-23 — 2026-08-22T16:00Z — whole Beijing
  // weekends bill off-peak, peak hours included.
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-22T06:00:00Z")),
    6.644,
    "Beijing Saturday before the rule takes effect is still peak",
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-23T01:00:00Z")),
    3.322,
    "Beijing Sunday 09:00 is the first peak window the weekend rule flips",
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-flash", "2026-08-23T09:59:00Z")),
    1.107,
    "Beijing Sunday 17:59 is still inside the weekend",
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-24T01:00:00Z")),
    6.644,
    "Beijing Monday 09:00 is a weekday again",
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-28T06:00:00Z")),
    6.644,
    "Beijing Friday 14:00 is a weekday",
  );
  assert.equal(
    pricing.computeRowCost(row("deepseek-v4-pro", "2026-08-29T06:00:00Z")),
    3.322,
    "Beijing Saturday 14:00 is off-peak",
  );
  assert.equal(
    pricing.computeRowCost({
      ...row("deepseek-v4-pro", "2026-08-23T01:00:00Z"),
      pricing_tier: "peak",
    }),
    6.644,
    "an explicit stored tier still wins over the derived weekend rule",
  );

  assert.deepEqual(
    pricing.getModelPricing("deepseek-chat"),
    { input: 0.14, output: 0.28, cache_read: 0.0028, cache_write: 0.14 },
    "legacy model ids keep their historical static rate",
  );
});

test("index: 旧 Provider 的展示型 DeepSeek 名称不触发分时折扣", () => {
  pricing.resetPricingForTests();
  const basePricing = {
    input: 1.32,
    output: 3.96,
    cache_read: 0.044,
    cache_write: 1.32,
  };
  const cases = [
    ["antigravity", "DeepSeek V4 Pro (Thinking)"],
    ["cursor", "DeepSeek V4 Pro (Thinking)"],
    ["zed", "DeepSeek V4 Pro (Preview)"],
  ];

  for (const [source, model] of cases) {
    assert.deepEqual(pricing.getModelPricing(model, { source }), basePricing);
    assert.deepEqual(
      pricing.getRowPricing({ source, model, pricing_tier: "off_peak" }),
      basePricing,
      `${source} 的展示型模型名不应继承 DeepSeek 分时折扣`,
    );
  }

  assert.deepEqual(
    pricing.getRowPricing({
      source: "dsh",
      model: "deepseek-v4-pro",
      pricing_tier: "off_peak",
    }),
    { input: 0.66, output: 1.98, cache_read: 0.022, cache_write: 0.66 },
  );
});

test("index: Cursor Fast SKUs keep their distinct curated pricing (#446)", () => {
  const rates = (model) => {
    const { input, output, cache_read, cache_write } = model;
    return { input, output, cache_read, cache_write };
  };
  assert.deepEqual(
    rates(pricing.getModelPricing("composer-2-fast", { source: "cursor" })),
    { input: 1.5, output: 7.5, cache_read: 0.15, cache_write: undefined },
  );
  assert.deepEqual(
    rates(pricing.getModelPricing("claude-opus-5-fast", { source: "cursor" })),
    { input: 10, output: 50, cache_read: 1, cache_write: 12.5 },
  );

  assert.equal(pricing.computeRowCost({
    source: "cursor",
    model: "composer-2-fast",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  }), 9);
  assert.equal(pricing.computeRowCost({
    source: "cursor",
    model: "claude-opus-5-fast",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  }), 60);
});

test("index: getModelPricing finds LiteLLM mainstream models with correct unit conversion", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const sonnet = pricing.getModelPricing("claude-sonnet-4-6");
  assert.equal(sonnet.input, 3);
  assert.equal(sonnet.output, 15);
  assert.equal(sonnet.cache_read, 0.3);
  assert.equal(sonnet.cache_write, 3.75);
});

test("index: computeRowCost scopes Antigravity-only model aliases by source", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const row = {
    model: "gpt-oss-120b",
    input_tokens: 1_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 1_000,
    reasoning_output_tokens: 0,
  };
  assert.equal(pricing.computeRowCost({ ...row, source: "openrouter" }), 0);
  assert.equal(pricing.computeRowCost({ ...row, source: "antigravity" }), 0.0125);
  assert.equal(pricing.computeRowCost({ ...row, model: "gpt-oss-20b", source: "antigravity" }), 0);
});

test("index: negative cache is scoped by source for Antigravity aliases", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  assert.equal(pricing.getModelPricing("gpt-oss-120b", { source: "openrouter" }).input, 0);
  assert.equal(
    pricing.getModelPricing("gpt-oss-120b", { source: "antigravity" }).input,
    2.5,
  );
});

test("index: getModelPricing populates negativeCache and short-circuits second call", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const state = pricing.__getStateForTests();
  pricing.getModelPricing("nonexistent-model-xyz");
  assert.ok(state.negativeCache.has("nonexistent-model-xyz"));
  // Mutate map to ensure the second call uses the negative cache, not the
  // map.
  state.litellmPerMillionMap["nonexistent-model-xyz"] = { input: 999 };
  const second = pricing.getModelPricing("nonexistent-model-xyz");
  assert.equal(second.input, 0, "negative cache must short-circuit");
});

test("index: computeRowCost on Codex row does NOT double-count reasoning", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  // Mirrors the contract assertion in test/model-breakdown.test.js:179.
  const row = {
    source: "codex",
    model: "gpt-5.4",
    input_tokens: 50_000,
    cached_input_tokens: 950_000,
    cache_creation_input_tokens: 0,
    output_tokens: 10_000,
    reasoning_output_tokens: 4_000,
  };
  const cost = pricing.computeRowCost(row);
  const expected = 0.125 + 0.2375 + 0.15;
  assert.ok(
    Math.abs(cost - expected) < 1e-9,
    `expected ${expected}, got ${cost}`,
  );
});

test("index: computeRowCost applies GPT-5.6 Sol long-context pricing to only the observed request subset", () => {
  const row = {
    source: "codex",
    model: "gpt-5.6-sol-high",
    hour_start: "2026-11-30T23:59:59Z",
    input_tokens: 100_000,
    cached_input_tokens: 200_000,
    cache_creation_input_tokens: 10_000,
    output_tokens: 20_000,
    reasoning_output_tokens: 5_000,
    long_context_input_tokens: 100_000,
    long_context_cached_input_tokens: 200_000,
    long_context_cache_creation_input_tokens: 10_000,
    long_context_output_tokens: 20_000,
    long_context_reasoning_output_tokens: 5_000,
  };
  // Standard: .4 + .08 + .05 + .4 = .93. Long-context premium:
  // .4 + .08 + .05 + .2 = .73. Reasoning is already inside Codex output.
  assert.ok(Math.abs(pricing.computeRowCost(row) - 1.66) < 1e-12);
  assert.ok(Math.abs(pricing.computeRowCost({
    ...row,
    long_context_input_tokens: 0,
    long_context_cached_input_tokens: 0,
    long_context_cache_creation_input_tokens: 0,
    long_context_output_tokens: 0,
    long_context_reasoning_output_tokens: 0,
  }) - 0.93) < 1e-12);
});

test("index: computeRowCost on non-Codex source DOES bill reasoning tokens", async () => {
  pricing.resetPricingForTests();
  const cachePath = tmpCachePath();
  await pricing.ensurePricingLoaded({
    cachePath,
    fetchImpl: makeFetchImpl(FIXTURE_LITELLM),
  });
  const base = {
    source: "gemini",
    model: "gemini-2.5-pro",
    input_tokens: 1_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 1_000,
    reasoning_output_tokens: 0,
  };
  const w = pricing.computeRowCost({ ...base, reasoning_output_tokens: 5_000 });
  const wo = pricing.computeRowCost(base);
  assert.ok(w > wo, "reasoning must be billed for non-Codex sources");
});

test("index: computeRowCost prefers a provider-reported Grok cost", () => {
  const cost = pricing.computeRowCost({
    source: "grok",
    model: "grok-4.6",
    input_tokens: 8_586,
    cached_input_tokens: 192_896,
    cache_creation_input_tokens: 0,
    output_tokens: 1_391,
    reasoning_output_tokens: 1_420,
    total_cost_usd: 0.130486,
  });
  assert.equal(cost, 0.130486);
});

test("index: Cline reported cost is authoritative and reasoning is a subset", () => {
  const row = {
    source: "cline",
    model: "claude-sonnet-4-6",
    input_tokens: 8_000,
    cached_input_tokens: 2_000,
    cache_creation_input_tokens: 0,
    output_tokens: 1_000,
    reasoning_output_tokens: 400,
    total_cost_usd: 0.25,
  };
  assert.equal(pricing.computeRowCost(row), 0.25);
  const estimated = pricing.computeRowCost({ ...row, total_cost_usd: 0 });
  assert.equal(
    estimated,
    pricing.computeRowCost({ ...row, total_cost_usd: 0, reasoning_output_tokens: 0 }),
  );
});

test("index: Cline free-suffixed models remain zero-cost", () => {
  assert.equal(pricing.computeRowCost({
    source: "cline",
    model: "deepseek/deepseek-r1:free",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  }), 0);
});

test("index: OpenCode -free models stay zero-cost while the paid base model is billed", () => {
  const row = {
    source: "opencode",
    model: "deepseek-v4.1-flash-free",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  };
  assert.equal(pricing.computeRowCost(row), 0);
  assert.ok(pricing.computeRowCost({ ...row, model: "deepseek-v4.1-flash" }) > 0);
});

test("index: -free suffix is zero-cost for non-OpenCode sources too (issue #744)", () => {
  for (const source of ["muse", "claude", "cursor", ""]) {
    const info = pricing.getModelPricingInfo("minimax-m2.5-free", source ? { source } : {});
    assert.equal(info.status, "free", `source=${source || "(none)"}`);
    assert.equal(
      pricing.computeRowCost({
        source: source || "unknown",
        model: "minimax-m2.5-free",
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
      }),
      0,
    );
  }
});

test("index: qwen3.8-max uses Alibaba Singapore International list rates (issue #744)", () => {
  const expected = { input: 2, output: 6, cache_read: 0.17, cache_write: 2.5 };
  for (const model of [
    "qwen3.8-max",
    "QWEN3.8-MAX",
    "qwen3-8-max",
    "qwen3.8-max-0902",
    "qwen3.8-max-2026-09-02",
    "dashscope/qwen3.8-max",
    "openrouter/qwen/qwen3.8-max",
  ]) {
    const rates = pricing.getModelPricing(model);
    assert.deepEqual(
      Object.fromEntries(Object.keys(expected).map((key) => [key, rates[key]])),
      expected,
      model,
    );
    const info = pricing.getModelPricingInfo(model);
    assert.equal(info.status, "priced", model);
  }
  // Preview is a different SKU with no published Singapore International rate — stay unpriced.
  // Cover both dotted and dash-normalized forms (exact-dot contained must not inherit Max).
  for (const preview of [
    "qwen3.8-max-preview",
    "qwen3-8-max-preview",
    "dashscope/qwen3-8-max-preview",
    "openrouter/qwen/qwen3.8-max-preview",
    "qwen3.8-max-0902-preview",
    "qwen3-8-max-0902-preview",
    "qwen3.8-max-2026-09-02-preview",
    "qwen3-8-max-2026-09-02-preview",
  ]) {
    assert.equal(pricing.getModelPricingInfo(preview).status, "unpriced", preview);
  }
  // Dated exact entry is hit as curated:exact (not overridden by the shared-SKU regex).
  assert.equal(
    pricing.getModelPricingInfo("qwen3.8-max-0902").source,
    "curated:exact",
  );
  // Must not inherit Flash rates (parity with edge distinct-SKU guard).
  const flash = pricing.getModelPricing("qwen3.8-flash");
  assert.notDeepEqual(
    Object.fromEntries(["input", "output"].map((k) => [k, pricing.getModelPricing("qwen3.8-max")[k]])),
    Object.fromEntries(["input", "output"].map((k) => [k, flash[k]])),
  );
  // Cost: 1M in + 1M out + 1M cache_read + 1M cache_write = 2+6+0.17+2.5 = 10.67
  assert.ok(
    Math.abs(
      pricing.computeRowCost({
        model: "qwen3.8-max",
        input_tokens: 1e6,
        output_tokens: 1e6,
        cached_input_tokens: 1e6,
        cache_creation_input_tokens: 1e6,
      }) - 10.67,
    ) < 1e-12,
  );
});

test("index: Kimi K2.8 Preview aliases stay unpriced (do not inherit kimi-k2.5 fuzzy) (#766)", () => {
  for (const model of ["k2.8", "kimicoding", "kimi-k2.8", "kimicoding/k2.8", "KIMICODING/K2.8"]) {
    const info = pricing.getModelPricingInfo(model);
    assert.equal(info.status, "unpriced", model);
  }
  // kimi-for-coding keeps its curated exact entry.
  assert.equal(pricing.getModelPricingInfo("kimi-for-coding").status, "priced");
  assert.equal(pricing.getModelPricingInfo("kimi-k2.5").status, "priced");
});

test("index: Muse *-contributor-free SKUs are free, not unpriced (issue #744)", () => {
  for (const model of [
    "muse-spark-1.2-contributor-free",
    "muse-spark-1.3-contributor-free",
  ]) {
    const info = pricing.getModelPricingInfo(model, { source: "muse" });
    assert.equal(info.status, "free", model);
    assert.equal(
      pricing.computeRowCost({
        source: "muse",
        model,
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
      }),
      0,
      model,
    );
  }
  // Unsuffixed contributor ids are PAID, not free: promoted into curated with
  // the LiteLLM-verified $0.10/$0.20/$0.002 rates so the cloud account views
  // price them too (issue #929).
  const paidMuse = pricing.getModelPricingInfo("muse-spark-1.3-contributor", { source: "muse" });
  assert.equal(paidMuse.status, "priced");
  assert.equal(paidMuse.source, "curated:exact");
  assert.equal(paidMuse.input, 0.1);
  assert.equal(paidMuse.output, 0.2);
});

test("index: GPT-5.4 Pro snapshots keep the Pro rate against the curated gpt-5.4 contained match (#929)", () => {
  // The curated gpt-5.4 promotion must not let its contained match capture
  // provider-qualified dated Pro snapshots at the base $2.50/$15 rate; edge
  // has always billed these at the Pro rate.
  const qualified = pricing.getModelPricingInfo("openai/gpt-5.4-pro-2026-03-05");
  assert.equal(qualified.status, "priced");
  assert.equal(qualified.source, "curated:exact-dot");
  assert.equal(qualified.input, 30);
  assert.equal(qualified.output, 180);
  assert.equal(qualified.cache_read, 3);
  // Bare forms keep their pre-promotion routes with the same rates.
  const bareDated = pricing.getModelPricingInfo("gpt-5.4-pro-2026-03-05");
  assert.equal(bareDated.status, "priced");
  assert.equal(bareDated.input, 30);
  assert.equal(bareDated.output, 180);
  assert.equal(pricing.getModelPricingInfo("gpt-5.4-pro").input, 30);
  assert.equal(pricing.getModelPricingInfo("gpt-5.4").input, 2.5);
});

test("index: explicit curated exact still wins over -free suffix (issue #744)", () => {
  const curated = require("../src/lib/pricing/curated-overrides.json");
  const { lookupPricing } = require("../src/lib/pricing/matcher");
  const fakeCurated = {
    ...curated,
    exact: {
      ...curated.exact,
      "synthetic-paid-free": { input: 9, output: 9, cache_read: 1, cache_write: 2 },
    },
  };
  const hit = lookupPricing("synthetic-paid-free", { curated: fakeCurated, litellm: {}, source: "muse" });
  assert.equal(hit.hit, true);
  assert.equal(hit.source, "curated:exact");
  assert.equal(hit.value.input, 9);
});

test("index: computeRowCost ignores reported costs from non-authoritative sources", () => {
  const row = {
    source: "claude",
    model: "claude-sonnet-4-6",
    input_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 1_000_000,
    reasoning_output_tokens: 0,
  };
  const estimatedCost = pricing.computeRowCost(row);
  assert.ok(estimatedCost > 0);
  assert.equal(
    pricing.computeRowCost({ ...row, total_cost_usd: 999 }),
    estimatedCost,
  );
});

for (const [model, expected] of [
  ["claude-sonnet-4-6", 0.0009675],
  ["glm-4.7-flash", 0],
  ["zzzz-fixture-unknown-123xyz", 0],
]) {
  test(`index: Command Code uses model-table pricing for ${model}, not its display estimate`, () => {
    const row = {
      source: "command-code", model, input_tokens: 100, output_tokens: 20,
      cached_input_tokens: 600, cache_creation_input_tokens: 50, reasoning_output_tokens: 0,
    };
    for (const total_cost_usd of [999, 0, undefined]) {
      assert.equal(pricing.computeRowCost({ ...row, total_cost_usd }), expected);
    }
  });
}

test("index: Pi GitHub Copilot rows keep token usage but have zero estimated API cost", () => {
  pricing.resetPricingForTests();
  const row = {
    source: "pi-github-copilot",
    model: "claude-sonnet-4-6",
    input_tokens: 100_000,
    output_tokens: 20_000,
    cached_input_tokens: 10_000,
    cache_creation_input_tokens: 5_000,
    reasoning_output_tokens: 0,
  };
  assert.equal(pricing.computeRowCost(row), 0);
  assert.ok(pricing.computeRowCost({ ...row, source: "pi-anthropic" }) > 0);
  assert.ok(pricing.getModelPricing("Claude Opus 4.8", { source: "pi-anthropic" }).output > 0);
});

test("index: getModelPricing returns ZERO for empty/null model", () => {
  pricing.resetPricingForTests();
  assert.equal(pricing.getModelPricing("").input, 0);
  assert.equal(pricing.getModelPricing(null).input, 0);
  assert.equal(pricing.getModelPricing(undefined).input, 0);
});

test("index: ensurePricingLoaded is idempotent (concurrent callers share one fetch)", async () => {
  pricing.resetPricingForTests();
  const revisionBeforeLoad = pricing.getPricingRevision();
  const cachePath = tmpCachePath();
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls++;
    return FIXTURE_LITELLM;
  };
  const [a, b, c] = await Promise.all([
    pricing.ensurePricingLoaded({ cachePath, fetchImpl }),
    pricing.ensurePricingLoaded({ cachePath, fetchImpl }),
    pricing.ensurePricingLoaded({ cachePath, fetchImpl }),
  ]);
  assert.equal(fetchCalls, 1, "concurrent callers must share one fetch");
  assert.equal(a.loaded, true);
  assert.equal(b.loaded, true);
  assert.equal(c.loaded, true);
  assert.equal(pricing.getPricingRevision(), revisionBeforeLoad + 1);
  await pricing.ensurePricingLoaded({ cachePath, fetchImpl });
  assert.equal(pricing.getPricingRevision(), revisionBeforeLoad + 1);
});

test("WorkBuddy: hy3-preview-agent has real Hunyuan token pricing (not $0)", () => {
  pricing.resetPricingForTests();
  const hy3 = pricing.getModelPricing("hy3-preview-agent", { source: "workbuddy" });
  // Tencent TokenHub: 1.2 / 0.4 / 4.0 RMB per MTok in/read/out at ~7.2 RMB/USD.
  assert.equal(hy3.input, 0.167);
  assert.equal(hy3.cache_read, 0.056);
  assert.equal(hy3.output, 0.556);
  assert.equal(hy3.cache_write, 0.167, "DeepSeek-style cache: write billed at input rate");
});

test("WorkBuddy: 'auto' router prices as hy3, NOT Cursor's composer-1 (Plan A)", () => {
  pricing.resetPricingForTests();
  const wbAuto = pricing.getModelPricing("auto", { source: "workbuddy" });
  const hy3 = pricing.getModelPricing("hy3-preview-agent", { source: "workbuddy" });
  assert.deepEqual(
    { i: wbAuto.input, o: wbAuto.output, r: wbAuto.cache_read },
    { i: hy3.input, o: hy3.output, r: hy3.cache_read },
    "WorkBuddy auto must inherit hy3 pricing",
  );
  // Cursor's "auto" must remain composer-1 — the remap is source-scoped.
  const cursorAuto = pricing.getModelPricing("auto", { source: "cursor" });
  assert.equal(cursorAuto.input, 1.25, "Cursor auto still resolves to composer-1");
});

test("WorkBuddy: computeRowCost bills auto + hy3 rows at the hy3 rate", () => {
  pricing.resetPricingForTests();
  const row = (model) => ({
    source: "workbuddy",
    model,
    input_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
  });
  assert.equal(pricing.computeRowCost(row("auto")), 0.167);
  assert.equal(pricing.computeRowCost(row("hy3-preview-agent")), 0.167);
});

test("index: DeepSeek V4.1 Flash (deepseek-v4.1-flash / deepseek-flash) prices at the official rates with peak/off-peak tiers", () => {
  pricing.resetPricingForTests();
  const curated = require("../src/lib/pricing/curated-overrides.json");
  const litellm = {};
  // The official API id is deepseek-flash; OpenRouter, Command Code and
  // WorkBuddy report deepseek-v4.1-flash, usually with a provider prefix.
  // Before these entries existed every form fell through to zero: the
  // v4-flash fuzzy needle does not match the ".1" string, and LiteLLM only
  // keys the model under openrouter/ and together_ai/ prefixes.
  const cases = [
    ["deepseek-v4.1-flash", "curated:exact"],
    ["deepseek-flash", "curated:exact"],
    ["deepseek/deepseek-v4.1-flash", "curated:fuzzy"],
    ["deepseek/deepseek-flash", "curated:fuzzy"],
    ["deepseek-v4-1-flash", "curated:exact-dot"],
  ];
  for (const [model, source] of cases) {
    const r = matcher.lookupPricing(model, { curated, litellm });
    assert.equal(r.hit, true, `${model} should resolve`);
    assert.equal(r.source, source, `${model} source`);
    assert.deepEqual(
      { input: r.value.input, output: r.value.output, cache_read: r.value.cache_read, cache_write: r.value.cache_write },
      { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
      `${model} rates`,
    );
  }
  // V4 Flash must not be captured by the new needles (no substring relation).
  assert.equal(matcher.lookupPricing("deepseek-v4-flash", { curated, litellm }).value.input, 0.44);

  const row = (model, hour_start) => ({
    source: "command-code",
    model,
    hour_start,
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    reasoning_output_tokens: 0,
  });
  // 01:00Z is inside the 01-04 UTC peak window; 04:00Z is off-peak (half price).
  assert.equal(pricing.computeRowCost(row("deepseek/deepseek-v4.1-flash", "2026-08-21T01:00:00Z")), 1.806);
  assert.equal(pricing.computeRowCost(row("deepseek/deepseek-v4.1-flash", "2026-08-21T04:00:00Z")), 0.903);
  assert.equal(pricing.computeRowCost(row("deepseek-flash", "2026-08-21T04:00:00Z")), 0.903);
});

test("computeRowCost bills a router row's backend shares by their own sources (#1078)", () => {
  pricing.resetPricingForTests();
  const row = { source: "pi", model: "claude-sonnet-4-5", input_tokens: 60, output_tokens: 20, total_tokens: 80 };
  const atApiRate = (input, output, total) => pricing.computeRowCost({
    source: "pi-anthropic", model: row.model, input_tokens: input, output_tokens: output, total_tokens: total,
  });
  assert.ok(atApiRate(20, 10, 30) > 0);

  // Two shares, and a remainder with no backend that the row's own source prices.
  const split = {
    ...row,
    backend_usage: [
      { backend: "anthropic", source: "pi-anthropic", input_tokens: 20, output_tokens: 10, total_tokens: 30 },
      { backend: "github-copilot", source: "pi-github-copilot", input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    ],
  };
  const remainder = pricing.computeRowCost({ ...row, input_tokens: 20, output_tokens: 5, total_tokens: 25 });
  assert.equal(pricing.computeRowCost(split), atApiRate(20, 10, 30) + remainder);
  // The totals are the row's and stay untouched.
  assert.equal(split.total_tokens, 80);
  assert.equal(split.input_tokens, 60);

  // Fully routed through a subscription: nothing is left to the row's source.
  const copilotOnly = {
    ...row,
    backend_usage: [{ backend: "github-copilot", source: "pi-github-copilot", input_tokens: 60, output_tokens: 20, total_tokens: 80 }],
  };
  assert.equal(pricing.computeRowCost(copilotOnly), 0);

  // Claude's own parts are gateway identities, not router shares: the custom
  // gateway's tokens stay unpriced and the rest is estimated as before.
  const claude = {
    source: "claude", model: row.model, input_tokens: 60, output_tokens: 20, total_tokens: 80,
    backend_usage: [{ backend: "custom", backend_origin: "https://gw.example", input_tokens: 20, output_tokens: 10, total_tokens: 30 }],
  };
  assert.equal(pricing.computeRowCost(claude), pricing.computeRowCost({ ...row, source: "claude", input_tokens: 40, output_tokens: 10, total_tokens: 50 }));
});

test("Meituan LongCat-2.5 and Tencent Hy4.1 flash resolve without collapsing onto older family fallbacks", () => {
  const longcatExpected = { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 };
  for (const model of ["longcat-2.5", "LongCat-2.5", "meituan/longcat-2.5"]) {
    const actual = pricing.getModelPricing(model, { source: "zcode" });
    for (const [key, value] of Object.entries(longcatExpected)) {
      assert.equal(actual[key], value, `${model}: ${key}`);
    }
  }
  assert.ok(
    Math.abs(
      pricing.computeRowCost({
        source: "zcode",
        model: "LongCat-2.5",
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cached_input_tokens: 1_000_000,
        cache_creation_input_tokens: 1_000_000,
      }) - 1.806,
    ) < 1e-9,
  );
  // longcat-2.0 stays unchanged.
  assert.equal(pricing.getModelPricing("longcat-2.0", { source: "zcode" }).input, 0.278);

  const hy4FlashExpected = { input: 0.069, output: 0.278, cache_read: 0.00278, cache_write: 0.069 };
  for (const model of ["hy4-flash", "hy4-flash-agent", "HY4-FLASH", "tencent/hy4-flash"]) {
    const actual = pricing.getModelPricing(model, { source: "workbuddy" });
    for (const [key, value] of Object.entries(hy4FlashExpected)) {
      assert.equal(actual[key], value, `${model}: ${key}`);
    }
  }
  assert.ok(
    Math.abs(
      pricing.computeRowCost({
        source: "workbuddy",
        model: "hy4-flash",
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cached_input_tokens: 1_000_000,
        cache_creation_input_tokens: 1_000_000,
      }) - 0.41878,
    ) < 1e-9,
  );
  // hy4-preview stays unchanged.
  assert.equal(pricing.getModelPricing("hy4-preview", { source: "workbuddy" }).input, 0.833);
});
