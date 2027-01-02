"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const { test } = require("node:test");
const {
  readAgentActivitySummary,
  foldActivitySessions,
  recordAgentActivity,
  pruneActivityEvents,
} = require("../src/lib/agent-activity");
const { buildNotifyHandler } = require("../src/commands/init");

const FIXTURES = path.join(__dirname, "fixtures", "agent-activity");
const FIXED_NOW = Date.parse("2026-11-29T21:00:00.000Z");

function trackerDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-agent-events-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function bucketOf(ms) {
  const d = new Date(ms);
  return String(d.getUTCFullYear()) + String(d.getUTCMonth() + 1).padStart(2, "0")
    + String(d.getUTCDate()).padStart(2, "0") + String(d.getUTCHours()).padStart(2, "0");
}

function keyOf(src, id) {
  return src + ":" + crypto.createHash("sha256").update(id).digest("hex");
}

let seq = 0;
function writeEvent(dir, { id = "s1", src = "claude", kind = "Stop", state = "completed", t, tool = null, name = null, raw = null } = {}) {
  const bucket = path.join(dir, "agent-activity.d", bucketOf(t));
  fs.mkdirSync(bucket, { recursive: true });
  seq += 1;
  const fileName = name || (String(t).padStart(15, "0") + "-4242-" + String(seq).padStart(8, "0") + "a.json");
  const entry = raw || { v: 3, k: keyOf(src, id), src, kind, s: state, t: new Date(t).toISOString() };
  if (tool) entry.tool = tool;
  fs.writeFileSync(path.join(bucket, fileName), JSON.stringify(entry));
  return path.join(bucket, fileName);
}

function eventFiles(dir) {
  const root = path.join(dir, "agent-activity.d");
  if (!fs.existsSync(root)) return [];
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out;
}

test("shared cross-language fixtures match the Node reader contract", () => {
  const cases = fs.readdirSync(FIXTURES, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.ok(cases.length >= 5);
  for (const name of cases) {
    const expected = JSON.parse(fs.readFileSync(path.join(FIXTURES, name, "expected.json"), "utf8"));
    const tracker = path.join(FIXTURES, name, "tracker");
    const summary = readAgentActivitySummary(tracker, Date.parse(expected.now));
    assert.deepEqual(summary, expected.summary, "fixture mismatch: " + name);
    assert.ok(!JSON.stringify(summary).includes("private-"), "fixture leaked a private label: " + name);
  }
});

test("writer normalizes legacy completion kind and rejects arbitrary event names", (t) => {
  const dir = trackerDir(t);
  const notify = path.join(dir, "notify.cjs");
  fs.writeFileSync(notify, buildNotifyHandler({ trackerDir: dir }), "utf8");
  fs.writeFileSync(path.join(dir, "sync.throttle"), String(Date.now() + 60_000), "utf8");
  // Generated hooks must preserve historical files without reviving their activity.
  const now = Date.now();
  const boundaryBucket = path.join(dir, "agent-activity.d", bucketOf(now - 60 * 60_000));
  fs.mkdirSync(boundaryBucket, { recursive: true });
  const expiredFile = path.join(boundaryBucket, String(now - 2 * 60 * 60_000).padStart(15, "0") + "-1-abcdef.json");
  fs.writeFileSync(expiredFile, JSON.stringify({
    v: 3, k: keyOf("claude", "stale"), src: "claude", kind: "Stop", s: "completed", t: new Date(now - 2 * 60 * 60_000).toISOString(),
  }));
  cp.execFileSync(process.execPath, [notify, JSON.stringify({
    type: "agent-turn-complete",
    "thread-id": "legacy-thread",
    hook_event_name: "private-event-name",
    event: "private-event-name",
  })], { timeout: 5000 });
  assert.ok(fs.existsSync(expiredFile), "generated notify must never reclaim historical files");
  assert.ok(!fs.existsSync(path.join(dir, "agent-activity.d", ".pruned")));
  let events = eventFiles(dir).filter((file) => !path.basename(file).startsWith(".") && file !== expiredFile);
  assert.equal(events.length, 1);
  let entry = JSON.parse(fs.readFileSync(events[0], "utf8"));
  assert.equal(entry.kind, "Stop");
  assert.equal(entry.s, "completed");
  assert.equal(entry.v, 3);
  assert.ok(!fs.readFileSync(events[0], "utf8").includes("private-event-name"));

  // Unknown hook events must not create files at all.
  cp.execFileSync(process.execPath, [notify, "--source=claude"], {
    input: JSON.stringify({ hook_event_name: "private-unknown-event", session_id: "s", prompt: "private-prompt" }),
    timeout: 5000,
  });
  events = eventFiles(dir).filter((file) => !path.basename(file).startsWith(".") && file !== expiredFile);
  assert.equal(events.length, 1);
  assert.ok(!eventFiles(dir).map((file) => fs.readFileSync(file, "utf8")).join("\n").includes("private-"));
});

test("SessionEnd inherits completed only from an immediately preceding completed turn", (t) => {
  const base = FIXED_NOW;
  const cases = [
    { name: "Stop -> SessionEnd", events: [["Stop", "completed", -5000], ["SessionEnd", "idle", -1000]], completed: "claude" },
    { name: "Stop -> SessionEnd -> SessionEnd", events: [["Stop", "completed", -5000], ["SessionEnd", "idle", -2000], ["SessionEnd", "idle", -1000]], completed: "claude" },
    { name: "Stop -> new work -> SessionEnd", events: [["Stop", "completed", -5000], ["UserPromptSubmit", "working", -3000], ["SessionEnd", "idle", -1000]], completed: null },
    { name: "Stop -> SessionStart -> SessionEnd", events: [["Stop", "completed", -5000], ["SessionStart", "idle", -3000], ["SessionEnd", "idle", -1000]], completed: null },
    { name: "Stop -> Interrupt -> SessionEnd", events: [["Stop", "completed", -5000], ["Interrupt", "idle", -3000], ["SessionEnd", "idle", -1000]], completed: null },
    { name: "Stop -> SessionEnd after 30s", events: [["Stop", "completed", -40000], ["SessionEnd", "idle", -1000]], completed: null },
  ];
  for (const c of cases) {
    const dir = trackerDir(t);
    for (const [kind, state, offset] of c.events) writeEvent(dir, { id: "same-session", kind, state, t: base + offset });
    const summary = readAgentActivitySummary(dir, base);
    assert.equal(summary.completedSource, c.completed, c.name);
    assert.equal(summary.activeSessions, 0, c.name);
  }

  // Gemini AfterAgent is a completed turn and follows the same rule as Stop.
  const gemini = trackerDir(t);
  writeEvent(gemini, { id: "g", src: "gemini", kind: "AfterAgent", state: "completed", t: base - 5000 });
  writeEvent(gemini, { id: "g", src: "gemini", kind: "SessionEnd", state: "idle", t: base - 1000 });
  assert.equal(readAgentActivitySummary(gemini, base).completedSource, "gemini");
});

test("waiting tool is inherited only from the immediately previous active event", (t) => {
  const base = FIXED_NOW;
  const sameTurn = trackerDir(t);
  writeEvent(sameTurn, { id: "a", kind: "PreToolUse", state: "working", tool: "Bash", t: base - 9000 });
  writeEvent(sameTurn, { id: "a", kind: "Notification", state: "waiting", t: base - 8000 });
  let summary = readAgentActivitySummary(sameTurn, base);
  assert.equal(summary.waitingSessions, 1);
  assert.equal(summary.latestTool, "Bash");

  const afterStop = trackerDir(t);
  writeEvent(afterStop, { id: "b", kind: "PreToolUse", state: "working", tool: "Bash", t: base - 9000 });
  writeEvent(afterStop, { id: "b", kind: "Stop", state: "completed", t: base - 8000 });
  writeEvent(afterStop, { id: "b", kind: "Notification", state: "waiting", t: base - 7000 });
  summary = readAgentActivitySummary(afterStop, base);
  assert.equal(summary.waitingSessions, 1);
  assert.equal(summary.latestTool, null);

  const afterIdle = trackerDir(t);
  writeEvent(afterIdle, { id: "c", kind: "PreToolUse", state: "working", tool: "Edit", t: base - 9000 });
  writeEvent(afterIdle, { id: "c", kind: "SessionEnd", state: "idle", t: base - 8000 });
  writeEvent(afterIdle, { id: "c", kind: "Notification", state: "waiting", t: base - 7000 });
  summary = readAgentActivitySummary(afterIdle, base);
  assert.equal(summary.waitingSessions, 1);
  assert.equal(summary.latestTool, null);
});

test("same-millisecond ordering is deterministic by kind rank then filename", (t) => {
  const base = FIXED_NOW;
  const t0 = base - 1000;
  const d1 = trackerDir(t);
  writeEvent(d1, { id: "a", kind: "Stop", state: "completed", t: t0 });
  writeEvent(d1, { id: "a", kind: "UserPromptSubmit", state: "working", t: t0 });
  assert.equal(readAgentActivitySummary(d1, base).activeSessions, 1);

  const d2 = trackerDir(t);
  writeEvent(d2, { id: "a", kind: "SessionEnd", state: "idle", t: t0 });
  writeEvent(d2, { id: "a", kind: "Stop", state: "completed", t: t0 });
  assert.equal(readAgentActivitySummary(d2, base).completedSource, "claude");

  const d3 = trackerDir(t);
  const prefix = String(t0).padStart(15, "0") + "-4242-";
  // Write the lexicographically greater filename first so readdir order cannot
  // accidentally decide the winner.
  writeEvent(d3, { id: "a", kind: "PreToolUse", state: "working", tool: "Edit", t: t0, name: prefix + "bbbbbbbbbbbb.json" });
  writeEvent(d3, { id: "a", kind: "PreToolUse", state: "working", tool: "Bash", t: t0, name: prefix + "aaaaaaaaaaaa.json" });
  assert.equal(readAgentActivitySummary(d3, base).latestTool, "Edit");
});

test("strict reader ignores malformed, non-canonical and future records", (t) => {
  const dir = trackerDir(t);
  const base = FIXED_NOW;
  const bucket = path.join(dir, "agent-activity.d", bucketOf(base - 1000));
  fs.mkdirSync(bucket, { recursive: true });
  const good = { v: 3, k: keyOf("claude", "ok"), src: "claude", kind: "Stop", s: "completed", t: new Date(base - 1000).toISOString() };
  fs.writeFileSync(path.join(bucket, "001795985990000-4242-aaaa.json"), JSON.stringify(good));
  const variants = [
    { ...good, v: 2 },
    { ...good, src: "private", k: keyOf("private", "x") },
    { ...good, k: "claude:short" },
    { ...good, k: "claude:" + "F".repeat(64) },
    { ...good, kind: "agent-turn-complete" },
    { ...good, s: "private-state" },
    { ...good, t: "nope" },
    { ...good, k: keyOf("claude", "future"), t: new Date(base + 1000).toISOString() },
    [good],
  ];
  variants.forEach((entry, index) => {
    fs.writeFileSync(path.join(bucket, "00179598599" + String(index).padStart(4, "0") + "-4242-" + String(index).padStart(12, "0") + ".json"), JSON.stringify(entry));
  });
  fs.writeFileSync(path.join(bucket, "not-canonical.json"), JSON.stringify({ ...good, k: keyOf("claude", "junk") }));
  fs.writeFileSync(path.join(bucket, ".hidden.json"), JSON.stringify({ ...good, k: keyOf("claude", "hidden") }));
  fs.writeFileSync(path.join(bucket, "001795985990000-4242-broken.json"), "{\"v\":3");
  const summary = readAgentActivitySummary(dir, base);
  assert.equal(summary.completedSource, "claude");
  assert.equal(summary.activeSessions, 0);
  const badTool = trackerDir(t);
  writeEvent(badTool, { id: "w", kind: "PreToolUse", state: "working", tool: "private-tool", t: base - 1000 });
  const toolSummary = readAgentActivitySummary(badTool, base);
  assert.equal(toolSummary.activeSessions, 1);
  assert.equal(toolSummary.latestTool, null);
  assert.ok(!JSON.stringify(toolSummary).includes("private-"));
});

test("legacy v2 snapshot is read only while the event directory does not exist", (t) => {
  const dir = trackerDir(t);
  const base = FIXED_NOW;
  fs.writeFileSync(path.join(dir, "agent-activity.json"), JSON.stringify({
    version: 2,
    sessions: { [keyOf("claude", "legacy")]: { source: "claude", active: true, tool: "Read", at: new Date(base - 60_000).toISOString() } },
  }));
  assert.equal(readAgentActivitySummary(dir, base).activeSessions, 1);
  fs.mkdirSync(path.join(dir, "agent-activity.d"), { recursive: true });
  assert.equal(readAgentActivitySummary(dir, base).activeSessions, 0);
  // An expired event directory still prevents the old snapshot from reviving.
  writeEvent(dir, { id: "old", kind: "UserPromptSubmit", state: "working", t: base - 61 * 60_000 });
  assert.equal(readAgentActivitySummary(dir, base).activeSessions, 0);
});

test("legacy fallback only on explicit ENOENT; blocked states return empty", (t) => {
  const base = FIXED_NOW;
  const legacy = (dir) => fs.writeFileSync(path.join(dir, "agent-activity.json"), JSON.stringify({
    version: 2,
    sessions: { [keyOf("claude", "legacy")]: { source: "claude", active: true, tool: "Read", at: new Date(base - 60_000).toISOString() } },
  }));

  // Normal first migration: event directory absent (ENOENT) -> legacy fallback.
  const fresh = trackerDir(t);
  legacy(fresh);
  assert.equal(readAgentActivitySummary(fresh, base).activeSessions, 1);

  // Permission/IO error on the event directory must not fall back to legacy.
  const denied = trackerDir(t);
  legacy(denied);
  const originalLstat = fs.lstatSync;
  const originalReaddir = fs.readdirSync;
  t.mock.method(fs, "lstatSync", (...args) => {
    if (String(args[0]).endsWith("agent-activity.d")) {
      const error = new Error("injected EACCES");
      error.code = "EACCES";
      throw error;
    }
    return originalLstat.apply(fs, args);
  });
  assert.equal(readAgentActivitySummary(denied, base).activeSessions, 0);
  t.mock.restoreAll();

  // lstat reports ENOENT but the parent cannot be listed -> uncertain, no fallback.
  const parentDenied = trackerDir(t);
  legacy(parentDenied);
  t.mock.method(fs, "lstatSync", (...args) => {
    if (String(args[0]).endsWith("agent-activity.d")) {
      const error = new Error("injected ENOENT");
      error.code = "ENOENT";
      throw error;
    }
    return originalLstat.apply(fs, args);
  });
  t.mock.method(fs, "readdirSync", (...args) => {
    if (path.resolve(String(args[0])) === path.resolve(parentDenied)) {
      const error = new Error("injected EACCES");
      error.code = "EACCES";
      throw error;
    }
    return originalReaddir.apply(fs, args);
  });
  assert.equal(readAgentActivitySummary(parentDenied, base).activeSessions, 0);
  t.mock.restoreAll();

  // Non-directory entry named agent-activity.d must not fall back.
  const nonDir = trackerDir(t);
  legacy(nonDir);
  fs.writeFileSync(path.join(nonDir, "agent-activity.d"), "not a directory");
  assert.equal(readAgentActivitySummary(nonDir, base).activeSessions, 0);

  // Dangling link/junction must not fall back (Windows junction reports ENOENT
  // to lstat while the parent Dirent still shows a link).
  const dangling = trackerDir(t);
  legacy(dangling);
  const target = trackerDir(t);
  const link = path.join(dangling, "agent-activity.d");
  let linked = false;
  for (const type of ["junction", "dir"]) {
    try { fs.symlinkSync(target, link, type); linked = true; break; } catch (_) {}
  }
  if (linked) {
    fs.renameSync(target, target + "-moved");
    assert.equal(readAgentActivitySummary(dangling, base).activeSessions, 0);
  } else {
    t.diagnostic("symlink/junction not permitted on this host; dangling-link check skipped");
  }
});

test("retention pruning removes only expired canonical events and is rate limited", (t) => {
  const dir = trackerDir(t);
  const now = Date.now();
  const fresh = writeEvent(dir, { id: "fresh", kind: "UserPromptSubmit", state: "working", t: now - 59 * 60_000 });
  const boundaryExpired = writeEvent(dir, { id: "expired", kind: "UserPromptSubmit", state: "working", t: now - 60 * 60_000 });
  const oldBucket = writeEvent(dir, { id: "older", kind: "UserPromptSubmit", state: "working", t: now - 2 * 60 * 60_000 });
  const foreign = path.join(dir, "agent-activity.d", bucketOf(now - 60 * 60_000), "keep.json");
  fs.writeFileSync(foreign, "{}");
  const staleTmp = path.join(dir, "agent-activity.d", bucketOf(now - 60 * 60_000), ".001795985990000-1-abcdef.json.tmp");
  fs.writeFileSync(staleTmp, "partial");
  const old = new Date(now - 2 * 60 * 60_000);
  fs.utimesSync(staleTmp, old, old);
  const freshTmp = path.join(dir, "agent-activity.d", bucketOf(now - 60 * 60_000), ".001795985990001-1-abcdef.json.tmp");
  fs.writeFileSync(freshTmp, "partial");
  const v2 = writeEvent(dir, {
    id: "v2", kind: "Stop", state: "completed", t: now - 60 * 60_000,
    raw: { v: 2, k: keyOf("claude", "v2"), src: "claude", kind: "Stop", s: "completed", t: new Date(now - 60 * 60_000).toISOString() },
  });
  const folded = Object.keys(foldActivitySessions(dir, now));
  assert.equal(folded.length, 1);
  pruneActivityEvents(dir, now);
  assert.ok(fs.existsSync(fresh));
  assert.ok(!fs.existsSync(boundaryExpired));
  assert.ok(!fs.existsSync(oldBucket));
  assert.ok(fs.existsSync(foreign), "foreign file must not be deleted");
  assert.ok(fs.existsSync(v2), "non-v3 file must not be deleted");
  assert.ok(!fs.existsSync(staleTmp), "abandoned canonical temp past retention is cleaned");
  assert.ok(fs.existsSync(freshTmp), "recent temp file is left alone");
  // A second prune within 60 s is skipped by the marker.
  const late = writeEvent(dir, { id: "late", kind: "UserPromptSubmit", state: "working", t: now - 60 * 60_000 });
  pruneActivityEvents(dir, now + 1000);
  assert.ok(fs.existsSync(late));
  pruneActivityEvents(dir, now + 61_000);
  assert.ok(!fs.existsSync(late));
});

test("expired-bucket prune keeps foreign and malformed files and removes only empty buckets", (t) => {
  const dir = trackerDir(t);
  const now = Date.now();
  const oldTime = now - 2 * 60 * 60_000;
  const oldBucket = path.join(dir, "agent-activity.d", bucketOf(oldTime));
  fs.mkdirSync(oldBucket, { recursive: true });
  const stamp = String(oldTime).padStart(15, "0");
  const validEntry = { v: 3, k: keyOf("claude", "owned"), src: "claude", kind: "Stop", s: "completed", t: new Date(oldTime).toISOString() };
  const owned = path.join(oldBucket, stamp + "-1-abcdef.json");
  fs.writeFileSync(owned, JSON.stringify(validEntry));
  const foreign = path.join(oldBucket, "foreign-note.txt");
  fs.writeFileSync(foreign, "keep");
  const extraField = path.join(oldBucket, stamp + "-2-abcdef.json");
  fs.writeFileSync(extraField, JSON.stringify({ ...validEntry, k: keyOf("claude", "extra"), note: "foreign" }));
  const badJson = path.join(oldBucket, stamp + "-3-abcdef.json");
  fs.writeFileSync(badJson, "{broken");
  const badTool = path.join(oldBucket, stamp + "-4-abcdef.json");
  fs.writeFileSync(badTool, JSON.stringify({ ...validEntry, k: keyOf("claude", "badtool"), tool: "private-tool" }));
  const staleTmp = path.join(oldBucket, "." + stamp + "-5-abcdef.json.tmp");
  fs.writeFileSync(staleTmp, "partial");
  const oldDate = new Date(oldTime);
  fs.utimesSync(staleTmp, oldDate, oldDate);
  const emptyBucket = path.join(dir, "agent-activity.d", bucketOf(now - 3 * 60 * 60_000));
  fs.mkdirSync(emptyBucket, { recursive: true });
  const rmdirCalls = [];
  const originalRmdir = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", (...args) => {
    rmdirCalls.push(path.resolve(String(args[0])));
    return originalRmdir.apply(fs, args);
  });
  pruneActivityEvents(dir, now);
  assert.ok(!fs.existsSync(owned), "owned expired event removed");
  assert.ok(!fs.existsSync(staleTmp), "stale owned temp removed");
  assert.ok(fs.existsSync(foreign), "foreign file preserved");
  assert.ok(fs.existsSync(extraField), "event with extra fields is uncertain and preserved");
  assert.ok(fs.existsSync(badJson), "malformed record preserved");
  assert.ok(fs.existsSync(badTool), "invalid tool record preserved");
  assert.ok(fs.existsSync(oldBucket), "non-empty bucket preserved");
  assert.ok(rmdirCalls.includes(path.resolve(emptyBucket)), "empty expired bucket uses non-recursive rmdir");
  assert.ok(!rmdirCalls.includes(path.resolve(oldBucket)), "non-empty bucket is never removed recursively");
  if (fs.existsSync(emptyBucket)) t.diagnostic("host denied rmdirSync; non-recursive rmdir call verified via spy");
});

test("symlink/junction buckets, entries and root are not followed", (t) => {
  const base = Date.now();
  const eventName = String(base - 1000).padStart(15, "0") + "-1-abcdef.json";
  const eventBody = (id) => JSON.stringify({
    v: 3, k: keyOf("claude", id), src: "claude", kind: "UserPromptSubmit", s: "working", t: new Date(base - 1000).toISOString(),
  });
  const linkDir = (target, link) => {
    for (const type of ["junction", "dir"]) {
      try { fs.symlinkSync(target, link, type); return true; } catch (_) {}
    }
    return false;
  };
  const countFiles = (root) => {
    let count = 0;
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else count += 1;
      }
    };
    walk(root);
    return count;
  };

  const dir = trackerDir(t);
  const outside = trackerDir(t);
  const outsideBucket = path.join(outside, "bucket");
  fs.mkdirSync(outsideBucket, { recursive: true });
  const outsideEvent = path.join(outsideBucket, eventName);
  fs.writeFileSync(outsideEvent, eventBody("outside"));
  const root = path.join(dir, "agent-activity.d");
  fs.mkdirSync(root, { recursive: true });
  const bucketLink = path.join(root, bucketOf(base - 1000));
  if (!linkDir(outsideBucket, bucketLink)) {
    t.diagnostic("symlink/junction not permitted on this host; bucket-link check skipped");
    return;
  }
  assert.equal(readAgentActivitySummary(dir, base).activeSessions, 0, "junction bucket ignored by reader");
  pruneActivityEvents(dir, base + 2 * 60 * 60_000);
  assert.ok(fs.existsSync(outsideEvent), "prune must not follow junction bucket");
  try { fs.rmdirSync(bucketLink); } catch (_) { try { fs.unlinkSync(bucketLink); } catch (_) {} }

  // Junction entry inside a real bucket named like a canonical event.
  const realBucket = path.join(root, bucketOf(base - 1000));
  fs.mkdirSync(realBucket, { recursive: true });
  const entryLink = path.join(realBucket, eventName);
  if (linkDir(outsideBucket, entryLink)) {
    assert.equal(readAgentActivitySummary(dir, base).activeSessions, 0, "junction entry ignored");
    pruneActivityEvents(dir, base + 2 * 60 * 60_000 + 61_000);
    assert.ok(fs.existsSync(outsideEvent), "prune must not follow junction entry");
    assert.ok(fs.existsSync(entryLink), "junction entry preserved as uncertain");
  }

  // Root junction: neither reader, writer nor prune may follow it.
  const rootTracker = trackerDir(t);
  const rootOutside = trackerDir(t);
  const rootOutsideBucket = path.join(rootOutside, bucketOf(base - 1000));
  fs.mkdirSync(rootOutsideBucket, { recursive: true });
  const rootOutsideEvent = path.join(rootOutsideBucket, eventName);
  fs.writeFileSync(rootOutsideEvent, eventBody("rootoutside"));
  const rootLink = path.join(rootTracker, "agent-activity.d");
  if (linkDir(rootOutside, rootLink)) {
    assert.equal(readAgentActivitySummary(rootTracker, base).activeSessions, 0, "junction root ignored");
    const beforeFiles = countFiles(rootOutside);
    recordAgentActivity(rootTracker, "claude", "UserPromptSubmit", { session_id: "should-not-write" });
    assert.equal(countFiles(rootOutside), beforeFiles, "writer must not follow junction root");
    pruneActivityEvents(rootTracker, base + 2 * 60 * 60_000);
    assert.ok(fs.existsSync(rootOutsideEvent), "prune must not follow junction root");
  }
});

test("reader cache reuses immutable events, sees new files, and never extends retention", (t) => {
  const dir = trackerDir(t);
  const now = Date.now();
  for (let i = 0; i < 20; i += 1) {
    writeEvent(dir, { id: "s" + i, kind: "UserPromptSubmit", state: "working", t: now - 5000 + i });
  }
  const originalRead = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (...args) => {
    if (String(args[0]).includes("agent-activity.d")) reads += 1;
    return originalRead.apply(fs, args);
  });
  assert.equal(readAgentActivitySummary(dir, now).activeSessions, 20);
  assert.equal(reads, 20);
  assert.equal(readAgentActivitySummary(dir, now).activeSessions, 20);
  assert.equal(reads, 20, "second fold must reuse cached events");

  recordAgentActivity(dir, "claude", "UserPromptSubmit", { session_id: "new-one" });
  const afterWrite = readAgentActivitySummary(dir, Date.now());
  assert.equal(afterWrite.activeSessions, 21);
  assert.ok(reads > 20, "new event file must be read once");
  const readsAfterNewEvent = reads;
  assert.equal(readAgentActivitySummary(dir, Date.now()).activeSessions, 21);
  assert.equal(reads, readsAfterNewEvent, "new event is cached too");

  const later = Date.now() + 61 * 60_000;
  assert.equal(readAgentActivitySummary(dir, later).activeSessions, 0);
});

test("large event journal: cached folds avoid repeated reads past the former 20000-entry limit", (t) => {
  const dir = trackerDir(t);
  const now = FIXED_NOW;
  const count = 20010;
  for (let i = 0; i < count; i += 1) {
    const at = now - (i % 3500) * 1000;
    writeEvent(dir, { id: "stress-" + (i % 50), kind: i % 3 === 0 ? "PostToolUse" : "PreToolUse", state: "working", tool: "Bash", t: at });
  }
  const originalRead = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (...args) => {
    if (String(args[0]).includes("agent-activity.d")) reads += 1;
    return originalRead.apply(fs, args);
  });
  const startedFirst = process.hrtime.bigint();
  const first = readAgentActivitySummary(dir, now);
  const firstMs = Number(process.hrtime.bigint() - startedFirst) / 1e6;
  assert.equal(first.activeSessions, 50);
  assert.equal(reads, count);
  const startedCached = process.hrtime.bigint();
  assert.deepEqual(readAgentActivitySummary(dir, now), first);
  const cachedMs = Number(process.hrtime.bigint() - startedCached) / 1e6;
  t.diagnostic(count + " files: first fold " + firstMs.toFixed(1) + " ms, cached fold " + cachedMs.toFixed(1) + " ms");
  assert.equal(reads, count, "hot polling must not reopen valid immutable files within the writer budget");

  // Like a separate hook process, publish fresh immutable files without
  // touching the in-process reader's cache.
  writeEvent(dir, { id: "new-session", kind: "UserPromptSubmit", state: "working", t: now });
  assert.equal(readAgentActivitySummary(dir, now).activeSessions, 51);
  assert.equal(reads, count + 1);
  assert.equal(readAgentActivitySummary(dir, now + 61 * 60_000).activeSessions, 0);
  assert.equal(reads, count + 1, "expired history must not be reopened");
});

// Restore fixtures always live under a fresh mkdtemp root. In particular, a
// name vacated by archiving is not safe to reopen with the default "w" flag:
// if that name has reappeared, refuse it rather than following or truncating
// it. Apply the data and timestamps to the same newly created descriptor.
function createRestoreFixture(file, contents, time) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    const created = fs.fstatSync(fd, { bigint: true });
    assert.ok(created.isFile() && created.nlink === 1n, "expected a new, unshared fixture file");
    fs.writeFileSync(fd, contents, "utf8");
    fs.futimesSync(fd, time, time);
    return fs.fstatSync(fd, { bigint: true });
  } finally {
    fs.closeSync(fd);
  }
}

// Assert bytes and timestamps of the same regular file we created, not of
// two independently resolved names. Open without following final-component
// links where supported; the descriptor's captured identity is also checked
// before reading (including Windows, where O_NOFOLLOW is not available).
function assertRestoreFixture(file, expected, contents) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(file, flags);
  try {
    const check = (stat) => {
      assert.ok(stat.isFile() && stat.nlink === 1n, "expected an unshared regular fixture file");
      assert.equal(stat.dev, expected.dev, "fixture device changed");
      assert.equal(stat.ino, expected.ino, "fixture identity changed");
      assert.equal(stat.size, expected.size, "fixture size changed");
      assert.equal(stat.mtimeNs, expected.mtimeNs, "fixture mtime changed");
    };
    check(fs.fstatSync(fd, { bigint: true }));
    // The fixture was small when opened. Keep the read bounded even if the
    // opened inode is subsequently extended.
    const buffer = Buffer.alloc(Buffer.byteLength(contents) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const length = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!length) break;
      offset += length;
    }
    assert.equal(offset, Buffer.byteLength(contents), "fixture byte count changed");
    assert.equal(buffer.subarray(0, offset).toString("utf8"), contents);
    check(fs.fstatSync(fd, { bigint: true }));
  } finally {
    fs.closeSync(fd);
  }
}

test("restore fixture refuses an occupied name without modifying the existing file", (t) => {
  const dir = trackerDir(t);
  const occupied = path.join(dir, "occupied.json");
  const oldTime = new Date(FIXED_NOW - 5000);
  const later = new Date(FIXED_NOW);
  const original = "preserved fixture";
  const stat = createRestoreFixture(occupied, original, oldTime);
  assert.throws(() => createRestoreFixture(occupied, "replacement", later), { code: "EEXIST" });
  assertRestoreFixture(occupied, stat, original);

  // POSIX can create a file symlink without additional privileges. A
  // competing final-component substitution must not follow the link.
  if (process.platform !== "win32") {
    const substituted = path.join(dir, "substituted.json");
    fs.symlinkSync(occupied, substituted, "file");
    assert.throws(() => createRestoreFixture(substituted, "replacement", later), { code: "EEXIST" });
    assertRestoreFixture(occupied, stat, original);
  }
});

test("restore fixture validation rejects a replacement identity and pins reads across a rename", (t) => {
  const dir = trackerDir(t);
  const named = path.join(dir, "named.json");
  const retained = path.join(dir, "retained.json");
  const replacement = path.join(dir, "replacement.json");
  const time = new Date(FIXED_NOW - 5000);
  const original = "old fixture";
  const alternate = "new fixture";
  const stat = createRestoreFixture(named, original, time);
  const other = createRestoreFixture(replacement, alternate, time);
  // Different physical files have the same length and mtime. Validation
  // must reject the replacement before reading its bytes.
  assert.equal(other.size, stat.size);
  assert.equal(other.mtimeNs, stat.mtimeNs);
  fs.renameSync(named, retained);
  fs.renameSync(replacement, named);
  assert.throws(() => assertRestoreFixture(named, stat, original), /fixture identity changed/);
  assertRestoreFixture(retained, stat, original);
  assertRestoreFixture(named, other, alternate);

  // Actual symlink replacement must not be followed on POSIX. Windows
  // requires privileges not assumed by portable tests; its replacement
  // identity check above still executes.
  if (process.platform !== "win32") {
    const link = path.join(dir, "link.json");
    fs.symlinkSync(named, link, "file");
    assert.throws(() => assertRestoreFixture(link, stat, original), { code: "ELOOP" });

    // Swap the name *after* the helper verified and opened the descriptor.
    // The bytes and final metadata must come from that opened inode.
    const read = fs.readSync;
    let swapped = false;
    const mock = t.mock.method(fs, "readSync", (...args) => {
      if (!swapped) {
        swapped = true;
        fs.renameSync(retained, replacement);
        fs.symlinkSync(named, retained, "file");
      }
      return read.apply(fs, args);
    });
    try {
      assertRestoreFixture(retained, stat, original);
      assert.ok(swapped, "race must be injected between descriptor check and read");
    } finally {
      mock.mock.restore();
    }
    assertRestoreFixture(replacement, stat, original);
    assertRestoreFixture(named, other, alternate);
    assert.throws(() => assertRestoreFixture(retained, stat, original), { code: "ELOOP" });
  }
});

test("reader refreshes replaced journal or bucket even with the same filename, size and mtime", (t) => {
  for (const replaceRoot of [true, false]) {
    const dir = trackerDir(t);
    const now = FIXED_NOW;
    const eventTime = now - 1000;
    const root = path.join(dir, "agent-activity.d");
    const bucket = path.join(root, bucketOf(eventTime));
    const fileName = String(eventTime).padStart(15, "0") + "-4242-00000001a.json";
    const original = path.join(bucket, fileName);
    const replaced = replaceRoot ? root : bucket;
    const archived = path.join(dir, replaceRoot ? "archived-root" : "archived-bucket");
    const before = JSON.stringify({ v: 3, k: keyOf("claude", "replace"), src: "claude",
      kind: "PreToolUse", s: "working", t: new Date(eventTime).toISOString(), tool: "Bash" });
    const oldTime = new Date(now - 5000);
    fs.mkdirSync(root, { mode: 0o700 });
    fs.mkdirSync(bucket, { mode: 0o700 });
    const oldStat = createRestoreFixture(original, before, oldTime);
    assert.equal(readAgentActivitySummary(dir, now).waitingSessions, 0);
    assert.equal(readAgentActivitySummary(dir, now).activeSessions, 1);

    // Simulate an offline archive/restore with preserved filename metadata.
    // The old archive itself must remain untouched. Nonrecursive creation
    // fails if a directory unexpectedly already occupies the vacated name.
    fs.renameSync(replaced, archived);
    if (replaceRoot) fs.mkdirSync(root, { mode: 0o700 });
    fs.mkdirSync(bucket, { mode: 0o700 });
    const replacement = before.replace('"s":"working"', '"s":"waiting"');
    assert.notEqual(replacement, before);
    assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(before));
    const restoredStat = createRestoreFixture(original, replacement, oldTime);
    assert.equal(restoredStat.size, oldStat.size);
    assert.equal(restoredStat.mtimeNs, oldStat.mtimeNs);
    assert.equal(readAgentActivitySummary(dir, now).waitingSessions, 1);
    const archivedFile = path.join(archived, path.relative(replaced, original));
    assertRestoreFixture(archivedFile, oldStat, before);
  }
});

test("reader cache holds only the current tracker root", (t) => {
  const now = FIXED_NOW;
  const first = trackerDir(t);
  const other = trackerDir(t);
  writeEvent(first, { id: "one", kind: "UserPromptSubmit", state: "working", t: now });
  writeEvent(other, { id: "two", kind: "UserPromptSubmit", state: "working", t: now });
  const originalRead = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (...args) => {
    if (String(args[0]).includes("agent-activity.d")) reads += 1;
    return originalRead.apply(fs, args);
  });
  assert.equal(readAgentActivitySummary(first, now).activeSessions, 1);
  assert.equal(readAgentActivitySummary(first, now).activeSessions, 1);
  assert.equal(reads, 1);
  assert.equal(readAgentActivitySummary(other, now).activeSessions, 1);
  assert.equal(readAgentActivitySummary(first, now).activeSessions, 1);
  assert.equal(reads, 3);
});
test("cross-process writers all land as immutable files", async (t) => {
  const dir = trackerDir(t);
  const child = path.join(dir, "writer.js");
  fs.writeFileSync(child, [
    "\"use strict\";",
    "const { recordAgentActivity } = require(" + JSON.stringify(path.join(__dirname, "..", "src", "lib", "agent-activity.js")) + ");",
    "recordAgentActivity(process.argv[2], 'claude', 'UserPromptSubmit', { session_id: process.argv[3] });",
  ].join("\n"));
  const children = [];
  for (let i = 0; i < 8; i += 1) {
    children.push(new Promise((resolve, reject) => {
      const proc = cp.spawn(process.execPath, [child, dir, "sess-" + i], { stdio: "ignore", windowsHide: true, env: process.env });
      proc.on("error", reject);
      proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error("writer exit " + code))));
    }));
  }
  await Promise.all(children);
  assert.equal(readAgentActivitySummary(dir).activeSessions, 8);
  const files = eventFiles(dir).filter((file) => !path.basename(file).startsWith("."));
  assert.equal(files.length, 8);
  assert.deepEqual(files.filter((file) => file.endsWith(".tmp")), []);
  for (const file of files) {
    assert.match(path.basename(file), /^\d{15}-\d+-[0-9a-f]+\.json$/);
  }
});

test("malformed activity timestamps neither affect summary nor are pruned", (t) => {
  const dir = trackerDir(t);
  const malformed = ["11/29/2026 20:59:59 GMT", "2026-02-30T20:59:59.000Z", "2026-11-29T20:59:59Z"];
  const files = malformed.map((time, i) => writeEvent(dir, {
    t: FIXED_NOW - 1000 - i,
    raw: { v: 3, k: keyOf("claude", "malformed-" + i), src: "claude", kind: "UserPromptSubmit", s: "working", t: time },
  }));
  assert.equal(readAgentActivitySummary(dir, FIXED_NOW).activeSessions, 0);
  const valid = writeEvent(dir, { id: "valid", kind: "UserPromptSubmit", state: "working", t: FIXED_NOW - 4000 });
  assert.equal(readAgentActivitySummary(dir, FIXED_NOW).activeSessions, 1);
  pruneActivityEvents(dir, FIXED_NOW + 2 * 60 * 60_000);
  assert.ok(!fs.existsSync(valid));
  assert.ok(files.every((file) => fs.existsSync(file)));
});

test("pruning preserves files when a listed bucket becomes a junction before descent", (t) => {
  const root = trackerDir(t);
  const outside = trackerDir(t);
  const stamp = FIXED_NOW - 2 * 60 * 60_000;
  const original = writeEvent(root, { t: stamp });
  const bucket = path.dirname(original);
  const foreign = path.join(outside, path.basename(original));
  fs.copyFileSync(original, foreign);
  const probe = path.join(root, "junction-probe");
  try { fs.symlinkSync(outside, probe, "junction"); }
  catch (_) { t.skip("junction unavailable"); return; }
  // Junction cleanup is not a capability probe. On POSIX a junction request
  // creates a symlink; unlink it rather than trying to remove a directory.
  try { fs.unlinkSync(probe); }
  catch (error) {
    if (process.platform !== "win32") throw error;
    fs.rmdirSync(probe);
  }
  const readdir = fs.readdirSync;
  const retired = bucket + "-retired";
  let replaced = false;
  t.mock.method(fs, "readdirSync", (...args) => {
    const entries = readdir.apply(fs, args);
    if (!replaced && path.resolve(String(args[0])) === path.dirname(bucket)) {
      replaced = true;
      fs.renameSync(bucket, retired);
      fs.symlinkSync(outside, bucket, "junction");
    }
    return entries;
  });
  pruneActivityEvents(root, FIXED_NOW);
  assert.ok(replaced);
  assert.ok(fs.existsSync(foreign));
  assert.ok(fs.existsSync(path.join(retired, path.basename(original))));
});
test("pruning preserves records if the observed bucket disappears between scan and unlink", (t) => {
  const root = trackerDir(t);
  const outside = trackerDir(t);
  const original = writeEvent(root, { t: FIXED_NOW - 2 * 60 * 60_000 });
  const bucket = path.dirname(original);
  const foreign = path.join(outside, path.basename(original));
  fs.copyFileSync(original, foreign);
  const probe = path.join(root, "junction-probe");
  try { fs.symlinkSync(outside, probe, "junction"); }
  catch (_) { t.skip("junction unavailable"); return; }
  // Junction cleanup is not a capability probe. On POSIX a junction request
  // creates a symlink; unlink it rather than trying to remove a directory.
  try { fs.unlinkSync(probe); }
  catch (error) {
    if (process.platform !== "win32") throw error;
    fs.rmdirSync(probe);
  }
  const close = fs.closeSync;
  const read = fs.readFileSync;
  let replaced = false;
  const retired = bucket + "-retired";
  const replace = () => {
    if (replaced) return;
    replaced = true;
    fs.renameSync(bucket, retired);
    fs.symlinkSync(outside, bucket, "junction");
  };
  t.mock.method(fs, "readFileSync", (...args) => {
    const result = read.apply(fs, args);
    // The pre-hardening implementation read by path. The hardened version uses
    // a descriptor; replace after it closes instead (Windows supports rename).
    if (typeof args[0] === "string" && path.resolve(args[0]) === original) replace();
    return result;
  });
  t.mock.method(fs, "closeSync", (...args) => {
    const result = close.apply(fs, args);
    replace();
    return result;
  });
  pruneActivityEvents(root, FIXED_NOW);
  assert.ok(replaced);
  assert.ok(fs.existsSync(foreign));
  assert.ok(fs.existsSync(path.join(retired, path.basename(original))));
});

test("a multiply linked stale prune marker is never truncated", (t) => {
  const root = trackerDir(t);
  const outside = trackerDir(t);
  writeEvent(root, { t: FIXED_NOW - 2 * 60 * 60_000 });
  const external = path.join(outside, "external-note.txt");
  const marker = path.join(root, "agent-activity.d", ".pruned");
  fs.writeFileSync(external, "keep the outside content");
  try { fs.linkSync(external, marker); }
  catch (_) { t.skip("hard links unavailable"); return; }
  const old = new Date(FIXED_NOW - 2 * 60 * 60_000);
  fs.utimesSync(external, old, old);
  pruneActivityEvents(root, FIXED_NOW);
  assert.equal(fs.readFileSync(external, "utf8"), "keep the outside content");
});

test("automatic events stop at the durable write budget without reclaiming history", (t) => {
  const dir = trackerDir(t);
  const root = path.join(dir, "agent-activity.d");
  fs.mkdirSync(root);
  const budget = path.join(root, ".write-budget-v1");
  fs.writeFileSync(budget, "TT_ACTIVITY_WRITE_BUDGET_V1\n" + "+".repeat(65535));
  recordAgentActivity(dir, "claude", "UserPromptSubmit", { session_id: "one" });
  recordAgentActivity(dir, "claude", "UserPromptSubmit", { session_id: "two" });
  assert.equal(eventFiles(dir).filter(f => !path.basename(f).startsWith(".")).length, 1);
  assert.equal(fs.readFileSync(budget, "utf8").length, "TT_ACTIVITY_WRITE_BUDGET_V1\n".length + 65536);
  fs.writeFileSync(budget, "invalid");
  recordAgentActivity(dir, "claude", "UserPromptSubmit", { session_id: "three" });
  assert.equal(fs.readFileSync(budget, "utf8"), "invalid");
  assert.equal(eventFiles(dir).filter(f => !path.basename(f).startsWith(".")).length, 1);
});

test("concurrent writers cannot exceed the remaining event budget", async (t) => {
  const dir = trackerDir(t);
  const root = path.join(dir, "agent-activity.d");
  fs.mkdirSync(root);
  const budget = path.join(root, ".write-budget-v1");
  const header = "TT_ACTIVITY_WRITE_BUDGET_V1\n";
  fs.writeFileSync(budget, header + "+".repeat(65534));
  const child = path.join(dir, "cap-writer.cjs");
  fs.writeFileSync(child, "const { recordAgentActivity } = require(" + JSON.stringify(path.join(__dirname, "..", "src", "lib", "agent-activity.js")) + ");\nrecordAgentActivity(process.argv[2], 'claude', 'UserPromptSubmit', { session_id: process.argv[3] });");
  await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise((resolve, reject) => {
    const proc = cp.spawn(process.execPath, [child, dir, "cap-" + i], { stdio: "ignore", windowsHide: true });
    proc.on("error", reject);
    proc.on("close", code => code === 0 ? resolve() : reject(new Error("writer exit " + code)));
  })));
  const n = eventFiles(dir).filter(f => !path.basename(f).startsWith(".")).length;
  assert.ok(n <= 2, "at most two publishes, got " + n);
  const reservations = fs.statSync(budget).size - header.length;
  assert.ok(reservations >= 65536 && reservations <= 65546);
  const prior = fs.statSync(budget).size;
  recordAgentActivity(dir, "claude", "UserPromptSubmit", { session_id: "after-cap" });
  assert.equal(fs.statSync(budget).size, prior);
});

test("explicit offline archive recovery starts a fresh bounded store without deleting old activity", (t) => {
  const dir = trackerDir(t);
  const root = path.join(dir, "agent-activity.d");
  const historical = writeEvent(dir, { t: FIXED_NOW - 60_000 });
  const historicalBytes = fs.readFileSync(historical);
  fs.writeFileSync(path.join(dir, "agent-activity.json"), JSON.stringify({
    version: 2,
    sessions: { [keyOf("claude", "legacy")]: { source: "claude", active: true, at: new Date(FIXED_NOW - 60_000).toISOString() } },
  }));
  const header = "TT_ACTIVITY_WRITE_BUDGET_V1\n";
  const exhausted = header + "+".repeat(65536);
  const budget = path.join(root, ".write-budget-v1");
  fs.writeFileSync(budget, exhausted);
  recordAgentActivity(dir, "claude", "UserPromptSubmit", { session_id: "before-archive" });
  assert.equal(eventFiles(dir).filter(f => !path.basename(f).startsWith(".")).length, 1);

  // Model a user's explicit offline archive, never an automatic hook action.
  // Create the empty replacement before application/hook readers resume.
  const archive = path.join(dir, "agent-activity-archive-fixture");
  fs.renameSync(root, archive);
  fs.mkdirSync(root, { mode: 0o700 });
  assert.equal(Object.keys(foldActivitySessions(dir, FIXED_NOW)).length, 0);
  assert.equal(readAgentActivitySummary(dir, FIXED_NOW).activeSessions, 0, "empty v3 blocks the old snapshot");
  recordAgentActivity(dir, "claude", "UserPromptSubmit", { session_id: "after-archive" });
  assert.equal(fs.readFileSync(budget, "utf8"), header + "+");
  assert.equal(readAgentActivitySummary(dir, Date.now()).activeSessions, 1);
  assert.equal(eventFiles(dir).filter(f => !path.basename(f).startsWith(".")).length, 1);
  assert.deepEqual(fs.readFileSync(path.join(archive, path.relative(root, historical))), historicalBytes);
  assert.equal(fs.readFileSync(path.join(archive, ".write-budget-v1"), "utf8"), exhausted);
});
