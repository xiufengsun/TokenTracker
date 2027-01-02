"use strict";
const BEFORE = "2026-11-30T23:59:59.999Z";
const AFTER = "2026-12-01T00:00:00Z";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { buildSync, transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");
const { listSessionsForBrowser, buildSessionAnalytics, peekCachedSessionAnalytics, resolveSessionSidecarPath } = require("../src/lib/session-analytics");

const ROOT = path.join(__dirname, "..");
const fields = ["input", "output", "cache_read", "cache_write"];
const rates = (value) => fields.map((key) => value[key] || 0);
const sum = (values) => values.reduce((a, b) => a + b, 0);
const close = (a, b, label) => assert.ok(Math.abs(a - b) < 1e-9, `${label}: ${a} != ${b}`);
const tokens = { input_tokens: 1e6, output_tokens: 1e6, cached_input_tokens: 1e6,
  cache_creation_input_tokens: 1e6, reasoning_output_tokens: 0, total_tokens: 4e6 };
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


const GEM_OLD = [2, 10, 0.1, 0], GEM_NEW = [4, 20, 0.2, 0];
const SOL_OLD = [4, 20, 0.4, 5], SOL_NEW = [5, 30, 0.5, 6.25];
const cases = [
  ...["gemini-4-carbon", "gemini-4.carbon", "google/gemini-4-carbon", "GEMINI-4-CARBON",
    "gemini-4-carbon-high", "gemini-4-carbon-control", "gemini-4-carbon-tiered-high",
    "gemini-4-argon", "gemini-4.argon", "openrouter/google/gemini-4-argon", "gemini-4-argon-high"]
    .map((model) => ({ model, old: GEM_OLD, current: GEM_NEW })),
  ...["gpt-5.6-sol", "gpt-5.6", "openai/gpt-5.6-sol", "gpt-5.6-sol-high", "gpt-5.6-solhigh", "GPT-5.6 Sol"]
    .map((model) => ({ model, old: SOL_OLD, current: SOL_NEW })),
];
const row = (model, hour_start = BEFORE, source = "codex") => ({ source, model, hour_start, ...tokens });

test("post-promotion rates and existing aliases switch by usage time in every pricing engine", (t) => {
  t.after(() => pricing.resetPricingForTests());
  pricing.resetPricingForTests();
  for (const { model, old, current } of cases) {
    for (const [at, expected] of [[AFTER, current], [BEFORE, old],
      ["2026-12-01T07:59:59.999+08:00", old], ["2026-12-01T08:00:00+08:00", current],
      ["2026-12-15T00:00:00Z", current], ["2027-01-12T00:00:00Z", current], [BEFORE, old]]) {
      for (const [name, cost] of engines) {
        // Preserve the existing local lookup for this provider-prefixed Carbon ID.
        if (name === "local" && model === "google/gemini-4-carbon") {
          assert.equal(cost(row(model, at)), 0);
          continue;
        }
        close(cost(row(model, at)), sum(expected), "${name}/${model}/${at}");
        for (const [i, field] of ["input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens"].entries()) {
          const isolated = Object.fromEntries(Object.keys(tokens).map((k) => [k, 0]));
          close(cost({ ...row(model, at), ...isolated, [field]: 1e6 }), expected[i], "${name}/${model}/${field}");
        }
      }
      if (model !== "google/gemini-4-carbon") {
        assert.deepEqual(rates(pricing.getModelPricing(model, { at })), expected, model);
        assert.deepEqual(rates(pricing.getModelPricingInfo(model, { at })), expected, model + "/info");
      }
    }
  }
});

test("aggregated tiers, undated history and warm caches preserve both price periods", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(BEFORE) });
  t.after(() => pricing.resetPricingForTests());
  pricing.resetPricingForTests();
  const revision = pricing.getPricingRevision();
  for (const [model, old] of [["gemini-4-carbon", GEM_OLD], ["gemini-4-argon", GEM_OLD], ["gpt-5.6-sol", SOL_OLD]]) {
    assert.deepEqual(rates(pricing.getModelPricingInfo(model)), old);
  }
  t.mock.timers.setTime(Date.parse(AFTER));
  assert.equal(pricing.getPricingRevision(), revision + 1);
  for (const [model, old, current] of [["gemini-4-carbon", GEM_OLD, GEM_NEW],
    ["gemini-4-argon", GEM_OLD, GEM_NEW], ["gpt-5.6-sol", SOL_OLD, SOL_NEW]]) {
    assert.deepEqual(rates(pricing.getModelPricingInfo(model)), current);
    assert.deepEqual(rates(pricing.getModelPricingInfo(model, { at: BEFORE })), old);
    const returned = pricing.getModelPricing(model, { at: AFTER });
    returned.input = 999;
    assert.deepEqual(rates(pricing.getModelPricing(model, { at: AFTER })), current);
    pricing.__getStateForTests().positiveCache.clear();
    assert.deepEqual(rates(pricing.getModelPricingInfo(model, { at: BEFORE })), old);
    for (const [name, cost] of engines.slice(1)) {
      const undated = { ...row(model), hour_start: undefined };
      close(cost(undated), sum(old), name + "/legacy");
      close(cost({ ...undated, pricing_tier: "peak" }), sum(old), name + "/peak");
      close(cost({ ...undated, pricing_tier: "december_2026" }), sum(current), name + "/new tier");
      close(cost({ ...undated, hour_start: "invalid", pricing_tier: "december_2026" }), sum(current), name + "/invalid");
      close(cost({ ...undated, timestamp: BEFORE, pricing_tier: "december_2026" }), sum(old), name + "/timestamp");
      close(cost({ ...row(model, AFTER), pricing_tier: "peak" }), sum(current), name + "/timestamp wins");
    }
  }
});

test("sibling models, free routes, custom prices and reported costs retain existing behavior", (t) => {
  t.after(() => pricing.resetPricingForTests());
  pricing.resetPricingForTests();
  for (const at of [BEFORE, AFTER]) {
    for (const [name, cost] of engines) {
      close(cost(row("gpt-5.6-terra", at)), 16.7, name + "/terra");
      close(cost(row("gpt-5.6-luna", at)), 1.67, name + "/luna");
      close(cost(row("gpt-5.6-cyber", at)), 12.5 + 75 + 1.25 + 15.625, name + "/cyber");
      for (const model of ["gemini-4-carbon", "gemini-4-argon", "gpt-5.6-sol"]) {
        close(cost(row(model, at, "lmstudio")), 0, name + "/local");
        close(cost(row("cline-free/" + model, at, "cline")), 0, name + "/free");
        close(cost(row(model + "-batch", at)), 0, name + "/batch");
        close(cost({ ...row(model, at, "cline"), total_cost_usd: 0.123 }), 0.123, name + "/reported");
      }
    }
  }
  pricing.resetPricingForTests();
  pricing.__getStateForTests().litellmPerMillionMap = {
    "reseller/gemini-4-carbon": { input: 3, output: 9, cache_read: 0.3, cache_write: 1 },
    "reseller/gpt-5.6-sol": { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  };
  for (const at of [BEFORE, AFTER, BEFORE]) {
    assert.deepEqual(rates(pricing.getModelPricing("reseller/gemini-4-carbon", { at })), [3, 9, 0.3, 1]);
    assert.deepEqual(rates(pricing.getModelPricing("reseller/gpt-5.6-sol", { at })), [0, 0, 0, 0]);
  }
});

test("GPT-5.6 Sol long-context multipliers apply to each period's base rates", () => {
  for (const [at, expected] of [
    [BEFORE, [8, 30, 0.8, 10]],
    [AFTER, [10, 45, 1, 12.5]],
    [BEFORE, [8, 30, 0.8, 10]],
  ]) {
    const input = { ...row("gpt-5.6-sol", at), long_context_input_tokens: 1e6,
      long_context_output_tokens: 1e6, long_context_cached_input_tokens: 1e6,
      long_context_cache_creation_input_tokens: 1e6 };
    close(pricing.computeRowCost(input), sum(expected), at);
    for (const [i, field] of ["input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens"].entries()) {
      const isolated = { source: "codex", model: "gpt-5.6-sol", hour_start: at, [field]: 1e6, ["long_context_" + field]: 1e6 };
      close(pricing.computeRowCost(isolated), expected[i], at + "/" + field);
    }
  }
});

test("sessions spanning the promotion boundary use each dated bucket", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(AFTER) });
  for (const { model, old, current } of cases.filter(({ model }) =>
    ["gemini-4-carbon", "gemini-4-argon", "gpt-5.6-sol", "gpt-5.6"].includes(model))) {
    const total = Object.fromEntries(Object.entries(tokens).map(([k, v]) => [k, v * 2]));
    const record = { session_hash: "postpromo", session_id: "postpromo", source: "codex", model,
      started_at: BEFORE, ended_at: AFTER, tokens: total, total_tokens: total.total_tokens,
      model_usage: [{ model, ...total }],
      usage_buckets: [BEFORE, AFTER].map((timestamp) => ({ model, timestamp, ...tokens })) };
    close(listSessionsForBrowser([record]).sessions[0].cost_usd, sum(old) + sum(current), model);
    close(listSessionsForBrowser([{ ...record, usage_buckets: [] }]).sessions[0].cost_usd, 2 * sum(old), model + "/fallback");
  }
});

test("SQLite and D1 price both new aggregates and legacy daily rollups without rewriting usage", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const usage = loadWorker("report-usage.ts");
    const refresh = fs.readFileSync(path.join(ROOT, "cloudflare/worker/src/report-refresh.ts"), "utf8");
    const sandbox = { computeRowCost: publicPricing.publicRowCost,
      reportPricingTierSql: usage.reportPricingTierSql, reportTable: "tokentracker_leaderboard_rollup_daily_v2" };
    vm.createContext(sandbox);
    const code = [refresh.match(/function calcRates\([\s\S]*?\n\}/)[0],
      refresh.match(/async function updateReportRates\([\s\S]*?\n\}/)[0]].join("\n");
    vm.runInContext(transformSync(code, { loader: "ts" }).code, sandbox);
    db.exec("CREATE TABLE tokentracker_leaderboard_rollup_daily_v2(user_id TEXT DEFAULT 'm',source TEXT,model TEXT,day TEXT,pricing_tier TEXT,input_tokens INTEGER);" +
      "CREATE INDEX report_rollup_user ON tokentracker_leaderboard_rollup_daily_v2(source,day);" +
      "CREATE TABLE report_model_rates(source TEXT,model TEXT,pricing_tier TEXT,input REAL,output REAL,cached REAL,creation REAL,reasoning REAL,PRIMARY KEY(source,model,pricing_tier));");
    const insert = db.prepare("INSERT INTO report_model_rates VALUES (?,?,?,?,?,?,?,?)");
    const put = (source, model, tier) => {
      const r = sandbox.calcRates(source, model, tier);
      insert.run(source, model, tier, r.input, r.output, r.cached, r.creation, r.reasoning);
    };
    const models = [...cases.map((c) => c.model), "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5-6-sol", "gemini-4-neon"];
    for (const model of models) {
      for (const at of [BEFORE, "2026-12-01T07:59:59.999+08:00"]) {
        const sql = "SELECT " + usage.pricingTierSql("model", "hour_start") +
          " AS tier FROM (SELECT ? AS model, ? AS hour_start)";
        assert.equal(db.prepare(sql).get(model, at).tier, "peak", model);
      }
      for (const source of ["codex", "cursor", "lmstudio"]) {
        put(source, model, "peak");
        db.prepare("INSERT INTO tokentracker_leaderboard_rollup_daily_v2(source,model,day,pricing_tier,input_tokens) VALUES (?,?,?,?,?)").run(source, model, "2026-11-30", "peak", 1e6);
        db.prepare("INSERT INTO tokentracker_leaderboard_rollup_daily_v2(source,model,day,pricing_tier,input_tokens) VALUES (?,?,?,?,?)").run(source, model, "2026-12-01", "peak", 1e6);
      }
      assert.equal(db.prepare("SELECT " + usage.pricingTierSql("model", "hour_start") +
        " AS tier FROM (SELECT ? AS model, ? AS hour_start)").get(model, AFTER).tier,
        model === "gpt-5-6-sol" || model === "gemini-4-neon" ? "peak" : "december_2026", model);
    }
    for (const [source, model] of sourceSolAliases) {
      db.prepare("INSERT INTO tokentracker_leaderboard_rollup_daily_v2(source,model,day,pricing_tier,input_tokens) VALUES (?,?,?,?,?)")
        .run(source, model, "2026-12-01", "peak", 1e6);
    }
    put("codex", "unrelated", "peak");
    const oldRates = db.prepare("SELECT * FROM report_model_rates ORDER BY source,model,pricing_tier").all();
    const oldUsage = db.prepare("SELECT * FROM tokentracker_leaderboard_rollup_daily_v2").all();
    const migration = fs.readFileSync(path.join(ROOT, "cloudflare/migrations/0095_december_2026_postpromo_report_rates.sql"), "utf8");
    // Previously cached December values must also be invalidated.
    insert.run("antigravity", "gemini-4-carbon-control", "december_2026", 0, 0, 0, 0, 0);
    db.exec(migration);
    db.exec(migration);
    assert.deepEqual(db.prepare("SELECT * FROM report_model_rates WHERE pricing_tier='peak' ORDER BY source,model,pricing_tier").all(), oldRates);
    assert.equal(db.prepare("SELECT count(*) AS n FROM report_model_rates WHERE pricing_tier='december_2026'").get().n, 0);
    const dbAdapter = {
      prepare(sql) {
        const stmt = db.prepare(sql.replaceAll("INDEXED BY report_rollup_user", ""));
        return { bind(...args) {
          return {
            async all() { return { results: stmt.all(...args) }; },
            async run() { return stmt.run(...args); },
          };
        } };
      },
    };
    const join = refresh.match(/JOIN report_model_rates p ON p\.source=r\.source[^\n]+/g).at(-1);
    const joinSql = vm.runInContext("`" + join + "`", sandbox);
    const total = () => db.prepare("SELECT sum(r.input_tokens*p.input)/1000000.0 AS cost FROM tokentracker_leaderboard_rollup_daily_v2 r " + joinSql).get().cost;
    await sandbox.updateReportRates(dbAdapter, "2026-11-30", "2026-12-01");
    for (const source of ["codex", "cursor", "lmstudio"]) for (const model of models) {
      if (model === "gpt-5-6-sol" || model === "gemini-4-neon") continue;
      const actual = db.prepare("SELECT input,output,cached,creation,reasoning FROM report_model_rates WHERE source=? AND model=? AND pricing_tier='december_2026'").get(source, model);
      const expected = sandbox.calcRates(source, model, "december_2026");
      assert.deepEqual({ ...actual }, Object.fromEntries(["input", "output", "cached", "creation", "reasoning"].map((k) => [k, expected[k]])), source + "/" + model);
    }
    let expected = 0;
    for (const [source, model] of sourceSolAliases) {
      const stored = db.prepare("SELECT input FROM report_model_rates WHERE source=? AND model=? AND pricing_tier='december_2026'").get(source, model);
      assert.equal(stored.input, 5, source + "/" + model);
      expected += 5;
    }
    for (const source of ["codex", "cursor", "lmstudio"]) for (const model of models) {
      for (const at of [BEFORE, AFTER]) expected += publicPricing.publicRowCost({ source, model, hour_start: at, input_tokens: 1e6 });
    }
    close(total(), expected, "legacy daily rollups");
    // Both owner-scoped and global discovery regenerate a missing new-period rate.
    db.exec("DELETE FROM report_model_rates WHERE pricing_tier='december_2026'");
    await sandbox.updateReportRates(dbAdapter, "2026-11-30", "2026-12-01", { lower: "a", upper: "z", first: true });
    close(total(), expected, "owner regeneration");
    db.exec("DELETE FROM report_model_rates WHERE pricing_tier='december_2026'");
    await sandbox.updateReportRates(dbAdapter, "2026-11-30", "2026-12-01");
    close(total(), expected, "global regeneration");
    assert.deepEqual(db.prepare("SELECT * FROM tokentracker_leaderboard_rollup_daily_v2").all(), oldUsage);
  } finally { db.close(); }
});

test("Postgres aggregation splits account usage at the December boundary", async () => {
  const { fixture } = require("./helpers/cloud-cost-fixture");
  const { migration } = require("./helpers/cloud-usage-archive-fixture");
  const f = await fixture();
  try {
    await f.db.exec(migration("20261229120000_gemini-flash-time-pricing.sql"));
    await f.db.exec(migration("20261231070000_hy4-discount-time-pricing.sql"));
    const sql = migration("20270101090000_december-2026-postpromo-time-pricing.sql");
    await f.db.exec(sql);
    await f.db.exec(sql);
    for (const { model } of cases) {
      assert.equal(await f.call("leaderboard_pricing_tier", [model, BEFORE]), "peak", model);
      assert.equal(await f.call("leaderboard_pricing_tier", [model, AFTER]), "december_2026", model);
    }
    assert.equal(await f.call("leaderboard_pricing_tier", ["gemini-3.8-flash", "2027-01-01T00:00:00Z"]), "gemini_2027");
    assert.equal(await f.call("leaderboard_pricing_tier", ["hy4", "2027-04-01T00:00:00+08:00"]), "hy4_list");
    assert.equal(await f.call("leaderboard_pricing_tier", ["deepseek-v4-pro", "2026-12-05T02:00:00Z"]), "off_peak");
    assert.equal(await f.call("leaderboard_pricing_tier", ["gpt-5", AFTER]), "peak");
    for (const at of [BEFORE, AFTER]) {
      await f.db.query("INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,input_tokens,output_tokens,cached_input_tokens," +
        "cache_creation_input_tokens,reasoning_output_tokens,billable_total_tokens,conversations) " +
        "VALUES ($1,$2,'codex','gpt-5.6-sol',$3,4000000,1000000,1000000,1000000,1000000,0,4000000,1)", [f.user, f.device, at]);
    }
    const groups = await f.call("account_usage_grouped", [f.user, [f.device], "2026-11-30T00:00:00Z", "2026-12-02T00:00:00Z", "day", "Asia/Shanghai", 0]);
    close(groups.reduce((cost, r) => cost + account.computeRowCost(r), 0), sum(SOL_OLD) + sum(SOL_NEW), "Postgres mixed periods");
    assert.deepEqual(groups.map((r) => r.pricing_tier).sort(), ["december_2026", "peak"]);
  } finally { await f.db.close(); }
});

test("self-host upgrade appends the post-promotion calendar", () => {
  const { steps } = require("../scripts/self-host/manifest.cjs");
  const all = steps();
  assert.equal(all.at(-2).id, "16-hy4-discount-time-pricing");
  assert.equal(all.at(-1).id, "17-december-2026-postpromo-time-pricing");
});


test("exact catalog entries mirroring either published period retain the December schedule", (t) => {
  t.after(() => pricing.resetPricingForTests());
  const catalogModels = [
    ["openai/gpt-5.6-sol", SOL_OLD, SOL_NEW],
    ["openai/gpt-5.6", SOL_OLD, SOL_NEW],
    ["google/gemini-4-carbon", GEM_OLD, GEM_NEW],
    ["gemini/gemini-4-carbon-control", GEM_OLD, GEM_NEW],
    ["google/gemini-4-argon", GEM_OLD, GEM_NEW],
  ];
  const object = (values) => Object.fromEntries(fields.map((field, i) => [field, values[i]]));
  for (const period of [1, 2]) {
    pricing.resetPricingForTests();
    const catalog = Object.fromEntries(catalogModels.map((entry) => [entry[0], object(entry[period])]));
    pricing.__getStateForTests().litellmPerMillionMap = catalog;
    for (const [model, old, current] of catalogModels) {
      for (const source of [undefined, "codex"]) {
        for (const [at, expected] of [[AFTER, current], [BEFORE, old],
          ["2026-12-01T07:59:59.999+08:00", old], ["2026-12-01T08:00:00+08:00", current]]) {
          const label = [model, source, "catalog " + period, at].join("/");
          assert.deepEqual(rates(pricing.getModelPricing(model, { source, at })), expected, label);
          const info = pricing.getModelPricingInfo(model, { source, at });
          assert.equal(info.source, "litellm:exact", label);
          assert.deepEqual(rates(info), expected, label + "/info");
          close(pricing.computeRowCost(row(model, at)), sum(expected), label + "/cost");
        }
      }
      assert.deepEqual(catalog[model], object(period === 1 ? old : current));
    }
  }
  pricing.resetPricingForTests();
  const customCases = [
    ["openai/gpt-5.6-sol", [4, 20, 0.3, 5]],
    ["google/gemini-4-carbon", [3, 10, 0.1, 0]],
    ["google/gemini-4-argon", [4, 20, 0.2, 1]],
    ["azure/gpt-5.6-sol", [0, 0, 0, 0]],
    ["vertex_ai/gemini-4-carbon", [0, 0, 0, 0]],
    ["custom/openai/gpt-5.6-sol", SOL_OLD],
    ["local/gemini-4-argon", GEM_NEW],
    ["reseller/gpt-5.6-sol-batch", SOL_OLD],
    ["openrouter/openai/gpt-5.6-sol:free", [0, 0, 0, 0]],
  ];
  pricing.__getStateForTests().litellmPerMillionMap =
    Object.fromEntries(customCases.map(([model, value]) => [model, object(value)]));
  for (const [model, expected] of customCases) {
    for (const at of [BEFORE, AFTER, BEFORE]) {
      assert.deepEqual(rates(pricing.getModelPricing(model, { at })), expected, model + "/" + at);
    }
  }
});

test("recognized Sol aliases apply long-context multipliers before and after cutoff", (t) => {
  t.after(() => pricing.resetPricingForTests());
  for (const catalogPeriod of [null, SOL_OLD, SOL_NEW]) {
    pricing.resetPricingForTests();
    if (catalogPeriod) {
      pricing.__getStateForTests().litellmPerMillionMap = Object.fromEntries(
        ["GPT-5.6 Sol", "openai/gpt-5.6"].map((model) =>
          [model, Object.fromEntries(fields.map((field, i) => [field, catalogPeriod[i]]))]));
    }
    for (const model of ["GPT-5.6 Sol", "openai/gpt-5.6"]) {
      for (const [at, expected] of [[BEFORE, [8, 30, 0.8, 10]], [AFTER, [10, 45, 1, 12.5]],
        [BEFORE, [8, 30, 0.8, 10]]]) {
        const input = { ...row(model, at), long_context_input_tokens: 1e6,
          long_context_output_tokens: 1e6, long_context_cached_input_tokens: 1e6,
          long_context_cache_creation_input_tokens: 1e6 };
        close(pricing.computeRowCost(input), sum(expected), model + "/" + at);
        for (const [i, field] of ["input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens"].entries()) {
          const isolated = { source: "codex", model, hour_start: at, [field]: 1e6, ["long_context_" + field]: 1e6 };
          close(pricing.computeRowCost(isolated), expected[i], model + "/" + at + "/" + field);
          close(pricing.computeRowCost({ ...isolated, source: "lmstudio" }), 0, model + "/local");
        }
        const reasoning = { source: "opencode", model, hour_start: at,
          reasoning_output_tokens: 1e6, long_context_reasoning_output_tokens: 1e6 };
        close(pricing.computeRowCost(reasoning), expected[1], model + "/reasoning");
      }
    }
  }
  pricing.resetPricingForTests();
  for (const model of ["gpt-5.6-terra", "openai/gpt-5.6-terra", "gpt-5.6-luna", "openai/gpt-5.6-luna", "GPT-5.6 Cyber", "openai/gpt-5.6-batch"]) {
    const input = { source: "codex", model, hour_start: AFTER, input_tokens: 1e6 };
    close(pricing.computeRowCost({ ...input, long_context_input_tokens: 1e6 }),
      pricing.computeRowCost(input), model + "/no premium");
  }
});

test("partial session buckets retain known dates and price only the remainder at session start", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(AFTER) });
  const model = "gemini-4-carbon";
  const record = {
    session_hash: "partial-postpromo", session_id: "partial-postpromo", source: "codex", model,
    started_at: BEFORE, ended_at: AFTER,
    tokens: { input_tokens: 2e6, total_tokens: 2e6 }, total_tokens: 2e6,
    model_usage: [{ model, input_tokens: 2e6, total_tokens: 2e6 }],
    usage_buckets: [{ model, timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6 }],
  };
  const result = listSessionsForBrowser([structuredClone(record)]).sessions[0];
  close(result.cost_usd, 6, "partial session");
  close(result.model_usage[0].cost_usd, 6, "partial model");

  const mixed = {
    model: "GPT-5.6 Sol", input_tokens: 2e6, output_tokens: 2e6,
    cached_input_tokens: 2e6, cache_creation_input_tokens: 2e6, total_tokens: 8e6,
    long_context_input_tokens: 2e6,
  };
  const dated = { model: mixed.model, hour_start: AFTER, input_tokens: 1e6, output_tokens: 1e6,
    cached_input_tokens: 1e6, cache_creation_input_tokens: 1e6, total_tokens: 4e6,
    long_context_input_tokens: 1e6 };
  const sol = listSessionsForBrowser([{ ...structuredClone(record), model: mixed.model,
    tokens: mixed, total_tokens: mixed.total_tokens, model_usage: [mixed], usage_buckets: [dated] }]).sessions[0];
  close(sol.cost_usd, sum(SOL_OLD) + 4 + sum(SOL_NEW) + 5, "partial long-context Sol");

  const filteredRecord = {
    ...structuredClone(record),
    usage_buckets: [
      { model, timestamp: BEFORE, input_tokens: 1e6, total_tokens: 1e6 },
      { model, timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6 },
    ],
  };
  for (const [day, expected, cost] of [
    ["2026-11-30", GEM_OLD, 2], ["2026-12-01", GEM_NEW, 4],
  ]) {
    const view = listSessionsForBrowser([structuredClone(filteredRecord)], { from: day, to: day, timeZone: "UTC" }).sessions[0];
    close(view.cost_usd, cost, day + "/cost");
    assert.deepEqual(rates(view.model_usage[0].pricing), expected, day + "/display");
    assert.equal(view.started_at, BEFORE);
  }
  const decemberStart = listSessionsForBrowser([{ ...structuredClone(record), started_at: AFTER }]).sessions[0];
  close(decemberStart.cost_usd, 8, "December remainder");
  assert.deepEqual(rates(decemberStart.model_usage[0].pricing), GEM_NEW);

  const excess = listSessionsForBrowser([{ ...structuredClone(record),
    usage_buckets: [{ model, timestamp: AFTER, input_tokens: 3e6, total_tokens: 3e6 }] }]).sessions[0];
  close(excess.cost_usd, 4, "inconsistent buckets retain existing fallback");
  const reported = listSessionsForBrowser([{ ...structuredClone(record), source: "cline",
    cost_source: "provider_reported", provider_cost_usd: 1.25 }]).sessions[0];
  close(reported.cost_usd, 1.25, "reported session cost");
});

test("exact catalog entries for Sol effort and Argon backend aliases retain both price periods", (t) => {
  t.after(() => pricing.resetPricingForTests());
  const object = (values) => Object.fromEntries(fields.map((field, i) => [field, values[i]]));
  const aliases = [
    ["gpt-5.6-solhigh", SOL_OLD, SOL_NEW],
    ["openai/gpt-5.6-solxhigh", SOL_OLD, SOL_NEW],
    ["gemini-4-argon-b", GEM_OLD, GEM_NEW],
    ["google/gemini-4-argon-b", GEM_OLD, GEM_NEW],
    ["gemini-4-argon-trial", GEM_OLD, GEM_NEW],
    ["gemini-4.argon-b", GEM_OLD, GEM_NEW],
  ];
  for (const period of [1, 2]) {
    pricing.resetPricingForTests();
    const catalog = Object.fromEntries(aliases.map((entry) => [entry[0], object(entry[period])]));
    pricing.__getStateForTests().litellmPerMillionMap = catalog;
    for (const [model, old, current] of aliases) {
      for (const source of [undefined, "codex", "antigravity"]) {
        for (const [at, expected] of [[BEFORE, old], [AFTER, current], [BEFORE, old]]) {
          const label = [model, source, period, at].join("/");
          assert.deepEqual(rates(pricing.getModelPricing(model, { source, at })), expected, label);
          const info = pricing.getModelPricingInfo(model, { source, at });
          assert.equal(info.source, "litellm:exact", label);
          assert.deepEqual(rates(info), expected, label + "/info");
          close(pricing.computeRowCost(row(model, at, source || "codex")), sum(expected), label + "/cost");
        }
      }
      assert.deepEqual(catalog[model], object(period === 1 ? old : current));
    }
  }
  for (const [model, old] of aliases) {
    for (const custom of [[7, 42, 2, 4], [0, 0, 0, 0], [old[0], old[1], 0.123, old[3]]]) {
      pricing.resetPricingForTests();
      pricing.__getStateForTests().litellmPerMillionMap = { [model]: object(custom) };
      for (const at of [BEFORE, AFTER]) {
        assert.deepEqual(rates(pricing.getModelPricing(model, { source: "codex", at })), custom, model);
        assert.deepEqual(rates(pricing.getModelPricingInfo(model, { source: "codex", at })), custom, model + "/info");
      }
    }
  }
  for (const model of ["custom/gpt-5.6-solhigh", "openrouter/free/gemini-4-argon-b", "gemini-4-argon-b-batch"]) {
    pricing.resetPricingForTests();
    const published = model.includes("gpt") ? SOL_NEW : GEM_NEW;
    pricing.__getStateForTests().litellmPerMillionMap = { [model]: object(published) };
    assert.deepEqual(rates(pricing.getModelPricing(model, { at: BEFORE })), published, model);
  }
});

test("Sol schedule and long-context premium exclude sibling display names and custom models", (t) => {
  t.after(() => pricing.resetPricingForTests());
  for (const model of ["GPT-5.6 Terra", "GPT-5.6 Luna", "openai/GPT-5.6 Terra", "openai/GPT-5.6 Luna",
    "GPT-5.6 Terra (high)", "GPT-5.6 Luna (high)", "gpt-5.6_terra", "gpt-5.6_luna", "GPT-5.6 Cyber"]) {
    pricing.resetPricingForTests();
    const info = pricing.getModelPricingInfo(model, { source: "codex", at: AFTER });
    assert.deepEqual(rates(info), rates(pricing.getModelPricing(model, { source: "codex", at: BEFORE })), model + "/info");
    for (const at of [BEFORE, AFTER]) {
      for (const [name, cost] of engines) {
        const input = { source: "codex", model, hour_start: at, input_tokens: 1e6 };
        const beforeCost = cost({ ...input, hour_start: BEFORE });
        close(cost(input), beforeCost, name + "/" + model + "/" + at);
        if (name !== "local") {
          close(cost({ ...input, hour_start: undefined, pricing_tier: "december_2026" }), beforeCost,
            name + "/" + model + "/tier");
        }
      }
      close(pricing.computeRowCost({ source: "codex", model, hour_start: at, input_tokens: 1e6,
        long_context_input_tokens: 1e6 }),
        pricing.computeRowCost({ source: "codex", model, hour_start: BEFORE, input_tokens: 1e6 }),
        model + "/no premium");
    }
    assert.equal(account.getUsageModelPricing(model, "codex", AFTER).input,
      account.getUsageModelPricing(model, "codex", BEFORE).input, model + "/worker card");
  }
  for (const model of ["GPT-5.6 Terra", "GPT-5.6 Luna"]) {
    for (const [name, cost] of engines) {
      close(cost({ source: "codex", model, hour_start: AFTER, input_tokens: 1e6 }), 4, name + "/" + model);
    }
  }

  pricing.resetPricingForTests();
  const custom = { input: 7, output: 42, cache_read: 2, cache_write: 4 };
  const customModels = ["custom/gpt-5.6-internal", "custom/openai/gpt-5.6", "reseller/gpt-5.6-internal"];
  pricing.__getStateForTests().litellmPerMillionMap =
    Object.fromEntries(customModels.map((model) => [model, { ...custom }]));
  for (const model of customModels) {
    for (const at of [BEFORE, AFTER, BEFORE]) {
      assert.deepEqual(rates(pricing.getModelPricingInfo(model, { source: "codex", at })), rates(custom), model);
      for (const [i, field] of ["input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens"].entries()) {
        const expected = [7, 2, 4, 42][i];
        close(pricing.computeRowCost({ source: "codex", model, hour_start: at, [field]: 1e6,
          ["long_context_" + field]: 1e6 }), expected, model + "/" + field);
      }
    }
  }
  for (const model of ["GPT-5.6 Sol (high)", "gpt-5.6-solhigh", "openai/gpt-5.6"]) {
    for (const [at, expected] of [[BEFORE, 8], [AFTER, 10]]) {
      close(pricing.computeRowCost({ source: "codex", model, hour_start: at, input_tokens: 1e6,
        long_context_input_tokens: 1e6 }), expected, model);
    }
  }
});

function partialRegressionSession(model, start, usage, buckets, source = "codex") {
  return { session_hash: "partial-regression", session_id: "partial-regression", source, model,
    started_at: start, ended_at: "2026-12-02T00:00:00Z", tokens: { ...usage }, total_tokens: usage.total_tokens,
    model_usage: [{ model, ...usage }], usage_buckets: buckets };
}

test("partial sessions retain aggregate long-context premiums and routed backend costs", () => {
  const model = "gpt-5.6-sol";
  const long = partialRegressionSession(model, AFTER,
    { input_tokens: 2e6, total_tokens: 2e6, long_context_input_tokens: 2e6 },
    [{ model, timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6 }]);
  const original = structuredClone(long);
  close(listSessionsForBrowser([long]).sessions[0].cost_usd, 20, "missing bucket long-context annotation");
  assert.deepEqual(long.usage_buckets, original.usage_buckets);
  assert.equal(long.model_usage[0].long_context_input_tokens, 2e6);

  const allNames = { ...tokens, long_context_input_tokens: 1e6, long_context_cached_input_tokens: 1e6,
    long_context_cache_creation_input_tokens: 1e6, long_context_output_tokens: 1e6 };
  for (const key of Object.keys(allNames)) allNames[key] *= 2;
  const all = partialRegressionSession(model, AFTER, allNames, [{ model, timestamp: AFTER, ...tokens }]);
  close(listSessionsForBrowser([all]).sessions[0].cost_usd, 2 * sum([10, 45, 1, 12.5]), "all long-context fields");

  const completeDates = partialRegressionSession(model, AFTER,
    { input_tokens: 2e6, total_tokens: 2e6, long_context_input_tokens: 2e6 },
    [1, 2].map(() => ({ model, timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6 })));
  close(listSessionsForBrowser([completeDates]).sessions[0].cost_usd, 20, "all dates known, annotations only in summary");

  for (const backend of ["openai", "github-copilot"]) {
    const source = "pi-" + backend;
    const routed = partialRegressionSession(model, BEFORE,
      { input_tokens: 2e6, total_tokens: 2e6,
        backend_usage: [{ backend, source, input_tokens: 2e6, total_tokens: 2e6 }] },
      [{ model, timestamp: AFTER, backend, source, input_tokens: 1e6, total_tokens: 1e6 }], "pi");
    const saved = structuredClone(routed);
    const result = listSessionsForBrowser([routed]).sessions[0];
    close(result.cost_usd, backend === "openai" ? 9 : 0, source);
    assert.deepEqual(routed.model_usage[0].backend_usage, saved.model_usage[0].backend_usage);
    const filtered = listSessionsForBrowser([structuredClone(saved)],
      { from: "2026-11-30", to: "2026-12-01", timeZone: "UTC" }).sessions[0];
    close(filtered.cost_usd, backend === "openai" ? 9 : 0, source + "/filtered");
    const november = listSessionsForBrowser([structuredClone(saved)],
      { from: "2026-11-30", to: "2026-11-30", timeZone: "UTC" }).sessions[0];
    close(november.cost_usd, backend === "openai" ? 4 : 0, source + "/November");
  }

  const mixed = partialRegressionSession(model, BEFORE,
    { input_tokens: 3e6, total_tokens: 3e6, backend_usage: [
      { backend: "openai", source: "pi-openai", input_tokens: 2e6, total_tokens: 2e6 },
      { backend: "github-copilot", source: "pi-github-copilot", input_tokens: 1e6, total_tokens: 1e6 },
    ] },
    [{ model, timestamp: AFTER, backend: "openai", source: "pi-openai", input_tokens: 1e6, total_tokens: 1e6 }], "pi");
  close(listSessionsForBrowser([structuredClone(mixed)]).sessions[0].cost_usd, 9, "mixed backends");
  close(listSessionsForBrowser([structuredClone(mixed)],
    { from: "2026-11-30", to: "2026-11-30", timeZone: "UTC" }).sessions[0].cost_usd, 4, "mixed backends November");

  const inconsistent = partialRegressionSession(model, BEFORE,
    { input_tokens: 2e6, total_tokens: 2e6,
      backend_usage: [{ backend: "github-copilot", source: "pi-github-copilot", input_tokens: 2e6, total_tokens: 2e6 }] },
    [{ model, timestamp: AFTER, backend: "openai", source: "pi-openai", input_tokens: 1e6, total_tokens: 1e6 }], "pi");
  close(listSessionsForBrowser([inconsistent]).sessions[0].cost_usd, 0, "inconsistent backend retains fallback");
});

test("date filters include the undated remainder only when its fallback date is selected", () => {
  const model = "gemini-4-carbon";
  const record = partialRegressionSession(model, BEFORE,
    { input_tokens: 2e6, total_tokens: 2e6 },
    [{ model, timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6 }]);
  record.ended_at = AFTER;
  const original = structuredClone(record);
  const view = (options, input = record) =>
    listSessionsForBrowser([structuredClone(input)], { ...options, timeZone: options.timeZone || "UTC" }).sessions;
  close(view({})[0].cost_usd, 6, "unfiltered");
  for (const [options, inputTokens, cost] of [
    [{ from: "2026-11-30", to: "2026-12-01" }, 2e6, 6],
    [{ from: "2026-11-30", to: "2026-11-30" }, 1e6, 2],
    [{ from: "2026-12-01", to: "2026-12-01" }, 1e6, 4],
    [{ to: "2026-11-30" }, 1e6, 2],
    [{ from: "2026-12-01" }, 1e6, 4],
    // 23:59:59 UTC on November 30 is already December 1 in Shanghai.
    [{ from: "2026-12-01", to: "2026-12-01", timeZone: "Asia/Shanghai" }, 2e6, 6],
  ]) {
    const sessions = view(options);
    assert.equal(sessions.length, 1, JSON.stringify(options));
    assert.equal(sessions[0].total_tokens, inputTokens, JSON.stringify(options) + "/tokens");
    assert.equal(sessions[0].model_usage[0].input_tokens, inputTokens, JSON.stringify(options) + "/model tokens");
    close(sessions[0].cost_usd, cost, JSON.stringify(options) + "/cost");
  }
  assert.deepEqual(rates(view({ from: "2026-11-30", to: "2026-11-30" })[0].model_usage[0].pricing), GEM_OLD);
  assert.deepEqual(record, original);

  const other = { ...structuredClone(record), model: "mixed",
    tokens: { input_tokens: 3e6, total_tokens: 3e6 }, total_tokens: 3e6,
    model_usage: [...structuredClone(record.model_usage), { model: "gpt-5.6-sol", input_tokens: 1e6, total_tokens: 1e6 }],
    usage_buckets: [...structuredClone(record.usage_buckets),
      { model: "gpt-5.6-sol", timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6 }] };
  const november = view({ from: "2026-11-30", to: "2026-11-30" }, other)[0];
  assert.deepEqual(november.model_usage.map((usage) => usage.model), [model]);
  close(november.cost_usd, 2, "multi-model November");
  close(view({ from: "2026-11-30", to: "2026-12-01" }, other)[0].cost_usd, 11, "multi-model range");

  const sol = "gpt-5.6-sol";
  const long = partialRegressionSession(sol, BEFORE,
    { input_tokens: 2e6, total_tokens: 2e6, long_context_input_tokens: 2e6 },
    [{ model: sol, timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6 }]);
  close(view({ from: "2026-11-30", to: "2026-12-01" }, long)[0].cost_usd, 18, "filtered long context");
  close(view({ from: "2026-12-01", to: "2026-12-01" }, long)[0].cost_usd, 10, "filtered dated long context");
});


const catalogObject = (values) => Object.fromEntries(fields.map((field, i) => [field, values[i]]));

test("local, free and custom Carbon catalog routes retain their original prices", (t) => {
  t.after(() => pricing.resetPricingForTests());
  for (const [source, model] of [
    ["ollama", "gemini-4-carbon-control"],
    ["mlx", "gemini-4-carbon-tiered-high"],
    ["cline", "cline-free-openai/gemini-4-carbon-control"],
    ["opencode", "openrouter/free/gemini-4-carbon-control"],
  ]) {
    pricing.resetPricingForTests();
    for (const at of [BEFORE, AFTER]) {
      close(pricing.computeRowCost({ source, model, hour_start: at, input_tokens: 1e6 }), 0, source + "/" + model);
    }
  }
  for (const model of ["cline-free-openai/gemini-4-carbon-control", "cline-pass-google/gemini-4-argon",
    "openrouter_free/gemini-4-carbon", "custom-provider/gpt-5.6-sol", "local/gemini-4-argon",
    "unpriced/gemini-4-carbon-control"]) {
    for (const period of [0, 1]) {
      pricing.resetPricingForTests();
      const published = model.includes("gpt") ? [SOL_OLD, SOL_NEW] : [GEM_OLD, GEM_NEW];
      const value = catalogObject(published[period]);
      pricing.__getStateForTests().litellmPerMillionMap = { [model]: value };
      for (const source of [undefined, "codex", "antigravity", "cursor"]) {
        for (const at of [BEFORE, AFTER]) {
          const info = pricing.getModelPricingInfo(model, { source, at });
          if (info.source === "litellm:exact") {
            assert.deepEqual(rates(info), published[period], [source, model, at].join("/"));
          }
          assert.deepEqual(rates(pricing.getModelPricing(model, { source, at })), rates(pricing.getModelPricing(model, { source, at: BEFORE })),
            [source, model, at, "stable"].join("/"));
        }
      }
    }
  }
});

test("distinct Sol catalog prices never receive the standard long-context premium", (t) => {
  t.after(() => pricing.resetPricingForTests());
  const models = ["reseller/gpt-5.6", "reseller/gpt-5.6-sol", "reseller/GPT-5.6 Sol",
    "openai/gpt-5.6", "reseller/gemini-gpt-5.6-sol", "reseller/gpt-5.6-solhigh"];
  for (const catalog of [
    { input: 7, output: 20, cache_read: 0.4, cache_write: 5 },
    { input: 7, output: 42, cache_read: 2, cache_write: 4 },
    { input: 4, output: 20, cache_read: 0.3, cache_write: 5 },
    { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  ]) {
    pricing.resetPricingForTests();
    pricing.__getStateForTests().litellmPerMillionMap =
      Object.fromEntries(models.map((model) => [model, { ...catalog }]));
    for (const model of models) {
      for (const at of [BEFORE, AFTER, BEFORE]) {
        const label = model + "/" + at;
        assert.deepEqual(rates(pricing.getModelPricingInfo(model, { source: "codex", at })), rates(catalog), label);
        const hasLegacyLong = model.toLowerCase() === "gpt-5.6" || model.toLowerCase().includes("gpt-5.6-sol");
        for (const [field, rate, mult] of [["input_tokens", "input", 2], ["cached_input_tokens", "cache_read", 2],
          ["cache_creation_input_tokens", "cache_write", 2], ["output_tokens", "output", 1.5]]) {
          const expected = catalog[rate] * (hasLegacyLong ? mult : 1);
          const input = { source: "codex", model, hour_start: at, [field]: 1e6, ["long_context_" + field]: 1e6 };
          close(pricing.computeRowCost(input), expected, label + "/" + field);
          pricing.__getStateForTests().positiveCache.clear();
          close(pricing.computeRowCost(input), expected, label + "/" + field + "/cold");
        }
      }
      assert.deepEqual(pricing.__getStateForTests().litellmPerMillionMap[model], catalog);
    }
  }
});

test("Antigravity and source-normalized Sol aliases follow both dated long-context rates", (t) => {
  t.after(() => pricing.resetPricingForTests());
  const aliases = ["gemini-gpt-5.6-sol", "gemini-gpt-5.6", "gemini-gpt-5.6-sol-high",
    "antigravity/gemini-gpt-5.6-sol", "Gemini GPT-5.6 Sol (high)", "cursor-gpt-5.6-sol"];
  for (const catalog of [null, SOL_OLD, SOL_NEW]) {
    pricing.resetPricingForTests();
    if (catalog) {
      pricing.__getStateForTests().litellmPerMillionMap =
        Object.fromEntries(aliases.map((model) => [model, catalogObject(catalog)]));
    }
    for (const model of aliases) {
      for (const [at, expected, long] of [[BEFORE, SOL_OLD, [8, 30, 0.8, 10]], [AFTER, SOL_NEW, [10, 45, 1, 12.5]]]) {
        for (const source of [undefined, "antigravity", "codex", "cursor"]) {
          const label = [model, source, at, catalog?.[0]].join("/");
          assert.deepEqual(rates(pricing.getModelPricing(model, { source, at })), expected, label);
          assert.deepEqual(rates(pricing.getModelPricingInfo(model, { source, at })), expected, label + "/info");
        }
        for (const [name, cost] of engines) {
          close(cost({ source: "antigravity", model, hour_start: at, ...tokens }), sum(expected), name + "/" + model + "/" + at);
          if (name !== "local") {
            close(cost({ source: "antigravity", model, pricing_tier: at === BEFORE ? "peak" : "december_2026", ...tokens }),
              sum(expected), name + "/" + model + "/tier");
          }
        }
        close(pricing.computeRowCost({ source: "antigravity", model, hour_start: at, ...tokens,
          long_context_input_tokens: 1e6, long_context_output_tokens: 1e6,
          long_context_cached_input_tokens: 1e6, long_context_cache_creation_input_tokens: 1e6 }),
          sum(long), model + "/long/" + at);
        assert.equal(account.getUsageModelPricing(model, "antigravity", at).input, expected[0], model + "/worker card");
      }
    }
  }
  pricing.resetPricingForTests();
  for (const [source, model] of [["cursor", "high-gpt-5.6-sol"], ["antigravity", "thinking-gpt-5.6-sol"],
    ["zed", "gpt-5.6-sol (Preview)"]]) {
    assert.equal(pricing.getModelPricing(model, { source, at: BEFORE }).input, 4, model);
    assert.equal(pricing.getModelPricing(model, { source, at: AFTER }).input, 5, model);
  }
  for (const model of ["gemini-gpt-5.6-sol-internal", "gemini-GPT-5.6 Terra", "gemini-GPT-5.6 Luna"]) {
    for (const [name, cost] of engines) {
      const input = { source: "codex", model, input_tokens: 1e6 };
      close(cost({ ...input, hour_start: AFTER }), cost({ ...input, hour_start: BEFORE }), name + "/" + model);
    }
  }
});

test("every batch and flex catalog notation preserves delivery-specific prices", (t) => {
  t.after(() => pricing.resetPricingForTests());
  for (const baseModel of ["gemini-4-carbon", "gemini-4-argon", "gemini-4.argon", "gpt-5.6-sol", "gpt-5.6", "gemini-gpt-5.6-sol"]) {
    const variants = [];
    for (const tier of ["batch", "flex", "Batch", "FLEX"]) {
      variants.push(
        baseModel + " (" + tier + ")",
        baseModel + "_" + tier,
        baseModel + "." + tier,
        baseModel + "-" + tier,
        baseModel + ":" + tier,
        baseModel + " [" + tier + "]",
        tier + "/" + baseModel,
        "provider/" + baseModel + "_" + tier + "_v2",
      );
    }
    const published = baseModel.includes("gpt") ? [SOL_OLD, SOL_NEW] : [GEM_OLD, GEM_NEW];
    for (const snapshot of published) {
      pricing.resetPricingForTests();
      const catalog = Object.fromEntries(variants.map((model) => [model, catalogObject(snapshot)]));
      pricing.__getStateForTests().litellmPerMillionMap = catalog;
      for (const model of variants) {
        for (const source of [undefined, "codex", "antigravity", "cursor", "zed"]) {
          for (const at of [BEFORE, AFTER]) {
            const label = [source, model, at, snapshot[0]].join("/");
            const info = pricing.getModelPricingInfo(model, { source, at });
            const actual = rates(pricing.getModelPricing(model, { source, at }));
            if (info.source === "litellm:exact") assert.deepEqual(actual, snapshot, label);
            assert.deepEqual(actual, rates(pricing.getModelPricing(model, { source, at: BEFORE })), label + "/stable");
          }
        }
      }
    }
  }
});

test("date filters use all bucket time fields and count undated usage once", () => {
  const model = "gemini-4-carbon";
  const one = { input_tokens: 1e6, total_tokens: 1e6 };
  const two = { input_tokens: 2e6, total_tokens: 2e6 };
  const view = (record, from, to) =>
    listSessionsForBrowser([structuredClone(record)], { from, to, timeZone: "UTC" }).sessions[0];
  const check = (record, from, to, tokenCount, cost) => {
    const result = view(record, from, to);
    const label = JSON.stringify({ from, to, buckets: record.usage_buckets, model: record.model });
    if (!tokenCount) {
      assert.equal(result, undefined, label);
      return;
    }
    assert.ok(result, label);
    assert.equal(result.total_tokens, tokenCount, label + "/tokens");
    close(result.cost_usd, cost, label + "/cost");
  };
  for (const time of [{ hour_start: AFTER }, { timestamp: AFTER }, { date: "2026-12-01" }]) {
    for (const undated of [null, { model, ...one }]) {
      const record = partialRegressionSession(model, BEFORE, two,
        [{ model, ...time, ...one }, ...(undated ? [undated] : [])]);
      const saved = structuredClone(record);
      check(record, "2026-11-30", "2026-12-01", 2e6, 6);
      check(record, "2026-11-30", "2026-11-30", 1e6, 2);
      check(record, "2026-12-01", "2026-12-01", 1e6, 4);
      assert.deepEqual(record, saved);
    }
  }
  for (const buckets of [[], [{ model, ...two }], [{ model, ...one }, { model, timestamp: "invalid", ...one }]]) {
    const record = partialRegressionSession(model, BEFORE, two, buckets);
    const saved = structuredClone(record);
    check(record, "2026-11-30", "2026-12-01", 2e6, 4);
    check(record, "2026-11-30", "2026-11-30", 2e6, 4);
    check(record, "2026-12-01", "2026-12-01", 0, 0);
    assert.deepEqual(record, saved);
  }

  const other = "gpt-5.6-sol";
  const multi = partialRegressionSession(model, BEFORE,
    { input_tokens: 3e6, total_tokens: 3e6 },
    [{ model, hour_start: AFTER, ...one }, { model, ...one }, { model: other, date: "2026-12-02", ...one }]);
  multi.model_usage = [{ model, ...two }, { model: other, ...one }];
  const november = view(multi, "2026-11-30", "2026-11-30");
  assert.deepEqual(november.model_usage.map((usage) => usage.model), [model]);
  assert.equal(november.total_tokens, 1e6);
  close(november.cost_usd, 2, "mixed dated and undated November");

  const undatedOther = { ...structuredClone(multi), usage_buckets: [{ model, hour_start: AFTER, ...one }, { model, ...one }] };
  check(undatedOther, "2026-11-30", "2026-11-30", 2e6, 6);
  check(undatedOther, "2026-12-01", "2026-12-01", 1e6, 4);
});

test("unfiltered bucket costs include allocated long-context and backend pricing", () => {
  const model = "gpt-5.6-sol";
  const copilot = { backend: "github-copilot", source: "pi-github-copilot" };
  const scenarios = [
    ["long", { long_context_input_tokens: 2e6 }, "codex", [8, 10]],
    ["copilot", { backend_usage: [{ ...copilot, input_tokens: 2e6, total_tokens: 2e6 }] }, "pi", [0, 0]],
    ["standard", {}, "codex", [4, 5]],
  ];
  for (const [name, annotation, source, costs] of scenarios) {
    for (const firstTime of [{ timestamp: BEFORE }, { hour_start: BEFORE }, { date: "2026-11-30" }, {}]) {
      for (const shape of ["partial", "complete", "undated remainder"]) {
        const buckets = [{ model, ...firstTime, input_tokens: 1e6, total_tokens: 1e6 }];
        if (shape === "complete") buckets.push({ model, hour_start: AFTER, input_tokens: 1e6, total_tokens: 1e6 });
        if (shape === "undated remainder") buckets.push({ model, input_tokens: 1e6, total_tokens: 1e6 });
        const record = partialRegressionSession(model, BEFORE,
          { input_tokens: 2e6, total_tokens: 2e6, ...structuredClone(annotation) }, buckets, source);
        const saved = structuredClone(record);
        const result = listSessionsForBrowser([record]).sessions[0];
        const label = JSON.stringify({ name, firstTime, shape });
        assert.deepEqual(result.usage_buckets.map((bucket) => bucket.cost_usd),
          shape === "partial" ? [costs[0]] : shape === "complete" ? costs : [costs[0], costs[0]], label);
        const expected = costs[0] + (shape === "complete" ? costs[1] :
          name === "long" ? 8 : name === "copilot" ? 0 : 4);
        close(result.cost_usd, expected, label + "/session");
        close(result.model_usage[0].cost_usd, expected, label + "/model");
        if (shape !== "partial") {
          close(sum(result.usage_buckets.map((bucket) => bucket.cost_usd)), result.cost_usd, label + "/sum");
        } else {
          const remainderCost = pricing.computeRowCost({
            source: name === "copilot" ? copilot.source : source, model, hour_start: BEFORE,
            input_tokens: 1e6, ...(name === "long" ? { long_context_input_tokens: 1e6 } : {}),
          });
          close(sum(result.usage_buckets.map((bucket) => bucket.cost_usd)) + remainderCost, result.cost_usd,
            label + "/sum with remainder");
        }
        assert.deepEqual(record.usage_buckets, saved.usage_buckets, label + "/input buckets");

        const filtered = listSessionsForBrowser([structuredClone(saved)],
          { from: "2026-11-30", to: "2026-12-01", timeZone: "UTC" }).sessions[0];
        close(filtered.cost_usd, result.cost_usd, label + "/filtered total");
        close(sum(filtered.usage_buckets.map((bucket) => bucket.cost_usd)), filtered.cost_usd, label + "/filtered sum");
        const repeated = listSessionsForBrowser([structuredClone({ ...result, session_hash: "repeat" })]).sessions[0];
        close(repeated.cost_usd, result.cost_usd, label + "/repeated");
      }
    }
  }

  const partial = partialRegressionSession(model, AFTER,
    { input_tokens: 2e6, total_tokens: 2e6, long_context_input_tokens: 2e6 },
    [{ model, timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6 }]);
  const result = listSessionsForBrowser([partial]).sessions[0];
  close(result.usage_buckets[0].cost_usd, 10, "December partial bucket");
  close(result.cost_usd, 20, "December partial total");
});

const sourceSolAliases = [
  ["cursor", "high-gpt-5.6-sol"],
  ["antigravity", "thinking-gpt-5.6-sol"],
  ["zed", "gpt-5.6-sol (Preview)"],
];

test("cloud schedule retains the resolved price for excluded routes", () => {
  for (const [name, cost] of engines.slice(1)) {
    for (const [source, model, expected] of [
      ["opencode", "openrouter/free/gemini-4-carbon", 2],
      ["opencode", "custom/gemini-4-carbon", 2],
      // The repository edge readers already short-circuit local inference.
      ["ollama", "gemini-4-carbon", name.startsWith("worker") ? 2 : 0],
      ["codex", "gemini-4-argon [Batch]", 2],
      ["cursor", "gemini-4-argon [Flex]", 2],
      ["codex", "unpriced/gpt-5.6-sol", 4],
      ["codex", "custom/gemini-4-argon", 2],
      ["lmstudio", "gemini-4-carbon", 0],
    ]) {
      for (const date of [{ hour_start: BEFORE }, { hour_start: AFTER }, { pricing_tier: "december_2026" }]) {
        close(cost({ source, model, ...date, input_tokens: 1e6 }), expected, name + "/" + model);
      }
    }
  }
});

test("an excluded route resolving to a local curated alias retains the original rate", () => {
  for (const [model, input] of [["custom/gemini-4-argon", 2], ["unpriced/gpt-5.6-sol", 4], ["ollama/gpt-5.6-sol", 4]]) {
    for (const at of [BEFORE, AFTER]) assert.equal(pricing.getModelPricing(model, { source: "codex", at }).input, input);
  }
});

test("cloud rows and cards recognize source-specific Sol decorations", () => {
  for (const [source, model] of sourceSolAliases) {
    for (const [at, tier, expected] of [[BEFORE, "peak", SOL_OLD], [AFTER, "december_2026", SOL_NEW]]) {
      for (const [name, cost] of engines.slice(1)) {
        close(cost({ source, model, hour_start: at, ...tokens }), sum(expected), name + "/" + model);
        close(cost({ source, model, pricing_tier: tier, ...tokens }), sum(expected), name + "/tier/" + model);
        close(cost({ source: "codex", model, hour_start: at, ...tokens }), sum(SOL_OLD), name + "/raw/" + model);
      }
      assert.deepEqual(rates(account.getUsageModelPricing(model, source, at)), expected, model);
    }
  }
});

const carbonModel = "gemini-4-carbon";
const millionInput = { input_tokens: 1e6, total_tokens: 1e6 };
function carbonSession(buckets, source = "codex") {
  return partialRegressionSession(carbonModel, BEFORE, { input_tokens: 2e6, total_tokens: 2e6 },
    buckets.map((bucket) => ({ model: carbonModel, ...millionInput, ...bucket })), source);
}
const nov = "2026-11-30", dec = "2026-12-01";
function sessionView(record, from, to = from) {
  return listSessionsForBrowser([record], { from, to, timeZone: "UTC" }).sessions[0];
}

test("complete and partial buckets inherit the custom Claude gateway origin", () => {
  for (const buckets of [[{ timestamp: BEFORE }, { timestamp: BEFORE }], [{ timestamp: AFTER }],
    [{ source: "claude", timestamp: AFTER }]]) {
    const record = carbonSession(buckets, "claude");
    const origin = "https://gateway.example";
    record.model_usage[0].backend_usage = [{ backend: "custom", backend_origin: origin, ...record.tokens }];
    for (const result of [sessionView(record), sessionView(record, nov, dec), sessionView(record, nov),
      ...(buckets.length === 1 ? [sessionView(record, dec)] : [])]) {
      assert.equal(result.cost_usd, 0);
      assert.equal(result.model_usage[0].pricing.status, "unpriced");
      for (const bucket of result.usage_buckets) {
        assert.equal(bucket.cost_usd, 0);
        assert.equal(bucket.backend_usage[0].backend_origin, origin);
      }
    }
  }
});

test("legacy bucket labels and absent bucket arrays partition a session once", () => {
  const legacy = carbonSession([{ model: "old-label", timestamp: BEFORE }, { model: "old-label", timestamp: AFTER }]);
  delete legacy.model_usage;
  for (const [from, to, count, cost] of [[nov, nov, 1e6, 2], [dec, dec, 1e6, 4], [nov, dec, 2e6, 6]]) {
    const view = sessionView(legacy, from, to);
    assert.equal(view.total_tokens, count);
    assert.deepEqual(view.model_usage.map((row) => row.model), [carbonModel]);
    assert.equal(view.cost_usd, cost);
    assert.equal(sum(view.usage_buckets.map((bucket) => bucket.cost_usd)), cost);
  }
  for (const hasModelUsage of [false, true]) {
    const noBuckets = carbonSession([]);
    delete noBuckets.usage_buckets;
    if (!hasModelUsage) delete noBuckets.model_usage;
    const view = sessionView(noBuckets, nov);
    assert.equal(view.total_tokens, 2e6);
    assert.equal(view.cost_usd, 4);
    assert.equal(sessionView(noBuckets, dec), undefined);
    assert.equal(sessionView(noBuckets, nov, dec).cost_usd, 4);
  }
});

test("fully accounted priced counters retain their dates without a model total", () => {
  const record = carbonSession([{ timestamp: BEFORE }, { timestamp: AFTER }]);
  delete record.model_usage[0].total_tokens;
  for (const view of [sessionView(record), sessionView(record, nov, dec)]) {
    assert.equal(view.cost_usd, 6);
    assert.equal(view.model_usage[0].cost_usd, 6);
    assert.deepEqual(view.usage_buckets.map((bucket) => bucket.cost_usd), [2, 4]);
  }
});

test("a partial legacy Grok session partitions the provider-reported total", () => {
  for (const reported of [0, 4, 10]) {
    const record = carbonSession([{ timestamp: AFTER, provider_cost_usd: reported }], "grok");
    Object.assign(record, { cost_source: "provider_reported", provider_cost_usd: 10 });
    for (const [from, to, expected] of [[nov, nov, 10 - reported], [dec, dec, reported], [nov, dec, 10]]) {
      const view = sessionView(record, from, to);
      assert.equal(view.cost_source, "provider_reported");
      assert.equal(view.cost_usd, expected);
      assert.equal(view.model_usage[0].cost_usd, expected);
      assert.equal(sum(view.usage_buckets.map((bucket) => bucket.provider_cost_usd)), expected);
      assert.equal(sum(view.usage_buckets.map((bucket) => bucket.cost_usd)), expected);
    }
    assert.equal(sessionView(record).cost_usd, 10);
  }
});

test("an undated recorded bucket contributes its fallback period to the rate card", () => {
  const record = carbonSession([{}, { timestamp: AFTER }]);
  for (const view of [sessionView(record), sessionView(record, nov, dec)]) {
    assert.equal(view.cost_usd, 6);
    assert.deepEqual(rates(view.model_usage[0].pricing), GEM_OLD);
  }
  assert.deepEqual(rates(sessionView(record, dec).model_usage[0].pricing), GEM_NEW);
});

test("multi-origin custom Claude gateway usage stays unpriced ($0) when buckets lack backend metadata", () => {
  const record = carbonSession([
    { timestamp: "2026-11-29T10:00:00Z" },
    { timestamp: BEFORE },
  ], "claude");
  record.started_at = "2026-11-29T10:00:00Z";
  record.ended_at = BEFORE;
  record.model_usage[0].backend_usage = [
    { backend: "claude-gateway", backend_origin: "https://gw1.internal.example", input_tokens: 1e6, total_tokens: 1e6 },
    { backend: "claude-gateway", backend_origin: "https://gw2.internal.example", input_tokens: 1e6, total_tokens: 1e6 },
  ];
  for (const view of [sessionView(record), sessionView(record, "2026-11-29", "2026-11-30"), sessionView(record, "2026-11-29")]) {
    close(view.cost_usd, 0, "multi-origin gateway session");
    close(view.model_usage[0].cost_usd, 0, "multi-origin gateway model");
    assert.equal(view.model_usage[0].pricing.status, "unpriced");
    for (const b of view.usage_buckets) close(b.cost_usd, 0, "multi-origin gateway bucket");
  }
});

test("provider-reported dollars partition unitemized balance even when all tokens are in dated buckets", () => {
  const record = carbonSession([
    { timestamp: BEFORE },
    { timestamp: AFTER, provider_cost_usd: 4 },
  ], "grok");
  Object.assign(record, { cost_source: "provider_reported", provider_cost_usd: 10 });
  for (const [from, to, expected] of [[nov, nov, 6], [dec, dec, 4], [nov, dec, 10]]) {
    const view = sessionView(record, from, to);
    assert.equal(view.cost_source, "provider_reported");
    close(view.cost_usd, expected, from + ".." + to);
    close(view.model_usage[0].cost_usd, expected, "model " + from + ".." + to);
  }
  close(sessionView(record).cost_usd, 10, "lifetime");
});

test("legacy single-model Carbon sidecar with older bucket labels matches between lifetime and full-range", async () => {
  const record = carbonSession([
    { model: "legacy-carbon-label", timestamp: BEFORE },
    { model: "legacy-carbon-label", timestamp: AFTER },
  ]);
  delete record.model_usage;
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-dec-legacy-"));
  try {
    await buildSessionAnalytics({ home: dir });
    fs.writeFileSync(resolveSessionSidecarPath(dir), JSON.stringify(record) + "\n");
    const loaded = peekCachedSessionAnalytics({ home: dir }).rows[0];
    for (const view of [sessionView(loaded), sessionView(loaded, nov, dec)]) {
      close(view.cost_usd, 6, "legacy bucket label");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("token-only legacy Carbon session without component counters or buckets survives date filtering", () => {
  const record = {
    source: "codex",
    model: "gemini-4-carbon",
    started_at: BEFORE,
    ended_at: BEFORE,
    total_tokens: 2e6,
  };
  const lifetime = sessionView(record);
  const ranged = sessionView(record, nov, nov);
  assert.equal(lifetime.total_tokens, 2e6);
  assert.equal(ranged.total_tokens, 2e6);
  close(ranged.cost_usd, 0, "token-only cost");
  assert.equal(sessionView(record, dec, dec), undefined);
});

test("November-only legacy Carbon session without model_usage shows $2/M rate card in both lifetime and full-range", async () => {
  const record = carbonSession([]);
  delete record.model_usage;
  delete record.usage_buckets;
  record.ended_at = BEFORE;
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-dec-novcard-"));
  try {
    await buildSessionAnalytics({ home: dir });
    fs.writeFileSync(resolveSessionSidecarPath(dir), JSON.stringify(record) + "\n");
    const loaded = peekCachedSessionAnalytics({ home: dir }).rows[0];
    for (const view of [sessionView(loaded), sessionView(loaded, nov, nov)]) {
      close(view.cost_usd, 4, "nov-only legacy cost");
      assert.deepEqual(rates(view.model_usage[0].pricing), GEM_OLD);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("provider-reported bucket costs reconcile with model totals and unitemized fallback days", () => {
  // Case A: Nov uncosted bucket + Dec $4 bucket, total $10 -> Nov bucket shows $6
  const recA = carbonSession([
    { timestamp: BEFORE },
    { timestamp: AFTER, provider_cost_usd: 4 },
  ], "grok");
  Object.assign(recA, { cost_source: "provider_reported", provider_cost_usd: 10 });
  const novA = sessionView(recA, nov, nov);
  close(novA.cost_usd, 6, "novA session");
  close(novA.usage_buckets[0].cost_usd, 6, "novA bucket");
  const bothA = sessionView(recA, nov, dec);
  close(bothA.cost_usd, 10, "bothA session");
  assert.deepEqual(bothA.usage_buckets.map((b) => b.cost_usd), [6, 4]);

  // Case B: fully dated tokens with NO bucket provider_cost_usd -> fallback day gets $10, other day gets $0
  const recB = carbonSession([{ timestamp: BEFORE }, { timestamp: AFTER }], "grok");
  Object.assign(recB, { cost_source: "provider_reported", provider_cost_usd: 10 });
  close(sessionView(recB, nov, nov).cost_usd, 10, "novB");
  close(sessionView(recB, dec, dec).cost_usd, 0, "decB");
  close(sessionView(recB, nov, dec).cost_usd, 10, "bothB");

  // Case C: fallback day (Nov) has no tokens, Dec has 2M tokens and $4 -> Nov still appears with $6
  const recC = carbonSession([{ timestamp: AFTER, input_tokens: 2e6, total_tokens: 2e6, provider_cost_usd: 4 }], "grok");
  Object.assign(recC, { cost_source: "provider_reported", provider_cost_usd: 10 });
  const novC = sessionView(recC, nov, nov);
  assert.ok(novC, "fallback day with $6 unitemized balance stays visible");
  close(novC.cost_usd, 6, "novC");
  close(sessionView(recC, dec, dec).cost_usd, 4, "decC");
  close(sessionView(recC, nov, dec).cost_usd, 10, "bothC");
});

test("lifetime pricing preserves recorded Sol long-context premium when summary omits long_context counter", () => {
  const record = partialRegressionSession("gpt-5.6-sol", BEFORE,
    { input_tokens: 2e6, total_tokens: 2e6 },
    [
      { model: "gpt-5.6-sol", timestamp: BEFORE, input_tokens: 1e6, total_tokens: 1e6 },
      { model: "gpt-5.6-sol", timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6, long_context_input_tokens: 1e6 },
    ]);
  for (const view of [sessionView(record), sessionView(record, nov, dec)]) {
    close(view.cost_usd, 14, "sol long-context omitted from summary");
    assert.deepEqual(view.usage_buckets.map((b) => b.cost_usd), [4, 10]);
  }
});

test("date filtering retains token-only remainder alongside itemized December bucket", () => {
  const record = partialRegressionSession(carbonModel, BEFORE,
    { input_tokens: 1e6, total_tokens: 2e6 },
    [{ model: carbonModel, timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6 }]);
  const lifetime = sessionView(record);
  const ranged = sessionView(record, nov, dec);
  const novView = sessionView(record, nov, nov);
  const decView = sessionView(record, dec, dec);
  assert.equal(lifetime.total_tokens, 2e6);
  close(lifetime.cost_usd, 4, "lifetime");
  assert.equal(ranged.total_tokens, 2e6);
  close(ranged.cost_usd, 4, "ranged");
  assert.equal(novView.total_tokens, 1e6);
  close(novView.cost_usd, 0, "nov remainder");
  assert.equal(decView.total_tokens, 1e6);
  close(decView.cost_usd, 4, "dec itemized");
});

test("reseller and priority routes stay outside the December Standard schedule", () => {
  for (const [model, expected] of [
    ["reseller/gpt-5.6-sol", 4],
    ["reseller/gemini-gpt-5.6-sol", 4],
    ["gemini-4-argon:priority", 2],
  ]) {
    for (const at of [BEFORE, AFTER]) {
      close(pricing.computeRowCost({ source: "codex", model, hour_start: at, input_tokens: 1e6 }), expected, "local " + model);
    }
    for (const [name, cost] of engines.slice(1)) {
      for (const date of [{ hour_start: BEFORE }, { hour_start: AFTER }, { pricing_tier: "december_2026" }]) {
        close(cost({ source: "codex", model, ...date, input_tokens: 1e6 }), expected, name + " " + model);
      }
    }
  }
});

test("multi-origin custom Claude gateway buckets with source=claude stay unpriced under date filtering", () => {
  const record = carbonSession([
    { source: "claude", timestamp: BEFORE },
    { source: "claude", timestamp: AFTER },
  ], "claude");
  record.model_usage[0].backend_usage = [
    { backend: "claude-gateway", backend_origin: "https://gw1.internal.example", input_tokens: 1e6, total_tokens: 1e6 },
    { backend: "claude-gateway", backend_origin: "https://gw2.internal.example", input_tokens: 1e6, total_tokens: 1e6 },
  ];
  for (const view of [sessionView(record), sessionView(record, nov, dec), sessionView(record, nov), sessionView(record, dec)]) {
    close(view.cost_usd, 0, "gateway source=claude");
    assert.equal(view.model_usage[0].pricing.status, "unpriced");
  }
});

test("token-only summary with itemized December bucket and Codex folded reasoning preserve remainders", () => {
  // Token-only summary (only total_tokens: 2M) + 1M itemized December input bucket
  const rec1 = partialRegressionSession(carbonModel, BEFORE,
    { total_tokens: 2e6 },
    [{ model: carbonModel, timestamp: AFTER, input_tokens: 1e6, total_tokens: 1e6 }]);
  const full1 = sessionView(rec1, nov, dec);
  assert.equal(full1.total_tokens, 2e6);
  close(full1.cost_usd, 4, "token-only summary full");
  assert.equal(sessionView(rec1, nov, nov).total_tokens, 1e6);

  // Codex folded reasoning: output=1M includes reasoning=500K, total_tokens=2M -> 1M unitemized remainder
  const rec2 = partialRegressionSession(carbonModel, BEFORE,
    { output_tokens: 1e6, reasoning_output_tokens: 5e5, total_tokens: 2e6 },
    [{ model: carbonModel, timestamp: AFTER, output_tokens: 1e6, reasoning_output_tokens: 5e5, total_tokens: 1e6 }],
    "codex");
  const full2 = sessionView(rec2, nov, dec);
  assert.equal(full2.total_tokens, 2e6);
  assert.equal(sessionView(rec2, nov, nov).total_tokens, 1e6);
});
