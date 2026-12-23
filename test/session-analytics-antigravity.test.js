"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { runSql } = require("./helpers/sqlite-write");
const { buildSessionAnalytics, discoverSessionFiles, listSessionsForBrowser, resolveSessionSidecarPath, summarizeSessions, sessionsToCsv, resumeCommandFor } = require("../src/lib/session-analytics");
const { parseAntigravityIncremental, listAntigravityTranscripts, extractAntigravityGenInfo } = require("../src/lib/rollout");
const { readAntigravitySessions, parseAnnotationPbtxt, loadAntigravityMetadata } = require("../src/lib/antigravity-session");

const ID = "12345678-1234-4234-8234-123456789abc";
const AT = "2026-11-13T08:00:00Z";
const SECRET = "private prompt and tool arguments must never survive";
function vi(n) {
  let value = BigInt(n), bytes = [];
  do { let byte = Number(value & 127n); value >>= 7n; bytes.push(byte | (value ? 128 : 0)); } while (value);
  return Buffer.from(bytes);
}
function number(n, value) { return Buffer.concat([vi(n * 8), vi(value)]); }
function bytes(n, value) {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([vi(n * 8 + 2), vi(b.length), b]);
}
const stamp = (at = AT) => number(1, Date.parse(at) / 1000);
// ModelUsageStats wire contract: model=1, input=2, output=3,
// cache-write=4, cache-read=5, thinking=9, response=10, response-id=11.
function generation(input = 100, response = "response-a", linked = true, at = AT) {
  return bytes(1, Buffer.concat([
    bytes(19, "claude-opus-4-6"),
    bytes(4, Buffer.concat([number(1, 1026), number(2, input), number(3, 30), number(4, 5),
      number(5, 200), number(9, 10), number(10, 20), bytes(11, response)])),
    bytes(9, bytes(4, stamp(at))),
    ...(linked ? [bytes(20, Buffer.concat([bytes(1, "last_step_index"), bytes(2, "0")]))] : []),
  ]));
}
function unlinkedGenerationRow(index) {
  const at = new Date(Date.UTC(2026, 0, 1) + index * 30 * 60_000).toISOString();
  return "(" + index + ", X'" + generation(1, "unlinked-" + index, false, at).toString("hex") + "')";
}
function fixture(t, { variant = "antigravity-cli", transcript = false, empty = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-antigravity-session-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".gemini", variant);
  const db = path.join(root, "conversations", ID + ".db");
  fs.mkdirSync(path.dirname(db), { recursive: true });
  const metadata = Buffer.concat([bytes(1, bytes(1, "file:///repo/antigravity")), bytes(2, stamp())]);
  runSql(db, `CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB);
    INSERT INTO trajectory_metadata_blob VALUES ('metadata', X'${metadata.toString("hex")}');`);
  if (!empty) runSql(db, `INSERT INTO gen_metadata VALUES (0, X'${generation().toString("hex")}')`);
  let file = db;
  if (transcript) {
    file = path.join(root, "brain", ID, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      { type: "USER_INPUT", step_index: 0, created_at: AT, content: SECRET },
      { type: "PLANNER_RESPONSE", step_index: 1, created_at: AT, content: SECRET, thinking: SECRET, tool_calls: [{ name: "edit", arguments: SECRET }] },
    ].map(JSON.stringify).join("\n") + "\n");
  }
  return { home, root, db, file };
}
async function hourly(home, files, cursors = {}, options = {}) {
  const queuePath = path.join(home, "usage.jsonl");
  const result = await parseAntigravityIncremental({ ...options, sessionFiles: files, cursors, queuePath, source: "antigravity" });
  const latest = new Map(fs.readFileSync(queuePath, "utf8").trim().split("\n").filter(Boolean).map((l) => {
    const row = JSON.parse(l); return [row.source + "|" + row.model + "|" + row.hour_start, row];
  }));
  return { result, rows: [...latest.values()], queuePath };
}

test("native wire counters exclude the model enum and preserve the output split and cache writes", () => {
  const info = extractAntigravityGenInfo(generation());
  assert.equal(info.uncachedInput, 100);
  assert.equal(info.textOutput, 20);
  assert.equal(info.reasoningOutput, 10);
  assert.equal(info.cacheWrite, 5);
  assert.equal(info.responseId, "response-a");
});

for (const transcript of [false, true]) {
  test(`Antigravity ${transcript ? "transcript + db" : "db-only CLI"} has matching Usage and Sessions totals and safe resume`, async (t) => {
    const { home, file } = fixture(t, { transcript });
    const discovery = await discoverSessionFiles(home, { HOME: home }, { probeWsl: false });
    assert.deepEqual(discovery.antigravity, [file]);
    const cursors = {};
    const usage = await hourly(home, [file], cursors);
    assert.equal(usage.rows.reduce((sum, r) => sum + r.total_tokens, 0), 335);
    const rows = await buildSessionAnalytics({ home, force: true });
    const row = rows.find((r) => r.source === "antigravity");
    assert.equal(row.tokens.input_tokens, 100);
    assert.equal(row.tokens.reasoning_output_tokens, 10);
    assert.equal(row.tokens.output_tokens, 20);
    assert.equal(row.tokens.cache_creation_input_tokens, 5);
    assert.equal(row.total_tokens, 335);
    assert.equal(row.usage_precision, "reported");
    const browser = listSessionsForBrowser(rows).sessions.find((r) => r.source === "antigravity");
    assert.equal(browser.resume_command, `agy --conversation ${ID}`);
    assert.equal(browser.model_usage[0].model, "claude-opus-4-6");
    assert.equal(browser.usage_buckets[0].total_tokens, 335);
    assert.equal(JSON.stringify(rows).includes(SECRET), false);
    assert.equal(JSON.stringify(browser).includes(SECRET), false);
    const exported = JSON.stringify(summarizeSessions(rows)) + sessionsToCsv(rows);
    assert.equal(exported.includes(ID), false);
    assert.equal(exported.includes("/repo/antigravity"), false);
    const before = fs.readFileSync(usage.queuePath, "utf8");
    await hourly(home, [file], cursors);
    assert.equal(fs.readFileSync(usage.queuePath, "utf8"), before);
    const refreshed = await buildSessionAnalytics({ home, recheck: true });
    assert.equal(refreshed.filter((r) => r.source === "antigravity").length, 1);
    assert.equal(refreshed.find((r) => r.source === "antigravity").total_tokens, 335);
  });
}

test("discovery counts transcript and database once; desktop rows do not promise CLI resume", async (t) => {
  const { home, file } = fixture(t, { variant: "antigravity", transcript: true });
  assert.deepEqual(await listAntigravityTranscripts(path.join(home, ".gemini")), [file]);
  const rows = await buildSessionAnalytics({ home, force: true });
  assert.equal(listSessionsForBrowser(rows).sessions[0].resume_command, null);
  assert.equal(resumeCommandFor("antigravity", "bad;id", "antigravity-cli"), null);
  assert.equal((await readAntigravitySessions([file, file])).length, 1);
});

test("empty CLI conversation is visible as unavailable usage", async (t) => {
  const { home } = fixture(t, { empty: true });
  const rows = await buildSessionAnalytics({ home, force: true });
  const row = listSessionsForBrowser(rows).sessions[0];
  assert.equal(row.source, "antigravity");
  assert.equal(row.usage_precision, "unavailable");
  assert.equal(row.usage_is_incomplete, true);
  assert.equal(row.resume_command, `agy --conversation ${ID}`);
});

test("native generations with the same response id are counted once", async (t) => {
  const { home, db } = fixture(t);
  runSql(db, `INSERT INTO gen_metadata VALUES (1, X'${generation().toString("hex")}')`);
  const rows = await readAntigravitySessions([db]);
  assert.equal(rows[0].tokens.total_tokens, 335);
  assert.equal(rows[0].model_calls, 1);
  const usage = await hourly(home, [db]);
  assert.equal(usage.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
});

test("a corrupt optional CLI workspace cache does not hide valid usage", async (t) => {
  const { root, db } = fixture(t);
  runSql(db, "DELETE FROM trajectory_metadata_blob");
  fs.mkdirSync(path.join(root, "cache"), { recursive: true });
  for (const value of ["{incomplete", "null", JSON.stringify([ID]), JSON.stringify({ "relative/path": ID })]) {
    fs.writeFileSync(path.join(root, "cache", "last_conversations.json"), value);
    const [row] = await readAntigravitySessions([db]);
    assert.equal(row.tokens.total_tokens, 335);
    assert.equal(row.project_ref, null);
  }
});

test("a long transcript does not exceed the JavaScript argument limit", async (t) => {
  const { file } = fixture(t, { transcript: true });
  const record = JSON.stringify({ type: "GENERIC", created_at: AT });
  fs.appendFileSync(file, (record + "\n").repeat(150_000));
  const [row] = await readAntigravitySessions([file]);
  assert.equal(row.tokens.total_tokens, 335);
  assert.equal(row.started_at, AT.replace("Z", ".000Z"));
});

test("status detects a db-only Antigravity CLI install", (t) => {
  const { home } = fixture(t);
  const { execFileSync } = require("node:child_process");
  const result = execFileSync(process.execPath, [path.join(__dirname, "..", "bin", "tracker.js"), "status"], {
    encoding: "utf8", timeout: 30_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData"),
      GEMINI_HOME: path.join(home, ".gemini"), CODEX_HOME: path.join(home, ".codex"),
      TOKENTRACKER_WSL_MODE: "native-only" },
  });
  assert.match(result, /- Antigravity: .*found/);
});

test("WSL native reads clean up their snapshot on success and failure", async (t) => {
  const { db } = fixture(t);
  const wsl = require("../src/lib/wsl-probe");
  const { readAntigravityNativeSession } = require("../src/lib/antigravity-native");
  let cleaned = 0;
  t.mock.method(wsl, "isUncPath", () => true);
  t.mock.method(wsl, "snapshotSqliteDb", (source) => {
    assert.equal(source, db);
    return { path: db, cleanup() { cleaned++; } };
  });
  const session = await readAntigravityNativeSession(db);
  assert.equal(session.events.length, 1);
  assert.equal(cleaned, 1);
  fs.writeFileSync(db, "invalid sqlite");
  await assert.rejects(readAntigravityNativeSession(db));
  assert.equal(cleaned, 2);
});

for (const host of ["wsl$", "wsl.localhost"]) {
  test("WSL workspace URLs preserve encoded names and the " + host + " distro root", async (t) => {
    const { db } = fixture(t, { variant: "antigravity-ide" });
    const wsl = require("../src/lib/wsl-probe");
    const { readAntigravityNativeSession } = require("../src/lib/antigravity-native");
    const metadata = Buffer.concat([
      bytes(1, bytes(1, "file:///home/user/repo%20name/%E4%B8%AD%E6%96%87")), bytes(2, stamp()),
    ]);
    runSql(db, "UPDATE trajectory_metadata_blob SET data=X'" + metadata.toString("hex") + "'");
    const source = "//" + host + "/Ubuntu/home/user/.gemini/antigravity-ide/conversations/" + ID + ".db";
    t.mock.method(wsl, "snapshotSqliteDb", (original) => {
      assert.equal(original, source);
      return { path: db, cleanup() {} };
    });
    const session = await readAntigravityNativeSession(source);
    assert.equal(session.cwd, path.win32.join("//" + host + "/Ubuntu", "home", "user", "repo name", "中文"));
  });
}

test("WSL snapshots do not re-anchor a recorded Windows drive URL", async (t) => {
  const { db } = fixture(t);
  const wsl = require("../src/lib/wsl-probe");
  const { readAntigravityNativeSession } = require("../src/lib/antigravity-native");
  const metadata = Buffer.concat([bytes(1, bytes(1, "file:///C:/repo%20name")), bytes(2, stamp())]);
  runSql(db, "UPDATE trajectory_metadata_blob SET data=X'" + metadata.toString("hex") + "'");
  const source = "//wsl.localhost/Ubuntu/home/user/.gemini/antigravity-cli/conversations/" + ID + ".db";
  t.mock.method(wsl, "snapshotSqliteDb", () => ({ path: db, cleanup() {} }));
  const session = await readAntigravityNativeSession(source);
  assert.equal(session.cwd, process.platform === "win32" ? path.win32.join("C:/", "repo name") : "/C:/repo name");
});

test("a partial transcript tail keeps the readable batch and is picked up when completed", async (t) => {
  const { home, file, db } = fixture(t, { transcript: true });
  const controlDb = path.join(home, ".gemini", "antigravity", "conversations", "control-session.db");
  fs.mkdirSync(path.dirname(controlDb), { recursive: true });
  fs.copyFileSync(db, controlDb);
  runSql(controlDb, "UPDATE gen_metadata SET data=X'" + generation(50, "response-control").toString("hex") + "'");
  const nextAt = "2026-11-13T08:01:00Z";
  const pending = JSON.stringify({ type: "USER_INPUT", created_at: nextAt, content: SECRET });
  fs.appendFileSync(file, pending.slice(0, -1));
  const rows = await buildSessionAnalytics({ home, force: true });
  assert.equal(rows.length, 2);
  assert.equal(rows.skippedFiles, 0);
  assert.equal(rows.reduce((sum, row) => sum + row.total_tokens, 0), 620);
  const cli = rows.find((row) => row.antigravity_variant === "antigravity-cli");
  assert.equal(cli.turns, 1);
  assert.equal(cli.ended_at, AT.replace("Z", ".000Z"));
  fs.appendFileSync(file, "}\n");
  const refreshed = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(refreshed.length, 2);
  const updated = refreshed.find((row) => row.antigravity_variant === "antigravity-cli");
  assert.equal(updated.turns, 2);
  assert.equal(updated.ended_at, nextAt.replace("Z", ".000Z"));
  assert.equal(updated.total_tokens, 335);
  assert.equal(JSON.stringify(refreshed).includes(SECRET), false);
});

test("turn metadata stops at the same malformed record as the Usage parser", async (t) => {
  const { file } = fixture(t, { transcript: true });
  fs.appendFileSync(file, "{broken\n" + JSON.stringify({
    type: "USER_INPUT", created_at: "2026-11-13T08:02:00Z", content: SECRET,
  }) + "\n");
  const [row] = await readAntigravitySessions([file]);
  assert.equal(row.turns, 1);
  assert.equal(row.tokens.total_tokens, 335);
  assert.equal(row.ended_at, AT.replace("Z", ".000Z"));
});

test("the reader revision repairs cached Antigravity metadata without source file changes", async (t) => {
  const { home } = fixture(t);
  const [original] = await buildSessionAnalytics({ home, force: true });
  const sidecar = resolveSessionSidecarPath(home);
  fs.writeFileSync(sidecar, JSON.stringify({ ...original, project_ref: "/stale-workspace" }) + "\n");
  const metaPath = sidecar + ".meta.json";
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  delete meta.antigravity_session_version;
  for (const entry of Object.values(meta.files)) entry.stat_key = entry.stat_key.replace(/^v1:/, "");
  fs.writeFileSync(metaPath, JSON.stringify(meta));
  const [refreshed] = await buildSessionAnalytics({ home });
  assert.equal(refreshed.project_ref, original.project_ref);
  assert.equal(refreshed.total_tokens, 335);
});

test("switching between db-only and transcript-backed discovery never bills a cascade twice", async (t) => {
  const { home, root, db } = fixture(t);
  const cursors = {};
  await hourly(home, [db], cursors);
  const transcript = path.join(root, "brain", ID, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: AT, content: SECRET }) + "\n");
  const files = await listAntigravityTranscripts(path.join(home, ".gemini"));
  assert.deepEqual(files, [transcript]);
  const switched = await hourly(home, files, cursors);
  assert.equal(switched.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
  fs.unlinkSync(transcript);
  const fallback = await hourly(home, await listAntigravityTranscripts(path.join(home, ".gemini")), cursors);
  assert.equal(fallback.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
  // Usage keeps its canonical cursor when only the database remains.
  assert.deepEqual(Object.keys(cursors.files), [transcript]);
});

test("an empty transcript keeps sibling database usage instead of zeroing the ledger", async (t) => {
  const { home, root, db } = fixture(t);
  const cursors = {};
  await hourly(home, [db], cursors);
  const transcript = path.join(root, "brain", ID, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "");
  const files = await listAntigravityTranscripts(path.join(home, ".gemini"));
  assert.deepEqual(files, [transcript]);
  const switched = await hourly(home, files, cursors);
  assert.equal(switched.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
  const [session] = await readAntigravitySessions([transcript]);
  assert.equal(session.tokens.total_tokens, 335);
  assert.equal(session.usage_precision, "reported");
  assert.equal(JSON.stringify(switched.rows).includes(SECRET), false);
});

function shiftStep(blob, step) {
  const marker = Buffer.from(bytes(20, Buffer.concat([
    bytes(1, "last_step_index"), bytes(2, "0"),
  ]))).toString("hex");
  return blob.toString("hex").replace(marker, Buffer.from(bytes(20, Buffer.concat([
    bytes(1, "last_step_index"), bytes(2, String(step)),
  ]))).toString("hex"));
}

test("a transcript bills uncovered sibling generations once and does not rebill covered steps", async (t) => {
  const { home, db, file } = fixture(t, { transcript: true });
  const covered = generation();
  const uncovered = generation(40, "response-b");
  const shifted = shiftStep(uncovered, 4);
  runSql(db, "DELETE FROM gen_metadata; INSERT INTO gen_metadata VALUES (0, X'" + covered.toString("hex")
    + "'), (1, X'" + shifted + "')");
  const cursors = {};
  const usage = await hourly(home, [file], cursors);
  assert.equal(usage.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335 + 275);
  const saved = fs.readFileSync(usage.queuePath, "utf8");
  await hourly(home, [file], cursors);
  assert.equal(fs.readFileSync(usage.queuePath, "utf8"), saved);
  const [session] = await readAntigravitySessions([file]);
  assert.equal(session.tokens.total_tokens, 335 + 275);
  assert.equal(session.model_calls, 2);
  assert.equal(session.usage_precision, "reported");
  assert.equal(JSON.stringify(session).includes(SECRET), false);
});

test("a malformed record stops coverage at the cursor instead of hiding later native usage", async (t) => {
  const { home, db, file } = fixture(t, { transcript: true });
  runSql(db, "DELETE FROM gen_metadata; INSERT INTO gen_metadata VALUES (0, X'" + generation().toString("hex")
    + "'), (1, X'" + shiftStep(generation(40, "response-b"), 4) + "')");
  fs.appendFileSync(file, "{broken\n" + JSON.stringify({
    type: "PLANNER_RESPONSE", step_index: 5, created_at: AT, content: SECRET,
  }) + "\n");
  const cursors = {};
  const usage = await hourly(home, [file], cursors);
  assert.equal(usage.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335 + 275);
  const [session] = await readAntigravitySessions([file]);
  assert.equal(session.tokens.total_tokens, 335 + 275);
  assert.equal(session.turns, 1);
});

test("appending a planner response retracts the usage previously supplemented for that step", async (t) => {
  const { home, db, file } = fixture(t, { transcript: true });
  runSql(db, "DELETE FROM gen_metadata; INSERT INTO gen_metadata VALUES (0, X'" + generation().toString("hex")
    + "'), (1, X'" + shiftStep(generation(40, "response-b"), 4) + "')");
  const cursors = {};
  const first = await hourly(home, [file], cursors);
  assert.equal(first.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335 + 275);
  const before = fs.statSync(db).mtimeMs;
  fs.appendFileSync(file, JSON.stringify({
    type: "PLANNER_RESPONSE", step_index: 5, created_at: AT, content: SECRET,
  }) + "\n");
  assert.equal(fs.statSync(db).mtimeMs, before);
  const appended = await hourly(home, [file], cursors);
  assert.equal(appended.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335 + 275);
  const saved = fs.readFileSync(first.queuePath, "utf8");
  await hourly(home, [file], cursors);
  assert.equal(fs.readFileSync(first.queuePath, "utf8"), saved);
});

test("ordinary appends preserve supplements until each planner response arrives, including after restart", async (t) => {
  const { home, db, file } = fixture(t, { transcript: true });
  runSql(db, "DELETE FROM gen_metadata; INSERT INTO gen_metadata VALUES (0, X'" + generation().toString("hex")
    + "'), (1, X'" + shiftStep(generation(40, "response-b"), 4)
    + "'), (2, X'" + shiftStep(generation(20, "response-c"), 8) + "')");
  let cursors = {};
  const expected = 335 + 275 + 255;
  const first = await hourly(home, [file], cursors);
  assert.equal(first.rows.reduce((sum, row) => sum + row.total_tokens, 0), expected);
  assert.deepEqual(cursors.files[file].supplementedSteps, [5, 9]);

  for (const step of [5, 9]) {
    fs.appendFileSync(file, JSON.stringify({ type: "USER_INPUT", step_index: step - 1, created_at: AT, content: SECRET }) + "\n");
    const ordinary = await hourly(home, [file], cursors);
    assert.equal(ordinary.rows.reduce((sum, row) => sum + row.total_tokens, 0), expected);
    assert.deepEqual(cursors.files[file].supplementedSteps, step === 5 ? [5, 9] : [9]);
    // The next CLI invocation reloads only the persisted cursor, not parser state.
    cursors = JSON.parse(JSON.stringify(cursors));
    fs.appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", step_index: step, created_at: AT, content: SECRET }) + "\n");
    const covered = await hourly(home, [file], cursors);
    assert.equal(covered.rows.reduce((sum, row) => sum + row.total_tokens, 0), expected);
    assert.deepEqual(cursors.files[file].supplementedSteps, step === 5 ? [9] : undefined);
  }
  const saved = fs.readFileSync(first.queuePath, "utf8");
  await hourly(home, [file], cursors);
  assert.equal(fs.readFileSync(first.queuePath, "utf8"), saved);
  const [session] = await readAntigravitySessions([file]);
  assert.equal(session.tokens.total_tokens, expected);
});

for (const partial of [false, true]) {
  test("a zero-line " + (partial ? "partial" : "empty") + " transcript cursor does not supplement native usage twice", async (t) => {
    const { home, db, file } = fixture(t, { transcript: true });
    const user = JSON.stringify({ type: "USER_INPUT", step_index: 0, created_at: AT, content: SECRET });
    fs.writeFileSync(file, partial ? user.slice(0, -1) : "");
    let cursors = {};
    const first = await hourly(home, [file], cursors);
    assert.equal(first.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
    assert.equal(cursors.files[file].lastLine, 0);
    const dbMtime = fs.statSync(db).mtimeMs;

    fs.appendFileSync(file, partial ? "}\n" : user + "\n");
    const appended = await hourly(home, [file], cursors);
    assert.equal(fs.statSync(db).mtimeMs, dbMtime);
    assert.equal(appended.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
    assert.equal(appended.result.bucketsQueued, 0);
    assert.deepEqual(cursors.files[file].supplementedSteps, [1]);
    cursors = JSON.parse(JSON.stringify(cursors));
    const saved = fs.readFileSync(first.queuePath, "utf8");
    await hourly(home, [file], cursors);
    assert.equal(fs.readFileSync(first.queuePath, "utf8"), saved);

    fs.appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: AT, content: SECRET }) + "\n");
    const covered = await hourly(home, [file], cursors);
    assert.equal(covered.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
    assert.equal(cursors.files[file].supplementedSteps, undefined);
    const [session] = await readAntigravitySessions([file]);
    assert.equal(session.tokens.total_tokens, 335);
  });
}

test("an empty transcript cursor retracts supplemented usage once the planner step arrives", async (t) => {
  const { home, root, db } = fixture(t);
  const transcript = path.join(root, "brain", ID, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "");
  const cursors = {};
  const first = await hourly(home, [transcript], cursors);
  assert.equal(first.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
  assert.equal(cursors.files[transcript].size, 0);
  fs.appendFileSync(transcript, JSON.stringify({
    type: "PLANNER_RESPONSE", step_index: 1, created_at: AT, content: SECRET,
  }) + "\n");
  assert.equal(fs.statSync(db).mtimeMs, fs.statSync(db).mtimeMs);
  const appended = await hourly(home, [transcript], cursors);
  assert.equal(appended.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
});

for (const force of [false, true]) {
  test("a previously scanned Antigravity directory stays incomplete on a temporary ENOENT, force=" + force, async (t) => {
    const { home, root, db } = fixture(t, { transcript: true });
    const brain = path.join(root, "brain");
    const conversations = path.join(root, "conversations");
    const complete = await buildSessionAnalytics({ home, force: true });
    assert.equal(complete.find((row) => row.source === "antigravity").total_tokens, 335);
    const sidecar = resolveSessionSidecarPath(home);
    const metaPath = sidecar + ".meta.json";
    const recorded = JSON.parse(fs.readFileSync(metaPath, "utf8")).antigravity_files;
    assert.equal(recorded.length, 1);
    assert.match(recorded[0], /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(metaPath, "utf8").includes(home), false);
    const sidecarBefore = fs.readFileSync(sidecar, "utf8");
    const metaBefore = fs.readFileSync(metaPath, "utf8");
    fs.renameSync(brain, brain + "-offline");
    fs.renameSync(conversations, conversations + "-offline");
    const retained = await buildSessionAnalytics({ home, force, cacheTtlMs: 0 });
    assert.equal(retained.find((row) => row.source === "antigravity")?.total_tokens, 335);
    assert.equal(retained.incompleteDirs.length, 1);
    assert.equal(fs.readFileSync(sidecar, "utf8"), sidecarBefore);
    assert.equal(fs.readFileSync(metaPath, "utf8"), metaBefore);

    fs.renameSync(brain + "-offline", brain);
    fs.renameSync(conversations + "-offline", conversations);
    runSql(db, "UPDATE gen_metadata SET data=X'" + generation(150).toString("hex") + "'");
    const recovered = await buildSessionAnalytics({ home, force, cacheTtlMs: 0 });
    assert.equal(recovered.find((row) => row.source === "antigravity").total_tokens, 385);
    assert.equal(recovered.incompleteDirs.length, 0);
  });
}

test("a never-installed Antigravity variant stays an empty inventory", async (t) => {
  const { home } = fixture(t);
  const discovered = await discoverSessionFiles(home, { HOME: home }, { probeWsl: false });
  assert.equal(discovered.incomplete.length, 0);
  assert.equal(discovered.antigravity.length, 1);
});

test("a failed native read retains the last complete sidecar and retries unchanged files", async (t) => {
  const { home, db } = fixture(t);
  await buildSessionAnalytics({ home, force: true });
  const sidecar = resolveSessionSidecarPath(home);
  const original = fs.readFileSync(sidecar, "utf8");
  const dbBytes = fs.readFileSync(db);
  fs.writeFileSync(db, "not a sqlite database");
  const partial = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(partial.find((r) => r.source === "antigravity").total_tokens, 335);
  assert.equal(partial.skippedFiles, 1);
  assert.equal(fs.readFileSync(sidecar, "utf8"), original);
  fs.writeFileSync(db, dbBytes);
  const recovered = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(recovered.skippedFiles, 0);
  assert.equal(recovered.find((r) => r.source === "antigravity").total_tokens, 335);
});

test("extractor revision corrects old model-enum input without duplicating the next sync", async (t) => {
  const { home, file } = fixture(t, { transcript: true });
  const cursors = {};
  const first = await hourly(home, [file], cursors);
  const previous = cursors.files[file];
  previous.extractorRevision = 2;
  // Recreate the previous extractor's ledger: +1026 enum tokens per call.
  for (const contribution of Object.values(previous.contributions)) {
    contribution.totals.input_tokens += 1026;
    contribution.totals.total_tokens += 1026;
    contribution.totals.billable_total_tokens += 1026;
  }
  for (const bucket of Object.values(cursors.hourly.buckets)) {
    bucket.totals.input_tokens += 1026;
    bucket.totals.total_tokens += 1026;
    bucket.totals.billable_total_tokens += 1026;
  }
  const corrected = await hourly(home, [file], cursors);
  assert.equal(corrected.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
  const saved = fs.readFileSync(first.queuePath, "utf8");
  await hourly(home, [file], cursors);
  assert.equal(fs.readFileSync(first.queuePath, "utf8"), saved);
});

test("the local Sessions endpoint exposes Antigravity details and CLI resume without bodies", async (t) => {
  const { home } = fixture(t);
  const originalHome = os.homedir;
  os.homedir = () => home;
  try {
    const { createLocalApiHandler } = require("../src/lib/local-api");
    const handler = createLocalApiHandler({ queuePath: path.join(home, "queue.jsonl") });
    const url = new URL("http://localhost/functions/tokentracker-sessions?refresh=1&from=2026-11-13&to=2026-11-13&tz=UTC");
    const chunks = [];
    const response = {
      statusCode: 200, setHeader() {}, writeHead(code) { this.statusCode = code; },
      write(value) { chunks.push(value); }, end(value) { if (value) chunks.push(value); },
    };
    await handler({ method: "GET", url: url.pathname + url.search, headers: { host: "localhost" } }, response, url);
    assert.equal(response.statusCode, 200);
    const payload = JSON.parse(chunks.join(""));
    assert.equal(payload.sessions[0].source, "antigravity");
    assert.equal(payload.sessions[0].input_tokens, 100);
    assert.equal(payload.sessions[0].reasoning_output_tokens, 10);
    assert.equal(payload.sessions[0].resume_command, `agy --conversation ${ID}`);
    assert.equal(chunks.join("").includes(SECRET), false);
  } finally {
    os.homedir = originalHome;
  }
});


test("unlinked native usage survives an empty transcript, restart and project reconciliation", async (t) => {
  const { home, root, db } = fixture(t);
  runSql(db, "UPDATE gen_metadata SET data = X'" + generation(100, "unlinked", false).toString("hex") + "'");
  fs.mkdirSync(path.join(home, ".git"));
  fs.writeFileSync(path.join(home, ".git", "config"), '[remote "origin"]\n url = https://github.com/acme/alpha.git\n');
  let cursors = {};
  const queuePath = path.join(home, "usage.jsonl");
  const projectQueuePath = path.join(home, "project.jsonl");
  const parse = (file) => parseAntigravityIncremental({
    sessionFiles: [file], cursors, queuePath, projectQueuePath,
    publicRepoResolver: async () => ({ projectKey: "acme/alpha", projectRef: "https://github.com/acme/alpha", status: "public_verified" }),
  });
  await parse(db);
  const transcript = path.join(root, "brain", ID, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "");
  await parse(transcript);
  for (const file of [queuePath, projectQueuePath]) {
    const rows = fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(rows.at(-1).total_tokens, 335);
  }
  const before = fs.readFileSync(queuePath, "utf8");
  cursors = JSON.parse(JSON.stringify(cursors));
  await parse(transcript);
  assert.equal(fs.readFileSync(queuePath, "utf8"), before);
  assert.equal((await readAntigravitySessions([transcript]))[0].tokens.total_tokens, 335);
});

test("a zero-line unlinked capped ledger defers incomplete discovery and rebuilds after a database change", async (t) => {
  const { home, db, file } = fixture(t, { transcript: true, empty: true });
  fs.writeFileSync(file, "");
  const count = 4097;
  const values = Array.from({ length: count }, (_, index) => unlinkedGenerationRow(index));
  runSql(db, "INSERT INTO gen_metadata VALUES " + values.join(","));
  const cursors = {};
  const first = await hourly(home, [file], cursors);
  const expected = count * 236;
  assert.equal(first.rows.reduce((sum, row) => sum + row.total_tokens, 0), expected);
  assert.equal(cursors.files[file].lastLine, 0);
  assert.equal(cursors.files[file].supplementedSteps, undefined);
  assert.equal(cursors.files[file].contributionsComplete, false);
  assert.equal(Object.keys(cursors.files[file].contributions).length, 4096);

  runSql(db, "PRAGMA user_version = 1");
  const cursorBefore = JSON.stringify(cursors.files[file]);
  const queueBefore = fs.readFileSync(first.queuePath, "utf8");
  const deferred = await parseAntigravityIncremental({
    sessionFiles: [file], cursors, queuePath: first.queuePath, source: "antigravity", inventoryComplete: false,
  });
  assert.equal(deferred.bucketsQueued, 0);
  assert.equal(JSON.stringify(cursors.files[file]), cursorBefore);
  assert.equal(fs.readFileSync(first.queuePath, "utf8"), queueBefore);

  const rebuilt = await hourly(home, [file], cursors);
  assert.equal(rebuilt.rows.reduce((sum, row) => sum + row.total_tokens, 0), expected);
  const saved = fs.readFileSync(first.queuePath, "utf8");
  await hourly(home, [file], JSON.parse(JSON.stringify(cursors)));
  assert.equal(fs.readFileSync(first.queuePath, "utf8"), saved);
});

for (const scenario of ["complete", "incomplete", "read-failure"]) {
  test("a capped-ledger database change after preflight is safe: " + scenario, async (t) => {
    const { home, root, db, file } = fixture(t, { transcript: true, empty: true });
    fs.writeFileSync(file, "");
    const control = path.join(root, "conversations", "control.db");
    fs.copyFileSync(db, control);
    runSql(control, "INSERT INTO gen_metadata VALUES (0, X'" + generation(100, "control-response").toString("hex") + "')");
    const count = 4097;
    runSql(db, "INSERT INTO gen_metadata VALUES " + Array.from({ length: count }, (_, index) => unlinkedGenerationRow(index)).join(","));
    const files = [control, file];
    const cursors = {};
    const first = await hourly(home, files, cursors);
    assert.equal(first.rows.reduce((sum, row) => sum + row.total_tokens, 0), count * 236 + 335);
    assert.equal(cursors.files[file].contributionsComplete, false);
    const cursorBefore = JSON.stringify(cursors.files[file]);
    const stateBefore = JSON.stringify(cursors);
    const queueBefore = fs.readFileSync(first.queuePath, "utf8");

    // This earlier file updates the private working state before the capped
    // file discovers a database change. A restart must discard that work too.
    runSql(control, "UPDATE gen_metadata SET data=X'" + generation(150, "control-response").toString("hex") + "'");
    const stat = fs.promises.stat;
    let transcriptStats = 0, writes = 0;
    t.mock.method(fs.promises, "stat", async function (target, ...args) {
      const result = await stat.call(this, target, ...args);
      // First stat: preflight. Second stat: main loop, after preflight passed.
      if (target === file && ++transcriptStats === 2) {
        runSql(db, "INSERT INTO gen_metadata VALUES " + unlinkedGenerationRow(count));
        writes++;
        // DB-only cascades are now read through SQLite, never as text files.
        if (scenario === "read-failure") fs.writeFileSync(control, "not SQLite");
      }
      return result;
    });
    if (scenario === "read-failure") {
      await assert.rejects(hourly(home, files, cursors), /SQLite is unavailable/);
      assert.equal(writes, 1);
      assert.equal(JSON.stringify(cursors), stateBefore);
      assert.equal(fs.readFileSync(first.queuePath, "utf8"), queueBefore);
      return;
    }

    const inventoryComplete = scenario === "complete";
    const raced = await hourly(home, files, cursors, { inventoryComplete });
    assert.equal(writes, 1);
    assert.equal(raced.rows.reduce((sum, row) => sum + row.total_tokens, 0), (count + (inventoryComplete ? 1 : 0)) * 236 + 385);
    assert.equal(raced.result.filesProcessed, inventoryComplete ? 2 : 1);
    if (!inventoryComplete) assert.equal(JSON.stringify(cursors.files[file]), cursorBefore);
    const recovered = await hourly(home, files, cursors);
    assert.equal(recovered.rows.reduce((sum, row) => sum + row.total_tokens, 0), (count + 1) * 236 + 385);
    const saved = fs.readFileSync(first.queuePath, "utf8");
    await hourly(home, files, JSON.parse(JSON.stringify(cursors)));
    assert.equal(fs.readFileSync(first.queuePath, "utf8"), saved);
  });
}

for (const reportedFirst of [false, true]) {
  test("context-only aliases resolve reported usage before step linkage, reportedFirst=" + reportedFirst, async (t) => {
    const { home, db, file } = fixture(t, { transcript: true, empty: true });
    const contextOnly = bytes(1, Buffer.concat([
      bytes(19, "claude-opus-4-6"), bytes(4, bytes(11, "same-response")),
      bytes(9, bytes(10, number(1, 100))),
      bytes(20, Buffer.concat([bytes(1, "last_step_index"), bytes(2, "0")])),
    ]));
    const records = [contextOnly.toString("hex"), shiftStep(generation(100, "same-response"), 4)];
    if (reportedFirst) records.reverse();
    runSql(db, "INSERT INTO gen_metadata VALUES " + records.map((hex, index) => "(" + index + ", X'" + hex + "')").join(","));
    let cursors = {};
    const first = await hourly(home, [file], cursors);
    assert.equal(first.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
    cursors = JSON.parse(JSON.stringify(cursors));
    fs.appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 5, created_at: AT, content: SECRET }) + "\n");
    const appended = await hourly(home, [file], cursors);
    assert.equal(appended.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
    const [session] = await readAntigravitySessions([file]);
    const [native] = await readAntigravitySessions([db]);
    assert.equal(session.tokens.total_tokens, native.tokens.total_tokens);
    assert.equal(session.usage_precision, "reported");
    assert.equal(session.model_calls, 1);
    assert.equal(JSON.stringify(session).includes(SECRET), false);
  });
}

for (const initialSteps of [[], [1], [1, 5]]) {
  test("response identity is shared across supplementation and appended aliases: " + initialSteps, async (t) => {
    const { home, db, file } = fixture(t, { transcript: true });
    runSql(db, "INSERT INTO gen_metadata VALUES (1, X'" + shiftStep(generation(), 4) + "')");
    const planner = (step) => JSON.stringify({ type: "PLANNER_RESPONSE", step_index: step, created_at: AT, content: SECRET }) + "\n";
    fs.writeFileSync(file, initialSteps.map(planner).join(""));
    let cursors = {};
    let result = await hourly(home, [db], cursors);
    assert.equal(result.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
    result = await hourly(home, [file], cursors);
    assert.equal(result.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
    for (const step of [5, 1].filter((step) => !initialSteps.includes(step))) {
      cursors = JSON.parse(JSON.stringify(cursors));
      fs.appendFileSync(file, planner(step));
      result = await hourly(home, [file], cursors);
      assert.equal(result.rows.reduce((sum, row) => sum + row.total_tokens, 0), 335);
    }
    assert.equal((await readAntigravitySessions([file]))[0].tokens.total_tokens, 335);
    const before = fs.readFileSync(result.queuePath, "utf8");
    await hourly(home, [file], JSON.parse(JSON.stringify(cursors)));
    assert.equal(fs.readFileSync(result.queuePath, "utf8"), before);
  });
}

for (const legacy of [false, true]) {
  test("missing observed database retains complete sidecar across reload, force and recheck: " + legacy, async (t) => {
    const { home, db } = fixture(t, { transcript: true });
    await buildSessionAnalytics({ home, force: true });
    const sidecar = resolveSessionSidecarPath(home);
    const metaPath = sidecar + ".meta.json";
    if (legacy) {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      delete meta.antigravity_observed_databases;
      meta.antigravity_session_version = 1;
      fs.writeFileSync(metaPath, JSON.stringify(meta));
    }
    const before = fs.readFileSync(sidecar, "utf8");
    const metaBefore = fs.readFileSync(metaPath, "utf8");
    const dbBytes = fs.readFileSync(db);
    fs.unlinkSync(db);
    for (const options of [{ recheck: true }, { force: true }, { recheck: true }]) {
      delete require.cache[require.resolve("../src/lib/session-analytics")];
      const build = require("../src/lib/session-analytics").buildSessionAnalytics;
      const rows = await build({ home, ...options });
      assert.equal(rows.find((row) => row.source === "antigravity").total_tokens, 335);
      assert.equal(rows.skippedFiles, 1);
      assert.equal(fs.readFileSync(sidecar, "utf8"), before);
      assert.equal(fs.readFileSync(metaPath, "utf8"), metaBefore);
      assert.equal(fs.existsSync(metaPath + ".antigravity-incomplete"), true);
    }
    fs.writeFileSync(db, dbBytes);
    assert.equal((await buildSessionAnalytics({ home, recheck: true })).skippedFiles, 0);
    assert.equal(fs.existsSync(metaPath + ".antigravity-incomplete"), false);
  });
}

test("a transcript that never had an observed database can still estimate", async (t) => {
  const { home, db } = fixture(t, { transcript: true });
  fs.unlinkSync(db);
  const rows = await buildSessionAnalytics({ home, force: true });
  assert.equal(rows.find((row) => row.source === "antigravity").usage_precision, "estimated");
});


test("an observed empty database remains required on a forced refresh", async (t) => {
  const { home, db } = fixture(t, { transcript: true, empty: true });
  await buildSessionAnalytics({ home, force: true });
  fs.unlinkSync(db);
  const rows = await buildSessionAnalytics({ home, force: true });
  assert.equal(rows.skippedFiles, 1);
});

for (const invalidAt of [undefined, "invalid"]) {
  test("unbillable response aliases remain eligible for native fallback and later valid aliases: " + invalidAt, async (t) => {
    const { home, db, file } = fixture(t, { transcript: true });
    runSql(db, "INSERT INTO gen_metadata VALUES (1, X'" + shiftStep(generation(), 4).toString("hex") + "')");
    const planner = (step, at) => JSON.stringify({ type: "PLANNER_RESPONSE", step_index: step, created_at: at, content: SECRET }) + "\n";
    // Both aliases already occur in the persisted prefix, but neither was billed.
    const invalid = planner(1, invalidAt) + planner(5, invalidAt);
    const valid = planner(5, AT);
    const tokens = (result) => result.rows.reduce((sum, row) => sum + row.total_tokens, 0);
    // A fresh full parse must not let the first invalid alias consume the ID.
    fs.writeFileSync(file, invalid + valid);
    assert.equal((await readAntigravitySessions([file]))[0].tokens.total_tokens, 335);
    fs.writeFileSync(file, invalid);
    let cursors = {};
    let result = await hourly(home, [db], cursors);
    assert.equal(tokens(result), 335);
    result = await hourly(home, [file], cursors);
    assert.equal(tokens(result), 335);
    assert.equal((await readAntigravitySessions([file]))[0].tokens.total_tokens, 335);
    cursors = JSON.parse(JSON.stringify(cursors));
    fs.appendFileSync(file, valid);
    result = await hourly(home, [file], cursors);
    assert.equal(tokens(result), 335);
    assert.equal((await readAntigravitySessions([file]))[0].tokens.total_tokens, 335);
    const before = fs.readFileSync(result.queuePath, "utf8");
    await hourly(home, [file], JSON.parse(JSON.stringify(cursors)));
    assert.equal(fs.readFileSync(result.queuePath, "utf8"), before);
  });
}

test("parseAnnotationPbtxt handles UTF-8, octal escapes, nested titles, side questions, and unterminated quotes", () => {
  const sample = [
    'nested { title: "ignored_nested" }',
    'title: "Alpha \\"Quoted\\" " "\\344\\270\\255\\346\\226\\207"',
    'last_user_view_time: { seconds: 1797581882 nanos: 741000000 }',
    'side_question_cascade_ids: "sq-only"',
    'side_question_titles: { key: "sq-1" value: "First \\"Side\\"" }',
    'side_question_titles: { value: "Second \\346\\265\\213\\350\\257\\225" key: "sq-2" }',
    'side_question_titles: { key: "sq-3"\n  value: "Real Value"\n  # value: "Commented Value"\n}',
    'side_question_cascade_ids: "sq-1"',
  ].join("\n");
  const parsed = parseAnnotationPbtxt(sample);
  assert.equal(parsed.title, 'Alpha "Quoted" 中文');
  const sq = new Map(parsed.sideQuestions.map((item) => [item.id, item.title]));
  assert.equal(sq.get("sq-only"), null);
  assert.equal(sq.get("sq-1"), 'First "Side"');
  assert.equal(sq.get("sq-2"), "Second 测试");
  assert.equal(sq.get("sq-3"), "Real Value");

  const nestedOnly = parseAnnotationPbtxt('meta { title: "not_top_level" }');
  assert.equal(nestedOnly.title, null);
  assert.deepEqual(nestedOnly.sideQuestions, []);

  const unterminated = parseAnnotationPbtxt('title: "unterminated');
  assert.equal(unterminated.title, "unterminated");
});

test("Antigravity loads legacy summary titles, prefers live pbtxt renames incrementally, and cleans WSL snapshots", async (t) => {
  const { home, root, file } = fixture(t, { variant: "antigravity", transcript: true });
  const summariesDb = path.join(root, "conversation_summaries.db");
  // Legacy 2-column schema without parent_conversation_id or agent_name, plus preview that must never leak.
  runSql(summariesDb, `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT);
    INSERT INTO conversation_summaries VALUES ('${ID}', 'Summary DB Title', '${SECRET}');
  `);

  const initial = await buildSessionAnalytics({ home, force: true });
  const initialRow = initial.find((row) => row.source === "antigravity");
  assert.equal(initialRow.title, "Summary DB Title");
  assert.equal(JSON.stringify(initial).includes(SECRET), false);

  // Adding annotations/<id>.pbtxt overrides summary DB and updates cached title on recheck without re-reading transcript.
  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  const annFile = path.join(annDir, `${ID}.pbtxt`);
  fs.writeFileSync(annFile, 'title: "Live Renamed Title"\n');

  const origReadFile = fs.promises.readFile;
  let transcriptReads = 0;
  t.mock.method(fs.promises, "readFile", async function (target, ...args) {
    if (path.resolve(String(target)) === path.resolve(file)) transcriptReads += 1;
    return origReadFile.call(this, target, ...args);
  });

  const renamed = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(transcriptReads, 0, "Title rename must reuse cached transcript parse");
  assert.equal(renamed.find((row) => row.source === "antigravity").title, "Live Renamed Title");

  // WSL UNC snapshot cleanup on both success and failure for conversation_summaries.db.
  const wsl = require("../src/lib/wsl-probe");
  let cleaned = 0;
  t.mock.method(wsl, "isUncPath", (p) => path.resolve(String(p)) === path.resolve(summariesDb));
  t.mock.method(wsl, "snapshotSqliteDb", (source) => {
    assert.equal(path.resolve(source), path.resolve(summariesDb));
    return { path: summariesDb, cleanup() { cleaned += 1; } };
  });
  const metaOk = await loadAntigravityMetadata([file]);
  assert.equal(metaOk.unreadableVariants.size, 0);
  assert.equal(metaOk.byKey.get(`antigravity:${ID}`).title, "Live Renamed Title");
  assert.equal(cleaned, 1);

  fs.writeFileSync(summariesDb, "corrupt sqlite");
  const metaErr = await loadAntigravityMetadata([file]);
  assert.equal(metaErr.unreadableVariants.has("antigravity"), true);
  assert.equal(cleaned, 2);

  // Corrupt summary DB during incremental recheck retains valid usage and cached title instead of wiping it.
  t.mock.restoreAll();
  const afterCorrupt = await buildSessionAnalytics({ home, recheck: true });
  const retainedRow = afterCorrupt.find((row) => row.source === "antigravity");
  assert.equal(retainedRow.total_tokens, 335);
  assert.equal(retainedRow.title, "Live Renamed Title");
});

test("workspace-less Antigravity sessions fall back to variant instead of logs", async (t) => {
  const { home, db, file } = fixture(t, { variant: "antigravity", transcript: true });
  runSql(db, "DELETE FROM trajectory_metadata_blob");
  const rows = await buildSessionAnalytics({ home, force: true });
  const row = rows.find((item) => item.source === "antigravity");
  assert.equal(row.project_ref, null);
  assert.equal(row.project_key, "antigravity");
  const browser = listSessionsForBrowser(rows);
  assert.equal(browser.sessions[0].project_key, "antigravity");
  assert.notEqual(browser.sessions[0].project_key, "logs");
  assert.ok(file.includes("logs"));
});

test("Antigravity threads subagents and /btw side questions while keeping summaries private", async (t) => {
  const { home, root, db } = fixture(t, { variant: "antigravity", transcript: true });
  const subId = "22222222-2222-4222-8222-222222222222";
  const btwId = "33333333-3333-4333-8333-333333333333";
  const ownBtwId = "44444444-4444-4444-8444-444444444444";

  for (const [idx, cid] of [[1, subId], [2, btwId], [3, ownBtwId]]) {
    const childDb = path.join(root, "conversations", `${cid}.db`);
    fs.copyFileSync(db, childDb);
    runSql(childDb, `UPDATE gen_metadata SET data = X'${generation(50 + idx, `resp-${idx}`).toString("hex")}'`);
  }

  const summariesDb = path.join(root, "conversation_summaries.db");
  runSql(summariesDb, `
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      parent_conversation_id TEXT,
      agent_name TEXT
    );
    INSERT INTO conversation_summaries VALUES
      ('${ID}', 'Root Session Title', '', 'self'),
      ('${subId}', '', '${ID}', 'researcher'),
      ('${btwId}', '', '', ''),
      ('${ownBtwId}', 'DB Title Ignored', '', '');
  `);

  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  fs.writeFileSync(path.join(annDir, `${ID}.pbtxt`), [
    'title: "Root Session Title"',
    `side_question_titles: { key: "${btwId}" value: "Side Question Topic" }`,
    `side_question_titles: { key: "${ownBtwId}" value: "Parent Fallback Should Not Override" }`,
  ].join("\n"));
  fs.writeFileSync(path.join(annDir, `${ownBtwId}.pbtxt`), 'title: "Child Own Title"\n');

  const rows = await buildSessionAnalytics({ home, force: true });
  const browser = listSessionsForBrowser(rows);
  const byId = new Map(browser.sessions.map((s) => [s.session_id, s]));

  const rootRow = byId.get(ID);
  assert.equal(rootRow.title, "Root Session Title");
  assert.equal(rootRow.agent_nickname, null, "Top-level row with empty parent_conversation_id must not get agent_nickname");
  assert.equal(rootRow.direct_subagent_count, 3);

  const subRow = byId.get(subId);
  assert.equal(subRow.parent_session_hash, rootRow.session_hash);
  assert.equal(subRow.agent_nickname, "researcher");
  assert.equal(subRow.agent_role, null);

  const btwRow = byId.get(btwId);
  assert.equal(btwRow.parent_session_hash, rootRow.session_hash);
  assert.equal(btwRow.title, "Side Question Topic");
  assert.equal(btwRow.agent_nickname, null);
  assert.equal(btwRow.agent_role, null);

  const ownBtwRow = byId.get(ownBtwId);
  assert.equal(ownBtwRow.parent_session_hash, rootRow.session_hash);
  assert.equal(ownBtwRow.title, "Child Own Title");

  assert.equal(browser.sessions.some((s) => s.parent_link_conflict), false);

  const exported = JSON.stringify(summarizeSessions(rows)) + "\n" + sessionsToCsv(rows);
  for (const sensitive of [
    "Root Session Title", "Side Question Topic", "Child Own Title",
    "researcher", ID, subId, btwId, ownBtwId, "/repo/antigravity", home,
  ]) {
    assert.equal(exported.includes(sensitive), false, `Sensitive value leaked: ${sensitive}`);
  }
  const metaPath = `${resolveSessionSidecarPath(home)}.meta.json`;
  assert.equal(fs.readFileSync(metaPath, "utf8").includes(home), false);
});

test("Antigravity active_ms accumulates gaps <= 30m and stays 0 when timestamps are estimated", async (t) => {
  const { home, db } = fixture(t);
  const t0 = Date.parse("2026-11-13T08:00:00Z");
  const stepBlob = (ms) => bytes(1, number(1, Math.floor(ms / 1000)));
  // Steps at +0m, +10m (kept: +10m), +55m (gap 45m > 30m dropped), +65m (kept: +10m) => 20m active.
  runSql(db, `INSERT INTO steps VALUES
    (0, X'${stepBlob(t0).toString("hex")}'),
    (1, X'${stepBlob(t0 + 10 * 60_000).toString("hex")}'),
    (2, X'${stepBlob(t0 + 55 * 60_000).toString("hex")}'),
    (3, X'${stepBlob(t0 + 65 * 60_000).toString("hex")}')
  `);
  const [measured] = await readAntigravitySessions([db]);
  assert.equal(measured.active_ms, 20 * 60_000);

  // Generation without step or event timestamp forces timestampEstimated = true => active_ms = 0.
  const estDb = path.join(path.dirname(db), "55555555-5555-4555-8555-555555555555.db");
  fs.copyFileSync(db, estDb);
  const genNoTs = bytes(1, Buffer.concat([
    bytes(19, "claude-opus-4-6"),
    bytes(4, Buffer.concat([number(1, 1026), number(2, 100), number(3, 30), number(4, 5),
      number(5, 200), number(9, 10), number(10, 20), bytes(11, "est-resp")])),
    bytes(20, Buffer.concat([bytes(1, "last_step_index"), bytes(2, "99")])),
  ]));
  runSql(estDb, `DELETE FROM gen_metadata; INSERT INTO gen_metadata VALUES (0, X'${genNoTs.toString("hex")}')`);
  const [estimated] = await readAntigravitySessions([estDb]);
  assert.equal(estimated.provenance.timing, "estimated");
  assert.equal(estimated.active_ms, 0);
});

test("orphaned parent pbtxt updates and deletes child /btw title without transcript re-read", async (t) => {
  const { home, root, file } = fixture(t, { variant: "antigravity", transcript: true });
  const parentId = "66666666-6666-4666-8666-666666666666";
  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  const parentPbtxt = path.join(annDir, `${parentId}.pbtxt`);
  fs.writeFileSync(parentPbtxt, `title: "Orphan Parent"\nside_question_titles: { key: "${ID}" value: "Initial Orphan /btw" }\n`);

  const initial = await buildSessionAnalytics({ home, force: true });
  const firstChild = initial.find((r) => r.session_id === ID);
  assert.equal(firstChild.title, "Initial Orphan /btw");
  assert.equal(firstChild.parent_session_id, parentId);

  const origReadFile = fs.promises.readFile;
  let transcriptReads = 0;
  t.mock.method(fs.promises, "readFile", async function (target, ...args) {
    if (path.resolve(String(target)) === path.resolve(file)) transcriptReads += 1;
    return origReadFile.call(this, target, ...args);
  });

  fs.writeFileSync(parentPbtxt, `title: "Orphan Parent"\nside_question_titles: { key: "${ID}" value: "Renamed Orphan /btw Title v2" }\n`);
  const renamed = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(transcriptReads, 0);
  assert.equal(renamed.find((r) => r.session_id === ID).title, "Renamed Orphan /btw Title v2");

  fs.unlinkSync(parentPbtxt);
  const removed = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(transcriptReads, 0);
  const cleared = removed.find((r) => r.session_id === ID);
  assert.equal(cleared.title, null);
  assert.equal(cleared.parent_session_id, null);
});

test("Antigravity survives snapshotSqliteDb failure, preserves partial lineage, and retries incomplete metadata", async (t) => {
  const { home, root, db, file } = fixture(t, { variant: "antigravity", transcript: true });
  const subId = "77777777-7777-4777-8777-777777777777";
  const subDb = path.join(root, "conversations", `${subId}.db`);
  fs.copyFileSync(db, subDb);
  runSql(subDb, `UPDATE gen_metadata SET data = X'${generation(60, "sub-resp").toString("hex")}'`);

  const summariesDb = path.join(root, "conversation_summaries.db");
  runSql(summariesDb, `
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      parent_conversation_id TEXT,
      agent_name TEXT
    );
    INSERT INTO conversation_summaries VALUES
      ('${ID}', 'Root Title', '', ''),
      ('${subId}', '', '${ID}', 'worker');
  `);
  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  const subPbtxt = path.join(annDir, `${subId}.pbtxt`);
  fs.writeFileSync(subPbtxt, 'title: "Initial Subagent Title"\n');

  const initial = await buildSessionAnalytics({ home, force: true });
  const initialSub = initial.find((r) => r.session_id === subId);
  assert.equal(initialSub.total_tokens, 295);
  assert.equal(initialSub.agent_nickname, "worker");
  const metaPath = `${resolveSessionSidecarPath(home)}.meta.json`;
  assert.ok(JSON.parse(fs.readFileSync(metaPath, "utf8")).signature.length > 0);

  // When metadata changes and snapshotSqliteDb throws EACCES, refresh must not crash and must mark metadata incomplete.
  const wsl = require("../src/lib/wsl-probe");
  t.mock.method(wsl, "isUncPath", (p) => path.resolve(String(p)) === path.resolve(summariesDb));
  t.mock.method(wsl, "snapshotSqliteDb", () => {
    throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
  });
  runSql(summariesDb, `UPDATE conversation_summaries SET agent_name = 'worker-pending' WHERE conversation_id = '${subId}'`);
  const snapshotErr = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(snapshotErr.find((r) => r.session_id === subId).total_tokens, 295);
  assert.equal(snapshotErr.find((r) => r.session_id === subId).agent_nickname, "worker");
  assert.equal(JSON.parse(fs.readFileSync(metaPath, "utf8")).signature, "");
  t.mock.restoreAll();

  // While summaries DB is corrupt, a live .pbtxt rename still updates title while preserving cached lineage.
  const validDbBytes = fs.readFileSync(summariesDb);
  const origReadFile = fs.promises.readFile;
  let transcriptReads = 0;
  t.mock.method(fs.promises, "readFile", async function (target, ...args) {
    if (path.resolve(String(target)) === path.resolve(file)) transcriptReads += 1;
    return origReadFile.call(this, target, ...args);
  });

  fs.writeFileSync(summariesDb, "corrupt sqlite");
  fs.writeFileSync(subPbtxt, 'title: "Renamed During Corrupt DB"\n');
  const partial = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(transcriptReads, 0);
  const partialSub = partial.find((r) => r.session_id === subId);
  assert.equal(partialSub.title, "Renamed During Corrupt DB");
  assert.equal(partialSub.parent_session_id, ID);
  assert.equal(partialSub.agent_nickname, "worker");
  const partialBrowser = listSessionsForBrowser(partial);
  const partialRoot = partialBrowser.sessions.find((r) => r.session_id === ID);
  assert.equal(partialBrowser.sessions.find((r) => r.session_id === subId).parent_session_hash, partialRoot.session_hash);
  assert.equal(JSON.parse(fs.readFileSync(metaPath, "utf8")).signature, "");

  // Once the summary DB recovers, a normal (non-force) build retries metadata without re-reading transcripts.
  fs.writeFileSync(summariesDb, validDbBytes);
  runSql(summariesDb, `UPDATE conversation_summaries SET agent_name = 'worker-v2' WHERE conversation_id = '${subId}'`);
  const recovered = await buildSessionAnalytics({ home });
  assert.equal(transcriptReads, 0);
  const recoveredSub = recovered.find((r) => r.session_id === subId);
  assert.equal(recoveredSub.agent_nickname, "worker-v2");
  assert.equal(recoveredSub.title, "Renamed During Corrupt DB");
  assert.ok(JSON.parse(fs.readFileSync(metaPath, "utf8")).signature.length > 0);
});

test("loadAntigravityMetadata keeps first root metadata and backfills only missing fields", async (t) => {
  const f1 = fixture(t, { variant: "antigravity" });
  const f2 = fixture(t, { variant: "antigravity" });

  fs.mkdirSync(path.join(f1.root, "annotations"), { recursive: true });
  fs.writeFileSync(path.join(f1.root, "annotations", `${ID}.pbtxt`), 'title: "Primary Root Title"\n');
  runSql(path.join(f1.root, "conversation_summaries.db"), `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, agent_name TEXT);
    INSERT INTO conversation_summaries VALUES ('${ID}', 'Primary DB Title', 'parent-root-1', '');
  `);

  fs.mkdirSync(path.join(f2.root, "annotations"), { recursive: true });
  fs.writeFileSync(path.join(f2.root, "annotations", `${ID}.pbtxt`), 'title: "Secondary Root Title"\n');
  runSql(path.join(f2.root, "conversation_summaries.db"), `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, agent_name TEXT);
    INSERT INTO conversation_summaries VALUES ('${ID}', 'Secondary DB Title', 'parent-root-2', 'fallback-agent');
  `);

  const meta = await loadAntigravityMetadata([f1.file, f2.file]);
  const entry = meta.byKey.get(`antigravity:${ID}`);
  assert.equal(entry.title, "Primary Root Title");
  assert.equal(entry.parent_session_id, "parent-root-1");
  assert.equal(entry.agent_nickname, "fallback-agent");
});

test("transcript-only Antigravity active_ms includes intermediate non-usage event timestamps", async (t) => {
  const { db, file } = fixture(t, { variant: "antigravity", transcript: true });
  fs.unlinkSync(db);
  const t0 = Date.parse("2026-11-13T08:00:00Z");
  const atMin = (m) => new Date(t0 + m * 60_000).toISOString();
  fs.writeFileSync(file, [
    { type: "USER_INPUT", step_index: 0, created_at: atMin(0), content: SECRET },
    { type: "PLANNER_RESPONSE", step_index: 1, created_at: atMin(0), content: SECRET },
    { type: "USER_INPUT", step_index: 2, created_at: atMin(10), content: SECRET },
    { type: "USER_INPUT", step_index: 3, created_at: atMin(20), content: SECRET },
    { type: "USER_INPUT", step_index: 4, created_at: atMin(30), content: SECRET },
    { type: "USER_INPUT", step_index: 5, created_at: atMin(40), content: SECRET },
    { type: "USER_INPUT", step_index: 6, created_at: atMin(50), content: SECRET },
    { type: "PLANNER_RESPONSE", step_index: 7, created_at: atMin(60), content: SECRET },
  ].map(JSON.stringify).join("\n") + "\n");

  const [row] = await readAntigravitySessions([file]);
  assert.equal(row.active_ms, 60 * 60_000);
});

test("btw child keeps DB title over parent fallback and oversized pbtxt read is byte-capped", async (t) => {
  const { root, db, file } = fixture(t, { variant: "antigravity", transcript: true });
  const btwChildId = "88888888-8888-4888-8888-888888888888";
  const childDb = path.join(root, "conversations", `${btwChildId}.db`);
  fs.copyFileSync(db, childDb);

  runSql(path.join(root, "conversation_summaries.db"), `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, agent_name TEXT);
    INSERT INTO conversation_summaries VALUES ('${btwChildId}', 'Child DB Title', '', '');
  `);

  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  fs.writeFileSync(path.join(annDir, `${ID}.pbtxt`), [
    'title: "Parent Title"',
    `side_question_titles: { key: "${btwChildId}" value: "Parent Side Fallback" }`,
  ].join("\n"));

  const oversizedPath = path.join(annDir, `${btwChildId}.pbtxt`);
  fs.writeFileSync(oversizedPath, `title: "Oversized Should Be Ignored"\n# ${"x".repeat(2 * 1024 * 1024 + 64)}\n`);

  const origOpen = fs.promises.open;
  t.mock.method(fs.promises, "open", async function (target, ...args) {
    const realHandle = await origOpen.call(this, target, ...args);
    if (path.resolve(String(target)) !== path.resolve(oversizedPath)) return realHandle;
    return {
      stat: async () => {
        const s = await realHandle.stat();
        return { isFile: () => s.isFile(), size: 16 };
      },
      read: (...readArgs) => realHandle.read(...readArgs),
      close: () => realHandle.close(),
    };
  });

  const meta = await loadAntigravityMetadata([file, childDb]);
  const childMeta = meta.byKey.get(`antigravity:${btwChildId}`);
  assert.equal(childMeta.title, "Child DB Title");
  assert.equal(childMeta.parent_session_id, ID);
});

test("sibling pbtxt EACCES does not stall readable updates, and scannedRows retain lineage on corrupt summaries", async (t) => {
  const { home, root, db, file } = fixture(t, { variant: "antigravity", transcript: true });
  const subId = "99999999-9999-4999-8999-999999999999";
  const subFile = path.join(root, "brain", subId, ".system_generated", "logs", "transcript.jsonl");
  const subDb = path.join(root, "conversations", `${subId}.db`);
  fs.copyFileSync(db, subDb);
  runSql(subDb, `UPDATE gen_metadata SET data = X'${generation(70, "sub-scan").toString("hex")}'`);
  fs.mkdirSync(path.dirname(subFile), { recursive: true });
  fs.writeFileSync(subFile, `${JSON.stringify({ type: "USER_INPUT", step_index: 0, created_at: AT, content: SECRET })}\n`);

  const summariesDb = path.join(root, "conversation_summaries.db");
  runSql(summariesDb, `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, agent_name TEXT);
    INSERT INTO conversation_summaries VALUES
      ('${ID}', 'Root Title', '', ''),
      ('${subId}', '', '${ID}', 'sub-worker');
  `);
  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  const rootPbtxt = path.join(annDir, `${ID}.pbtxt`);
  const siblingPbtxt = path.join(annDir, `${subId}.pbtxt`);
  fs.writeFileSync(rootPbtxt, 'title: "Initial Root Title"\n');
  fs.writeFileSync(siblingPbtxt, 'title: "Initial Sub Title"\n');

  await buildSessionAnalytics({ home, force: true });
  const metaPath = `${resolveSessionSidecarPath(home)}.meta.json`;

  // Update root pbtxt while sibling pbtxt fails with EACCES: reused root row must still get its fresh title.
  fs.writeFileSync(rootPbtxt, 'title: "Updated Despite Sibling Error"\n');
  const origOpen = fs.promises.open;
  t.mock.method(fs.promises, "open", async function (target, ...args) {
    if (path.resolve(String(target)) === path.resolve(siblingPbtxt)) {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return origOpen.call(this, target, ...args);
  });
  const siblingFail = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(siblingFail.find((r) => r.session_id === ID).title, "Updated Despite Sibling Error");
  assert.equal(siblingFail.find((r) => r.session_id === subId).title, "Initial Sub Title");
  assert.equal(JSON.parse(fs.readFileSync(metaPath, "utf8")).signature, "");
  t.mock.restoreAll();

  // Rescan child transcript while summaries DB is corrupt: scannedRow must still retain parent_session_id and agent_nickname.
  fs.writeFileSync(summariesDb, "corrupt sqlite");
  fs.appendFileSync(subFile, `${JSON.stringify({ type: "USER_INPUT", step_index: 1, created_at: "2026-11-13T08:05:00Z", content: SECRET })}\n`);
  const rescanned = await buildSessionAnalytics({ home, recheck: true });
  const subRow = rescanned.find((r) => r.session_id === subId);
  assert.equal(subRow.turns, 2);
  assert.equal(subRow.parent_session_id, ID);
  assert.equal(subRow.agent_nickname, "sub-worker");
  assert.equal(subRow.title, "Initial Sub Title");
  const browser = listSessionsForBrowser(rescanned);
  const browserRoot = browser.sessions.find((r) => r.session_id === ID);
  assert.equal(browser.sessions.find((r) => r.session_id === subId).parent_session_hash, browserRoot.session_hash);
});

test("corrupt summaries preserve DB title/parent provenance across recheck and force, while walCopyFailed rejects stale DB reads", async (t) => {
  const { home, root, db, file } = fixture(t, { variant: "antigravity", transcript: true });
  const parentA = ID;
  const parentB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  const parentBDb = path.join(root, "conversations", `${parentB}.db`);
  fs.copyFileSync(db, parentBDb);
  runSql(parentBDb, `UPDATE gen_metadata SET data = X'${generation(75, "parent-b").toString("hex")}'`);

  const childDb = path.join(root, "conversations", `${childId}.db`);
  fs.copyFileSync(db, childDb);
  runSql(childDb, `UPDATE gen_metadata SET data = X'${generation(80, "child-prov").toString("hex")}'`);

  const summariesDb = path.join(root, "conversation_summaries.db");
  runSql(summariesDb, `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, agent_name TEXT);
    INSERT INTO conversation_summaries VALUES
      ('${parentA}', 'Parent A', '', ''),
      ('${parentB}', 'Parent B', '', ''),
      ('${childId}', 'DB Title', '${parentA}', 'db-worker');
  `);

  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  fs.writeFileSync(path.join(annDir, `${parentB}.pbtxt`), [
    'title: "Parent B"',
    `side_question_titles: { key: "${childId}" value: "Annotation Fallback Title" }`,
  ].join("\n"));

  const initial = await buildSessionAnalytics({ home, force: true });
  const initialChild = initial.find((r) => r.session_id === childId);
  assert.equal(initialChild.title, "DB Title");
  assert.equal(initialChild.parent_session_id, parentA);
  assert.equal(initialChild.agent_nickname, "db-worker");

  // Corrupt summaries DB: lower-priority parentB annotation must not overwrite DB Title or parentA on recheck or force refresh.
  fs.writeFileSync(summariesDb, "corrupt sqlite");
  for (const opts of [{ recheck: true }, { force: true }]) {
    const rows = await buildSessionAnalytics({ home, ...opts });
    const row = rows.find((r) => r.session_id === childId);
    assert.equal(row.title, "DB Title");
    assert.equal(row.parent_session_id, parentA);
    assert.equal(row.agent_nickname, "db-worker");
  }

  // An explicit higher-priority own annotation still updates title while retaining DB parentA during summary outage.
  fs.writeFileSync(path.join(annDir, `${childId}.pbtxt`), 'title: "Own Annotation Title"\n');
  const ownUpdated = await buildSessionAnalytics({ home, recheck: true });
  const ownRow = ownUpdated.find((r) => r.session_id === childId);
  assert.equal(ownRow.title, "Own Annotation Title");
  assert.equal(ownRow.parent_session_id, parentA);
  assert.equal(ownRow.agent_nickname, "db-worker");

  const metaPath = `${resolveSessionSidecarPath(home)}.meta.json`;
  const metaRaw = fs.readFileSync(metaPath, "utf8");
  assert.equal(metaRaw.includes(home), false);
  assert.equal(metaRaw.includes("DB Title"), false);
  assert.equal(metaRaw.includes("Own Annotation Title"), false);

  // walCopyFailed marks summaries unreadable and ignores stale pre-WAL pages while cleaning up the snapshot.
  const staleDb = path.join(root, "conversation_summaries.db");
  fs.unlinkSync(staleDb);
  runSql(staleDb, `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT);
    INSERT INTO conversation_summaries VALUES ('${ID}', 'Pre-WAL Stale');
  `);
  const wsl = require("../src/lib/wsl-probe");
  let walFailCleaned = 0;
  t.mock.method(wsl, "isUncPath", (p) => path.resolve(String(p)) === path.resolve(staleDb));
  t.mock.method(wsl, "snapshotSqliteDb", () => ({
    path: staleDb,
    walCopyFailed: true,
    cleanup() { walFailCleaned += 1; },
  }));
  const walMeta = await loadAntigravityMetadata([file]);
  assert.equal(walMeta.unreadableSummaryVariants.has("antigravity"), true);
  assert.notEqual(walMeta.byKey.get(`antigravity:${ID}`)?.title, "Pre-WAL Stale");
  assert.equal(walFailCleaned, 1);
});

test("btw side question clears DB agent_name on load and reconciliation without affecting unrelated subagents", async (t) => {
  const { home, root, db, file } = fixture(t, { variant: "antigravity", transcript: true });
  const btwId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const subId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const otherParentId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

  for (const [cid, seed, label] of [
    [btwId, 82, "btw-nick"],
    [subId, 84, "normal-sub"],
    [otherParentId, 86, "other-parent"],
  ]) {
    const cdb = path.join(root, "conversations", `${cid}.db`);
    fs.copyFileSync(db, cdb);
    runSql(cdb, `UPDATE gen_metadata SET data = X'${generation(seed, label).toString("hex")}'`);
  }

  const summariesDb = path.join(root, "conversation_summaries.db");
  runSql(summariesDb, `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, agent_name TEXT);
    INSERT INTO conversation_summaries VALUES
      ('${ID}', 'Root Title', '', ''),
      ('${otherParentId}', 'Other Parent', '', ''),
      ('${btwId}', '', '${ID}', 'btw-agent'),
      ('${subId}', 'Subagent Task', '${ID}', 'sub-worker');
  `);

  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  const rootPbtxt = path.join(annDir, `${ID}.pbtxt`);
  fs.writeFileSync(rootPbtxt, [
    'title: "Root Title"',
    `side_question_titles: { key: "${btwId}" value: "Side Question Topic" }`,
  ].join("\n"));
  // An unrelated parent listing subId must not strip the ordinary subagent's nickname.
  fs.writeFileSync(path.join(annDir, `${otherParentId}.pbtxt`), [
    'title: "Other Parent"',
    `side_question_cascade_ids: "${subId}"`,
  ].join("\n"));

  const initial = await buildSessionAnalytics({ home, force: true });
  const initialBtw = initial.find((r) => r.session_id === btwId);
  assert.equal(initialBtw.title, "Side Question Topic");
  assert.equal(initialBtw.parent_session_id, ID);
  assert.equal(initialBtw.agent_nickname, null);
  assert.equal(initialBtw.agent_role, null);

  const initialBrowser = listSessionsForBrowser(initial);
  const browserRoot = initialBrowser.sessions.find((r) => r.session_id === ID);
  const browserBtw = initialBrowser.sessions.find((r) => r.session_id === btwId);
  assert.equal(browserBtw.thread_kind, "subagent");
  assert.equal(browserBtw.parent_session_hash, browserRoot.session_hash);

  const initialSub = initial.find((r) => r.session_id === subId);
  assert.equal(initialSub.parent_session_id, ID);
  assert.equal(initialSub.agent_nickname, "sub-worker");

  // Seed a cached agent_role on the subagent row so reconciliation verifies both nickname and role clearing.
  const sidecarPath = resolveSessionSidecarPath(home);
  const sidecarLines = fs.readFileSync(sidecarPath, "utf8").trim().split("\n").map((line) => {
    const rec = JSON.parse(line);
    if (rec.session_id === subId) rec.agent_role = "cached-role";
    return JSON.stringify(rec);
  });
  fs.writeFileSync(sidecarPath, `${sidecarLines.join("\n")}\n`);

  const origReadFile = fs.promises.readFile;
  let transcriptReads = 0;
  t.mock.method(fs.promises, "readFile", async function (target, ...args) {
    if (path.resolve(String(target)) === path.resolve(file)) transcriptReads += 1;
    return origReadFile.call(this, target, ...args);
  });

  // Once the child's selected parent marks it as a side question, reconciliation clears cached nickname and role without reparsing transcripts.
  fs.writeFileSync(rootPbtxt, [
    'title: "Root Title"',
    `side_question_titles: { key: "${btwId}" value: "Side Question Topic" }`,
    `side_question_cascade_ids: "${subId}"`,
  ].join("\n"));
  const reconciled = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(transcriptReads, 0);
  const reconciledSub = reconciled.find((r) => r.session_id === subId);
  assert.equal(reconciledSub.agent_nickname, null);
  assert.equal(reconciledSub.agent_role, null);

  // If the parent annotation temporarily becomes unreadable, keep nickname and role cleared.
  // Modify another annotation so the top-level signature changes and loadAntigravityMetadata runs.
  fs.writeFileSync(path.join(annDir, `${otherParentId}.pbtxt`), [
    'title: "Other Parent Updated"',
    `side_question_cascade_ids: "${subId}"`,
  ].join("\n"));
  let rootOpenRejected = 0;
  const origOpen = fs.promises.open;
  t.mock.method(fs.promises, "open", async function (target, ...args) {
    if (path.resolve(String(target)) === path.resolve(rootPbtxt)) {
      rootOpenRejected += 1;
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return origOpen.call(this, target, ...args);
  });
  const parentUnreadable = await buildSessionAnalytics({ home, recheck: true });
  assert.ok(rootOpenRejected > 0);
  assert.equal(transcriptReads, 0);
  assert.equal(JSON.parse(fs.readFileSync(`${sidecarPath}.meta.json`, "utf8")).signature, "");
  const stillClearedSub = parentUnreadable.find((r) => r.session_id === subId);
  assert.equal(stillClearedSub.agent_nickname, null);
  assert.equal(stillClearedSub.agent_role, null);
  const stillClearedBtw = parentUnreadable.find((r) => r.session_id === btwId);
  assert.equal(stillClearedBtw.agent_nickname, null);
  assert.equal(stillClearedBtw.agent_role, null);
});

test("same-parent btw child preserves cached DB title while summaries DB is corrupt and clears agent_name", async (t) => {
  const { home, root, db } = fixture(t, { variant: "antigravity", transcript: true });
  const childId = "12121212-1212-4121-8121-121212121212";
  const childDb = path.join(root, "conversations", `${childId}.db`);
  fs.copyFileSync(db, childDb);
  runSql(childDb, `UPDATE gen_metadata SET data = X'${generation(90, "same-parent-btw").toString("hex")}'`);

  const summariesDb = path.join(root, "conversation_summaries.db");
  runSql(summariesDb, `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, agent_name TEXT);
    INSERT INTO conversation_summaries VALUES
      ('${ID}', 'Root Title', '', ''),
      ('${childId}', 'DB Side Title', '${ID}', 'btw-agent');
  `);

  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  fs.writeFileSync(path.join(annDir, `${ID}.pbtxt`), [
    'title: "Root Title"',
    `side_question_titles: { key: "${childId}" value: "Fallback Side Title" }`,
  ].join("\n"));

  const initial = await buildSessionAnalytics({ home, force: true });
  const initialChild = initial.find((r) => r.session_id === childId);
  assert.equal(initialChild.title, "DB Side Title");
  assert.equal(initialChild.parent_session_id, ID);
  assert.equal(initialChild.agent_nickname, null);
  assert.equal(initialChild.agent_role, null);

  fs.writeFileSync(summariesDb, "corrupt sqlite");
  const afterCorrupt = await buildSessionAnalytics({ home, recheck: true });
  const corruptChild = afterCorrupt.find((r) => r.session_id === childId);
  assert.equal(corruptChild.title, "DB Side Title");
  assert.equal(corruptChild.parent_session_id, ID);
  assert.equal(corruptChild.agent_nickname, null);
  assert.equal(corruptChild.agent_role, null);

  fs.writeFileSync(path.join(annDir, `${childId}.pbtxt`), 'title: "Own Side Annotation"\n');
  const ownOverride = await buildSessionAnalytics({ home, recheck: true });
  const ownChild = ownOverride.find((r) => r.session_id === childId);
  assert.equal(ownChild.title, "Own Side Annotation");
  assert.equal(ownChild.parent_session_id, ID);
  assert.equal(ownChild.agent_nickname, null);
  assert.equal(ownChild.agent_role, null);
});

test("buildSessionAnalytics includes mirrored roots when backfilling Antigravity metadata", async (t) => {
  const fA = fixture(t, { variant: "antigravity", transcript: true });
  const fB = fixture(t, { variant: "antigravity", transcript: true });
  const [fPrimary, fMirror] = fA.file < fB.file ? [fA, fB] : [fB, fA];
  runSql(fPrimary.db, `UPDATE gen_metadata SET data = X'${generation(100, "primary-usage").toString("hex")}'`);
  runSql(fMirror.db, `UPDATE gen_metadata SET data = X'${generation(777, "mirror-usage").toString("hex")}'`);

  const annDir = path.join(fMirror.root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  fs.writeFileSync(path.join(annDir, `${ID}.pbtxt`), 'title: "Mirror Root Title"\n');

  const os = require("node:os");
  const wsl = require("../src/lib/wsl-probe");
  const prevPlatform = process.platform;
  const prevEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    GEMINI_HOME: process.env.GEMINI_HOME,
    TOKENTRACKER_WSL_MODE: process.env.TOKENTRACKER_WSL_MODE,
  };
  const nativeHome = fPrimary.home;
  const wslGemini = path.dirname(fMirror.root);

  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  process.env.HOME = nativeHome;
  process.env.USERPROFILE = nativeHome;
  process.env.APPDATA = path.join(nativeHome, "AppData");
  delete process.env.GEMINI_HOME;
  process.env.TOKENTRACKER_WSL_MODE = "both";
  t.after(() => {
    Object.defineProperty(process, "platform", { value: prevPlatform, configurable: true });
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });
  t.mock.method(os, "homedir", () => nativeHome);
  t.mock.method(wsl, "discoverWslHome", (sub) => (sub === ".gemini" ? wslGemini : null));

  const rows = await buildSessionAnalytics({ home: nativeHome, force: true });
  const row = rows.find((r) => r.source === "antigravity" && r.session_id === ID);
  assert.ok(row);
  assert.equal(row.title, "Mirror Root Title");
  assert.equal(row.tokens.input_tokens, 100);
});

test("borrowed fork steps are excluded from active_ms and started_at for db-only and transcript sessions", async (t) => {
  const parentId = "aaaaaaaa-1111-4111-8111-111111111111";
  const stepMeta = (at, origin = null) => Buffer.concat([
    bytes(1, stamp(at)),
    ...(origin ? [bytes(20, bytes(4, origin))] : [bytes(20, Buffer.alloc(0))]),
  ]).toString("hex");
  const childStart = "2026-11-13T09:00:00Z";
  const childEnd = "2026-11-13T09:10:00Z";
  const childMeta = Buffer.concat([bytes(1, bytes(1, "file:///repo/antigravity")), bytes(2, stamp(childStart))]).toString("hex");

  // 1) db-only fork
  const dbOnly = fixture(t, { variant: "antigravity-cli", transcript: false, empty: true });
  runSql(dbOnly.db, `
    DELETE FROM trajectory_metadata_blob;
    INSERT INTO trajectory_metadata_blob VALUES ('metadata', X'${childMeta}');
    INSERT INTO steps VALUES
      (1, X'${stepMeta("2026-11-13T08:00:00Z", parentId)}'),
      (2, X'${stepMeta("2026-11-13T08:10:00Z", parentId)}'),
      (3, X'${stepMeta("2026-11-13T08:20:00Z", parentId)}'),
      (4, X'${stepMeta(childStart)}'),
      (5, X'${stepMeta(childEnd)}');
  `);
  const [dbRow] = await readAntigravitySessions([dbOnly.db]);
  assert.equal(dbRow.active_ms, 10 * 60_000);
  assert.equal(dbRow.started_at, "2026-11-13T09:00:00.000Z");

  // 2) transcript-backed fork
  const withTranscript = fixture(t, { variant: "antigravity", transcript: true, empty: true });
  runSql(withTranscript.db, `
    DROP TABLE steps;
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    DELETE FROM trajectory_metadata_blob;
    INSERT INTO trajectory_metadata_blob VALUES ('metadata', X'${childMeta}');
    INSERT INTO steps VALUES
      (1, 15, 3, X'${stepMeta("2026-11-13T08:00:00Z", parentId)}'),
      (2, 15, 3, X'${stepMeta("2026-11-13T08:10:00Z", parentId)}'),
      (3, 15, 3, X'${stepMeta("2026-11-13T08:20:00Z", parentId)}'),
      (4, 15, 3, X'${stepMeta(childStart)}'),
      (5, 15, 3, X'${stepMeta(childEnd)}');
  `);
  fs.writeFileSync(withTranscript.file, [
    { type: "PLANNER_RESPONSE", step_index: 1, created_at: "2026-11-13T08:00:00Z", content: SECRET },
    { type: "PLANNER_RESPONSE", step_index: 2, created_at: "2026-11-13T08:10:00Z", content: SECRET },
    { type: "PLANNER_RESPONSE", step_index: 3, created_at: "2026-11-13T08:20:00Z", content: SECRET },
    { type: "USER_INPUT", step_index: 4, created_at: childStart, content: SECRET },
    { type: "PLANNER_RESPONSE", step_index: 5, created_at: childEnd, content: SECRET },
  ].map(JSON.stringify).join("\n") + "\n");
  const [txRow] = await readAntigravitySessions([withTranscript.file]);
  assert.equal(txRow.active_ms, 10 * 60_000);
  assert.equal(txRow.started_at, "2026-11-13T09:00:00.000Z");
});

test("unrelated sibling pbtxt EACCES does not block clearing another session's deleted title or DB parent", async (t) => {
  const { home, root, db } = fixture(t, { variant: "antigravity", transcript: true });
  const parentId = "aaaaaaaa-2222-4222-8222-222222222222";
  const siblingId = "bbbbbbbb-2222-4222-8222-222222222222";

  for (const [cid, seed, label] of [
    [parentId, 92, "clear-parent"],
    [siblingId, 94, "clear-sibling"],
  ]) {
    const cdb = path.join(root, "conversations", `${cid}.db`);
    fs.copyFileSync(db, cdb);
    runSql(cdb, `UPDATE gen_metadata SET data = X'${generation(seed, label).toString("hex")}'`);
  }

  const summariesDb = path.join(root, "conversation_summaries.db");
  runSql(summariesDb, `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, agent_name TEXT);
    INSERT INTO conversation_summaries VALUES
      ('${parentId}', 'Parent', '', ''),
      ('${ID}', '', '${parentId}', ''),
      ('${siblingId}', '', '', '');
  `);

  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  const ownPbtxt = path.join(annDir, `${ID}.pbtxt`);
  const siblingPbtxt = path.join(annDir, `${siblingId}.pbtxt`);
  fs.writeFileSync(ownPbtxt, 'title: "A Own Title"\n');
  fs.writeFileSync(siblingPbtxt, 'title: "B Cached Title"\n');

  const initial = await buildSessionAnalytics({ home, force: true });
  assert.equal(initial.find((r) => r.session_id === ID).title, "A Own Title");
  assert.equal(initial.find((r) => r.session_id === ID).parent_session_id, parentId);
  assert.equal(initial.find((r) => r.session_id === siblingId).title, "B Cached Title");

  fs.unlinkSync(ownPbtxt);
  runSql(summariesDb, `UPDATE conversation_summaries SET parent_conversation_id = '' WHERE conversation_id = '${ID}'`);
  let siblingOpenRejected = 0;
  const origOpen = fs.promises.open;
  t.mock.method(fs.promises, "open", async function (target, ...args) {
    if (path.resolve(String(target)) === path.resolve(siblingPbtxt)) {
      siblingOpenRejected += 1;
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return origOpen.call(this, target, ...args);
  });

  const refreshed = await buildSessionAnalytics({ home, recheck: true });
  assert.ok(siblingOpenRejected > 0);
  const refreshedA = refreshed.find((r) => r.session_id === ID);
  assert.equal(refreshedA.title, null);
  assert.equal(refreshedA.parent_session_id, null);
  assert.equal(refreshed.find((r) => r.session_id === siblingId).title, "B Cached Title");
  assert.equal(JSON.parse(fs.readFileSync(`${resolveSessionSidecarPath(home)}.meta.json`, "utf8")).signature, "");
});

test("reused row switching from side-question parent A to DB parent B with unreadable B.pbtxt keeps B's agent_name", async (t) => {
  const { home, root, db, file } = fixture(t, { variant: "antigravity", transcript: true });
  const parentA = "aaaaaaaa-3333-4333-8333-333333333333";
  const parentB = "bbbbbbbb-3333-4333-8333-333333333333";

  for (const [cid, seed, label] of [
    [parentA, 96, "reparent-a"],
    [parentB, 98, "reparent-b"],
  ]) {
    const cdb = path.join(root, "conversations", `${cid}.db`);
    fs.copyFileSync(db, cdb);
    runSql(cdb, `UPDATE gen_metadata SET data = X'${generation(seed, label).toString("hex")}'`);
  }

  const summariesDb = path.join(root, "conversation_summaries.db");
  runSql(summariesDb, `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, agent_name TEXT);
    INSERT INTO conversation_summaries VALUES
      ('${parentA}', 'Parent A', '', ''),
      ('${parentB}', 'Parent B', '', ''),
      ('${ID}', 'Child Title', '${parentA}', 'btw-a');
  `);

  const annDir = path.join(root, "annotations");
  fs.mkdirSync(annDir, { recursive: true });
  const parentBPbtxt = path.join(annDir, `${parentB}.pbtxt`);
  fs.writeFileSync(path.join(annDir, `${parentA}.pbtxt`), [
    'title: "Parent A"',
    `side_question_cascade_ids: "${ID}"`,
  ].join("\n"));
  fs.writeFileSync(parentBPbtxt, 'title: "Parent B"\n');

  const initial = await buildSessionAnalytics({ home, force: true });
  const initialChild = initial.find((r) => r.session_id === ID);
  assert.equal(initialChild.parent_session_id, parentA);
  assert.equal(initialChild.agent_nickname, null);

  const origReadFile = fs.promises.readFile;
  let transcriptReads = 0;
  t.mock.method(fs.promises, "readFile", async function (target, ...args) {
    if (path.resolve(String(target)) === path.resolve(file)) transcriptReads += 1;
    return origReadFile.call(this, target, ...args);
  });

  runSql(summariesDb, `UPDATE conversation_summaries SET parent_conversation_id = '${parentB}', agent_name = 'agent-b' WHERE conversation_id = '${ID}'`);
  let parentBOpenRejected = 0;
  const origOpen = fs.promises.open;
  t.mock.method(fs.promises, "open", async function (target, ...args) {
    if (path.resolve(String(target)) === path.resolve(parentBPbtxt)) {
      parentBOpenRejected += 1;
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return origOpen.call(this, target, ...args);
  });

  const refreshed = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(transcriptReads, 0);
  assert.ok(parentBOpenRejected > 0);
  const child = refreshed.find((r) => r.session_id === ID);
  assert.equal(child.parent_session_id, parentB);
  assert.equal(child.agent_nickname, "agent-b");
});

test("malformed optional step origin metadata skips only that timing point without aborting native reads", async (t) => {
  const { db } = fixture(t, { variant: "antigravity-cli", transcript: false, empty: true });
  const childStart = "2026-11-13T09:00:00Z";
  const childEnd = "2026-11-13T09:10:00Z";
  const childMeta = Buffer.concat([bytes(1, bytes(1, "file:///repo/antigravity")), bytes(2, stamp(childStart))]).toString("hex");
  const malformedStep = Buffer.concat([bytes(1, stamp("2026-11-13T08:30:00Z")), bytes(20, Buffer.from([0x80]))]).toString("hex");
  const ownStep = (at) => bytes(1, stamp(at)).toString("hex");

  runSql(db, `
    DELETE FROM trajectory_metadata_blob;
    INSERT INTO trajectory_metadata_blob VALUES ('metadata', X'${childMeta}');
    INSERT INTO gen_metadata VALUES (0, X'${generation(100, "malformed-origin-gen", true, childStart).toString("hex")}');
    INSERT INTO steps VALUES
      (1, X'${malformedStep}'),
      (2, X'${ownStep(childStart)}'),
      (3, X'${ownStep(childEnd)}');
  `);

  const rows = await readAntigravitySessions([db]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tokens.total_tokens, 335);
  assert.equal(rows[0].active_ms, 10 * 60_000);
  assert.equal(rows[0].started_at, "2026-11-13T09:00:00.000Z");
});
