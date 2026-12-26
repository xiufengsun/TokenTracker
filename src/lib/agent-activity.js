"use strict";

// A local-only metadata protocol shared by generated hooks and native/web pets.
// No messages, prompts, tool arguments, paths or arbitrary labels are stored.
const fs = require("node:fs");
const path = require("node:path");

const STALE_AFTER_MS = 15 * 60 * 1000;
const COMPLETED_AFTER_MS = 30 * 1000;
const SOURCES = ["claude", "codex", "gemini", "codebuddy", "workbuddy", "workbuddy-ai", "opencode", "acode", "every-code"];
const TOOLS = ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "Task", "Agent", "mcp", "tool"];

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
  // Legacy notify emits completion only. Do not invent a start/wait event.
  if (["codex", "acode", "every-code"].includes(source) && payload.type === "agent-turn-complete") {
    return { id: payload["thread-id"], state: "completed" };
  }
  const id = payload.session_id;
  const tool = activityTool(payload.tool_name);
  if (source === "gemini") {
    if (event === "BeforeAgent") return { id, state: "working" };
    if (event === "BeforeTool") return { id, state: "working", tool };
    if (event === "AfterTool") return { id, state: "working" };
    if (event === "AfterAgent") return { id, state: "completed" };
    if (event === "SessionEnd") return { id, state: "idle" };
    return null;
  }
  if (source === "opencode") {
    if (event === "busy") return { id, state: "working" };
    if (event === "idle") return { id, state: "idle" };
    return null;
  }
  switch (event) {
    case "UserPromptSubmit": return { id, state: "working" };
    case "PreToolUse":
      return { id, state: ["AskUserQuestion", "ExitPlanMode", "request_user_input"].includes(payload.tool_name) ? "waiting" : "working", tool };
    case "PermissionRequest": return { id, state: "waiting", tool };
    case "PostToolUse": return { id, state: "working", tool };
    case "Notification":
      // Idle/auth reminders are not user questions; ignore unrecognized types.
      return ["permission_prompt", "elicitation_dialog"].includes(payload.notification_type)
        ? { id, state: "waiting" } : null;
    case "Stop": return { id, state: "completed" };
    case "SessionStart": case "SessionEnd": case "Interrupt": return { id, state: "idle" };
    default: return null;
  }
}

function recordAgentActivity(trackerDir, source, event, payload) {
  const update = activityEvent(source, event, payload);
  if (!update || typeof update.id !== "string" || !update.id || update.id.length > 512) return;
  const activityPath = path.join(trackerDir, "agent-activity.json");
  const lockPath = activityPath + ".lock";
  const tmpPath = activityPath + "." + process.pid + ".tmp";
  const hashedKey = (provider, id) => provider + ":" + require("node:crypto").createHash("sha256").update(id).digest("hex");
  let lock;
  // Multiple hooks can run in parallel. Serialize only this tiny local file
  // update; a failed/contended lock must not block a harness indefinitely.
  for (let i = 0; i < 8; i++) {
    try {
      lock = fs.openSync(lockPath, "wx", 0o600);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") return;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > 60_000) fs.unlinkSync(lockPath);
      } catch (_) {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  if (lock === undefined) return;
  try {
    const now = Date.now();
    const sessions = Object.create(null);
    try {
      const parsed = JSON.parse(fs.readFileSync(activityPath, "utf8"));
      for (const [key, session] of Object.entries(parsed.sessions || {})) {
        const age = now - Date.parse(session?.at);
        if (age >= 0 && age < 3_600_000) {
          // Retain only the previous schema's safe fields.
          const provider = SOURCES.includes(session.source) ? session.source : "claude";
          const safeKey = key.startsWith(provider + ":") && /^[a-f0-9]{64}$/.test(key.slice(provider.length + 1))
            ? key : hashedKey(provider, key);
          sessions[safeKey] = { source: provider, active: session.active === true, at: session.at };
          if (session.waiting === true) sessions[safeKey].waiting = true;
          if (session.completed === true) sessions[safeKey].completed = true;
          if (TOOLS.includes(session.tool)) sessions[safeKey].tool = session.tool;
        }
      }
    } catch (_) {}
    const key = hashedKey(source, update.id);
    const previous = sessions[key];
    const entry = { source, active: update.state === "working" || update.state === "waiting", at: new Date(now).toISOString() };
    if (update.state === "waiting") entry.waiting = true;
    if (update.state === "completed") entry.completed = true;
    if (entry.active && update.tool) entry.tool = update.tool;
    else if (update.state === "waiting" && previous?.tool) entry.tool = previous.tool;
    // SessionEnd can immediately follow Stop in one-shot runs. Keep the
    // completed indication until its original short TTL instead of erasing it.
    if (event === "SessionEnd" && previous?.completed === true) {
      sessions[key] = previous;
    } else {
      sessions[key] = entry;
    }
    fs.writeFileSync(tmpPath, JSON.stringify({ version: 2, sessions }), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, activityPath);
  } finally {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    try { fs.closeSync(lock); } catch (_) {}
    try { fs.unlinkSync(lockPath); } catch (_) {}
  }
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

function readAgentActivitySummary(trackerDir, now = Date.now()) {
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
    activityTool.toString(), activityEvent.toString(), recordAgentActivity.toString(),
  ].join("\n");
}

module.exports = { readAgentActivitySummary, summarizeAgentActivity, buildAgentActivityRuntime, recordAgentActivity };
