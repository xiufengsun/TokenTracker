"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { aggregateWrapped } = require("../src/lib/wrapped-aggregator");
const { wrappedLocales } = require("../src/lib/wrapped-locale");
const { listAnnualAwards, listAnnualCatalog } = require("../src/lib/wrapped-awards");

function row(hour_start, total_tokens, extra = {}) {
  return {
    source: "codex@private",
    model: "private-model",
    conversation_count: 1,
    hour_start,
    total_tokens,
    ...extra,
  };
}

test("annual awards keep the latest bucket, local year and Wrapped's exact persona", () => {
  const rows = [
    row("2024-02-29T06:00:00Z", 100, { reasoning_output_tokens: 12 }),
    row("2025-12-31T15:30:00Z", 10),
    row("2025-12-31T16:00:00Z", 50_000_000_000),
    row("2025-12-31T16:00:00Z", 400, { billable_total_tokens: 200, conversation_count: 3 }),
    row("2026-01-01T05:00:00Z", 100),
    row("2027-08-09T14:00:00Z", 100),
    row("2027-08-09T14:00:00Z", 0),
  ];
  const awards = listAnnualAwards(rows, { tzOffsetMinutes: 480 });
  assert.deepEqual(awards.map(({ year }) => year), [2026, 2025, 2024]);
  assert.equal(awards[0].tokens, 300);
  assert.equal(awards[0].active_days, 1);
  assert.equal(awards[0].conversations, 4);
  assert.equal(awards[0].persona.id, "night_architect");
  assert.equal(awards[2].persona.id, "deep_thinker");
  assert.doesNotMatch(JSON.stringify(awards), /private/);
  for (const tzOffsetMinutes of [480, -300, 0]) {
    for (const award of listAnnualAwards(rows, { tzOffsetMinutes })) {
      const { year } = award;
      const w = aggregateWrapped(rows, { year, tzOffsetMinutes });
      const { id, title_zh, title_en, subtitle_zh, subtitle_en, accent, order, titles, reasons } = w.persona;
      assert.deepEqual(award, {
        year,
        id: `wrapped:${year}`,
        persona: { id, title_zh, title_en, subtitle_zh, subtitle_en, accent, order, titles, reasons },
        tokens: w.totals.tokens,
        active_days: w.totals.active_days,
        conversations: w.totals.conversations,
      });
    }
  }
});

test("no award without token usage", () => {
  assert.deepEqual(listAnnualAwards([]), []);
  assert.deepEqual(listAnnualAwards([null, {}, row("2026-06-01T12:00:00Z", 0)]), []);
});

test("award selection uses normalized usage and never calculates pricing", (t) => {
  const pricing = require("../src/lib/pricing");
  const costs = t.mock.method(pricing, "computeRowCost", () => 1);
  const rates = t.mock.method(pricing, "getRowPricing", () => ({}));
  const awards = listAnnualAwards([
    row("2026-03-10T13:00:00Z", 100, { source: "cursor", billable_total_tokens: 0 }),
    row("2025-03-10T13:00:00Z", 100, { source: "codex", input_tokens: 95, cached_input_tokens: 80, output_tokens: 5 }),
  ]);
  assert.equal(awards[0].tokens, 100);
  assert.equal(awards[1].persona.id, "cache_whisperer");
  assert.equal(costs.mock.callCount(), 0);
  assert.equal(rates.mock.callCount(), 0);
});

test("all nine annual distinctions use the shared catalog and Wrapped rules", () => {
  const catalog = require("../src/lib/wrapped/catalog.json");
  const at = "2026-01-05T12:00:00Z";
  const cases = {
    token_titan: [row(at, 50_000_000_000)],
    night_architect: [row("2026-01-05T22:00:00Z", 32), row(at, 68)],
    polyglot_conductor: Array.from({ length: 5 }, (_, i) => row(at, 10, { source: "tool" + i })),
    relentless_builder: Array.from({ length: 30 }, (_, i) =>
      row(new Date(Date.UTC(2026, 0, 1 + i, 12)).toISOString(), 10)),
    deep_thinker: [row(at, 100, { reasoning_output_tokens: 3 })],
    cache_whisperer: [row(at, 100, { input_tokens: 25, cached_input_tokens: 75 })],
    weekend_alchemist: [row("2026-01-04T12:00:00Z", 32), row(at, 68)],
    frontier_explorer: Array.from({ length: 8 }, (_, i) => row(at, 10, { model: "model" + i })),
    flow_crafter: [row(at, 100)],
  };
  assert.deepEqual(Object.keys(cases).sort(), Object.keys(catalog).sort());
  for (const [id, rows] of Object.entries(cases)) {
    const [{ persona }] = listAnnualAwards(rows);
    const { subtitle_zh, subtitle_en, titles, reasons } = aggregateWrapped(rows).persona;
    assert.deepEqual(persona, { id, ...catalog[id], subtitle_zh, subtitle_en, titles, reasons });
    assert.equal(titles.en, catalog[id].title_en);
    assert.equal(titles["zh-CN"], catalog[id].title_zh);
    assert.equal(reasons.en, subtitle_en);
    assert.equal(reasons["zh-CN"], subtitle_zh);
    assert.deepEqual(Object.keys(reasons), wrappedLocales);
    for (const reason of Object.values(reasons)) assert.doesNotMatch(reason, /undefined|NaN|[{}]/);
  }
});

test("the annual catalog exposes every emblem and both localized eligibility rules in priority order", () => {
  const catalog = require("../src/lib/wrapped/catalog.json");
  const emblems = require("../src/lib/wrapped/emblems.json");
  const entries = listAnnualCatalog();
  assert.deepEqual(entries.map(({ id }) => id), [
    "token_titan", "night_architect", "polyglot_conductor", "relentless_builder",
    "deep_thinker", "cache_whisperer", "weekend_alchemist", "frontier_explorer", "flow_crafter",
  ]);
  for (const { id, emblem, rule_zh, rule_en, rules, titles, ...metadata } of entries) {
    for (const strings of [rules, titles]) {
      assert.deepEqual(Object.keys(strings), wrappedLocales);
      for (const text of Object.values(strings)) {
        assert.ok(text.trim());
        assert.doesNotMatch(text, /undefined|NaN|[{}]/);
      }
    }
    assert.deepEqual(metadata, catalog[id]);
    assert.deepEqual(emblem, emblems[id]);
    assert.equal(emblem.path, id + ".webp");
    assert.match(rule_zh, /\p{Script=Han}/u);
    assert.match(rule_en, /[A-Za-z]/);
    assert.doesNotMatch(rule_zh + rule_en, /undefined|NaN/);
  }
  const byId = Object.fromEntries(entries.map(e => [e.id, e]));
  assert.match(byId.token_titan.rule_zh, /500 亿/);
  assert.match(byId.token_titan.rule_en, /50 billion/);
  assert.match(byId.night_architect.rule_zh, /22:00.*05:00.*32%/);
  assert.match(byId.frontier_explorer.rule_en, /100.* or .*8/);
});

test("a qualifying year receives the first matching distinction in the catalog", () => {
  const rows = Array.from({ length: 5 }, (_, i) =>
    row("2026-01-04T22:00:00Z", 100, { source: "tool" + i, reasoning_output_tokens: 50 }));
  assert.equal(listAnnualAwards(rows)[0].persona.id, "night_architect");
  rows.push(row("2026-01-04T22:00:00Z", 50_000_000_000));
  assert.equal(listAnnualAwards(rows)[0].persona.id, "token_titan");
});

test("a badge's personal figures stay distinct from its unlock requirements across locales", () => {
  const day = row("2026-01-05T12:00:00Z", 180_018_897_745);
  const [{ persona }] = listAnnualAwards([day]);
  const design = listAnnualCatalog().find(item => item.id === persona.id);
  assert.match(persona.reasons.de, /180,02 Milliarden/);
  assert.match(design.rules.de, /50 Milliarden/);
  assert.match(persona.reasons.fr, /180,02 milliards/);
  assert.match(persona.reasons["zh-TW"], /1,800\.2 億/);
  assert.match(persona.reasons.ja, /1,800\.2 億/);
  assert.match(persona.reasons.ko, /1,800\.2억/);
  assert.equal(persona.titles["zh-TW"], "光年旅人");
  const oneDay = listAnnualAwards([row("2026-01-05T12:00:00Z", 5)])[0];
  assert.doesNotMatch(oneDay.persona.reasons.en, /1 days/);
});
