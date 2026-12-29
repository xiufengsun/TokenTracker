"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch (_e) { }
const sqliteTest = typeof DatabaseSync === "function" ? test : test.skip;

const { resolvePiRoamStorePaths, parsePiRoamIncremental } = require("../src/lib/rollout");

const TRACKER = path.resolve(__dirname, "..", "bin", "tracker.js");
const TS = Date.parse("2026-12-20T10:05:00.000Z");
const REPLY_TOKENS = 100 + 40 + 3 + 5;

// Same tables as a Pi Roam session database.
function createStore(root, name, session, folder = "workers") {
  const dir = path.join(root, "pis", name, folder, session);
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, "store.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE "pi.harness.durable:conversations" (
      "id" INTEGER NOT NULL, "owner_conversation_id" INTEGER NOT NULL,
      "owner_task_id" INTEGER NOT NULL, "record" TEXT NOT NULL,
      "record$v" INTEGER NOT NULL, "$v" INTEGER NOT NULL, PRIMARY KEY ("id")
    ) STRICT;
    CREATE TABLE "pi.harness.durable:entries" (
      "id" INTEGER NOT NULL, "conversation_id" INTEGER NOT NULL,
      "commit_seq" INTEGER NOT NULL, "record" TEXT NOT NULL,
      "record$v" INTEGER NOT NULL, "$v" INTEGER NOT NULL, PRIMARY KEY ("id")
    ) STRICT;
  `);
  return { db, dbPath };
}

function addConversation(db, id, record = {}) {
  db.prepare('INSERT INTO "pi.harness.durable:conversations" VALUES (?, ?, 0, ?, 1, 1)')
    .run(id, record.owner?.conversationId || 0, JSON.stringify({ id, ...record }));
}

function addEntry(db, id, { conversation = 1, kind = "pi.assistant", version = 1, ...message } = {}) {
  const record = {
    id,
    conversationId: conversation,
    kind,
    model: [{
      role: "assistant",
      content: [{ type: "text", text: "PRIVATE RESPONSE BODY" }],
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      usage: { input: 100, output: 5, cacheRead: 40, cacheWrite: 3, totalTokens: 148, reasoning: 2 },
      timestamp: TS + id,
      ...message,
    }],
  };
  db.prepare('INSERT INTO "pi.harness.durable:entries" VALUES (?, ?, 0, ?, ?, 1)')
    .run(id, conversation, JSON.stringify(record), version);
}

function createSession(root, name, session, ids) {
  const { db, dbPath } = createStore(root, name, session);
  addConversation(db, 1);
  for (const id of ids) addEntry(db, id);
  db.close();
  return dbPath;
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pi-roam-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cursors = {};
  const queuePath = path.join(root, "queue.jsonl");
  const env = { HOME: root, TOKENTRACKER_PI_ROAM_HOME: root };
  return { root, cursors, queuePath, env, sync: () => parsePiRoamIncremental({ cursors, queuePath, env }) };
}

// Queue rows are cumulative per model and half hour: the last one wins.
function usage(queuePath) {
  const latest = new Map();
  for (const row of readRows(queuePath)) latest.set(`${row.source}|${row.model}|${row.hour_start}`, row);
  return [...latest.values()];
}

function readRows(queuePath) {
  if (!fs.existsSync(queuePath)) return [];
  return fs.readFileSync(queuePath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function totalTokens(queuePath) {
  return usage(queuePath).reduce((sum, row) => sum + row.total_tokens, 0);
}

test("Pi Roam databases are found in each platform's data directory", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pi-roam-paths-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = (...base) => {
    const file = path.join(root, ...base, "pis", "default", "workers", "s1", "store.sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "");
    return file;
  };
  const env = { HOME: root, TOKENTRACKER_WSL_MODE: "native-only" };
  const mac = store("Library", "Application Support", "Pi");
  const linux = store(".local", "share", "pi");
  const xdg = store("xdg", "pi");
  const windows = store("Local", "Pi");
  assert.deepEqual(resolvePiRoamStorePaths(env, { platform: "darwin" }), [mac]);
  assert.deepEqual(resolvePiRoamStorePaths(env, { platform: "linux" }), [linux]);
  assert.deepEqual(
    resolvePiRoamStorePaths({ ...env, XDG_DATA_HOME: path.join(root, "xdg") }, { platform: "linux" }),
    [xdg],
  );
  assert.deepEqual(
    resolvePiRoamStorePaths({ ...env, LOCALAPPDATA: path.join(root, "Local") }, { platform: "win32" }),
    [windows],
  );
  assert.deepEqual(resolvePiRoamStorePaths({ ...env, TOKENTRACKER_PI_ROAM_HOME: path.join(root, "none") }), []);
});

sqliteTest("Pi Roam counts replies of the main conversation, subagents and forks once", async (t) => {
  const { root, cursors, queuePath, sync } = setup(t);
  const { db } = createStore(root, "default", "s1");
  addConversation(db, 1);
  addConversation(db, 23, { owner: { conversationId: 1, taskId: 22 } });
  addConversation(db, 51, { owner: { conversationId: 1, taskId: 50 }, parent: { conversationId: 1, at: 40 } });
  addEntry(db, 2);
  addEntry(db, 24, { conversation: 23, model: "claude-haiku-4-5" });
  addEntry(db, 52, { conversation: 51 });
  // None of these is a model reply with usage.
  addEntry(db, 60, { kind: "pi.tool-result", role: "toolResult" });
  addEntry(db, 61, { kind: "pi.compaction", role: "user" });
  addEntry(db, 62, { usage: undefined });
  addEntry(db, 63, { timestamp: undefined });
  addEntry(db, 64, { timestamp: TS + 30 * 60_000, model: "" });
  db.close();

  const result = await sync();
  assert.deepEqual(result.errors, []);
  assert.equal(result.eventsAggregated, 4);
  const rows = usage(queuePath);
  assert.ok(rows.every((row) => row.source === "pi-roam"));
  const byModel = Object.fromEntries(rows.map((row) => [row.model, row]));
  assert.deepEqual(Object.keys(byModel).sort(), ["claude-haiku-4-5", "claude-sonnet-4-5", "pi-roam-unknown"]);
  const sonnet = byModel["claude-sonnet-4-5"];
  assert.equal(sonnet.hour_start, "2026-12-20T10:00:00.000Z");
  assert.equal(sonnet.input_tokens, 200);
  assert.equal(sonnet.cached_input_tokens, 80);
  assert.equal(sonnet.cache_creation_input_tokens, 6);
  assert.equal(sonnet.output_tokens, 10);
  assert.equal(sonnet.reasoning_output_tokens, 0, "reasoning is already part of output");
  assert.equal(sonnet.total_tokens, 2 * REPLY_TOKENS);
  assert.equal(sonnet.conversation_count, 2);
  assert.equal(byModel["pi-roam-unknown"].hour_start, "2026-12-20T10:30:00.000Z");
  assert.doesNotMatch(fs.readFileSync(queuePath, "utf8") + JSON.stringify(cursors), /PRIVATE/);
});

sqliteTest("Pi Roam reads new replies while Pi holds the database open", async (t) => {
  const { root, queuePath, sync } = setup(t);
  const { db, dbPath } = createStore(root, "default", "s1");
  addEntry(db, 2);
  assert.ok(fs.existsSync(`${dbPath}-wal`));
  assert.equal((await sync()).eventsAggregated, 1);

  addEntry(db, 5);
  addEntry(db, 9);
  const next = await sync();
  assert.deepEqual(next.errors, []);
  assert.equal(next.recordsProcessed, 2, "earlier entries are not read again");
  assert.equal(totalTokens(queuePath), 3 * REPLY_TOKENS);

  const before = readRows(queuePath);
  assert.deepEqual(await sync(), { recordsProcessed: 0, eventsAggregated: 0, bucketsQueued: 0, errors: [] });
  assert.deepEqual(readRows(queuePath), before);
  db.close();
});

sqliteTest("Pi Roam leaves a closed database's folder unchanged", async (t) => {
  const { root, queuePath, sync } = setup(t);
  const dbPath = createSession(root, "default", "s1", [2]);
  assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ["store.sqlite"]);
  assert.deepEqual((await sync()).errors, []);
  assert.equal(totalTokens(queuePath), REPLY_TOKENS);
  assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ["store.sqlite"]);
});

sqliteTest("Pi Roam skips reset copies, the server database and links", async (t) => {
  const { root, queuePath, env, sync } = setup(t);
  const dbPath = createSession(root, "default", "s1", [2]);
  createSession(root, "default.pre-reset-20261220", "s2", [2]);
  createSession(root, "default.migrating", "s3", [2]);
  // server/store.sqlite is one level higher than a session database.
  const server = createStore(root, "default", ".", "server");
  addEntry(server.db, 2);
  server.db.close();
  fs.symlinkSync(
    path.dirname(server.dbPath),
    path.join(root, "pis", "default", "workers", "linked"),
    "junction",
  );
  assert.deepEqual(resolvePiRoamStorePaths(env), [dbPath]);
  await sync();
  assert.equal(totalTokens(queuePath), REPLY_TOKENS);
});

sqliteTest("Pi Roam counts a session copied to another Pi once", async (t) => {
  const { root, queuePath, sync } = setup(t);
  createSession(root, "default", "s1", [2, 3]);
  const copy = createSession(root, "work", "s1", [2, 3]);
  assert.equal((await sync()).eventsAggregated, 2);

  const db = new DatabaseSync(copy);
  addEntry(db, 4);
  db.close();
  assert.equal((await sync()).eventsAggregated, 1);
  assert.equal(totalTokens(queuePath), 3 * REPLY_TOKENS);
});

sqliteTest("Pi Roam reads a replaced database from the start", async (t) => {
  const { root, queuePath, sync } = setup(t);
  const dbPath = createSession(root, "default", "s1", [2, 8]);
  await sync();
  // An older backup without entry 8, which then went on differently.
  fs.rmSync(dbPath);
  createSession(root, "default", "s1", [2, 4]);
  assert.equal((await sync()).eventsAggregated, 1);
  assert.equal(totalTokens(queuePath), 3 * REPLY_TOKENS);
});

sqliteTest("Pi Roam reports an unknown entry version and still reads other sessions", async (t) => {
  const { root, queuePath, sync } = setup(t);
  const { db, dbPath } = createStore(root, "default", "newer");
  addEntry(db, 2);
  addEntry(db, 3, { version: 2 });
  db.close();
  createSession(root, "default", "s1", [2]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const { errors } = await sync();
    assert.equal(errors.length, 1, "the database is tried again on every sync");
    assert.equal(errors[0].database, dbPath);
    assert.match(errors[0].message, /unsupported entry version/);
    assert.equal(totalTokens(queuePath), REPLY_TOKENS);
  }
});

sqliteTest("Pi Roam keeps cursors unchanged when the queue cannot be written", async (t) => {
  const { root, cursors, queuePath, env, sync } = setup(t);
  const dbPath = createSession(root, "default", "s1", [2]);
  await sync();
  const db = new DatabaseSync(dbPath);
  addEntry(db, 3);
  db.close();
  const before = structuredClone(cursors);
  // A directory in place of the queue file makes the append fail.
  await assert.rejects(parsePiRoamIncremental({ cursors, queuePath: root, env }));
  assert.deepEqual(structuredClone(cursors), before);
  await sync();
  assert.equal(totalTokens(queuePath), 2 * REPLY_TOKENS);
});

sqliteTest("tracker sync and status include Pi Roam", (t) => {
  const { root } = setup(t);
  createSession(root, "default", "s1", [2, 3]);
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    APPDATA: path.join(root, "AppData", "Roaming"),
    TOKENTRACKER_PI_ROAM_HOME: root,
    TOKENTRACKER_NO_TELEMETRY: "1",
    TOKENTRACKER_WSL_MODE: "native-only",
  };
  const tracker = (...args) => {
    const run = cp.spawnSync(process.execPath, [TRACKER, ...args], { env, encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    return run.stdout;
  };
  const queuePath = path.join(root, ".tokentracker", "tracker", "queue.jsonl");
  tracker("sync", "--auto", "--from-notify", "--source", "pi-roam");
  assert.equal(totalTokens(queuePath), 2 * REPLY_TOKENS);
  const rows = readRows(queuePath);
  assert.ok(rows.every((row) => row.source === "pi-roam"));
  tracker("sync", "--auto", "--from-notify", "--source", "pi-roam");
  assert.deepEqual(readRows(queuePath), rows);
  assert.deepEqual(JSON.parse(tracker("status", "--json")).providers.pi_roam, { installed: true, files: 1 });
});
