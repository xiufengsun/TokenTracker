"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test, before } = require("node:test");
const { transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");
const { lookupPricing } = require("../src/lib/pricing/matcher");
const curated = require("../src/lib/pricing/curated-overrides.json");

// Official Anthropic rates, verified 2026-12-21:
// https://platform.claude.com/docs/en/about-claude/pricing
//   Fast mode pricing: Claude Opus 5.5 $8 / $40 per MTok.
//   Prompt caching: 5-minute cache write 1.25x base input; Claude Opus 5.5
//   cache hit 0.05x; Claude Fable 5.1 cache hit 0.025x ($0.25).
//   Model pricing: Claude Fable 5.1 $10 / $12.50 / $0.25 / $50.
// https://platform.claude.com/docs/en/build-with-claude/fast-mode
//   Microsoft Foundry uses the `-fast` model id claude-opus-5-5-fast.
// https://platform.claude.com/docs/en/models/fable-5-1/overview
//   Model id claude-fable-5-1; shares specifications and pricing with Mythos 5.1.
// https://cursor.com/docs/account/pricing
//   Names claude-opus-5-5-fast.
const OPUS_55_FAST = { input: 8, output: 40, cache_read: 0.4, cache_write: 10 };
const FABLE_51 = { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 };
const OPUS_55 = { input: 4, output: 20, cache_read: 0.2, cache_write: 5 };
const OPUS_5 = { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 };
const OPUS_5_FAST = { input: 10, output: 50, cache_read: 1, cache_write: 12.5 };
const FABLE_5 = { input: 10, output: 50, cache_read: 1, cache_write: 12.5 };
const FABLE_52 = { input: 8, output: 40, cache_read: 0.2, cache_write: 10 };
const MYTHOS_51 = { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 };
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

const EXACT_KEYS = [
  ["claude-opus-5-5-fast", OPUS_55_FAST],
  ["claude-opus-5.5-fast", OPUS_55_FAST],
  ["anthropic/claude-opus-5-5-fast", OPUS_55_FAST],
  ["anthropic/claude-opus-5.5-fast", OPUS_55_FAST],
  ["claude-fable-5-1", FABLE_51],
  ["claude-fable-5.1", FABLE_51],
  ["anthropic/claude-fable-5-1", FABLE_51],
  ["anthropic/claude-fable-5.1", FABLE_51],
];

const OPUS_FAST_IDS = [
  "claude-opus-5-5-fast",
  "claude-opus-5.5-fast",
  "CLAUDE-OPUS-5-5-FAST",
  "anthropic/claude-opus-5-5-fast",
  "anthropic/claude-opus-5.5-fast",
  "openrouter/anthropic/claude-opus-5.5-fast",
  "vertex_ai/claude-opus-5-5-fast",
  "azure_ai/claude-opus-5-5-fast",
  "bedrock/us.anthropic.claude-opus-5-5-fast-v1:0",
  "cursor/claude-opus-5.5-fast",
  "cursor-claude-opus-5.5-fast",
  "claude-opus-5-5@fast",
  "vertex_ai/claude-opus-5-5@fast",
  "claude-opus-5.5 (fast)",
  "Claude Opus 5.5 Fast",
  "claude-opus-5-5-fast-thinking",
  "claude-opus-5.5-fast-high",
  "claude-opus-5-5-fast-xhigh",
  "claude-opus-5-5-fast (thinking)",
  "claude-opus-5-5-thinking-fast",
  "claude-opus-5-5-high-fast",
  "claude-opus-5-5-thinking-high-fast",
  "claude-opus-5-5-fast-thinking-high",
  "claude-opus-5-5-fast-20261201",
  "claude-opus-5-5-20261201-fast",
  "claude-opus-5.5-20261201-fast",
  "claude-5.5-opus-fast",
  "claude-5-5-opus-fast",
  "anthropic/claude-5.5-opus-fast",
  "claude-5.5-opus-thinking-fast",
  "claude-5.5-opus (fast)",
  "claude-opus-5-5-20261201-thinking-fast",
  "claude-opus-5-5-thinking-20261201-fast",
];

const FABLE_51_IDS = [
  "claude-fable-5-1",
  "claude-fable-5.1",
  "CLAUDE-FABLE-5-1",
  "anthropic/claude-fable-5-1",
  "anthropic/claude-fable-5.1",
  "openrouter/anthropic/claude-fable-5.1",
  "bedrock/anthropic.claude-fable-5-1",
  "bedrock/us.anthropic.claude-fable-5-1-v1:0",
  "vertex_ai/claude-fable-5-1",
  "vertex_ai/claude-fable-5-1@default",
  "azure_ai/claude-fable-5-1",
  "fable-5.1",
  "Claude Fable 5.1",
  "claude-fable-5-1-thinking",
  "claude-fable-5.1-high",
  "claude-fable-5-1-xhigh",
  "claude-fable-5.1 (thinking)",
  "anthropic/claude-fable-5-1-thinking",
  "claude-fable-5-1-20261101",
];

const SOURCES = [undefined, "claude", "cursor", "antigravity", "opencode", "zed"];

before(async () => {
  await pricing.ensurePricingLoaded();
});

test("curated exact keys pin the official Opus 5.5 fast and Fable 5.1 rates", () => {
  for (const [key, expected] of EXACT_KEYS) {
    assert.ok(curated.exact[key], "missing curated key " + key);
    assert.deepEqual(rates(curated.exact[key]), expected, key);
  }
});

test("Opus 5.5 fast ids resolve to $8/$40 and never to Opus 5.5 standard or Opus 5", () => {
  for (const source of SOURCES) {
    for (const id of OPUS_FAST_IDS) {
      const opts = source ? { source } : {};
      const label = (source || "unsourced") + " " + id;
      assert.deepEqual(rates(pricing.getModelPricing(id, opts)), OPUS_55_FAST, label);
      assert.equal(pricing.getModelPricingInfo(id, opts).status, "priced", label);
    }
  }
  for (const id of ["claude-opus-5-5-fast", "anthropic/claude-opus-5.5-fast", "claude-opus-5-5-fast-thinking"]) {
    const hit = lookupPricing(id, { curated, litellm: {} });
    assert.equal(hit.hit, true, id);
    assert.deepEqual(rates(hit.value), OPUS_55_FAST, id);
  }
});

test("Fable 5.1 ids resolve to $10/$50 with $0.25 cache hit and never to Fable 5 or 0", () => {
  for (const source of SOURCES) {
    for (const id of FABLE_51_IDS) {
      const opts = source ? { source } : {};
      const label = (source || "unsourced") + " " + id;
      assert.deepEqual(rates(pricing.getModelPricing(id, opts)), FABLE_51, label);
      assert.equal(pricing.getModelPricingInfo(id, opts).status, "priced", label);
    }
  }
  // Offline (no LiteLLM) the dotted and provider-qualified ids still resolve.
  for (const id of ["claude-fable-5.1", "anthropic/claude-fable-5.1", "bedrock/anthropic.claude-fable-5-1"]) {
    const hit = lookupPricing(id, { curated, litellm: {} });
    assert.equal(hit.hit, true, id);
    assert.deepEqual(rates(hit.value), FABLE_51, id);
  }
});

test("cost calculation uses the new cache read and cache write rates", () => {
  // 1M input + 2M cache read + 0.5M cache write + 1M output
  // opus 5.5 fast: 8 + 2*0.4 + 0.5*10 + 40 = 53.8
  // fable 5.1:     10 + 2*0.25 + 0.5*12.5 + 50 = 66.75
  for (const [model, expected] of [
    ["claude-opus-5-5-fast", 53.8],
    ["anthropic/claude-opus-5.5-fast", 53.8],
    ["claude-opus-5-5-fast-thinking", 53.8],
    ["claude-fable-5-1", 66.75],
    ["claude-fable-5.1", 66.75],
    ["anthropic/claude-fable-5.1", 66.75],
    ["claude-fable-5.1-high", 66.75],
  ]) {
    const cost = pricing.computeRowCost({
      source: "claude",
      model,
      input_tokens: 1_000_000,
      cached_input_tokens: 2_000_000,
      cache_creation_input_tokens: 500_000,
      output_tokens: 1_000_000,
    });
    assert.ok(Math.abs(cost - expected) < 1e-9, model + ": expected " + expected + ", got " + cost);
  }
});

test("neighbouring Claude SKUs keep their existing rates", () => {
  const unchanged = [
    ["claude-opus-5-5", OPUS_55],
    ["claude-opus-5.5", OPUS_55],
    ["claude-opus-5-5-thinking", OPUS_55],
    ["claude-opus-5", OPUS_5],
    ["claude-opus-5-fast", OPUS_5_FAST],
    ["claude-opus-5-55-fast", OPUS_5],
    ["claude-fable-5", FABLE_5],
    ["claude-fable-5-2", FABLE_52],
    ["claude-fable-5.2", FABLE_52],
    ["claude-mythos-5-1", MYTHOS_51],
  ];
  for (const [id, expected] of unchanged) {
    assert.deepEqual(rates(pricing.getModelPricing(id, { source: "claude" })), expected, id);
  }
});

test("floating -latest / -preview and unverified variants stay unpriced locally", () => {
  const unpriced = [
    "claude-opus-5-5-fast-latest",
    "claude-opus-5-5-fast-preview",
    "claude-opus-5-5-thinking-high-fast-latest",
    "claude-5.5-opus-fast-latest",
    "claude-5.5-opus-fast-preview",
    "claude-opus-5-5-20261201-fast-latest",
    "claude-opus-5-5-20261201-thinking-fast-latest",
    "claude-fable-5-1-latest",
    "anthropic/claude-fable-5-1-latest",
    "claude-fable-5.1-preview",
    "claude-fable-5-1-fast",
    "claude-fable-5-10",
    "claude-opus-5-5-faster",
    "claude-opus-5-5-fast-batch",
    "claude-fable-5-1-batch",
    "claude-fable-latest",
  ];
  for (const source of SOURCES) {
    for (const id of unpriced) {
      const opts = source ? { source } : {};
      assert.equal(
        pricing.getModelPricingInfo(id, opts).status,
        "unpriced",
        (source || "unsourced") + " " + id,
      );
    }
  }
});

test("Cline gateways and local routes do not inherit the new rates", () => {
  for (const id of [
    "cline-free/claude-opus-5-5-fast",
    "cline-pass/anthropic/claude-opus-5.5-fast",
    "cline-free/claude-fable-5-1",
    "cline-pass/claude-fable-5-1",
    "claude-fable-5-1-free",
    "claude-opus-5-5-fast-free",
    "cline-free/claude-5.5-opus-fast",
    "cline-pass/anthropic/claude-5.5-opus-fast",
    "cline-free-anthropic/claude-fable-5-1",
    "cline-pass-anthropic/claude-opus-5-5-fast",
  ]) {
    for (const source of SOURCES) {
      const opts = source ? { source } : {};
      const info = pricing.getModelPricingInfo(id, opts);
      assert.deepEqual(rates(info), zero, (source || "unsourced") + " " + id);
      assert.equal(info.status, "free", (source || "unsourced") + " " + id + " stays free");
    }
  }
  for (const id of ["local/claude-opus-5-5-fast", "local/claude-fable-5-1"]) {
    assert.deepEqual(rates(pricing.getModelPricing(id, { source: "unsloth" })), zero, id);
  }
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
    for (const id of OPUS_FAST_IDS) {
      assert.deepEqual(rates(mod.getModelPricing(id)), OPUS_55_FAST, label + " " + id);
    }
    for (const id of FABLE_51_IDS) {
      assert.deepEqual(rates(mod.getModelPricing(id)), FABLE_51, label + " " + id);
    }
    for (const id of [
      "claude-opus-5-5-fast-latest",
      "claude-opus-5-5-fast-preview",
      "claude-fable-5-1-latest",
      "claude-fable-5.1-preview",
      "claude-fable-5-1-fast",
      "claude-fable-5-10",
      "claude-opus-5-5-faster",
      "claude-opus-5-5-fast-batch",
      "claude-fable-5-1-batch",
      "cline-free/claude-opus-5-5-fast",
      "cline-free/claude-fable-5-1",
      "claude-fable-5-1-free",
      "claude-opus-5-5-thinking-high-fast-latest",
    ]) {
      assert.deepEqual(rates(mod.getModelPricing(id)), zero, label + " unpriced " + id);
    }
    assert.deepEqual(rates(mod.getModelPricing("claude-opus-5-5")), OPUS_55, label + " opus 5.5");
    assert.deepEqual(rates(mod.getModelPricing("claude-opus-5-fast")), OPUS_5_FAST, label + " opus 5 fast");
    assert.deepEqual(rates(mod.getModelPricing("claude-fable-5")), FABLE_5, label + " fable 5");
    // Public pricing intentionally omits Fable 5.2 to keep historical public costs stable.
    if (label !== "worker public") {
      assert.deepEqual(rates(mod.getModelPricing("claude-fable-5-2")), FABLE_52, label + " fable 5.2");
    }
    assert.deepEqual(rates(mod.getModelPricing("claude-mythos-5-1")), MYTHOS_51, label + " mythos 5.1");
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

test("Antigravity transcript ingestion keeps the Opus 5.5 fast SKU through pricing", async () => {
  const os = require("node:os");
  const { parseAntigravityIncremental } = require("../src/lib/rollout");
  const cases = [
    ["Claude Opus 5.5 (fast)", OPUS_55_FAST],
    ["Claude Opus 5.5 (fast, thinking)", OPUS_55_FAST],
    ["Claude Opus 5.5 (thinking, fast)", OPUS_55_FAST],
    ["Claude Opus 5.5 Fast", OPUS_55_FAST],
    ["claude-opus-5-5-fast", OPUS_55_FAST],
    ["Claude Opus 5.5 (Thinking)", OPUS_55],
    ["Claude Opus 5.5", OPUS_55],
    ["Claude Opus 4.6 (fast)", { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 }],
    ["Claude Fable 5.1", FABLE_51],
    ["claude-fable-5-1-fast", zero],
    ["Claude Fable 5.1 (fast)", zero],
    ["claude-opus-5-5-fast (batch)", zero],
    ["claude-fable-5-1 (batch)", zero],
    ["claude-opus-5-5-fast-latest", zero],
    ["claude-fable-5-1-latest", zero],
    ["claude-opus-5-5-fast (preview)", zero],
    ["claude-opus-5-5-fast (latest)", zero],
    ["Claude Fable 5.1 (latest)", zero],
    ["Claude Fable 5.1 (preview)", zero],
  ];
  for (const [name, expected] of cases) {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "tt-claude-fast-ag-"));
    try {
      const transcriptPath = path.join(tmp, "transcript.jsonl");
      const queuePath = path.join(tmp, "queue.jsonl");
      const lines = [
        {
          type: "USER_INPUT",
          created_at: "2026-12-21T06:00:00.000Z",
          content:
            "changed setting `Model Selection` from " +
            (name.includes("fast") || name.includes("Fast") ? "Claude Opus 5.5" : "Claude Opus 5.5 (fast)") +
            " to " + name + ".\n" + "u".repeat(40),
        },
        {
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-21T06:02:00.000Z",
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
