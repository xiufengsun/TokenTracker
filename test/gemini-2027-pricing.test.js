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
const { eventCostCoverage } = require("../src/lib/cost-provenance");

const ROOT = path.join(__dirname, "..");
const BEFORE = "2026-12-31T23:59:59.999Z";
const AFTER = "2027-01-01T00:00:00Z";
const models = [6, 7, 8].map((minor) => `gemini-3.${minor}-flash`);
const fields = ["input", "output", "cache_read", "cache_write"];
const rates = (value) => fields.map((key) => value[key] || 0);
const close = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} != ${expected}`);
const row = (model = models[0], hour_start = AFTER, source = "antigravity") => ({
  source, model, hour_start, bucket: "", conversations: 1,
  input_tokens: 1e6, output_tokens: 1e6, cached_input_tokens: 1e6,
  cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 3e6,
});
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
const edges = loadEdges();
const costEngines = [["local", pricing.computeRowCost], ["worker account", account.computeRowCost],
  ["worker public", publicPricing.publicRowCost], ...edges.map(([name, edge]) => [name, edge.computeRowCost])];

test("Gemini rates switch at UTC midnight while retaining each engine's historical rates", () => {
  const dates = [[BEFORE, 4.575], [AFTER, 9.15], ["2027-01-02T00:00:00Z", 9.15],
    ["2027-01-01T07:59:59.999+08:00", 4.575], ["2027-01-01T08:00:00+08:00", 9.15]];
  for (const base of models) {
    const aliases = [base, base.toUpperCase(), `google/${base}`, base.replace("3.", "3-"),
      `${base}-control`, `${base}-tiered-high`, `${base}-high-control`];
    for (const model of aliases) for (const [at, expected] of dates) {
      for (const [engine, cost] of costEngines) {
        const historical = expected === 4.575;
        const engineExpected = historical && engine === "worker public" ? 3.55 : expected;
        close(cost(row(model, at)), engineExpected, `${engine}/${model}/${at}`);
        // Cache storage is per hour, not a per-token cache-write charge.
        close(cost({ ...row(model, at), cache_creation_input_tokens: 1e6 }), engineExpected, engine);
        close(cost({ ...row(model, at), hour_start: undefined, timestamp: at }), engineExpected, `${engine}/timestamp`);
      }
      assert.deepEqual(rates(pricing.getModelPricingInfo(model, { at })),
        expected === 4.575 ? [0.75, 3.75, 0.075, 0] : [1.5, 7.5, 0.15, 0]);
    }
  }
});

test("historical public costs and previously priced variants survive the 2027 wall-clock rollover", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2028-01-01T00:00:00Z") });
  const publicCost = loadWorker("report-public-pricing.ts", { Date }).publicRowCost;
  const accountCost = loadWorker("report-pricing.ts", { Date }).computeRowCost;
  const cloud = [["worker public", publicCost], ["worker account", accountCost],
    ...loadEdges({ Date }).map(([name, edge]) => [name, edge.computeRowCost])];
  // These constants pin HEAD's deliberate Worker public / legacy edge split.
  // Do not derive historical expectations from the newly added schedule.
  const historicalPeriods = [
    { hour_start: BEFORE },
    { hour_start: BEFORE, pricing_tier: "gemini_2027" },
    { hour_start: undefined, timestamp: BEFORE },
    { hour_start: undefined, pricing_tier: "peak" },
    { hour_start: undefined, pricing_tier: "off_peak" },
    { hour_start: undefined, pricing_tier: "legacy" },
    { hour_start: undefined },
    { hour_start: "invalid" },
  ];
  for (const base of models) {
    for (const model of [base, `google/${base}`, base.toUpperCase(), base.replace("3.", "3-"),
      `${base}-control`, `${base}-tiered-high`, `${base}-high-control`]) {
      for (const [engine, cost] of cloud) {
        for (const source of ["antigravity", "cline", "grok", "ollama", "mlx"]) {
          const localRuntime = ["ollama", "mlx"].includes(source) && !engine.startsWith("worker");
          const expected = localRuntime ? 0 : engine === "worker public" ? 3.55 : 4.575;
          for (const period of historicalPeriods) {
            close(cost({ ...row(model, BEFORE, source), ...period }), expected, `${engine}/${source}/${model}/${JSON.stringify(period)}`);
          }
        }
        for (const period of [{ hour_start: AFTER, pricing_tier: "peak" },
          { hour_start: undefined, pricing_tier: "gemini_2027" },
          { hour_start: "invalid", pricing_tier: "gemini_2027" }]) {
          close(cost({ ...row(model), ...period }), 9.15, `${engine}/new period`);
        }
      }
    }
    for (const suffix of ["-n", "-cyber", "-lite", "-image", "-tts", "-live", "-control-control", "-unknown"]) {
      for (const [engine, cost] of cloud) {
        for (const period of [...historicalPeriods, { hour_start: AFTER }, { hour_start: undefined, pricing_tier: "gemini_2027" }]) {
          close(cost({ ...row(base + suffix), ...period }), engine === "worker public" ? 3.55 : 0,
            `${engine}/previous variant/${base + suffix}`);
        }
      }
    }
  }
});

test("positive and pricing-info caches handle both date orders, eviction and caller mutation", () => {
  for (const model of [...models, "Gemini 3.8 Flash"]) {
    for (const dates of [[BEFORE, AFTER, BEFORE], [AFTER, BEFORE, AFTER]]) {
      pricing.resetPricingForTests();
      for (const at of dates) {
        const expected = at === BEFORE ? [0.75, 3.75, 0.075, 0] : [1.5, 7.5, 0.15, 0];
        const opts = { source: "antigravity", at };
        assert.deepEqual(rates(pricing.getModelPricing(model, opts)), expected);
        const info = pricing.getModelPricingInfo(model, opts);
        assert.deepEqual(rates(info), expected);
        info.input = 999;
        pricing.getModelPricing(model, opts).output = 999;
        // The info entry outlives a bounded positive-cache entry.
        pricing.__getStateForTests().positiveCache.clear();
        assert.deepEqual(rates(pricing.getModelPricingInfo(model, opts)), expected);
      }
    }
  }
});

test("undated displays and response-cache revision advance without a pricing reload", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(BEFORE) });
  pricing.resetPricingForTests();
  const revision = pricing.getPricingRevision();
  assert.equal(pricing.getModelPricingInfo(models[0]).input, 0.75);
  const worker = loadWorker("report-pricing.ts", { Date });
  const edge = loadEdges({ Date }).find(([name]) => name === "account-model-breakdown")[1];
  for (const display of [worker.getUsageModelPricing, edge.getUsageModelPricing]) {
    assert.equal(display(models[0], "antigravity").input, 0.75);
  }
  t.mock.timers.setTime(Date.parse(AFTER));
  assert.equal(pricing.getPricingHealth().revision, revision + 1);
  assert.equal(pricing.getPricingRevision(), revision + 1);
  assert.equal(pricing.getPricingRevision(), revision + 1, "stable within a price period");
  for (const at of [undefined, "invalid"]) {
    assert.equal(pricing.getModelPricing(models[0], { at }).input, 1.5);
    assert.equal(pricing.getModelPricingInfo(models[0], { at }).input, 1.5);
  }
  for (const display of [worker.getUsageModelPricing, edge.getUsageModelPricing]) {
    assert.equal(display(models[0], "antigravity").input, 1.5);
    assert.equal(display(models[0], "antigravity", BEFORE).input, 0.75);
  }
  assert.equal(pricing.getModelPricingInfo(models[0], { at: BEFORE }).input, 0.75);
});

test("free routes, local inference, unpriced variants, reported costs and other models retain their rules", () => {
  for (const at of [BEFORE, AFTER]) {
    for (const [engine, cost] of costEngines) {
      for (const source of ["lmstudio", "pi-copilot", "pi-github-copilot"]) close(cost(row(models[0], at, source)), 0, engine);
      // Preserve each engine's established local-runtime cost policy.
      for (const source of ["ollama", "mlx"]) {
        const expected = !engine.startsWith("worker") ? 0 : at === AFTER ? 9.15 : engine === "worker public" ? 3.55 : 4.575;
        close(cost(row(models[0], at, source)), expected, `${engine}/${source}`);
      }
      for (const model of [`${models[0]}-free`, `cline-free/${models[0]}`, `cline-pass/${models[0]}`, `${models[0]}:free`, `${models[0]}-batch`, `${models[0]}-flex`]) {
        close(cost(row(model, at, "cline")), 0, `${engine}/${model}`);
      }
      for (const model of [`${models[0]}-n`, `${models[0]}-cyber`, `${models[0]}-image`, `${models[0]}-tts`, `${models[0]}-live`,
        `${models[0]}-control-control`]) {
        // These variants were already priced by the public preview fallback.
        close(cost(row(model, at, "cline")), engine === "worker public" ? 3.55 : 0, `${engine}/${model}`);
      }
      close(cost(row(`local/${models[0]}`, at, "unsloth")), 0, engine);
      for (const source of ["grok", "cline"]) close(cost({ ...row(models[0], at, source), total_cost_usd: 0.123 }), 0.123, engine);
      for (const model of ["gemini-3.5-flash", "gemini-3-flash-preview", "gemini-4-neon", "gpt-5.4", "claude-sonnet-4-6"]) {
        assert.equal(cost(row(model, BEFORE)), cost(row(model, AFTER)), `${engine}/${model}`);
      }
    }
    const unknown = pricing.getModelPricingInfo(`${models[0]}-n`, { at });
    assert.equal(unknown.status, "unpriced");
    assert.equal(pricing.getModelPricingInfo(`cline-free/${models[0]}`, { at }).status, "free");
    assert.equal(pricing.getModelPricingInfo(models[0], { source: "lmstudio", at }).status, "free");
  }
});

test("reported zero and partial reported costs keep their authority across the boundary", () => {
  for (const at of [BEFORE, AFTER]) {
    const usage = row(models[0], at, "grok");
    const zeros = Object.fromEntries(["input_tokens", "output_tokens", "cached_input_tokens", "cache_creation_input_tokens", "reasoning_output_tokens"].map((key) => [key, 0]));
    close(pricing.computeRowCost({ ...usage, cost_coverage: eventCostCoverage(usage, 0, "grok_usd") }), 0, "reported zero");
    const partial = { ...eventCostCoverage(usage, 2, "grok_usd"), missing_events: 1,
      unreported_tokens: { ...zeros, output_tokens: 1e6, cached_input_tokens: 1e6 } };
    close(pricing.computeRowCost({ ...usage, hour_start: undefined, timestamp: at, cost_coverage: partial }),
      2 + (at === BEFORE ? 3.825 : 7.65), "local timestamp-only partial");
    for (const cost of [account.computeRowCost, publicPricing.publicRowCost]) {
      close(cost({ ...usage, cost_provenance: { reported_usd: 0, covered_tokens: { ...zeros, input_tokens: 1e6, output_tokens: 1e6, cached_input_tokens: 1e6 } } }), 0, "cloud zero");
      close(cost({ ...usage, cost_provenance: { reported_usd: 2, covered_tokens: { ...zeros, input_tokens: 1e6 } } }),
        2 + (at === BEFORE ? cost === publicPricing.publicRowCost ? 3.05 : 3.825 : 7.65), "cloud partial");
    }
  }
});

test("SQL aggregation and D1's cached rate dimensions retain both price periods", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const { pricingTierSql } = loadWorker("report-usage.ts");
    db.exec("CREATE TABLE usage(model TEXT, hour_start TEXT, input_tokens INTEGER)");
    const insert = db.prepare("INSERT INTO usage VALUES (?, ?, 1000000)");
    for (const model of models) for (const at of [BEFORE, AFTER]) insert.run(model, at);
    const groups = db.prepare(`SELECT model, ${pricingTierSql("model", "hour_start")} AS pricing_tier, sum(input_tokens) AS input_tokens
      FROM usage GROUP BY model, pricing_tier`).all();
    assert.equal(groups.length, 6, "all-time and local-day totals cannot merge price periods");
    for (const group of groups) {
      for (const [engine, cost] of costEngines.slice(1)) {
        const expected = group.pricing_tier === "peak" ? engine === "worker public" ? 0.5 : 0.75 : 1.5;
        close(cost({ ...row(group.model), ...group, hour_start: undefined,
          output_tokens: 0, cached_input_tokens: 0 }), expected, `${engine}/${group.pricing_tier}`);
      }
    }
    db.exec("CREATE TABLE report_model_rates(source TEXT, model TEXT, pricing_tier TEXT, input REAL, output REAL, cached REAL, creation REAL, reasoning REAL, PRIMARY KEY(source,model,pricing_tier))");
    db.exec("INSERT INTO report_model_rates VALUES ('antigravity','gemini-3.8-flash','peak',0.5,3,0.05,0,3), ('codex','gpt-5.4','peak',2.5,15,0.25,0,0)");
    db.exec(fs.readFileSync(path.join(ROOT, "cloudflare/migrations/0091_gemini_2027_report_rates.sql"), "utf8"));
    assert.deepEqual(db.prepare("SELECT model FROM report_model_rates").all().map((r) => r.model), ["gpt-5.4"]);
    // Exercise the actual rate-cache builder with no wall-clock dependency.
    const refresh = fs.readFileSync(path.join(ROOT, "cloudflare/worker/src/report-refresh.ts"), "utf8");
    const calc = refresh.match(/function calcRates\([\s\S]*?\n\}/)[0];
    const calcRates = vm.runInNewContext(transformSync(calc, { loader: "ts" }).code + "\ncalcRates;", { computeRowCost: publicPricing.publicRowCost });
    for (const tier of ["peak", "gemini_2027"]) {
      const cached = calcRates("antigravity", models[0], tier);
      close(cached.input + cached.output + cached.cached, tier === "peak" ? 3.55 : 9.15, tier);
      assert.equal(calcRates("lmstudio", models[0], tier).input, 0);
      assert.equal(calcRates("cline", `cline-free/${models[0]}`, tier).input, 0);
      assert.equal(calcRates("antigravity", `${models[0]}-n`, tier).input, 0.5);
    }
  } finally { db.close(); }
});

test("Postgres migration preserves the UTC price period through hosted aggregation", async () => {
  const { fixture } = require("./helpers/cloud-cost-fixture");
  const { migration } = require("./helpers/cloud-usage-archive-fixture");
  const f = await fixture();
  try {
    await f.db.exec(migration("20261229120000_gemini-flash-time-pricing.sql"));
    for (const at of ["2026-12-31T23:30:00Z", AFTER]) {
      await f.db.query(`INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,input_tokens,output_tokens,cached_input_tokens,
        cache_creation_input_tokens,reasoning_output_tokens,billable_total_tokens,conversations)
        VALUES ($1,$2,'antigravity','gemini-3.8-flash',$3,3000000,1000000,1000000,1000000,0,0,3000000,1)`, [f.user, f.device, at]);
    }
    // Both instants fall on January 1 in Singapore; both tiers must survive.
    const groups = await f.call("account_usage_grouped", [f.user, [f.device], "2026-12-31T00:00:00Z", "2027-01-02T00:00:00Z", "day", "Asia/Singapore", 480]);
    assert.equal(groups.length, 2);
    assert.ok(groups.every((r) => r.bucket === "2027-01-01"));
    close(groups.reduce((sum, r) => sum + account.computeRowCost(r), 0), 13.725, "mixed local day");
    assert.equal(await f.call("leaderboard_pricing_tier", [models[0], "2027-01-01T07:59:59+08:00"]), "peak");
    assert.equal(await f.call("leaderboard_pricing_tier", [models[0], "2027-01-01T08:00:00+08:00"]), "gemini_2027");
    assert.equal(await f.call("leaderboard_pricing_tier", ["deepseek-v4-pro", "2026-08-23T02:00:00Z"]), "off_peak");
    assert.equal(await f.call("leaderboard_pricing_tier", ["deepseek-v4-pro", "2026-08-16T02:00:00Z"]), "peak");
  } finally { await f.db.close(); }
});

test("local model-breakdown UI payload cache updates list rates while retaining dated totals", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-pricing-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const queuePath = path.join(directory, "queue.jsonl");
  fs.writeFileSync(queuePath, [row(models[0], "2026-12-31T23:30:00Z"), row(models[0], AFTER)].map(JSON.stringify).join("\n") + "\n");
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(BEFORE) });
  const { createLocalApiHandler } = require("../src/lib/local-api");
  const handle = createLocalApiHandler({ queuePath, trackerDataDir: directory });
  const url = new URL("http://localhost/functions/tokentracker-usage-model-breakdown?from=2026-12-31&to=2027-01-02&tz=UTC");
  async function read() {
    let body;
    const res = { statusCode: 200, setHeader() {}, writeHead(code) { this.statusCode = code; }, end(value) { body = value; } };
    await handle({ method: "GET", headers: { host: "localhost" } }, res, url);
    assert.equal(res.statusCode, 200);
    return JSON.parse(body).sources[0].models[0];
  }
  const before = await read();
  assert.equal(before.pricing.input, 0.75);
  close(Number(before.totals.total_cost_usd), 13.725, "dated sum before rollover");
  // A 1ms clock step, unchanged queue, same handler/request: ordinary TTLs
  // remain warm, so only the pricing revision can invalidate the UI payload.
  t.mock.timers.setTime(Date.parse(AFTER));
  const after = await read();
  assert.equal(after.pricing.input, 1.5);
  close(Number(after.totals.total_cost_usd), 13.725, "dated sum after rollover");
});

test("self-host installation applies the shared calendar without changing prior step checksums", async () => {
  const { platform } = require("./helpers/self-host-fixture.cjs");
  const { install } = require("../scripts/self-host/install.cjs");
  const db = await platform();
  try {
    await install(db);
    await install(db);
    const result = await db.query("SELECT leaderboard_pricing_tier('gemini-3.8-flash', '2027-01-01T00:00:00Z') AS tier");
    assert.equal(result.rows[0].tier, "gemini_2027");
    const body = await db.query("SELECT pg_get_functiondef('account_usage_grouped(uuid,uuid[],timestamptz,timestamptz,text,text,integer)'::regprocedure) AS def");
    assert.ok(body.rows[0].def.includes("public.leaderboard_pricing_tier(model,hour_start)"));
  } finally { await db.close(); }
});

test("LiteLLM provider aliases follow the schedule with either catalog snapshot", (t) => {
  t.after(() => pricing.resetPricingForTests());
  const { buildLitellmPerMillionMap } = require("../src/lib/pricing/matcher");
  for (const factor of [1, 2]) {
    const raw = {};
    for (const base of models) {
      for (const name of [base, "gemini/" + base, "vertex_ai/" + base, "opencode/" + base]) {
        raw[name] = {
          input_cost_per_token: 0.75e-6 * factor,
          output_cost_per_token: 3.75e-6 * factor,
          cache_read_input_token_cost: 0.075e-6 * factor,
        };
      }
      raw["reseller/" + base] = {
        input_cost_per_token: 2e-6, output_cost_per_token: 8e-6, cache_read_input_token_cost: 0.2e-6,
      };
      raw["free-provider/" + base] = { input_cost_per_token: 0, output_cost_per_token: 0 };
      raw[base + "-cyber"] = {
        input_cost_per_token: 1.5e-6, output_cost_per_token: 7.5e-6, cache_read_input_token_cost: 0.15e-6,
      };
    }
    pricing.resetPricingForTests();
    pricing.__getStateForTests().litellmPerMillionMap = buildLitellmPerMillionMap(raw);
    for (const base of models) {
      for (const source of [undefined, "opencode", "gemini", "antigravity"]) {
        const aliases = ["google/" + base, "openrouter/google/" + base, "gemini/" + base, "vertex_ai/" + base];
        aliases.push("opencode/" + base);
        for (const model of aliases) {
          for (const [at, expected] of [[AFTER, 9.15], [BEFORE, 4.575], [AFTER, 9.15]]) {
            const label = source + "/" + model + "/" + factor + "/" + at;
            close(pricing.computeRowCost({ ...row(model, at), source }), expected, label);
            assert.deepEqual(rates(pricing.getModelPricingInfo(model, { source, at })),
              at === BEFORE ? [0.75, 3.75, 0.075, 0] : [1.5, 7.5, 0.15, 0], label);
          }
        }
      }
      for (const at of [BEFORE, AFTER]) {
        close(pricing.computeRowCost(row("reseller/" + base, at, "opencode")), 10.2, "distinct reseller");
        close(pricing.computeRowCost(row("free-provider/" + base, at, "opencode")), 0, "free catalog entry");
        close(pricing.computeRowCost(row("google/" + base, at, "ollama")), 0, "local inference");
        close(pricing.computeRowCost(row("google/" + base + "-cyber", at, "opencode")), 9.15, "separate SKU");
        close(pricing.computeRowCost(row("google/" + base + ":free", at, "opencode")), 0, "free suffix");
      }
    }
  }
});

test("scheduled pricing info keeps numeric defaults when the catalog omits cache rates", (t) => {
  t.after(() => pricing.resetPricingForTests());
  const { buildLitellmPerMillionMap } = require("../src/lib/pricing/matcher");
  for (const dates of [[BEFORE, AFTER, BEFORE], [AFTER, BEFORE, AFTER]]) {
    pricing.resetPricingForTests();
    pricing.__getStateForTests().litellmPerMillionMap = buildLitellmPerMillionMap({
      "gemini/gemini-3.8-flash": { input_cost_per_token: 0.75e-6, output_cost_per_token: 3.75e-6 },
    });
    for (const at of dates) {
      const info = pricing.getModelPricingInfo("gemini/gemini-3.8-flash", { source: "opencode", at });
      assert.equal(info.status, "priced");
      for (const key of fields) assert.equal(typeof info[key], "number", key);
      assert.deepEqual([info.input, info.output, info.cache_read, info.cache_write],
        at === BEFORE ? [0.75, 3.75, 0, 0] : [1.5, 7.5, 0.15, 0]);
    }
  }
});

test("Postgres migration rewrites multiline inline pricing_tier in account_usage_grouped", async () => {
  const { PGlite } = require("@electric-sql/pglite");
  const { readFileSync } = require("node:fs");
  const path = require("node:path");
  const db = new PGlite();
  try {
    await db.exec("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'project_admin') THEN CREATE ROLE project_admin; END IF; IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF; IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF; END $$;");
    await db.exec(`CREATE OR REPLACE FUNCTION public.account_usage_grouped(
      p_user_id uuid, p_device_ids uuid[], p_from timestamptz, p_to timestamptz,
      p_trunc text, p_tz text, p_offset_min integer
    ) RETURNS TABLE(bucket text, pricing_tier text, total_tokens bigint) LANGUAGE sql AS $fn$
      SELECT
        ''::text AS bucket,
        CASE
          WHEN lower(model) LIKE '%deepseek-v4-flash%'
            OR lower(model) LIKE '%deepseek-v4-pro%'
          THEN CASE
            WHEN extract(hour FROM hour_start AT TIME ZONE 'UTC') >= 1 THEN 'peak'
            ELSE 'off_peak'
          END
          ELSE 'peak'
        END AS pricing_tier,
        0::bigint AS total_tokens
      FROM (SELECT 'gemini-3.8-flash'::text AS model, timestamptz '2027-01-01T00:00:00Z' AS hour_start) s;
    $fn$;`);
    const sql = readFileSync(path.join(__dirname, "..", "migrations", "20261229120000_gemini-flash-time-pricing.sql"), "utf8");
    await db.exec(sql);
    await db.exec(sql);
    const body = await db.query("SELECT pg_get_functiondef('account_usage_grouped(uuid,uuid[],timestamptz,timestamptz,text,text,integer)'::regprocedure) AS def");
    assert.ok(body.rows[0].def.includes("public.leaderboard_pricing_tier(model,hour_start) AS pricing_tier,"));
    assert.ok(!body.rows[0].def.includes("deepseek-v4-pro"));
  } finally { await db.close(); }
});
