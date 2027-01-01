"use strict";

// Parent-child session lineage for the harness forks added on top of PR #1392:
// AStudio/acode and Every Code (Codex rollout lineage) and Kilo CLI / Mimo /
// DuMate (OpenCode SQLite parent_id). A link is only expanded when the parent
// row exists in the same source; orphans stay subagents (never rewritten as
// roots) and the global token ledger is never double counted.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
let DatabaseSync;
try { ({ DatabaseSync } = require("node:sqlite")); } catch { /* Node 20 */ }
const sqliteTest = DatabaseSync ? test : test.skip;

const {
  buildSessionAnalytics,
  discoverSessionFiles,
  scanOpencodeSessions,
  listSessionsForBrowser,
  summarizeSessions,
} = require("../src/lib/session-analytics");

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-harness-lineage-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`, "utf8");
  return filePath;
}

function rolloutPath(home, source, id) {
  const dir = source === "acode" ? ".acode" : source === "codex" ? ".codex" : ".code";
  return path.join(home, dir, "sessions", "2026", "12", "01", `rollout-${id}.jsonl`);
}

function codexRollout({ id, cwd, model = "gpt-5", input = 100, output = 20, at = T0, forkedFrom = null, parentThread = null }) {
  const payload = { id, cwd };
  if (forkedFrom !== null) payload.forked_from_id = forkedFrom;
  if (parentThread !== null) payload.parent_thread_id = parentThread;
  if (forkedFrom || parentThread) {
    payload.thread_source = "subagent";
    payload.agent_nickname = "Hooke";
    payload.agent_role = "sol";
  }
  return [
    { timestamp: new Date(at).toISOString(), type: "session_meta", payload },
    { timestamp: new Date(at + 1000).toISOString(), type: "turn_context", payload: { model } },
    {
      timestamp: new Date(at + 2000).toISOString(),
      type: "event_msg",
      payload: { type: "token_count", info: { last_token_usage: { input_tokens: input, output_tokens: output, total_tokens: input + output } } },
    },
  ];
}

function opencodeDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER)");
  db.exec("CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)");
  return db;
}

function addSession(db, id, { parent = null, title = null, directory = "/repo/opencode-fork" } = {}) {
  db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)").run(id, parent, title, directory, T0, T0 + 60_000);
}

function addMessage(db, { id, sessionId, role = "assistant", provider = "anthropic", model = "claude-sonnet-4-5", input = 100, output = 20, reasoning = 0, start = T0 }) {
  const data = {
    role,
    content: "SECRET_FIXTURE_BODY",
    time: { created: start, completed: start + 5000 },
    path: { cwd: "/repo/opencode-fork" },
  };
  if (role === "assistant") {
    Object.assign(data, {
      tokens: { input, output, reasoning, cache: { read: 0, write: 0 } },
      modelID: model,
      providerID: provider,
    });
  }
  db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(id, sessionId, start, start + 5000, JSON.stringify(data));
}

const rowFor = (browser, source, id) => browser.sessions.find((row) => row.source === source && row.session_id === id);
const sumTokens = (rows, source) => rows.filter((row) => row.source === source).reduce((sum, row) => sum + row.total_tokens, 0);

test("AStudio and Every Code expand fork children only from same-source parent rows", async (t) => {
  const home = fixture(t);
  const acodeRoot = "aaaaaaaa-1111-4111-8111-111111111111";
  const acodeChild = "bbbbbbbb-2222-4222-8222-222222222222";
  const acodeOrphan = "cccccccc-3333-4333-8333-333333333333";
  const acodeCross = "dddddddd-4444-4444-8444-444444444444";
  const codexRoot = "eeeeeeee-5555-4555-8555-555555555555";
  const everyRoot = "ffffffff-6666-4666-8666-666666666666";
  const everyChild = "99999999-7777-4777-8777-777777777777";

  writeJsonl(rolloutPath(home, "acode", acodeRoot), codexRollout({ id: acodeRoot, cwd: "/repo/acode", input: 100, output: 20 }));
  writeJsonl(rolloutPath(home, "acode", acodeChild), codexRollout({
    id: acodeChild, cwd: "/repo/acode", input: 40, output: 10, at: T0 + 60_000,
    forkedFrom: acodeRoot, parentThread: acodeRoot,
  }));
  writeJsonl(rolloutPath(home, "acode", acodeOrphan), codexRollout({
    id: acodeOrphan, cwd: "/repo/acode", input: 25, output: 5, at: T0 + 120_000,
    forkedFrom: "missing-parent-uuid",
  }));
  // The parent id exists only in another source: identity is source-scoped, so
  // this child must stay an orphan rather than attaching to Codex's session.
  writeJsonl(rolloutPath(home, "codex", codexRoot), codexRollout({ id: codexRoot, cwd: "/repo/codex", input: 70, output: 10 }));
  writeJsonl(rolloutPath(home, "acode", acodeCross), codexRollout({
    id: acodeCross, cwd: "/repo/acode", input: 15, output: 5, at: T0 + 180_000,
    forkedFrom: codexRoot,
  }));
  writeJsonl(rolloutPath(home, "every-code", everyRoot), codexRollout({ id: everyRoot, cwd: "/repo/every", input: 60, output: 10 }));
  // Every Code child uses the parent_thread_id compatibility fallback.
  writeJsonl(rolloutPath(home, "every-code", everyChild), codexRollout({
    id: everyChild, cwd: "/repo/every", input: 30, output: 10, at: T0 + 60_000,
    parentThread: everyRoot,
  }));

  const rows = await buildSessionAnalytics({ home, force: true });
  assert.equal(rows.filter((row) => row.source === "acode").length, 4);
  assert.equal(rows.filter((row) => row.source === "every-code").length, 2);
  assert.equal(sumTokens(rows, "acode"), 120 + 50 + 30 + 20);
  assert.equal(sumTokens(rows, "every-code"), 70 + 40);
  assert.equal(sumTokens(rows, "codex"), 80);

  const browser = listSessionsForBrowser(rows);
  const root = rowFor(browser, "acode", acodeRoot);
  const child = rowFor(browser, "acode", acodeChild);
  const orphan = rowFor(browser, "acode", acodeOrphan);
  const cross = rowFor(browser, "acode", acodeCross);
  const codex = rowFor(browser, "codex", codexRoot);
  const every = rowFor(browser, "every-code", everyRoot);
  const everyKid = rowFor(browser, "every-code", everyChild);

  assert.equal(child.parent_session_id, acodeRoot);
  assert.equal(child.parent_session_hash, root.session_hash);
  assert.equal(child.root_session_hash, root.session_hash);
  assert.equal(child.thread_kind, "subagent");
  assert.equal(child.orphaned_subagent, false);
  assert.equal(root.combined_total_tokens, 170);
  assert.equal(root.own_total_tokens, 120);
  assert.equal(root.subagent_total_tokens, 50);
  assert.equal(root.direct_subagent_count, 1);
  assert.equal(root.descendant_subagent_count, 1);
  assert.equal(child.combined_total_tokens, 50);

  // Orphan and cross-source child keep their parent id, stay subagents and are
  // never counted into another row's combined total.
  for (const [row, expectedParent] of [[orphan, "missing-parent-uuid"], [cross, codexRoot]]) {
    assert.equal(row.parent_session_id, expectedParent);
    assert.equal(row.parent_session_hash, null);
    assert.equal(row.orphaned_subagent, true);
    assert.equal(row.thread_kind, "subagent");
    assert.equal(row.combined_total_tokens, row.total_tokens);
  }
  assert.equal(codex.combined_total_tokens, 80);
  assert.equal(codex.direct_subagent_count, 0);

  assert.equal(everyKid.parent_session_id, everyRoot);
  assert.equal(everyKid.parent_session_hash, every.session_hash);
  assert.equal(every.combined_total_tokens, 110);
  assert.equal(every.subagent_total_tokens, 40);
  assert.equal(every.direct_subagent_count, 1);

  // Authoritative per-session totals conserve the ledger.
  const summary = summarizeSessions(rows);
  assert.equal(summary.summary.total_tokens, sumTokens(rows, "acode") + sumTokens(rows, "every-code") + sumTokens(rows, "codex"));
});

test("a malformed numeric parent id is ignored instead of fabricating a link", async (t) => {
  const home = fixture(t);
  const root = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const child = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  writeJsonl(rolloutPath(home, "acode", root), codexRollout({ id: root, cwd: "/repo/acode" }));
  writeJsonl(rolloutPath(home, "acode", child), codexRollout({
    id: child, cwd: "/repo/acode", at: T0 + 60_000, forkedFrom: 12345,
  }));
  const rows = await buildSessionAnalytics({ home, force: true });
  const row = rows.find((item) => item.source === "acode" && item.session_id === child);
  assert.ok(row);
  assert.equal(row.parent_session_id, null);
  const browser = listSessionsForBrowser(rows);
  const childRow = rowFor(browser, "acode", child);
  assert.equal(childRow.thread_kind, "root");
  assert.equal(childRow.parent_session_hash, null);
  assert.equal(childRow.orphaned_subagent, false);
});

test("AStudio UUID mirrors across sessions and archived_sessions collapse to one row", async (t) => {
  const home = fixture(t);
  const id = "12345678-1111-4111-8111-111111111111";
  const lines = codexRollout({ id, cwd: "/repo/acode", input: 100, output: 20 });
  writeJsonl(rolloutPath(home, "acode", id), lines);
  writeJsonl(path.join(home, ".acode", "archived_sessions", `rollout-${id}.jsonl`), lines);
  const rows = await buildSessionAnalytics({ home, force: true });
  const acode = rows.filter((row) => row.source === "acode");
  assert.equal(acode.length, 1, "mirrored rollout copies must collapse to one session");
  assert.equal(acode[0].session_id, id);
  assert.equal(acode[0].total_tokens, 120, "mirrored copies must not double count tokens");
});

sqliteTest("Kilo CLI, Mimo and DuMate link OpenCode parent_id children and keep orphans/cycles safe", async (t) => {
  const home = fixture(t);

  const kiloPath = path.join(home, ".local", "share", "kilo", "kilo.db");
  const kilo = opencodeDb(kiloPath);
  addSession(kilo, "k-root", { title: "Kilo root" });
  addSession(kilo, "k-child", { parent: "k-root", title: null });
  addSession(kilo, "k-self", { parent: "k-self", title: "Self parent" });
  addMessage(kilo, { id: "k-a1", sessionId: "k-root", input: 100, output: 20 });
  addMessage(kilo, { id: "k-a2", sessionId: "k-child", input: 30, output: 10, model: "gpt-5.4" });
  addMessage(kilo, { id: "k-a3", sessionId: "k-self", input: 20, output: 10 });
  kilo.close();

  const mimoPath = path.join(home, ".local", "share", "mimocode", "mimocode.db");
  const mimo = opencodeDb(mimoPath);
  addSession(mimo, "m-root", { title: "Mimo root" });
  addSession(mimo, "m-child", { parent: "m-root" });
  addSession(mimo, "m-ghost", { title: "Only imported Claude history" });
  addSession(mimo, "m-lostchild", { parent: "m-ghost" });
  addMessage(mimo, { id: "m-a1", sessionId: "m-root", provider: "mimo", model: "mimo-v2.5-pro", input: 100, output: 20 });
  addMessage(mimo, { id: "m-a2", sessionId: "m-child", provider: "mimo", model: "mimo-v2.5-pro", input: 30, output: 10 });
  addMessage(mimo, { id: "m-a3", sessionId: "m-ghost", provider: "anthropic", model: "claude-sonnet-4-5", input: 900, output: 100 });
  addMessage(mimo, { id: "m-a4", sessionId: "m-lostchild", provider: "mimo", model: "mimo-v2.5-pro", input: 20, output: 10 });
  mimo.close();

  const dumatePath = path.join(home, "AppData", "Roaming", "qianfan-desktop-app", "qianfan_desk_xdg", "install-1", "data", "opencode", "opencode.db");
  const dumate = opencodeDb(dumatePath);
  addSession(dumate, "d-root", { title: "DuMate root" });
  addSession(dumate, "d-child", { parent: "d-root" });
  addMessage(dumate, { id: "d-a1", sessionId: "d-root", provider: "QianfanPersonalQuota", model: "ernie-5.0", input: 80, output: 20 });
  addMessage(dumate, { id: "d-a2", sessionId: "d-child", provider: "QianfanPersonalQuota", model: "ernie-5.0", input: 30, output: 10 });
  dumate.close();

  let rows = await buildSessionAnalytics({ home, force: true });
  assert.equal(sumTokens(rows, "kilo-cli"), 120 + 40 + 30);
  assert.equal(sumTokens(rows, "mimo"), 120 + 40 + 30);
  if (process.platform !== "win32") {
    // DuMate's default AppData installation is Windows-only. Exercise the
    // real platform-aware discovery and scanner using the Windows fixture
    // explicitly; do not invent a Linux/macOS default installation path.
    assert.equal(sumTokens(rows, "dumate"), 0);
    const simulatedWindows = await discoverSessionFiles(home, { TOKENTRACKER_WSL_MODE: "native-only" }, { platform: "win32" });
    assert.deepEqual(simulatedWindows.dumate.map(file => fs.realpathSync(file)), [fs.realpathSync(dumatePath)]);
    rows = rows.concat(await scanOpencodeSessions(simulatedWindows.dumate, "dumate"));
  }
  assert.equal(sumTokens(rows, "dumate"), 100 + 40);
  // Imported Claude history in Mimo is excluded, so its session row is absent.
  assert.equal(rows.some((row) => row.source === "mimo" && row.session_id === "m-ghost"), false);

  const browser = listSessionsForBrowser(rows);
  const kRoot = rowFor(browser, "kilo-cli", "k-root");
  const kChild = rowFor(browser, "kilo-cli", "k-child");
  const kSelf = rowFor(browser, "kilo-cli", "k-self");
  assert.equal(kChild.parent_session_hash, kRoot.session_hash);
  assert.equal(kChild.thread_kind, "subagent");
  assert.equal(kRoot.combined_total_tokens, 160);
  assert.equal(kRoot.subagent_total_tokens, 40);
  assert.equal(kRoot.direct_subagent_count, 1);
  // Self-parent cycle is a conflict, not an expanded child.
  assert.equal(kSelf.parent_link_conflict, true);
  assert.equal(kSelf.parent_session_hash, null);
  assert.equal(kSelf.combined_total_tokens, 30);

  const mRoot = rowFor(browser, "mimo", "m-root");
  const mChild = rowFor(browser, "mimo", "m-child");
  const mLost = rowFor(browser, "mimo", "m-lostchild");
  assert.equal(mChild.parent_session_hash, mRoot.session_hash);
  assert.equal(mRoot.combined_total_tokens, 160);
  assert.equal(mRoot.subagent_total_tokens, 40);
  // The parent row was filtered out with its imported-only usage: the child is
  // an orphan subagent, not a root, and its parent id is preserved.
  assert.equal(mLost.parent_session_id, "m-ghost");
  assert.equal(mLost.parent_session_hash, null);
  assert.equal(mLost.orphaned_subagent, true);
  assert.equal(mLost.thread_kind, "subagent");
  assert.equal(mLost.combined_total_tokens, 30);

  const dRoot = rowFor(browser, "dumate", "d-root");
  const dChild = rowFor(browser, "dumate", "d-child");
  assert.equal(dChild.parent_session_hash, dRoot.session_hash);
  assert.equal(dChild.thread_kind, "subagent");
  assert.equal(dRoot.combined_total_tokens, 140);
  assert.equal(dRoot.subagent_total_tokens, 40);
  assert.equal(dRoot.direct_subagent_count, 1);
});
