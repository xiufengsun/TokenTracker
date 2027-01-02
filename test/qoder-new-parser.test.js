"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { runSql } = require("./helpers/sqlite-write");
const { resolveQoderCnMainDbPath, readQoderCnTurnTotals } = require("../src/lib/qoder-cn-turns");

const {
  parseQoderNewIncremental,
  resolveQoderProjectsDir,
  resolveQoderCnProjectsDir,
  listQoderNewSessionFiles,
} = require("../src/lib/rollout");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-qoder-new-"));
}

function tempQueue() {
  const dir = tempDir();
  return {
    dir,
    queuePath: path.join(dir, "queue.jsonl"),
  };
}

function queueRows(queuePath) {
  if (!fs.existsSync(queuePath)) return [];
  return fs.readFileSync(queuePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writeJsonl(filePath, records) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

test("parseQoderNewIncremental aggregates and second sync is no-op", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessionFile = path.join(tmp, "proj", "sess1.jsonl");
  const baseRecord = (credits, ts, msgId) => ({
    type: "assistant",
    timestamp: ts,
    uuid: msgId,
    sessionId: "sess-1",
    cwd: "/tmp/proj",
    message: {
      id: msgId,
      role: "assistant",
      model: "qmodel_38max",
      content: [{ type: "tool_use", name: "Read" }],
      usage: { credits, billable: true, input_tokens: 0, output_tokens: 0 },
    },
  });
  writeJsonl(sessionFile, [
    baseRecord(1.5, "2026-08-30T11:00:00.000Z", "m1"),
    baseRecord(2.0, "2026-08-30T11:15:00.000Z", "m2"),
  ]);
  const cursors = {};
  const first = await parseQoderNewIncremental({
    sessionFiles: [sessionFile],
    cursors,
    queuePath,
    sourceKey: "qoder",
    cursorKey: "qoderNew",
  });
  assert.equal(first.messagesProcessed, 2);
  assert.equal(first.eventsAggregated, 2);
  assert.ok(first.bucketsQueued >= 1);
  const before = fs.readFileSync(queuePath, "utf8");
  const second = await parseQoderNewIncremental({
    sessionFiles: [sessionFile],
    cursors,
    queuePath,
    sourceKey: "qoder",
    cursorKey: "qoderNew",
  });
  assert.equal(second.eventsAggregated, 0);
  assert.equal(second.bucketsQueued, 0);
  assert.equal(fs.readFileSync(queuePath, "utf8"), before);
});

test("parseQoderNewIncremental keeps distinct keys for no-id records in same file", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessionFile = path.join(tmp, "sess.jsonl");
  // No message.id nor uuid, same sessionId — fallback must use line index
  const rec = (ts) => ({
    type: "assistant",
    timestamp: ts,
    sessionId: "sess-x",
    cwd: "/tmp/proj",
    message: {
      role: "assistant",
      model: "qmodel_38max",
      content: [{ type: "tool_use", name: "Bash" }],
      usage: { credits: 1.0, billable: true },
    },
  });
  writeJsonl(sessionFile, [
    rec("2026-08-30T11:00:00.000Z"),
    rec("2026-08-30T11:05:00.000Z"),
    rec("2026-08-30T11:10:00.000Z"),
  ]);
  const cursors = {};
  const res = await parseQoderNewIncremental({
    sessionFiles: [sessionFile],
    cursors,
    queuePath,
    sourceKey: "qoder",
    cursorKey: "qoderNew",
  });
  // All three should be counted distinct, not collapsed to 1
  assert.equal(res.messagesProcessed, 3);
  assert.equal(res.eventsAggregated, 3);
  const keys = Object.keys(cursors.qoderNew.messages);
  assert.equal(keys.length, 3);
  // Keys must be distinct
  assert.equal(new Set(keys).size, 3);
});

test("parseQoderNewIncremental corrects precise token change (subtract-on-change)", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessionFile = path.join(tmp, "sess.jsonl");
  const mk = (input, output) => ({
    type: "assistant",
    timestamp: "2026-08-30T11:00:00.000Z",
    uuid: "u1",
    sessionId: "sess-1",
    cwd: "/tmp/proj",
    message: {
      id: "m1",
      role: "assistant",
      model: "qmodel_38max",
      content: [{ type: "tool_use", name: "Read" }],
      usage: { input_tokens: input, output_tokens: output, credits: 1.0, billable: true },
    },
  });
  writeJsonl(sessionFile, [mk(100, 50)]);
  const cursors = {};
  await parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  const firstRows = queueRows(queuePath).filter((r) => r.source === "qoder");
  assert.equal(firstRows.at(-1).total_tokens, 150);
  // Correct tokens upward: 100 -> 200 input
  writeJsonl(sessionFile, [mk(200, 50)]);
  const second = await parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.ok(second.eventsAggregated >= 1);
  assert.ok(second.bucketsQueued >= 1);
  const latest = queueRows(queuePath).filter((r) => r.source === "qoder").at(-1);
  // Exact-value assertion pinning the subtract-on-change invariant: the stale
  // 150-token contribution is subtracted before the corrected 250 is added,
  // so the bucket reads exactly 250 (not 400 from double-counting).
  assert.equal(latest.total_tokens, 250);
  assert.equal(latest.input_tokens, 200);
  assert.equal(latest.output_tokens, 50);
  assert.equal(latest.conversation_count, 1);
  assert.equal(latest.usage_precision, undefined);
});

test("parseQoderNewIncremental counts credit-only usage as conversation without token delta", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessionFile = path.join(tmp, "sess.jsonl");
  // Credit-billed SDK record with no authoritative token fields: tokens must
  // stay unsupported (no fabricated estimate), but the billable message still
  // counts as conversation activity.
  writeJsonl(sessionFile, [{
    type: "assistant",
    timestamp: "2026-08-30T11:00:00.000Z",
    uuid: "u1",
    sessionId: "sess-credit",
    cwd: "/tmp/proj",
    message: {
      id: "m1",
      role: "assistant",
      model: "qmodel_38max",
      content: [{ type: "tool_use", name: "Read" }],
      usage: { credits: 2.5, billable: true, input_tokens: 0, output_tokens: 0 },
    },
  }]);
  const cursors = {};
  const res = await parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(res.messagesProcessed, 1);
  assert.equal(res.eventsAggregated, 1);
  const row = queueRows(queuePath).find((r) => r.source === "qoder");
  assert.ok(row, "billable credit-only message should still enqueue a conversation row");
  assert.equal(row.total_tokens, 0);
  assert.equal(row.input_tokens, 0);
  assert.equal(row.output_tokens, 0);
  assert.equal(row.conversation_count, 1);
  assert.equal(row.usage_precision, undefined);
});

test("parseQoderNewIncremental migrates legacy jsonl: cursor keys without double count", async (t) => {
  const tmp = tempDir();
  const learn = tempQueue();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(learn.dir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessionFile = path.join(tmp, "sess.jsonl");
  writeJsonl(sessionFile, [{
    type: "assistant",
    timestamp: "2026-08-30T11:00:00.000Z",
    uuid: "u1",
    sessionId: "sess-1",
    cwd: "/tmp/proj",
    message: {
      id: "m1",
      role: "assistant",
      model: "qmodel_38max",
      content: [{ type: "tool_use", name: "Read" }],
      usage: { input_tokens: 100, output_tokens: 50, credits: 1.0, billable: true },
    },
  }]);
  // Learn the canonical stored shape with a clean run, then seed it under the
  // legacy "qoder" cursor the way pre-#549 installs persisted JSONL keys.
  const learned = {};
  await parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors: learned, queuePath: learn.queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  const learnedEntry = learned.qoderNew.messages["jsonl:sess-1|m1"];
  assert.ok(learnedEntry, "learning run should store the jsonl key");
  const seeded = {
    qoder: {
      messages: {
        "jsonl:sess-1|m1": JSON.parse(JSON.stringify(learnedEntry)),
        "row:legacydb|42": {
          totals: { input_tokens: 7, total_tokens: 7, conversation_count: 1 },
          bucketStart: "2026-08-30T11:00:00.000Z",
          model: "qoder-agent",
        },
      },
      updatedAt: new Date().toISOString(),
    },
  };
  const res = await parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors: seeded, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  // jsonl: key moved to the isolated namespace; legacy row: key preserved.
  assert.ok(!seeded.qoder.messages["jsonl:sess-1|m1"], "jsonl key should leave the legacy cursor");
  assert.ok(seeded.qoder.messages["row:legacydb|42"], "legacy row key should stay");
  assert.ok(seeded.qoderNew.messages["jsonl:sess-1|m1"], "jsonl key should land in qoderNew");
  // Migrated entry matches the current snapshot, so nothing is re-aggregated.
  assert.equal(res.eventsAggregated, 0);
  assert.equal(res.bucketsQueued, 0);
});

test("resolveQoderProjectsDir windows case-insensitive guard", () => {
  const intl = resolveQoderProjectsDir({ home: "C:\\Users\\x", env: { QODER_PROJECTS_DIR: "C:\\Users\\x\\.qoder\\projects" }, platform: "win32", deps: { existsSync: () => true, discoverWslHome: () => null } });
  const cn = resolveQoderCnProjectsDir({ home: "C:\\Users\\x", env: { QODER_CN_PROJECTS_DIR: "c:\\users\\x\\.qoder\\projects" }, platform: "win32", deps: { existsSync: () => true, discoverWslHome: () => null } });
  // Direct guard logic from sync.js uses path.normalize + win32 lower-case
  const winKey = (p) => path.win32.normalize(p).toLowerCase();
  assert.equal(winKey(intl), winKey(cn));
  // Raw strings differ in case
  assert.notEqual(intl, cn);
});

test("resolveQoderCnProjectsDir defaults to ~/.qoder-cn/projects, not the international dir", () => {
  // The new CN app (com.qodercn.app.stable) writes ~/.qoder-cn/projects — a
  // sibling of ~/.qoder, never a shared directory. Defaulting CN onto
  // ~/.qoder/projects made the "CN diverges from international" guards in
  // sync.js/status.js always false, so CN JSONL was silently never parsed.
  const cn = resolveQoderCnProjectsDir({ home: "/Users/test", env: {}, platform: "darwin" });
  const intl = resolveQoderProjectsDir({ home: "/Users/test", env: {}, platform: "darwin" });
  assert.equal(cn, path.join("/Users/test", ".qoder-cn", "projects"));
  assert.equal(intl, path.join("/Users/test", ".qoder", "projects"));
  // The sync.js/status.js divergence guard depends on the defaults differing.
  assert.notEqual(path.normalize(cn), path.normalize(intl));
});

test("resolveQoderCnProjectsDir honors QODER_CN_PROJECTS_DIR and ignores QODER/QODER_PROJECTS_DIR", () => {
  // QODER_HOME / QODER_PROJECTS_DIR belong to the international install and
  // must never redirect the CN resolver onto it (that would double-count the
  // same JSONL under both sources).
  assert.equal(
    resolveQoderCnProjectsDir({
      home: "/Users/test",
      env: { QODER_HOME: "/intl-home", QODER_PROJECTS_DIR: "/intl-projects" },
      platform: "darwin",
    }),
    path.join("/Users/test", ".qoder-cn", "projects"),
  );
  assert.equal(
    resolveQoderCnProjectsDir({
      home: "/Users/test",
      env: { QODER_CN_PROJECTS_DIR: "/cn-sessions/projects" },
      platform: "darwin",
    }),
    path.resolve("/cn-sessions/projects"),
  );
});

test("parseQoderNewIncremental tracks new Qoder CN usage with BYOK model ids and streamed duplicates", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // Real CN record shape (com.qodercn.app.stable, app 0.1.8 / agent 1.1.44):
  // Anthropic-style precise usage on the main transcript and on subagent
  // transcripts, BYOK model ids embedding an install-local provider UUID,
  // streamed rewrites of the same message id (usage identical), and 'auto'
  // streaming rows without usage.
  const usage = (input, cacheRead, cacheCreation, output) => ({
    input_tokens: input,
    cache_creation_input_tokens: cacheCreation,
    cache_read_input_tokens: cacheRead,
    output_tokens: output,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: "standard",
    request_id: "b93bd9a7-760f-4838-9641-13762bf33ae4",
  });
  const rec = (msgId, model, u, ts) => ({
    type: "assistant",
    timestamp: ts,
    uuid: `row-${msgId}`,
    sessionId: "cn-sess-1",
    cwd: "/Users/test/proj",
    message: { id: msgId, role: "assistant", model, content: [{ type: "text", text: "ok" }], usage: u },
  });
  const byokModel = "qoder-custom-e60342d2-d1f7-4203-8fe4-7d0d29bbfaee/glm-5.3-flash";
  const mainFile = path.join(tmp, "proj-slug", "cn-sess-1.jsonl");
  writeJsonl(mainFile, [
    rec("m1", byokModel, usage(27_566, 4_928, 0, 1_963), "2026-09-06T02:03:35.000Z"),
    // Streamed rewrite of the same message id: must not double count.
    rec("m1", byokModel, usage(27_566, 4_928, 0, 1_963), "2026-09-06T02:03:36.000Z"),
    rec("m2", byokModel, usage(30_000, 1_000, 200, 400), "2026-09-06T02:10:00.000Z"),
    // Streaming 'auto' rows carry no usage — skipped entirely.
    rec("m3", "auto", null, "2026-09-06T02:11:00.000Z"),
  ]);
  const subagentFile = path.join(tmp, "proj-slug", "cn-sess-1", "subagents", "agent-aExplore-1.jsonl");
  writeJsonl(subagentFile, [
    rec("sub-1", byokModel, usage(11_347, 0, 0, 108), "2026-09-06T02:05:00.000Z"),
  ]);
  const cursors = {};
  const first = await parseQoderNewIncremental({
    sessionFiles: [mainFile, subagentFile],
    cursors,
    queuePath,
    sourceKey: "qoder-cn",
    cursorKey: "qoderCnNew",
  });
  assert.equal(first.messagesProcessed, 3, "three distinct message ids (m1, m2, sub-1)");
  assert.equal(first.eventsAggregated, 3);
  assert.ok(first.bucketsQueued >= 1);

  const cnRows = queueRows(queuePath).filter((row) => row.source === "qoder-cn" && row.model === "glm-5.3-flash");
  assert.equal(cnRows.length, 1, "one half-hour bucket per (model, bucket)");
  assert.equal(
    cnRows[0].input_tokens,
    27_566 + 30_000 + 11_347,
    "input_tokens excludes cache reads (Anthropic semantics)",
  );
  assert.equal(cnRows[0].cached_input_tokens, 4_928 + 1_000 + 0);
  assert.equal(cnRows[0].cache_creation_input_tokens, 200);
  assert.equal(cnRows[0].output_tokens, 1_963 + 400 + 108);
  assert.equal(cnRows[0].total_tokens, 27_566 + 4_928 + 1_963 + 30_000 + 1_200 + 400 + 11_347 + 108);
  assert.equal(cnRows[0].usage_precision, undefined, "precise CN usage must not be marked as a credits estimate");

  // The BYOK UUID must be stripped from bucket keys so model rows don't
  // fragment per install, but the raw id stays in the cursor for reference.
  assert.equal(cursors.qoderCnNew.messages["jsonl:cn-sess-1|m1"]?.model, "glm-5.3-flash");

  // Second sync over the same files is a no-op.
  const before = fs.readFileSync(queuePath, "utf8");
  const second = await parseQoderNewIncremental({
    sessionFiles: [mainFile, subagentFile],
    cursors,
    queuePath,
    sourceKey: "qoder-cn",
    cursorKey: "qoderCnNew",
  });
  assert.equal(second.eventsAggregated, 0);
  assert.equal(second.bucketsQueued, 0);
  assert.equal(fs.readFileSync(queuePath, "utf8"), before);
});


test("parseQoderNewIncremental uses isolated cursor namespace", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessionFile = path.join(tmp, "sess.jsonl");
  writeJsonl(sessionFile, [{
    type: "assistant",
    timestamp: "2026-08-30T11:00:00.000Z",
    uuid: "u1",
    sessionId: "sess-1",
    cwd: "/tmp/proj",
    message: { id: "m1", role: "assistant", model: "qmodel_38max", content: [{ type: "tool_use", name: "Read" }], usage: { credits: 1.0, billable: true } },
  }]);
  const cursors = { qoder: { messages: { legacyKey: { totals: { input_tokens: 1 }, bucketStart: "2026-08-30T11:00:00.000Z", model: "qoder-agent" } }, updatedAt: new Date().toISOString() } };
  await parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  // Legacy cursor untouched, new cursor populated
  assert.ok(cursors.qoder.messages.legacyKey);
  assert.ok(cursors.qoderNew);
  assert.equal(Object.keys(cursors.qoderNew.messages).length, 1);
  assert.equal(cursors.qoderNew.messages["jsonl:sess-1|m1"]?.model, "qmodel_38max");
});

test("parseQoderNewIncremental handles zero credit with only cache-creation tokens (precise, not estimated)", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessionFile = path.join(tmp, "sess.jsonl");
  writeJsonl(sessionFile, [{
    type: "assistant",
    timestamp: "2026-08-30T11:00:00.000Z",
    uuid: "u1",
    sessionId: "sess-cache",
    cwd: "/tmp/proj",
    message: {
      id: "m-cache",
      role: "assistant",
      model: "qmodel_38max",
      content: [{ type: "tool_use", name: "Read" }],
      usage: { credits: 0, billable: true, input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 123, output_tokens: 0 },
    },
  }]);
  const cursors = {};
  const res = await parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(res.messagesProcessed, 1);
  assert.equal(res.eventsAggregated, 1);
  const row = queueRows(queuePath).find((r) => r.source === "qoder");
  assert.equal(row.cache_creation_input_tokens, 123);
  assert.equal(row.total_tokens, 123);
  assert.equal(row.input_tokens, 0);
  // Precise cache-creation should not be marked as credits estimate
  assert.equal(row.usage_precision, undefined);
  assert.equal(row.conversation_count, 1);
});

// ── Admission gate: credits prove the call happened even when billable=false ──
//
// Qoder 0.4.x reports every qfmodel row as {tokens: 0, credits: >0,
// billable:false}. The old gate dropped all of them, which erased the whole
// source from the dashboard. These cases pin the three admission signals and,
// just as importantly, the rows that must STAY dropped.

const qRec = (usage, { ts = "2026-09-10T08:00:00.000Z", id, sessionId = "sess-1" } = {}) => {
  const msgId = id || usage.__id || "m1";
  const { __id, ...cleanUsage } = usage;
  return {
    type: "assistant",
    timestamp: ts,
    uuid: msgId,
    sessionId,
    cwd: "/tmp/proj",
    message: {
      id: msgId,
      role: "assistant",
      model: "qfmodel",
      content: [{ type: "text", text: "ok" }],
      usage: cleanUsage,
    },
  };
};

async function runOne(t, records, { sourceKey = "qoder", cursorKey = "qoderNew", cursors = {} } = {}) {
  const tmp = tempDir();
  t.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const sessionFile = path.join(tmp, "proj", "sess1.jsonl");
  writeJsonl(sessionFile, records);
  const { dir, queuePath } = tempQueue();
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const res = await parseQoderNewIncremental({
    sessionFiles: [sessionFile], cursors, queuePath, sourceKey, cursorKey,
  });
  return { res, queuePath, rows: queueRows(queuePath).filter((r) => r.source === sourceKey), cursors, tmp, sessionFile };
}

// ── Cache-inclusive input (remote-chat route) ──
//
// Qoder CLI 1.1.8x / agent 1.1.79+ copy Chat Completions prompt_tokens into
// input_tokens, so cache reads (and any cache writes) are a subset of it. Those
// records carry context_usage_ratio = input_tokens / context window. Older
// Anthropic-shaped CN/BYOK rows without that field stay disjoint.

const inclusiveRec = (usage, opts) => {
  const rec = qRec(usage, opts);
  rec.version = "1.1.86";
  rec.message.model = "auto";
  return rec;
};

test("cache-inclusive input_tokens are split into non-cached input and cache reads", async (t) => {
  const { rows } = await runOne(t, [inclusiveRec({
    input_tokens: 36301, cache_read_input_tokens: 22016, cache_creation_input_tokens: 0,
    output_tokens: 266, context_usage_ratio: 0.0907525,
  })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].input_tokens, 14285);
  assert.equal(rows[0].cached_input_tokens, 22016);
  assert.equal(rows[0].cache_creation_input_tokens, 0);
  assert.equal(rows[0].output_tokens, 266);
  assert.equal(rows[0].total_tokens, 36567);
  assert.equal(rows[0].billable_total_tokens, 36567);
});

test("cache-inclusive input_tokens also contain cache-creation tokens", async (t) => {
  const { rows } = await runOne(t, [inclusiveRec({
    input_tokens: 10000, cache_read_input_tokens: 6000, cache_creation_input_tokens: 1500,
    output_tokens: 300, context_usage_ratio: 0.025,
  })]);
  assert.equal(rows[0].input_tokens, 2500);
  assert.equal(rows[0].cached_input_tokens, 6000);
  assert.equal(rows[0].cache_creation_input_tokens, 1500);
  assert.equal(rows[0].total_tokens, 10300);
  assert.equal(rows[0].billable_total_tokens, 10300);
});

test("disjoint usage stays unchanged: no context_usage_ratio, or cache exceeding input", async (t) => {
  const byok = qRec({
    input_tokens: 1200, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 50,
    service_tier: "standard",
  }, { id: "byok" });
  byok.message.model = "qoder-custom-e60342d2-d1f7-4203-8fe4-7d0d29bbfaee/glm-5.3-flash";
  const { rows: byokRows } = await runOne(t, [byok]);
  assert.equal(byokRows[0].input_tokens, 1200);
  assert.equal(byokRows[0].cached_input_tokens, 800);
  assert.equal(byokRows[0].cache_creation_input_tokens, 100);
  assert.equal(byokRows[0].total_tokens, 2150);

  const { rows: overRows } = await runOne(t, [inclusiveRec({
    input_tokens: 500, cache_read_input_tokens: 9000, output_tokens: 20, context_usage_ratio: 0.00125,
  })]);
  assert.equal(overRows[0].input_tokens, 500);
  assert.equal(overRows[0].cached_input_tokens, 9000);
  assert.equal(overRows[0].total_tokens, 9520);
});

test("re-sync corrects buckets queued with double-counted cache-inclusive input", async (t) => {
  const usage = {
    input_tokens: 36301, cache_read_input_tokens: 22016, cache_creation_input_tokens: 0,
    output_tokens: 266, context_usage_ratio: 0.0907525,
  };
  const { cursors, queuePath, sessionFile } = await runOne(t, [inclusiveRec(usage)]);
  // Rewrite the cursor and hourly bucket into the state the previous release
  // left behind: raw input kept as ordinary input on top of the cache reads.
  const stale = (totals) => {
    totals.input_tokens = 36301;
    totals.total_tokens = 58583;
    totals.billable_total_tokens = 58583;
  };
  for (const entry of Object.values(cursors.qoderNew.messages)) stale(entry.totals);
  const bucketKeys = Object.keys(cursors.hourly.buckets);
  assert.equal(bucketKeys.length, 1);
  stale(cursors.hourly.buckets[bucketKeys[0]].totals);
  cursors.hourly.buckets[bucketKeys[0]].queuedKey = null;

  const second = await parseQoderNewIncremental({
    sessionFiles: [sessionFile], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  assert.equal(second.bucketsQueued, 1);
  const latest = queueRows(queuePath).filter((r) => r.source === "qoder").at(-1);
  assert.equal(latest.input_tokens, 14285);
  assert.equal(latest.cached_input_tokens, 22016);
  assert.equal(latest.output_tokens, 266);
  assert.equal(latest.total_tokens, 36567);
  assert.equal(latest.billable_total_tokens, 36567);
  assert.equal(latest.conversation_count, 1);
});

test("billable:false with real credits counts as activity, no tokens, no cost", async (t) => {
  const { res, rows } = await runOne(t, [
    qRec({ credits: 0.7290659749999999, original_credits: 0.7290659749999999, billable: false,
      input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
  ]);
  assert.equal(res.messagesProcessed, 1);
  assert.equal(res.eventsAggregated, 1);
  const row = rows.find((r) => r.conversation_count > 0);
  assert.ok(row, "credit-only row must enqueue activity");
  assert.equal(row.total_tokens, 0);
  assert.equal(row.billable_total_tokens, 0);
  assert.equal(row.conversation_count, 1);
  assert.equal(row.total_cost_usd, 0);
  assert.equal(row.usage_precision, undefined, "0 tokens must not be labelled an estimate");
});

test("billable:false with zero credits stays dropped (synthetic / cancelled calls)", async (t) => {
  const { res, rows } = await runOne(t, [
    qRec({ credits: 0, original_credits: 0, billable: false, input_tokens: 0, output_tokens: 0 }),
  ]);
  assert.equal(res.messagesProcessed, 0);
  assert.equal(rows.length, 0);
});

test("gate is a superset of the old behaviour: absent/null/\"true\" billable still count", async (t) => {
  // These three shapes were admitted before the fix (billable !== false). The
  // credits signal may only ADD rows, never remove them.
  const { res, rows } = await runOne(t, [
    qRec({ credits: 0, input_tokens: 0, output_tokens: 0, __id: "a" }),
    qRec({ credits: 0, billable: null, input_tokens: 0, output_tokens: 0, __id: "b" }, { id: "b" }),
    qRec({ credits: 0, billable: "true", input_tokens: 0, output_tokens: 0, __id: "c" }, { id: "c" }),
  ]);
  assert.equal(res.messagesProcessed, 3);
  assert.equal(rows.reduce((s, r) => s + r.conversation_count, 0), 3);
});

test("credits must be a real number: type junk and sub-epsilon noise do not admit", async (t) => {
  const junk = [
    { credits: true }, { credits: "7" }, { credits: [5] }, { credits: {} },
    { credits: 1e999 }, { credits: -5 }, { credits: null }, { credits: 1e-9 },
  ];
  for (const extra of junk) {
    const { res } = await runOne(t, [
      qRec({ billable: false, input_tokens: 0, output_tokens: 0, ...extra }, { id: `junk-${JSON.stringify(extra)}` }),
    ]);
    assert.equal(res.messagesProcessed, 0, `must not admit ${JSON.stringify(extra)}`);
  }
  // 1e-6 is at the floor and must admit.
  const floor = await runOne(t, [qRec({ billable: false, credits: 1e-6, input_tokens: 0, output_tokens: 0, __id: "f" })]);
  assert.equal(floor.res.messagesProcessed, 1);
  // credits:0 with a real original_credits must admit — `??` would take the 0.
  const discounted = await runOne(t, [
    qRec({ billable: false, credits: 0, original_credits: 1.5, input_tokens: 0, output_tokens: 0, __id: "d" }),
  ]);
  assert.equal(discounted.res.messagesProcessed, 1, "max(credits, original_credits) must drive admission");
});

test("a huge numeric timestamp is dropped, not a RangeError that kills the source", async (t) => {
  // Nanosecond epochs pass coerceEpochMs but exceed the ECMAScript TimeClip
  // limit; new Date(ms).toISOString() throws before the bucket helper's own
  // invalid-date guard. One such row must not abort every later sync.
  const { res, rows } = await runOne(t, [
    qRec({ credits: 0.5, billable: false, input_tokens: 0, output_tokens: 0 },
      { id: "ns-epoch", ts: 1_770_000_000_000_000_000 }),
    qRec({ credits: 0.5, billable: false, input_tokens: 0, output_tokens: 0 },
      { id: "good", ts: "2026-09-10T08:00:00.000Z" }),
  ]);
  assert.equal(res.messagesProcessed, 1, "the good row must still be admitted");
  assert.equal(rows.reduce((s, r) => s + r.conversation_count, 0), 1);
});

test("mixed billable true/false in one file both count and keep distinct keys", async (t) => {
  const { res, rows } = await runOne(t, [
    qRec({ credits: 1.0, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "x1", ts: "2026-09-10T08:00:00.000Z" }),
    qRec({ credits: 1.0, billable: true, input_tokens: 0, output_tokens: 0 }, { id: "x2", ts: "2026-09-10T08:05:00.000Z" }),
  ]);
  assert.equal(res.messagesProcessed, 2);
  assert.equal(rows.reduce((s, r) => s + r.conversation_count, 0), 2);
});

test("subagent transcript sharing a sessionId does not clobber or double-count", async (t) => {
  const tmp = tempDir();
  const { queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.dirname(queuePath), { recursive: true, force: true });
  });
  const main = path.join(tmp, "proj", "sess-1.jsonl");
  const sub = path.join(tmp, "proj", "sess-1", "subagents", "agent-1.jsonl");
  const rec = (id) => qRec({ credits: 0.5, billable: false, input_tokens: 0, output_tokens: 0 }, { id, sessionId: "sess-1" });
  writeJsonl(main, [rec("same-id")]);
  writeJsonl(sub, [rec("same-id")]);
  const cursors = {};
  const first = await parseQoderNewIncremental({
    sessionFiles: [main, sub], cursors, queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew",
  });
  // Same sessionId + same message id collapses to one key by design; the point
  // is that it never double counts and the main-transcript copy wins the key
  // regardless of file order — a subagent copy carries conversation_count 0.
  assert.equal(first.messagesProcessed, 1);
  assert.equal(
    cursors.qoderCnNew.messages["jsonl:sess-1|same-id"]?.totals.conversation_count,
    1,
    "main-transcript copy must win the shared key, not the subagent copy",
  );
  // Same outcome when the subagent file is walked first.
  const cursorsReversed = {};
  const reversed = await parseQoderNewIncremental({
    sessionFiles: [sub, main], cursors: cursorsReversed, queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew",
  });
  assert.equal(reversed.messagesProcessed, 1);
  assert.equal(
    cursorsReversed.qoderCnNew.messages["jsonl:sess-1|same-id"]?.totals.conversation_count,
    1,
    "main-transcript copy wins even when the subagent file is walked first",
  );
  const second = await parseQoderNewIncremental({
    sessionFiles: [main, sub], cursors, queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew",
  });
  assert.equal(second.eventsAggregated, 0);
});

test("subagent subagent duplicates keep last-wins; a main copy still promotes over them", async (t) => {
  const tmp = tempDir();
  const { queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.dirname(queuePath), { recursive: true, force: true });
  });
  // Streamed rewrite inside a subagent file: the later row carries the final
  // (larger) usage and must be the one booked — first-wins here would
  // under-count subagent tokens.
  const sub = path.join(tmp, "proj", "sess-1", "subagents", "agent-1.jsonl");
  const main = path.join(tmp, "proj", "sess-1.jsonl");
  writeJsonl(sub, [
    qRec({ credits: 0.5, billable: false, input_tokens: 100, output_tokens: 0 }, { id: "same-id", sessionId: "sess-1", ts: "2026-09-10T08:00:00.000Z" }),
    qRec({ credits: 0.5, billable: false, input_tokens: 1000, output_tokens: 40 }, { id: "same-id", sessionId: "sess-1", ts: "2026-09-10T08:00:01.000Z" }),
  ]);
  const cursors = {};
  const first = await parseQoderNewIncremental({
    sessionFiles: [sub], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  assert.equal(first.messagesProcessed, 1, "rewrites collapse to one key");
  assert.equal(
    cursors.qoderNew.messages["jsonl:sess-1|same-id"]?.totals.total_tokens, 1040,
    "the later rewrite's totals win within a subagent file",
  );
  // A main-transcript copy of the same id still promotes over the subagent copy.
  writeJsonl(main, [
    qRec({ credits: 0.5, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "same-id", sessionId: "sess-1", ts: "2026-09-10T08:00:02.000Z" }),
  ]);
  const second = await parseQoderNewIncremental({
    sessionFiles: [sub, main], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  assert.equal(second.messagesProcessed, 1);
  assert.equal(
    cursors.qoderNew.messages["jsonl:sess-1|same-id"]?.totals.conversation_count, 1,
    "main copy promotes over the existing subagent copy",
  );
});

test("subagent rows are tracked but add no conversation activity", async (t) => {
  const tmp = tempDir();
  const { queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.dirname(queuePath), { recursive: true, force: true });
  });
  const main = path.join(tmp, "proj", "sess-1.jsonl");
  const sub = path.join(tmp, "proj", "sess-1", "subagents", "agent-1.jsonl");
  writeJsonl(main, [qRec({ credits: 1, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "m1", sessionId: "sess-1" })]);
  writeJsonl(sub, [
    qRec({ credits: 2, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "s1", sessionId: "sess-1" }),
    qRec({ credits: 3, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "s2", sessionId: "sess-1" }),
  ]);
  const cursors = {};
  const res = await parseQoderNewIncremental({
    sessionFiles: [main, sub], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  // All three stay tracked (their credits and any later token rewrite need it)
  // but only the main-transcript row counts as conversation activity.
  assert.equal(res.messagesProcessed, 3);
  assert.equal(Object.keys(cursors.qoderNew.messages).length, 3);
  const rows = queueRows(queuePath).filter((r) => r.source === "qoder");
  assert.equal(rows.reduce((s, r) => s + r.conversation_count, 0), 1);
  assert.equal(rows.reduce((s, r) => s + (r.total_tokens || 0), 0), 0);
  for (const row of rows) {
    assert.ok(row.conversation_count > 0 || row.total_tokens > 0,
      "subagent rows must not publish all-zero buckets");
  }
});

test("subagent detection is separator-agnostic (backslash separators)", async (t) => {
  const tmp = tempDir();
  const { queuePath } = tempQueue();
  t.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(path.dirname(queuePath), { recursive: true, force: true }); });
  // On POSIX a backslash is a plain filename character, so a UNC-shaped path
  // can be created and read for real — this actually exercises the
  // /[\\/]subagents[\\/]/ classification (a WSL \\wsl$ walk produces exactly
  // these separator patterns) instead of only pinning the unreadable-path skip.
  // On Windows the literal-drive-colon form is an invalid path, but path.join
  // already emits backslash separators natively there, which exercises the
  // same regex branch.
  const uncFile = process.platform === "win32"
    ? path.join(tmp, "wsl$", "Ubuntu", "home", "u", ".qoder-cn", "proj", "sess", "subagents", "agent-1.jsonl")
    : path.join(tmp, "C:\\wsl$\\Ubuntu\\home\\u\\.qoder-cn\\proj\\sess\\subagents\\agent-1.jsonl");
  fs.mkdirSync(path.dirname(uncFile), { recursive: true });
  writeJsonl(uncFile, [
    qRec({ credits: 1, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "s1", sessionId: "sess" }),
  ]);
  const cursors = {};
  const res = await parseQoderNewIncremental({
    sessionFiles: [uncFile], cursors, queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew",
  });
  assert.equal(res.messagesProcessed, 1, "backslash path is read, not skipped");
  const [key] = Object.keys(cursors.qoderCnNew.messages);
  assert.equal(cursors.qoderCnNew.messages[key].totals.conversation_count, 0,
    "backslash subagents/ path must classify as a subagent transcript");
  assert.equal(queueRows(queuePath).filter((r) => r.source === "qoder-cn").length, 0,
    "subagent row must not publish an all-zero bucket");
});

test("a subagent row that later gains real tokens is bucketed exactly once", async (t) => {
  const tmp = tempDir();
  const { queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.dirname(queuePath), { recursive: true, force: true });
  });
  const sub = path.join(tmp, "proj", "sess-1", "subagents", "agent-1.jsonl");
  writeJsonl(sub, [qRec({ credits: 1, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "s1", sessionId: "sess-1" })]);
  const cursors = {};
  const first = await parseQoderNewIncremental({
    sessionFiles: [sub], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  assert.equal(first.eventsAggregated, 1);
  assert.equal(queueRows(queuePath).filter((r) => r.source === "qoder").length, 0, "no all-zero row published");
  // Upstream rewrites the row with authoritative tokens.
  writeJsonl(sub, [qRec({ credits: 1, billable: false, input_tokens: 1000, output_tokens: 40 }, { id: "s1", sessionId: "sess-1" })]);
  const second = await parseQoderNewIncremental({
    sessionFiles: [sub], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  assert.equal(second.eventsAggregated, 1);
  const rows = queueRows(queuePath).filter((r) => r.source === "qoder");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total_tokens, 1040, "tokens arrive exactly once, not doubled");
  assert.equal(rows[0].conversation_count, 0, "still no conversation activity for a subagent turn");
});

test("deleting a main row retracts its activity without leaving a phantom bucket", async (t) => {
  const tmp = tempDir();
  const { queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.dirname(queuePath), { recursive: true, force: true });
  });
  const file = path.join(tmp, "proj", "sess1.jsonl");
  writeJsonl(file, [
    qRec({ credits: 1, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "a", ts: "2026-09-10T08:00:00.000Z" }),
    qRec({ credits: 1, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "b", ts: "2026-09-10T08:05:00.000Z" }),
  ]);
  const cursors = {};
  await parseQoderNewIncremental({
    sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  const before = queueRows(queuePath).filter((r) => r.source === "qoder");
  assert.equal(before.reduce((s, r) => s + r.conversation_count, 0), 2);
  writeJsonl(file, [
    qRec({ credits: 1, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "a", ts: "2026-09-10T08:00:00.000Z" }),
  ]);
  await parseQoderNewIncremental({
    sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  const after = queueRows(queuePath).filter((r) => r.source === "qoder");
  const latest = after[after.length - 1];
  assert.equal(latest.conversation_count, 1, "retraction must land on the real activity count");
  for (const row of after) {
    assert.ok(row.conversation_count > 0 || row.total_tokens > 0, "no all-zero bucket rows");
  }
});

test("streamed rewrites of one message id count once and restate on change", async (t) => {
  const tmp = tempDir();
  const { queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.dirname(queuePath), { recursive: true, force: true });
  });
  const file = path.join(tmp, "proj", "sess1.jsonl");
  const rec = (tokens) => qRec({ credits: 0.4, billable: false, ...tokens }, { id: "dup" });
  writeJsonl(file, [rec({ input_tokens: 0, output_tokens: 0 }), rec({ input_tokens: 0, output_tokens: 0 })]);
  const cursors = {};
  const first = await parseQoderNewIncremental({
    sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  assert.equal(first.messagesProcessed, 1, "duplicate id collapses to one key");
  assert.equal(cursors.qoderNew.messages["jsonl:sess-1|dup"].totals.conversation_count, 1);
});

test("legacy qoder cursor keys migrate and coexist with the credits admission", async (t) => {
  const tmp = tempDir();
  const { queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.dirname(queuePath), { recursive: true, force: true });
  });
  const file = path.join(tmp, "proj", "sess1.jsonl");
  writeJsonl(file, [qRec({ credits: 3, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "legacy" })]);
  const messageKey = "jsonl:sess-1|legacy";
  const cursors = {
    qoder: {
      messages: {
        [messageKey]: {
          totals: {
            input_tokens: 10, cached_input_tokens: 0, cache_creation_input_tokens: 0,
            output_tokens: 5, reasoning_output_tokens: 0, total_tokens: 15,
            billable_total_tokens: 15, total_cost_usd: 0, conversation_count: 1,
          },
          conversationCount: 1,
          bucketStart: "2026-09-10T08:00:00.000Z",
          model: "qfmodel",
          projectKey: null,
          projectRef: null,
          updatedAt: "2026-09-10T08:00:00.000Z",
        },
      },
      updatedAt: "2026-09-10T08:00:00.000Z",
    },
  };
  const first = await parseQoderNewIncremental({
    sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  assert.ok(cursors.qoderNew, "one-time migration must move jsonl: keys into the new namespace");
  assert.equal(cursors.qoder.messages[messageKey], undefined, "legacy namespace must not keep the key");
  assert.equal(first.messagesProcessed, 1);
  const second = await parseQoderNewIncremental({
    sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  assert.equal(second.eventsAggregated, 0, "migration + admission must not double count on the next pass");
});

test("identical files reached through a symlink dedupe by message key", async (t) => {
  const tmp = tempDir();
  const { queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.dirname(queuePath), { recursive: true, force: true });
  });
  const realDir = path.join(tmp, "real");
  const file = path.join(realDir, "sess1.jsonl");
  writeJsonl(file, [qRec({ credits: 1.25, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "s1" })]);
  const linkDir = path.join(tmp, "link");
  try {
    fs.symlinkSync(realDir, linkDir, "dir");
  } catch {
    t.skip("filesystem does not allow symlinks");
    return;
  }
  const both = [file, path.join(linkDir, "sess1.jsonl")];
  const cursors = {};
  const res = await parseQoderNewIncremental({
    sessionFiles: both, cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  assert.equal(res.messagesProcessed, 1, "same content under two paths must count once");
});

test("credit-only activity is idempotent across repeated syncs", async (t) => {
  const tmp = tempDir();
  const { queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(path.dirname(queuePath), { recursive: true, force: true });
  });
  const file = path.join(tmp, "proj", "sess1.jsonl");
  writeJsonl(file, [
    qRec({ credits: 0.5, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "a", ts: "2026-09-10T08:00:00.000Z" }),
    qRec({ credits: 0.5, billable: false, input_tokens: 0, output_tokens: 0 }, { id: "b", ts: "2026-09-10T08:10:00.000Z" }),
  ]);
  const cursors = {};
  const first = await parseQoderNewIncremental({
    sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  const afterFirst = fs.readFileSync(queuePath, "utf8");
  const second = await parseQoderNewIncremental({
    sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew",
  });
  assert.equal(first.messagesProcessed, 2);
  assert.equal(second.eventsAggregated, 0);
  assert.equal(second.bucketsQueued, 0);
  assert.equal(fs.readFileSync(queuePath, "utf8"), afterFirst, "queue must not grow on re-sync");
});

// Backstop against the failure that erased Qoder from the dashboard: this runs
// the parser over the operator's real transcripts when present, asserting shape
// invariants only (never absolute row counts, since the corpus grows live).
test("real Qoder CN corpus: every credit-bearing row is admitted and carries no tokens", async (t) => {
  const projectsDir = resolveQoderCnProjectsDir({ home: os.homedir(), env: {} });
  if (!fs.existsSync(projectsDir)) {
    t.skip(`no Qoder CN corpus at ${projectsDir}`);
    return;
  }
  const files = await listQoderNewSessionFiles(projectsDir);
  if (files.length === 0) {
    t.skip("empty Qoder CN corpus");
    return;
  }
  let eligible = 0;
  let noIdEligible = 0;
  // Mirror the parser's per-key precedence contract: one booked row per
  // message key, main-session copies beat subagent copies regardless of walk
  // order, and same-class duplicates keep last-wins (a streamed rewrite's
  // later, final usage is the one booked). The expected-token sum reduces per
  // key with exactly that precedence — summing every eligible line would
  // double-count rewrite rows the parser collapses.
  const expectedTokensByKey = new Map();
  let noIdExpectedTokens = 0;
  const keys = new Set();
  // Mirror normalizeQoderNewTokens' per-field truncation and clamping so the
  // queued-token sum can be pinned exactly, whatever usage shapes the corpus
  // carries (0.4.x credit-only rows contribute 0; 0.1.8 precise-token rows
  // contribute their real counts). The cache field reproduces the parser's
  // `??` chain exactly — present-but-null cache_read_input_tokens must fall
  // through to cached_tokens, same as the parser.
  const fieldTokens = (raw) => {
    let value = Number(raw ?? 0);
    if (!Number.isFinite(value) || value < 0) value = 0;
    return Math.trunc(value);
  };
  const usageTokens = (usage) => {
    const input = fieldTokens(usage.input_tokens);
    const cache = fieldTokens(usage.cache_read_input_tokens ?? usage.cached_tokens)
      + fieldTokens(usage.cache_creation_input_tokens);
    // Cache-inclusive rows (context_usage_ratio present) already count cache
    // inside input_tokens.
    const inclusive = Number.isFinite(usage.context_usage_ratio) && cache <= input;
    return (inclusive ? input : input + cache) + fieldTokens(usage.output_tokens);
  };
  for (const file of files) {
    const isMainSession = !/[\\/]subagents[\\/]/.test(file);
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const msg = record?.message;
      if (record?.type !== "assistant" || msg?.role !== "assistant" || typeof msg.usage !== "object" || !msg.usage) continue;
      // Mirror the parser's token fields, including its OpenAI-style
      // `cached_tokens` fallback for cache reads.
      const hasToken = ["input_tokens", "output_tokens", "cache_creation_input_tokens"]
        .some((f) => Number(msg.usage[f]) > 0)
        || Number(msg.usage.cache_read_input_tokens ?? msg.usage.cached_tokens) > 0;
      const hasCredit = [msg.usage.credits, msg.usage.original_credits]
        .some((v) => typeof v === "number" && Number.isFinite(v) && v >= 1e-6);
      if (!hasToken && !hasCredit && msg.usage.billable === false) continue;
      // Mirror the parser's timestamp gate — rows without a parseable
      // timestamp are dropped before admission, so they are not eligible.
      const rawTs = record.timestamp ?? msg.timestamp;
      const tsOk = typeof rawTs === "number"
        ? Number.isFinite(rawTs)
        : typeof rawTs === "string" && rawTs.trim() !== "" && !Number.isNaN(Date.parse(rawTs));
      if (!tsOk) continue;
      eligible += 1;
      // Mirror qoderNewMessageKey's fallback chain and normalizeMessageKeyPart's
      // trim: message.id, then row uuid, then record id; sessionId (either case
      // convention) qualifies the key when present. Rows with no id at all fall
      // under a per-line fallback key the parser always admits.
      const id = [msg.id, record.uuid, record.id]
        .find((v) => typeof v === "string" && v.trim() !== "")?.trim();
      const sid = [record.sessionId, record.session_id]
        .find((v) => typeof v === "string" && v.trim() !== "")?.trim();
      if (!id) {
        noIdEligible += 1;
        noIdExpectedTokens += usageTokens(msg.usage);
        continue;
      }
      const key = sid ? `${sid}|${id}` : id;
      keys.add(key);
      const prev = expectedTokensByKey.get(key);
      // Match parser precedence: main always beats subagent; within the same
      // class, last-wins so streamed rewrites update the expected token sum.
      if (prev?.isMainSession && !isMainSession) continue;
      expectedTokensByKey.set(key, { isMainSession, tokens: usageTokens(msg.usage) });
    }
  }
  const expectedTokens = Array.from(expectedTokensByKey.values())
    .reduce((sum, e) => sum + e.tokens, noIdExpectedTokens);
  if (eligible === 0) {
    t.skip("no credit-bearing rows in corpus");
    return;
  }
  const { queuePath } = tempQueue();
  t.after(() => { fs.rmSync(path.dirname(queuePath), { recursive: true, force: true }); });
  const cursors = {};
  const first = await parseQoderNewIncremental({
    sessionFiles: files, cursors, queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew",
  });
  const second = await parseQoderNewIncremental({
    sessionFiles: files, cursors, queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew",
  });
  assert.ok(first.messagesProcessed > 0, "the gate must no longer erase the source");
  assert.equal(first.messagesProcessed, keys.size + noIdEligible, "admitted rows must equal distinct message keys");
  assert.equal(second.eventsAggregated, 0, "backfill must be idempotent");
  assert.equal(
    queueRows(queuePath).filter((r) => r.source === "qoder-cn").reduce((s, r) => s + (r.total_tokens || 0), 0),
    expectedTokens,
    "queued tokens must equal exactly what the corpus reports — nothing invented",
  );
  for (const row of queueRows(queuePath).filter((r) => r.source === "qoder-cn")) {
    assert.equal(row.total_cost_usd, 0, "Qoder must not invent cost");
  }
});

test("parseQoderNewIncremental attributes auto usage to the session runtime-config model (#1092)", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessionFile = path.join(tmp, "proj", "sess-auto.jsonl");
  writeJsonl(sessionFile, [
    {
      type: "runtime-config",
      sessionId: "example-session",
      model: "dfmodel",
      timestamp: 1794298683378,
    },
    {
      type: "assistant",
      uuid: "example-uuid",
      sessionId: "example-session",
      timestamp: "2026-11-10T08:18:10.068Z",
      message: {
        id: "example-message",
        role: "assistant",
        model: "auto",
        usage: { input_tokens: 10, output_tokens: 2, billable: true },
      },
    },
  ]);
  const cursors = {};
  const res = await parseQoderNewIncremental({
    sessionFiles: [sessionFile],
    cursors,
    queuePath,
    sourceKey: "qoder",
    cursorKey: "qoderNew",
  });
  assert.equal(res.messagesProcessed, 1);
  const rows = queueRows(queuePath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model, "dfmodel");
  assert.equal(rows[0].total_tokens, 12);
  assert.equal(cursors.qoderNew.messages["jsonl:example-session|example-message"].model, "dfmodel");
});

test("parseQoderNewIncremental keeps explicit assistant models and later runtime-config changes (#1092)", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessionFile = path.join(tmp, "proj", "sess-switch.jsonl");
  writeJsonl(sessionFile, [
    {
      type: "runtime-config",
      sessionId: "sess-switch",
      model: "dfmodel",
      timestamp: "2026-11-10T08:00:00.000Z",
    },
    {
      type: "assistant",
      uuid: "m-auto-1",
      sessionId: "sess-switch",
      timestamp: "2026-11-10T08:01:00.000Z",
      message: {
        id: "m-auto-1",
        role: "assistant",
        model: "auto",
        usage: { input_tokens: 4, output_tokens: 1, billable: true },
      },
    },
    {
      type: "assistant",
      uuid: "m-explicit",
      sessionId: "sess-switch",
      timestamp: "2026-11-10T08:02:00.000Z",
      message: {
        id: "m-explicit",
        role: "assistant",
        model: "qmodel_38max",
        usage: { input_tokens: 8, output_tokens: 2, billable: true },
      },
    },
    {
      type: "runtime-config",
      sessionId: "sess-switch",
      model: "qmodel_38max",
      timestamp: "2026-11-10T08:03:00.000Z",
    },
    {
      type: "assistant",
      uuid: "m-auto-2",
      sessionId: "sess-switch",
      timestamp: "2026-11-10T08:04:00.000Z",
      message: {
        id: "m-auto-2",
        role: "assistant",
        model: "auto",
        usage: { input_tokens: 6, output_tokens: 3, billable: true },
      },
    },
  ]);
  const cursors = {};
  await parseQoderNewIncremental({
    sessionFiles: [sessionFile],
    cursors,
    queuePath,
    sourceKey: "qoder",
    cursorKey: "qoderNew",
  });
  const byModel = new Map(queueRows(queuePath).map((row) => [row.model, row]));
  assert.equal(byModel.get("dfmodel")?.total_tokens, 5);
  assert.equal(byModel.get("qmodel_38max")?.total_tokens, 19);
  assert.equal(cursors.qoderNew.messages["jsonl:sess-switch|m-auto-1"].model, "dfmodel");
  assert.equal(cursors.qoderNew.messages["jsonl:sess-switch|m-explicit"].model, "qmodel_38max");
  assert.equal(cursors.qoderNew.messages["jsonl:sess-switch|m-auto-2"].model, "qmodel_38max");
});

test("parseQoderNewIncremental leaves a true Auto session as auto and reclassifies on rescan (#1092)", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sessionFile = path.join(tmp, "proj", "sess-reparse.jsonl");
  const assistant = {
    type: "assistant",
    uuid: "m-reparse",
    sessionId: "sess-reparse",
    timestamp: "2026-11-10T08:18:10.068Z",
    message: {
      id: "m-reparse",
      role: "assistant",
      model: "auto",
      usage: { input_tokens: 10, output_tokens: 2, billable: true },
    },
  };
  writeJsonl(sessionFile, [assistant]);
  const cursors = {};
  await parseQoderNewIncremental({
    sessionFiles: [sessionFile],
    cursors,
    queuePath,
    sourceKey: "qoder",
    cursorKey: "qoderNew",
  });
  const first = queueRows(queuePath);
  assert.equal(first.length, 1);
  assert.equal(first[0].model, "auto");
  assert.equal(first[0].total_tokens, 12);

  writeJsonl(sessionFile, [
    {
      type: "runtime-config",
      sessionId: "sess-reparse",
      model: "dfmodel",
      timestamp: "2026-11-10T08:18:00.000Z",
    },
    assistant,
  ]);
  const second = await parseQoderNewIncremental({
    sessionFiles: [sessionFile],
    cursors,
    queuePath,
    sourceKey: "qoder",
    cursorKey: "qoderNew",
  });
  assert.ok(second.eventsAggregated >= 1);
  const rows = queueRows(queuePath);
  const lastAuto = [...rows].reverse().find((row) => row.model === "auto");
  const lastDf = [...rows].reverse().find((row) => row.model === "dfmodel");
  // Reparse subtracts the auto bucket and adds dfmodel.
  assert.equal(lastAuto?.total_tokens, 0);
  assert.equal(lastDf?.total_tokens, 12);
  assert.equal(cursors.qoderNew.messages["jsonl:sess-reparse|m-reparse"].model, "dfmodel");
});


test("runtime-config switching back to Auto resets explicit attribution across syncs", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); });
  const sessionFile = path.join(tmp, "proj", "switch-auto.jsonl");
  const config = (model, timestamp) => ({ type: "runtime-config", sessionId: "switch-auto", model, timestamp });
  const usage = (id, timestamp) => ({ type: "assistant", uuid: id, sessionId: "switch-auto", timestamp,
    message: { id, role: "assistant", model: "auto", usage: { input_tokens: 4, output_tokens: 1, billable: true } } });
  const rows = [config("dfmodel", "2026-11-10T08:00:00Z"), usage("first", "2026-11-10T08:01:00Z")];
  const cursors = {};
  const parse = () => parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  writeJsonl(sessionFile, rows);
  await parse();
  rows.push(config("auto", "2026-11-10T08:02:00Z"), usage("second", "2026-11-10T08:03:00Z"));
  writeJsonl(sessionFile, rows);
  await parse();
  assert.equal(cursors.qoderNew.messages["jsonl:switch-auto|first"].model, "dfmodel");
  assert.equal(cursors.qoderNew.messages["jsonl:switch-auto|second"].model, "auto");
  assert.equal((await parse()).eventsAggregated, 0);
});

for (const timestamp of [undefined, "invalid-date"]) {
  test(`unorderable runtime-config (${timestamp}) cannot rewrite earlier Auto usage`, async (t) => {
    const tmp = tempDir();
    const { dir, queuePath } = tempQueue();
    t.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); });
    const sessionFile = path.join(tmp, "proj", "undated.jsonl");
    const assistant = { type: "assistant", uuid: "m", sessionId: "undated", timestamp: "2026-11-10T08:01:00Z",
      message: { id: "m", role: "assistant", model: "auto", usage: { input_tokens: 4, output_tokens: 1, billable: true } } };
    const cursors = {};
    const parse = () => parseQoderNewIncremental({ sessionFiles: [sessionFile], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
    writeJsonl(sessionFile, [assistant]);
    await parse();
    writeJsonl(sessionFile, [assistant, { type: "runtime-config", sessionId: "undated", model: "dfmodel", timestamp }]);
    assert.equal((await parse()).eventsAggregated, 0);
    assert.equal(cursors.qoderNew.messages["jsonl:undated|m"].model, "auto");
    assert.equal(queueRows(queuePath).length, 1);
    assert.equal((await parse()).eventsAggregated, 0);
  });
}

// ── #1242: unreadable Qoder JSONL must not zero previously recorded usage ──
function latestQoderTokens(queuePath, source = "qoder") {
  const latest = new Map();
  for (const row of queueRows(queuePath)) {
    if (row.source !== source) continue;
    latest.set(`${row.model}|${row.hour_start}`, row);
  }
  return [...latest.values()].reduce((s, r) => s + (r.total_tokens || 0), 0);
}

// Simulate macOS EPERM/EACCES on selected paths by wrapping the shared fs
// modules (rollout.js holds the same module objects). Works on Windows and as
// root, where chmod 000 does not make a file unreadable.
function denyAccess(t, deniedPaths, code = "EPERM") {
  const fsp = require("node:fs/promises");
  const denied = new Set(deniedPaths);
  const fail = (p) => Object.assign(new Error(`${code}: operation not permitted, '${p}'`), { code, path: p });
  const orig = {
    readFile: fsp.readFile,
    stat: fsp.stat,
    readdir: fsp.readdir,
    readFileSync: fs.readFileSync,
  };
  fsp.readFile = async (p, ...rest) => { if (denied.has(p)) throw fail(p); return orig.readFile(p, ...rest); };
  fsp.stat = async (p, ...rest) => { if (denied.has(p)) throw fail(p); return orig.stat(p, ...rest); };
  fsp.readdir = async (p, ...rest) => { if (denied.has(p)) throw fail(p); return orig.readdir(p, ...rest); };
  fs.readFileSync = (p, ...rest) => { if (denied.has(p)) throw fail(p); return orig.readFileSync(p, ...rest); };
  const restore = () => {
    fsp.readFile = orig.readFile;
    fsp.stat = orig.stat;
    fsp.readdir = orig.readdir;
    fs.readFileSync = orig.readFileSync;
  };
  t.after(restore);
  return restore;
}

test("#1242 unreadable session files keep previously recorded Qoder usage", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(tmp, "proj", "sess1.jsonl");
  writeJsonl(file, [
    qRec({ input_tokens: 100, output_tokens: 20 }, { id: "a" }),
    qRec({ input_tokens: 50, output_tokens: 10 }, { id: "b", ts: "2026-09-10T08:05:00.000Z" }),
  ]);
  const cursors = {};
  await parseQoderNewIncremental({ sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(latestQoderTokens(queuePath), 180);
  const stateBefore = JSON.stringify(cursors.qoderNew.messages);
  const queueBefore = fs.readFileSync(queuePath, "utf8");

  denyAccess(t, [file]);
  const second = await parseQoderNewIncremental({ sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(second.unreadableFiles, 1);
  assert.equal(second.unreadableCode, "EPERM");
  assert.equal(JSON.stringify(cursors.qoderNew.messages), stateBefore, "cursor message state must be preserved");
  assert.equal(fs.readFileSync(queuePath, "utf8"), queueBefore, "no retraction rows may be queued");
  assert.equal(latestQoderTokens(queuePath), 180);
});

test("#1242 partial scan neither retracts unreadable rows nor admits new ones", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  const locked = path.join(tmp, "proj", "locked.jsonl");
  const readable = path.join(tmp, "proj", "readable.jsonl");
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  writeJsonl(locked, [qRec({ input_tokens: 100, output_tokens: 0 }, { id: "a", sessionId: "s-locked" })]);
  writeJsonl(readable, [qRec({ input_tokens: 10, output_tokens: 0 }, { id: "b", sessionId: "s-readable" })]);
  const cursors = {};
  await parseQoderNewIncremental({ sessionFiles: [locked, readable], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(latestQoderTokens(queuePath), 110);

  const restoreLocked = denyAccess(t, [locked]);
  writeJsonl(readable, [
    qRec({ input_tokens: 10, output_tokens: 0 }, { id: "b", sessionId: "s-readable" }),
    qRec({ input_tokens: 7, output_tokens: 0 }, { id: "c", sessionId: "s-readable", ts: "2026-09-10T09:00:00.000Z" }),
  ]);
  const res = await parseQoderNewIncremental({ sessionFiles: [locked, readable], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(res.unreadableFiles, 1);
  assert.ok(cursors.qoderNew.messages["jsonl:s-locked|a"], "unreadable file's message kept");
  assert.equal(cursors.qoderNew.messages["jsonl:s-readable|c"], undefined, "new rows wait for a complete scan");
  assert.equal(latestQoderTokens(queuePath), 110);

  restoreLocked();
  const recovered = await parseQoderNewIncremental({ sessionFiles: [locked, readable], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(recovered.unreadableFiles, 0);
  assert.ok(cursors.qoderNew.messages["jsonl:s-readable|c"], "complete scan admits the deferred row");
  assert.equal(latestQoderTokens(queuePath), 117);
});

test("#1242 a no-id row whose line shifts during a partial scan is not counted twice", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  const locked = path.join(tmp, "proj", "locked.jsonl");
  const readable = path.join(tmp, "proj", "readable.jsonl");
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const noId = (ts) => ({
    type: "assistant", timestamp: ts, sessionId: "s-noid", cwd: "/tmp/proj",
    message: { role: "assistant", model: "qfmodel", usage: { input_tokens: 100, output_tokens: 0 } },
  });
  writeJsonl(locked, [qRec({ input_tokens: 5, output_tokens: 0 }, { id: "l", sessionId: "s-locked" })]);
  writeJsonl(readable, [noId("2026-09-10T08:00:00.000Z")]);
  const cursors = {};
  await parseQoderNewIncremental({ sessionFiles: [locked, readable], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(latestQoderTokens(queuePath), 105);

  denyAccess(t, [locked]);
  // Prepend an unrelated record so the no-id row moves from line 0 to line 1.
  writeJsonl(readable, [
    { type: "user", timestamp: "2026-09-10T07:59:00.000Z", sessionId: "s-noid", message: { role: "user" } },
    noId("2026-09-10T08:00:00.000Z"),
  ]);
  await parseQoderNewIncremental({ sessionFiles: [locked, readable], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(latestQoderTokens(queuePath), 105, "shifted no-id row must not be booked again");
});

test("#1242 an unreadable projects root is reported instead of looking empty", async (t) => {
  const tmp = tempDir();
  const root = path.join(tmp, "projects");
  fs.mkdirSync(path.join(root, "proj"), { recursive: true });
  fs.writeFileSync(path.join(root, "proj", "s.jsonl"), "{}\n");
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  denyAccess(t, [root]);
  const unreadable = [];
  const files = await listQoderNewSessionFiles(root, { unreadable });
  assert.deepEqual(files, []);
  assert.equal(unreadable.length, 1);
  assert.equal(unreadable[0].code, "EPERM");

  const missing = [];
  assert.deepEqual(await listQoderNewSessionFiles(path.join(tmp, "does-not-exist"), { unreadable: missing }), []);
  assert.equal(missing.length, 0, "an absent directory is not an unreadable one");
});

test("#1242 a genuinely deleted session file still retracts its usage", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const keep = path.join(tmp, "proj", "keep.jsonl");
  const gone = path.join(tmp, "proj", "gone.jsonl");
  writeJsonl(keep, [qRec({ input_tokens: 10, output_tokens: 0 }, { id: "k", sessionId: "s-keep" })]);
  writeJsonl(gone, [qRec({ input_tokens: 100, output_tokens: 0 }, { id: "g", sessionId: "s-gone" })]);
  const cursors = {};
  await parseQoderNewIncremental({ sessionFiles: [keep, gone], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(latestQoderTokens(queuePath), 110);
  fs.rmSync(gone);
  const res = await parseQoderNewIncremental({ sessionFiles: [keep, gone], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(res.unreadableFiles, 0, "ENOENT is a deletion, not an unreadable file");
  assert.equal(cursors.qoderNew.messages["jsonl:s-gone|g"], undefined);
  assert.equal(latestQoderTokens(queuePath), 10);
});

test("#1242 a partial scan migrates legacy namespaced keys instead of blocking migration", async (t) => {
  const { ensureNamespacedCursors, ensureFlatCursor } = require("../src/lib/install-resolver");
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(tmp, "proj", "sess1.jsonl");
  writeJsonl(file, [qRec({ input_tokens: 100, output_tokens: 0 }, { id: "m" })]);
  const cursors = {};
  await parseQoderNewIncremental({ sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(latestQoderTokens(queuePath), 100);
  // Simulate a pre-#549 cursor parked under install namespaces.
  cursors.qoder = cursors.qoderNew;
  delete cursors.qoderNew;
  ensureNamespacedCursors(cursors, "qoder");

  const restore = denyAccess(t, [file]);
  await parseQoderNewIncremental({ sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.ok(cursors.qoderNew?.messages?.["jsonl:sess-1|m"], "legacy namespaced key migrated, not replaced by an empty namespace");
  assert.equal(latestQoderTokens(queuePath), 100);

  // Access returns: the complete scan sees the migrated key and books nothing again.
  restore();
  ensureFlatCursor(cursors, "qoder", {}, "native");
  await parseQoderNewIncremental({ sessionFiles: [file], cursors, queuePath, sourceKey: "qoder", cursorKey: "qoderNew" });
  assert.equal(latestQoderTokens(queuePath), 100, "recovery scan must not double-count migrated legacy usage");
});

function qoderSyncFixture(t) {
  const home = tempDir();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const trackerDir = path.join(home, "tracker");
  const savedEnv = process.env;
  process.env = {
    PATH: savedEnv.PATH,
    SystemRoot: savedEnv.SystemRoot,
    HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    TOKENTRACKER_WSL_MODE: "native-only",
    QODER_DB_PATH: path.join(home, "qoder.db"),
    QODER_CN_DB_PATH: path.join(home, "qoder-cn.db"),
  };
  t.after(() => { process.env = savedEnv; });
  t.mock.method(os, "homedir", () => home);
  const { cmdSync } = require("../src/commands/sync");
  const sync = (args = []) => cmdSync(["--auto", ...args], {
    home, trackerDataDir: trackerDir, scanSources: ["qoder", "qoder-cn"],
  });
  return { home, trackerDir, sync };
}

test("#1285 main.sqlite stays with the CN installation, independent of legacy and international overrides", () => {
  const home = os.homedir();
  const env = { APPDATA: path.join(home, "roaming"), QODER_CN_DB_PATH: "local.db", QODER_HOME: "other" };
  const db = path.join("com.qodercn.app.stable", "main.sqlite");
  const resolve = (platform, projectsDir) => resolveQoderCnMainDbPath({ home, env, platform, projectsDir });
  assert.equal(resolve("win32"), path.join(env.APPDATA, db));
  assert.equal(resolve("darwin"), path.join(home, "Library", "Application Support", db));
  assert.equal(resolve("linux"), path.join(home, ".config", db));
  const wslHome = String.raw`\\wsl$\Distro\home\user`;
  assert.equal(resolve("win32", path.win32.join(wslHome, ".qoder-cn", "projects")),
    path.win32.join(wslHome, ".config", db));
  env.TOKENTRACKER_QODER_CN_MAIN_DB_PATH = path.join(home, "custom.sqlite");
  assert.equal(resolve("win32"), env.TOKENTRACKER_QODER_CN_MAIN_DB_PATH);
});

test("#1285 SQLite reader tolerates old schemas and malformed payloads and keeps one valid total per set", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "main.sqlite");
  assert.equal(await readQoderCnTurnTotals(db), null);
  assert.equal(fs.existsSync(db), false);
  runSql(db, "CREATE TABLE chat_session_messages (turn_credits_request_set_id TEXT, turn_credits REAL)");
  assert.equal(await readQoderCnTurnTotals(db), null);
  runSql(db, `
    ALTER TABLE chat_session_messages ADD COLUMN turn_total_tokens INTEGER;
    INSERT INTO chat_session_messages VALUES ('A', 0.11, 90085), ('A', 0.06, 59245);
  `);
  assert.deepEqual(await readQoderCnTurnTotals(db), new Map([["A", 90085]]));
  runSql(db, `
    ALTER TABLE chat_session_messages ADD COLUMN payload_json TEXT;
    INSERT INTO chat_session_messages VALUES
      ('', NULL, 24715, '{"requestSetId":"B"}'), ('C', NULL, 27100, 'broken'),
      (NULL, NULL, 200, 'broken'), (' ', NULL, 1, '{}'), ('D', NULL, NULL, NULL),
      ('E', NULL, -1, NULL), ('F', NULL, 1.25, NULL), ('G', NULL, 9223372036854775807, NULL);
  `);
  assert.deepEqual(await readQoderCnTurnTotals(db), new Map([["A", 90085], ["B", 24715], ["C", 27100]]));
});

test("#1285 CN snapshots preserve model history, ignore unmatched totals and survive an unreadable DB", async (t) => {
  const { dir, queuePath } = tempQueue();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const session = path.join(dir, "main.jsonl");
  const cursors = {};
  const parse = cnTurnTotals => parseQoderNewIncremental({
    sessionFiles: [session], queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew", cursors, cnTurnTotals,
  });
  const empty = { billable: false, credits: 0, input_tokens: 0, output_tokens: 0 };
  const auto = { ...qRec(empty), parentUuid: "user" };
  auto.message.model = "auto";
  const fast = { ...qRec({ credits: 1 }, { id: "fast" }), requestSetId: "fast-set" };
  fast.message.model = "fast";
  const records = [
    { type: "user", uuid: "user", requestSetId: "auto-set" },
    { ...qRec(empty, { id: "stream" }), parentUuid: "user" },
    auto, fast, { ...qRec(empty, { id: "orphan" }), parentUuid: "missing" },
  ];
  writeJsonl(session, records);
  await parse(new Map([["auto-set", 27635], ["fast-set", 27049], ["unrelated", 100]]));
  assert.deepEqual(queueRows(queuePath).map(row => [row.model, row.total_tokens, row.conversation_count]).sort(),
    [["auto", 27635, 1], ["fast", 27049, 1]]);
  const broken = path.join(dir, "broken.sqlite");
  fs.writeFileSync(broken, "unreadable database");
  const unavailable = await readQoderCnTurnTotals(broken);
  assert.equal(unavailable, null);
  assert.equal((await parse(unavailable)).eventsAggregated, 0);
  fast.message.usage.output_tokens = 12;
  writeJsonl(session, records);
  await parse(unavailable);
  assert.equal(queueRows(queuePath).at(-1).total_tokens, 12);
  writeJsonl(session, [fast]);
  await parse(unavailable);
  assert.equal(queueRows(queuePath).at(-1).total_tokens, 0, "deleting the matched transcript retracts the total");
});

test("#1285 sync replaces Qoder CN turn totals after hover without duplicating calls or projects", async (t) => {
  const { home, trackerDir, sync } = qoderSyncFixture(t);
  const { computeRowCost } = require("../src/lib/pricing");
  const db = resolveQoderCnMainDbPath({ home });
  const file = path.join(home, ".qoder-cn", "projects", "session.jsonl");
  const repo = path.join(home, "project");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"]\nurl = https://example.com/fixture/cn.git\n');
  const call = (id, parentUuid, request_id) => ({
    ...qRec({ billable: false, credits: 0.0322181112, request_id, input_tokens: 0, output_tokens: 0 }, { id }),
    parentUuid, cwd: repo,
  });
  const records = [
    { type: "user", uuid: "u", requestSetId: "set-A" },
    call("thinking", "u", "A-1"),
    call("tool", "thinking", "A-1"),
    { type: "user", uuid: "result", parentUuid: "tool" },
    call("text", "result", "A-2"),
  ];
  writeJsonl(file, records);
  writeJsonl(path.join(home, ".qoder", "projects", "session.jsonl"), records);
  fs.mkdirSync(path.dirname(db), { recursive: true });
  runSql(db, `
    CREATE TABLE chat_session_messages (turn_credits_request_set_id TEXT, payload_json TEXT,
      turn_total_tokens INTEGER, turn_credits REAL);
    INSERT INTO chat_session_messages VALUES
      (NULL, '{"requestSetId":"set-A","content":"private body"}', NULL, NULL),
      ('other', NULL, 999, 1.0);
  `);
  const latest = (name = "queue.jsonl", source = "qoder-cn") =>
    queueRows(path.join(trackerDir, name)).filter(row => row.source === source).at(-1);
  await sync();
  assert.equal(latest().total_tokens, 0);
  runSql(db, "UPDATE chat_session_messages SET turn_total_tokens = 140948 WHERE rowid = 1");
  await sync();
  assert.equal(latest().total_tokens, 140948);
  runSql(db, `
    UPDATE chat_session_messages SET turn_total_tokens = 169538, turn_credits = 0.45 WHERE rowid = 1;
    INSERT INTO chat_session_messages VALUES ('set-A', 'broken', 140948, 0.42);
  `);
  await sync();
  const row = latest();
  assert.equal(row.model, "qfmodel");
  assert.equal(row.conversation_count, 2);
  assert.equal(row.total_tokens, 169538);
  assert.equal(row.billable_total_tokens, 169538);
  assert.equal(row.input_tokens + row.output_tokens + row.cached_input_tokens + row.cache_creation_input_tokens, 0);
  assert.equal(row.total_cost_usd, 0);
  assert.equal(computeRowCost(row), 0);
  assert.equal(latest("project.queue.jsonl").total_tokens, 169538);
  assert.equal(latest("queue.jsonl", "qoder").total_tokens, 0);
  const queues = () => ["queue.jsonl", "project.queue.jsonl"].map(name => fs.readFileSync(path.join(trackerDir, name), "utf8"));
  const before = queues();
  await sync();
  assert.deepEqual(queues(), before);
  assert.doesNotMatch(before.join("") + fs.readFileSync(path.join(trackerDir, "cursors.json"), "utf8"),
    /private body|set-A|A-1|turn_credits|0\.0322181112/);

  // Precise usage on a later tool call supersedes SQLite for the whole request set.
  records.at(-1).message.usage.input_tokens = 27;
  writeJsonl(file, records);
  await sync();
  assert.equal(latest().total_tokens, 27);
  assert.equal(latest("project.queue.jsonl").total_tokens, 27);
  assert.equal(latest().conversation_count, 2);
});

test("#1285 a vanished main.sqlite between schema and totals reads returns null", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "main.sqlite");
  runSql(db, `
    CREATE TABLE chat_session_messages (turn_credits_request_set_id TEXT, turn_total_tokens INTEGER);
    INSERT INTO chat_session_messages VALUES ('A', 90085);
  `);
  assert.deepEqual(await readQoderCnTurnTotals(db), new Map([["A", 90085]]));

  runSql(db, "DELETE FROM chat_session_messages");
  assert.deepEqual(await readQoderCnTurnTotals(db), new Map(), "a successful empty query stays an empty Map");

  runSql(db, "INSERT INTO chat_session_messages VALUES ('A', 90085)");
  const origExists = fs.existsSync.bind(fs);
  let dbExistsChecks = 0;
  t.mock.method(fs, "existsSync", (p) => {
    if (p === db) {
      dbExistsChecks += 1;
      // 1: reader entry, 2: schema existence check, 3: totals existence check.
      if (dbExistsChecks >= 3) {
        try { fs.unlinkSync(db); } catch (_e) { /* already gone */ }
        return false;
      }
    }
    return origExists(p);
  });
  assert.equal(await readQoderCnTurnTotals(db), null);
  assert.equal(origExists(db), false);
});

test("#1285 latest JSONL rewrite wins when a later fragment shares its request ID", async (t) => {
  const { dir, queuePath } = tempQueue();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const session = path.join(dir, "main.jsonl");
  const usage = (output_tokens) => ({
    billable: true, credits: 1, request_id: "A-1", input_tokens: 0, output_tokens,
  });
  writeJsonl(session, [
    { type: "user", uuid: "user", requestSetId: "set-A" },
    { ...qRec(usage(50), { id: "thinking" }), parentUuid: "user" },
    { ...qRec(usage(50), { id: "text" }), parentUuid: "thinking" },
    { ...qRec(usage(100), { id: "thinking" }), parentUuid: "user" },
  ]);
  await parseQoderNewIncremental({
    sessionFiles: [session], queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew", cursors: {},
  });
  const row = queueRows(queuePath).at(-1);
  assert.equal(row.total_tokens, 100);
  assert.equal(row.output_tokens, 100);
  assert.equal(row.conversation_count, 1);
});

test("#1285 a turn-only main row claims the DB total over a mirrored subagent copy in either file order", async (t) => {
  const tmp = tempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const main = path.join(tmp, "proj", "sess-1.jsonl");
  const sub = path.join(tmp, "proj", "sess-1", "subagents", "agent-1.jsonl");
  writeJsonl(main, [
    { type: "user", uuid: "user", sessionId: "sess-1", requestSetId: "set-A" },
    {
      ...qRec({ billable: false, credits: 0, request_id: "A-1", input_tokens: 0, output_tokens: 0 }, { id: "shared" }),
      parentUuid: "user",
    },
  ]);
  writeJsonl(sub, [qRec({ input_tokens: 7 }, { id: "shared", ts: "2026-09-10T08:00:01.000Z" })]);
  for (const [label, files] of [["main first", [main, sub]], ["subagent first", [sub, main]]]) {
    const { dir, queuePath } = tempQueue();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    await parseQoderNewIncremental({
      sessionFiles: files, cursors: {}, queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew",
      cnTurnTotals: new Map([["set-A", 100]]),
    });
    const rows = queueRows(queuePath).filter((row) => row.source === "qoder-cn");
    assert.equal(rows.reduce((sum, row) => sum + row.total_tokens, 0), 100, `${label}: turn total wins`);
    assert.equal(rows.reduce((sum, row) => sum + row.conversation_count, 0), 1, `${label}: one main call`);
  }
});

test("#1285 a displaced subagent copy still counts when another main response owns the turn", async (t) => {
  const tmp = tempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const main = path.join(tmp, "proj", "sess-1.jsonl");
  const sub = path.join(tmp, "proj", "sess-1", "subagents", "agent-1.jsonl");
  const turnOnly = { billable: false, credits: 0, request_id: "A-1", input_tokens: 0, output_tokens: 0 };
  writeJsonl(main, [
    { type: "user", uuid: "user", sessionId: "sess-1", requestSetId: "set-A" },
    { ...qRec(turnOnly, { id: "shared" }), parentUuid: "user" },
    {
      ...qRec({ credits: 1, request_id: "A-2", input_tokens: 50 }, { id: "precise", ts: "2026-09-10T08:00:02.000Z" }),
      parentUuid: "user",
    },
  ]);
  writeJsonl(sub, [qRec({ input_tokens: 7 }, { id: "shared", ts: "2026-09-10T08:00:01.000Z" })]);
  for (const [label, files] of [["main first", [main, sub]], ["subagent first", [sub, main]]]) {
    const { dir, queuePath } = tempQueue();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    await parseQoderNewIncremental({
      sessionFiles: files, cursors: {}, queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew",
      cnTurnTotals: new Map([["set-A", 100]]),
    });
    const rows = queueRows(queuePath).filter((row) => row.source === "qoder-cn");
    assert.equal(rows.reduce((sum, row) => sum + row.total_tokens, 0), 57, `${label}: precise main + subagent copy`);
  }
});

test("#1285 a mirrored subagent copy is not restored once its turn total is booked elsewhere", async (t) => {
  const tmp = tempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const main = path.join(tmp, "proj", "sess-1.jsonl");
  const sub = path.join(tmp, "proj", "sess-1", "subagents", "agent-1.jsonl");
  const turnOnly = { billable: false, credits: 0, input_tokens: 0, output_tokens: 0 };
  writeJsonl(main, [
    { type: "user", uuid: "user", sessionId: "sess-1", requestSetId: "set-A" },
    { ...qRec(turnOnly, { id: "shared" }), parentUuid: "user" },
    { ...qRec(turnOnly, { id: "last", ts: "2026-09-10T08:00:02.000Z" }), parentUuid: "user" },
  ]);
  writeJsonl(sub, [qRec({ input_tokens: 7 }, { id: "shared", ts: "2026-09-10T08:00:01.000Z" })]);
  for (const [label, files] of [["main first", [main, sub]], ["subagent first", [sub, main]]]) {
    const { dir, queuePath } = tempQueue();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    await parseQoderNewIncremental({
      sessionFiles: files, cursors: {}, queuePath, sourceKey: "qoder-cn", cursorKey: "qoderCnNew",
      cnTurnTotals: new Map([["set-A", 100]]),
    });
    const rows = queueRows(queuePath).filter((row) => row.source === "qoder-cn");
    assert.equal(rows.reduce((sum, row) => sum + row.total_tokens, 0), 100, `${label}: turn total counted once`);
  }
});

test("#1285 provisional fragments do not mark the whole snapshot partial on Git config failure", async (t) => {
  const tmp = tempDir();
  const { dir, queuePath } = tempQueue();
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const projectQueuePath = path.join(dir, "project.queue.jsonl");
  const goodRepo = path.join(tmp, "good-repo");
  const badRepo = path.join(tmp, "bad-repo");
  for (const repo of [goodRepo, badRepo]) {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git", "config"),
      `[remote "origin"]\nurl = https://example.com/fixture/${path.basename(repo)}.git\n`);
  }
  const goodFile = path.join(tmp, "good.jsonl");
  const siblingFile = path.join(tmp, "sibling.jsonl");
  const writeGood = (tokens) => writeJsonl(goodFile, [{
    ...qRec({ input_tokens: tokens }, { id: "good", sessionId: "good-sess" }), cwd: goodRepo,
  }]);
  const empty = { billable: false, credits: 0, request_id: "B-1", input_tokens: 0, output_tokens: 0 };
  writeGood(10);
  writeJsonl(siblingFile, [
    { type: "user", uuid: "user", sessionId: "sib-sess", requestSetId: "bad-set" },
    { ...qRec(empty, { id: "thinking", sessionId: "sib-sess" }), parentUuid: "user", cwd: badRepo },
    { ...qRec({ input_tokens: 7 }, { id: "text", sessionId: "sib-sess" }), parentUuid: "thinking", cwd: goodRepo },
  ]);
  const cursors = {};
  const parse = (files, cnTurnTotals) => parseQoderNewIncremental({
    sessionFiles: files, cursors, queuePath, projectQueuePath,
    sourceKey: "qoder-cn", cursorKey: "qoderCnNew", cnTurnTotals,
  });
  await parse([goodFile], null);
  assert.equal(queueRows(queuePath).at(-1).total_tokens, 10);

  const badConfig = path.join(badRepo, ".git", "config");
  const fsp = require("node:fs/promises");
  for (const method of ["readFile", "stat"]) {
    const original = fsp[method];
    t.mock.method(fsp, method, async (p, ...args) => {
      if (p === badConfig) throw Object.assign(new Error("config access denied"), { code: "EPERM", path: p });
      return original(p, ...args);
    });
  }
  writeGood(20);
  const updated = await parse([goodFile, siblingFile], new Map([["bad-set", 999]]));
  assert.equal(updated.unreadableFiles, 0, "a discarded provisional fragment must not fail the snapshot");
  assert.equal(latestQoderTokens(queuePath, "qoder-cn"), 27, "readable sessions still publish corrected counts");

  t.mock.restoreAll();
  const creditedOnly = path.join(tmp, "credited.jsonl");
  writeJsonl(creditedOnly, [
    { type: "user", uuid: "u2", sessionId: "credit-sess", requestSetId: "credit-set" },
    { ...qRec(empty, { id: "only", sessionId: "credit-sess" }), parentUuid: "u2", cwd: badRepo },
  ]);
  for (const method of ["readFile", "stat"]) {
    const original = fsp[method];
    t.mock.method(fsp, method, async (p, ...args) => {
      if (p === badConfig) throw Object.assign(new Error("config access denied"), { code: "EPERM", path: p });
      return original(p, ...args);
    });
  }
  const blocked = await parse([goodFile, siblingFile, creditedOnly], new Map([["bad-set", 999], ["credit-set", 50]]));
  assert.ok(blocked.unreadableFiles > 0, "an attributed fragment still requires project verification");
  assert.equal(latestQoderTokens(queuePath, "qoder-cn"), 27, "partial attributed lookup preserves prior totals");
});

test("#1242 full sync preserves both sources' project history through a Git config access failure", async (t) => {
  const { home, trackerDir, sync } = qoderSyncFixture(t);
  const repo = path.join(home, "repo");
  const config = path.join(repo, ".git", "config");
  const intlFile = path.join(home, ".qoder", "projects", "intl.jsonl");
  const cnFile = path.join(home, ".qoder-cn", "projects", "cn.jsonl");
  const queue = path.join(trackerDir, "project.queue.jsonl");
  const projectKey = "fixture/shared";
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, '[remote "origin"]\nurl = https://example.com/fixture/shared.git\n');
  writeJsonl(intlFile, [{ ...qRec({ input_tokens: 100 }), cwd: repo }]);
  writeJsonl(cnFile, [{ ...qRec({ input_tokens: 10 }), cwd: repo }]);
  await sync();
  const rows = queueRows(queue);
  assert.deepEqual(rows.map(r => [r.source, r.total_tokens]), [["qoder", 100], ["qoder-cn", 10]]);

  const restore = denyAccess(t, [intlFile]);
  const fsp = require("node:fs/promises");
  for (const method of ["readFile", "stat"]) {
    const original = fsp[method];
    const mock = t.mock.method(fsp, method, async (p, ...args) => {
      if (p === config) throw Object.assign(new Error("config access denied"), { code: "EPERM", path: p });
      return original(p, ...args);
    });
    await sync();
    assert.ok(mock.mock.calls.some(call => call.arguments[0] === config));
    mock.mock.restore();
    const state = JSON.parse(fs.readFileSync(path.join(trackerDir, "cursors.json"), "utf8"));
    const project = state.projectHourly.projects[projectKey];
    assert.equal(project.status, "public_verified");
    assert.equal(project.purge_pending, false);
    assert.equal(state.qoderCnNew.messages["jsonl:sess-1|m1"].projectKey, projectKey);
    for (const row of rows) {
      const bucket = state.projectHourly.buckets[[projectKey, row.source, row.hour_start].join("|")];
      assert.equal(bucket.totals.total_tokens, row.total_tokens);
    }
    assert.deepEqual(queueRows(queue), rows);
  }
  restore();
  await sync();
  assert.deepEqual(queueRows(queue), rows);

  fs.writeFileSync(config, "[core]\n");
  await sync();
  const state = JSON.parse(fs.readFileSync(path.join(trackerDir, "cursors.json"), "utf8"));
  assert.equal(state.projectHourly.projects[projectKey].status, "blocked");
  assert.deepEqual(queueRows(queue), [], "a confirmed missing remote still purges the project");
});

for (const [providerDir, resolveProjects] of [
  [".qoder", resolveQoderProjectsDir],
  [".qoder-cn", resolveQoderCnProjectsDir],
]) {
  test(`#1242 WSL discovery retains an inaccessible ${providerDir} home ahead of readable native sessions`, async (t) => {
    const home = tempDir();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const nativeProjects = path.join(home, providerDir, "projects");
    const nativeFile = path.join(nativeProjects, "native.jsonl");
    writeJsonl(nativeFile, [qRec({ input_tokens: 10 })]);
    const wslHome = `\\\\wsl$\\Fixture\\home\\user\\${providerDir}`;
    const projects = path.join(wslHome, "projects");
    let homeError = "EPERM";
    const deps = {
      runWsl: args => args[0] === "-l" ? "* Fixture Running 2" : "user",
      existsSync: () => false, // Both missing and denied UNC paths look absent to existsSync.
      statSync(p) {
        throw Object.assign(new Error("WSL stat"), { code: p === wslHome ? homeError : "ENOENT", path: p });
      },
    };
    denyAccess(t, [projects]);
    const resolve = () => resolveProjects({ home, env: {}, platform: "win32", deps });
    assert.equal(resolve(), projects);
    const unreadable = [];
    assert.deepEqual(await listQoderNewSessionFiles(resolve(), { unreadable }), []);
    assert.deepEqual(unreadable, [{ path: projects, code: "EPERM" }]);
    homeError = "ENOENT";
    assert.equal(resolve(), nativeProjects);
    assert.deepEqual(await listQoderNewSessionFiles(resolve()), [nativeFile]);
  });
}

test("#1242 sync migrates each edition's WSL JSONL cursor before the native DB flattens it", async (t) => {
  const { home, trackerDir, sync } = qoderSyncFixture(t);
  const { openCursorStore } = require("../src/lib/cursor-store");
  const queue = path.join(trackerDir, "queue.jsonl");
  const openStore = () => openCursorStore({ trackerDir, forceV2: true });
  for (const [source, cursorKey, db] of [
    ["qoder", "qoderNew", process.env.QODER_DB_PATH],
    ["qoder-cn", "qoderCnNew", process.env.QODER_CN_DB_PATH],
  ]) {
    runSql(db, `
      CREATE TABLE chat_message (id, session_id, request_id, token_info, model_info, gmt_create, role);
      CREATE TABLE chat_record (request_id, extra);
      CREATE TABLE chat_session (session_id, preferred_model_info, project_uri, project_name);
    `);
    const projects = path.join(home, "." + source, "projects");
    const file = path.join(projects, "previous.jsonl");
    writeJsonl(file, [{ ...qRec({ input_tokens: 100 }), cwd: home }]);
    const scopedSync = () => sync(["--from-notify", "--source", source]);
    await scopedSync();
    const store = await openStore();
    const cursors = store.cursors;
    const previous = cursors[cursorKey];
    cursors[source] = { native: { messages: {} }, wsl: previous };
    delete cursors[cursorKey];
    await store.commit(cursors);

    const restore = denyAccess(t, [projects]);
    await scopedSync();
    restore();
    const migrated = (await openStore()).cursors;
    for (const [key, entry] of Object.entries(previous.messages)) {
      assert.deepEqual(migrated[cursorKey]?.messages[key], { ...entry, install: "wsl" });
    }
    assert.deepEqual(migrated[source].messages, {});
    assert.equal(migrated[source].wsl, undefined);
    await scopedSync();
    await scopedSync();
    assert.equal(latestQoderTokens(queue, source), 100);
  }
});
