"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const {
  fetchCursorCodingBillingItems,
  normalizeCursorBillingItem,
  normalizeCursorCodingBillingItem,
} = require("../src/lib/cursor-config");
const { parseCursorApiIncremental, parseGrokBuildIncremental, resolveGrokBuildSessions } = require("../src/lib/rollout");
const { filterRowsByUsageScope } = require("../src/lib/source-metadata");
const { readQueueBatch, requeueCursorCodingSupplement } = require("../src/commands/sync");
const { withoutAccountMirror } = require("../src/lib/grok-account-overlap");

function item({
  id, eventTime, product = "cursor", model = "grok-4.7-high", usage, totalTokens,
}) {
  const meters = usage || {
    "prompt-text-tokens": "100",
    "cached-prompt-text-tokens": "1000",
    "cache-write-text-tokens": "50",
    "completion-text-tokens": "20",
  };
  return {
    billingItemId: id,
    eventTime,
    product,
    usage: meters,
    pricing: { currency: "USD", contracted: "0" },
    displayExtras: {
      ...(model ? { model } : {}),
      userEmail: "person@example.invalid",
      displayLabel: "Fixture Person",
    },
    principal: { type: "user", id: "user_fixture" },
    hasTokenMeters: true,
    totalTokens: totalTokens ?? String(Object.values(meters).reduce((sum, value) => sum + Number(value), 0)),
  };
}

test("coding billing items keep token meters and drop account-holder fields", () => {
  const cursor = normalizeCursorCodingBillingItem(item({
    id: "a", eventTime: "2026-12-22T10:05:00.000Z",
  }));
  assert.deepEqual(cursor, {
    date: "2026-12-22T10:05:00.000Z",
    model: "grok-4.7-high",
    inputTokens: 100,
    cacheReadTokens: 1000,
    cacheWriteTokens: 50,
    outputTokens: 20,
    tokenUsage: { totalCents: 0 },
  });
  assert.doesNotMatch(JSON.stringify(cursor), /example\.invalid|Fixture Person|user_fixture/);

  const build = normalizeCursorCodingBillingItem(item({
    id: "b",
    eventTime: "2026-11-02T10:06:00.000Z",
    product: "grok-build",
    model: "",
    usage: {
      "Prompt text tokens": "173",
      "Cached prompt text tokens": "1408",
      "Completion text tokens": "210",
      "Web searches": "2",
    },
    totalTokens: "1791",
  }));
  assert.equal(build.model, "grok-build");
  assert.equal(build.inputTokens, 173);
  assert.equal(build.cacheReadTokens, 1408);
  assert.equal(build.outputTokens, 210);

  assert.equal(normalizeCursorCodingBillingItem(item({
    id: "c", eventTime: "2026-11-02T10:08:00.000Z", product: "grok-bot", model: "grok-bot-default",
  })), null);
  assert.equal(normalizeCursorCodingBillingItem(item({
    id: "d", eventTime: "2026-11-02T10:08:00.000Z", product: "grok-chat", model: "grok-4.7",
  })), null);
  assert.equal(normalizeCursorBillingItem(item({
    id: "e", eventTime: "2026-11-02T10:08:00.000Z", product: "cursor",
  })), null);
});

test("coding billing reads cursor and grok-build without mixing Grok Bot", async () => {
  const products = [];
  const records = await fetchCursorCodingBillingItems({
    cookie: "WorkosCursorSessionToken=fixture",
    sinceMs: Date.parse("2026-11-01T00:00:00.000Z"),
    untilMs: Date.parse("2026-11-02T00:00:00.000Z"),
    sleep: async () => {},
    fetchImpl: async (url) => {
      const product = new URL(url).searchParams.get("product");
      products.push(product);
      const data = product === "cursor"
        ? [item({ id: "1", eventTime: "2026-11-01T10:00:00.000Z" })]
        : [item({ id: "2", eventTime: "2026-11-01T11:00:00.000Z", product: "grok-build", model: "" })];
      return Response.json({ data, pagination: { hasMore: false } });
    },
  });
  assert.deepEqual(products, ["cursor", "grok-build"]);
  assert.deepEqual(records.map(record => record.model), ["grok-4.7-high", "grok-build"]);
});

test("coding billing keeps CSV history and takes over only after the export watermark", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-coding-billing-"));
  try {
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const csv = [
      { date: "2026-10-28T13:54:15.213Z", model: "composer-2", inputTokens: 40, outputTokens: 4 },
    ];
    await parseCursorApiIncremental({ records: csv, cursors, queuePath });
    assert.equal(cursors.cursorApi.csvLastRecordTimestamp, "2026-10-28T13:54:15.213Z");

    const overlapping = {
      records: [{
        date: "2026-10-19T11:53:01.009Z", model: "cursor-grok-4.6-medium",
        inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1,
      }],
      sinceMs: Date.parse("2026-10-01T00:00:00.000Z"),
      untilMs: Date.parse("2026-12-01T00:00:00.000Z"),
    };
    assert.equal((await parseCursorApiIncremental({
      records: csv, cursors, queuePath, codingBilling: overlapping,
    })).bucketsQueued, 0);
    assert.equal(cursors.cursorApi.codingBillingFrom, undefined);

    const later = {
      records: [
        {
          date: "2026-10-19T11:53:01.009Z", model: "cursor-grok-4.6-medium",
          inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1,
        },
        {
          date: "2026-10-29T02:00:29.426Z", model: "grok-build",
          inputTokens: 173, cacheReadTokens: 1408, cacheWriteTokens: 0, outputTokens: 210,
        },
      ],
      sinceMs: Date.parse("2026-10-01T00:00:00.000Z"),
      untilMs: Date.parse("2026-12-01T00:00:00.000Z"),
    };
    await parseCursorApiIncremental({ records: csv, cursors, queuePath, codingBilling: later });
    assert.equal(cursors.cursorApi.codingBillingFrom, "2026-10-28T13:30:00.000Z");

    const rows = (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse);
    const latest = new Map();
    for (const row of rows) latest.set(`${row.model}|${row.hour_start}`, row);
    assert.equal(latest.get("composer-2|2026-10-28T13:30:00.000Z").total_tokens, 44);
    assert.equal(latest.get("grok-build|2026-10-29T02:00:00.000Z").total_tokens, 1791);
    assert.equal(latest.has("cursor-grok-4.6-medium|2026-10-19T11:30:00.000Z"), false);

    const again = await parseCursorApiIncremental({
      records: csv, cursors, queuePath, codingBilling: later,
    });
    assert.equal(again.bucketsQueued, 0);
    const afterAgain = new Map();
    for (const row of (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse)) {
      afterAgain.set(`${row.model}|${row.hour_start}`, row);
    }
    assert.equal(afterAgain.get("composer-2|2026-10-28T13:30:00.000Z").total_tokens, 44);

    const resumedCsv = csv.concat([
      { date: "2026-11-02T10:00:00.000Z", model: "composer-2", inputTokens: 8, outputTokens: 2 },
    ]);
    assert.equal((await parseCursorApiIncremental({
      records: resumedCsv, cursors, queuePath, codingBilling: later,
    })).bucketsQueued, 0);
    assert.equal(cursors.cursorApi.csvLastRecordTimestamp, "2026-10-28T13:54:15.213Z");

    const scoped = filterRowsByUsageScope([
      { source: "cursor", model: "grok-build", hour_start: "2026-10-29T02:00:00.000Z", total_tokens: 1791 },
      { source: "cursor", model: "grok-build", hour_start: "2026-10-30T02:00:00.000Z", total_tokens: 400 },
      { source: "cursor", model: "grok-bot-default", hour_start: "2026-10-29T02:00:00.000Z", total_tokens: 20 },
      { source: "grok", model: "grok-4.7", hour_start: "2026-10-29T02:00:00.000Z", total_tokens: 100 },
      { source: "grok", model: "grok-4.7", hour_start: "2026-10-20T02:00:00.000Z", total_tokens: 50 },
    ], "all", { codingBillingFrom: cursors.cursorApi.codingBillingFrom });
    assert.deepEqual(scoped.map(row => [row.source, row.model, row.total_tokens]), [
      ["cursor", "grok-build", 400],
      ["cursor", "grok-bot-default", 20],
      ["grok", "grok-4.7", 100],
      ["grok", "grok-4.7", 50],
    ]);
    assert.equal(filterRowsByUsageScope(scoped.concat([
      { source: "grok", model: "grok-4.7", hour_start: "2026-10-29T02:00:00.000Z", total_tokens: 100 },
    ]), "personal", { codingBillingFrom: cursors.cursorApi.codingBillingFrom })
      .filter(row => row.source === "grok").length, 3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("billing in the export watermark half-hour is added without dropping CSV tokens", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-coding-watermark-"));
  try {
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const csv = [
      { date: "2026-10-28T13:54:15.213Z", model: "composer-2", inputTokens: 40, outputTokens: 4 },
    ];
    await parseCursorApiIncremental({ records: csv, cursors, queuePath });
    const billing = {
      records: [{
        date: "2026-10-28T13:55:00.000Z", model: "grok-build",
        inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2,
      }],
      sinceMs: Date.parse("2026-10-01T00:00:00.000Z"),
      untilMs: Date.parse("2026-12-01T00:00:00.000Z"),
    };
    await parseCursorApiIncremental({ records: csv, cursors, queuePath, codingBilling: billing });
    const latest = new Map();
    for (const row of (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse)) {
      latest.set(`${row.model}|${row.hour_start}`, row);
    }
    assert.equal(latest.get("composer-2|2026-10-28T13:30:00.000Z").total_tokens, 44);
    assert.equal(latest.get("grok-build|2026-10-28T13:30:00.000Z").total_tokens, 12);

    const laterWindow = {
      records: [],
      sinceMs: Date.parse("2026-12-20T00:00:00.000Z"),
      untilMs: Date.parse("2026-12-22T00:00:00.000Z"),
    };
    assert.equal((await parseCursorApiIncremental({
      records: csv, cursors, queuePath, codingBilling: laterWindow,
    })).bucketsQueued, 0);
    const again = new Map();
    for (const row of (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse)) {
      again.set(`${row.model}|${row.hour_start}`, row);
    }
    assert.equal(again.get("composer-2|2026-10-28T13:30:00.000Z").total_tokens, 44);
    assert.equal(again.get("grok-build|2026-10-28T13:30:00.000Z").total_tokens, 12);

    // Overlapping billing replay covering the watermark half-hour must retain
    // the CSV-derived composer-2 tokens while replaying billing items cleanly.
    const overlappingReplay = {
      records: [{
        date: "2026-10-28T13:55:00.000Z", model: "grok-build",
        inputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5,
      }],
      sinceMs: Date.parse("2026-10-28T13:30:00.000Z"),
      untilMs: Date.parse("2026-10-28T15:30:00.000Z"),
    };
    await parseCursorApiIncremental({
      records: csv, cursors, queuePath, codingBilling: overlappingReplay,
    });
    const afterOverlap = new Map();
    for (const row of (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse)) {
      afterOverlap.set(`${row.model}|${row.hour_start}`, row);
    }
    assert.equal(afterOverlap.get("composer-2|2026-10-28T13:30:00.000Z").total_tokens, 44);
    assert.equal(afterOverlap.get("grok-build|2026-10-28T13:30:00.000Z").total_tokens, 20);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("watermark half-hour with cursor_mirror and codingBillingFrom does not double-deduct on upload or overlay", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-watermark-dedup-"));
  try {
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const hourStart = "2026-10-28T13:30:00.000Z";
    const grokSessionDir = path.join(dir, "agent-host", "sessions", "11111111-1111-4111-8111-111111111111");
    await fs.mkdir(grokSessionDir, { recursive: true });
    await fs.writeFile(path.join(grokSessionDir, "usage.json"), JSON.stringify({
      sessionId: "11111111-1111-4111-8111-111111111111",
      updatedAt: "2026-10-28T13:45:00.000Z",
      turns: [{
        turnNumber: 1,
        turnId: "22222222-2222-4222-8222-222222222222",
        endedAt: "2026-10-28T13:45:00.000Z",
        primaryModelId: "grok-4.7",
        inputTokens: 100, outputTokens: 20, cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0,
        totalTokens: 120, modelCalls: 1,
        modelUsage: {
          "grok-4.7": {
            inputTokens: 100, outputTokens: 20, cachedReadTokens: 0, cacheCreationTokens: 0,
            reasoningTokens: 0, totalTokens: 120, modelCalls: 1,
          },
        },
      }],
    }));
    await fs.writeFile(path.join(grokSessionDir, "meta.json"), JSON.stringify({
      schemaVersion: 1, sessionId: "11111111-1111-4111-8111-111111111111",
      origin: "host-native", createdAtMs: Date.parse("2026-10-28T13:30:00.000Z"),
    }));
    const env = { TOKENTRACKER_GROK_HOME: dir };

    // 1. Pre-cutoff CSV includes a CLI mirror of the local Grok turn in the watermark half-hour.
    const csv = [{
      date: "2026-10-28T13:45:00.000Z",
      source: "CLI",
      sessionId: "11111111-1111-4111-8111-111111111111",
      turnId: "22222222-2222-4222-8222-222222222222",
      model: "grok-4.7",
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 120,
    }];
    await parseCursorApiIncremental({ records: csv, cursors, queuePath });
    await parseGrokBuildIncremental({ sessions: resolveGrokBuildSessions(env), cursors, queuePath, env });

    // 2. Later coding billing establishes codingBillingFrom at the watermark half-hour.
    const codingBilling = {
      records: [{
        date: "2026-10-29T02:00:00.000Z", model: "grok-build",
        inputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5,
      }],
      sinceMs: Date.parse("2026-10-01T00:00:00.000Z"),
      untilMs: Date.parse("2026-12-01T00:00:00.000Z"),
    };
    await parseCursorApiIncremental({ records: csv, cursors, queuePath, codingBilling });
    assert.equal(cursors.cursorApi.codingBillingFrom, hourStart);

    // 3. Re-evaluate upload batch and pending overlay: Grok keeps its full 120 tokens,
    //    Cursor in the Grok-covered watermark half-hour is zeroed once (not double-deducted).
    const codingBillingFrom = cursors.cursorApi.codingBillingFrom;
    const grokCoveredHours = new Set([hourStart]);
    const { buckets } = await readQueueBatch(queuePath, 0, 200, {}, undefined, {
      codingBillingFrom,
      grokCoveredHours,
    });
    const grokBucket = buckets.find((b) => b.source === "grok" && b.hour_start === hourStart);
    const cursorBucket = buckets.find((b) => b.source === "cursor" && b.hour_start === hourStart);
    assert.equal(grokBucket?.total_tokens, 120);
    assert.equal(cursorBucket?.total_tokens, 0);

    // Direct check on withoutAccountMirror at the watermark half-hour:
    // strips cursor_mirror without subtracting tokens when hour_start >= codingBillingFrom
    // so cloud upload / pending overlay cannot double-deduct alongside coding-billing suppression.
    const syntheticMirrored = {
      source: "grok",
      model: "grok-4.7",
      hour_start: hourStart,
      input_tokens: 100,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 20,
      reasoning_output_tokens: 0,
      total_tokens: 120,
      billable_total_tokens: 120,
      conversation_count: 1,
      total_cost_usd: 0,
      cursor_mirror: {
        input_tokens: 100,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 20,
        reasoning_output_tokens: 0,
        total_tokens: 120,
        billable_total_tokens: 120,
        conversation_count: 1,
        total_cost_usd: 0,
      },
    };
    const atWatermark = withoutAccountMirror(syntheticMirrored, { codingBillingFrom });
    assert.equal(atWatermark.total_tokens, 120);
    assert.equal(atWatermark.cursor_mirror, undefined);
    const beforeWatermark = withoutAccountMirror(
      { ...syntheticMirrored, hour_start: "2026-10-28T13:00:00.000Z" },
      { codingBillingFrom },
    );
    assert.equal(beforeWatermark.total_tokens, 0);
    assert.equal(beforeWatermark.cursor_mirror, undefined);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("requeueCursorCodingSupplement restores cursor rows when grok retracts and keeps cursor state bounded", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-requeue-supplement-"));
  try {
    const queuePath = path.join(dir, "queue.jsonl");
    const hourStart = "2026-10-29T02:00:00.000Z";
    const rowBase = {
      input_tokens: 100, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 110, conversation_count: 1,
    };
    const cursorRow = { source: "cursor", model: "grok-build", hour_start: hourStart, ...rowBase };
    const grokRow = { source: "grok", model: "grok-4.7", hour_start: hourStart, ...rowBase };
    await fs.writeFile(queuePath, `${JSON.stringify(cursorRow)}\n${JSON.stringify(grokRow)}\n`, "utf8");
    const cursors = {
      cursorApi: { codingBillingFrom: "2026-10-28T13:30:00.000Z" },
    };

    // Pass 1: Grok covers hourStart -> Cursor row is re-queued so cloud can zero it.
    assert.equal(await requeueCursorCodingSupplement({ queuePath, cursors }), 1);
    assert.deepEqual(cursors.cursorApi.codingSupplementHours, [hourStart]);
    assert.equal(await requeueCursorCodingSupplement({ queuePath, cursors }), 0, "idempotent when unchanged");

    // Pass 2: Grok bucket is retracted to 0 -> Cursor row is re-queued again to restore real tokens,
    // and codingSupplementHours shrinks back to empty (bounded).
    const retractedGrok = {
      source: "grok", model: "grok-4.7", hour_start: hourStart,
      input_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0,
      output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0, conversation_count: 0,
    };
    await fs.appendFile(queuePath, `${JSON.stringify(retractedGrok)}\n`, "utf8");
    assert.equal(await requeueCursorCodingSupplement({ queuePath, cursors }), 1);
    assert.deepEqual(cursors.cursorApi.codingSupplementHours, []);
    const lines = (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(lines.at(-1).source, "cursor");
    assert.equal(lines.at(-1).total_tokens, 110);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
