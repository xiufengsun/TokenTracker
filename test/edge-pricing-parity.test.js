"use strict";

// The cloud edge functions each embed a hand-maintained copy of the model
// pricing table (MODEL_PRICING + getModelPricing fuzzy chain). These copies
// MUST be byte-identical across all five files — drift silently prices the
// same row differently per endpoint (real incident: leaderboard-profile
// missed kimi-k2.6 + the mimo-v2.5 family until 2026-06, so the profile
// modal showed $0 / -60% cost for those models while the leaderboard list
// priced them correctly). This test fails loudly on any divergence.
//
// To change pricing: edit tokentracker-leaderboard-refresh.ts (canonical),
// then copy the identical block into the other four files.

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { buildSync, transformSync } = require("esbuild");
const { test } = require("node:test");
const assert = require("node:assert");
const curatedPricing = require("../src/lib/pricing/curated-overrides.json");

const ROOT = path.join(__dirname, "..");
const EDGE_DIR = "dashboard/edge-patches";

const CANONICAL = "tokentracker-leaderboard-refresh.ts";
const MIRRORS = [
  "tokentracker-account-daily.ts",
  "tokentracker-account-summary.ts",
  "tokentracker-account-model-breakdown.ts",
  "tokentracker-leaderboard-profile.ts",
];

const MODEL_API_CALL_SITES = [
  // account-daily folds per-model totals in Postgres (account_daily_compact),
  // same as account-heatmap below: the call site to pin is the one copying
  // Postgres' model keys through untouched.
  [
    "tokentracker-account-daily.ts",
    /for \(const name of Object\.keys\(models\)\) mdl\[name\] = Number\(models\[name\]\) \|\| 0;/,
  ],
  ["tokentracker-account-model-breakdown.ts", /model: mdl, model_id: mdl/],
  ["tokentracker-leaderboard-profile.ts", /favoriteModel = \{ model_name: model, total_tokens: tokens \};/],
  ["tokentracker-account-hourly.ts", /const mdl = String\(row\.model \|\| "unknown"\);/],
  ["tokentracker-account-monthly.ts", /const mdl = String\(row\.model \|\| "unknown"\);/],
  // account-heatmap folds per-model totals in Postgres (account_heatmap_compact),
  // so there is no per-row String(row.model) here any more. The call site to pin
  // is the one that copies Postgres' model keys through untouched — that is what
  // would break if someone reintroduced display-name mapping on the edge.
  [
    "tokentracker-account-heatmap.ts",
    /for \(const name of Object\.keys\(models\)\) mdl\[name\] = Number\(models\[name\]\) \|\| 0;/,
  ],
];

const BLOCK_RE =
  /const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/;

function readEdge(name) {
  return fs.readFileSync(path.join(ROOT, EDGE_DIR, name), "utf8");
}

function extractBlock(name) {
  const m = readEdge(name).match(BLOCK_RE);
  assert.ok(m, `${name}: MODEL_PRICING/getModelPricing block not found`);
  return m[0];
}

const ROW_PRICING_RE = /\nfunction getRowPricing\([\s\S]*?\n\}/;

function extractRowPricing(name) {
  const m = readEdge(name).match(ROW_PRICING_RE);
  assert.ok(m, `${name}: getRowPricing not found`);
  return m[0];
}

test("MODEL_PRICING + getModelPricing are byte-identical across all 5 edge files", () => {
  const canonical = extractBlock(CANONICAL);
  for (const name of MIRRORS) {
    assert.strictEqual(
      extractBlock(name),
      canonical,
      `${name} pricing block drifted from ${CANONICAL} — copy the canonical block over verbatim`,
    );
  }
});

test("Qwen3.8 Flash local and all cloud paths share full cache pricing (#715)", () => {
  const { getModelPricing: localPricing, computeRowCost } = require("../src/lib/pricing");
  const expected = { input: 0.15, output: 0.47, cache_read: 0.016, cache_write: 0.2 };
  const variants = ["qwen3.8-flash", "QWEN3.8-FLASH", "qwen3-8-flash", "dashscope/qwen3.8-flash",
    "qwen_ai_platform/qwen3.8-flash", "openrouter/qwen/qwen3.8-flash", "qwen3.8-flash-2026-09-01"];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of variants) {
      const local = localPricing(model);
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, local[key]])), expected, model);
      assert.deepEqual(JSON.parse(JSON.stringify(edgePricing(model))), expected, `${name}: ${model}`);
      const cost = computeRowCost({ model, input_tokens: 1e6, output_tokens: 1e6,
        cached_input_tokens: 1e6, cache_creation_input_tokens: 1e6 });
      assert.ok(Math.abs(cost - 0.836) < 1e-12, `${model}: cache cost must not be omitted`);
    }
    for (const model of ["qwen3.8-flash-next", "qwen3.8-max", "qwen3.7-flash"]) {
      assert.notDeepEqual(JSON.parse(JSON.stringify(edgePricing(model))), expected, `${name}: distinct SKU ${model}`);
    }
  }
});

test("Qwen3.8 Max local and all cloud paths share Singapore International rates (#744)", () => {
  const { getModelPricing: localPricing, computeRowCost } = require("../src/lib/pricing");
  const expected = { input: 2, output: 6, cache_read: 0.17, cache_write: 2.5 };
  const variants = ["qwen3.8-max", "QWEN3.8-MAX", "qwen3-8-max", "qwen3.8-max-0902",
    "qwen3.8-max-2026-09-02", "dashscope/qwen3.8-max", "openrouter/qwen/qwen3.8-max"];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of variants) {
      const local = localPricing(model);
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map(key => [key, local[key]])), expected, model);
      assert.deepEqual(JSON.parse(JSON.stringify(edgePricing(model))), expected, `${name}: ${model}`);
    }
    const cost = computeRowCost({ model: "qwen3.8-max", input_tokens: 1e6, output_tokens: 1e6,
      cached_input_tokens: 1e6, cache_creation_input_tokens: 1e6 });
    assert.ok(Math.abs(cost - 10.67) < 1e-12, "qwen3.8-max cache cost must not be omitted");
    // Distinct from Flash
    assert.notDeepEqual(JSON.parse(JSON.stringify(edgePricing("qwen3.8-max"))),
      JSON.parse(JSON.stringify(edgePricing("qwen3.8-flash"))));
  }
});

test("Grok 4.7 and Grok 4.7 Build Fast are explicitly priced on the edge too", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  // Without explicit keys these ids only reached the right numbers through
  // the "grok-4.7" / "grok-4.7"+fast fuzzy matchers, which would silently
  // follow any future edit to the Cursor entries instead of these SKUs.
  const models = ["grok-4.7", "grok-4.7-latest", "grok-4.7-build-fast"];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of models) {
      const local = localPricing(model);
      const edge = JSON.parse(JSON.stringify(edgePricing(model)));
      assert.equal(edge.input, local.input, `${name}: ${model} input`);
      assert.equal(edge.output, local.output, `${name}: ${model} output`);
      assert.equal(edge.cache_read, local.cache_read, `${name}: ${model} cache_read`);
      assert.equal(edge.cache_write || 0, local.cache_write, `${name}: ${model} cache_write`);
    }
  }
  assert.notEqual(
    localPricing("grok-4.7-build-fast").input,
    localPricing("grok-4.7").input,
    "the Fast SKU must not collapse onto the base grok-4.7 rate",
  );
});

test("canonical pricing block retains regression-prone entries and matcher order", () => {
  const block = extractBlock(CANONICAL);

  // Entries whose absence has already shipped real mispricing.
  for (const key of [
    '"kimi-k2.6"',
    '"qwen3.8-max"',
    '"qwen3.8-max-0902"',
    '"qwen3.8-max-2026-09-02"',
    '"mimo-v2.5-pro"',
    '"mimo-v2.5"',
    '"mimo-v2-flash"',
    '"cursor-grok-4.5"',
    '"cursor-grok-4.5-fast"',
    '"cursor-grok-4.6"',
    '"cursor-grok-4.6-fast"',
    '"cursor-grok-4.7"',
    '"cursor-grok-4.7-fast"',
    '"grok-4.7"',
    '"grok-4.7-latest"',
    '"grok-4.7-build-fast"',
    '"grok-5-beta"',
    '"grok-5-beta-576k"',
    '"qwen4-max-preview"',
    '"composer-2.5"',
    '"composer-2.5-fast"',
    '"gemini-4-argon"',
    '"gemini-3.5-flash"',
    '"gemini-3.8-flash"',
    '"gemini-3.7-flash"',
    '"gemini-3.6-flash"',
    '"kimi-k3.1-pro"',
    '"kimi-k3.1-pro-highspeed"',
    '"glm-5.3"',
    '"glm-5.3-flash"',
    '"deepseek-v4.1-flash"',
    '"deepseek-flash"',
    '"MiniMax-M4"',
    '"MiniMax-M3.1-Flash"',
    '"claude-haiku-5-5"',
    // #929: LiteLLM-only models promoted into curated + edge so cloud account
    // views price them; these entries must never silently disappear again.
    '"claude-opus-4-5"',
    '"gpt-5.3-codex-spark"',
    '"gpt-6-luna"',
    '"muse-spark-1.2-contributor"',
    '"muse-spark-1.3-contributor"',
  ]) {
    assert.ok(block.includes(`${key}:`), `canonical table lost ${key}`);
  }

  // gpt-5.4-medium is NOT a SKU (reasoning-effort suffix); a stale exact
  // entry used to bill it at 60% of the real gpt-5.4 rate.
  assert.ok(
    !block.includes('"gpt-5.4-medium":'),
    "gpt-5.4-medium exact entry reintroduced — it must fall through to gpt-5.4",
  );

  // Specific matchers must precede their broader substring matchers.
  const order = (a, b) => {
    const ia = block.indexOf(a);
    const ib = block.indexOf(b);
    assert.ok(ia !== -1, `matcher missing: ${a}`);
    assert.ok(ib !== -1, `matcher missing: ${b}`);
    assert.ok(ia < ib, `matcher "${a}" must precede "${b}"`);
  };
  order('lower.includes("gpt-5.4-pro")', 'lower.includes("gpt-5.4")');
  order('lower.includes("gpt-5.1-codex-mini")', 'lower.includes("gpt-5.1")');
  order(
    'lower.includes("gemini-3") && lower.includes("pro")',
    'lower.includes("gemini-3"))',
  );
  order('lower.includes("kimi-k2.6")', 'lower.includes("kimi")');
  order('lower.includes("mimo-v2.5-pro")', 'lower.includes("mimo-v2.5")');
  order(
    'grok5Sku[1] ? "grok-5-beta-576k" : "grok-5-beta"',
    'lower.includes("grok-4.7") && lower.includes("fast")',
  );
  order(
    'lower.includes("grok-4.7") && lower.includes("fast")',
    'lower.includes("grok-4.7"))',
  );
  order('lower.includes("grok-4.7"))', 'lower.includes("grok-4.6"))');
  order(
    'lower.includes("grok-4.6") && lower.includes("fast")',
    'lower.includes("grok-4.6"))',
  );
  order('lower.includes("grok-4.6"))', 'lower.includes("grok-4.5"))');
  order(
    'lower.includes("grok-4.5") && lower.includes("fast")',
    'lower.includes("grok-4.5"))',
  );
  order('lower.includes("grok-4.5"))', 'lower.includes("grok-4"))');
  order('lower.includes("gemini-4-argon")', 'lower.includes("gemini-3"))');
  order('const gemini3Flash = lower.trim().match(/(?:^|[^a-z0-9])gemini-3[.-]([678])-flash(.*)$/);', 'lower.includes("gemini-3"))');
  order('/gemini-3\\.5-flash(?!-(?:cyber|tts|lite|image|live))/', 'lower.includes("gemini-3"))');
  order('lower.includes("kimi-k3.1-pro-highspeed")', 'lower.includes("kimi-k3.1-pro")');
  order('lower.includes("kimi-k3.1-pro")', 'lower.includes("kimi-k3")');
  order('lower.includes("kimi-k3")', 'lower.includes("kimi")');
  order('lower.includes("composer-2.5") && lower.includes("fast")', 'lower.includes("composer"))');
  order('/haiku-5[.-]5(?:$|[^0-9.])/', 'lower.includes("haiku"))');
  // GLM-5.3 Flash is a distinct cheap SKU ($0.15/$0.50 vs the flagship's
  // $1.4/$4.4); its matcher must precede the base glm-5.3 matcher (substring)
  // and glm-5.3 must precede glm-5, or flash rows bill at 6.7x.
  order('lower.includes("glm-5.3-flash")', 'lower.includes("glm-5.3")');
  order('lower.includes("glm-5.3")', 'lower.includes("glm-5")');
  // MiniMax-M3.1-Flash contains the minimax-m3 needle; M4 must also resolve
  // before the bare m3 matcher.
  order('lower.includes("minimax-m3.1-flash")', 'lower.includes("minimax-m3")');
  order('lower.includes("minimax-m3-1-flash")', 'lower.includes("minimax-m3")');
  order('lower.includes("minimax-m4")', 'lower.includes("minimax-m3")');
  // Fable 5.2 ($8/$40) must beat the broad fable matcher (Fable 5, $10/$50),
  // and the fast SKU must beat the 5.2 needle it starts with.
  order('/fable-5[.-]2-fast(?:$|[^0-9])/', '/fable-5[.-]2(?:$|[^0-9])/');
  order('/fable-5[.-]2(?:$|[^0-9])/', 'lower.includes("fable")');
  order('claude-fable-latest', '/fable-5[.-]2(?:$|[^0-9])/');
});

test("Claude Fable 5.2 prices at $8/$40 locally and in all cloud paths, ahead of Fable 5", () => {
  const { getModelPricing: localPricing, getModelPricingInfo } = require("../src/lib/pricing");
  const standard = { input: 8, output: 40, cache_read: 0.2, cache_write: 10 };
  const fast = { input: 16, output: 80, cache_read: 0.4, cache_write: 20 };
  const norm = (o) => ({
    input: o.input || 0,
    output: o.output || 0,
    cache_read: o.cache_read || 0,
    cache_write: o.cache_write || 0,
  });
  const standardIds = [
    "claude-fable-5-2",
    "claude-fable-5.2",
    "Claude Fable 5.2",
    "Fable 5.2",
    "anthropic/claude-fable-5.2",
    "anthropic/claude-fable-5.2-20261109",
    "anthropic/claude-fable-5-2",
    "vertex_ai/claude-fable-5-2@default",
    "github_copilot/claude-fable-5.2",
  ];
  const fastIds = ["claude-fable-5-2-fast", "claude-fable-5.2-fast", "azure_ai/claude-fable-5-2-fast"];
  // Floating alias. Anthropic docs checked 2026-11-10 do not pin it to 5.2.
  const unpriced = ["claude-fable-latest", "anthropic/claude-fable-latest", "bedrock/claude-fable-latest"];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of standardIds) {
      assert.deepEqual(norm(JSON.parse(JSON.stringify(edgePricing(model)))), standard, `${name}: ${model}`);
      const local = localPricing(model, { source: "claude" });
      for (const field of Object.keys(standard)) {
        assert.equal(local[field], standard[field], `local ${model}.${field}`);
      }
    }
    for (const model of fastIds) {
      assert.deepEqual(norm(JSON.parse(JSON.stringify(edgePricing(model)))), fast, `${name}: ${model}`);
      assert.equal(localPricing(model).input, fast.input, `local ${model}`);
    }
    for (const model of unpriced) {
      assert.deepEqual(
        norm(JSON.parse(JSON.stringify(edgePricing(model)))),
        { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        `${name}: ${model} must not inherit a Fable rate`,
      );
      assert.equal(getModelPricingInfo(model, { source: "claude" }).status, "unpriced", `local ${model}`);
    }
    // Fable 5 keeps its own rate on both sides.
    assert.equal(edgePricing("claude-fable-5").input, 10, `${name}: fable 5`);
    assert.equal(localPricing("claude-fable-5").input, 10);
    // Dated Fable 5 ids and fable-5-20 contain the digits of 5.2. They must
    // not take the 5.2 rate; with no other match they fall through to Fable 5
    // on the edge and stay unpriced locally (origin/main prices neither).
    for (const model of ["claude-fable-5-20250901", "claude-fable-5-20261109", "fable-5-20", "claude-fable-5-20"]) {
      assert.equal(edgePricing(model).input, 10, `${name}: ${model} must not bill at the 5.2 rate`);
      assert.equal(getModelPricingInfo(model).status, "unpriced", `local ${model}`);
    }
  }
});

test("models promoted from LiteLLM-only coverage price identically locally and in all cloud paths (#929)", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  const cases = [
    ["gpt-6-luna", { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 }],
    ["gpt-5.5", { input: 5, output: 30, cache_read: 0.5, cache_write: 0 }],
    ["gpt-5.4", { input: 2.5, output: 15, cache_read: 0.25, cache_write: 0 }],
    ["gpt-5.4-mini", { input: 0.75, output: 4.5, cache_read: 0.075, cache_write: 0 }],
    ["gpt-5.2", { input: 1.75, output: 14, cache_read: 0.175, cache_write: 0 }],
    ["gpt-5.3-codex-spark", { input: 1.75, output: 14, cache_read: 0.175, cache_write: 0 }],
    ["claude-opus-4-5", { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 }],
    ["claude-opus-4-6", { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 }],
    ["claude-sonnet-4-6", { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 }],
    ["gemini-3-flash-preview", { input: 0.5, output: 3, cache_read: 0.05, cache_write: 0 }],
    ["mimo-v2.5", { input: 0.4, output: 2, cache_read: 0.08, cache_write: 0 }],
    ["mimo-v2.5-pro", { input: 1, output: 3, cache_read: 0.2, cache_write: 0 }],
    ["muse-spark-1.2-contributor", { input: 0.1, output: 0.2, cache_read: 0.002, cache_write: 0 }],
    ["muse-spark-1.3-contributor", { input: 0.1, output: 0.2, cache_read: 0.002, cache_write: 0 }],
  ];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    // Edge entries may omit cache_write; treat a missing field as 0 so the
    // comparison stays about the rates, not about key presence.
    const norm = (o) => ({
      input: o.input || 0,
      output: o.output || 0,
      cache_read: o.cache_read || 0,
      cache_write: o.cache_write || 0,
    });
    for (const [model, expected] of cases) {
      assert.deepEqual(
        norm(JSON.parse(JSON.stringify(edgePricing(model)))),
        expected,
        `${name}: ${model}`,
      );
      const local = localPricing(model);
      for (const field of ["input", "output", "cache_read", "cache_write"]) {
        assert.equal(local[field] || 0, expected[field], `local ${model}.${field}`);
      }
    }
    // The paid Muse contributor entries must not swallow their -free SKUs.
    for (const model of [
      "muse-spark-1.2-contributor-free",
      "muse-spark-1.3-contributor-free",
    ]) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(edgePricing(model))),
        { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        `${name}: ${model}`,
      );
      assert.equal(localPricing(model).input, 0, `local ${model}`);
    }
  }
});

test("GPT-5.4 Pro snapshots price at the Pro rate locally and in all cloud paths (#929)", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  const pro = { input: 30, output: 180, cache_read: 3, cache_write: 0 };
  const norm = (o) => ({
    input: o.input || 0,
    output: o.output || 0,
    cache_read: o.cache_read || 0,
    cache_write: o.cache_write || 0,
  });
  // The qualified dated snapshot is the regression shape: the curated gpt-5.4
  // contained match used to capture it at the base $2.50/$15 rate before the
  // LiteLLM reverse lookup reached the Pro SKU, while edge billed 30/180.
  const variants = ["gpt-5.4-pro", "gpt-5.4-pro-2026-03-05", "openai/gpt-5.4-pro-2026-03-05"];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of variants) {
      assert.deepEqual(
        norm(JSON.parse(JSON.stringify(edgePricing(model)))),
        pro,
        `${name}: ${model}`,
      );
      const local = localPricing(model);
      for (const field of ["input", "output", "cache_read", "cache_write"]) {
        assert.equal(local[field] || 0, pro[field], `local ${model}.${field}`);
      }
    }
    // The base SKU stays distinct from Pro.
    assert.notDeepEqual(
      JSON.parse(JSON.stringify(edgePricing("gpt-5.4"))),
      JSON.parse(JSON.stringify(edgePricing("gpt-5.4-pro"))),
      `${name}: base gpt-5.4 must not bill at the Pro rate`,
    );
    assert.equal(localPricing("gpt-5.4").input, 2.5, "local base gpt-5.4");
  }
});

test("provider-qualified Muse ids price identically locally and in all cloud paths (zero on both sides today)", () => {
  // Qualified forms (LiteLLM-style `meta/…`, `opencode_go/…`) are priced on
  // NEITHER side: the local contained match only runs on the dot-restored form
  // and the LiteLLM snapshot carries no Muse keys, while edge resolves bare
  // exact keys only. Production rows (2026-01-01 → 2026-10-31) all report the
  // bare ids, so both sides agree at zero. Pin the agreement — if a qualified
  // matcher ever lands, it must land on both sides in the same change.
  const { getModelPricingInfo } = require("../src/lib/pricing");
  const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  const qualified = [
    "meta/muse-spark-1.2-contributor",
    "meta/muse-spark-1.3-contributor",
    "opencode_go/muse-spark-1.2-contributor",
  ];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of qualified) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(edgePricing(model))),
        zero,
        `${name}: ${model}`,
      );
      assert.equal(getModelPricingInfo(model, { source: "muse" }).status, "unpriced", `local ${model}`);
    }
    // Qualified free ids end in -free and stay free on both sides.
    assert.deepEqual(
      JSON.parse(JSON.stringify(edgePricing("meta/muse-spark-1.2-contributor-free"))),
      zero,
      `${name}: qualified free`,
    );
    assert.equal(
      getModelPricingInfo("meta/muse-spark-1.2-contributor-free", { source: "muse" }).status,
      "free",
      "local qualified free",
    );
  }
});

test("canonical pricing block retains the complete iFlytek MaaS source table", () => {
  const block = extractBlock(CANONICAL);
  const pricingMatch = block.match(
    /const IFLYTEK_MAAS_MODEL_PRICING:[^=]+ = (\{[\s\S]*?\n\});/,
  );
  assert.ok(pricingMatch, "iFlytek MaaS 定价必须使用 Record<string, Pricing> 对象");
  const edgePricing = vm.runInNewContext(`(${pricingMatch[1]})`);
  assert.deepEqual(
    JSON.parse(JSON.stringify(edgePricing)),
    curatedPricing.source_exact.acode,
    "Edge iFlytek MaaS 定价必须与 source_exact.acode 完全一致",
  );
  assert.equal(curatedPricing.source_alias?.acode, undefined, "定价配置不得维护 iFlytek MaaS displayName 映射");
  assert.ok(!block.includes("Array<readonly [string, string, number"), "iFlytek MaaS 定价不得使用位置型 tuple");
  assert.ok(!block.includes("MODEL_ALIASES"), "定价区块不得维护 displayName 到 service ID 的映射");
  assert.ok(!block.includes("IFLYTEK_MAAS_MODEL_NAMES"), "定价区块不得维护 displayName");
  assert.ok(!block.includes("getModelDisplayName"), "定价区块不得包含展示逻辑");
  assert.ok(block.includes('if (lower === "xsparkx2agent") return "xsparkx2";'));
  assert.ok(block.includes("return lower;"));
  assert.ok(block.includes('source.toLowerCase() === "acode"'));
  assert.ok(
    block.includes("if (iFlytekMaasPricing) return iFlytekMaasPricing;"),
    "iFlytek MaaS source misses must continue through public pricing",
  );
  assert.ok(
    !block.includes("return iFlytekMaasPricing || ZERO_PRICING;"),
    "iFlytek MaaS source misses must not return zero before public pricing",
  );
});

test("all edge pricing implementations leave unresolved AStudio routers unpriced", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const getModelPricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of [
      "auto", "something-auto", "astronclaw-auto", "future-auto",
      "glm-5.3-auto", " AUTO ", " Something-AUTO ",
    ]) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(getModelPricing(model, "ACODE"))),
        { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        `${name}: ${model}`,
      );
    }
    for (const [model, expected] of [
      ["xsparkx2agent", curatedPricing.source_exact.acode.xsparkx2],
      ["xopglm53", curatedPricing.source_exact.acode.xopglm53],
      ["spark-x2.6", { input: 0.13, output: 0.5, cache_read: 0.01, cache_write: 0.13 }],
      ["Spark-X2.6", { input: 0.13, output: 0.5, cache_read: 0.01, cache_write: 0.13 }],
      ["spark-x2.6-4b", { input: 0, output: 0, cache_read: 0, cache_write: 0 }],
      ["spark-x2.6-1.7b", { input: 0, output: 0, cache_read: 0, cache_write: 0 }],
    ]) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(getModelPricing(model, "acode"))),
        expected,
        `${name}: ${model}`,
      );
    }
    assert.deepEqual(getModelPricing("gpt-5.4", "acode"), getModelPricing("gpt-5.4"), name);
    assert.ok(getModelPricing("gpt-5.4", "acode").input > 0, name);
    assert.equal(getModelPricing("auto", "cursor").input, 1.25, name);
    assert.deepEqual(JSON.parse(JSON.stringify(getModelPricing("spark-x2.6", "cursor"))), { input: 0, output: 0, cache_read: 0, cache_write: 0 }, name);
  }
});

test("edge APIs preserve raw model IDs without display-name conversion", () => {
  for (const name of fs.readdirSync(path.join(ROOT, EDGE_DIR)).filter((file) => file.endsWith(".ts"))) {
    const source = readEdge(name);
    assert.ok(!source.includes("IFLYTEK_MAAS_MODEL_NAMES"), `${name}: Edge 不得维护 displayName`);
    assert.ok(!source.includes("getModelDisplayName"), `${name}: Edge 不得转换 model ID`);
  }

  for (const [name, pattern] of MODEL_API_CALL_SITES) {
    assert.match(readEdge(name), pattern, `${name}: raw model ID call site missing`);
  }
});

test("all cloud cost paths avoid double-billing Acode reasoning tokens", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const source = readEdge(name);
    assert.match(
      source,
      /(?:row\.source|src) === "codex" \|\| (?:row\.source|src) === "acode" \|\| (?:row\.source|src) === "every-code"/,
      `${name}: Acode reasoning tokens must already be included in output`,
    );
    assert.ok(
      source.includes('if ((row.source || "").toLowerCase() === "acode") return pricing;'),
      `${name}: AStudio source prices must bypass generic DeepSeek time pricing`,
    );
  }
});

test("all cloud cost paths keep Pi Copilot subscription rows at zero cost", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const source = readEdge(name);
    assert.ok(source.includes('"pi-github-copilot"'), `${name}: Pi Copilot source missing`);
    assert.ok(source.includes('"pi-copilot"'), `${name}: Pi Copilot alias missing`);
    assert.match(source,
      /if \(row\.source === "pi-github-copilot" \|\| row\.source === "pi-copilot"\) return 0;/,
      `${name}: subscription rows must bypass model pricing`);

  }
});

test("all cloud cost paths distinguish local usage from metered Unsloth providers", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const source = readEdge(name);
    assert.ok(source.includes('"lmstudio"'), `${name}: LM Studio zero-cost guard missing`);
    assert.ok(
      source.includes('__tokentracker_unpriced_unsloth_model__'),
      `${name}: Unsloth local/unpriced model guard missing`,
    );
    assert.match(
      source,
      /\^\(local\|unpriced\)\\\//,
      `${name}: Unsloth guard must cover local and ambiguous provider routes`,
    );
    assert.match(
      source,
      /String\(row\.model \|\| (?:""|"unknown")\)\.trim\(\)/,
      `${name}: model must be trimmed before the Unsloth pricing guard`,
    );
  }
});

test("all cloud cost paths only prefer provider-reported costs for authoritative sources", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const source = readEdge(name);
    assert.ok(source.includes("total_cost_usd"), `${name}: reported cost field missing`);
    assert.ok(source.includes("reportedCost"), `${name}: reported cost branch missing`);
    assert.match(
      source,
      /const SOURCES_WITH_AUTHORITATIVE_COST = new Set\(\["grok", "cline"\]\);/,
      `${name}: authoritative cost sources must be explicitly allowlisted`,
    );
    assert.match(
      source,
      /SOURCES_WITH_AUTHORITATIVE_COST\.has\((?:row\.source|src)\)[\s\S]*?Number\.isFinite\(reportedCost\)[\s\S]*?reportedCost > 0/,
      `${name}: positive reported cost must be gated by source`,
    );
  }
});

for (const name of [CANONICAL, ...MIRRORS]) {
  test(`Command Code model-table estimates agree locally and in ${name}`, () => {
    const source = readEdge(name);
    const allowlist = source.match(/const SOURCES_WITH_AUTHORITATIVE_COST = new Set\([^;]+\);/);
    assert.ok(allowlist, `${name}: cost source allowlist exists`);
    let costFunction = source.match(/\nfunction computeRowCost\([\s\S]*?\n\}/)?.[0];
    if (!costFunction) {
      assert.equal(name, "tokentracker-account-model-breakdown.ts");
      const costBlock = source.match(/    const unslothUnpriced = src === "unsloth"[\s\S]*?1_000_000;/);
      assert.ok(costBlock, "model breakdown per-row cost block exists");
      costFunction = `function computeRowCost(row) {
        const src = row.source || "unknown";
        const mdl = String(row.model || "unknown").trim() || "unknown";
        const ma = { totalCostUsd: 0 };
        ${costBlock[0]}
        return ma.totalCostUsd;
      }`;
    }
    const { code } = transformSync([
      allowlist[0], extractBlock(name), extractRowPricing(name), costFunction,
    ].join("\n"), { loader: "ts", target: "es2020" });
    const edgeCost = vm.runInNewContext(`${code}\ncomputeRowCost;`);
    const { computeRowCost: localCost } = require("../src/lib/pricing");
    for (const [model, expected] of [
      ["claude-sonnet-4-6", 0.0009675],
      ["claude-opus-5-5", 0.00117],
      ["claude-opus-5.5", 0.00117],
      ["claude-sonnet-5", 0.000645],
      ["claude-sonnet-5-5", 0.000585],
      ["k3-256k", 0.00078],
      ["glm-4.7-flash", 0],
      ["zzzz-fixture-unknown-123xyz", 0],
    ]) {
      for (const total_cost_usd of [999, 0, undefined]) {
        const row = {
          source: "command-code", model, input_tokens: 100, output_tokens: 20,
          cached_input_tokens: 600, cache_creation_input_tokens: 50, reasoning_output_tokens: 0,
          total_cost_usd,
        };
        assert.equal(edgeCost(row), expected, `${name}: ${model} ignores CLI display estimates`);
        assert.equal(localCost(row), expected, `local: ${model} matches edge pricing`);
        const omo = { ...row, source: "omo", reasoning_output_tokens: 10 };
        assert.equal(edgeCost(omo), localCost(omo), `${name}: OmO reasoning remains a subset`);
        const claude = { ...row, source: "claude", output_tokens: 10, reasoning_output_tokens: 10 };
        assert.equal(edgeCost(claude), localCost(claude), `${name}: Claude reasoning remains disjoint`);
        for (const local of ["ollama", "mlx"]) {
          const localRow = { ...row, source: local };
          assert.equal(edgeCost(localRow), 0, `${name}: ${local} rows are never priced`);
          assert.equal(localCost(localRow), 0, `local: ${local} rows are never priced`);
        }
      }
    }
  });
}

test("all cloud cost paths keep Cline :free models at zero", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const getModelPricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of ["deepseek/deepseek-r1:free", "cline-free/deepseek-v4.1-flash", "cline-pass/glm-5.3"]) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(getModelPricing(model, "cline"))),
        { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        `${name}: ${model}`,
      );
    }
  }
});

test("all cloud cost paths keep OpenCode -free models at zero", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const getModelPricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    assert.deepEqual(
      JSON.parse(JSON.stringify(getModelPricing("deepseek-v4.1-flash-free", "opencode"))),
      { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      name,
    );
    assert.ok(getModelPricing("deepseek-v4.1-flash", "opencode").input > 0, name);
  }
});

test("Kimi K2.8 Preview aliases stay unpriced locally and in all cloud paths (#766)", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  const aliases = ["k2.8", "kimicoding", "kimi-k2.8", "kimicoding/k2.8"];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of aliases) {
      assert.equal(localPricing(model).input, 0, model);
      assert.deepEqual(
        JSON.parse(JSON.stringify(edgePricing(model))),
        { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        `${name}: ${model}`,
      );
    }
    // Sibling priced models still resolve.
    assert.ok(edgePricing("kimi-k2.5").input > 0, name);
    assert.ok(edgePricing("kimi-for-coding").input > 0, name);
  }
});

test("WorkBuddy AI auto routing stays unpriced across local and cloud paths", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const model of ["auto", " AUTO "]) {
      assert.equal(localPricing(model, { source: "workbuddy-ai" }).input, 0);
      assert.equal(edgePricing(model, "workbuddy-ai").input, 0, name);
    }
    assert.equal(edgePricing("gpt-6-astra", "workbuddy-ai").input, 10, name);
  }
});

test("all cloud cost paths retain DeepSeek V4 peak/off-peak pricing tiers", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const source = readEdge(name);
    assert.ok(source.includes('function getRowPricing('), `${name}: row pricing helper missing`);
    assert.ok(source.includes('pricing_tier === "off_peak"'), `${name}: off-peak tier missing`);
    assert.ok(source.includes('hour >= 1 && hour < 4'), `${name}: first peak window missing`);
    assert.ok(source.includes('hour >= 6 && hour < 10'), `${name}: second peak window missing`);
    assert.ok(
      source.includes("Date.UTC(2026, 7, 22, 16, 0, 0)"),
      `${name}: Beijing weekend off-peak rule missing`,
    );
    assert.ok(
      source.includes("timestamp + 8 * 60 * 60 * 1000).getUTCDay()"),
      `${name}: weekend must be read in Beijing time, not on the raw UTC instant`,
    );
  }
  // getRowPricing carries the tier logic and is copied by hand like the pricing
  // block above, so hold it to the same byte-identical rule. Substring checks
  // alone let one file's window drift while every assertion still passes.
  const canonicalRow = extractRowPricing(CANONICAL);
  for (const name of MIRRORS) {
    assert.strictEqual(
      extractRowPricing(name),
      canonicalRow,
      `${name} getRowPricing drifted from ${CANONICAL} — copy the canonical function over verbatim`,
    );
  }
  const breakdown = readEdge("tokentracker-account-model-breakdown.ts");
  assert.match(
    breakdown,
    /ma\.totalCostUsd \+= computeRowCost\(row\)/,
    "model breakdown must price each pricing-tier row before collapsing models",
  );
});

test("Kimi K3.1 Pro / Highspeed priced distinctly from kimi-k3 locally and in all cloud paths", () => {
  const { getModelPricing: localPricing } = require("../src/lib/pricing");
  const cases = [
    ["kimi-k3.1-pro", { input: 2, output: 10, cache_read: 0.2, cache_write: 2 }],
    ["k3.1pro", { input: 2, output: 10, cache_read: 0.2, cache_write: 2 }],
    ["kimi-k3.1-pro-highspeed", { input: 4, output: 20, cache_read: 0.2, cache_write: 4 }],
    ["moonshot/kimi-k3.1-pro-highspeed", { input: 4, output: 20, cache_read: 0.2, cache_write: 4 }],
  ];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);
    for (const [model, rates] of cases) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(edgePricing(model))),
        rates,
        `${name}: ${model}`,
      );
      assert.equal(localPricing(model).input, rates.input, `local ${model}`);
      assert.equal(localPricing(model).output, rates.output, `local ${model}`);
    }
    assert.notDeepEqual(
      JSON.parse(JSON.stringify(edgePricing("kimi-k3.1-pro"))),
      JSON.parse(JSON.stringify(edgePricing("kimi-k3"))),
      `${name}: k3.1-pro must not inherit kimi-k3`,
    );
    for (const argon of ["gemini-4-argon", "gemini-4-argon-b", "gemini-4-argon-trial", "gemini-4.argon-b"]) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(edgePricing(argon))),
        { input: 2, output: 10, cache_read: 0.1, cache_write: 0 },
        `${name}: ${argon}`,
      );
      assert.equal(localPricing(argon, { at: "2026-11-30T23:59:59Z" }).input, 2, `local ${argon}`);
      assert.equal(localPricing(argon, { at: "2026-11-30T23:59:59Z" }).output, 10, `local ${argon}`);
      assert.equal(localPricing(argon, { at: "2026-11-30T23:59:59Z" }).cache_read, 0.1, `local ${argon}`);
    }
    for (const flash of ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"]) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(edgePricing(flash))),
        { input: 0.75, output: 3.75, cache_read: 0.075 },
        `${name}: ${flash}`,
      );
      assert.equal(localPricing(flash, { at: "2026-12-31T00:00:00Z" }).input, 0.75, `local ${flash}`);
      assert.equal(localPricing(flash, { at: "2026-12-31T00:00:00Z" }).output, 3.75, `local ${flash}`);
      assert.notDeepEqual(
        JSON.parse(JSON.stringify(edgePricing(flash))),
        JSON.parse(JSON.stringify(edgePricing("gemini-3-flash-preview"))),
        `${name}: ${flash} must not inherit gemini-3-flash-preview`,
      );
    }
    assert.deepEqual(
      JSON.parse(JSON.stringify(edgePricing("gemini-3.8-flash-n"))),
      { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      `${name}: gemini-3.8-flash-n must stay unpriced`,
    );
    assert.equal(localPricing("gemini-3.8-flash-n", { source: "antigravity" }).input, 0);
    assert.deepEqual(
      JSON.parse(JSON.stringify(edgePricing("gemini-3.8-flash-high"))),
      { input: 0.75, output: 3.75, cache_read: 0.075 },
      `${name}: gemini-3.8-flash-high keeps the published Flash rate`,
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(edgePricing("gemini-3.5-flash"))),
      { input: 1.5, output: 9, cache_read: 0.15 },
      `${name}: gemini-3.5-flash`,
    );
    assert.equal(localPricing("gemini-3.5-flash").input, 1.5);
    assert.equal(localPricing("gemini-3.5-flash").output, 9);
    assert.notDeepEqual(
      JSON.parse(JSON.stringify(edgePricing("gemini-3.5-flash"))),
      JSON.parse(JSON.stringify(edgePricing("gemini-3-flash-preview"))),
      `${name}: gemini-3.5-flash must not inherit gemini-3-flash-preview`,
    );
    assert.deepEqual(
      JSON.parse(JSON.stringify(edgePricing("gemini-3.5-flash-n"))),
      { input: 1.5, output: 9, cache_read: 0.15 },
      `${name}: gemini-3.5-flash-n keeps the LiteLLM/fuzzy-aligned 3.5 Flash rate`,
    );
  }
});

test("Antigravity -control, -tiered, -minimal, and gpt-oss-120b variants stay in local/cloud parity", () => {
  const { getModelPricing: localPricing, getModelPricingInfo } = require("../src/lib/pricing");
  const { lookupPricing } = require("../src/lib/pricing/matcher");
  const norm = (o) => ({
    input: o.input || 0,
    output: o.output || 0,
    cache_read: o.cache_read || 0,
    cache_write: o.cache_write || 0,
  });
  const neon = { input: 3, output: 15, cache_read: 0.15, cache_write: 0 };
  const hydrogen = { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 };
  const carbon = { input: 2, output: 10, cache_read: 0.1, cache_write: 0 };
  const flash3 = { input: 0.75, output: 3.75, cache_read: 0.075, cache_write: 0 };
  const gptOss = { input: 2.5, output: 10, cache_read: 0, cache_write: 0 };
  const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

  const pricedCases = [
    ["gemini-4-neon-control", neon],
    ["gemini-4-neon-tiered", neon],
    ["gemini-4-neon-xhigh-control", neon],
    ["gemini-4-neon-control-xhigh", neon],
    ["gemini-4-neon-tiered-high", neon],
    ["gemini-4-neon-minimal", neon],
    ["gemini-4.neon-control", neon],
    ["gemini-4-hydrogen-control", hydrogen],
    ["gemini-4-hydrogen-tiered", hydrogen],
    ["gemini-4-hydrogen-tiered-high", hydrogen],
    ["gemini-4-hydrogen-high-tiered", hydrogen],
    ["gemini-4-hydrogen-minimal", hydrogen],
    ["gemini-4-hydrogen-tiered-minimal", hydrogen],
    ["gemini-4.hydrogen-tiered", hydrogen],
    ["gemini-4-carbon-control", carbon],
    ["gemini-4-carbon-tiered", carbon],
    ["gemini-4-carbon-control-low", carbon],
    ["gemini-4-carbon-high-control", carbon],
    ["gemini-4-carbon-minimal", carbon],
    ["gemini-3.8-flash-control", flash3],
    ["gemini-3.8-flash-tiered", flash3],
    ["gemini-3.7-flash-control", flash3],
    ["gemini-3.6-flash-control", flash3],
    ["gemini-3-8-flash-control", flash3],
    ["google-gemini-3.8-flash-control", flash3],
    ["gemini-3.7-flash-tiered", flash3],
    ["gemini-3.7-flash-tiered-high", flash3],
    ["gemini-3.8-flash-minimal", flash3],
  ];

  const unpricedCases = [
    "gemini-4-neon-lite",
    "gemini-4-neon-cyber",
    "gemini-4-neon-for-cyber",
    "gemini-4-neon-batch",
    "gemini-4-neon-flex",
    "gemini-4-neon-priority",
    "gemini-4-neon-control-cyber",
    "gemini-4-neon-control-lite",
    "gemini-4-neon-control-priority",
    "gemini-4-neon-control-foo",
    "gemini-4-neon-control-control",
    "gemini-4-neon-tiered-tiered",
    "gemini-4-neon-control-tiered",
    "gemini-4-neon-tiered-control",
    "gemini-4-neon-control-high-control",
    "gemini-4-hydrogen-lite",
    "gemini-4-hydrogen-tiered-lite",
    "gemini-4-hydrogen-tiered-batch",
    "gemini-4-hydrogen-tiered-high-tiered",
    "gemini-4-hydrogen-sonar",
    "gemini-4-carbon-cyber-permissive",
    "gemini-4-carbon-control-cyber",
    "gemini-4-carbon-control-low-tiered",
    "gemini-3.8-flash-n",
    "gemini-3-8-flash-n",
    "google-gemini-3.8-flash-n",
    "gemini-3.8-flash-cyber",
    "gemini-3.8-flash-control-cyber",
    "gemini-3.8-flash-control-lite",
    "gemini-3.8-flash-control-control",
    "gemini-3.8-flash-tiered-control",
    "gemini-3.8-flash-control-high-control",
    "gemini-3.7-flash-tiered-n",
    "gemini-pro-orchestrator",
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator-argon",
    "gemini-flash-worker-agy",
  ];

  // Simulate a live LiteLLM cache carrying bare Gemini 3.x/4 keys so we prove
  // guarded suffixes cannot leak through Step 6 reverse-substring matching.
  const liveLitellm = {
    "gemini-4-neon": { input: 3, output: 15, cache_read: 0.15 },
    "gemini-4-hydrogen": { input: 1.5, output: 7.5, cache_read: 0.075 },
    "gemini-4-carbon": { input: 2, output: 10, cache_read: 0.1 },
    "gemini-3.8-flash": { input: 0.75, output: 3.75, cache_read: 0.075 },
    "gemini-3.7-flash": { input: 0.75, output: 3.75, cache_read: 0.075 },
    "gemini-3.6-flash": { input: 0.75, output: 3.75, cache_read: 0.075 },
  };

  for (const name of [CANONICAL, ...MIRRORS]) {
    const { code } = transformSync(extractBlock(name), { loader: "ts", target: "es2020" });
    const edgePricing = vm.runInNewContext(`${code}\ngetModelPricing;`);

    for (const [model, expected] of pricedCases) {
      assert.deepEqual(norm(JSON.parse(JSON.stringify(edgePricing(model, "antigravity")))), expected, `${name}: ${model}`);
      for (const source of ["antigravity", "cursor", undefined]) {
        const local = localPricing(model, { source, at: expected === carbon ? "2026-11-30T23:59:59Z" : "2026-12-31T00:00:00Z" });
        assert.deepEqual(norm(local), expected, `local(${source || "default"}) ${model}`);
        assert.equal(getModelPricingInfo(model, { source, at: expected === carbon ? "2026-11-30T23:59:59Z" : "2026-12-31T00:00:00Z" }).status, "priced", `status(${source || "default"}) ${model}`);
      }
    }

    for (const model of unpricedCases) {
      assert.deepEqual(norm(JSON.parse(JSON.stringify(edgePricing(model, "antigravity")))), zero, `${name}: ${model} must stay unpriced`);
      assert.equal(getModelPricingInfo(model, { source: "antigravity" }).status, "unpriced", `local ${model} must stay unpriced`);
      assert.equal(lookupPricing(model, { curated: curatedPricing, litellm: liveLitellm, source: "antigravity" }).hit, false, `live-litellm ${model} must not leak`);
      assert.equal(lookupPricing(model, { curated: curatedPricing, litellm: liveLitellm }).hit, false, `live-litellm(default) ${model} must not leak`);
    }

    // Source-scoped Antigravity gpt-oss-120b parity.
    for (const model of [
      "gpt-oss-120b",
      "gpt-oss-120b-medium",
      "gpt-oss-120b-control",
      "gemini-gpt-oss-120b",
      "gemini-gpt-oss-120b-medium",
    ]) {
      assert.deepEqual(norm(JSON.parse(JSON.stringify(edgePricing(model, "antigravity")))), gptOss, `${name}: antigravity ${model}`);
      assert.deepEqual(norm(localPricing(model, { source: "antigravity" })), gptOss, `local antigravity ${model}`);
      assert.deepEqual(norm(JSON.parse(JSON.stringify(edgePricing(model, "openrouter")))), zero, `${name}: openrouter ${model} stays unpriced`);
      assert.deepEqual(norm(JSON.parse(JSON.stringify(edgePricing(model, "")))), zero, `${name}: unscoped ${model} stays unpriced`);
    }
    for (const model of ["gpt-oss-120b-free", "gemini-gpt-oss-120b-free"]) {
      assert.deepEqual(norm(JSON.parse(JSON.stringify(edgePricing(model, "antigravity")))), zero, `${name}: ${model} stays zero`);
      assert.deepEqual(norm(localPricing(model, { source: "antigravity" })), zero, `local ${model} stays zero`);
      assert.equal(getModelPricingInfo(model, { source: "antigravity" }).status, "free", `local ${model} status is free`);
    }
    for (const model of ["gpt-oss-120b-batch", "gemini-gpt-oss-120b-batch", "gpt-oss-120b-unknown", "gpt-oss-120b-control-control"]) {
      assert.deepEqual(norm(JSON.parse(JSON.stringify(edgePricing(model, "antigravity")))), zero, `${name}: ${model} stays unpriced`);
      assert.equal(getModelPricingInfo(model, { source: "antigravity" }).status, "unpriced", `local ${model} stays unpriced`);
    }
    for (const model of [
      "cline-free/gemini-3.8-flash-n",
      "cline-pass/gemini-3.8-flash-n",
      "cline-free/gemini-3.8-flash-control",
      "cline-pass/google/gemini-3.7-flash-lite",
    ]) {
      assert.deepEqual(norm(JSON.parse(JSON.stringify(edgePricing(model, "cline")))), zero, `${name}: ${model} stays zero`);
      assert.deepEqual(norm(localPricing(model, { source: "cline" })), zero, `local ${model} stays zero`);
      assert.equal(getModelPricingInfo(model, { source: "cline" }).status, "free", `local ${model} status is free`);
    }
  }

  // Cloudflare Worker parity: production https://api.tokentracker.cc runs
  // report-pricing.ts (account endpoints) and report-public-pricing.ts
  // (leaderboard/profile endpoints).
  const loadWorkerModule = (relPath) => {
    const out = buildSync({
      entryPoints: [path.join(ROOT, "cloudflare/worker/src", relPath)],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "node",
    });
    const sandbox = { module: { exports: {} }, exports: {}, console };
    vm.runInNewContext(out.outputFiles[0].text, sandbox);
    return sandbox.module.exports;
  };
  const loadWorkerPricingBlock = (fileName, pricingIdent, modelPricing) => {
    const src = fs.readFileSync(path.join(ROOT, "cloudflare/worker/src", fileName), "utf8");
    const start = src.indexOf(`const ${pricingIdent}`);
    const fn = src.indexOf("\nfunction getModelPricing(", start);
    const end = src.indexOf("\n}", fn);
    assert.ok(start >= 0 && fn >= 0 && end >= 0, `${fileName}: pricing block missing`);
    const { code } = transformSync(src.slice(start, end + 3), { loader: "ts", format: "cjs" });
    const sandbox = {
      module: { exports: {} },
      exports: {},
      console,
      MODEL_PRICING: modelPricing,
      ZERO_PRICING: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      IFLYTEK_MAAS_MODEL_PRICING: {},
      normalizeIFlytekMaasModel(model) { return String(model || "").toLowerCase(); },
    };
    vm.runInNewContext(`${code}\nmodule.exports = { ${pricingIdent}, getModelPricing };`, sandbox);
    return sandbox.module.exports;
  };
  const workerAccountMod = loadWorkerModule("report-pricing.ts");
  const workerPublicMod = loadWorkerModule("report-public-pricing.ts");
  const workerAccount = loadWorkerPricingBlock("report-pricing.ts", "MODEL_PRICING");
  const workerPublic = loadWorkerPricingBlock(
    "report-public-pricing.ts",
    "PUBLIC_MODEL_PRICING",
    workerAccount.MODEL_PRICING,
  );
  const oneMRow = (model, source = "antigravity") => ({
    bucket: "",
    source,
    model,
    pricing_tier: "peak",
    conversations: 1,
    total_tokens: 3_000_000,
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  });
  const expectedOneMCost = (r) => r.input + r.output + r.cache_read;

  for (const [model, expected] of pricedCases) {
    assert.deepEqual(
      norm(JSON.parse(JSON.stringify(workerAccount.getModelPricing(model, "antigravity")))),
      expected,
      `worker report-pricing: ${model}`,
    );
    const usagePricing = workerAccountMod.getUsageModelPricing(model, "antigravity", expected === carbon ? "2026-11-30T23:59:59Z" : "2026-12-31T00:00:00Z");
    assert.equal(usagePricing.status, "priced", `worker getUsageModelPricing status: ${model}`);
    assert.deepEqual(norm(usagePricing), expected, `worker getUsageModelPricing rates: ${model}`);
    assert.ok(
      Math.abs(workerAccountMod.computeRowCost(oneMRow(model, "antigravity")) - expectedOneMCost(expected)) < 1e-9,
      `worker computeRowCost: ${model}`,
    );
  }

  for (const model of unpricedCases) {
    assert.deepEqual(
      norm(JSON.parse(JSON.stringify(workerAccount.getModelPricing(model, "antigravity")))),
      zero,
      `worker report-pricing: ${model} must stay unpriced`,
    );
    assert.equal(
      workerAccountMod.getUsageModelPricing(model, "antigravity", "2026-12-31T00:00:00Z").status,
      "unpriced",
      `worker getUsageModelPricing: ${model} must stay unpriced`,
    );
    assert.equal(
      workerAccountMod.computeRowCost(oneMRow(model, "antigravity")),
      0,
      `worker computeRowCost: ${model} must stay zero`,
    );
  }

  // Public leaderboard/profile pricing: Gemini 4 -control/-tiered variants and
  // source-scoped antigravity gpt-oss-120b match account pricing; Gemini 3.6/3.7/3.8
  // Flash remain intentionally omitted from PUBLIC_MODEL_PRICING to keep historical
  // public cost calculations stable (falling through to gemini-3-flash-preview).
  const flash3Preview = { input: 0.5, output: 3, cache_read: 0.05, cache_write: 0 };
  for (const flashKey of ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"]) {
    assert.equal(workerPublic.PUBLIC_MODEL_PRICING[flashKey], undefined, `public keeps ${flashKey} deleted`);
  }
  for (const [model, expected] of pricedCases) {
    const publicExpected = /gemini-3[.-][678]-flash/.test(model) ? flash3Preview : expected;
    assert.deepEqual(
      norm(JSON.parse(JSON.stringify(workerPublic.getModelPricing(model, "antigravity")))),
      publicExpected,
      `worker report-public-pricing: ${model}`,
    );
    assert.ok(
      Math.abs(workerPublicMod.publicRowCost(oneMRow(model, "antigravity")) - expectedOneMCost(publicExpected)) < 1e-9,
      `worker publicRowCost: ${model}`,
    );
  }
  for (const model of unpricedCases.filter((m) => !/gemini-3[.-][678]-flash/.test(m))) {
    assert.deepEqual(
      norm(JSON.parse(JSON.stringify(workerPublic.getModelPricing(model, "antigravity")))),
      zero,
      `worker report-public-pricing: ${model} must stay unpriced`,
    );
    assert.equal(
      workerPublicMod.publicRowCost(oneMRow(model, "antigravity")),
      0,
      `worker publicRowCost: ${model} must stay zero`,
    );
  }

  for (const model of [
    "gpt-oss-120b",
    "gpt-oss-120b-medium",
    "gpt-oss-120b-control",
    "gemini-gpt-oss-120b",
    "gemini-gpt-oss-120b-medium",
  ]) {
    assert.deepEqual(
      norm(JSON.parse(JSON.stringify(workerAccount.getModelPricing(model, "antigravity")))),
      gptOss,
      `worker report-pricing: antigravity ${model}`,
    );
    assert.deepEqual(
      norm(JSON.parse(JSON.stringify(workerPublic.getModelPricing(model, "antigravity")))),
      gptOss,
      `worker report-public-pricing: antigravity ${model}`,
    );
    assert.ok(
      Math.abs(workerAccountMod.computeRowCost(oneMRow(model, "antigravity")) - expectedOneMCost(gptOss)) < 1e-9,
      `worker computeRowCost: antigravity ${model}`,
    );
    assert.ok(
      Math.abs(workerPublicMod.publicRowCost(oneMRow(model, "antigravity")) - expectedOneMCost(gptOss)) < 1e-9,
      `worker publicRowCost: antigravity ${model}`,
    );
    for (const otherSource of ["openrouter", "cursor", ""]) {
      assert.deepEqual(
        norm(JSON.parse(JSON.stringify(workerAccount.getModelPricing(model, otherSource)))),
        zero,
        `worker report-pricing: ${otherSource || "unscoped"} ${model} stays unpriced`,
      );
      assert.deepEqual(
        norm(JSON.parse(JSON.stringify(workerPublic.getModelPricing(model, otherSource)))),
        zero,
        `worker report-public-pricing: ${otherSource || "unscoped"} ${model} stays unpriced`,
      );
      assert.equal(
        workerAccountMod.computeRowCost(oneMRow(model, otherSource)),
        0,
        `worker computeRowCost: ${otherSource || "unscoped"} ${model} stays zero`,
      );
      assert.equal(
        workerPublicMod.publicRowCost(oneMRow(model, otherSource)),
        0,
        `worker publicRowCost: ${otherSource || "unscoped"} ${model} stays zero`,
      );
    }
  }

  for (const model of [
    "gpt-oss-120b-free",
    "gemini-gpt-oss-120b-free",
    "gpt-oss-120b-batch",
    "gemini-gpt-oss-120b-batch",
    "gpt-oss-120b-flex",
    "gpt-oss-120b-unknown",
    "gpt-oss-120b-control-control",
    "gemini-gpt-oss-120b-tiered-control",
    "gemini-4-neon-free",
    "gemini-4-neon-control-free",
    "gemini-3.8-flash-free",
  ]) {
    assert.deepEqual(
      norm(JSON.parse(JSON.stringify(workerAccount.getModelPricing(model, "antigravity")))),
      zero,
      `worker report-pricing: ${model} stays zero`,
    );
    assert.deepEqual(
      norm(JSON.parse(JSON.stringify(workerPublic.getModelPricing(model, "antigravity")))),
      zero,
      `worker report-public-pricing: ${model} stays zero`,
    );
    assert.equal(workerAccountMod.computeRowCost(oneMRow(model, "antigravity")), 0, `worker computeRowCost: ${model}`);
    assert.equal(workerPublicMod.publicRowCost(oneMRow(model, "antigravity")), 0, `worker publicRowCost: ${model}`);
  }

  for (const model of [
    "cline-free/gemini-3.8-flash-n",
    "cline-pass/gemini-3.8-flash-n",
    "cline-free/gemini-3.8-flash-control",
    "cline-pass/google/gemini-3.7-flash-lite",
    "cline-free/gemini-4-neon-control",
    "cline-pass/gemini-4-neon-tiered",
  ]) {
    assert.deepEqual(
      norm(JSON.parse(JSON.stringify(workerAccount.getModelPricing(model, "cline")))),
      zero,
      `worker report-pricing: ${model} stays zero`,
    );
    assert.deepEqual(
      norm(JSON.parse(JSON.stringify(workerPublic.getModelPricing(model, "cline")))),
      zero,
      `worker report-public-pricing: ${model} stays zero`,
    );
    assert.equal(workerAccountMod.getUsageModelPricing(model, "cline").status, "free", `worker status: ${model}`);
    assert.equal(workerAccountMod.computeRowCost(oneMRow(model, "cline")), 0, `worker computeRowCost: ${model}`);
    assert.equal(workerPublicMod.publicRowCost(oneMRow(model, "cline")), 0, `worker publicRowCost: ${model}`);
  }
});

test("LongCat-2.5 and Hy4.1 flash stay in parity across local, edge, and Worker pricing without falling back to longcat-2.0 or hy4-preview", () => {
  const localPricing = require("../src/lib/pricing");
  const cases = [
    {
      models: ["longcat-2.5", "LongCat-2.5", "meituan/longcat-2.5"],
      expected: { input: 0.3, output: 1.2, cache_read: 0.006, cache_write: 0.3 },
    },
    {
      models: ["longcat-2.0"],
      expected: { input: 0.278, output: 1.111, cache_read: 0.00556, cache_write: 0.278 },
    },
    {
      models: ["hy4-flash", "hy4-flash-agent", "HY4-FLASH", "tencent/hy4-flash"],
      expected: { input: 0.069, output: 0.278, cache_read: 0.00278, cache_write: 0.069 },
    },
    {
      models: ["hy4-preview", "hy4-preview-agent"],
      expected: { input: 0.833, output: 2.5, cache_read: 0.042, cache_write: 0.833 },
    },
  ];
  const pick = (r) => ({
    input: r.input,
    output: r.output,
    cache_read: r.cache_read,
    cache_write: r.cache_write,
  });

  const edgeFiles = [CANONICAL, ...MIRRORS];
  const edgeGetPricing = edgeFiles.map((name) => {
    const script = transformSync(extractBlock(name), { loader: "ts", format: "cjs" }).code;
    const ctx = vm.createContext({});
    vm.runInContext(script, ctx);
    return [name, ctx.getModelPricing];
  });

  for (const { models, expected } of cases) {
    for (const model of models) {
      assert.deepStrictEqual(pick(localPricing.getModelPricing(model)), expected, `local: ${model}`);
      for (const [name, fn] of edgeGetPricing) {
        assert.deepStrictEqual(pick(fn(model)), expected, `${name}: ${model}`);
      }
    }
  }
});

test("Grok 5 Beta and Grok 5 Beta 576k stay in parity across local, edge, and Worker pricing without collapsing 576k", () => {
  const localPricing = require("../src/lib/pricing");
  const cases = [
    {
      models: [
        "grok-5-beta",
        "xai/grok-5-beta",
        "Grok 5 Beta",
        "grok-5-beta-low",
        "grok-5-beta-medium",
        "grok-5-beta-high",
        "grok-5-beta-max",
        "grok-5-beta-thinking",
      ],
      expected: { input: 1, output: 3, cache_read: 0.1, cache_write: 0 },
    },
    {
      models: [
        "grok-5-beta-576k",
        "xai/grok-5-beta-576k",
        "Grok 5 Beta 576k",
        "grok-5-beta-576k-low",
        "grok-5-beta-576k-medium",
        "grok-5-beta-576k-high",
        "grok-5-beta-576k-max",
        "grok-5-beta-576k-thinking",
      ],
      expected: { input: 2, output: 6, cache_read: 0.2, cache_write: 0 },
    },
  ];
  const pick = (r) => ({
    input: r.input,
    output: r.output,
    cache_read: r.cache_read,
    cache_write: r.cache_write || 0,
  });

  const edgeFiles = [CANONICAL, ...MIRRORS];
  const edgeGetPricing = edgeFiles.map((name) => {
    const script = transformSync(extractBlock(name), { loader: "ts", format: "cjs" }).code;
    const ctx = vm.createContext({});
    vm.runInContext(script, ctx);
    return [name, ctx.getModelPricing];
  });

  for (const { models, expected } of cases) {
    for (const model of models) {
      assert.deepStrictEqual(pick(localPricing.getModelPricing(model)), expected, `local: ${model}`);
      for (const [name, fn] of edgeGetPricing) {
        assert.deepStrictEqual(pick(fn(model)), expected, `${name}: ${model}`);
      }
    }
  }

  const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  for (const blocked of [
    "grok-5-beta-fast",
    "grok-5-betamax",
    "grok-5-beta-576k-preview",
    "grok-5-beta-free",
    "grok-5-beta-free-high",
    "grok-5-beta-576k-free-thinking",
    "grok-5-beta-batch",
    "grok-5-beta-flex",
    "cline-free/grok-5-beta",
    "local/grok-5-beta",
  ]) {
    assert.deepStrictEqual(pick(localPricing.getModelPricing(blocked)), zero, `local blocked: ${blocked}`);
    for (const [name, fn] of edgeGetPricing) {
      assert.deepStrictEqual(pick(fn(blocked)), zero, `${name} blocked: ${blocked}`);
    }
  }
});

test("BuildItOmi Arka stays in parity across local and all edge pricing functions", () => {
  const localPricing = require("../src/lib/pricing");
  const models = ["arka-1.3-max", "arka-1.2-max", "arka", "ARKA-1.3-MAX", "openai/arka-1.3-max", "builditomi/arka-1.2-max", "openrouter/builditomi/arka", "Arka 1.3 Max", "Arka 1.2 Max", "Arka 1.2", "arka-1.3-max-high", "arka-1.2-max-max", "openai/arka-1-3-max", "arka-1-2-max", "Arka\t1.3 Max", "arka-1.1", "Arka 1.1"];
  const blocked = ["arka-1.4-max", "arka-1.3", "arka-1.3-max-fast", "arka-1.3-max-preview", "arka-1.3-max-free", "arka-1.2-max:free", "arka-free", "arka-1.3-max-batch", "arka-1.3-max-flex", "cline-free/arka-1.3-max", "cline-pass/arka", "local/arka-1.3-max", "unpriced/arka-1.2-max", "lmstudio/arka", "cline-pass-openai/arka-1.3-max", "cline-free-openai/arka-1.2-max", "(Free) openai/arka-1.3-max", "openai (Free) /arka-1.2-max", "gateway.cline-pass/arka", "gateway.cline-free/arka-1.3-max"];
  const pick = (r) => ({
    input: r.input,
    output: r.output,
    cache_read: r.cache_read || 0,
    cache_write: r.cache_write || 0,
  });
  const expected = { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 };
  const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  const resolvers = [["local", (model) => localPricing.getModelPricing(model)]];
  for (const name of [CANONICAL, ...MIRRORS]) {
    const script = transformSync(extractBlock(name), { loader: "ts", format: "cjs" }).code;
    const ctx = vm.createContext({});
    vm.runInContext(script, ctx);
    resolvers.push([name, ctx.getModelPricing]);
  }
  for (const [name, fn] of resolvers) {
    for (const model of models) assert.deepStrictEqual(pick(fn(model)), expected, name + ": " + model);
    for (const model of blocked) assert.deepStrictEqual(pick(fn(model)), zero, name + ": " + model);
  }
});

test("BuildItOmi Arka Antigravity and whitespace routes match across edge functions", () => {
  for (const name of [CANONICAL, ...MIRRORS]) {
    const script = transformSync(extractBlock(name), { loader: "ts", format: "cjs" }).code;
    const ctx = vm.createContext({});
    vm.runInContext(script, ctx);
    for (const model of ["antigravity-arka-1.3-max", "antigravity-arka-1.2-max"]) {
      assert.equal(ctx.getModelPricing(model, "antigravity").input, 0.1, name + ": " + model);
      assert.equal(ctx.getModelPricing(model, "cursor").input, 0, name + ": " + model);
    }
    assert.equal(ctx.getModelPricing("local / Arka 1.3 Max", "cursor").input, 0, name);
  }
});
