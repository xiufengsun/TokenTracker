"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const pricing = require("../src/lib/pricing");
const matcher = require("../src/lib/pricing/matcher");
const curatedOverrides = require("../src/lib/pricing/curated-overrides.json");
const { serveStaticFile } = require("../src/lib/static-server");
const { computeLocalAchievements } = require("../src/lib/local-api");

test("pricing positiveCache memoizes hits, returns defensive copies, and clears on reset/reload", async () => {
  pricing.resetPricingForTests();
  const state = pricing.__getStateForTests();
  assert.equal(state.positiveCache.size, 0);

  const first = pricing.getModelPricing("claude-sonnet-4-6", { source: "claude" });
  assert.ok(first.input > 0);
  assert.equal(state.positiveCache.has("claude\0claude-sonnet-4-6"), true);

  // Mutating a caller's object must never poison subsequent reads or curated tables.
  const originalInput = first.input;
  first.input = 999_999;
  const second = pricing.getModelPricing("claude-sonnet-4-6", { source: "claude" });
  assert.equal(second.input, originalInput);

  // Time-bounded promotions still evaluate `at` dynamically on every cached call.
  const promoActive = pricing.getModelPricing("gpt-6.2-astra", {
    source: "codex",
    at: "2026-11-18T00:00:00Z",
  });
  const promoExpired = pricing.getModelPricing("gpt-6.2-astra", {
    source: "codex",
    at: "2027-03-01T08:00:00Z",
  });
  const promoAgain = pricing.getModelPricing("gpt-6.2-astra", {
    source: "codex",
    at: "2027-03-01T07:59:59.999Z",
  });
  assert.equal(promoActive.ultrafast_multiplier, 3);
  assert.equal(promoExpired.ultrafast_multiplier, 6);
  assert.equal(promoAgain.ultrafast_multiplier, 3);
  assert.equal(curatedOverrides.exact["gpt-6.2-astra"].ultrafast_multiplier, 3);

  pricing.resetPricingForTests();
  assert.equal(state.positiveCache.size, 0);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pos-cache-"));
  try {
    const cachePath = path.join(dir, "pricing.json");
    pricing.getModelPricing("gpt-4o");
    assert.equal(state.positiveCache.has("gpt-4o"), true);
    await pricing.ensurePricingLoaded({
      cachePath,
      fetchImpl: async () => ({
        "gpt-4o": { input_cost_per_token: 4e-6, output_cost_per_token: 20e-6 },
      }),
    });
    assert.equal(state.positiveCache.has("gpt-4o"), false);
    assert.equal(pricing.getModelPricing("gpt-4o").input, 4);
    assert.equal(state.positiveCache.has("gpt-4o"), true);
  } finally {
    pricing.resetPricingForTests();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("matcher indexed LiteLLM and compiled fuzzy paths preserve exact provenance and ambiguity rules", () => {
  const litellm = {
    "openrouter/vendor-a/custom-model-v1": { input: 1.5, output: 6 },
    "openrouter/vendor-b/shared-conflict": { input: 1, output: 2 },
    "openrouter/vendor-c/shared-conflict": { input: 3, output: 4 },
    "openai/gpt-custom-base": { input: 2, output: 8 },
    "gpt-5.99-custom": { input: 5, output: 15 },
  };
  const curated = {
    exact: {
      "claude-fable-5-2": { input: 8, output: 40 },
    },
    alias: {},
    fuzzy: [{ match: "fable-5.2", ref: "claude-fable-5-2" }],
  };

  for (let round = 0; round < 3; round += 1) {
    const prefixHit = matcher.lookupPricing("custom-model-v1", { curated, litellm });
    assert.equal(prefixHit.hit, true);
    assert.equal(prefixHit.source, "litellm:prefix-strip");
    assert.equal(prefixHit.value.input, 1.5);

    const conflict = matcher.lookupPricing("shared-conflict", { curated, litellm });
    assert.equal(conflict.hit, false);
    assert.equal(conflict.source, "ambiguous");

    const providerMismatch = matcher.lookupPricing("anthropic/gpt-custom-base", { curated, litellm });
    assert.equal(providerMismatch.hit, false);
    assert.equal(providerMismatch.source, "provider-mismatch");

    const dotExact = matcher.lookupPricing("gpt-5-99-custom", { curated, litellm });
    assert.equal(dotExact.hit, true);
    assert.equal(dotExact.source, "litellm:exact-dot");
    assert.equal(dotExact.value.input, 5);

    const fuzzyBounded = matcher.lookupPricing("Claude Fable 5.2", { curated, litellm });
    assert.equal(fuzzyBounded.hit, true);
    assert.equal(fuzzyBounded.source, "curated:fuzzy");

    const datedRejected = matcher.lookupPricing("claude-fable-5-20250901", { curated, litellm });
    assert.equal(datedRejected.hit, false);

    const healthcareBlocked = matcher.lookupPricing("gpt-5.99-custom-healthcare", { curated, litellm });
    assert.equal(healthcareBlocked.hit, false);
  }
});

test("serveStaticFile caches injected localRuntimeConfig index.html, compresses large HTML, and invalidates on edit", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-runtime-html-cache-"));
  const indexFile = path.join(dir, "index.html");
  const padding = "<!-- dashboard shell padding -->".repeat(60);
  const initialHtml = `<!doctype html><html><head><title>v1</title><script type="module" src="/app.js"></script></head><body>${padding}</body></html>`;
  await fs.writeFile(indexFile, initialHtml);

  const originalOpen = fs.open;
  let readFileCalls = 0;
  fs.open = async (target, ...args) => {
    const handle = await originalOpen(target, ...args);
    if (target === indexFile) {
      const origRead = handle.readFile.bind(handle);
      handle.readFile = async (...readArgs) => {
        readFileCalls += 1;
        return origRead(...readArgs);
      };
    }
    return handle;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const served = await serveStaticFile(dir, url.pathname, res, {
      localRuntimeConfig: url.searchParams.get("raw") !== "1",
      acceptEncoding: req.headers["accept-encoding"] || "",
    });
    if (!served) res.writeHead(404).end();
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    // First request populates runtime HTML cache + brotli variant.
    const r1 = await fetch(`${base}/index.html`, { headers: { "accept-encoding": "br, gzip" } });
    const body1 = await r1.text();
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("cache-control"), "no-store");
    assert.equal(r1.headers.get("content-encoding"), "br");
    assert.equal(r1.headers.get("vary"), "Accept-Encoding");
    assert.ok(body1.includes("<title>v1</title>"));
    assert.ok(body1.indexOf("/api/runtime-config.js") < body1.indexOf('type="module"'));
    assert.equal(readFileCalls, 1);

    // Second request (identity) and third request (gzip) reuse cached buffer with 0 extra disk reads.
    const r2 = await fetch(`${base}/index.html`, { headers: { "accept-encoding": "identity" } });
    assert.equal(r2.headers.get("content-encoding"), null);
    assert.equal(r2.headers.get("cache-control"), "no-store");
    assert.equal(await r2.text(), body1);

    const r3 = await fetch(`${base}/index.html`, { headers: { "accept-encoding": "gzip" } });
    assert.equal(r3.headers.get("content-encoding"), "gzip");
    assert.equal(await r3.text(), body1);
    assert.equal(readFileCalls, 1, "unchanged index.html should be read from disk once");

    // Rewriting index.html changes stat signature and invalidates cache immediately.
    const updatedHtml = initialHtml.replace("<title>v1</title>", "<title>v2-updated</title>");
    await fs.writeFile(indexFile, updatedHtml);
    const r4 = await fetch(`${base}/index.html`, { headers: { "accept-encoding": "br" } });
    const body4 = await r4.text();
    assert.ok(body4.includes("<title>v2-updated</title>"));
    assert.equal(readFileCalls, 2);
  } finally {
    fs.open = originalOpen;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("computeLocalAchievements memoizes repeated hour_start timezone lookups without changing DST or fallback results", () => {
  const originalFormatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  let formatCalls = 0;
  Intl.DateTimeFormat.prototype.formatToParts = function patchedFormatToParts(...args) {
    formatCalls += 1;
    return originalFormatToParts.apply(this, args);
  };

  try {
    // 200 rows sharing only 6 distinct hourly timestamps across multiple sources/models.
    const hours = [
      "2026-11-01T08:00:00Z", // 01:00 PDT before DST fall-back (night)
      "2026-11-01T09:00:00Z", // 01:00 PST repeated DST hour (night)
      "2026-11-01T10:00:00Z", // 02:00 PST (night)
      "2026-11-01T11:00:00Z", // 03:00 PST (night)
      "2026-11-01T12:00:00Z", // 04:00 PST (night -> crosses bronze=5)
      "2026-11-01T15:00:00Z", // 07:00 PST (daytime, ignored)
    ];
    const rows = [];
    for (let i = 0; i < 200; i += 1) {
      rows.push({
        source: i % 2 === 0 ? "claude" : "codex",
        model: `model-${i % 5}`,
        hour_start: hours[i % hours.length],
        total_tokens: 100,
      });
    }

    const first = computeLocalAchievements(rows, [], {
      timeZoneContext: { timeZone: "America/Los_Angeles", offsetMinutes: -480 },
    });
    const nightOwl = first.find((b) => b.id === "night_owl");
    assert.equal(nightOwl.metric_value, 5);
    assert.equal(nightOwl.tier, 1);
    assert.equal(nightOwl.achieved.bronze, "2026-11-01T12:00:00Z");
    assert.ok(formatCalls <= hours.length, `expected <= ${hours.length} Intl formatToParts calls, got ${formatCalls}`);

    // Subsequent call with the same zone + timestamps hits cache with 0 new ICU calls.
    const callsAfterFirst = formatCalls;
    const second = computeLocalAchievements(rows, [], {
      timeZoneContext: { timeZone: "America/Los_Angeles", offsetMinutes: -480 },
    });
    assert.deepEqual(second, first);
    assert.equal(formatCalls, callsAfterFirst);

    // Invalid IANA timezone falls back cleanly to offsetMinutes.
    const fallback = computeLocalAchievements(rows, [], {
      timeZoneContext: { timeZone: "Invalid/No_Such_Zone", offsetMinutes: -480 },
    });
    assert.equal(fallback.find((b) => b.id === "night_owl").metric_value, 5);
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = originalFormatToParts;
  }
});

test("timezone memo keeps a multi-month history warm across passes", () => {
  const originalFormatToParts = Intl.DateTimeFormat.prototype.formatToParts;
  let formatCalls = 0;
  Intl.DateTimeFormat.prototype.formatToParts = function patchedFormatToParts(...args) {
    formatCalls += 1;
    return originalFormatToParts.apply(this, args);
  };

  try {
    // A year of half-hour buckets is ~17.5k keys. Every aggregation scans them in
    // order, so a cache smaller than the history evicts each key before reuse.
    const start = Date.parse("2025-01-01T00:00:00Z");
    const rows = Array.from({ length: 17_520 }, (_, i) => ({
      source: "claude",
      model: "model-a",
      hour_start: new Date(start + i * 30 * 60_000).toISOString(),
      total_tokens: 1,
    }));
    const context = { timeZoneContext: { timeZone: "Asia/Kolkata", offsetMinutes: 330 } };

    computeLocalAchievements(rows, [], context);
    assert.ok(formatCalls > 0);
    const callsAfterFirst = formatCalls;
    computeLocalAchievements(rows, [], context);
    assert.equal(formatCalls, callsAfterFirst);
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = originalFormatToParts;
  }
});
