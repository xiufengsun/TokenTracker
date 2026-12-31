"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const test = require("node:test");
const pricing = require("../src/lib/pricing");

const BEFORE = "2026-12-31T23:59:59.999Z";
const AFTER = "2027-01-01T00:00:00.000Z";
const tokens = { input_tokens: 1e6, output_tokens: 1e6, cached_input_tokens: 1e6,
  cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 3e6 };
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test("Vite historical breakdown prices rows before aggregation and agrees with daily totals", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-vite-history-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const tracker = path.join(home, ".tokentracker/tracker");
  fs.mkdirSync(tracker, { recursive: true });
  const rows = [];
  for (const minor of [6, 7, 8]) {
    for (const hour_start of [BEFORE, AFTER]) {
      rows.push({ source: "claude", model: `google/gemini-3.${minor}-flash`, hour_start, ...tokens });
    }
  }
  for (const [source, model] of [["claude", "claude-opus-4-6"], ["lmstudio", "gemini-3.8-flash"],
    ["pi-github-copilot", "gemini-3.8-flash"], ["cline", "cline-free/gemini-3.8-flash"],
    ["grok", "gemini-3.8-flash"]]) {
    for (const hour_start of [BEFORE, AFTER]) {
      rows.push({ source, model, hour_start, ...tokens, ...(source === "grok" ? { total_cost_usd: 0.123 } : {}) });
    }
  }
  fs.writeFileSync(path.join(tracker, "queue.jsonl"), rows.map(JSON.stringify).join("\n") + "\n");
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(BEFORE) });
  // Run the actual dev handler without loading Vite/plugins or contacting a CLI.
  const config = fs.readFileSync(path.join(__dirname, "../dashboard/vite.config.js"), "utf8");
  const code = config.slice(config.indexOf("const SPEED_TIER_SUBSET_PREFIXES"), config.indexOf("async function proxyToLocalCli"))
    .replaceAll("import.meta.url", JSON.stringify(pathToFileURL(path.join(__dirname, "../dashboard/vite.config.js")).href));
  const handle = vm.runInNewContext(code + "\nhandleLocalApi;", {
    fs, path, os: { homedir: () => home }, Date, console, ...pricing,
  });
  async function request(endpoint, from, to) {
    const url = new URL(`http://localhost/functions/tokentracker-${endpoint}?from=${from}&to=${to}&tz=UTC`);
    let body;
    assert.equal(await handle({ method: "GET" }, { setHeader() {}, end(value) { body = JSON.parse(value); } }, url), true);
    return body;
  }
  for (const now of [BEFORE, AFTER]) {
    t.mock.timers.setTime(Date.parse(now));
    for (const [from, to, cost, count] of [["2026-12-31", "2027-01-01", 13.725, 2],
      ["2026-12-31", "2026-12-31", 4.575, 1], ["2027-01-01", "2027-01-01", 9.15, 1]]) {
      const result = await request("usage-model-breakdown", from, to);
      assert.deepEqual(
        result.sources.flatMap((source) => source.models.map((model) => `${source.source}/${model.model}`)).sort(),
        [...new Set(rows.map((item) => `${item.source}/${item.model}`))].sort(),
      );
      for (const source of result.sources) {
        for (const model of source.models) {
          const expected = source.source === "claude"
            ? model.model.includes("gemini") ? cost : count * pricing.computeRowCost({ ...tokens, source: "claude", model: model.model })
            : source.source === "grok" ? count * 0.123 : 0;
          close(Number(model.totals.total_cost_usd), expected);
          assert.equal(model.totals.total_tokens, count * tokens.total_tokens);
        }
      }
      const daily = await request("usage-daily", from, to);
      assert.equal(daily.data.length, count);
      close(result.sources.reduce((sum, source) => sum + Number(source.totals.total_cost_usd), 0),
        daily.data.reduce((sum, day) => sum + Number(day.total_cost_usd), 0));
    }
  }
});
