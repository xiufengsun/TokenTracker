"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { DatabaseSync } = require("node:sqlite");
const { transformSync } = require("esbuild");
const pricing = require("../src/lib/pricing");

const source = fs.readFileSync(path.join(__dirname, "../cloudflare/worker/src/report-usage.ts"), "utf8");
const start = source.indexOf("export function pricingTierSql(");
const { code } = transformSync(source.slice(start, source.indexOf("\n}\n", start) + 3).replace("export ", ""), { loader: "ts" });
const pricingTierSql = vm.runInNewContext(`${code}\npricingTierSql;`);

test("the worker's DeepSeek tier follows the local peak calendar", () => {
  const db = new DatabaseSync(":memory:");
  const tier = db.prepare(`SELECT ${pricingTierSql("model", "hour_start")} AS tier FROM (SELECT ? AS model, ? AS hour_start)`);
  const models = ["deepseek-v4-flash", "deepseek/deepseek-v4.1-flash", "DeepSeek-Flash", "deepseek-v4-pro", "deepseek-v3.2", "gpt-6.1-terra"];
  // A week without the weekend rule, the days it starts, and a later week.
  for (const day of ["2026-08-10", "2026-08-20", "2026-11-02"]) {
    for (const model of models) {
      const peak = pricing.getRowPricing({ source: "opencode", model, pricing_tier: "peak" }).input;
      for (let hour = 0; hour < 7 * 24; hour += 1) {
        const at = new Date(Date.parse(`${day}T00:00:00Z`) + hour * 3_600_000).toISOString().replace("Z", "000Z");
        const local = pricing.getRowPricing({ source: "opencode", model, hour_start: at }).input;
        const worker = pricing.getRowPricing({ source: "opencode", model, pricing_tier: tier.get(model, at).tier }).input;
        assert.equal(worker, local, `${model} at ${at}: peak price is ${peak}`);
      }
    }
  }
});
