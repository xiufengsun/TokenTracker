"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { buildSync, transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");
const { listSessionsForBrowser } = require("../src/lib/session-analytics");
const { eventCostCoverage } = require("../src/lib/cost-provenance");

const ROOT = path.join(__dirname, "..");
const BEFORE = "2027-03-31T15:59:59.999Z";
const AFTER = "2027-03-31T16:00:00Z";
const DISCOUNT = [0.4167, 1.25, 0.020833, 0.4167];
const LIST = [0.833, 2.5, 0.042, 0.833];
const fields = ["input", "output", "cache_read", "cache_write"];
const rates = (value) => fields.map((key) => value[key] || 0);
const sum = (values) => values.reduce((a, b) => a + b, 0);
const close = (a, b, label) => assert.ok(Math.abs(a - b) < 1e-9, `${label}: ${a} != ${b}`);
const aliases = ["hy4", "hy4-agent", "HY4", "HY4-AGENT", "tencent/hy4", "Tencent/HY4-AGENT",
  "openrouter/tencent/hy4", "litellm/tencent/hy4-agent", " hy4 "];
const tokens = { input_tokens: 1e6, output_tokens: 1e6, cached_input_tokens: 1e6,
  cache_creation_input_tokens: 1e6, reasoning_output_tokens: 0, total_tokens: 4e6 };
const row = (model = "hy4", hour_start = BEFORE, source = "workbuddy") =>
  ({ source, model, hour_start, ...tokens });
function loadWorker(file, context = {}) {
  const built = buildSync({ entryPoints: [path.join(ROOT, "cloudflare/worker/src", file)],
    bundle: true, write: false, platform: "node", format: "cjs" });
  const sandbox = { module: { exports: {} }, ...context };
  vm.runInNewContext(built.outputFiles[0].text, sandbox);
  return sandbox.module.exports;
}
function loadEdges(context = {}) {
  return ["leaderboard-refresh", "account-daily", "account-summary", "account-model-breakdown", "leaderboard-profile"].map((slug) => {
    const source = fs.readFileSync(path.join(ROOT, `dashboard/edge-patches/tokentracker-${slug}.ts`), "utf8");
    const block = source.match(/const MODEL_PRICING[\s\S]*?\nfunction getModelPricing\([\s\S]*?\n\}/)[0];
    const functions = ["getRowPricing", "computeRowCost", "getUsageModelPricing"].map((name) =>
      source.match(new RegExp(`\nfunction ${name}\\([\\s\\S]*?\\n\\}`))?.[0] || "").join("\n");
    const sandbox = { SOURCES_WITH_AUTHORITATIVE_COST: new Set(["grok", "cline"]), ...context };
    vm.runInNewContext(transformSync(block + functions, { loader: "ts" }).code, sandbox);
    return [slug, sandbox];
  });
}
const account = loadWorker("report-pricing.ts");
const publicPricing = loadWorker("report-public-pricing.ts");
const engines = [["local", pricing.computeRowCost], ["worker account", account.computeRowCost],
  ["worker public", publicPricing.publicRowCost], ...loadEdges().map(([name, edge]) => [name, edge.computeRowCost])];

test("Hy4 aliases use the discount since release and switch at precisely midnight Beijing, in every engine", () => {
  for (const model of aliases) {
    for (const [at, expected] of [["2026-09-01T00:00:00Z", DISCOUNT], ["2026-12-31T16:00:00Z", DISCOUNT],
      [BEFORE, DISCOUNT], [AFTER, LIST], ["2028-01-01T00:00:00Z", LIST],
      ["2027-03-31T23:59:59.999+08:00", DISCOUNT], ["2027-04-01T00:00:00+08:00", LIST], [BEFORE, DISCOUNT]]) {
      assert.deepEqual(rates(pricing.getModelPricing(model, { at })), expected, model);
      assert.deepEqual(rates(pricing.getModelPricingInfo(model, { at })), expected, model);
      for (const [name, cost] of engines) {
        close(cost(row(model, at)), sum(expected), `${name}/${model}/${at}`);
        close(cost({ ...row(model, at), hour_start: undefined, timestamp: at }), sum(expected), `${name}/timestamp`);
        // Valid timestamps win even over contradictory aggregate tiers.
        close(cost({ ...row(model, at), pricing_tier: expected === LIST ? "peak" : "hy4_list" }), sum(expected), `${name}/timestamp wins`);
        for (const [index, field] of ["input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens"].entries()) {
          const isolated = Object.fromEntries(Object.keys(tokens).map((key) => [key, 0]));
          close(cost({ ...row(model, at), ...isolated, [field]: 1e6 }), expected[index], `${name}/${field}`);
        }
      }
    }
  }
});

test("Preview, Flash, Hy3, Gemini and unrelated models retain their existing rates", () => {
  for (const [base, expected] of [["hy4-preview", LIST], ["hy4-flash", [0.069, 0.278, 0.00278, 0.069]],
    ["hy3-preview", [0.167, 0.556, 0.056, 0.167]]]) {
    for (const model of [base, `${base}-agent`, base.toUpperCase(), `tencent/${base}`, `tencent/${base}-agent`]) {
      for (const at of ["2026-12-31T00:00:00Z", BEFORE, AFTER]) {
        assert.deepEqual(rates(pricing.getModelPricing(model, { at })), expected);
        for (const [name, cost] of engines) close(cost(row(model, at)), sum(expected), `${name}/${model}`);
      }
    }
  }
  for (const model of ["gemini-3.5-flash", "gemini-3.8-flash", "gemini-4-neon", "gpt-5.4", "claude-sonnet-4-6"]) {
    for (const [name, cost] of engines) assert.equal(cost(row(model, BEFORE)), cost(row(model, AFTER)), `${name}/${model}`);
  }
});

// These variants were priced at Hy4 Preview's list rate before the discount.
// Include normalizing sources: e.g. Cursor/Antigravity strip -thinking/-high.
const legacyVariants = ["hy4-thinking", "hy4-20261101", "hy4:latest", "hy4-latest",
  "hy4-custom", "hy4-high", "hy4-agent-custom", "hy4-agent-thinking", "hy4_agent"];
test("other Hy4 variants retain their previous list rates before and after discount expiry", () => {
  for (const base of legacyVariants) for (const model of [base, base.toUpperCase(), `tencent/${base}`, `openrouter/tencent/${base}`]) {
    for (const source of ["workbuddy", "cline", "claude", "cursor", "antigravity", "zed", "unsloth"]) {
      for (const at of [BEFORE, AFTER, BEFORE]) {
        assert.deepEqual(rates(pricing.getModelPricing(model, { source, at })), LIST, `${source}/${model}`);
        assert.deepEqual(rates(pricing.getModelPricingInfo(model, { source, at })), LIST, `${source}/${model}/info`);
        for (const [name, cost] of engines) close(cost(row(model, at, source)), sum(LIST), `${name}/${source}/${model}`);
      }
    }
  }
});

test("Hy4 route names retain their source-specific pre-discount behavior", () => {
  for (const at of [BEFORE, AFTER]) {
    for (const model of ["free/hy4", "openrouter/custom/hy4", "custom/hy4", "local/hy4", "unpriced/hy4"]) {
      for (const source of ["workbuddy", "cline", "claude", "cursor", "antigravity"]) {
        for (const [name, cost] of engines) close(cost(row(model, at, source)), sum(LIST), `${name}/${source}/${model}`);
      }
    }
    for (const model of ["hy4:free", "hy4-agent:free", "tencent/hy4:free"]) {
      for (const [name, cost] of engines) {
        close(cost(row(model, at, "workbuddy")), sum(LIST), `${name}/${model}/workbuddy`);
        close(cost(row(model, at, "cline")), 0, `${name}/${model}/cline`);
        close(cost(row(model, at, "claude")), name === "local" ? 0 : sum(LIST), `${name}/${model}/claude`);
      }
    }
    // The local source normalizers historically erase these gateway prefixes.
    // Preserve that behavior, while cloud gateway guards still return zero.
    for (const model of ["cline-free/hy4", "cline-pass/hy4-agent"]) {
      for (const [name, cost] of engines) {
        close(cost(row(model, at, "workbuddy")), 0, `${name}/${model}/workbuddy`);
        for (const source of ["claude", "cursor", "antigravity"]) {
          close(cost(row(model, at, source)), name === "local" ? sum(LIST) : 0, `${name}/${model}/${source}`);
        }
      }
    }
  }
});

test("Hy4 protected free/local/subscription routes and reported costs retain their previous behavior", () => {
  for (const at of [BEFORE, AFTER]) for (const [name, cost] of engines) {
    for (const model of ["hy4-free", "hy4:free", "hy4-agent:free", "tencent/hy4-free", "cline-free/hy4", "cline-pass/hy4-agent",
      "hy4-batch", "hy4-flex"]) {
      close(cost(row(model, at, "cline")), 0, `${name}/${model}`);
    }
    for (const source of ["lmstudio", "pi-copilot", "pi-github-copilot"]) close(cost(row("hy4", at, source)), 0, `${name}/${source}`);
    for (const source of ["grok", "cline"]) close(cost({ ...row("hy4", at, source), total_cost_usd: 0.123 }), 0.123, name);
  }
  for (const model of ["local/hy4", "unpriced/hy4", "local/hy4-thinking", "unpriced/hy4-latest"]) {
    for (const at of [BEFORE, AFTER]) for (const [name, cost] of engines) {
      close(cost(row(model, at, "unsloth")), 0, `${name}/unsloth/${model}`);
    }
  }
  assert.equal(pricing.getModelPricingInfo("hy4-custom").status, "priced");
  assert.equal(pricing.getModelPricingInfo("hy4-batch").status, "unpriced");
  assert.equal(pricing.getModelPricingInfo("hy4-free").status, "free");
  close(pricing.computeRowCost({ ...row("hy4", BEFORE, "claude"), backend_usage: [{ backend: "custom", backend_origin: "https://gateway.example", ...tokens }] }), 0, "custom backend");
  for (const at of [BEFORE, AFTER]) {
    const usage = row("hy4", at, "grok");
    close(pricing.computeRowCost({ ...usage, cost_coverage: eventCostCoverage(usage, 0, "grok_usd") }), 0, "reported zero");
    for (const cost of [account.computeRowCost, publicPricing.publicRowCost]) {
      close(cost({ ...usage, cost_provenance: { reported_usd: 0, covered_tokens: tokens } }), 0, "cloud reported zero");
    }
  }
});

test("catalog snapshots follow the schedule while distinct reseller and zero prices stay authoritative", (t) => {
  t.after(() => pricing.resetPricingForTests());
  const obj = (values) => Object.fromEntries(fields.map((key, i) => [key, values[i]]));
  for (const snapshot of [DISCOUNT, LIST, [6 / 7.2, 18 / 7.2, 0.3 / 7.2, 6 / 7.2]]) {
    pricing.resetPricingForTests();
    pricing.__getStateForTests().litellmPerMillionMap = {
      "tencent/hy4": obj(snapshot), "reseller/hy4-agent": obj([2, 8, 0.1, 2]),
      "free-provider/hy4": obj([0, 0, 0, 0]), "reseller/hy4-custom": obj([1, 2, 3, 4]),
    };
    for (const at of [AFTER, BEFORE, AFTER, BEFORE]) {
      for (const model of ["tencent/hy4", "TENCENT/HY4"]) {
        const expected = at === BEFORE ? DISCOUNT : LIST;
        assert.deepEqual(rates(pricing.getModelPricingInfo(model, { at })), expected);
        // The info cache can outlive an evicted positive pricing lookup.
        pricing.__getStateForTests().positiveCache.clear();
        assert.deepEqual(rates(pricing.getModelPricingInfo(model, { at })), expected);
      }
      assert.deepEqual(rates(pricing.getModelPricing("reseller/hy4-agent", { at })), [2, 8, 0.1, 2]);
      assert.deepEqual(rates(pricing.getModelPricing("free-provider/hy4", { at })), [0, 0, 0, 0]);
      assert.deepEqual(rates(pricing.getModelPricing("reseller/hy4-custom", { at })), [1, 2, 3, 4]);
    }
  }
});

test("legacy Hy4 exact catalog rates, including free and delivery SKUs, retain precedence", (t) => {
  t.after(() => pricing.resetPricingForTests());
  const catalogModels = ["hy4-thinking", "hy4-20261101", "hy4:latest", "hy4-latest",
    "reseller/hy4-custom", "hy4-batch", "hy4-flex", "hy4-free",
    "custom/hy4", "openrouter/custom/hy4", "free/hy4", "local/hy4", "unpriced/hy4"];
  for (const expected of [LIST, [2, 8, 0.1, 2], [0, 0, 0, 0]]) {
    pricing.resetPricingForTests();
    pricing.__getStateForTests().litellmPerMillionMap = Object.fromEntries(catalogModels.map((model) =>
      [model, Object.fromEntries(fields.map((key, i) => [key, expected[i]]))]));
    for (const model of catalogModels) for (const at of [BEFORE, AFTER]) {
      assert.deepEqual(rates(pricing.getModelPricing(model, { source: "workbuddy", at })), expected, model);
    }
  }
});

test("undated cards and cache revisions roll over once while historical cache writes remain discounted", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(BEFORE) });
  pricing.resetPricingForTests();
  const revision = pricing.getPricingRevision();
  const displays = [loadWorker("report-pricing.ts", { Date }).getUsageModelPricing,
    loadEdges({ Date }).find(([slug]) => slug === "account-model-breakdown")[1].getUsageModelPricing];
  assert.deepEqual(rates(pricing.getModelPricingInfo("hy4")), DISCOUNT);
  for (const display of displays) assert.deepEqual(rates(display("hy4", "workbuddy")), DISCOUNT);
  t.mock.timers.setTime(Date.parse(AFTER));
  assert.equal(pricing.getPricingRevision(), revision + 1);
  assert.equal(pricing.getPricingRevision(), revision + 1);
  for (const at of [undefined, "invalid"]) assert.deepEqual(rates(pricing.getModelPricingInfo("hy4", { at })), LIST);
  for (const display of displays) {
    assert.deepEqual(rates(display("hy4", "workbuddy")), LIST);
    assert.deepEqual(rates(display("hy4", "workbuddy", BEFORE)), DISCOUNT);
  }
  assert.deepEqual(rates(pricing.getModelPricingInfo("hy4", { at: BEFORE })), DISCOUNT);
});

test("Hy4 session totals use dated buckets, date filtering and legacy session dates across rollover", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(BEFORE) });
  for (const model of aliases.map((model) => model.trim())) for (const dates of [[BEFORE], [AFTER], [BEFORE, AFTER]]) {
    const total = Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, value * dates.length]));
    const record = { session_hash: "hy4-session", session_id: "hy4-session", source: "workbuddy", model,
      started_at: dates[0], ended_at: dates.at(-1), tokens: total, total_tokens: total.total_tokens,
      model_usage: [{ model, ...total }], usage_buckets: dates.map((timestamp) => ({ model, timestamp, ...tokens })) };
    const expected = dates.reduce((cost, at) => cost + sum(at === BEFORE ? DISCOUNT : LIST), 0);
    for (const now of [BEFORE, AFTER]) {
      t.mock.timers.setTime(Date.parse(now));
      const result = listSessionsForBrowser([record], { timeZone: "Asia/Shanghai" }).sessions[0];
      close(result.cost_usd, expected, `${model}/session`);
      close(result.model_usage[0].cost_usd, expected, `${model}/model`);
      if (dates.length === 2) {
        for (const [day, rates] of [["2027-03-31", DISCOUNT], ["2027-04-01", LIST]]) {
          close(listSessionsForBrowser([record], { timeZone: "Asia/Shanghai", from: day, to: day }).sessions[0].cost_usd, sum(rates), day);
        }
      } else {
        for (const usage_buckets of [undefined, [], [{ model, timestamp: AFTER, input_tokens: 1 }]]) {
          close(listSessionsForBrowser([{ ...record, usage_buckets }]).sessions[0].cost_usd, expected, "legacy fallback");
        }
      }
    }
  }
});

test("SQLite aggregation, D1 invalidation and the actual rate-cache builder retain both Hy4 periods", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const { pricingTierSql } = loadWorker("report-usage.ts");
    db.exec("CREATE TABLE usage(model TEXT, hour_start TEXT, input_tokens INTEGER)");
    for (const model of aliases) for (const at of ["2027-03-31T23:59:59.999+08:00", "2027-04-01T00:00:00+08:00"]) {
      db.prepare("INSERT INTO usage VALUES (?, ?, 1000000)").run(model, at);
    }
    const groups = db.prepare(`SELECT model, ${pricingTierSql("model", "hour_start")} AS pricing_tier, sum(input_tokens) AS input_tokens
      FROM usage GROUP BY model, pricing_tier`).all();
    assert.equal(groups.length, aliases.length * 2);
    for (const group of groups) for (const [name, cost] of engines.slice(1)) {
      close(cost({ ...row(group.model), ...group, hour_start: undefined, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0 }),
        group.pricing_tier === "hy4_list" ? LIST[0] : DISCOUNT[0], name);
    }
    db.exec("CREATE TABLE report_model_rates(source TEXT, model TEXT, pricing_tier TEXT, input REAL, output REAL, cached REAL, creation REAL, reasoning REAL, PRIMARY KEY(source,model,pricing_tier))");
    const siblings = ["hy4-preview", "hy4-preview-agent", "hy4-flash", "hy4-flash-agent", "hy3-preview", "gemini-3.8-flash"];
    for (const model of [...aliases, "hy4-custom", "hy4:free", "tencent/hy4-agent-custom", "free/hy4", ...siblings]) db.prepare("INSERT INTO report_model_rates VALUES ('workbuddy',?,'peak',1,2,3,4,5)").run(model);
    const migration = fs.readFileSync(path.join(ROOT, "cloudflare/migrations/0092_hy4_discount_report_rates.sql"), "utf8");
    db.exec(migration); db.exec(migration);
    assert.deepEqual(db.prepare("SELECT model FROM report_model_rates ORDER BY model").all().map((r) => r.model), siblings.sort());
    const refresh = fs.readFileSync(path.join(ROOT, "cloudflare/worker/src/report-refresh.ts"), "utf8");
    const calc = refresh.match(/function calcRates\([\s\S]*?\n\}/)[0];
    const calcRates = vm.runInNewContext(transformSync(calc, { loader: "ts" }).code + "\ncalcRates;", { computeRowCost: publicPricing.publicRowCost });
    for (const [tier, expected] of [["peak", DISCOUNT], ["hy4_list", LIST]]) {
      const cached = calcRates("workbuddy", "tencent/hy4-agent", tier);
      assert.deepEqual([cached.input, cached.output, cached.cached, cached.creation], expected);
      for (const model of legacyVariants) {
        const legacy = calcRates("workbuddy", model, tier);
        assert.deepEqual([legacy.input, legacy.output, legacy.cached, legacy.creation], LIST, model);
      }
      assert.equal(calcRates("lmstudio", "hy4", tier).input, 0);
      assert.equal(calcRates("cline", "hy4:free", tier).input, 0);
    }
  } finally { db.close(); }
});

test("Postgres aggregation preserves both Hy4 tiers within a UTC day and leaves sibling calendars intact", async () => {
  const { fixture } = require("./helpers/cloud-cost-fixture");
  const { migration } = require("./helpers/cloud-usage-archive-fixture");
  const f = await fixture();
  try {
    await f.db.exec(migration("20261229120000_gemini-flash-time-pricing.sql"));
    const sql = migration("20261231070000_hy4-discount-time-pricing.sql");
    await f.db.exec(sql); await f.db.exec(sql);
    for (const model of aliases) {
      assert.equal(await f.call("leaderboard_pricing_tier", [model, BEFORE]), "peak");
      assert.equal(await f.call("leaderboard_pricing_tier", [model, "2027-04-01T00:00:00+08:00"]), "hy4_list");
    }
    for (const model of ["hy4-preview", "hy4-preview-agent", "hy4-flash", "hy4-flash-agent", "hy3-preview", "hy4-custom"]) {
      assert.equal(await f.call("leaderboard_pricing_tier", [model, AFTER]), "peak");
    }
    assert.equal(await f.call("leaderboard_pricing_tier", ["gemini-3.8-flash", AFTER]), "gemini_2027");
    assert.equal(await f.call("leaderboard_pricing_tier", ["deepseek-v4-pro", "2026-08-23T02:00:00Z"]), "off_peak");
    for (const at of ["2027-03-31T15:30:00Z", AFTER]) {
      await f.db.query(`INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,input_tokens,output_tokens,cached_input_tokens,
        cache_creation_input_tokens,reasoning_output_tokens,billable_total_tokens,conversations)
        VALUES ($1,$2,'workbuddy','hy4',$3,4000000,1000000,1000000,1000000,1000000,0,4000000,1)`, [f.user, f.device, at]);
    }
    const groups = await f.call("account_usage_grouped", [f.user, [f.device], "2027-03-31T00:00:00Z", "2027-04-01T00:00:00Z", "day", "UTC", 0]);
    assert.equal(groups.length, 2);
    assert.ok(groups.every((r) => r.bucket === "2027-03-31"));
    close(groups.reduce((cost, r) => cost + account.computeRowCost(r), 0), sum(DISCOUNT) + sum(LIST), "mixed UTC day");
  } finally { await f.db.close(); }
});

test("self-host upgrade adds Hy4 after the unchanged Gemini step and is repeatable", async () => {
  const { platform } = require("./helpers/self-host-fixture.cjs");
  const { install } = require("../scripts/self-host/install.cjs");
  const { steps } = require("../scripts/self-host/manifest.cjs");
  const db = await platform();
  try {
    // Simulate the pre-Hy4 schema, then apply only the appended migration.
    const all = steps();
    const hy4Index = all.findIndex((step) => step.id === "16-hy4-discount-time-pricing");
    for (const step of all.slice(0, hy4Index)) await db.exec(step.sql);
    const definition = async () => (await db.query("SELECT pg_get_functiondef('account_usage_grouped(uuid,uuid[],timestamptz,timestamptz,text,text,integer)'::regprocedure) AS def")).rows[0].def;
    const before = await definition();
    assert.equal(all[hy4Index].id, "16-hy4-discount-time-pricing");
    for (let i = 0; i < 2; i++) await db.exec(all[hy4Index].sql);
    assert.equal(await definition(), before, "upgrade preserves the existing aggregation function");
    assert.equal((await db.query("SELECT leaderboard_pricing_tier('hy4', $1) AS tier", [AFTER])).rows[0].tier, "hy4_list");
  } finally { await db.close(); }
  const fresh = await platform();
  try {
    await install(fresh); await install(fresh);
    assert.equal((await fresh.query("SELECT leaderboard_pricing_tier('hy4', $1) AS tier", [BEFORE])).rows[0].tier, "peak");
    assert.equal((await fresh.query("SELECT leaderboard_pricing_tier('hy4', $1) AS tier", [AFTER])).rows[0].tier, "hy4_list");
  } finally { await fresh.close(); }
});

test("warm local model-breakdown cache updates cards at expiry without changing historical totals", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hy4-pricing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queuePath = path.join(dir, "queue.jsonl");
  fs.writeFileSync(queuePath, [row("hy4", "2027-03-31T15:30:00Z"), row("hy4", AFTER)].map(JSON.stringify).join("\n") + "\n");
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(BEFORE) });
  const { createLocalApiHandler } = require("../src/lib/local-api");
  const handler = createLocalApiHandler({ queuePath, trackerDataDir: dir });
  const url = new URL("http://localhost/functions/tokentracker-usage-model-breakdown?from=2027-03-31&to=2027-04-01&tz=UTC");
  for (const [now, expected] of [[BEFORE, DISCOUNT], [AFTER, LIST]]) {
    t.mock.timers.setTime(Date.parse(now));
    let body;
    const res = { statusCode: 200, setHeader() {}, writeHead(code) { this.statusCode = code; }, end(value) { body = value; } };
    await handler({ method: "GET", headers: { host: "localhost" } }, res, url);
    assert.equal(res.statusCode, 200);
    const model = JSON.parse(body).sources[0].models[0];
    assert.deepEqual(rates(model.pricing), expected);
    close(Number(model.totals.total_cost_usd), sum(DISCOUNT) + sum(LIST), "historical total");
  }
});

test("converted LiteLLM catalog rates follow the Hy4 schedule despite decimal rounding", (t) => {
  t.after(() => pricing.resetPricingForTests());
  const { buildLitellmPerMillionMap } = require("../src/lib/pricing/matcher");
  for (const factor of [1, 0.5]) {
    pricing.resetPricingForTests();
    const official = [6, 18, 0.3, 6].map((rmb) => rmb * factor / 7.2);
    const entry = (values) => ({
      input_cost_per_token: values[0] / 1e6,
      output_cost_per_token: values[1] / 1e6,
      cache_read_input_token_cost: values[2] / 1e6,
      cache_creation_input_token_cost: values[3] / 1e6,
    });
    pricing.__getStateForTests().litellmPerMillionMap = buildLitellmPerMillionMap({
      "tencent/hy4": entry(official),
      "tencent/hy4-agent": entry(official),
      "reseller/hy4": entry([1, 3, 0.05, 1]),
      "free-provider/hy4": entry([0, 0, 0, 0]),
    });
    for (const model of ["tencent/hy4", "tencent/hy4-agent"]) {
      assert.deepEqual(rates(pricing.getModelPricing(model, { at: BEFORE })), DISCOUNT, model);
      assert.deepEqual(rates(pricing.getModelPricing(model, { at: AFTER })), LIST, model);
    }
    for (const at of [BEFORE, AFTER]) {
      assert.deepEqual(rates(pricing.getModelPricing("reseller/hy4", { at })), [1, 3, 0.05, 1]);
      assert.deepEqual(rates(pricing.getModelPricing("free-provider/hy4", { at })), [0, 0, 0, 0]);
    }
  }
});

test("live LiteLLM rounded USD rates follow the Hy4 schedule and include cache writes", (t) => {
  t.after(() => pricing.resetPricingForTests());
  const { buildLitellmPerMillionMap } = require("../src/lib/pricing/matcher");
  // Upstream entries verified 2027-01-01. LiteLLM omits cache creation pricing.
  const snapshots = [
    { input_cost_per_token: 4.17e-7, output_cost_per_token: 0.0000012505, cache_read_input_token_cost: 2.1e-8 },
    { input_cost_per_token: 8.34e-7, output_cost_per_token: 0.000002501, cache_read_input_token_cost: 4.2e-8 },
  ];
  for (const snapshot of snapshots) {
    pricing.resetPricingForTests();
    pricing.__getStateForTests().litellmPerMillionMap = buildLitellmPerMillionMap({
      "tencent/hy4": snapshot,
      "TENCENT/hy4-agent": snapshot,
      "opencode/hy4": snapshot,
      "gmi/tencent/hy4": { ...snapshot, cache_creation_input_token_cost: snapshot.input_cost_per_token },
      "tencent/hy4-preview": snapshots[0],
      "reseller/hy4": { input_cost_per_token: 1e-6, output_cost_per_token: 3e-6, cache_read_input_token_cost: 0.05e-6 },
      "free-provider/hy4": { input_cost_per_token: 0, output_cost_per_token: 0, cache_read_input_token_cost: 0 },
      "no-write/hy4": { ...snapshot, cache_creation_input_token_cost: 0 },
    });
    for (const model of ["tencent/hy4", "TENCENT/HY4", "tencent/hy4-agent", "opencode/hy4", "gmi/tencent/hy4"]) {
      for (const [at, expected] of [[BEFORE, DISCOUNT], [AFTER, LIST], [BEFORE, DISCOUNT]]) {
        assert.deepEqual(rates(pricing.getModelPricing(model, { at })), expected, model + "/" + at);
        assert.deepEqual(rates(pricing.getModelPricingInfo(model, { at })), expected, model + "/info/" + at);
        close(pricing.computeRowCost(row(model, at)), sum(expected), model + "/cost/" + at);
      }
    }
    for (const at of [BEFORE, AFTER]) {
      assert.deepEqual(rates(pricing.getModelPricing("reseller/hy4", { at })), [1, 3, 0.05, 0]);
      assert.deepEqual(rates(pricing.getModelPricing("free-provider/hy4", { at })), [0, 0, 0, 0]);
      assert.equal(pricing.getModelPricing("no-write/hy4", { at }).input, snapshot.input_cost_per_token * 1e6);
      assert.equal(pricing.getModelPricing("no-write/hy4", { at }).cache_write, 0);
    }
  }
});

test("cloud Hy4 pricing preserves zero rates for decorated Batch and Flex routes", () => {
  const cloud = [["worker account", account.computeRowCost], ["worker public", publicPricing.publicRowCost],
    ...loadEdges().map(([name, edge]) => [name, edge.computeRowCost])];
  for (const model of ["(batch)/hy4", "(flex)/hy4-agent", "provider.batch/hy4", "provider flex/hy4", "batch/hy4"]) {
    for (const at of [BEFORE, AFTER]) for (const [name, cost] of cloud) {
      assert.equal(cost(row(model, at)), 0, name + "/" + model + "/" + at);
    }
  }
});

test("Hy4 database tiers and cache invalidation match JavaScript whitespace trimming", async () => {
  const { pricingTierSql } = loadWorker("report-usage.ts");
  const { fixture } = require("./helpers/cloud-cost-fixture");
  const { migration } = require("./helpers/cloud-usage-archive-fixture");
  const db = new DatabaseSync(":memory:");
  const f = await fixture();
  const padded = ["\t", "\n", "\r", "\u00a0", "\u3000", "\ufeff", " "].map((w) => w + "TENCENT/HY4" + w);
  try {
    await f.db.exec(migration("20261229120000_gemini-flash-time-pricing.sql"));
    await f.db.exec(migration("20261231070000_hy4-discount-time-pricing.sql"));
    db.exec("CREATE TABLE report_model_rates(model TEXT)");
    for (const model of padded) for (const at of [BEFORE, AFTER]) {
      const expected = at === AFTER ? "hy4_list" : "peak";
      const value = db.prepare("SELECT " + pricingTierSql("?1", "?2") + " AS tier").get(model, at);
      assert.equal(value.tier, expected, JSON.stringify(model));
      assert.equal(await f.call("leaderboard_pricing_tier", [model, at]), expected, JSON.stringify(model));
      for (const [name, cost] of engines.slice(1)) {
        close(cost({ ...row(model, at), hour_start: undefined, pricing_tier: value.tier }), sum(at === AFTER ? LIST : DISCOUNT), name);
      }
    }
    for (const model of [...padded, "\thy4-preview\t", "\thy4-flash\n"]) db.prepare("INSERT INTO report_model_rates VALUES (?)").run(model);
    db.exec(fs.readFileSync(path.join(ROOT, "cloudflare/migrations/0092_hy4_discount_report_rates.sql"), "utf8"));
    assert.deepEqual(db.prepare("SELECT model FROM report_model_rates").all().map((r) => r.model), ["\thy4-preview\t", "\thy4-flash\n"]);
  } finally { db.close(); await f.db.close(); }
});

test("cloud Hy4 pricing preserves existing Cline gateway substring exclusions", () => {
  const cloud = [["local", pricing.computeRowCost], ["worker account", account.computeRowCost], ["worker public", publicPricing.publicRowCost],
    ...loadEdges().map(([name, edge]) => [name, edge.computeRowCost])];
  for (const model of ["gateway-cline-free/hy4", "gateway-cline-pass/hy4-agent", "cline-free/hy4"]) {
    for (const at of [BEFORE, AFTER]) for (const [name, cost] of cloud) {
      assert.equal(cost(row(model, at, "cline")), 0, name + "/" + model + "/" + at);
    }
  }
});
