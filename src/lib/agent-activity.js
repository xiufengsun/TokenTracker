"use strict";

// A local-only metadata protocol shared by generated hooks and native/web pets.
// No messages, prompts, tool arguments, paths or arbitrary labels are stored.
const fs = require("node:fs");
const path = require("node:path");

const STALE_AFTER_MS = 15 * 60 * 1000;
const COMPLETED_AFTER_MS = 30 * 1000;
// v3 event files live for one hour, the same logical window the v2 snapshot had.
const RETENTION_MS = 60 * 60 * 1000;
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
const ACTIVITY_CACHE_LIMIT = 20000;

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

// Delete whole hourly buckets past retention, and inside the boundary bucket
// only the canonical event files past the exact cutoff, so storage stays at
// ~1h. Runs at most once a minute per machine: the marker stat is cheap, the
// scan is not. Foreign/non-canonical files are never touched.
function pruneActivityEvents(trackerDir, nowMs) {
  const dir = activityDir(trackerDir);
  const marker = path.join(dir, ".pruned");
  try { if (nowMs - fs.statSync(marker).mtimeMs < 60_000) return; } catch (_) {}
  let buckets = [];
  try { buckets = fs.readdirSync(dir); } catch (_) { return; }
  const cutoff = activityBucket(nowMs - RETENTION_MS);
  for (const bucket of buckets) {
    if (!BUCKET_NAME_RE.test(bucket)) continue;
    const bucketPath = path.join(dir, bucket);
    if (bucket < cutoff) {
      try { fs.rmSync(bucketPath, { recursive: true, force: true }); } catch (_) {}
      continue;
    }
    if (bucket > cutoff) continue;
    let names = [];
    try { names = fs.readdirSync(bucketPath); } catch (_) { continue; }
    for (const name of names) {
      const file = path.join(bucketPath, name);
      // Clean up our own abandoned temp files once they are past retention;
      // foreign/non-canonical files are never touched.
      if (/^\.\d{15}-\d+-[0-9a-f]+\.json\.tmp$/.test(name)) {
        try { if (nowMs - fs.statSync(file).mtimeMs >= RETENTION_MS) fs.unlinkSync(file); } catch (_) {}
        continue;
      }
      if (!canonicalEventName(name)) continue;
      try {
        const entry = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!entry || entry.v !== 3) continue;
        const at = Date.parse(entry.t);
        if (Number.isFinite(at) && at <= nowMs && nowMs - at >= RETENTION_MS) fs.unlinkSync(file);
      } catch (_) {}
    }
  }
  try { fs.writeFileSync(marker, ""); } catch (_) {}
  if (typeof invalidateActivityCache === "function") invalidateActivityCache(trackerDir);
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
  const bucket = path.join(activityDir(trackerDir), activityBucket(now));
  const name = String(now).padStart(15, "0") + "-" + process.pid + "-" + crypto.randomBytes(6).toString("hex") + ".json";
  const tmp = path.join(bucket, "." + name + ".tmp");
  const dest = path.join(bucket, name);
  try {
    fs.mkdirSync(bucket, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(entry), { encoding: "utf8", mode: 0o600 });
    if (publishActivityEvent(tmp, dest) && typeof invalidateActivityCache === "function") invalidateActivityCache(trackerDir);
  } catch (_) {
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        fs.unlinkSync(tmp);
      } catch (_) {}
    }
  }
  pruneActivityEvents(trackerDir, now);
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
  if (typeof entry.t !== "string") return null;
  const at = Date.parse(entry.t);
  if (!Number.isFinite(at)) return null;
  const tool = typeof entry.tool === "string" && TOOLS.includes(entry.tool) ? entry.tool : null;
  return { k: entry.k, src: entry.src, kind: entry.kind, s: entry.s, at, tool };
}

function readActivityEvents(trackerDir, nowMs) {
  const dir = activityDir(trackerDir);
  const events = [];
  const cutoff = activityBucket(nowMs - RETENTION_MS);
  let buckets = [];
  try { buckets = fs.readdirSync(dir); } catch (_) { return events; }
  let cache = activityCache.get(trackerDir);
  if (!cache) { cache = new Map(); activityCache.set(trackerDir, cache); }
  const seen = new Set();
  for (const bucket of buckets) {
    if (!BUCKET_NAME_RE.test(bucket) || bucket < cutoff) continue;
    let names = [];
    try { names = fs.readdirSync(path.join(dir, bucket)); } catch (_) { continue; }
    for (const name of names) {
      if (!canonicalEventName(name)) continue;
      const cacheKey = bucket + "/" + name;
      seen.add(cacheKey);
      let parsed;
      if (cache.has(cacheKey)) {
        parsed = cache.get(cacheKey);
      } else {
        const file = path.join(dir, bucket, name);
        let text;
        try { text = fs.readFileSync(file, "utf8"); } catch (_) { continue; }
        try {
          parsed = parseActivityEvent(JSON.parse(text));
        } catch (_) {
          parsed = null;
        }
        if (cache.size < ACTIVITY_CACHE_LIMIT) cache.set(cacheKey, parsed);
      }
      if (!parsed) continue;
      if (!(parsed.at <= nowMs)) continue;
      events.push({ name, k: parsed.k, src: parsed.src, kind: parsed.kind, s: parsed.s, at: parsed.at, tool: parsed.tool });
    }
  }
  for (const key of cache.keys()) {
    if (!seen.has(key)) cache.delete(key);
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
function readAgentActivitySummary(trackerDir, now = Date.now()) {
  const dir = activityDir(trackerDir);
  if (fs.existsSync(dir)) {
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
    "const RETENTION_MS = " + RETENTION_MS + ";",
    "const EVENT_NAME_RE = " + EVENT_NAME_RE.toString() + ";",
    "const BUCKET_NAME_RE = " + BUCKET_NAME_RE.toString() + ";",
    activityTool.toString(), activityEvent.toString(),
    activityBucket.toString(), activityDir.toString(), canonicalEventName.toString(),
    publishActivityEvent.toString(), pruneActivityEvents.toString(),
    recordAgentActivity.toString(),
  ].join("\n");
}

module.exports = { readAgentActivitySummary, summarizeAgentActivity, buildAgentActivityRuntime, recordAgentActivity, foldActivitySessions, activityKindRank, pruneActivityEvents };
