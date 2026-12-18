"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { aggregateAccountWrapped } = require("../src/lib/wrapped-account");
const { aggregateWrapped } = require("../src/lib/wrapped-aggregator");

function sample() {
  const first = {
    total_tokens: 1_000_000, input_tokens: 100_000, cached_input_tokens: 800_000,
    output_tokens: 100_000, conversation_count: 4, total_cost_usd: 2.234,
  };
  const second = {
    total_tokens: 3_000_000, input_tokens: 2_000_000, cached_input_tokens: 200_000,
    output_tokens: 800_000, conversation_count: 7, total_cost_usd: 10.234,
  };
  const pricing = { status: "priced", input: 2, cache_read: 0.5 };
  return {
    year: 2024, from: "2024-02-28", to: "2024-12-31",
    daily: [
      { day: "2024-02-29", ...first, models: { shared: first.total_tokens } },
      { day: "2024-03-01", ...second, models: { shared: second.total_tokens } },
    ],
    sources: [
      { source: "codex", totals: { ...first }, models: [
        { model: "shared", totals: { ...first, total_cost_usd: "2.234000" }, pricing },
      ] },
      { source: "cursor", totals: { ...second }, models: [
        { model: "shared", totals: { ...second, total_cost_usd: "10.234000" }, pricing },
      ] },
    ],
    devices: [
      { platform: "darwin", total_tokens: 1_000_000, device_name: "private-machine", id: "private-id" },
      { platform: "win32", total_tokens: 900_000, id: "private-alias" },
      { platform: "linux", total_tokens: 0 },
    ],
    account_sources: [{ source: "cursor", total_tokens: 3_000_000 }],
  };
}

test("account year preserves the server window, local calendar and anonymous contributors without adding devices twice", () => {
  const input = sample();
  const summary = aggregateAccountWrapped(input, { tzOffsetMinutes: -300 });
  assert.equal(summary.scope, "account");
  assert.deepEqual(summary.range, { from: input.from, to: input.to });
  assert.equal(summary.tz_offset_minutes, -300);
  assert.equal(summary.totals.tokens, 4_000_000);
  assert.equal(summary.totals.conversations, 11);
  assert.equal(summary.totals.models, 1);
  assert.equal(summary.totals.sources, 2);
  assert.equal(summary.totals.active_days, 2);
  assert.deepEqual(summary.longest_streak, { from: "2024-02-29", to: "2024-03-01", days: 2 });
  assert.equal(summary.monthly[1].tokens, 1_000_000);
  assert.equal(summary.monthly[2].top_model, "shared");
  assert.equal(summary.monthly[2].top_source, null);
  assert.equal(summary.top.days[0].day, "2024-03-01");
  assert.equal(summary.busiest_weekday.weekday, 5);
  assert.equal(summary.top.models[0].primary_source, "cursor");
  assert.equal(summary.top.models[0].tokens, 4_000_000);
  assert.equal(summary.totals.estimated_cost_usd, 12.47);
  assert.equal(summary.totals.cache_saved_usd, 1.5);
  assert.deepEqual(summary.devices, [{ platform: "darwin", tokens: 1_000_000 }, { platform: "win32", tokens: 900_000 }]);
  assert.deepEqual(summary.account_sources, [{ source: "cursor", tokens: 3_000_000 }]);
  assert.doesNotMatch(JSON.stringify(summary), /private-/);
  assert.deepEqual(summary.hourly, []);
  assert.equal(summary.peak_hour, null);
  assert.equal(summary.persona.metrics.night_owl_share, null);
  assert.equal(summary.persona.id, "flow_crafter");
});

test("a complete hour-of-day series applies the same activity, flow and award rules as the local queue", () => {
  const input = sample();
  input.hourly = Array(24).fill(0);
  input.hourly[5] = 1_000_000;
  input.hourly[23] = 3_000_000;
  const account = aggregateAccountWrapped(input);
  const local = aggregateWrapped(input.sources.map(({ source, models }, i) => ({
    source, model: models[0].model, ...models[0].totals,
    hour_start: input.daily[i].day + (i === 0 ? "T05:00:00Z" : "T23:00:00Z"),
  })));
  assert.equal(account.persona.id, "night_architect");
  assert.deepEqual(account.hourly.map(h => h.tokens), input.hourly);
  for (const key of ["flows", "peak_hour", "weekday", "longest_streak", "persona"]) {
    assert.deepEqual(account[key], local[key], key);
  }
});

test("account aggregation rejects mismatched daily, model and hourly reports", () => {
  for (const change of [
    v => v.daily[0].total_tokens++,
    v => v.sources[0].models[0].totals.total_tokens++,
    v => v.sources[1].totals.total_tokens++,
    v => { v.hourly = Array(24).fill(0); },
    v => { v.hourly = [4_000_000]; },
    v => { v.daily[0].day = "2024-01-10"; },
  ]) {
    const input = sample();
    change(input);
    assert.throws(() => aggregateAccountWrapped(input), { code: "aggregate_mismatch" });
  }
});

test("missing prices never become local estimates or zero savings", () => {
  const input = sample();
  delete input.sources[0].models[0].pricing;
  delete input.daily[0].total_cost_usd;
  const summary = aggregateAccountWrapped(input);
  assert.equal(summary.totals.cache_saved_usd, null);
  assert.equal(summary.totals.estimated_cost_usd, 12.47);
  delete input.sources[0].models[0].totals.total_cost_usd;
  assert.equal(aggregateAccountWrapped(input).totals.estimated_cost_usd, null);
});

test("empty account reports produce no active day, hour or award", () => {
  const summary = aggregateAccountWrapped({ year: 2026, daily: [], sources: [] });
  assert.equal(summary.totals.tokens, 0);
  assert.equal(summary.persona, null);
  assert.deepEqual(summary.hourly, []);
  assert.deepEqual(summary.flows, []);
});
