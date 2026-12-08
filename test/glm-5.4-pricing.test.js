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

// Official Z.ai API list price verified 2026-12-08 17:11 Asia/Singapore:
// https://docs.z.ai/guides/overview/pricing (USD per 1M tokens)
// GLM-5.4 | Input $1.4 | Cached Input $0.26 | Cached Input Storage Limited-time Free | Output $4.4
const glm54 = { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 };
const glm5 = { input: 1, output: 3.2, cache_read: 0.2, cache_write: 0 };
const glm53 = { input: 1.4, output: 4.4, cache_read: 0.26, cache_write: 0 };

const rates = (model) => {
  const { input, output, cache_read } = model;
  return { input, output, cache_read, cache_write: model.cache_write ?? 0 };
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

const GLM54_IDS = [
  "glm-5.4",
  "GLM-5.4",
  "z-ai/glm-5.4",
  "zhipu/glm-5.4",
  "zcode/GLM-5.4",
  "group/glm-5.4",
];

test("GLM-5.4 resolves to the official Z.ai list price, not the GLM-5 fallback", () => {
  for (const name of GLM54_IDS) {
    const hit = lookupPricing(name, { curated, litellm: {} });
    assert.equal(hit.hit, true, name);
    assert.deepEqual(rates(hit.value), glm54, name);
    assert.deepEqual(rates(pricing.getModelPricing(name)), glm54, name);
    assert.notDeepEqual(rates(pricing.getModelPricing(name)), glm5, name);
  }
});

test("existing GLM-5.x entries keep their rates", () => {
  assert.deepEqual(rates(pricing.getModelPricing("glm-5")), glm5);
  assert.deepEqual(rates(pricing.getModelPricing("glm-5.3")), glm53);
  assert.deepEqual(rates(pricing.getModelPricing("glm-5.2")), glm53);
  assert.deepEqual(rates(pricing.getModelPricing("glm-5.1")), glm53);
});

test("GLM-5.4 cost uses official input / cache-read / output rates", () => {
  // 1M new input + 1M cache read + 1M output = 1.4 + 0.26 + 4.4 = 6.06
  const cost = pricing.computeRowCost({
    source: "zcode",
    model: "glm-5.4",
    input_tokens: 1_000_000,
    cached_input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });
  assert.ok(Math.abs(cost - 6.06) < 1e-9, `got ${cost}`);
});

test("edge getModelPricing covers GLM-5.4 before the broad glm-5 fallback", () => {
  for (const slug of EDGE_SLUGS) {
    const { MODEL_PRICING, getModelPricing } = loadEdgePricing(slug);
    assert.deepEqual(rates(MODEL_PRICING["glm-5.4"]), glm54, slug);
    for (const name of GLM54_IDS) {
      assert.deepEqual(rates(getModelPricing(name)), glm54, `${slug} ${name}`);
    }
    assert.deepEqual(rates(getModelPricing("glm-5")), glm5, slug);
    assert.deepEqual(rates(getModelPricing("glm-5.3")), glm53, slug);
  }
});

test("cloud worker account and public matchers price GLM-5.4 at the official rate", () => {
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  for (const name of GLM54_IDS) {
    assert.deepEqual(rates(account.getModelPricing(name)), glm54, `account ${name}`);
    assert.deepEqual(rates(pub.getModelPricing(name)), glm54, `public ${name}`);
  }
  assert.deepEqual(rates(account.getModelPricing("glm-5")), glm5);
  assert.deepEqual(rates(pub.getModelPricing("glm-5")), glm5);
});

test("curated fuzzy lists glm-5.4 before glm-5", () => {
  const idxs = Object.fromEntries(
    curated.fuzzy.map((e, i) => [e.match, i]).filter(([m]) => String(m).startsWith("glm-5")),
  );
  assert.ok(idxs["glm-5.4"] < idxs["glm-5"]);
  assert.equal(curated.fuzzy[idxs["glm-5.4"]].ref, "glm-5.4");
});

test("Droid-style dashed glm-5-4 id resolves to the official GLM-5.4 rate in every copy", () => {
  for (const name of ["glm-5-4", "GLM-5-4", "zcode/glm-5-4"]) {
    assert.deepEqual(rates(pricing.getModelPricing(name)), glm54, `local ${name}`);
  }
  for (const slug of EDGE_SLUGS) {
    const { getModelPricing } = loadEdgePricing(slug);
    assert.deepEqual(rates(getModelPricing("glm-5-4")), glm54, slug);
    assert.deepEqual(rates(getModelPricing("glm-5")), glm5, slug);
  }
  const account = loadWorkerPricing("report-pricing.ts", "MODEL_PRICING");
  const pub = loadWorkerPricing("report-public-pricing.ts", "PUBLIC_MODEL_PRICING");
  assert.deepEqual(rates(account.getModelPricing("glm-5-4")), glm54);
  assert.deepEqual(rates(pub.getModelPricing("glm-5-4")), glm54);
});
