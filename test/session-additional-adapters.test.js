"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { scanAdditionalSessions, discoverAdditionalSessions, SOURCES } = require("../src/lib/additional-session-adapters");
const { buildSessionAnalytics, listSessionsForBrowser } = require("../src/lib/session-analytics");
const timestamp = "2026-11-28T15:36:44.159Z";
const time = Date.parse(timestamp);
const write = (home, rel, value, lines = false) => {
  const file = path.join(home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines ? value.map(JSON.stringify).join("\n") + "\n" : JSON.stringify(value));
  return file;
};
const fixture = (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-adapter-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
};
test("Gemini CLI delayed usage and duplicate messages remain one session", async (t) => {
  const home = fixture(t);
  const record = { id: "g1", timestamp, type: "gemini", model: "gemini-3-pro", tokens: { input: 100, output: 20, cached: 10, thoughts: 5, total: 135 }, content: "SECRET_FIXTURE" };
  const file = write(home, ".gemini/tmp/proj/chats/session-demo.jsonl", [{ sessionId: "g1", startTime: timestamp }, record, record], true);
  const [row] = await scanAdditionalSessions("gemini", [file], { HOME: home });
  assert.equal(row.session_id, "g1");
  assert.equal(row.total_tokens, 135);
  assert.equal(row.usage_buckets.length, 1);
  assert.equal(row.usage_time_precision, "half_hour");
  assert.ok(!JSON.stringify(row).includes("SECRET_FIXTURE"));
});
test("Droid cumulative snapshots retain lifetime usage, not fabricated time", async (t) => {
  const home = fixture(t);
  const file = write(home, ".factory/sessions/proj/d1.settings.json", { model: "claude-sonnet-4-6", tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10 } });
  const [row] = await scanAdditionalSessions("droid", [file], { HOME: home });
  assert.equal(row.session_id, "d1");
  assert.ok(row.total_tokens >= 120);
  assert.equal(row.usage_time_precision, "session_snapshot");
  assert.equal(row.usage_buckets, undefined);
});
test("Reasonix reads content-free sidecar, cache and reasoning disjoint", async (t) => {
  const home = fixture(t);
  const file = write(home, ".reasonix/projects/proj/sessions/r1.jsonl.telemetry.json", { version: 2, usage: { promptTokens: 1000, cacheHitTokens: 800, cacheMissTokens: 200, cacheWriteTokens: 60, completionTokens: 300, reasoningTokens: 120, requestCount: 2 } });
  write(home, ".reasonix/projects/proj/sessions/r1.jsonl.meta", { id: "r1", model: "deepseek/deepseek-reasoner", updated_at: timestamp });
  const [row] = await scanAdditionalSessions("reasonix", [file], { HOME: home });
  assert.equal(row.total_tokens, 1300);
  assert.equal(row.tokens.input_tokens, 140);
  assert.equal(row.tokens.output_tokens, 180);
  assert.equal(row.usage_time_precision, "session_snapshot");
});
for (const source of ["roocode", "kilo-code"]) {
  test(source + " task API requests deduplicate deleted mirror", async (t) => {
    const home = fixture(t);
    const event = { ts: time, say: "api_req_started", text: JSON.stringify({ tokensIn: 100, tokensOut: 20, cacheReads: 10, cacheWrites: 3, inferenceProvider: "anthropic", apiProtocol: "anthropic" }) };
    const rel = `fixture/${source}/task-a/ui_messages.json`;
    const file = write(home, rel, [event, { ...event, say: "api_req_deleted" }]);
    const [row] = await scanAdditionalSessions(source, [file], { HOME: home });
    assert.equal(row.session_id, "task-a");
    assert.equal(row.total_tokens, 133);
  });
}
test("Cline fixture uses the same disjoint counters as its collector", async (t) => {
  const home = fixture(t);
  const file = path.join(home, "fixture-cline-session.messages.json");
  fs.copyFileSync(path.join(__dirname, "fixtures", "cline", "session.messages.json"), file);
  const [row] = await scanAdditionalSessions("cline", [file], { HOME: home });
  assert.equal(row.total_tokens, 33547);
  assert.equal(row.tokens.cached_input_tokens, 10922);
});
test("Muse Code session counts provider usage once across copied IDs", async (t) => {
  const home = fixture(t);
  const model = (id) => ({ stream: { kind: "session", id }, recorded_at: time * 1000, payload_type: "run.model.configured", payload: { record: { run_stream: { id: "r" }, model_id: "muse-wonder-full-1.0" } } });
  const use = (id, usageId) => ({ stream: { kind: "session", id }, recorded_at: time * 1000, payload_type: "runtime.session", payload: { run_id: "r", event: { kind: "goal_usage_attribution", record: { usage_id: usageId, usage_family: "provider", quantity: { reported: true, input_tokens: 100, cached_tokens: 20, output_tokens: 10 } } } } });
  const a = write(home, "a/session.jsonl", [model("s1"), use("s1", "m1")], true);
  const b = write(home, "b/session.jsonl", [model("s2"), use("s2", "m1"), use("s2", "m2")], true);
  const rows = await scanAdditionalSessions("muse", [a, b], { HOME: home });
  assert.equal(rows.length, 2);
  assert.equal(rows.reduce((sum, row) => sum + row.total_tokens, 0), 220);
});
test("Command Code same event in fork is counted once using exact timestamp", async (t) => {
  const home = fixture(t);
  const message = { type: "message", id: "m1", timestamp, usage: { inputTokens: 10, outputTokens: 5 }, model: "deepseek/deepseek-v4.1-flash", message: "SECRET_FIXTURE" };
  const a = write(home, "a.jsonl", [{ type: "session", id: "s1", cwd: "/test" }, message], true);
  const b = write(home, "b.jsonl", [{ type: "session", id: "s2" }, message], true);
  const rows = await scanAdditionalSessions("command-code", [a, b], { HOME: home });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].usage_time_precision, "event");
  assert.equal(rows[0].total_tokens, 15);
  assert.ok(!JSON.stringify(rows).includes("SECRET_FIXTURE"));
});
test("fixture discovery & actual session API include new sources and never scan external overrides", async (t) => {
  const home = fixture(t);
  write(home, ".gemini/tmp/proj/chats/session-demo.jsonl", [{ sessionId: "g1", startTime: timestamp }, { id: "g", timestamp, type: "gemini", model: "gemini-3-pro", tokens: { input: 100, output: 20, total: 120 } }], true);
  const inventory = await discoverAdditionalSessions(home, { GEMINI_HOME: "/must-not-be-read" });
  assert.deepEqual(Object.keys(inventory.discovered), SOURCES);
  assert.equal(inventory.discovered.gemini.length, 1);
  const rows = await buildSessionAnalytics({ home, force: true });
  const browser = listSessionsForBrowser(rows, { from: "2026-11-28", to: "2026-11-28" });
  assert.equal(browser.sessions.find((row) => row.source === "gemini")?.total_tokens, 120);
  assert.equal(browser.sessions.find((row) => row.source === "gemini")?.usage_time_precision, "half_hour");
});

// Reproduce macOS /var -> /private/var without requiring a macOS runner.
// Windows uses an unprivileged directory junction; POSIX uses a symlink.
function directoryAlias(t, target, alias) {
  try { fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(error.code)) {
      t.skip(`directory alias unavailable: ${error.code}`);
      return false;
    }
    throw error;
  }
  return true;
}
const aliasGeminiRows = () => [
  { sessionId: "alias-session", startTime: timestamp },
  { id: "alias-event", timestamp, type: "gemini", model: "gemini-3-pro", tokens: { input: 10, output: 5, total: 15 } },
];
test("trusted HOME ancestor alias accepts ordinary primary and canonical mirror exactly once", async (t) => {
  const parent = fixture(t), realParent = path.join(parent, "physical"), aliasParent = path.join(parent, "alias");
  fs.mkdirSync(realParent);
  if (!directoryAlias(t, realParent, aliasParent)) return;
  const home = path.join(aliasParent, "home");
  const rel = ".gemini/tmp/proj/chats/session-alias.jsonl";
  const file = write(home, rel, aliasGeminiRows(), true);
  const canonical = fs.realpathSync(file);
  assert.notEqual(path.resolve(file), canonical);
  const inventory = await discoverAdditionalSessions(home, { GEMINI_HOME: "/must-not-be-read" });
  assert.equal(inventory.discovered.gemini.length, 1);
  assert.equal(fs.realpathSync(inventory.discovered.gemini[0]), canonical);
  const rows = await scanAdditionalSessions("gemini", [file, canonical], { HOME: home });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total_tokens, 15);
  assert.equal(rows.skippedFiles || 0, 0);
  const browser = listSessionsForBrowser(await buildSessionAnalytics({ home, force: true }), { from: "2026-11-28", to: "2026-11-28" });
  assert.equal(browser.sessions.find(row => row.source === "gemini")?.total_tokens, 15);
});
test("canonical HOME does not authorize a nested directory alias or external fixture path", async (t) => {
  const parent = fixture(t), realParent = path.join(parent, "physical"), aliasParent = path.join(parent, "alias");
  fs.mkdirSync(realParent);
  if (!directoryAlias(t, realParent, aliasParent)) return;
  const home = path.join(aliasParent, "home"), outside = path.join(parent, "outside");
  const innerFile = write(home, "inside/session-alias.jsonl", aliasGeminiRows(), true);
  const outerFile = write(outside, "session-alias.jsonl", aliasGeminiRows(), true);
  const innerAlias = path.join(home, "nested-inner"), outerAlias = path.join(home, "nested-outer");
  if (!directoryAlias(t, path.dirname(innerFile), innerAlias) || !directoryAlias(t, outside, outerAlias)) return;
  const rows = await scanAdditionalSessions("gemini", [path.join(innerAlias, path.basename(innerFile)), path.join(outerAlias, path.basename(outerFile)), outerFile], { HOME: home });
  assert.equal(rows.length, 0);
  assert.equal(rows.skippedFiles, 3);
  // A legitimate, unaliased descendant still works under the trusted root.
  const accepted = await scanAdditionalSessions("gemini", [innerFile], { HOME: home });
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].total_tokens, 15);
});

test("Craft Agents cumulative header is a session snapshot", async (t) => {
  const home = fixture(t);
  const file = write(home, "craft/sessions/craft-a/session.jsonl", [{ id: "craft-a", createdAt: time - 1000, lastMessageAt: time, model: "claude-sonnet-4-6", tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, totalTokens: 130 } }], true);
  const [row] = await scanAdditionalSessions("craft", [file], { HOME: home });
  assert.equal(row.total_tokens, 130);
  assert.equal(row.usage_time_precision, "session_snapshot");
});

test("Kilo CLI OpenCode schema stays separate from OpenCode source", async (t) => {
  const home = fixture(t);
  const file = path.join(home, ".local", "share", "kilo", "kilo.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT); CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)");
  db.prepare("INSERT INTO session VALUES (?, ?, ?)").run("k1", null, "/repo/kilo");
  db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run("m1", "k1", time, time + 100, JSON.stringify({ role: "assistant", modelID: "gpt-5", tokens: { input: 100, output: 20 }, time: { created: time, completed: time + 100 } }));
  db.close();
  const rows = await buildSessionAnalytics({ home, force: true });
  const kilo = rows.find((row) => row.source === "kilo-cli");
  assert.equal(kilo?.total_tokens, 120);
  assert.equal(kilo?.session_id, "k1");
  assert.equal(rows.filter((row) => row.source === "opencode").length, 0);
});

test("WorkBuddy CN and AI preserve distinct source identity and dedup response IDs; context-only DB is not usage", async (t) => {
  const home = fixture(t);
  const rows = [{ sessionId: "s", id: "a", timestamp: time, cwd: "/repo/work", providerData: { messageId: "r", model: "deepseek-v4", rawUsage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 5 } } } }];
  const file = write(home, "workbuddy/projects/a/s.jsonl", [rows[0], { ...rows[0], id: "b" }], true);
  const trace = write(home, "workbuddy/traces/s.json", { trace: { sessionId: "s", startedAt: time, modelInfo: { totalInputTokens: 100, totalOutputTokens: 20 } } });
  const dbPath = path.join(home, "workbuddy", "workbuddy.db");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE session_usage (session_id TEXT, used INTEGER, updated_at INTEGER); CREATE TABLE sessions (id TEXT, cwd TEXT, model TEXT)");
  db.prepare("INSERT INTO session_usage VALUES (?, ?, ?)").run("context-only", 88000, time);
  db.close();
  for (const source of ["workbuddy", "workbuddy-ai"]) {
    const result = await scanAdditionalSessions(source, [file, trace, dbPath], { HOME: home });
    assert.equal(result.length, 1);
    assert.equal(result[0].total_tokens, 120);
    assert.equal(result[0].tokens.cached_input_tokens, 30);
    assert.equal(result[0].tokens.reasoning_output_tokens, 5);
    assert.equal(result[0].usage_time_precision, "event");
  }
});

test("Goose reads cumulative per-session SQLite data without synthesizing timing", async (t) => {
  const home = fixture(t);
  const dbPath = path.join(home, "sessions.db");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE sessions (id TEXT, model_config_json TEXT, created_at TEXT, accumulated_total_tokens INTEGER, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER)");
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)").run("goose1", JSON.stringify({ model_name: "gpt-5" }), timestamp, 140, 100, 30);
  db.close();
  const [row] = await scanAdditionalSessions("goose", [dbPath], { HOME: home });
  assert.equal(row.total_tokens, 140);
  assert.equal(row.tokens.reasoning_output_tokens, 10);
  assert.equal(row.usage_time_precision, "session_snapshot");
});

test("Hermes cumulative session counters and original timestamps", async (t) => {
  const home = fixture(t);
  const file = path.join(home, "state.db");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE sessions (id TEXT, model TEXT, started_at INTEGER, ended_at INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, message_count INTEGER)");
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("h1", "gpt-5", time/1000, time/1000 + 10, 100, 20, 10, 5, 6, 1);
  db.close();
  const [row] = await scanAdditionalSessions("hermes", [file], { HOME: home });
  assert.equal(row.total_tokens, 141);
  assert.equal(row.usage_time_precision, "session_snapshot");
});
test("Devin preserves canonical request ownership and excludes replay", async (t) => {
  const home = fixture(t);
  const file = path.join(home, "sessions.db");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE sessions (id TEXT, working_directory TEXT, created_at INTEGER); CREATE TABLE message_nodes (row_id INTEGER, session_id TEXT, chat_message TEXT)");
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("old", "/repo", time/1000);
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("fork", "/repo", time/1000 + 10);
  const item = JSON.stringify({ role: "assistant", content: "SECRET_FIXTURE", metadata: { request_id: "req1", generation_model: "swe-2", started_generation_at: timestamp, created_at: timestamp, metrics: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 20, cache_creation_tokens: 5 } } });
  db.prepare("INSERT INTO message_nodes VALUES (?, ?, ?)").run(1, "old", item);
  db.prepare("INSERT INTO message_nodes VALUES (?, ?, ?)").run(2, "fork", item);
  db.close();
  const rows = await scanAdditionalSessions("devin", [file], { HOME: home });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session_id, "old");
  assert.equal(rows[0].total_tokens, 135);
  assert.ok(!JSON.stringify(rows).includes("SECRET_FIXTURE"));
});
test("OpenClaw imported legacy JSONL and SQLite usage are not duplicated", async (t) => {
  const home = fixture(t);
  const event = { type: "message", id: "e1", timestamp, message: { role: "assistant", model: "gpt-5", usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, totalTokens: 125 } } };
  const file = write(home, "session-import/s1.jsonl", [event], true);
  const dbPath = path.join(home, "openclaw-agent.sqlite");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT); CREATE TABLE session_windows (session_id TEXT, reason TEXT)");
  db.prepare("INSERT INTO session_windows VALUES (?, ?)").run("s1", "new");
  db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?)").run("s1", 1, JSON.stringify(event));
  db.prepare("INSERT INTO transcript_events VALUES (?, ?, ?)").run("s1", 2, JSON.stringify({ ...event, id: "e2" }));
  db.close();
  const rows = await scanAdditionalSessions("openclaw", [file, dbPath], { HOME: home });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total_tokens, 250);
});

for (const source of ["deepai", "free-pi", "prime-agent"]) {
  test(source + " session adapter reuses pi-family normalization and keeps source identity", async (t) => {
    const home = fixture(t);
    const message = { type: "message", id: "m1", timestamp, message: { role: "assistant", model: "gpt-5", provider: "openai", timestamp: time, usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, totalTokens: 135 } } };
    const file = write(home, "session.jsonl", [{ type: "session", id: "s1", cwd: "/repo", timestamp }, message, message], true);
    const [row] = await scanAdditionalSessions(source, [file], { HOME: home, USERPROFILE: home, TOKENTRACKER_WSL: "native-only" });
    assert.equal(row.total_tokens, 135);
    assert.equal(row.session_id, "s1");
    if (source === "prime-agent") assert.equal(row.model_usage[0].backend_usage[0].source, "prime-agent-openai");
  });
}
test("MiniMax Code uses stable session directory and deduplicates message IDs", async (t) => {
  const home = fixture(t);
  const message = { message_id: "m1", message: { role: "assistant", model: "MiniMax-M2.7", provider: "minimax", timestamp: time, usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, totalTokens: 135 } } };
  const file = write(home, "2026/11/28/15-36-session_s1/messages.jsonl", [message, message], true);
  const [row] = await scanAdditionalSessions("minimax-code", [file], { HOME: home });
  assert.equal(row.total_tokens, 135);
  assert.equal(row.session_id, "s1");
});

test("CodeBuddy JSONL rounds use the collector and do not count extension mirrors", async (t) => {
  const home = fixture(t);
  const message = { sessionId: "s1", id: "a", timestamp: time, cwd: "/repo", providerData: { messageId: "req", model: "gpt-5", rawUsage: { prompt_tokens: 100, completion_tokens: 20 } } };
  const file = write(home, "session.jsonl", [message, { ...message, id: "b" }], true);
  const [row] = await scanAdditionalSessions("codebuddy", [file], { HOME: home });
  assert.equal(row.total_tokens, 120);
  assert.equal(row.session_id, "s1");
});
test("Zed reads actual thread lifetime usage with provider exclusion", async (t) => {
  const home = fixture(t);
  const file = path.join(home, "threads.db");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE threads (id TEXT, updated_at TEXT, created_at TEXT, data_type TEXT, data BLOB)");
  db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?)").run("z1", timestamp, timestamp, "json", Buffer.from(JSON.stringify({ model: { provider: "zed.dev", model: "gpt-5" }, request_token_usage: [{ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 10 }] })));
  db.close();
  const [row] = await scanAdditionalSessions("zed", [file], { HOME: home });
  assert.equal(row.total_tokens, 130);
  assert.equal(row.usage_time_precision, "session_snapshot");
});
test("TRAE projected usage turns retain latest copy, exclude unidentified sessions, and keep pricing uncertainty", async (t) => {
  const { scanTrae } = require("../src/lib/additional-session-adapters");
  const original = { session_id: "s1", turn_id: "t1", created_at: time, updated_at: time, model: "gpt-5.2__dollar__dev", usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } };
  const corrected = { ...original, updated_at: time + 1000, usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 } };
  const rows = await scanTrae(["a", "b"], {}, async (file) => file === "a" ? [original, { ...original, session_id: null }] : [corrected]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total_tokens, 220);
  assert.equal(rows[0].model, "gpt-5.2");
  assert.equal(rows[0].usage_time_precision, "event");
});

test("AStudio and Every Code rollouts use original protocol without merging distinct sessions", async (t) => {
  const home = fixture(t);
  const usage = { input_tokens: 100, output_tokens: 20, cached_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 120 };
  const transcript = (id) => [{ type: "session_meta", timestamp, payload: { id, cwd: "/repo", timestamp } },
    { type: "turn_context", timestamp, payload: { model: "gpt-5", cwd: "/repo" } },
    { type: "event_msg", timestamp, payload: { type: "token_count", info: { last_token_usage: usage, total_token_usage: usage } } }];
  const id1 = "11111111-1111-4111-8111-111111111111";
  const id2 = "22222222-2222-4222-8222-222222222222";
  write(home, ".acode/sessions/2026/11/28/rollout-2026-11-28T15-36-44-" + id1 + ".jsonl", transcript(id1), true);
  write(home, ".code/sessions/2026/11/28/rollout-2026-11-28T15-36-44-" + id2 + ".jsonl", transcript(id2), true);
  const rows = await buildSessionAnalytics({ home, force: true });
  assert.equal(rows.find((row) => row.source === "acode")?.total_tokens, 120);
  assert.equal(rows.find((row) => row.source === "every-code")?.total_tokens, 120);
});
test("Copilot session store imports normalized usage events once; legacy aggregate is not fabricated", async (t) => {
  const home = fixture(t);
  const file = path.join(home, "session-store.db");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE assistant_usage_events (id INTEGER, session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, token_details_json TEXT, created_at TEXT)");
  db.prepare("INSERT INTO assistant_usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(1, "s1", "gpt-5", 100, 20, 10, 5, 2, null, timestamp);
  db.close();
  const copy = path.join(home, "other-store.db");
  fs.copyFileSync(file, copy);
  const rows = await scanAdditionalSessions("copilot", [file, copy], { HOME: home });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].total_tokens, 120);
  assert.equal(rows[0].tokens.reasoning_output_tokens, 2);
});
test("Unsloth chat threads use actual thread IDs, not API requests", async (t) => {
  const home = fixture(t);
  const file = path.join(home, "studio.db");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE chat_threads (id TEXT, model_id TEXT); CREATE TABLE chat_messages (id TEXT, thread_id TEXT, role TEXT, metadata_json TEXT, created_at INTEGER)");
  db.prepare("INSERT INTO chat_threads VALUES (?, ?)").run("u1", "model-a");
  db.prepare("INSERT INTO chat_messages VALUES (?, ?, ?, ?, ?)").run("m1", "u1", "assistant", JSON.stringify({ responseDetails: { responseModelId: "model-a", providerType: "local" }, contextUsage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 } }), time);
  db.close();
  const [row] = await scanAdditionalSessions("unsloth", [file], { HOME: home });
  assert.equal(row.session_id, "u1");
  assert.equal(row.total_tokens, 120);
});
for (const [source, provider] of [["mimo", "mimo"], ["dumate", "QianfanPersonalQuota"]]) {
  test(source + " OpenCode fork excludes imported Claude turns", async (t) => {
    const { scanOpencodeSessions } = require("../src/lib/session-analytics");
    const home = fixture(t), file = path.join(home, "fixture.db");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE session (id TEXT, directory TEXT); CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)");
    db.prepare("INSERT INTO session VALUES (?, ?)").run("s1", "/repo");
    for (const [id, p] of [["native", provider], ["imported", "anthropic"]]) {
      db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(id, "s1", time, time + 100, JSON.stringify({ role: "assistant", modelID: "m", providerID: p, tokens: { input: 100, output: 20, reasoning: 5 }, time: { created: time, completed: time + 100 } }));
    }
    db.close();
    const [row] = await scanOpencodeSessions(file, source);
    assert.equal(row.source, source);
    assert.equal(row.total_tokens, source === "dumate" ? 120 : 125);
  });
}

test("OmO batch cache invalidates when a Claude-owned response appears", async (t) => {
  const home = fixture(t);
  const omo = { type: "message", id: "omo-event", timestamp, message: { role: "assistant", model: "gpt-5", responseId: "shared", timestamp: time, usage: { input: 100, output: 20, totalTokens: 120 } } };
  write(home, ".omo/agent/sessions/project/main.jsonl", [{ type: "session", id: "omo-main", timestamp }, omo], true);
  let rows = await buildSessionAnalytics({ home, force: true });
  assert.equal(rows.find((row) => row.source === "omo")?.total_tokens, 120);
  write(home, ".claude/projects/project/claude-demo.jsonl", [{ type: "assistant", sessionId: "claude-main", timestamp, message: { id: "shared", model: "gpt-5", usage: { input_tokens: 100, output_tokens: 20 } } }], true);
  rows = await buildSessionAnalytics({ home, recheck: true });
  assert.equal(rows.find((row) => row.source === "claude")?.total_tokens, 120);
  assert.equal(rows.find((row) => row.source === "omo")?.total_tokens, 0);
});
test("WorkBuddy snapshots use updated timestamp regardless of enumeration order; ties are unavailable", async (t) => {
  const home = fixture(t);
  const trace = (rel, input, updated) => write(home,rel,{trace:{sessionId:"s",startedAt:time,updatedAt:updated,modelInfo:{totalInputTokens:input,totalOutputTokens:10}}});
  const old=trace("old.json",10,time), newer=trace("new.json",100,time+1000);
  for (const files of [[old,newer],[newer,old]]) {
    const [row]=await scanAdditionalSessions("workbuddy",files,{HOME:home});
    assert.equal(row.total_tokens,110);
  }
  const conflict=trace("conflict.json",90,time+1000);
  const [ambiguous]=await scanAdditionalSessions("workbuddy",[newer,conflict],{HOME:home});
  assert.equal(ambiguous.total_tokens,0);
  assert.equal(ambiguous.usage_precision,"unavailable");
  assert.equal(ambiguous.usage_is_incomplete,true);
  const dbPath=path.join(home,"workbuddy.db");
  const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(dbPath);
  db.exec("CREATE TABLE session_usage(session_id TEXT, updated_at INTEGER, input_tokens INTEGER, output_tokens INTEGER)");
  db.prepare("INSERT INTO session_usage VALUES(?,?,?,?)").run("s",time+2000,120,10);db.close();
  for (const files of [[old,newer,dbPath],[dbPath,newer,old]]) {
    const [row]=await scanAdditionalSessions("workbuddy",files,{HOME:home});
    assert.equal(row.total_tokens,130);
  }
});
test("derived metadata and SQLite companions cannot escape source directory via symlink",async t=>{
  const home=fixture(t), external=fixture(t);
  const primary=write(home,".reasonix/projects/p/sessions/r.jsonl.telemetry.json",{version:2,usage:{promptTokens:10,completionTokens:2}});
  const outside=write(external,"secret.meta",{id:"never-read"});
  const sidecar=primary.replace(/\.telemetry\.json$/,".meta");
  try { fs.symlinkSync(outside,sidecar,"file"); } catch(e) { if(e.code==="EPERM"){t.skip("symlink privilege unavailable");return;}throw e; }
  const {dependencies}=require("../src/lib/additional-session-adapters");
  assert.deepEqual(dependencies("reasonix",[primary]),[primary]);
  const rows=await scanAdditionalSessions("reasonix",[primary],{HOME:home});
  assert.equal(rows.length,0);assert.equal(rows.skippedFiles,1);
});
test("primary path under a junction outside fixture is rejected",async t=>{
  const home=fixture(t), external=fixture(t);
  write(external,"r.jsonl.telemetry.json",{version:2,usage:{promptTokens:10,completionTokens:2}});
  const link=path.join(home,"redirect");
  fs.symlinkSync(external,link,process.platform==="win32"?"junction":"dir");
  const rows=await scanAdditionalSessions("reasonix",[path.join(link,"r.jsonl.telemetry.json")],{HOME:home});
  assert.equal(rows.length,0);assert.equal(rows.skippedFiles,1);
});
test("unsafe companion directory changes guard even if primary stat is unchanged",async t=>{
  const home=fixture(t), external=fixture(t);
  const primary=write(home,"r.jsonl.telemetry.json",{version:2,usage:{promptTokens:10,completionTokens:2}});
  const {dependencyGuardKey}=require("../src/lib/additional-session-adapters");
  const before=dependencyGuardKey("reasonix",[primary]);
  fs.symlinkSync(external,primary.replace(/\.telemetry\.json$/,".meta"),process.platform==="win32"?"junction":"dir");
  assert.notEqual(dependencyGuardKey("reasonix",[primary]),before);
  const rows=await scanAdditionalSessions("reasonix",[primary],{HOME:home});
  assert.equal(rows.length,0);assert.equal(rows.skippedFiles,1);
});
test("WorkBuddy timestamp-less trace mirrors use mtime, never sum snapshots; detailed rows remain authoritative",async t=>{
  const home=fixture(t);
  const a=write(home,"a.json",{trace:{sessionId:"s",startedAt:time,modelInfo:{totalInputTokens:10,totalOutputTokens:10}}});
  const b=write(home,"b.json",{trace:{sessionId:"s",startedAt:time,modelInfo:{totalInputTokens:100,totalOutputTokens:10}}});
  fs.utimesSync(a,new Date(time),new Date(time));fs.utimesSync(b,new Date(time+1000),new Date(time+1000));
  for(const files of [[a,b],[b,a]]) assert.equal((await scanAdditionalSessions("workbuddy",files,{HOME:home}))[0].total_tokens,110);
  const event=write(home,"s.jsonl",[{sessionId:"s",id:"id",timestamp:time,providerData:{messageId:"id",model:"m",rawUsage:{prompt_tokens:30,completion_tokens:10}}}],true);
  for(const files of [[a,b,event],[event,b,a]]) {
    const [row]=await scanAdditionalSessions("workbuddy",files,{HOME:home});
    assert.equal(row.total_tokens,40);assert.equal(row.usage_is_incomplete,true);assert.equal(row.usage_time_precision,"event");
  }
});
test("WorkBuddy tied model attribution is unpriced while reported counters survive both enumeration orders",async t=>{
  const home=fixture(t);
  const writeTrace=(rel,model)=>write(home,rel,{trace:{sessionId:"s",startedAt:time,updatedAt:time+1000,modelInfo:{model,totalInputTokens:100,totalOutputTokens:10}}});
  const a=writeTrace(".workbuddy/traces/p/trace_a.json","gpt-5");
  const b=writeTrace(".workbuddy/traces/p/trace_b.json","claude-opus-4-6");
  for (const files of [[a,b],[b,a]]) {
    const [row]=await scanAdditionalSessions("workbuddy",files,{HOME:home});
    assert.equal(row.total_tokens,110);
    assert.equal(row.model,"unknown");
    assert.equal(row.usage_is_incomplete,true);
    assert.equal(row.provenance.model_attribution,"ambiguous");
    assert.deepEqual(row.model_usage.map(m=>m.model),["unknown"]);
  }
  // Exercise actual source discovery and pricing pipeline as well.
  const rows=await buildSessionAnalytics({home,force:true});
  const row=rows.find(r=>r.source==="workbuddy");
  assert.ok(row);
  assert.equal(row.total_tokens,110);
  assert.equal(row.model,"unknown");
  assert.equal(row.cost_usd,0);
  assert.equal(row.cost_is_partial,true);
});
