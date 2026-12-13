"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { afterEach, describe, it, test } = require("node:test");

let sqlite = null;
try {
  sqlite = require("node:sqlite");
} catch (_e) {
  sqlite = null;
}

const { cmdSync } = require("../src/commands/sync");
const { cmdStatus } = require("../src/commands/status");
const {
  dedupeOpencodeDbMessagesAcrossRoots,
  discoverOrcaOpencodeRoots,
  resolveOpencodeDbCursorKey,
  resolveOpencodeNativeRoots,
} = require("../src/lib/opencode-discovery");
const { readOpencodeDbMessagesIncremental } = require("../src/lib/rollout");
const { discoverSessionFiles } = require("../src/lib/session-analytics");
const { discoverOpencodeDbPaths } = require("../src/lib/opencode-go-limits");

const sandboxes = [];

async function makeSandbox() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-opencode-multiroot-"));
  sandboxes.push(dir);
  return dir;
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "APPDATA",
  "OPENCODE_HOME",
  "TOKENTRACKER_OPENCODE_HOMES",
  "TOKENTRACKER_DEVICE_TOKEN",
  "TOKENTRACKER_WSL_MODE",
  "TOKENTRACKER_INSFORGE_BASE_URL",
  "CODEX_HOME",
  "CODE_HOME",
  "GEMINI_HOME",
  "CLAUDE_CONFIG_DIR",
  "TOKENTRACKER_OPENCLAW_HOME",
];

async function withTempHome(fn) {
  const home = await makeSandbox();
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.XDG_DATA_HOME = path.join(home, ".local", "share");
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    process.env.APPDATA = path.join(home, "AppData", "Roaming");
    process.env.TOKENTRACKER_WSL_MODE = "native-only";
    for (const key of [
      "OPENCODE_HOME",
      "TOKENTRACKER_OPENCODE_HOMES",
      "TOKENTRACKER_DEVICE_TOKEN",
      "TOKENTRACKER_INSFORGE_BASE_URL",
      "CODEX_HOME",
      "CODE_HOME",
      "GEMINI_HOME",
      "CLAUDE_CONFIG_DIR",
      "TOKENTRACKER_OPENCLAW_HOME",
    ]) {
      delete process.env[key];
    }
    return await fn(home);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function appDataDir(home, platform = process.platform) {
  if (platform === "darwin") return path.join(home, "Library", "Application Support");
  if (platform === "win32") return path.join(home, "AppData", "Roaming");
  return path.join(home, ".config");
}

function createV1V2OpencodeDb(dbPath, { v1Rows = [], v2Rows = [], sessions = [] } = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);" +
        "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);" +
        "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);",
    );
    for (const s of sessions) {
      db.prepare("INSERT INTO session (id, parent_id, title, directory, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)").run(
        s.id,
        s.parentId || null,
        s.title || null,
        s.directory || "/tmp/proj",
        s.created || 1_780_000_000_000,
        s.updated || 1_780_000_000_000,
      );
    }
    for (const m of v1Rows) {
      const created = m.time?.created ?? 1_780_000_000_000;
      const updated = m.timeUpdated ?? m.time?.completed ?? created;
      db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(
        m.id,
        m.sessionID,
        created,
        updated,
        JSON.stringify(m),
      );
    }
    for (const m of v2Rows) {
      const created = m.time?.created ?? 1_780_000_000_000;
      const updated = m.timeUpdated ?? m.time?.completed ?? created;
      db.prepare(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(m.id, m.sessionID, m.type || "assistant", m.seq ?? 0, created, updated, JSON.stringify(m));
    }
  } finally {
    db.close();
  }
}

function createV2OnlyOpencodeDb(dbPath, { v2Rows = [], sessions = [] } = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);" +
        "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);",
    );
    for (const s of sessions) {
      db.prepare("INSERT INTO session_v2 (id, parent_id, title, directory, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)").run(
        s.id,
        s.parentId || null,
        s.title || null,
        s.directory || "/tmp/orca-proj",
        s.created || 1_795_000_000_000,
        s.updated || 1_795_000_000_000,
      );
    }
    for (const m of v2Rows) {
      const created = m.time?.created ?? 1_795_000_000_000;
      const updated = m.timeUpdated ?? m.time?.completed ?? created;
      db.prepare(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(m.id, m.sessionID, m.type || "assistant", m.seq ?? 0, created, updated, JSON.stringify(m));
    }
  } finally {
    db.close();
  }
}

function v1Msg({
  id,
  sessionID = "ses_default",
  modelID = "deepseek-v4.1-flash",
  providerID = "opencode-go",
  input = 100,
  output = 25,
  reasoning = 5,
  cached = 10,
  cacheWrite = 0,
  created = Date.parse("2026-12-01T10:05:00.000Z"),
  completed = created + 1000,
  timeUpdated = completed,
}) {
  return {
    id,
    sessionID,
    role: "assistant",
    modelID,
    providerID,
    time: { created, completed },
    timeUpdated,
    tokens: { input, output, reasoning, cache: { read: cached, write: cacheWrite } },
  };
}

function v2Msg({
  id,
  sessionID = "ses_orca",
  modelId = "minimax-m3.1-flash",
  providerID = "opencode-go",
  input = 200,
  output = 50,
  reasoning = 10,
  cached = 40,
  cacheWrite = 0,
  created = Date.parse("2026-12-10T11:05:00.000Z"),
  completed = created + 1000,
  timeUpdated = completed,
  seq = 1,
}) {
  return {
    id,
    sessionID,
    type: "assistant",
    seq,
    model: { id: modelId, providerID },
    time: { created, completed },
    timeUpdated,
    tokens: { input, output, reasoning, cache: { read: cached, write: cacheWrite } },
  };
}

async function readQueueByModel(queuePath) {
  const raw = await fsp.readFile(queuePath, "utf8").catch(() => "");
  const latest = new Map();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (row.source !== "opencode") continue;
    latest.set(`${row.model}|${row.hour_start}`, row);
  }
  const byModel = new Map();
  let total = 0;
  for (const row of latest.values()) {
    total += row.total_tokens || 0;
    byModel.set(row.model, (byModel.get(row.model) || 0) + (row.total_tokens || 0));
  }
  return { total, byModel, rows: [...latest.values()] };
}

async function captureStdout(fn) {
  const write = process.stdout.write;
  let out = "";
  process.stdout.write = (chunk) => {
    out += String(chunk);
    return true;
  };
  try {
    await fn();
  } finally {
    process.stdout.write = write;
  }
  return out;
}

describe("resolveOpencodeNativeRoots", () => {
  it("discovers default + multiple Orca managed accounts + TOKENTRACKER_OPENCODE_HOMES across platforms", async (t) => {
    const home = await makeSandbox();
    const cases = [
      ["darwin", {}, path.join(home, "Library", "Application Support")],
      ["win32", { APPDATA: path.join(home, "CustomRoaming") }, path.join(home, "CustomRoaming")],
      ["linux", { XDG_CONFIG_HOME: path.join(home, "xdg-cfg") }, path.join(home, "xdg-cfg")],
    ];
    for (const [platform, extraEnv, appData] of cases) {
      const orcaParent = path.join(appData, "orca", "managed-data-accounts", "opencode");
      const acct1 = path.join(orcaParent, "acct-1", "data", "opencode");
      const acct2 = path.join(orcaParent, "acct-2", "data", "opencode");
      await fsp.mkdir(acct1, { recursive: true });
      await fsp.mkdir(acct2, { recursive: true });
      await fsp.writeFile(path.join(orcaParent, "accounts.json"), "[]", "utf8");

      const envExtra = path.join(home, `env-extra-${platform}`);
      await fsp.mkdir(envExtra, { recursive: true });

      const discovered = discoverOrcaOpencodeRoots({ home, env: extraEnv, platform });
      assert.deepEqual(discovered, [acct1, acct2].sort((a, b) => a.localeCompare(b)));

      const resolved = resolveOpencodeNativeRoots({
        home,
        platform,
        env: { ...extraEnv, TOKENTRACKER_OPENCODE_HOMES: `${envExtra}${path.delimiter}${path.join(home, "missing-dir")}` },
      });
      assert.equal(resolved.primary, path.join(home, ".local", "share", "opencode"));
      assert.deepEqual(resolved.extra, [acct1, acct2, envExtra]);
      assert.deepEqual(resolved.roots, [resolved.primary, acct1, acct2, envExtra]);
    }

    // Dedupe symlink pointing back to primary root.
    const primary = path.join(home, ".local", "share", "opencode");
    await fsp.mkdir(primary, { recursive: true });
    const alias = path.join(home, "opencode-alias");
    try {
      await fsp.symlink(primary, alias, "dir");
      const resolved = resolveOpencodeNativeRoots({
        home,
        platform: "darwin",
        env: { TOKENTRACKER_OPENCODE_HOMES: alias },
      });
      assert.equal(resolved.roots.includes(alias), false);
    } catch (_err) {
      t.skip("directory symlinks unavailable");
    }
  });

  it("honors OPENCODE_HOME as primary while preserving extra Orca/env roots", async () => {
    const home = await makeSandbox();
    const customPrimary = path.join(home, "custom-opencode");
    const orcaRoot = path.join(appDataDir(home), "orca", "managed-data-accounts", "opencode", "acct-a", "data", "opencode");
    await fsp.mkdir(customPrimary, { recursive: true });
    await fsp.mkdir(orcaRoot, { recursive: true });

    const resolved = resolveOpencodeNativeRoots({
      home,
      env: { OPENCODE_HOME: customPrimary },
    });
    assert.equal(resolved.primary, customPrimary);
    assert.deepEqual(resolved.extra, [orcaRoot]);
  });
});

describe("dedupeOpencodeDbMessagesAcrossRoots", () => {
  it("dedupes cross-root duplicate message ids keeping newest timeUpdated while preserving within-root fork ids", () => {
    const reads = [
      {
        dbPath: "/rootA/opencode.db",
        cursorKey: "/rootA/opencode.db",
        isPrimary: true,
        dbRead: {
          messages: [
            { id: "msg_shared", sessionID: "ses_1", timeUpdated: 1000, data: { tokens: { input: 50, output: 10 } } },
            { id: "msg_only_a", sessionID: "ses_2", timeUpdated: 1000, data: { tokens: { input: 30, output: 5 } } },
            { id: "msg_local_fork", sessionID: "ses_a", timeUpdated: 1000, data: { tokens: { input: 10, output: 1 } } },
            { id: "msg_local_fork", sessionID: "ses_b", timeUpdated: 1000, data: { tokens: { input: 10, output: 1 } } },
          ],
          cursor: { version: 1 },
        },
      },
      {
        dbPath: "/rootB/opencode.db",
        cursorKey: "/rootB/opencode.db",
        isPrimary: false,
        dbRead: {
          messages: [
            { id: "msg_shared", sessionID: "ses_other", timeUpdated: 2000, data: { tokens: { input: 70, output: 20 } } },
          ],
          cursor: { version: 1 },
        },
      },
    ];
    const out = dedupeOpencodeDbMessagesAcrossRoots(reads);
    assert.deepEqual(
      out[0].dbRead.messages.map((m) => `${m.sessionID}|${m.id}`),
      ["ses_2|msg_only_a", "ses_a|msg_local_fork", "ses_b|msg_local_fork"],
    );
    assert.deepEqual(
      out[1].dbRead.messages.map((m) => `${m.sessionID}|${m.id}`),
      ["ses_other|msg_shared"],
    );
    assert.deepEqual(out[0].dbRead.cursor, { version: 1 });
    assert.deepEqual(out[1].dbRead.cursor, { version: 1 });
  });
});

const sqliteTest = sqlite ? test : test.skip;

sqliteTest("cmdSync discovers default + Orca managed OpenCode DBs, tracks per-path cursors, and stays idempotent", async () => {
  await withTempHome(async (home) => {
    const defaultDb = path.join(home, ".local", "share", "opencode", "opencode.db");
    const orcaDb = path.join(
      appDataDir(home),
      "orca",
      "managed-data-accounts",
      "opencode",
      "9841207e-597b-409a-a86c-816580e578e2",
      "data",
      "opencode",
      "opencode.db",
    );
    createV1V2OpencodeDb(defaultDb, {
      sessions: [{ id: "ses_default" }],
      v1Rows: [v1Msg({ id: "msg_def_1", sessionID: "ses_default", input: 100, output: 25, reasoning: 5, cached: 10 })], // 140
    });
    createV2OnlyOpencodeDb(orcaDb, {
      sessions: [{ id: "ses_orca" }],
      v2Rows: [v2Msg({ id: "msg_orca_1", sessionID: "ses_orca", modelId: "minimax-m3.1-flash", input: 200, output: 50, reasoning: 10, cached: 40 })], // 300
    });

    const trackerDataDir = path.join(home, ".tokentracker", "tracker");
    const queuePath = path.join(trackerDataDir, "queue.jsonl");
    const cursorsPath = path.join(trackerDataDir, "cursors.json");

    await cmdSync(["--auto", "--from-notify", "--source=opencode"], { home, trackerDataDir });

    let summary = await readQueueByModel(queuePath);
    assert.equal(summary.total, 440);
    assert.equal(summary.byModel.get("deepseek-v4.1-flash"), 140);
    assert.equal(summary.byModel.get("minimax-m3.1-flash"), 300);

    const cursors1 = JSON.parse(await fsp.readFile(cursorsPath, "utf8"));
    const defaultKey = resolveOpencodeDbCursorKey(defaultDb);
    const orcaKey = resolveOpencodeDbCursorKey(orcaDb);
    assert.ok(cursors1.opencode.dbCursor, "legacy single-root dbCursor remains populated for primary DB");
    assert.ok(cursors1.opencode.dbCursors[defaultKey], "primary root cursor saved under dbCursors");
    assert.ok(cursors1.opencode.dbCursors[orcaKey], "orca root cursor saved under dbCursors");

    // Consecutive second sync must be a strict no-op.
    const queueBefore = await fsp.readFile(queuePath, "utf8");
    await cmdSync(["--auto", "--from-notify", "--source=opencode"], { home, trackerDataDir });
    assert.equal(await fsp.readFile(queuePath, "utf8"), queueBefore);

    // Append a new message only to the Orca DB -> only Orca cursor advances and new tokens are added.
    const db = new sqlite.DatabaseSync(orcaDb);
    try {
      const m2 = v2Msg({
        id: "msg_orca_2",
        sessionID: "ses_orca",
        modelId: "minimax-m3.1-flash",
        input: 60,
        output: 40,
        reasoning: 0,
        cached: 0,
        seq: 2,
        created: Date.parse("2026-12-10T11:10:00.000Z"),
      });
      db.prepare(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(m2.id, m2.sessionID, "assistant", 2, m2.time.created, m2.time.completed, JSON.stringify(m2));
    } finally {
      db.close();
    }

    await cmdSync(["--auto", "--from-notify", "--source=opencode"], { home, trackerDataDir });
    summary = await readQueueByModel(queuePath);
    assert.equal(summary.total, 540);
    assert.equal(summary.byModel.get("minimax-m3.1-flash"), 400);

    const cursors2 = JSON.parse(await fsp.readFile(cursorsPath, "utf8"));
    assert.deepEqual(cursors2.opencode.dbCursors[defaultKey], cursors1.opencode.dbCursors[defaultKey]);
    assert.equal(cursors2.opencode.dbCursors[orcaKey].v2.maxRowId, 2);

    // Status, session analytics, and OpenCode Go limits all discover both roots.
    const statusOut = await captureStdout(() => cmdStatus([]));
    assert.match(statusOut, /9841207e-597b-409a-a86c-816580e578e2/);

    const discoveredSessions = await discoverSessionFiles(home, process.env);
    assert.deepEqual(discoveredSessions.opencode.sort(), [defaultDb, orcaDb].sort());

    const discoveredGoDbs = discoverOpencodeDbPaths({ home, env: process.env });
    assert.deepEqual(discoveredGoDbs, [defaultDb, orcaDb].sort((a, b) => a.localeCompare(b)));
  });
});

sqliteTest("cmdSync dedupes duplicate message IDs across OpenCode roots and prevents stale rollback", async () => {
  await withTempHome(async (home) => {
    const defaultDb = path.join(home, ".local", "share", "opencode", "opencode.db");
    const orcaDb = path.join(
      appDataDir(home),
      "orca",
      "managed-data-accounts",
      "opencode",
      "acct-dedupe",
      "data",
      "opencode",
      "opencode.db",
    );
    const tNewer = Date.parse("2026-12-10T11:15:00.000Z");
    const tOlder = Date.parse("2026-12-10T11:05:00.000Z");

    // Primary has an older copy with 100 tokens; Orca has a newer copy of the same message id
    // (even with a different sessionID) with 250 tokens. Only the 250-token winner must count.
    createV1V2OpencodeDb(defaultDb, {
      sessions: [{ id: "ses_1" }],
      v1Rows: [v1Msg({ id: "msg_dup", sessionID: "ses_1", input: 100, output: 0, reasoning: 0, cached: 0, created: tOlder, completed: tOlder, timeUpdated: tOlder })],
    });
    createV2OnlyOpencodeDb(orcaDb, {
      sessions: [{ id: "ses_2" }],
      v2Rows: [v2Msg({ id: "msg_dup", sessionID: "ses_2", modelId: "minimax-m3.1-flash", input: 250, output: 0, reasoning: 0, cached: 0, created: tNewer, completed: tNewer, timeUpdated: tNewer })],
    });

    const trackerDataDir = path.join(home, ".tokentracker", "tracker");
    const queuePath = path.join(trackerDataDir, "queue.jsonl");
    const cursorsPath = path.join(trackerDataDir, "cursors.json");

    await cmdSync(["--auto", "--from-notify", "--source=opencode"], { home, trackerDataDir });
    let summary = await readQueueByModel(queuePath);
    assert.equal(summary.total, 250);

    // Add a third root on a later sync containing an older snapshot of ses_2|msg_dup (same session+id, lower tokens and older timeUpdated).
    const staleRoot = path.join(home, "stale-opencode");
    const staleDb = path.join(staleRoot, "opencode.db");
    createV2OnlyOpencodeDb(staleDb, {
      sessions: [{ id: "ses_2" }],
      v2Rows: [v2Msg({ id: "msg_dup", sessionID: "ses_2", modelId: "minimax-m3.1-flash", input: 50, output: 0, reasoning: 0, cached: 0, created: tOlder, completed: tOlder, timeUpdated: tOlder })],
    });
    process.env.TOKENTRACKER_OPENCODE_HOMES = staleRoot;

    await cmdSync(["--auto", "--from-notify", "--source=opencode"], { home, trackerDataDir });
    summary = await readQueueByModel(queuePath);
    assert.equal(summary.total, 250, "stale copy in newly discovered root must not roll back newer counted message");
    const cursorsAfter = JSON.parse(await fsp.readFile(cursorsPath, "utf8"));
    assert.ok(
      cursorsAfter.opencode.dbCursors[resolveOpencodeDbCursorKey(staleDb)],
      "newly added root still advances and persists its per-path cursor even when all rows are deduped",
    );
  });
});

sqliteTest("legacy single-root cursors.json upgrades cleanly without replaying primary DB and backfills Orca DB", async () => {
  await withTempHome(async (home) => {
    const defaultDb = path.join(home, ".local", "share", "opencode", "opencode.db");
    const t1 = Date.parse("2026-12-01T10:05:00.000Z");
    const t2 = t1 + 10_000;
    createV1V2OpencodeDb(defaultDb, {
      sessions: [{ id: "ses_default" }],
      v1Rows: [
        v1Msg({ id: "msg_legacy_1", sessionID: "ses_default", input: 40, output: 0, reasoning: 0, cached: 0, created: t1, completed: t1, timeUpdated: t1 }),
        v1Msg({ id: "msg_legacy_2", sessionID: "ses_default", input: 60, output: 0, reasoning: 0, cached: 0, created: t2, completed: t2, timeUpdated: t2 }),
      ],
    });

    const trackerDataDir = path.join(home, ".tokentracker", "tracker");
    const queuePath = path.join(trackerDataDir, "queue.jsonl");
    const cursorsPath = path.join(trackerDataDir, "cursors.json");

    // Simulate pre-upgrade state: single-root sync ran and persisted only dbCursor (no dbCursors).
    await cmdSync(["--auto", "--from-notify", "--source=opencode"], { home, trackerDataDir });
    const legacyCursors = JSON.parse(await fsp.readFile(cursorsPath, "utf8"));
    delete legacyCursors.opencode.dbCursors;
    await fsp.writeFile(cursorsPath, JSON.stringify(legacyCursors, null, 2) + "\n", "utf8");

    // Now an Orca managed DB appears.
    const orcaDb = path.join(
      appDataDir(home),
      "orca",
      "managed-data-accounts",
      "opencode",
      "acct-upgrade",
      "data",
      "opencode",
      "opencode.db",
    );
    createV2OnlyOpencodeDb(orcaDb, {
      sessions: [{ id: "ses_orca" }],
      v2Rows: [v2Msg({ id: "msg_orca_new", sessionID: "ses_orca", input: 300, output: 0, reasoning: 0, cached: 0 })],
    });

    await cmdSync(["--auto", "--from-notify", "--source=opencode"], { home, trackerDataDir });
    const summary = await readQueueByModel(queuePath);
    assert.equal(summary.total, 400);

    // Legacy dbCursor skips historical rows (msg_legacy_1) and only returns the timestamp-boundary row (msg_legacy_2).
    const dbReadCheck = readOpencodeDbMessagesIncremental(defaultDb, legacyCursors.opencode.dbCursor, {}, { usageOnly: true });
    assert.deepEqual(dbReadCheck.messages.map((m) => m.id), ["msg_legacy_2"]);

    const cursorsAfter = JSON.parse(await fsp.readFile(cursorsPath, "utf8"));
    assert.ok(cursorsAfter.opencode.dbCursors[resolveOpencodeDbCursorKey(defaultDb)]);
    assert.ok(cursorsAfter.opencode.dbCursors[resolveOpencodeDbCursorKey(orcaDb)]);
  });
});

sqliteTest("sharded cursor-store v2 persists multi-root OpenCode state across consecutive syncs", async () => {
  await withTempHome(async (home) => {
    const defaultDb = path.join(home, ".local", "share", "opencode", "opencode.db");
    const orcaDb = path.join(
      appDataDir(home),
      "orca",
      "managed-data-accounts",
      "opencode",
      "acct-v2",
      "data",
      "opencode",
      "opencode.db",
    );
    createV1V2OpencodeDb(defaultDb, {
      sessions: [{ id: "ses_default" }],
      v1Rows: [v1Msg({ id: "msg_v2_1", sessionID: "ses_default", input: 120, output: 30, reasoning: 0, cached: 0 })],
    });
    createV2OnlyOpencodeDb(orcaDb, {
      sessions: [{ id: "ses_orca" }],
      v2Rows: [v2Msg({ id: "msg_v2_2", sessionID: "ses_orca", input: 240, output: 60, reasoning: 0, cached: 0 })],
    });

    const trackerDataDir = path.join(home, ".tokentracker", "tracker");
    const queuePath = path.join(trackerDataDir, "queue.jsonl");
    const forceV2 = { home, trackerDataDir, cursorStoreOptions: { forceV2: true } };

    await cmdSync(["--auto", "--from-notify", "--source=opencode"], forceV2);
    let summary = await readQueueByModel(queuePath);
    assert.equal(summary.total, 450);

    const queueBefore = await fsp.readFile(queuePath, "utf8");
    await cmdSync(["--auto", "--from-notify", "--source=opencode"], forceV2);
    assert.equal(await fsp.readFile(queuePath, "utf8"), queueBefore);
  });
});
