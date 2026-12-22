"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { test, before } = require("node:test");
const { transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");
const { lookupPricing } = require("../src/lib/pricing/matcher");
const curated = require("../src/lib/pricing/curated-overrides.json");

// Official rates, verified 2026-12-22:
// https://platform.claude.com/docs/en/about-claude/pricing
//   Model pricing: Claude Opus 5.6 $4 / $20, 5m write $5, cache hit $0.20 (0.05x);
//   Claude Sonnet 5.6 $2 / $10, 5m write $2.50, cache hit $0.10 (0.05x).
//   Fast mode pricing: Claude Opus 5.6 $8 / $40. Caching multipliers apply on
//   top of fast mode prices (0.05x -> $0.40, 1.25x -> $10).
// https://platform.claude.com/docs/en/about-claude/models/overview
//   Model ids claude-opus-5-6, claude-sonnet-5-6.
// https://cursor.com/docs/account/pricing
//   Same rates; names fast mode `claude-opus-5-6-fast`.
// https://developers.openai.com/api/docs/pricing
//   Legal model configurations: gpt-6.3-astra-law short $8 / $40 / $0.40 / $10,
//   long $16 / $60 / $0.80 / $20. The Fast table lists only Healthcare configs.
const OPUS_56 = { input: 4, output: 20, cache_read: 0.2, cache_write: 5 };
const OPUS_56_FAST = { input: 8, output: 40, cache_read: 0.4, cache_write: 10 };
const SONNET_56 = { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 };
const OPUS_55_FAST = { input: 8, output: 40, cache_read: 0.4, cache_write: 10 };
const FABLE_51 = { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 };
const LAW = { input: 8, output: 40, cache_read: 0.4, cache_write: 10 };
const OPUS_5 = { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 };
const OPUS_5_FAST = { input: 10, output: 50, cache_read: 1, cache_write: 12.5 };
const OPUS_55 = { input: 4, output: 20, cache_read: 0.2, cache_write: 5 };
const SONNET_55 = { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 };
const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

const rates = (model) => {
  const { input, output, cache_read, cache_write } = model;
  return { input, output, cache_read, cache_write: cache_write ?? 0 };
};
const close = (actual, expected, label) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, (label || "") + ": expected " + expected + ", got " + actual);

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

const EXACT_KEYS = [];
for (const [base, expected] of [
  ["claude-opus-5-6", OPUS_56],
  ["claude-opus-5-6-fast", OPUS_56_FAST],
  ["claude-sonnet-5-6", SONNET_56],
]) {
  const dotted = base.replace("5-6", "5.6");
  for (const key of [base, dotted, "anthropic/" + base, "anthropic/" + dotted]) EXACT_KEYS.push([key, expected]);
}

const OPUS_56_IDS = [
  "claude-opus-5-6",
  "claude-opus-5.6",
  "CLAUDE-OPUS-5-6",
  "anthropic/claude-opus-5-6",
  "anthropic/claude-opus-5.6",
  "openrouter/anthropic/claude-opus-5.6",
  "bedrock/anthropic.claude-opus-5-6",
  "bedrock/us.anthropic.claude-opus-5-6-v1:0",
  "bedrock/global.anthropic.claude-opus-5-6",
  "vertex_ai/claude-opus-5-6",
  "vertex_ai/claude-opus-5-6@default",
  "azure_ai/claude-opus-5-6",
  "cursor/claude-opus-5.6",
  "cursor-claude-opus-5.6",
  "opus-5.6",
  "Claude Opus 5.6",
  "claude-opus-5-6-thinking",
  "claude-opus-5.6-high",
  "claude-opus-5-6-xhigh",
  "claude-opus-5.6 (thinking)",
  "claude-opus-5-6-20261222",
  "anthropic/claude-opus-5-6-thinking",
];

const OPUS_56_FAST_IDS = [
  "claude-opus-5-6-fast",
  "claude-opus-5.6-fast",
  "CLAUDE-OPUS-5-6-FAST",
  "anthropic/claude-opus-5-6-fast",
  "anthropic/claude-opus-5.6-fast",
  "openrouter/anthropic/claude-opus-5.6-fast",
  "vertex_ai/claude-opus-5-6-fast",
  "azure_ai/claude-opus-5-6-fast",
  "bedrock/us.anthropic.claude-opus-5-6-fast-v1:0",
  "cursor/claude-opus-5.6-fast",
  "cursor-claude-opus-5.6-fast",
  "claude-opus-5-6@fast",
  "claude-opus-5.6 (fast)",
  "Claude Opus 5.6 Fast",
  "claude-opus-5-6-fast-thinking",
  "claude-opus-5.6-fast-high",
  "claude-opus-5-6-thinking-fast",
  "claude-opus-5-6-high-fast",
  "claude-opus-5-6-thinking-high-fast",
  "claude-opus-5-6-fast-20261222",
  "claude-opus-5-6-20261222-fast",
  "claude-5.6-opus-fast",
  "claude-5-6-opus-fast",
  "anthropic/claude-5.6-opus-fast",
];

const SONNET_56_IDS = [
  "claude-sonnet-5-6",
  "claude-sonnet-5.6",
  "CLAUDE-SONNET-5-6",
  "anthropic/claude-sonnet-5-6",
  "anthropic/claude-sonnet-5.6",
  "openrouter/anthropic/claude-sonnet-5.6",
  "bedrock/us.anthropic.claude-sonnet-5-6-v1:0",
  "bedrock/global.anthropic.claude-sonnet-5-6",
  "vertex_ai/claude-sonnet-5-6@default",
  "azure_ai/claude-sonnet-5-6",
  "cursor/claude-sonnet-5.6",
  "sonnet-5.6",
  "Claude Sonnet 5.6",
  "claude-sonnet-5-6-thinking",
  "claude-sonnet-5.6-high",
  "claude-sonnet-5.6 (thinking)",
  "claude-sonnet-5-6-20261222",
];

const LAW_IDS = [
  "gpt-6.3-astra-law",
  "GPT-6.3-ASTRA-LAW",
  "openai/gpt-6.3-astra-law",
  "codex/gpt-6.3-astra-law",
  "gpt-6-3-astra-law",
  "openai/gpt-6-3-astra-law",
  "gpt-6.3-astra-law-low",
  "gpt-6.3-astra-law-medium",
  "gpt-6.3-astra-law-high",
  "gpt-6.3-astra-law-xhigh",
  "gpt-6.3-astra-law-max",
  "gpt-6.3-astra-law-fast",
  "gpt-6.3-astra-law-high-fast",
];

const UNPRICED_IDS = [
  "claude-opus-5-6-latest",
  "claude-opus-5.6-preview",
  "anthropic/claude-opus-5-6-latest",
  "claude-opus-5-6-fast-latest",
  "claude-opus-5-6-fast-preview",
  "claude-5.6-opus-fast-latest",
  "claude-sonnet-5-6-latest",
  "claude-sonnet-5.6-preview",
  "claude-sonnet-5-6-fast",
  "claude-sonnet-5.6-fast",
  "Claude Sonnet 5.6 (fast)",
  "claude-opus-5-6-faster",
  "claude-opus-5-6-batch",
  "batch/claude-opus-5-6",
  "claude-opus-5-6-fast-batch",
  "flex/claude-sonnet-5-6",
  "claude-opus-5-6-pro",
  "gpt-6.3-astra-law-latest",
  "gpt-6.3-astra-law-preview",
  "gpt-6.3-astra-law-batch",
  "batch/gpt-6.3-astra-law",
  "gpt-6.3-astra-law-pro",
  "gpt-6.3-astra-law-20261222",
];

const SOURCES = [undefined, "claude", "cursor", "antigravity", "opencode", "zed"];

before(async () => {
  await pricing.ensurePricingLoaded();
});

test("curated exact keys pin the official Opus 5.6, Opus 5.6 fast, Sonnet 5.6 and GPT-6.3 Astra Law rates", () => {
  for (const [key, expected] of EXACT_KEYS) {
    assert.ok(curated.exact[key], "missing curated key " + key);
    assert.deepEqual(rates(curated.exact[key]), expected, key);
  }
  assert.deepEqual(rates(curated.exact["gpt-6.3-astra-law"]), LAW);
  assert.equal(curated.exact["gpt-6.3-astra-law"].priority_multiplier, undefined, "law has no Fast multiplier");
});

test("Opus 5.6 ids resolve to $4/$20 and never to the Opus 5 $5/$25 fallback", () => {
  for (const source of SOURCES) {
    for (const id of OPUS_56_IDS) {
      const opts = source ? { source } : {};
      const label = (source || "unsourced") + " " + id;
      assert.deepEqual(rates(pricing.getModelPricing(id, opts)), OPUS_56, label);
      assert.equal(pricing.getModelPricingInfo(id, opts).status, "priced", label);
    }
  }
  for (const id of ["claude-opus-5.6", "anthropic/claude-opus-5.6", "bedrock/anthropic.claude-opus-5-6"]) {
    const hit = lookupPricing(id, { curated, litellm: {} });
    assert.equal(hit.hit, true, id);
    assert.deepEqual(rates(hit.value), OPUS_56, id);
  }
});

test("Opus 5.6 fast ids resolve to $8/$40 and never to Opus 5.6 standard or Opus 5", () => {
  for (const source of SOURCES) {
    for (const id of OPUS_56_FAST_IDS) {
      const opts = source ? { source } : {};
      const label = (source || "unsourced") + " " + id;
      assert.deepEqual(rates(pricing.getModelPricing(id, opts)), OPUS_56_FAST, label);
      assert.equal(pricing.getModelPricingInfo(id, opts).status, "priced", label);
    }
  }
});

test("Sonnet 5.6 ids resolve to $2/$10 with $0.10 cache hit", () => {
  for (const source of SOURCES) {
    for (const id of SONNET_56_IDS) {
      const opts = source ? { source } : {};
      const label = (source || "unsourced") + " " + id;
      assert.deepEqual(rates(pricing.getModelPricing(id, opts)), SONNET_56, label);
      assert.equal(pricing.getModelPricingInfo(id, opts).status, "priced", label);
    }
  }
});

test("GPT-6.3 Astra Law resolves to $8/$40 without a priority multiplier", () => {
  for (const id of LAW_IDS) {
    const actual = pricing.getModelPricing(id);
    assert.deepEqual(rates(actual), LAW, id);
    assert.equal(actual.priority_multiplier, undefined, id);
    assert.equal(actual.ultrafast_multiplier, undefined, id);
    assert.equal(pricing.getModelPricingInfo(id).status, "priced", id);
  }
  assert.equal(pricing.getModelPricing("gpt-6.3-astra").priority_multiplier, 2);
  assert.equal(pricing.getModelPricing("gpt-6.3-astra-healthcare").priority_multiplier, 2);
});

test("GPT-6.3 Astra Law applies the >272K long-context tier on observed subsets only, never Fast", () => {
  for (const model of ["gpt-6.3-astra-law", "openai/gpt-6.3-astra-law", "gpt-6-3-astra-law", "gpt-6.3-astra-law-high"]) {
    // 1M input + 1M cache read + 1M cache write + 1M output, short: 8 + 0.4 + 10 + 40
    close(pricing.computeRowCost({
      source: "codex", model,
      input_tokens: 1e6, cached_input_tokens: 1e6, cache_creation_input_tokens: 1e6, output_tokens: 1e6,
    }), 58.4, model + " short");
    // 300K input + 100K output, all observed long: 0.3*16 + 0.1*60 = 10.8
    const long = { source: "codex", model, input_tokens: 300000, long_context_input_tokens: 300000, output_tokens: 100000, long_context_output_tokens: 100000 };
    close(pricing.computeRowCost(long), 10.8, model + " long");
    // Cache reads/writes inside the long subset bill at 2x.
    close(pricing.computeRowCost({
      source: "codex", model, input_tokens: 300000, cached_input_tokens: 100000, cache_creation_input_tokens: 100000,
      long_context_input_tokens: 300000, long_context_cached_input_tokens: 100000, long_context_cache_creation_input_tokens: 100000,
    }), 2 * (0.3 * 8 + 0.1 * 0.4 + 0.1 * 10), model + " long cache");
    // Large aggregate alone is not proof of long requests.
    close(pricing.computeRowCost({ source: "codex", model, input_tokens: 300000, output_tokens: 100000 }), 0.3 * 8 + 0.1 * 40, model + " aggregate");
    // No Fast price is published for the Legal configuration.
    close(pricing.computeRowCost({ source: "codex", model, input_tokens: 1e6, priority_input_tokens: 1e6 }), 8, model + " priority");
    close(pricing.computeRowCost({ ...long, priority_input_tokens: 300000, priority_output_tokens: 100000, priority_long_context_input_tokens: 300000, priority_long_context_output_tokens: 100000 }), 10.8, model + " long priority");
  }
  // Same long-context rule as gpt-6.2-astra-law.
  const longRow = (model) => pricing.computeRowCost({ source: "codex", model, input_tokens: 300000, long_context_input_tokens: 300000 });
  close(longRow("gpt-6.3-astra-law"), longRow("gpt-6.2-astra-law"), "law parity");
});

test("cost calculation uses the new Claude cache read and cache write rates", () => {
  // 1M input + 2M cache read + 0.5M cache write + 1M output
  for (const [model, expected] of [
    ["claude-opus-5-6", 4 + 2 * 0.2 + 0.5 * 5 + 20],
    ["anthropic/claude-opus-5.6", 4 + 2 * 0.2 + 0.5 * 5 + 20],
    ["claude-opus-5-6-fast", 8 + 2 * 0.4 + 0.5 * 10 + 40],
    ["claude-opus-5.6 (fast)", 8 + 2 * 0.4 + 0.5 * 10 + 40],
    ["claude-sonnet-5-6", 2 + 2 * 0.1 + 0.5 * 2.5 + 10],
    ["claude-sonnet-5.6-high", 2 + 2 * 0.1 + 0.5 * 2.5 + 10],
  ]) {
    close(pricing.computeRowCost({
      source: "claude", model,
      input_tokens: 1_000_000, cached_input_tokens: 2_000_000, cache_creation_input_tokens: 500_000, output_tokens: 1_000_000,
    }), expected, model);
  }
});

test("neighbouring SKUs and the PR #1326 models keep their rates", () => {
  const unchanged = [
    ["claude-opus-5-5", OPUS_55],
    ["claude-opus-5-5-fast", OPUS_55_FAST],
    ["claude-fable-5-1", FABLE_51],
    ["claude-opus-5", OPUS_5],
    ["claude-opus-5-fast", OPUS_5_FAST],
    ["claude-opus-5-60", OPUS_5],
    ["claude-sonnet-5-5", SONNET_55],
    ["gpt-6.2-astra-law", LAW],
  ];
  for (const [id, expected] of unchanged) {
    assert.deepEqual(rates(pricing.getModelPricing(id, { source: "claude" })), expected, id);
  }
});

test("floating -latest / -preview, Sonnet 5.6 fast, Batch/Flex and unverified variants stay unpriced locally", () => {
  for (const source of SOURCES) {
    for (const id of UNPRICED_IDS) {
      const opts = source ? { source } : {};
      assert.equal(pricing.getModelPricingInfo(id, opts).status, "unpriced", (source || "unsourced") + " " + id);
    }
  }
});

test("Cline gateways and local routes do not inherit the new rates", () => {
  for (const id of [
    "cline-free/claude-opus-5-6",
    "cline-pass/anthropic/claude-opus-5.6-fast",
    "cline-free/claude-sonnet-5-6",
    "cline-free-anthropic/claude-opus-5-6",
    "cline-pass-anthropic/claude-sonnet-5.6",
    "claude-opus-5-6-free",
    "claude-sonnet-5-6-free",
  ]) {
    for (const source of SOURCES) {
      const opts = source ? { source } : {};
      const info = pricing.getModelPricingInfo(id, opts);
      assert.deepEqual(rates(info), zero, (source || "unsourced") + " " + id);
      assert.equal(info.status, "free", (source || "unsourced") + " " + id + " stays free");
    }
  }
  for (const id of ["local/claude-opus-5-6", "local/claude-opus-5-6-fast", "local/claude-sonnet-5-6"]) {
    assert.deepEqual(rates(pricing.getModelPricing(id, { source: "unsloth" })), zero, id);
  }
  assert.equal(pricing.getModelPricing("cline-free/gpt-6.3-astra-law", { source: "cline" }).input, 0);
});

test("worker account/public matchers and all five edge copies price the new SKUs", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  const clouds = [
    ["worker account", account, "MODEL_PRICING"],
    ["worker public", pub, "PUBLIC_MODEL_PRICING"],
    ...EDGE_SLUGS.map((slug) => [slug, loadEdgePricing(slug), "MODEL_PRICING"]),
  ];
  for (const [label, mod, ident] of clouds) {
    for (const [key, expected] of EXACT_KEYS) {
      assert.deepEqual(rates(mod[ident][key]), expected, label + " exact " + key);
    }
    for (const id of OPUS_56_IDS) assert.deepEqual(rates(mod.getModelPricing(id)), OPUS_56, label + " " + id);
    for (const id of OPUS_56_FAST_IDS) assert.deepEqual(rates(mod.getModelPricing(id)), OPUS_56_FAST, label + " " + id);
    for (const id of SONNET_56_IDS) assert.deepEqual(rates(mod.getModelPricing(id)), SONNET_56, label + " " + id);
    for (const id of LAW_IDS) assert.deepEqual(rates(mod.getModelPricing(id)), LAW, label + " " + id);
    for (const id of UNPRICED_IDS) assert.deepEqual(rates(mod.getModelPricing(id)), zero, label + " unpriced " + id);
    for (const id of ["cline-free/claude-opus-5-6", "cline-pass/claude-sonnet-5-6", "claude-opus-5-6-free"]) {
      assert.deepEqual(rates(mod.getModelPricing(id)), zero, label + " free " + id);
    }
    assert.deepEqual(rates(mod.getModelPricing("claude-opus-5-5-fast")), OPUS_55_FAST, label + " opus 5.5 fast");
    assert.deepEqual(rates(mod.getModelPricing("claude-fable-5-1")), FABLE_51, label + " fable 5.1");
    assert.deepEqual(rates(mod.getModelPricing("claude-opus-5-60")), OPUS_5, label + " opus-5-60 unchanged");
    assert.deepEqual(rates(mod.getModelPricing("claude-opus-5-fast")), OPUS_5_FAST, label + " opus 5 fast");
    assert.deepEqual(rates(mod.getModelPricing("gpt-6.2-astra-law")), LAW, label + " 6.2 law");
  }
});

test("five edge pricing blocks stay byte-identical", () => {
  const blockRe = /const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\(model: string(?:, source = "")?\) \{[\s\S]*?\n\}/;
  const dir = path.join(__dirname, "../dashboard/edge-patches");
  const canonical = fs.readFileSync(path.join(dir, EDGE_SLUGS[0] + ".ts"), "utf8").match(blockRe)[0];
  for (const slug of EDGE_SLUGS.slice(1)) {
    assert.equal(fs.readFileSync(path.join(dir, slug + ".ts"), "utf8").match(blockRe)[0], canonical, slug);
  }
});

test("Antigravity transcript ingestion keeps Opus 5.6 fast and leaves Sonnet 5.6 fast unpriced", async () => {
  const { parseAntigravityIncremental } = require("../src/lib/rollout");
  const cases = [
    ["Claude Opus 5.6 (fast)", OPUS_56_FAST],
    ["Claude Opus 5.6 (fast, thinking)", OPUS_56_FAST],
    ["Claude Opus 5.6 (thinking, fast)", OPUS_56_FAST],
    ["Claude Opus 5.6 Fast", OPUS_56_FAST],
    ["claude-opus-5-6-fast", OPUS_56_FAST],
    ["Claude Opus 5.6 (Thinking)", OPUS_56],
    ["Claude Opus 5.6", OPUS_56],
    ["claude-opus-5-6-fast (batch)", zero],
    ["claude-opus-5-6 (batch)", zero],
    ["claude-opus-5-6-fast (preview)", zero],
    ["Claude Opus 5.6 (latest)", zero],
    ["Claude Sonnet 5.6", SONNET_56],
    ["Claude Sonnet 5.6 (thinking)", SONNET_56],
    ["Claude Sonnet 5.6 (fast)", zero],
    ["claude-sonnet-5-6-fast", zero],
    ["Claude Sonnet 5.6 (batch)", zero],
    ["Claude Sonnet 5.6 (latest)", zero],
    ["Claude Opus 5.5 (fast)", OPUS_55_FAST],
    ["Claude Fable 5.1", FABLE_51],
  ];
  for (const [name, expected] of cases) {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-claude-56-ag-"));
    try {
      const transcriptPath = path.join(tmp, "transcript.jsonl");
      const queuePath = path.join(tmp, "queue.jsonl");
      const lines = [
        {
          type: "USER_INPUT",
          created_at: "2026-12-22T01:00:00.000Z",
          content:
            "changed setting `Model Selection` from " +
            (name.includes("fast") || name.includes("Fast") ? "Claude Opus 5.6" : "Claude Opus 5.6 (fast)") +
            " to " + name + ".\n" + "u".repeat(40),
        },
        {
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-22T01:02:00.000Z",
          content: "a".repeat(20),
          thinking: "t".repeat(12),
        },
      ];
      await fs.promises.writeFile(transcriptPath, lines.map((line) => JSON.stringify(line)).join("\n"));
      await parseAntigravityIncremental({
        sessionFiles: [transcriptPath],
        cursors: { version: 1, files: {}, updatedAt: null },
        queuePath,
      });
      const queued = (await fs.promises.readFile(queuePath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.ok(queued.length > 0, name + ": no queued rows");
      for (const row of queued) {
        assert.equal(row.source, "antigravity", name);
        assert.deepEqual(
          rates(pricing.getModelPricing(row.model, { source: row.source })),
          expected,
          name + " -> " + row.model,
        );
      }
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  }
});
