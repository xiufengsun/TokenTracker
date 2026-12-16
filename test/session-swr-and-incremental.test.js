"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { runSql } = require("./helpers/sqlite-write");
const { createLocalApiHandler } = require("../src/lib/local-api");
const sessionAnalytics = require("../src/lib/session-analytics");
const { readZcodeDbMessages } = require("../src/lib/rollout");
const wsl = require("../src/lib/wsl-probe");

const AT_1 = "2026-11-13T08:00:00Z";
const AT_2 = "2026-11-13T09:00:00Z";

function vi(n) {
  let value = BigInt(n);
  const out = [];
  do {
    const byte = Number(value & 127n);
    value >>= 7n;
    out.push(byte | (value ? 128 : 0));
  } while (value);
  return Buffer.from(out);
}
function pbNumber(n, value) { return Buffer.concat([vi(n * 8), vi(value)]); }
function pbBytes(n, value) {
  const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([vi(n * 8 + 2), vi(b.length), b]);
}
const pbStamp = (at = AT_1) => pbNumber(1, Math.floor(Date.parse(at) / 1000));

function makeGeneration(input = 100, response = "resp-a", at = AT_1) {
  return pbBytes(1, Buffer.concat([
    pbBytes(19, "claude-opus-4-6"),
    pbBytes(4, Buffer.concat([
      pbNumber(1, 1026),
      pbNumber(2, input),
      pbNumber(3, 30),
      pbNumber(4, 5),
      pbNumber(5, 200),
      pbNumber(9, 10),
      pbNumber(10, 20),
      pbBytes(11, response),
    ])),
    pbBytes(9, pbBytes(4, pbStamp(at))),
    pbBytes(20, Buffer.concat([pbBytes(1, "last_step_index"), pbBytes(2, "0")])),
  ]));
}

function createAntigravitySession(root, id, { withDb = true, input = 100, at = AT_1, responseId = `resp-${id}` } = {}) {
  const db = path.join(root, "conversations", `${id}.db`);
  if (withDb) {
    fs.mkdirSync(path.dirname(db), { recursive: true });
    const metadata = Buffer.concat([pbBytes(1, pbBytes(1, "file:///repo/project")), pbBytes(2, pbStamp(at))]);
    runSql(db, `CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
      CREATE TABLE trajectory_metadata_blob (id TEXT, data BLOB);
      INSERT INTO trajectory_metadata_blob VALUES ('metadata', X'${metadata.toString("hex")}');
      INSERT INTO gen_metadata VALUES (0, X'${makeGeneration(input, responseId, at).toString("hex")}');`);
  }
  const transcript = path.join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, [
    { type: "USER_INPUT", step_index: 0, created_at: at, content: "hello world prompt" },
    { type: "PLANNER_RESPONSE", step_index: 1, created_at: at, content: "short answer text", thinking: "plan" },
  ].map(JSON.stringify).join("\n") + "\n");
  return { db, transcript };
}

async function callEndpoint(handler, endpoint) {
  const url = new URL(`http://localhost${endpoint}`);
  const chunks = [];
  const req = { method: "GET", url: url.pathname + url.search, headers: { host: "localhost" } };
  const res = {
    statusCode: 200,
    setHeader() {},
    writeHead(statusCode) { this.statusCode = statusCode; },
    write(chunk) { chunks.push(chunk); },
    end(body) { if (body) chunks.push(body); },
  };
  assert.equal(await handler(req, res, url), true);
  assert.equal(res.statusCode, 200);
  return JSON.parse(chunks.join(""));
}

test("SWR returns stale snapshot immediately and await_inflight joins single-flight refresh", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-swr-sessions-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".gemini", "antigravity");
  const { transcript } = createAntigravitySession(root, "11111111-1111-4111-8111-111111111111", { withDb: true, input: 100 });

  const originalHome = os.homedir;
  os.homedir = () => home;
  try {
    // Warm initial complete sidecar.
    const initial = await sessionAnalytics.buildSessionAnalytics({ home, force: true });
    assert.equal(initial.length, 1);

    // Expire checked_at beyond 5-minute TTL and add a second session on disk.
    const sidecarPath = sessionAnalytics.resolveSessionSidecarPath(home);
    const metaPath = `${sidecarPath}.meta.json`;
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    meta.checked_at = new Date(Date.now() - 10 * 60_000).toISOString();
    fs.writeFileSync(metaPath, `${JSON.stringify(meta)}\n`);

    createAntigravitySession(root, "22222222-2222-4222-8222-222222222222", { withDb: true, input: 150, at: AT_2 });

    const handler = createLocalApiHandler({ queuePath: path.join(home, "queue.jsonl") });
    const endpoint = "/functions/tokentracker-sessions?include_buckets=0&include_model_detail=0";

    // 1. First request returns stale 1-session snapshot immediately with refreshing: true.
    const staleResp = await callEndpoint(handler, endpoint);
    assert.equal(staleResp.stale, true);
    assert.equal(staleResp.refreshing, true);
    assert.equal(staleResp.returned_count, 1);

    // 2. Follow-up request with await_inflight=1 joins the background scan and sees both sessions.
    const freshResp = await callEndpoint(handler, `${endpoint}&await_inflight=1`);
    assert.equal(freshResp.stale, undefined);
    assert.equal(freshResp.refreshing, undefined);
    assert.equal(freshResp.returned_count, 2);

    // 3. Subsequent normal request hits clean fresh cache (never pinned to refreshing: true)
    //    and checks metadata freshness without opening/hydrating the sidecar JSONL.
    assert.deepEqual(
      sessionAnalytics.peekCachedSessionAnalytics({ home, includeRows: false }),
      { rows: null, stale: false, refreshing: false },
    );
    let sidecarOpensOnCacheHit = 0;
    const origOpenSync = fs.openSync;
    const openMock = t.mock.method(fs, "openSync", (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(sidecarPath)) {
        sidecarOpensOnCacheHit += 1;
      }
      return origOpenSync.call(fs, target, ...rest);
    });
    const cachedResp = await callEndpoint(handler, endpoint);
    openMock.mock.restore();
    assert.equal(cachedResp.stale, undefined);
    assert.equal(cachedResp.refreshing, undefined);
    assert.equal(cachedResp.returned_count, 2);
    assert.equal(sidecarOpensOnCacheHit, 0);

    // 4. Expire TTL again with NO file changes and verify insights SWR also converges cleanly.
    const meta2 = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    meta2.checked_at = new Date(Date.now() - 10 * 60_000).toISOString();
    fs.writeFileSync(metaPath, `${JSON.stringify(meta2)}\n`);

    const staleInsights = await callEndpoint(handler, "/functions/tokentracker-session-insights?from=&to=");
    assert.equal(staleInsights.stale, true);
    assert.equal(staleInsights.refreshing, true);
    const freshInsights = await callEndpoint(handler, "/functions/tokentracker-session-insights?from=&to=&await_inflight=1");
    assert.equal(freshInsights.stale, undefined);
    assert.equal(freshInsights.refreshing, undefined);

    // Keep linter happy with unused transcript reference check.
    assert.ok(fs.existsSync(transcript));
  } finally {
    os.homedir = originalHome;
  }
});

test("Antigravity per-session incremental cache rescans only changed or settings-dependent sessions and keeps db fallback guard", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ag-incremental-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".gemini", "antigravity");
  fs.mkdirSync(root, { recursive: true });
  const settingsPath = path.join(root, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ model: "Gemini 3 Pro" }));

  const s1 = createAntigravitySession(root, "aaaa1111-1111-4111-8111-111111111111", { withDb: true, input: 100 });
  const s2 = createAntigravitySession(root, "bbbb2222-2222-4222-8222-222222222222", { withDb: true, input: 120 });
  // s3 has no db and no explicit model in transcript -> depends on settings.json fallback.
  const s3 = createAntigravitySession(root, "cccc3333-3333-4333-8333-333333333333", { withDb: false });

  const initial = await sessionAnalytics.buildSessionAnalytics({ home, force: true });
  assert.equal(initial.length, 3);
  const s3Initial = initial.find((r) => r.session_id === "cccc3333-3333-4333-8333-333333333333");
  assert.equal(s3Initial.model, "gemini-3-pro");

  // Track which transcript files are read during incremental rebuilds.
  const readTranscripts = [];
  let onReadTranscript = null;
  const origReadFile = fs.promises.readFile;
  t.mock.method(fs.promises, "readFile", async (target, ...rest) => {
    const p = String(target);
    const data = await origReadFile.call(fs.promises, target, ...rest);
    if (p.endsWith("transcript.jsonl")) {
      const resolved = path.resolve(p);
      readTranscripts.push(resolved);
      if (onReadTranscript) onReadTranscript(resolved);
    }
    return data;
  });

  // 1. Modify ONLY s1 transcript -> only s1 should be re-read.
  fs.appendFileSync(s1.transcript, `${JSON.stringify({ type: "USER_INPUT", step_index: 2, created_at: AT_2, content: "follow up" })}\n`);
  readTranscripts.length = 0;
  const afterS1Edit = await sessionAnalytics.buildSessionAnalytics({ home, recheck: true });
  assert.equal(afterS1Edit.length, 3);
  assert.deepEqual(readTranscripts, [path.resolve(s1.transcript)]);
  assert.equal(afterS1Edit.find((r) => r.session_id === "aaaa1111-1111-4111-8111-111111111111").turns, 2);

  // 2. Modify settings.json -> ONLY s3 (which relied on settings fallback) should be re-read; s1 & s2 skip!
  fs.writeFileSync(settingsPath, JSON.stringify({ model: "Claude Sonnet 4.6" }));
  readTranscripts.length = 0;
  const afterSettingsEdit = await sessionAnalytics.buildSessionAnalytics({ home, recheck: true });
  assert.equal(afterSettingsEdit.length, 3);
  assert.deepEqual(readTranscripts, [path.resolve(s3.transcript)]);
  assert.equal(afterSettingsEdit.find((r) => r.session_id === "cccc3333-3333-4333-8333-333333333333").model, "claude-sonnet-4.6");

  // 2.5 Touch a 0-byte .db-wal on s2 -> must NOT invalidate cache (0 transcripts read);
  // writing a non-empty .db-wal or updating .db must invalidate ONLY s2.
  const s2WalPath = `${s2.db}-wal`;
  fs.writeFileSync(s2WalPath, "");
  const future = new Date(Date.now() + 10_000);
  fs.utimesSync(s2WalPath, future, future);
  readTranscripts.length = 0;
  const afterZeroWalTouch = await sessionAnalytics.buildSessionAnalytics({ home, recheck: true });
  assert.equal(afterZeroWalTouch.length, 3);
  assert.deepEqual(readTranscripts, []);
  fs.rmSync(s2WalPath, { force: true });

  runSql(s2.db, `INSERT INTO gen_metadata VALUES (1, X'${makeGeneration(250, "resp-s2-new", AT_2).toString("hex")}')`);
  readTranscripts.length = 0;
  const afterS2DbWrite = await sessionAnalytics.buildSessionAnalytics({ home, recheck: true });
  assert.equal(afterS2DbWrite.length, 3);
  assert.deepEqual(readTranscripts, [path.resolve(s2.transcript)]);

  // 3. Unlink s2's observed .db -> triggers .antigravity-incomplete, skippedFiles === 1, and preserves complete sidecar.
  const sidecarPath = sessionAnalytics.resolveSessionSidecarPath(home);
  const metaPath = `${sidecarPath}.meta.json`;
  const sidecarBefore = fs.readFileSync(sidecarPath, "utf8");
  const s2DbBytes = fs.readFileSync(s2.db);
  fs.unlinkSync(s2.db);

  const partial = await sessionAnalytics.buildSessionAnalytics({ home, recheck: true });
  assert.equal(partial.skippedFiles, 1);
  assert.equal(fs.existsSync(`${metaPath}.antigravity-incomplete`), true);
  assert.equal(fs.readFileSync(sidecarPath, "utf8"), sidecarBefore);
  assert.equal(partial.filter((r) => r.source === "antigravity").length, 3);

  // Restore s2.db -> recovers cleanly.
  fs.writeFileSync(s2.db, s2DbBytes);
  const recovered = await sessionAnalytics.buildSessionAnalytics({ home, recheck: true });
  assert.equal(recovered.skippedFiles, 0);
  assert.equal(fs.existsSync(`${metaPath}.antigravity-incomplete`), false);

  // 4. An existing .antigravity-incomplete marker must bypass per-session reuse
  //    even when no files changed on disk.
  fs.writeFileSync(`${metaPath}.antigravity-incomplete`, "1\n");
  readTranscripts.length = 0;
  const afterMarkerRetry = await sessionAnalytics.buildSessionAnalytics({ home, recheck: true });
  assert.equal(afterMarkerRetry.length, 3);
  assert.equal(readTranscripts.length, 3);
  assert.equal(fs.existsSync(`${metaPath}.antigravity-incomplete`), false);

  // 5. Concurrent append mid-scan must not stamp the stale row with the post-append stat_key.
  fs.appendFileSync(s3.transcript, `${JSON.stringify({ type: "USER_INPUT", step_index: 2, created_at: AT_2, content: "turn two" })}\n`);
  let appendedDuringScan = false;
  onReadTranscript = (resolved) => {
    if (!appendedDuringScan && resolved === path.resolve(s3.transcript)) {
      appendedDuringScan = true;
      fs.appendFileSync(s3.transcript, `${JSON.stringify({ type: "USER_INPUT", step_index: 3, created_at: AT_2, content: "turn three mid-scan" })}\n`);
    }
  };
  readTranscripts.length = 0;
  const duringConcurrentWrite = await sessionAnalytics.buildSessionAnalytics({ home, recheck: true });
  onReadTranscript = null;
  assert.equal(appendedDuringScan, true);
  assert.deepEqual(readTranscripts, [path.resolve(s3.transcript)]);
  assert.equal(duringConcurrentWrite.find((r) => r.session_id === "cccc3333-3333-4333-8333-333333333333").turns, 2);
  const metaAfterConcurrent = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  assert.equal(metaAfterConcurrent.signature, "");

  // Next normal request within the 5-minute TTL (without refresh=1) must see the empty
  // signature as stale/refreshing, and await_inflight=1 must rebuild ONLY s3 to pick up turn three.
  const originalHome = os.homedir;
  os.homedir = () => home;
  try {
    const handler = createLocalApiHandler({ queuePath: path.join(home, "queue.jsonl") });
    const endpoint = "/functions/tokentracker-sessions?include_buckets=0&include_model_detail=0";

    readTranscripts.length = 0;
    const staleAfterRace = await callEndpoint(handler, endpoint);
    assert.equal(staleAfterRace.stale, true);
    assert.equal(staleAfterRace.refreshing, true);
    assert.equal(staleAfterRace.sessions.find((r) => r.session_id === "cccc3333-3333-4333-8333-333333333333").turns, 2);

    const converged = await callEndpoint(handler, `${endpoint}&await_inflight=1`);
    assert.equal(converged.stale, undefined);
    assert.equal(converged.refreshing, undefined);
    assert.deepEqual(readTranscripts, [path.resolve(s3.transcript)]);
    assert.equal(converged.sessions.find((r) => r.session_id === "cccc3333-3333-4333-8333-333333333333").turns, 3);

    const cleanAfterConverge = await callEndpoint(handler, endpoint);
    assert.equal(cleanAfterConverge.stale, undefined);
    assert.equal(cleanAfterConverge.refreshing, undefined);
    assert.equal(cleanAfterConverge.sessions.find((r) => r.session_id === "cccc3333-3333-4333-8333-333333333333").turns, 3);
  } finally {
    os.homedir = originalHome;
  }
});

test("transcript-only Antigravity session with reported DONE usage does not block later snapshots", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ag-transcript-reported-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".gemini", "antigravity");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ model: "Claude Sonnet 4.6" }));

  const id1 = "dddd4444-4444-4444-8444-444444444444";
  const t1 = path.join(root, "brain", id1, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(t1), { recursive: true });
  fs.writeFileSync(t1, [
    { type: "USER_INPUT", step_index: 0, created_at: AT_1, content: "hello" },
    { type: "PLANNER_RESPONSE", step_index: 1, status: "DONE", created_at: AT_1, input_tokens: 180, output_tokens: 40, content: "done" },
  ].map(JSON.stringify).join("\n") + "\n");

  const initial = await sessionAnalytics.buildSessionAnalytics({ home, force: true });
  assert.equal(initial.length, 1);
  assert.equal(initial[0].usage_precision, "reported");
  assert.equal(initial[0].total_tokens, 220);

  const sidecarPath = sessionAnalytics.resolveSessionSidecarPath(home);
  const metaPath = `${sidecarPath}.meta.json`;
  const initialMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  assert.deepEqual(initialMeta.antigravity_observed_databases, []);

  // Add an unrelated Claude session and recheck: must NOT fail expecting a never-observed .db.
  const claudeFile = path.join(home, ".claude", "projects", "demo", "c1.jsonl");
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  fs.writeFileSync(claudeFile, [
    {
      type: "user",
      sessionId: "claude-s1",
      cwd: "/repo/demo",
      timestamp: AT_1,
      message: { role: "user", content: "hi" },
    },
    {
      type: "assistant",
      sessionId: "claude-s1",
      cwd: "/repo/demo",
      timestamp: AT_1,
      message: {
        id: "msg-1",
        role: "assistant",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 50, output_tokens: 25 },
      },
    },
  ].map(JSON.stringify).join("\n") + "\n");

  const afterClaude = await sessionAnalytics.buildSessionAnalytics({ home, recheck: true });
  assert.equal(afterClaude.skippedFiles, 0);
  assert.equal(fs.existsSync(`${metaPath}.antigravity-incomplete`), false);
  assert.equal(afterClaude.length, 2);
  const peekAfterClaude = sessionAnalytics.peekCachedSessionAnalytics({ home });
  assert.equal(peekAfterClaude.stale, false);

  // Add a second Antigravity session and verify it appears cleanly on recheck.
  createAntigravitySession(root, "eeee5555-5555-4555-8555-555555555555", { withDb: true, input: 120, at: AT_2 });
  const afterSecondAg = await sessionAnalytics.buildSessionAnalytics({ home, recheck: true });
  assert.equal(afterSecondAg.skippedFiles, 0);
  assert.equal(fs.existsSync(`${metaPath}.antigravity-incomplete`), false);
  assert.equal(afterSecondAg.length, 3);
  assert.equal(afterSecondAg.filter((r) => r.source === "antigravity").length, 2);
});

test("Antigravity incremental scan preserves full-scan path precedence across Windows both-mode mirrors", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ag-both-mode-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const nativeHome = path.join(base, "a-native");
  const wslHome = path.join(base, "z-wsl");
  const nativeGemini = path.join(nativeHome, ".gemini", "antigravity");
  const wslGemini = path.join(wslHome, ".gemini", "antigravity");
  fs.mkdirSync(nativeGemini, { recursive: true });
  fs.mkdirSync(wslGemini, { recursive: true });

  const sharedId = "ffff6666-6666-4666-8666-666666666666";
  // Cache the later-sorting WSL mirror first with input=500.
  createAntigravitySession(wslGemini, sharedId, { withDb: true, input: 500, responseId: "resp-wsl" });

  const origHome = os.homedir;
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, "platform");
  const origEnv = {
    TOKENTRACKER_WSL_MODE: process.env.TOKENTRACKER_WSL_MODE,
    GEMINI_HOME: process.env.GEMINI_HOME,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
  };
  os.homedir = () => nativeHome;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  process.env.TOKENTRACKER_WSL_MODE = "both";
  delete process.env.GEMINI_HOME;
  process.env.APPDATA = path.join(nativeHome, "AppData", "Roaming");
  process.env.LOCALAPPDATA = path.join(nativeHome, "AppData", "Local");
  t.mock.method(wsl, "discoverWslHome", (sub) => (sub === ".gemini" ? path.join(wslHome, ".gemini") : null));

  try {
    const initial = await sessionAnalytics.buildSessionAnalytics({ home: nativeHome, force: true });
    assert.equal(initial.length, 1);
    assert.equal(initial[0].tokens.input_tokens, 500);

    // Now the earlier-sorting native mirror appears with the same variant+id and input=100.
    createAntigravitySession(nativeGemini, sharedId, { withDb: true, input: 100, responseId: "resp-native" });

    const recheck1 = await sessionAnalytics.buildSessionAnalytics({ home: nativeHome, recheck: true });
    assert.equal(recheck1.length, 1);
    assert.equal(recheck1[0].tokens.input_tokens, 100);

    const recheck2 = await sessionAnalytics.buildSessionAnalytics({ home: nativeHome, recheck: true });
    assert.equal(recheck2.length, 1);
    assert.equal(recheck2[0].tokens.input_tokens, 100);

    const forced = await sessionAnalytics.buildSessionAnalytics({ home: nativeHome, force: true });
    assert.equal(forced.length, 1);
    assert.equal(forced[0].tokens.input_tokens, 100);
  } finally {
    os.homedir = origHome;
    if (origPlatformDesc) Object.defineProperty(process, "platform", origPlatformDesc);
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("ZCode SQL pushdown with usageOnly and beforeUpdatedAt matches full legacy read exactly", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-zcode-pushdown-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, "db.sqlite");

  const tLegacy = Date.UTC(2026, 8, 1, 10, 0, 0);
  const tNative = Date.UTC(2026, 8, 2, 10, 0, 0);
  const tAfterNative = Date.UTC(2026, 8, 3, 10, 0, 0);

  runSql(dbPath, `
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE model_usage (
      id TEXT PRIMARY KEY, logical_request_id TEXT, attempt_index INTEGER,
      session_id TEXT, provider_id TEXT, model_id TEXT, status TEXT,
      started_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, query_source TEXT,
      input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
      cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER
    );
    INSERT INTO session VALUES ('s-legacy', NULL, '/repo/legacy', 'Legacy', ${tLegacy}, ${tLegacy});
    INSERT INTO session VALUES ('s-native', NULL, '/repo/native', 'Native', ${tNative}, ${tAfterNative});
    INSERT INTO message VALUES (
      'm-old-1', 's-legacy', ${tLegacy}, ${tLegacy},
      '${JSON.stringify({
        id: "m-old-1",
        sessionID: "s-legacy",
        role: "assistant",
        providerID: "builtin:zai-start-plan",
        modelID: "glm-4.7",
        time: { created: tLegacy, completed: tLegacy },
        path: { cwd: "/repo/legacy" },
        tokens: { input: 500, output: 120, reasoning: 20, cache: { read: 100, write: 50 } },
        extraLargeToolOutput: "x".repeat(2048),
      })}'
    );
    INSERT INTO message VALUES (
      'm-post-boundary', 's-native', ${tAfterNative}, ${tAfterNative},
      '${JSON.stringify({
        id: "m-post-boundary",
        sessionID: "s-native",
        role: "assistant",
        providerID: "builtin:zai-start-plan",
        modelID: "glm-4.7",
        time: { created: tAfterNative, completed: tAfterNative },
        tokens: { input: 9999, output: 999, reasoning: 0, cache: { read: 0, write: 0 } },
      })}'
    );
    INSERT INTO model_usage VALUES (
      'mu-1', 'req-1', 0, 's-native', 'builtin:zai-start-plan', 'glm-4.7', 'completed',
      ${tNative}, 2000, 300, 'chat', 800, 160, 40, 20, 200
    );
  `);

  const fullMessages = readZcodeDbMessages(dbPath, { readOnly: true }, { propagateReadFailure: true, usageOnly: false });
  const projectedMessages = readZcodeDbMessages(dbPath, { readOnly: true }, { propagateReadFailure: true, usageOnly: true });

  assert.equal(projectedMessages.length, fullMessages.length);
  assert.equal(projectedMessages.length, 2);
  assert.deepEqual(
    projectedMessages.map((m) => ({ id: m.id, sessionID: m.sessionID, tokens: m.data.tokens, modelID: m.data.modelID, cwd: m.data.path?.cwd })),
    fullMessages.map((m) => ({ id: m.id, sessionID: m.sessionID, tokens: m.data.tokens, modelID: m.data.modelID, cwd: m.data.path?.cwd })),
  );

  const scanned = await sessionAnalytics.scanZcodeSessions([dbPath]);
  assert.equal(scanned.length, 2);
  const legacySession = scanned.find((r) => r.session_id === "s-legacy");
  const nativeSession = scanned.find((r) => r.session_id === "s-native");
  assert.equal(legacySession.total_tokens, 620);
  assert.equal(nativeSession.total_tokens, 960);

  // Also verify TEXT-stored time_updated values (both epoch-ms and epoch-second strings)
  // are cast numerically in SQL rather than dropped by SQLite TEXT > INTEGER comparisons.
  const textDbPath = path.join(tmp, "db-text.sqlite");
  const tLegacySec = Math.floor((tLegacy + 60_000) / 1000);
  runSql(textDbPath, `
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated TEXT, data TEXT);
    CREATE TABLE model_usage (
      id TEXT PRIMARY KEY, logical_request_id TEXT, attempt_index INTEGER,
      session_id TEXT, provider_id TEXT, model_id TEXT, status TEXT,
      started_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, query_source TEXT,
      input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
      cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER
    );
    INSERT INTO session VALUES ('s-legacy-ms', NULL, '/repo/legacy', 'Legacy MS', ${tLegacy}, '${tLegacy}');
    INSERT INTO session VALUES ('s-legacy-sec', NULL, '/repo/legacy-sec', 'Legacy Sec', ${tLegacy + 60_000}, '${tLegacySec}');
    INSERT INTO session VALUES ('s-native', NULL, '/repo/native', 'Native', ${tNative}, '${tAfterNative}');
    INSERT INTO message VALUES (
      'm-text-ms', 's-legacy-ms', ${tLegacy}, '${tLegacy}',
      '${JSON.stringify({
        id: "m-text-ms",
        sessionID: "s-legacy-ms",
        role: "assistant",
        providerID: "builtin:zai-start-plan",
        modelID: "glm-4.7",
        time: { created: tLegacy, completed: tLegacy },
        tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
      })}'
    );
    INSERT INTO message VALUES (
      'm-text-sec', 's-legacy-sec', ${tLegacy + 60_000}, '${tLegacySec}',
      '${JSON.stringify({
        id: "m-text-sec",
        sessionID: "s-legacy-sec",
        role: "assistant",
        providerID: "builtin:zai-start-plan",
        modelID: "glm-4.7",
        time: { created: tLegacy + 60_000, completed: tLegacy + 60_000 },
        tokens: { input: 200, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
      })}'
    );
    INSERT INTO message VALUES (
      'm-text-post', 's-native', ${tAfterNative}, '${tAfterNative}',
      '${JSON.stringify({
        id: "m-text-post",
        sessionID: "s-native",
        role: "assistant",
        providerID: "builtin:zai-start-plan",
        modelID: "glm-4.7",
        time: { created: tAfterNative, completed: tAfterNative },
        tokens: { input: 9999, output: 999, reasoning: 0, cache: { read: 0, write: 0 } },
      })}'
    );
    INSERT INTO model_usage VALUES (
      'mu-text-1', 'req-text-1', 0, 's-native', 'builtin:zai-start-plan', 'glm-4.7', 'completed',
      ${tNative}, 2000, 300, 'chat', 800, 160, 40, 20, 200
    );
  `);

  const textFull = readZcodeDbMessages(textDbPath, { readOnly: true }, { propagateReadFailure: true, usageOnly: false });
  const textProjected = readZcodeDbMessages(textDbPath, { readOnly: true }, { propagateReadFailure: true, usageOnly: true });
  assert.equal(textProjected.length, 3);
  assert.equal(textFull.length, 3);
  assert.deepEqual(
    textProjected.map((m) => ({ id: m.id, tokens: m.data.tokens })),
    textFull.map((m) => ({ id: m.id, tokens: m.data.tokens })),
  );
  const textScanned = await sessionAnalytics.scanZcodeSessions([textDbPath]);
  assert.equal(textScanned.find((r) => r.session_id === "s-legacy-ms").total_tokens, 600);
  assert.equal(textScanned.find((r) => r.session_id === "s-legacy-sec").total_tokens, 250);
  assert.equal(textScanned.find((r) => r.session_id === "s-native").total_tokens, 960);
});
