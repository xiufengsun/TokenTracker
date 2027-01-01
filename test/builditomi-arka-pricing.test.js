"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const pricing = require("../src/lib/pricing");
const { lookupPricing } = require("../src/lib/pricing/matcher");
const curated = require("../src/lib/pricing/curated-overrides.json");

const expected = { input: 0.1, output: 0.4, cache_read: 0.1, cache_write: 0.1 };
const models = [
  "arka-1.3-max", "arka-1.2-max", "arka", "ARKA-1.3-MAX",
  "openai/arka-1.3-max", "builditomi/arka-1.2-max", "openrouter/builditomi/arka",
  "Arka 1.3 Max", "Arka 1.2 Max", "Arka 1.2", "arka-1.3-max-high", "arka-1.2-max-max", "openai/arka-1-3-max", "arka-1-2-max", "Arka\t1.3 Max", "arka-1.1", "Arka 1.1",
];
const blocked = [
  "arka-1.4-max", "arka-1.3", "arka-1.3-max-fast", "arka-1.3-max-preview",
  "arka-1.3-max-free", "arka-1.2-max:free", "arka-free", "arka-1.3-max-batch",
  "arka-1.3-max-flex", "cline-free/arka-1.3-max", "cline-pass/arka",
  "local/arka-1.3-max", "unpriced/arka-1.2-max", "lmstudio/arka", "cline-pass-openai/arka-1.3-max", "cline-free-openai/arka-1.2-max", "(Free) openai/arka-1.3-max", "openai (Free) /arka-1.2-max", "gateway.cline-pass/arka", "gateway.cline-free/arka-1.3-max",
];

test("BuildItOmi Arka uses official list rates for documented models and aliases", () => {
  for (const source of [undefined, "claude", "codex", "cursor", "cline", "zcode"]) {
    for (const model of models) {
      const actual = pricing.getModelPricing(model, source ? { source } : undefined);
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(actual[key], value, source + " " + model + ": " + key);
      }
    }
  }
  for (const model of models) {
    const hit = lookupPricing(model, { curated, litellm: { [model]: { input: 99, output: 99 } } });
    assert.equal(hit.hit, true, model);
    assert.equal(hit.value.input, 0.1, model);
    assert.equal(hit.value.output, 0.4, model);
  }
});

test("BuildItOmi Arka bills input and cached input at the same rate", () => {
  for (const model of ["arka-1.3-max", "arka-1.2-max", "arka"]) {
    const cost = pricing.computeRowCost({
      source: "claude",
      model,
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cached_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
    });
    assert.ok(Math.abs(cost - 0.7) < 1e-9, model + ": " + cost);
  }
});

test("BuildItOmi Arka leaves free, local, and unpublished variants uncharged", () => {
  for (const model of blocked) {
    const hit = lookupPricing(model, { curated, litellm: { [model]: { input: 99, output: 99 } } });
    if (hit.hit) {
      assert.equal(hit.value.input, 0, model);
      assert.equal(hit.value.output, 0, model);
    }
  }
  for (const model of models) {
    assert.equal(pricing.getModelPricing(model, { source: "ollama" }).input, 0, model);
  }
  for (const source of [undefined, "cursor", "claude", "zed", "antigravity"]) {
    for (const model of ["marka-1-3-max", "my-arka-1-3-max", "arka-1.3-max/", "(Free) Arka 1.3 Max"]) {
      assert.equal(pricing.getModelPricing(model, source ? { source } : undefined).input, 0, source + ": " + model);
    }
  }
});

test("Claude Code usage from the official Arka endpoint is priced, other custom gateways stay unknown", () => {
  const base = {
    source: "claude",
    model: "arka-1.3-max",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 2_000_000,
  };
  const official = { backend: "custom", backend_origin: "https://api.builditomi.com", input_tokens: 1_000_000, total_tokens: 1_000_000 };
  const other = { backend: "custom", backend_origin: "https://gateway.example.com", output_tokens: 1_000_000, total_tokens: 1_000_000 };
  const row = { ...base, backend_usage: [
    official,
    { backend: "custom", backend_origin: "https://api.builditomi.com", output_tokens: 1_000_000, total_tokens: 1_000_000 },
  ] };
  assert.ok(Math.abs(pricing.computeRowCost(row) - 0.5) < 1e-9);
  assert.equal(pricing.getModelPricingInfo(row.model, row).status, "priced");

  const mixed = { ...base, backend_usage: [official, other] };
  assert.ok(Math.abs(pricing.computeRowCost(mixed) - 0.1) < 1e-9);
  assert.equal(pricing.getModelPricingInfo(mixed.model, mixed).status, "unpriced");

  const whitespaceModel = "Arka\t1.3 Max";
  const whitespaceRow = {
    ...base,
    model: whitespaceModel,
  };
  whitespaceRow.backend_usage = [{
    backend: "custom",
    backend_origin: "https://api.builditomi.com",
    input_tokens: base.input_tokens,
    output_tokens: base.output_tokens,
    total_tokens: base.total_tokens,
  }];
  assert.ok(Math.abs(pricing.computeRowCost(whitespaceRow) - 0.5) < 1e-9);
  assert.equal(pricing.getModelPricingInfo(whitespaceModel, whitespaceRow).status, "priced");

  for (const origin of ["https://gateway.example.com", "https://api.builditomi.com.example.com", "http://api.builditomi.com"]) {
    const unknown = { ...base, backend_usage: [{ ...base, backend: "custom", backend_origin: origin }] };
    assert.equal(pricing.computeRowCost(unknown), 0, origin);
    assert.equal(pricing.getModelPricingInfo(unknown.model, unknown).status, "unpriced", origin);
  }
  const otherModel = { ...base, model: "longcat-2.5", backend_usage: [{ ...base, backend: "custom", backend_origin: "https://api.builditomi.com" }] };
  assert.equal(pricing.computeRowCost(otherModel), 0);
});

let DatabaseSync;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch {
  DatabaseSync = null;
}

test("BuildItOmi Arka D1 migration invalidates only Arka rate cache entries", { skip: !DatabaseSync }, () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE report_model_rates (source TEXT, model TEXT, pricing_tier TEXT)");
    const remove = ["arka-1.3-max", "ARKA-1.2-MAX", "arka", "openai/arka", "openai/arka-1.3-max", "Arka 1.2 Max", "builditomi/Arka 1.3 Max", "Arka\t1.3 Max", "Arka\u202F1.3 Max", "openai/\u2003arka", "openai/arka-1-3-max"];
    const keep = ["grok-5-beta", "volcengine/ark-agent", "ark-agent", "marka-1.3-max", "provider/spark", "gpt-5.6-sol", "openrouter/arka-proxy/gpt-5.4", "arka/gpt-5.4"];
    remove.push("kimi/(Free) Arka 1.3 Max", "openai/(Free) Arka 1.2 Max");
    const insert = db.prepare("INSERT INTO report_model_rates VALUES ('claude', ?, 'peak')");
    for (const model of [...remove, ...keep]) insert.run(model);
    db.prepare("INSERT INTO report_model_rates VALUES ('antigravity', 'antigravity-arka-1.3-max', 'peak')").run();
        db.exec(fs.readFileSync(path.join(__dirname, "../cloudflare/migrations/0094_builditomi_arka_report_rates.sql"), "utf8"));
    assert.deepEqual(db.prepare("SELECT model FROM report_model_rates").all().map(r => r.model), keep);
  } finally {
    db.close();
  }
});

test("BuildItOmi provider prefixes preserve other models and decorated free routes", () => {
  const catalog = { "gpt-5.4": { input: 2.5, output: 15, cache_read: 0.25, cache_write: 0 } };
  for (const source of [undefined, "opencode", "cursor", "claude", "zed", "antigravity"]) {
    for (const model of ["arka-proxy/openai/gpt-5.4", "arka/openai/gpt-5.4"]) {
      const hit = lookupPricing(model, { curated, litellm: catalog, source });
      assert.equal(hit.hit, true, source + ": " + model);
      assert.equal(hit.value.input, 2.5, source + ": " + model);
    }
    for (const model of ["(Free) Arka 1.3 Max", "(Free) openai/arka-1.3-max", "cline-pass-openai/arka-1.3-max", "cline-free-openai/arka-1.2-max"]) {
      const info = pricing.getModelPricingInfo(model, source ? { source } : undefined);
      assert.equal(info.status, "free", source + ": " + model);
      assert.equal(info.input, 0, source + ": " + model);
    }
  }
});

test("BuildItOmi Arka handles Antigravity IDs, trimmed routes, and decorated other models", () => {
  for (const model of ["antigravity-arka-1.3-max", "antigravity-arka-1.2-max", "antigravity-arka"]) {
    const hit = lookupPricing(model, { curated, litellm: {}, source: "antigravity" });
    assert.equal(hit.hit, true, model);
    assert.equal(hit.value.input, 0.1, model);
    assert.equal(pricing.getModelPricing(model, { source: "cursor" }).input, 0, model);
  }
  assert.equal(pricing.getModelPricing("antigravity-arka-1.3-max-free", { source: "antigravity" }).input, 0);
  const catalog = { "gpt-5.4": { input: 2.5, output: 15, cache_read: 0.25, cache_write: 0 } };
  for (const source of [undefined, "cursor", "claude", "antigravity", "zed"]) {
    const hit = lookupPricing("gpt-5.4 (Arka)", { curated, litellm: catalog, source });
    if (source !== undefined) {
      assert.equal(hit.hit, true, source);
      assert.equal(hit.value.input, 2.5, source);
    }
    assert.equal(lookupPricing("arka-1.3-max/low", { curated, litellm: catalog, source }).hit, false, source);
    for (const id of ["local / Arka 1.3 Max", "ollama /openai / Arka 1.2 Max", "unpriced\t/ arka"]) {
      const blocked = lookupPricing(id, { curated, litellm: catalog, source });
      assert.equal(blocked.hit ? blocked.value.input : 0, 0, source + ": " + id);
    }
  }
});
