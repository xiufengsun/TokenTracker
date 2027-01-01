"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { parseGrokBuildIncremental, resolveGrokBuildSessions } = require("../src/lib/rollout");
const { repairGrokQueueFromSessionSnapshots } = require("../src/commands/sync");

const CREATED = Date.parse("2026-12-22T05:00:00.000Z");
const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";

function usage(input, output, extra = {}) {
  return {
    inputTokens: input,
    outputTokens: output,
    cachedReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: input + output,
    modelCalls: 1,
    ...extra,
  };
}

function turn(turnId, endedAt, models, turnNumber = 1) {
  const total = usage(0, 0, { modelCalls: 0 });
  for (const entry of Object.values(models)) {
    for (const key of Object.keys(entry)) total[key] = (total[key] || 0) + entry[key];
  }
  return { turnNumber, turnId, endedAt, primaryModelId: Object.keys(models)[0] || "grok-4.7", ...total, modelUsage: models };
}

const homes = [];
test.afterEach(() => {
  for (const root of homes.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function makeHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-host-"));
  homes.push(root);
  return { root, env: { TOKENTRACKER_GROK_HOME: root }, queuePath: path.join(root, "queue.jsonl") };
}

function writeSession(root, id, turns, { createdAtMs = CREATED, cwd = "/work/project", title = "A title", meta } = {}) {
  const dir = path.join(root, "agent-host", "sessions", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify({
    sessionId: id,
    updatedAt: turns.at(-1)?.endedAt || "2026-12-22T05:00:00Z",
    session: { primaryModelId: "grok-4.7" },
    turns,
  }));
  fs.writeFileSync(path.join(dir, "meta.json"), meta ?? JSON.stringify({
    schemaVersion: 1, sessionId: id, origin: "host-native", createdAtMs, title, workspacePaths: [cwd],
  }));
  return path.join(dir, "usage.json");
}

function writeLegacySession(root, id, turns) {
  const dir = path.join(root, "sessions", encodeURIComponent("/work/project"), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "updates.jsonl"), turns.map((entry, index) => JSON.stringify({
    params: {
      sessionId: id,
      update: { sessionUpdate: "turn_completed", usage: entry },
      _meta: { eventId: `${id}-${index}`, agentTimestampMs: Date.parse(entry.endedAt) },
    },
  })).join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "signals.json"), JSON.stringify({ primaryModelId: "grok-4.7" }));
  return dir;
}

function latestRows(queuePath) {
  if (!fs.existsSync(queuePath)) return [];
  const rows = new Map();
  for (const line of fs.readFileSync(queuePath, "utf8").split("\n").filter(Boolean)) {
    const row = JSON.parse(line);
    rows.set(`${row.source}|${row.model}|${row.hour_start}`, row);
  }
  return [...rows.values()].sort((a, b) => `${a.hour_start}${a.model}`.localeCompare(`${b.hour_start}${b.model}`));
}

const sum = (rows, field) => rows.reduce((total, row) => total + (row[field] || 0), 0);
const sync = (home, cursors, extra = {}) => parseGrokBuildIncremental({
  sessions: resolveGrokBuildSessions(home.env), cursors, queuePath: home.queuePath, env: home.env, ...extra,
});

test("2.x usage.json is counted per turn and model, once", async () => {
  const home = makeHome();
  writeSession(home.root, ID_A, [
    turn("t1", "2026-12-22T05:10:00.123456+00:00", {
      "grok-4.7": usage(1000, 100, { cachedReadTokens: 600, cacheCreationTokens: 50, reasoningTokens: 40 }),
      "claude-opus-5-6": usage(200, 20),
    }),
    turn("t2", "2026-12-22T05:40:00+00:00", { "grok-4.7": usage(500, 50) }, 2),
  ]);
  const cursors = {};
  const first = await sync(home, cursors);
  assert.equal(first.eventsAggregated, 3);
  const rows = latestRows(home.queuePath);
  assert.deepEqual(rows.map((row) => [row.hour_start, row.model, row.total_tokens, row.conversation_count]), [
    ["2026-12-22T05:00:00.000Z", "claude-opus-5-6", 220, 1],
    ["2026-12-22T05:00:00.000Z", "grok-4.7", 1100, 1],
    ["2026-12-22T05:30:00.000Z", "grok-4.7", 550, 1],
  ]);
  const { input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens, reasoning_output_tokens, usage_precision } = rows[1];
  assert.deepEqual(
    [input_tokens, cached_input_tokens, cache_creation_input_tokens, output_tokens, reasoning_output_tokens, usage_precision],
    [350, 600, 50, 60, 40, "reported"],
  );
  const sizeBefore = fs.statSync(home.queuePath).size;
  const second = await sync(home, cursors);
  assert.equal(second.eventsAggregated, 0);
  assert.equal(second.bucketsQueued, 0);
  assert.equal(fs.statSync(home.queuePath).size, sizeBefore, "consecutive sync must emit zero extra bytes");
});

test("zero-token turns, late usage rows and growing turns add only what is new", async () => {
  const home = makeHome();
  const cursors = {};
  const end = "2026-12-22T05:10:00Z";
  writeSession(home.root, ID_A, [turn("t1", end, {}), turn("t2", end, { "grok-4.7": usage(100, 10) }, 2)]);
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 110);

  writeSession(home.root, ID_A, [
    turn("t1", end, {}),
    turn("t2", end, { "grok-4.7": usage(300, 30) }, 2),
    turn("usage:t1", end, { "grok-4.7": usage(1000, 100) }),
    turn("usage:t2", end, { "grok-4.7": usage(40, 4) }, 2),
  ]);
  await sync(home, cursors);
  const rows = latestRows(home.queuePath);
  assert.equal(sum(rows, "total_tokens"), 330 + 1100 + 44);
  assert.equal(sum(rows, "input_tokens"), 1340);
  assert.equal(sum(rows, "conversation_count"), 3, "each additive usage row contributes its reported modelCalls");
  assert.equal((await sync(home, cursors)).eventsAggregated, 0);
});

test("child rollups count their reported modelCalls and stay invariant when replaced by the child file", async () => {
  const home = makeHome();
  const cursors = {};
  const childId = "44444444-4444-4444-8444-444444444444";
  writeSession(home.root, ID_A, [
    turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10, { modelCalls: 5 }) }),
    turn(`usage:${childId}:1:roll`, "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2, { modelCalls: 3 }) }, 2),
  ]);
  await sync(home, cursors);
  let rows = latestRows(home.queuePath);
  assert.equal(sum(rows, "total_tokens"), 132);
  assert.equal(sum(rows, "conversation_count"), 8, "parent turn (5) + child rollup (3) model calls");
  assert.equal(cursors.grok.sessionSnapshots[`agent-host:${ID_A}`].messageCount, 1, "child rollup does not inflate turn count");

  writeSession(home.root, childId, [
    turn("child-turn", "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2, { modelCalls: 3 }) }),
  ], { createdAtMs: Date.parse("2026-12-22T05:10:30Z") });
  await sync(home, cursors);
  rows = latestRows(home.queuePath);
  assert.equal(sum(rows, "total_tokens"), 132, "the child file replaces the parent rollup");
  assert.equal(sum(rows, "conversation_count"), 8, "replacing rollup with child file keeps request count invariant");
  assert.equal((await sync(home, cursors)).bucketsQueued, 0);
});

test("completed child takeover stays active when child file is rewritten to zero-token placeholder or corrupt", async () => {
  const home = makeHome();
  const cursors = {};
  const childId = "44444444-4444-4444-8444-444444444444";
  writeSession(home.root, ID_A, [
    turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10, { modelCalls: 5 }) }),
    turn(`usage:${childId}:1:roll`, "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2, { modelCalls: 3 }) }, 2),
  ]);
  const childFile = writeSession(home.root, childId, [
    turn("child-turn", "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2, { modelCalls: 3 }) }),
  ], { createdAtMs: Date.parse("2026-12-22T05:10:30Z") });
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132);
  assert.equal(sum(latestRows(home.queuePath), "conversation_count"), 8);

  // Child usage.json is rewritten to a zero-token placeholder mid-turn:
  // child retains its 22 tokens, so parent must NOT re-enable its rollup.
  fs.writeFileSync(childFile, JSON.stringify({
    sessionId: childId,
    turns: [{
      turnNumber: 1,
      turnId: "child-turn",
      endedAt: "2026-12-22T05:11:00Z",
      primaryModelId: "grok-4.7",
      totalTokens: 0,
      modelUsage: { "grok-4.7": { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    }],
  }));
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132, "must not double-count parent rollup during child zero-token rewrite");
  assert.equal(sum(latestRows(home.queuePath), "conversation_count"), 8);

  // Child usage.json is transiently truncated/corrupt: still must not resurrect parent rollup.
  fs.writeFileSync(childFile, "{corrupt");
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132, "must not double-count parent rollup during corrupt child rewrite");

  // Child recovers with an additional turn -> only the new child tokens are added.
  writeSession(home.root, childId, [
    turn("child-turn", "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2, { modelCalls: 3 }) }),
    turn("child-turn-2", "2026-12-22T05:12:00Z", { "grok-4.7": usage(10, 5, { modelCalls: 2 }) }, 2),
  ], { createdAtMs: Date.parse("2026-12-22T05:10:30Z") });
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 147);
  assert.equal(sum(latestRows(home.queuePath), "conversation_count"), 10);
});

test("multi-call turns and legacy turn-count cursors self-heal to reported modelCalls idempotently", async () => {
  const home = makeHome();
  const cursors = {};
  const childId = "55555555-5555-4555-8555-555555555555";
  const end = "2026-12-22T13:05:00Z";
  const file = writeSession(home.root, ID_A, [
    turn("t1", end, { "gpt-6.3-astra": usage(1000, 100, { modelCalls: 15 }) }),
    turn("t2", end, { "gpt-6.3-astra": usage(2000, 200, { modelCalls: 42 }) }, 2),
    turn(`usage:${childId}:1:roll`, end, { "gpt-6.3-astra": usage(3000, 300, { modelCalls: 30 }) }, 3),
  ]);
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "conversation_count"), 87);
  assert.equal(cursors.grok.sessionSnapshots[`agent-host:${ID_A}`].messageCount, 2);

  // Simulate an older cursor whose packed rows pinned turn-level counts (1, 1, 0)
  // while buckets held total conversation_count = 2.
  const offsetRows = cursors.grok.updateOffsets[file].rows;
  offsetRows["t1|gpt-6.3-astra"][8] = 1;
  offsetRows["t2|gpt-6.3-astra"][8] = 1;
  offsetRows[`usage:${childId}:1:roll|gpt-6.3-astra`][8] = 0;
  cursors.hourly.buckets["grok|gpt-6.3-astra|2026-12-22T13:00:00.000Z"].totals.conversation_count = 2;

  const healed = await sync(home, cursors);
  assert.equal(healed.eventsAggregated, 3);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 6600);
  assert.equal(sum(latestRows(home.queuePath), "conversation_count"), 87);
  // Consecutive second sync must be a complete no-op.
  const second = await sync(home, cursors);
  assert.equal(second.eventsAggregated, 0);
  assert.equal(second.bucketsQueued, 0);
});

test("falls back to per-turn conversation_count when modelCalls is absent", async () => {
  const home = makeHome();
  const cursors = {};
  const end = "2026-12-22T05:10:00Z";
  const withoutCalls = (input, output) => {
    const entry = usage(input, output);
    delete entry.modelCalls;
    return entry;
  };
  const makeNoCallsTurn = (id, models, n = 1) => {
    const t = turn(id, end, models, n);
    delete t.modelCalls;
    return t;
  };
  writeSession(home.root, ID_A, [
    makeNoCallsTurn("t1", { "grok-4.7": withoutCalls(100, 10) }, 1),
    makeNoCallsTurn("usage:t1", { "grok-4.7": withoutCalls(20, 2) }, 1),
    makeNoCallsTurn("t2", { "grok-4.7": withoutCalls(50, 5) }, 2),
  ]);
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "conversation_count"), 2);
  // Re-syncing after a cache correction keeps the original count instead of dropping to 0.
  writeSession(home.root, ID_A, [
    makeNoCallsTurn("t1", { "grok-4.7": { ...withoutCalls(100, 10), cachedReadTokens: 50 } }, 1),
    makeNoCallsTurn("usage:t1", { "grok-4.7": withoutCalls(20, 2) }, 1),
    makeNoCallsTurn("t2", { "grok-4.7": withoutCalls(50, 5) }, 2),
  ]);
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "conversation_count"), 2);
});

test("a half-written usage.json or meta.json is retried without losing the cursor", async () => {
  const home = makeHome();
  const cursors = {};
  const turns = [turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) })];
  const file = writeSession(home.root, ID_A, turns);
  await sync(home, cursors);
  fs.writeFileSync(file, '{"turns":[{"turnId":"t1"');
  assert.equal((await sync(home, cursors)).eventsAggregated, 0);
  writeSession(home.root, ID_A, turns, { meta: "{" });
  assert.equal((await sync(home, cursors)).eventsAggregated, 0);
  turns.push(turn("t2", "2026-12-22T05:12:00Z", { "grok-4.7": usage(5, 5) }, 2));
  writeSession(home.root, ID_A, turns);
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 120);
});

test("a fork is billed only for its own turns", async () => {
  const home = makeHome();
  const cursors = {};
  const parentTurn = turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) });
  writeSession(home.root, ID_B, [parentTurn]);
  // Inherited turn under a new id: excluded by the fork's creation time.
  writeSession(home.root, ID_A, [
    { ...parentTurn, turnId: "copied" },
    turn("t2", "2026-12-22T05:20:00Z", { "grok-4.7": usage(7, 3) }, 2),
  ], { createdAtMs: Date.parse("2026-12-22T05:15:00Z") });
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 120);

  // Same turn id, creation time also copied: the first session keeps it, even
  // after that session is deleted and later restored.
  const forkId = "33333333-3333-4333-8333-333333333333";
  writeSession(home.root, forkId, [parentTurn]);
  await sync(home, cursors);
  fs.rmSync(path.join(home.root, "agent-host", "sessions", ID_B), { recursive: true });
  await sync(home, cursors);
  writeSession(home.root, ID_B, [parentTurn]);
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 120);
});

test("a 1.x session continued in 2.x does not repeat its old turns", async () => {
  const home = makeHome();
  const cursors = {};
  const old = turn("t1", "2026-12-20T05:10:00Z", { "grok-4.7": usage(100, 10) });
  writeLegacySession(home.root, ID_A, [old]);
  await sync(home, cursors);
  writeSession(home.root, ID_A, [
    { ...old, endedAt: "2026-12-20T05:10:02Z" },
    turn("t2", "2026-12-22T05:20:00Z", { "grok-4.7": usage(7, 3) }, 2),
  ], { createdAtMs: Date.parse("2026-12-20T05:00:00Z") });
  await sync(home, cursors);
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 120);
  assert.equal(cursors.grok.sessionSnapshots[ID_A].totalTokens, 110);
  assert.equal(cursors.grok.sessionSnapshots[`agent-host:${ID_A}`].totalTokens, 10);
});

test("2.x usage syncs while a v5 cursor waits for 1.x logs that are gone", async () => {
  const home = makeHome();
  const oldRow = {
    source: "grok", model: "grok-4.7", hour_start: "2026-11-20T05:00:00.000Z",
    input_tokens: 900, output_tokens: 100, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: 1000, conversation_count: 1,
  };
  fs.writeFileSync(home.queuePath, `${JSON.stringify(oldRow)}\n`);
  const { source, model, hour_start, ...totals } = oldRow;
  const cursors = {
    hourly: { version: 3, buckets: { [`${source}|${model}|${hour_start}`]: { totals, queuedKey: null } }, groupQueued: {} },
    grok: { version: 5, sessionSnapshots: { gone: { totalTokens: 1000, source: "turn_usage", model } }, updateOffsets: { "/gone/updates.jsonl": { size: 10 } } },
  };
  const turns = [turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) })];
  writeSession(home.root, ID_A, turns);
  const first = await sync(home, cursors);
  assert.equal(first.historicalRebuildDeferred, true);
  assert.equal(first.eventsAggregated, 1);
  turns.push(turn("t2", "2026-12-22T05:12:00Z", { "grok-4.7": usage(5, 5) }, 2));
  writeSession(home.root, ID_A, turns);
  assert.equal((await sync(home, cursors)).eventsAggregated, 1);
  assert.equal((await sync(home, cursors)).eventsAggregated, 0);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 1120);
  assert.equal(cursors.grok.version, 5);
});

test("a full v5 to v6 rebuild counts both formats exactly once", async () => {
  const home = makeHome();
  const cursors = {};
  writeLegacySession(home.root, ID_B, [turn("t0", "2026-12-20T05:10:00Z", { "grok-4.7": usage(200, 20) })]);
  writeSession(home.root, ID_A, [turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) })]);
  await sync(home, cursors);
  cursors.grok.version = 5;
  const rebuilt = await sync(home, cursors);
  assert.equal(rebuilt.historicalRebuildDeferred, undefined);
  assert.equal(cursors.grok.version, 6);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 330);
  assert.equal((await sync(home, cursors)).eventsAggregated, 0);
});

test("a reported cost that arrives late never charges tokens twice", async () => {
  const home = makeHome();
  const cursors = {};
  const end = "2026-12-22T05:10:00Z";
  const reported = (input, output, usd) => usage(input, output, { costUsdTicks: usd * 1e10 });
  writeSession(home.root, ID_A, [
    turn("t1", end, { "grok-4.7": reported(100, 10, 1) }),
    turn("t2", "2026-12-22T05:40:00Z", { "grok-4.7": usage(100, 10) }, 2),
  ]);
  await sync(home, cursors);
  writeSession(home.root, ID_A, [
    turn("t1", end, { "grok-4.7": reported(200, 20, 3) }),
    turn("t2", "2026-12-22T05:40:00Z", { "grok-4.7": reported(200, 20, 3) }, 2),
  ]);
  await sync(home, cursors);
  const [first, second] = latestRows(home.queuePath);
  assert.equal(first.total_cost_usd, 3);
  assert.equal(second.total_cost_usd, 3, "the reported cost replaces all previous estimates");
  assert.equal(second.cost_coverage.missing_events, 0);
  assert.equal(second.cost_coverage.reported_events, 1);
  assert.equal(second.total_tokens, 220);
});

test("same total: correct cache, reasoning, late price and then model/time without erasing neighbors", async () => {
  const home = makeHome();
  const cursors = {};
  const end = "2026-12-22T05:10:00Z";
  const neighbor = turn("neighbor", end, { "grok-4.7": usage(10, 2) });
  writeSession(home.root, ID_A, [neighbor, turn("t", end, { "grok-4.7": usage(100, 20) })]);
  await sync(home, cursors);
  const corrected = usage(100, 20, { cachedReadTokens: 75, reasoningTokens: 5, costUsdTicks: 1230000000 });
  writeSession(home.root, ID_A, [turn("t", end, { "grok-4.7": corrected })]);
  await sync(home, cursors);
  const [row] = latestRows(home.queuePath);
  assert.deepEqual([row.input_tokens, row.cached_input_tokens, row.output_tokens, row.reasoning_output_tokens,
    row.total_tokens, row.total_cost_usd, row.conversation_count], [35, 75, 17, 5, 132, 0.123, 2]);
  assert.equal(row.cost_coverage.unreported_tokens.input_tokens, 10);
  assert.equal(row.cost_coverage.missing_events, 1);
  assert.equal(cursors.grok.sessionSnapshots[`agent-host:${ID_A}`].messageCount, 2);
  writeSession(home.root, ID_A, [turn("t", "2026-12-22T06:10:00Z", { "composer-2.5": corrected })]);
  await sync(home, cursors);
  const rows = latestRows(home.queuePath);
  assert.deepEqual(rows.map((r) => [r.model, r.total_tokens, r.total_cost_usd, r.conversation_count]),
    [["grok-4.7", 12, 0, 1], ["composer-2.5", 120, 0.123, 1]]);
  assert.equal((await sync(home, cursors)).bucketsQueued, 0);
  assert.equal(await repairGrokQueueFromSessionSnapshots({ cursors, queuePath: home.queuePath }), false);
  assert.deepEqual(latestRows(home.queuePath), rows);
});

test("a short new turn immediately after a 1.x session and a later passive refresh are both safe", async () => {
  const home = makeHome();
  const cursors = {};
  const old = turn("old", "2026-12-22T05:10:00Z", { "grok-4.7": usage(30, 10) });
  writeLegacySession(home.root, ID_A, [old]);
  writeSession(home.root, ID_A, [
    { ...old, endedAt: "2026-12-22T05:10:02Z" },
    turn("new", "2026-12-22T05:10:04Z", { "grok-4.7": usage(5, 5) }),
  ]);
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 50);
  assert.equal((await sync(home, cursors)).bucketsQueued, 0);
});

test("2.x usage is attributed to the project in meta.json", async () => {
  const home = makeHome();
  const repo = path.join(home.root, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n');
  writeSession(home.root, ID_A, [turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) })], { cwd: repo });
  const projectQueuePath = path.join(home.root, "project.queue.jsonl");
  const extra = {
    projectQueuePath,
    publicRepoResolver: async ({ projectRef }) => ({ status: "public_verified", projectKey: "acme/widget", projectRef }),
  };
  const cursors = {};
  await sync(home, cursors, extra);
  assert.equal((await sync(home, cursors, extra)).projectBucketsQueued, 0);
  const rows = fs.readFileSync(projectQueuePath, "utf8").split("\n").filter(Boolean).map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].project_key, "acme/widget");
  assert.equal(rows[0].total_tokens, 110);
  writeSession(home.root, ID_A, [turn("t1", "2026-12-22T05:10:00Z", {
    "grok-4.7": usage(100, 10, { cachedReadTokens: 75, costUsdTicks: 1230000000 }),
  })], { cwd: repo });
  await sync(home, cursors, extra);
  const [updated] = latestRows(projectQueuePath);
  assert.deepEqual([updated.input_tokens, updated.cached_input_tokens, updated.total_tokens], [25, 75, 110]);
  assert.equal((await sync(home, cursors, extra)).projectBucketsQueued, 0);
});

test("a fork missing meta.json does not hijack turn ownership from an older session", async () => {
  const home = makeHome();
  const cursors = {};
  const sharedTurn = turn("shared-turn", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) });
  // Older parent session has a valid createdAtMs and a higher UUID (ID_B).
  writeSession(home.root, ID_B, [sharedTurn], { createdAtMs: CREATED });
  // Newer fork has a lexicographically smaller UUID (ID_A) and is missing meta.json.
  const forkPath = writeSession(home.root, ID_A, [sharedTurn]);
  fs.unlinkSync(path.join(path.dirname(forkPath), "meta.json"));

  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 110);
  // Ownership must remain on ID_B (which had createdAtMs), not be hijacked by the meta-less fork ID_A.
  assert.equal(cursors.grok.sessionSnapshots[`agent-host:${ID_B}`]?.totalTokens, 110);
  assert.equal(cursors.grok.sessionSnapshots[`agent-host:${ID_A}`]?.totalTokens ?? 0, 0);
});

test("an empty or corrupt child usage.json does not cause the parent to drop its child rollup", async () => {
  const home = makeHome();
  const cursors = {};
  const childId = "44444444-4444-4444-8444-444444444444";
  writeSession(home.root, ID_A, [
    turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) }),
    turn(`usage:${childId}:1:roll`, "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2) }, 2),
  ]);
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132);

  // Child directory exists with an empty/corrupt usage.json (no billed turns).
  const childDir = path.join(home.root, "agent-host", "sessions", childId);
  fs.mkdirSync(childDir, { recursive: true });
  fs.writeFileSync(path.join(childDir, "usage.json"), JSON.stringify({ sessionId: childId, turns: [] }));
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132, "empty child file must not retract parent rollup");

  fs.writeFileSync(path.join(childDir, "usage.json"), "{corrupt");
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132, "corrupt child file must not retract parent rollup");

  // Non-empty modelUsage with only zero-token placeholders is not countable yet.
  fs.writeFileSync(path.join(childDir, "usage.json"), JSON.stringify({
    sessionId: childId,
    turns: [{
      turnNumber: 1,
      turnId: "child-zero",
      endedAt: "2026-12-22T05:11:00Z",
      primaryModelId: "grok-4.7",
      totalTokens: 0,
      modelUsage: { "grok-4.7": { inputTokens: 0, outputTokens: 0, totalTokens: 0 } },
    }],
  }));
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132, "zero-token child placeholder must not retract parent rollup");
});

test("agent-host session snapshot decreases after child-rollup retraction so later turns stay accurate", async () => {
  const home = makeHome();
  const cursors = {};
  const childId = "44444444-4444-4444-8444-444444444444";
  const parentTurns = [
    turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) }),
    turn(`usage:${childId}:1:roll`, "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2) }, 2),
  ];
  writeSession(home.root, ID_A, parentTurns);
  await sync(home, cursors);
  assert.equal(cursors.grok.sessionSnapshots[`agent-host:${ID_A}`].totalTokens, 132);

  // Child takes over the 22-token rollup -> parent snapshot must decrease to 110.
  writeSession(home.root, childId, [
    turn("child-turn", "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2) }),
  ], { createdAtMs: Date.parse("2026-12-22T05:10:30Z") });
  await sync(home, cursors);
  assert.equal(cursors.grok.sessionSnapshots[`agent-host:${ID_A}`].totalTokens, 110);

  // A later 10-token turn on the parent should store 120, not 142.
  parentTurns.push(turn("t3", "2026-12-22T05:15:00Z", { "grok-4.7": usage(8, 2) }, 3));
  writeSession(home.root, ID_A, parentTurns);
  await sync(home, cursors);
  assert.equal(cursors.grok.sessionSnapshots[`agent-host:${ID_A}`].totalTokens, 120);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 142);
});

test("deleted 2.x offsets are retained temporarily and pruned after 90 days", async () => {
  const home = makeHome();
  const cursors = {};
  const file = writeSession(home.root, ID_A, [
    turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) }),
  ]);
  await sync(home, cursors);
  assert.ok(cursors.grok.updateOffsets[file]);

  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  await sync(home, cursors);
  assert.ok(cursors.grok.updateOffsets[file], "recently deleted offset stays for delete+restore protection");
  assert.equal(typeof cursors.grok.updateOffsets[file].missingSince, "string");

  // Simulate > 90 days passing without the file reappearing.
  cursors.grok.updateOffsets[file].missingSince = new Date(Date.now() - 91 * 86_400_000).toISOString();
  await sync(home, cursors);
  assert.equal(cursors.grok.updateOffsets[file], undefined, "expired deleted offset is pruned");
});

test("project queue keeps completed child takeovers active and prunes deleted 2.x offsets after 90 days", async () => {
  const home = makeHome();
  const repo = path.join(home.root, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n');
  const projectQueuePath = path.join(home.root, "project.queue.jsonl");
  const extra = {
    projectQueuePath,
    publicRepoResolver: async ({ projectRef }) => ({ status: "public_verified", projectKey: "acme/widget", projectRef }),
  };
  const cursors = {};
  const childId = "44444444-4444-4444-8444-444444444444";
  writeSession(home.root, ID_A, [
    turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10, { modelCalls: 5 }) }),
    turn(`usage:${childId}:1:roll`, "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2, { modelCalls: 3 }) }, 2),
  ], { cwd: repo });
  const childFile = writeSession(home.root, childId, [
    turn("child-turn", "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2, { modelCalls: 3 }) }),
  ], { createdAtMs: Date.parse("2026-12-22T05:10:30Z"), cwd: repo });

  await sync(home, cursors, extra);
  const projectTotal = () => sum(
    Object.values(cursors.projectHourly.buckets).map((b) => b.totals),
    "total_tokens",
  );
  assert.equal(projectTotal(), 132);

  // Child file transiently becomes empty/zero-token -> project queue must not double-count parent rollup.
  fs.writeFileSync(childFile, JSON.stringify({ sessionId: childId, turns: [] }));
  await sync(home, cursors, extra);
  assert.equal(projectTotal(), 132);

  // Deleting the child session retains its project offset with missingSince and prunes after 90 days.
  fs.rmSync(path.dirname(childFile), { recursive: true, force: true });
  await sync(home, cursors, extra);
  assert.equal(typeof cursors.grok.projectUpdateOffsets[childFile]?.missingSince, "string");
  cursors.grok.projectUpdateOffsets[childFile].missingSince = new Date(Date.now() - 91 * 86_400_000).toISOString();
  await sync(home, cursors, extra);
  assert.equal(cursors.grok.projectUpdateOffsets[childFile], undefined);
  // Even after the child offset is pruned after 90 days, parent replacedChildren keeps rollup suppressed.
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132);
  assert.equal(projectTotal(), 132);
});

test("failed queue writes leave persisted bucket states untouched so retries do not double-count", async () => {
  const home = makeHome();
  const repo = path.join(home.root, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n');
  const projectQueuePath = path.join(home.root, "project.queue.jsonl");
  const extra = {
    projectQueuePath,
    publicRepoResolver: async ({ projectRef }) => ({ status: "public_verified", projectKey: "acme/widget", projectRef }),
  };
  const cursors = {};
  const end = "2026-12-22T05:10:00Z";
  writeSession(home.root, ID_A, [
    turn("neighbor", end, { "grok-4.7": usage(8, 2) }),
    turn("t1", end, { "grok-4.7": usage(90, 10) }, 2),
  ], { cwd: repo });
  await sync(home, cursors, extra);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 110);

  // Grow t1 from 100 -> 200, then force global queue append to fail with EISDIR.
  writeSession(home.root, ID_A, [
    turn("neighbor", end, { "grok-4.7": usage(8, 2) }),
    turn("t1", end, { "grok-4.7": usage(180, 20) }, 2),
  ], { cwd: repo });
  const savedQueue = fs.readFileSync(home.queuePath, "utf8");
  fs.unlinkSync(home.queuePath);
  fs.mkdirSync(home.queuePath);
  await assert.rejects(() => sync(home, cursors, extra));
  // Repair global queue path and break project queue path.
  fs.rmdirSync(home.queuePath);
  fs.writeFileSync(home.queuePath, savedQueue);
  const savedProjectQueue = fs.readFileSync(projectQueuePath, "utf8");
  fs.unlinkSync(projectQueuePath);
  fs.mkdirSync(projectQueuePath);
  await assert.rejects(() => sync(home, cursors, extra));

  // Repair project queue path and retry: both global and project must converge to 210 (never 310).
  fs.rmdirSync(projectQueuePath);
  fs.writeFileSync(projectQueuePath, savedProjectQueue);
  await sync(home, cursors, extra);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 210);
  const projectTotal = sum(Object.values(cursors.projectHourly.buckets).map((b) => b.totals), "total_tokens");
  assert.equal(projectTotal, 210);
});

test("partial child model split failing admission does not retract the parent rollup", async () => {
  const home = makeHome();
  const cursors = {};
  const childId = "44444444-4444-4444-8444-444444444444";
  writeSession(home.root, ID_A, [
    turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) }),
    turn(`usage:${childId}:1:roll`, "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2) }, 2),
  ]);
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132);

  // Child turn reports totalTokens: 22 but modelUsage only sums to 10 (fails admission).
  const childDir = path.join(home.root, "agent-host", "sessions", childId);
  fs.mkdirSync(childDir, { recursive: true });
  fs.writeFileSync(path.join(childDir, "usage.json"), JSON.stringify({
    sessionId: childId,
    updatedAt: "2026-12-22T05:11:00Z",
    turns: [{
      turnNumber: 1,
      turnId: "child-partial",
      endedAt: "2026-12-22T05:11:00Z",
      primaryModelId: "grok-4.7",
      totalTokens: 22,
      modelUsage: { "grok-4.7": usage(8, 2) },
    }],
  }));
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132, "inadmissible partial child must not retract parent rollup");
  assert.equal((await sync(home, cursors)).bucketsQueued, 0);
});

test("merged model aliases preserve partial reported cost and unreported token subset", async () => {
  const home = makeHome();
  const cursors = {};
  const end = "2026-12-22T05:10:00Z";
  // Two raw model aliases that normalize to the same canonical model id, one priced and one unpriced
  // (with no top-level costUsdTicks to allocate to the unpriced alias).
  const partialAliasTurn = turn("t1", end, {
    "grok-4.5-build": usage(90, 10, { costUsdTicks: 1e10 }),
    "grok-4-5-build": usage(90, 10),
  });
  delete partialAliasTurn.costUsdTicks;
  writeSession(home.root, ID_A, [partialAliasTurn]);
  await sync(home, cursors);
  let [row] = latestRows(home.queuePath);
  assert.equal(row.model, "grok-4.5-build");
  assert.equal(row.total_tokens, 200);
  assert.equal(row.total_cost_usd, 1);
  assert.equal(row.cost_coverage.reported_events, 1);
  assert.equal(row.cost_coverage.missing_events, 1);
  assert.equal(row.cost_coverage.unreported_tokens.input_tokens, 90);
  assert.equal(row.cost_coverage.unreported_tokens.output_tokens, 10);
  // Consecutive sync must be a no-op (packed coverage compares equal).
  assert.equal((await sync(home, cursors)).bucketsQueued, 0);

  // When the second alias later receives reported cost, retraction removes the old mixed subset cleanly.
  writeSession(home.root, ID_A, [
    turn("t1", end, {
      "grok-4.5-build": usage(90, 10, { costUsdTicks: 1e10 }),
      "grok-4-5-build": usage(90, 10, { costUsdTicks: 2e10 }),
    }),
  ]);
  await sync(home, cursors);
  [row] = latestRows(home.queuePath);
  assert.equal(row.total_tokens, 200);
  assert.equal(row.total_cost_usd, 3);
  assert.equal(row.cost_coverage.reported_events, 2);
  assert.equal(row.cost_coverage.missing_events, 0);
  assert.equal(row.cost_coverage.unreported_tokens.input_tokens, 0);
});

test("existing v6 legacy cursor without lastTurnId backfills it from updates.jsonl during 2.x handoff", async () => {
  const home = makeHome();
  const cursors = {};
  const old = turn("t1", "2026-12-20T05:10:00Z", { "grok-4.7": usage(100, 10) });
  writeLegacySession(home.root, ID_A, [old]);
  await sync(home, cursors);
  // Simulate an existing v6 cursor created before lastTurnId was persisted (updates.jsonl already at EOF).
  delete cursors.grok.sessionSnapshots[ID_A].lastTurnId;
  assert.equal(cursors.grok.version, 6);

  writeSession(home.root, ID_A, [
    { ...old, endedAt: "2026-12-20T05:10:02Z" },
    turn("t2", "2026-12-20T05:10:04Z", { "grok-4.7": usage(7, 3) }, 2),
  ], { createdAtMs: Date.parse("2026-12-20T05:00:00Z") });
  await sync(home, cursors);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 120, "migrated turn excluded via backfilled lastTurnId while nearby new turn counts");
  assert.equal((await sync(home, cursors)).bucketsQueued, 0);
});

test("project queue keeps parent rollup when child session has no project cwd and takes over once attributed", async () => {
  const home = makeHome();
  const repo = path.join(home.root, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n');
  const projectQueuePath = path.join(home.root, "project.queue.jsonl");
  const extra = {
    projectQueuePath,
    publicRepoResolver: async ({ projectRef }) => ({ status: "public_verified", projectKey: "acme/widget", projectRef }),
  };
  const cursors = {};
  const childId = "44444444-4444-4444-8444-444444444444";
  writeSession(home.root, ID_A, [
    turn("t1", "2026-12-22T05:10:00Z", { "grok-4.7": usage(100, 10) }),
    turn(`usage:${childId}:1:roll`, "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2) }, 2),
  ], { cwd: repo });
  // Child has no workspacePaths (no project attribution).
  writeSession(home.root, childId, [
    turn("child-turn", "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2) }),
  ], {
    createdAtMs: Date.parse("2026-12-22T05:10:30Z"),
    meta: JSON.stringify({ schemaVersion: 1, sessionId: childId, createdAtMs: Date.parse("2026-12-22T05:10:30Z"), workspacePaths: [] }),
  });

  await sync(home, cursors, extra);
  const projectTotal = () => sum(Object.values(cursors.projectHourly.buckets).map((b) => b.totals), "total_tokens");
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132, "global usage stays 132");
  assert.equal(projectTotal(), 132, "project queue retains parent rollup while child lacks project attribution");

  // Once child gains the repo cwd, project takeover preserves 132 cleanly.
  writeSession(home.root, childId, [
    turn("child-turn", "2026-12-22T05:11:00Z", { "grok-4.7": usage(20, 2) }),
  ], { createdAtMs: Date.parse("2026-12-22T05:10:30Z"), cwd: repo });
  await sync(home, cursors, extra);
  assert.equal(sum(latestRows(home.queuePath), "total_tokens"), 132);
  assert.equal(projectTotal(), 132);
  assert.equal((await sync(home, cursors, extra)).projectBucketsQueued, 0);
});
