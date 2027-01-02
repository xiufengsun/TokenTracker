"use strict";

// A local-only metadata protocol shared by generated hooks and native/web pets.
// No messages, prompts, tool arguments, paths or arbitrary labels are stored.
const fs = require("node:fs");
const path = require("node:path");

const STALE_AFTER_MS = 15 * 60 * 1000;
const COMPLETED_AFTER_MS = 30 * 1000;
// v3 event files live for one hour, the same logical window the v2 snapshot had.
const RETENTION_MS = 60 * 60 * 1000;
const ACTIVITY_WRITE_BUDGET = 65536; // Per store, new immutable records plus failed writes.
const ACTIVITY_BUDGET_HEADER = "TT_ACTIVITY_WRITE_BUDGET_V1\n";
const SOURCES = ["claude", "codex", "gemini", "codebuddy", "workbuddy", "workbuddy-ai", "opencode", "acode", "every-code"];
const TOOLS = ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "Task", "Agent", "mcp", "tool"];
// Closed event-kind vocabulary. Legacy completion is normalized to "Stop" and
// no arbitrary hook_event_name is ever persisted.
const KINDS = [
  "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Notification",
  "Stop", "SessionStart", "SessionEnd", "Interrupt",
  "BeforeAgent", "BeforeTool", "AfterTool", "AfterAgent", "busy", "idle",
];
const STATES = ["working", "waiting", "completed", "idle"];
const EVENT_NAME_RE = /^\d{15}-\d+-[0-9a-f]+\.json$/;
const BUCKET_NAME_RE = /^\d{10}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

// Parsed immutable event files keyed by trackerDir then "<bucket>/<name>".
// Directory listings are always read fresh; files are immutable by contract, so
// only unseen names are parsed. Removed/expired names are dropped on every read
// and time windows are applied per call: the cache never extends retention.
const activityCache = new Map();
// The normal journal can legitimately contain this many records. A smaller
// cache makes every poll synchronously reopen the uncached remainder.
// Keep only the most recently read tracker root (the API serves one);
// the record limit therefore also bounds the entire process cache.
const ACTIVITY_CACHE_LIMIT = ACTIVITY_WRITE_BUDGET;
const ACTIVITY_CACHE_ROOT_LIMIT = 1;

function invalidateActivityCache(trackerDir) {
  activityCache.delete(trackerDir);
}

// These functions are embedded in the dependency-free generated notify script.
function activityTool(name) {
  if (typeof name !== "string") return null;
  if (name.startsWith("mcp__")) return "mcp";
  const aliases = {
    run_shell_command: "Bash", bash: "Bash", exec_command: "Bash",
    apply_patch: "Edit", replace: "Edit", edit: "Edit", write: "Write", write_file: "Write",
    read: "Read", read_file: "Read", grep: "Grep", grep_search: "Grep", glob: "Glob",
    list_directory: "LS", web_fetch: "WebFetch", google_web_search: "WebSearch",
    websearch: "WebSearch", task: "Task", spawn_agent: "Agent",
  };
  if (TOOLS.includes(name)) return name;
  return Object.prototype.hasOwnProperty.call(aliases, name) ? aliases[name] : "tool";
}

function activityEvent(source, event, payload) {
  if (!SOURCES.includes(source) || !payload || typeof payload !== "object") return null;
  // Legacy notify emits completion only. Do not invent a start/wait event, and
  // normalize its kind instead of persisting any payload-supplied event name.
  if (["codex", "acode", "every-code"].includes(source) && payload.type === "agent-turn-complete") {
    return { id: payload["thread-id"], state: "completed", kind: "Stop" };
  }
  const id = payload.session_id;
  const tool = activityTool(payload.tool_name);
  if (source === "gemini") {
    if (event === "BeforeAgent") return { id, state: "working", kind: "BeforeAgent" };
    if (event === "BeforeTool") return { id, state: "working", kind: "BeforeTool", tool };
    if (event === "AfterTool") return { id, state: "working", kind: "AfterTool" };
    if (event === "AfterAgent") return { id, state: "completed", kind: "AfterAgent" };
    if (event === "SessionEnd") return { id, state: "idle", kind: "SessionEnd" };
    return null;
  }
  if (source === "opencode") {
    if (event === "busy") return { id, state: "working", kind: "busy" };
    if (event === "idle") return { id, state: "idle", kind: "idle" };
    return null;
  }
  switch (event) {
    case "UserPromptSubmit": return { id, state: "working", kind: "UserPromptSubmit" };
    case "PreToolUse":
      return {
        id,
        state: ["AskUserQuestion", "ExitPlanMode", "request_user_input"].includes(payload.tool_name) ? "waiting" : "working",
        kind: "PreToolUse",
        tool,
      };
    case "PermissionRequest": return { id, state: "waiting", kind: "PermissionRequest", tool };
    case "PostToolUse": return { id, state: "working", kind: "PostToolUse", tool };
    case "Notification":
      // Idle/auth reminders are not user questions; ignore unrecognized types.
      return ["permission_prompt", "elicitation_dialog"].includes(payload.notification_type)
        ? { id, state: "waiting", kind: "Notification" } : null;
    case "Stop": return { id, state: "completed", kind: "Stop" };
    case "SessionStart": return { id, state: "idle", kind: "SessionStart" };
    case "SessionEnd": return { id, state: "idle", kind: "SessionEnd" };
    case "Interrupt": return { id, state: "idle", kind: "Interrupt" };
    default: return null;
  }
}

function activityBucket(nowMs) {
  const d = new Date(nowMs);
  return String(d.getUTCFullYear())
    + String(d.getUTCMonth() + 1).padStart(2, "0")
    + String(d.getUTCDate()).padStart(2, "0")
    + String(d.getUTCHours()).padStart(2, "0");
}

function activityDir(trackerDir) {
  return path.join(trackerDir, "agent-activity.d");
}

function canonicalEventName(name) {
  return typeof name === "string" && EVENT_NAME_RE.test(name);
}

// Windows junctions are reported as directories by lstat; directory entries
// from readdir (or the parent's Dirent) identify both symlinks and junctions.
function isRealDirectory(target) {
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  } catch (_) {
    return false;
  }
  try {
    const parent = path.dirname(target);
    const name = path.basename(target);
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (entry.name === name) return !entry.isSymbolicLink();
    }
  } catch (_) {
    return false;
  }
  return true;
}

function isRealDirectoryEntry(entry, target) {
  if (entry) {
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory()) return true;
    if (entry.isFile()) return false;
  }
  return isRealDirectory(target);
}

function isRegularFileEntry(entry, target) {
  if (entry) {
    if (entry.isSymbolicLink()) return false;
    if (entry.isFile()) return true;
    if (entry.isDirectory()) return false;
  }
  try {
    const stat = fs.lstatSync(target);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch (_) {
    return false;
  }
}

// The writer emits canonical UTC ISO strings at millisecond precision.
function parseCanonicalActivityTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() === value ? at : null;
}

// Only a fully schema-valid v3 event with closed fields is recognized as ours
// for deletion. Anything uncertain is preserved.
function ownedActivityTimestamp(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  if (entry.v !== 3) return null;
  if (typeof entry.src !== "string" || !SOURCES.includes(entry.src)) return null;
  if (typeof entry.k !== "string" || !entry.k.startsWith(entry.src + ":")) return null;
  if (!/^[0-9a-f]{64}$/.test(entry.k.slice(entry.src.length + 1))) return null;
  if (typeof entry.kind !== "string" || !KINDS.includes(entry.kind)) return null;
  if (typeof entry.s !== "string" || !STATES.includes(entry.s)) return null;
  const at = parseCanonicalActivityTimestamp(entry.t);
  if (at === null) return null;
  if (entry.tool !== undefined && (typeof entry.tool !== "string" || !TOOLS.includes(entry.tool))) return null;
  for (const key of Object.keys(entry)) {
    if (key !== "v" && key !== "k" && key !== "src" && key !== "kind" && key !== "s" && key !== "t" && key !== "tool") return null;
  }
  return at;
}

// Publish an immutable event without ever replacing an existing one: hard-link
// the complete temp file to its unique destination (fails with EEXIST instead
// of overwriting), then unlink the temp name. Filesystems without hard links
// fall back to a non-clobbering rename.
function publishActivityEvent(tmp, dest) {
  try {
    fs.linkSync(tmp, dest);
    return true;
  } catch (err) {
    if (err && err.code === "EEXIST") return false;
    try {
      if (fs.existsSync(dest)) return false;
      fs.renameSync(tmp, dest);
      return true;
    } catch (_) {
      return false;
    }
  }
}

// Capture fresh canonical path and physical identity. A cached Dirent cannot
// establish that the currently named directory is the one previously observed.
function pruneDirectoryIdentity(target, parent) {
  try {
    const stat = fs.lstatSync(target, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) return null;
    const real = fs.realpathSync.native(target);
    if (parent) {
      const expected = path.join(parent.real, path.basename(target));
      if (process.platform === "win32"
        ? real.toLowerCase() !== expected.toLowerCase()
        : real !== expected) return null;
    }
    const current = fs.lstatSync(target, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink()
        || current.dev !== stat.dev || current.ino !== stat.ino) return null;
    return { real, dev: stat.dev, ino: stat.ino };
  } catch (_) { return null; }
}
function matchesPruneDirectory(target, expected, parent) {
  const actual = pruneDirectoryIdentity(target, parent);
  return actual !== null && actual.dev === expected.dev
    && actual.ino === expected.ino && actual.real === expected.real;
}
function pruneFileIdentity(target) {
  try {
    const stat = fs.lstatSync(target, { bigint: true });
    return stat.isFile() && !stat.isSymbolicLink() && stat.ino !== 0n && stat.nlink === 1n ? stat : null;
  } catch (_) { return null; }
}
function matchesPruneFile(actual, expected) {
  return actual !== null && actual.isFile() && !actual.isSymbolicLink()
    && actual.dev === expected.dev && actual.ino === expected.ino && actual.nlink === 1n
    && actual.size === expected.size && actual.mtimeNs === expected.mtimeNs
    && actual.ctimeNs === expected.ctimeNs;
}

// Recheck root/bucket before descent, read and unlink and verify the same file
// by descriptor. Preserve uncertain entries. Portable Node pathname unlink
// has no atomic directory-identity check, so do not promise same-user immunity.
function pruneActivityEvents(trackerDir, nowMs) {
  const dir = activityDir(trackerDir);
  const tracker = pruneDirectoryIdentity(trackerDir);
  const root = tracker && pruneDirectoryIdentity(dir, tracker);
  if (!root) return;
  const rootIntact = () => matchesPruneDirectory(trackerDir, tracker)
    && matchesPruneDirectory(dir, root, tracker);
  const marker = path.join(dir, ".pruned");
  try {
    const markerStat = fs.lstatSync(marker);
    if (markerStat.isFile() && !markerStat.isSymbolicLink() && nowMs - markerStat.mtimeMs < 60_000) return;
  } catch (_) {}
  let buckets = [];
  try { buckets = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  const cutoff = activityBucket(nowMs - RETENTION_MS);
  for (const bucketEntry of buckets) {
    if (!rootIntact()) return;
    const bucket = bucketEntry.name;
    if (!BUCKET_NAME_RE.test(bucket) || bucket > cutoff || bucketEntry.isSymbolicLink()) continue;
    const bucketPath = path.join(dir, bucket);
    const identity = pruneDirectoryIdentity(bucketPath, root);
    if (!identity) continue;
    const bucketIntact = () => rootIntact() && matchesPruneDirectory(bucketPath, identity, root);
    if (!bucketIntact()) continue;
    let names = [];
    try { names = fs.readdirSync(bucketPath, { withFileTypes: true }); } catch (_) { continue; }
    for (const item of names) {
      if (!bucketIntact()) break;
      const name = item.name;
      const temporary = /^\.\d{15}-\d+-[0-9a-f]+\.json\.tmp$/.test(name);
      if ((!temporary && !canonicalEventName(name)) || item.isSymbolicLink()) continue;
      const file = path.join(bucketPath, name);
      const initial = pruneFileIdentity(file);
      if (!initial || !bucketIntact()) continue;
      if (temporary) {
        if (nowMs - Number(initial.mtimeMs) < RETENTION_MS) continue;
      } else {
        let descriptor;
        try {
          descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
          if (!matchesPruneFile(fs.fstatSync(descriptor, { bigint: true }), initial)) continue;
          const entry = JSON.parse(fs.readFileSync(descriptor, "utf8"));
          const at = ownedActivityTimestamp(entry);
          if (at === null || at > nowMs || nowMs - at < RETENTION_MS
              || !matchesPruneFile(fs.fstatSync(descriptor, { bigint: true }), initial)) continue;
        } catch (_) { continue; }
        finally { if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch (_) {} } }
      }
      try {
        if (bucketIntact() && matchesPruneFile(pruneFileIdentity(file), initial) && bucketIntact()) fs.unlinkSync(file);
      } catch (_) {}
    }
    try {
      if (bucketIntact() && fs.readdirSync(bucketPath).length === 0 && bucketIntact()) fs.rmdirSync(bucketPath);
    } catch (_) {}
  }
  // Never truncate a marker through a link. Create exclusively, or update only
  // the descriptor of an existing regular marker after validating identity.
  if (rootIntact()) {
    let fd;
    try {
      const initial = pruneFileIdentity(marker);
      if (initial) {
        fd = fs.openSync(marker, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
        if (matchesPruneFile(fs.fstatSync(fd, { bigint: true }), initial) && rootIntact()) {
          const now = new Date();
          fs.futimesSync(fd, now, now);
        }
      } else {
        fd = fs.openSync(marker, "wx", 0o600);
      }
    } catch (_) {}
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} } }
  }
  if (typeof invalidateActivityCache === "function") invalidateActivityCache(trackerDir);
}

// Reserve a bounded, append-only slot before publishing. Every successful
// writer appends one byte. Concurrent processes can consume/discard extra
// reservations, but no more than the cap can pass the post-append check.
// Missing/corrupt/replaced/unwritable counters fail closed. No historical
// file or directory is removed by the hook.
function reserveActivityWrite(rootPath) {
  const trackerPath = path.dirname(rootPath);
  const tracker = pruneDirectoryIdentity(trackerPath);
  const root = tracker && pruneDirectoryIdentity(rootPath, tracker);
  if (!root) return false;
  const intact = () => matchesPruneDirectory(trackerPath, tracker)
    && matchesPruneDirectory(rootPath, root, tracker);
  const file = path.join(rootPath, ".write-budget-v1");
  const header = Buffer.from(ACTIVITY_BUDGET_HEADER);
  let fd;
  try {
    if (!intact()) return false;
    try {
      fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0));
    } catch (error) {
      if (error?.code !== "ENOENT") return false;
      try {
        fd = fs.openSync(file, "ax+", 0o600);
        fs.writeSync(fd, header);
      } catch (createError) {
        if (createError?.code !== "EEXIST") return false;
        fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0));
      }
    }
    const same = () => {
      const opened = fs.fstatSync(fd, { bigint: true });
      const named = fs.lstatSync(file, { bigint: true });
      return opened.isFile() && named.isFile() && !named.isSymbolicLink()
        && opened.ino !== 0n && opened.nlink === 1n && named.nlink === 1n
        && opened.dev === named.dev && opened.ino === named.ino;
    };
    if (!same() || !intact()) return false;
    const bytes = Buffer.alloc(header.length);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || !bytes.equals(header)) return false;
    const count = fs.fstatSync(fd).size - header.length;
    if (count < 0 || count >= ACTIVITY_WRITE_BUDGET || !same() || !intact()) return false;
    if (fs.writeSync(fd, Buffer.from("+")) !== 1) return false;
    return same() && intact() && fs.fstatSync(fd).size - header.length <= ACTIVITY_WRITE_BUDGET;
  } catch (_) { return false; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} } }
}

// One immutable file per hook event. The destination name is unique
// (timestamp + pid + random), the temp name is unique, and publish never
// overwrites an existing event.
function recordAgentActivity(trackerDir, source, event, payload) {
  const update = activityEvent(source, event, payload);
  if (!update || !KINDS.includes(update.kind) || !STATES.includes(update.state)) return;
  if (typeof update.id !== "string" || !update.id || update.id.length > 512) return;
  const crypto = require("node:crypto");
  const now = Date.now();
  const entry = {
    v: 3,
    k: source + ":" + crypto.createHash("sha256").update(update.id).digest("hex"),
    src: source,
    kind: update.kind,
    s: update.state,
    t: new Date(now).toISOString(),
  };
  if (update.tool) entry.tool = update.tool;
  const root = activityDir(trackerDir);
  let rootPresent = false;
  try { fs.lstatSync(root); rootPresent = true; } catch (_) {}
  if (rootPresent && !isRealDirectory(root)) return;
  try { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); } catch (_) { return; }
  if (!reserveActivityWrite(root)) return;
  const bucket = path.join(root, activityBucket(now));
  const name = String(now).padStart(15, "0") + "-" + process.pid + "-" + crypto.randomBytes(6).toString("hex") + ".json";
  const tmp = path.join(bucket, "." + name + ".tmp");
  const dest = path.join(bucket, name);
  try {
    fs.mkdirSync(bucket, { recursive: true });
  } catch (_) {
    return;
  }
  const tracker = pruneDirectoryIdentity(trackerDir);
  const rootIdentity = tracker && pruneDirectoryIdentity(root, tracker);
  const bucketIdentity = rootIdentity && pruneDirectoryIdentity(bucket, rootIdentity);
  const intact = () => bucketIdentity && matchesPruneDirectory(trackerDir, tracker)
    && matchesPruneDirectory(root, rootIdentity, tracker)
    && matchesPruneDirectory(bucket, bucketIdentity, rootIdentity);
  if (!intact()) return;
  let tmpIdentity;
  try {
    fs.writeFileSync(tmp, JSON.stringify(entry), { encoding: "utf8", mode: 0o600, flag: "wx" });
    tmpIdentity = fs.lstatSync(tmp, { bigint: true });
    if (!intact()) return;
    if (publishActivityEvent(tmp, dest) && typeof invalidateActivityCache === "function") invalidateActivityCache(trackerDir);
  } catch (_) {
  } finally {
    // Only touch the random temporary entry created by this invocation.
    try {
      if (tmpIdentity && intact()) {
        const current = fs.lstatSync(tmp, { bigint: true });
        if (current.isFile() && !current.isSymbolicLink()
            && current.dev === tmpIdentity.dev && current.ino === tmpIdentity.ino && intact()) fs.unlinkSync(tmp);
      }
    } catch (_) {}
  }
  // Logical expiry is reader-side. Do not run pathname-based history deletion
  // from an automatic lifecycle hook.
}

// Same-millisecond ties are decided by event kind, then by immutable filename,
// never by readdir order: new activity > Stop > SessionStart > SessionEnd > Interrupt.
function activityKindRank(kind) {
  if (kind === "Stop" || kind === "AfterAgent") return 4;
  if (kind === "SessionStart") return 3;
  if (kind === "SessionEnd") return 2;
  if (kind === "Interrupt") return 1;
  return 5;
}

function parseActivityEvent(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  if (entry.v !== 3) return null;
  if (typeof entry.src !== "string" || !SOURCES.includes(entry.src)) return null;
  if (typeof entry.k !== "string" || !entry.k.startsWith(entry.src + ":")) return null;
  if (!HEX64_RE.test(entry.k.slice(entry.src.length + 1))) return null;
  if (typeof entry.kind !== "string" || !KINDS.includes(entry.kind)) return null;
  if (typeof entry.s !== "string" || !STATES.includes(entry.s)) return null;
  const at = parseCanonicalActivityTimestamp(entry.t);
  if (at === null) return null;
  const tool = typeof entry.tool === "string" && TOOLS.includes(entry.tool) ? entry.tool : null;
  return { k: entry.k, src: entry.src, kind: entry.kind, s: entry.s, at, tool };
}

function readActivityEvents(trackerDir, nowMs) {
  const dir = activityDir(trackerDir);
  const events = [];
  const root = isRealDirectory(dir) && pruneDirectoryIdentity(dir);
  if (!root) { invalidateActivityCache(trackerDir); return events; }
  const cutoff = activityBucket(nowMs - RETENTION_MS);
  let buckets = [];
  try { buckets = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) {
    invalidateActivityCache(trackerDir);
    return events;
  }
  const sameDirectory = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino && a.real === b.real;
  let state = activityCache.get(trackerDir);
  if (!state || !sameDirectory(state.root, root)) {
    state = { root, entries: new Map(), buckets: new Map() };
  }
  activityCache.delete(trackerDir);
  activityCache.set(trackerDir, state);
  if (activityCache.size > ACTIVITY_CACHE_ROOT_LIMIT) activityCache.delete(activityCache.keys().next().value);
  const cache = state.entries;

  // Drop expired buckets and changed directory identities before admitting
  // new names. This also detects a whole journal being archived/recreated, or
  // one bucket being restored with the same names, sizes and mtimes. Within
  // an unchanged directory, valid event paths are immutable by contract.
  const currentBuckets = new Map();
  for (const bucketEntry of buckets) {
    const bucket = bucketEntry.name;
    if (!BUCKET_NAME_RE.test(bucket) || bucket < cutoff) continue;
    const bucketPath = path.join(dir, bucket);
    if (!isRealDirectoryEntry(bucketEntry, bucketPath)) continue;
    const identity = pruneDirectoryIdentity(bucketPath, root);
    if (identity) currentBuckets.set(bucket, identity);
  }
  for (const key of cache.keys()) {
    const bucket = key.slice(0, 10);
    if (!sameDirectory(state.buckets.get(bucket), currentBuckets.get(bucket))) cache.delete(key);
  }
  // Retain bucket identities only for admitted entries, not arbitrary
  // empty/future/oversized directory trees.
  state.buckets = new Map();
  const seen = new Set();
  for (const bucket of currentBuckets.keys()) {
    const bucketPath = path.join(dir, bucket);
    const identity = currentBuckets.get(bucket);
    if (!matchesPruneDirectory(bucketPath, identity, root)) continue;
    let items = [];
    try { items = fs.readdirSync(bucketPath, { withFileTypes: true }); } catch (_) { continue; }
    for (const item of items) {
      const name = item.name;
      if (!canonicalEventName(name)) continue;
      const file = path.join(bucketPath, name);
      if (!isRegularFileEntry(item, file)) continue;
      const cacheKey = bucket + "/" + name;
      let parsed;
      if (cache.has(cacheKey)) {
        parsed = cache.get(cacheKey);
      } else {
        let text;
        try { text = fs.readFileSync(file, "utf8"); } catch (_) { continue; }
        try {
          parsed = parseActivityEvent(JSON.parse(text));
        } catch (_) {
          parsed = null;
        }
        if (cache.size < ACTIVITY_CACHE_LIMIT) cache.set(cacheKey, parsed);
      }
      // Track only admitted entries; an oversized pre-upgrade store must not
      // expand cache bookkeeping beyond the limit.
      if (cache.has(cacheKey)) {
        seen.add(cacheKey);
        state.buckets.set(bucket, identity);
      }
      if (!parsed) continue;
      if (!(parsed.at <= nowMs)) continue;
      events.push({ name, k: parsed.k, src: parsed.src, kind: parsed.kind, s: parsed.s, at: parsed.at, tool: parsed.tool });
    }
  }
  for (const key of cache.keys()) {
    if (!seen.has(key)) cache.delete(key);
  }
  if (!matchesPruneDirectory(dir, root)) {
    invalidateActivityCache(trackerDir);
    return [];
  }
  return events;
}

function foldActivitySessions(trackerDir, nowMs) {
  const byKey = new Map();
  for (const e of readActivityEvents(trackerDir, nowMs)) {
    if (!(nowMs - e.at >= 0 && nowMs - e.at < RETENTION_MS)) continue;
    if (!byKey.has(e.k)) byKey.set(e.k, []);
    byKey.get(e.k).push(e);
  }
  const sessions = Object.create(null);
  for (const [key, list] of byKey) {
    list.sort((a, b) => (a.at - b.at)
      || (activityKindRank(a.kind) - activityKindRank(b.kind))
      || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let latest = list[list.length - 1];
    // A SessionEnd keeps the completed marker only when the immediately
    // preceding non-SessionEnd event is a completed turn within 30 s. It must
    // not skip over new work, SessionStart or Interrupt to revive an old Stop.
    if (latest.kind === "SessionEnd") {
      let i = list.length - 2;
      while (i >= 0 && list[i].kind === "SessionEnd") i -= 1;
      if (i >= 0) {
        const previous = list[i];
        if (previous.s === "completed"
            && (previous.kind === "Stop" || previous.kind === "AfterAgent")
            && latest.at - previous.at <= COMPLETED_AFTER_MS) {
          latest = previous;
        }
      }
    }
    // Waiting events carry no tool; inherit only from the immediately previous
    // active event, never across an idle/completed turn boundary.
    let tool = latest.tool || null;
    if (latest.s === "waiting" && !tool && list.length >= 2) {
      const previous = list[list.length - 2];
      if ((previous.s === "working" || previous.s === "waiting") && previous.tool) tool = previous.tool;
    }
    const entry = { source: latest.src, active: latest.s === "working" || latest.s === "waiting", at: new Date(latest.at).toISOString() };
    if (latest.s === "waiting") entry.waiting = true;
    if (latest.s === "completed") entry.completed = true;
    if (tool) entry.tool = tool;
    sessions[key] = entry;
  }
  return sessions;
}

function summarizeAgentActivity(raw, now = Date.now()) {
  const summary = { activeSessions: 0, latestTool: null, waitingSessions: 0, latestSource: null, waitingSource: null, completedSource: null };
  const sessions = raw && typeof raw.sessions === "object" ? raw.sessions : null;
  if (!sessions) return summary;
  let latestAt = -Infinity, waitingAt = -Infinity, completedAt = -Infinity;
  for (const session of Object.values(sessions)) {
    const at = Date.parse(session?.at);
    const age = now - at;
    if (!(age >= 0 && age < STALE_AFTER_MS)) continue;
    const source = SOURCES.includes(session.source) ? session.source : (session.source == null ? "claude" : null);
    if (!source) continue;
    if (session.active === true) {
      summary.activeSessions += 1;
      if (session.waiting === true) {
        summary.waitingSessions += 1;
        if (at > waitingAt) { waitingAt = at; summary.waitingSource = source; }
      }
      if (at > latestAt) {
        latestAt = at;
        summary.latestSource = source;
        summary.latestTool = activityTool(session.tool);
      }
    } else if (session.completed === true && age < COMPLETED_AFTER_MS && at > completedAt) {
      completedAt = at;
      summary.completedSource = source;
    }
  }
  return summary;
}

// v3 readers fold the event directory. The v2 snapshot is only a fallback for
// installs that never wrote an event: once the directory exists (even after
// every event expired) old snapshot data can never come back.
// Only an explicit ENOENT may fall back to the legacy v2 snapshot. Permission
// or IO errors, non-directories, symlinks and dangling links (a Windows
// junction can report ENOENT to lstat while its parent Dirent still shows a
// link) are blocked and return an empty summary without reading the snapshot.
function activityDirectoryState(trackerDir) {
  const dir = activityDir(trackerDir);
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (err) {
    if (!err || err.code !== "ENOENT") return "blocked";
    try {
      const parent = path.dirname(dir);
      const name = path.basename(dir);
      for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
        if (entry.name === name) return "blocked";
      }
      return "absent";
    } catch (_) {
      try {
        fs.lstatSync(path.dirname(dir));
        return "blocked";
      } catch (parentErr) {
        return parentErr && parentErr.code === "ENOENT" ? "absent" : "blocked";
      }
    }
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return "blocked";
  return isRealDirectory(dir) ? "directory" : "blocked";
}

function readAgentActivitySummary(trackerDir, now = Date.now()) {
  const state = activityDirectoryState(trackerDir);
  if (state !== "directory") invalidateActivityCache(trackerDir);
  if (state === "blocked") return summarizeAgentActivity(null, now);
  if (state === "directory") {
    return summarizeAgentActivity({ sessions: foldActivitySessions(trackerDir, now) }, now);
  }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(trackerDir, "agent-activity.json"), "utf8"));
    return summarizeAgentActivity(raw, now);
  } catch (_e) {
    return summarizeAgentActivity(null, now);
  }
}

function buildAgentActivityRuntime() {
  return [
    "const SOURCES = " + JSON.stringify(SOURCES) + ";",
    "const TOOLS = " + JSON.stringify(TOOLS) + ";",
    "const KINDS = " + JSON.stringify(KINDS) + ";",
    "const STATES = " + JSON.stringify(STATES) + ";",
    "const ACTIVITY_WRITE_BUDGET = " + ACTIVITY_WRITE_BUDGET + ";",
    "const ACTIVITY_BUDGET_HEADER = " + JSON.stringify(ACTIVITY_BUDGET_HEADER) + ";",
    "const EVENT_NAME_RE = " + EVENT_NAME_RE.toString() + ";",
    "const BUCKET_NAME_RE = " + BUCKET_NAME_RE.toString() + ";",
    activityTool.toString(), activityEvent.toString(),
    activityBucket.toString(), activityDir.toString(), canonicalEventName.toString(),
    isRealDirectory.toString(), isRealDirectoryEntry.toString(), isRegularFileEntry.toString(),
    pruneDirectoryIdentity.toString(), matchesPruneDirectory.toString(),
    publishActivityEvent.toString(), reserveActivityWrite.toString(),
    recordAgentActivity.toString(),
  ].join("\n");
}

module.exports = { readAgentActivitySummary, summarizeAgentActivity, buildAgentActivityRuntime, recordAgentActivity, foldActivitySessions, activityKindRank, pruneActivityEvents };
