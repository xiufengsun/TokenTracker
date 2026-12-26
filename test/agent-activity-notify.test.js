const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const cp = require("node:child_process");
const { test } = require("node:test");
const { buildNotifyHandler } = require("../src/commands/init");

const EVENT_NAME = /^\d{15}-\d+-[0-9a-f]+\.json$/;
const KINDS = new Set([
  "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Notification",
  "Stop", "SessionStart", "SessionEnd", "Interrupt",
  "BeforeAgent", "BeforeTool", "AfterTool", "AfterAgent", "busy", "idle",
]);

function runClaudeHook(notifyPath, payload) {
  cp.execFileSync(process.execPath, [notifyPath, "--source=claude"], {
    input: JSON.stringify(payload),
    timeout: 30_000,
    windowsHide: true,
  });
}

function activityFiles(trackerDir) {
  const dir = path.join(trackerDir, "agent-activity.d");
  const files = [];
  if (!fs.existsSync(dir)) return files;
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(dir);
  return files;
}

function storedEvents(trackerDir) {
  return activityFiles(trackerDir)
    .filter((file) => EVENT_NAME.test(path.basename(file)))
    .map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
}

function storedText(trackerDir) {
  return activityFiles(trackerDir).map((file) => fs.readFileSync(file, "utf8")).join("\n");
}

test("Claude hooks mark sessions active on prompt submit and idle on Stop, without storing prompts", (t) => {
  const trackerDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-agent-activity-"));
  t.after(() => fs.rmSync(trackerDir, { recursive: true, force: true }));
  const notifyPath = path.join(trackerDir, "notify.cjs");
  fs.writeFileSync(notifyPath, buildNotifyHandler({ trackerDir }), "utf8");
  // Fresh throttle so the Stop hook does not spawn a real sync.
  fs.writeFileSync(path.join(trackerDir, "sync.throttle"), String(Date.now() + 60_000), "utf8");
  const { readAgentActivitySummary } = require("../src/lib/agent-activity");
  const read = () => readAgentActivitySummary(trackerDir);

  runClaudeHook(notifyPath, { hook_event_name: "UserPromptSubmit", session_id: "a", prompt: "secret prompt" });
  runClaudeHook(notifyPath, { hook_event_name: "UserPromptSubmit", session_id: "b", prompt: "secret prompt" });
  assert.equal(read().activeSessions, 2);
  assert.equal(read().latestSource, "claude");
  assert.ok(!storedText(trackerDir).includes("secret"));
  assert.ok(!fs.existsSync(path.join(trackerDir, "agent-activity.json")));

  runClaudeHook(notifyPath, {
    hook_event_name: "PreToolUse",
    session_id: "b",
    tool_name: "Bash",
    tool_input: { command: "cat secret.txt" },
  });
  assert.equal(read().latestTool, "Bash");
  runClaudeHook(notifyPath, { hook_event_name: "PreToolUse", session_id: "b", tool_name: "mcp__private-server__x" });
  assert.equal(read().latestTool, "mcp");
  assert.ok(!storedText(trackerDir).includes("secret"));
  assert.ok(!storedText(trackerDir).includes("private-server"));

  runClaudeHook(notifyPath, { hook_event_name: "PreToolUse", session_id: "b", tool_name: "Bash" });
  runClaudeHook(notifyPath, {
    hook_event_name: "Notification",
    session_id: "b",
    notification_type: "permission_prompt",
    message: "Claude needs your permission to use Bash",
  });
  assert.equal(read().waitingSessions, 1, "permission prompt waits on the user");
  assert.equal(read().latestTool, "Bash");
  runClaudeHook(notifyPath, { hook_event_name: "PostToolUse", session_id: "b", tool_name: "Bash" });
  assert.equal(read().waitingSessions, 0, "answered: back to work");
  assert.equal(read().activeSessions, 2);
  runClaudeHook(notifyPath, { hook_event_name: "PreToolUse", session_id: "b", tool_name: "AskUserQuestion" });
  assert.equal(read().waitingSessions, 1, "a question waits on the user");
  assert.ok(!storedText(trackerDir).includes("permission to use"));
  runClaudeHook(notifyPath, { hook_event_name: "PostToolUse", session_id: "b", tool_name: "Bash" });
  assert.equal(read().waitingSessions, 0, "answered: back to work");

  runClaudeHook(notifyPath, { hook_event_name: "Stop", session_id: "a" });
  runClaudeHook(notifyPath, { hook_event_name: "Notification", session_id: "a", notification_type: "idle_prompt" });
  assert.equal(read().waitingSessions, 0, "the idle reminder after a turn is not a question");
  assert.equal(read().activeSessions, 1);
  assert.equal(read().completedSource, "claude");
  assert.ok(!storedText(trackerDir).includes("idle_prompt"));
  assert.deepEqual(
    activityFiles(trackerDir).filter((file) => file.endsWith(".tmp")),
    [],
  );
  const events = storedEvents(trackerDir);
  assert.ok(events.length >= 8);
  for (const event of events) {
    assert.equal(event.v, 3);
    assert.ok(KINDS.has(event.kind), "unexpected persisted kind: " + event.kind);
    assert.match(event.k, /^claude:[0-9a-f]{64}$/);
  }
});

test("agent activity summary counts fresh active sessions and keeps the latest tool", () => {
  const { summarizeAgentActivity } = require("../src/lib/agent-activity");
  const now = Date.parse("2026-11-29T21:00:00.000Z");
  const summary = summarizeAgentActivity({
    sessions: {
      a: { active: true, tool: "Read", at: "2026-11-29T20:59:00.000Z" },
      b: { active: true, tool: "Bash", waiting: true, at: "2026-11-29T20:59:30.000Z" },
      c: { active: false, tool: "Edit", at: "2026-11-29T20:59:50.000Z" },
      stale: { active: true, tool: "Bash", at: "2026-11-29T20:00:00.000Z" },
    },
  }, now);
  assert.deepEqual(summary, { activeSessions: 2, latestTool: "Bash", waitingSessions: 1, latestSource: "claude", waitingSource: "claude", completedSource: null });
  assert.deepEqual(summarizeAgentActivity(null, now), { activeSessions: 0, latestTool: null, waitingSessions: 0, latestSource: null, waitingSource: null, completedSource: null });
});

test("multi-harness lifecycle isolates same IDs and never stores messages, paths or arbitrary tool labels", (t) => {
  const trackerDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-harness-activity-"));
  t.after(() => fs.rmSync(trackerDir, { recursive: true, force: true }));
  const notifyPath = path.join(trackerDir, "notify.cjs");
  fs.writeFileSync(notifyPath, buildNotifyHandler({ trackerDir }), "utf8");
  fs.writeFileSync(path.join(trackerDir, "sync.throttle"), String(Date.now() + 60_000), "utf8");
  const { readAgentActivitySummary } = require("../src/lib/agent-activity");
  const run = (source, event, extra = {}, activityOnly = false) => cp.execFileSync(process.execPath,
    [notifyPath, "--source=" + source, ...(activityOnly ? ["--activity-only"] : [])], {
      input: JSON.stringify({ hook_event_name: event, session_id: "private-session", prompt: "private-prompt", cwd: "private-path", ...extra }), timeout: 5000,
    });
  run("workbuddy", "UserPromptSubmit");
  run("codebuddy", "PreToolUse", { tool_name: "private-tool", tool_input: "private-arguments" });
  run("workbuddy", "Notification", { notification_type: "permission_prompt", message: "private-notification" });
  run("gemini", "BeforeAgent");
  run("gemini", "BeforeTool", { tool_name: "read_file", tool_input: { path: "private-file" } });
  assert.deepEqual(readAgentActivitySummary(trackerDir), {
    activeSessions: 3, latestTool: "Read", waitingSessions: 1,
    latestSource: "gemini", waitingSource: "workbuddy", completedSource: null,
  });
  run("gemini", "AfterAgent", { prompt_response: "private-reply" });
  run("codebuddy", "Stop", { last_assistant_message: "private-response" });
  run("workbuddy", "Stop");
  assert.equal(readAgentActivitySummary(trackerDir).activeSessions, 0);
  assert.ok(["gemini", "codebuddy", "workbuddy"].includes(readAgentActivitySummary(trackerDir).completedSource));
  run("codex", "UserPromptSubmit", {}, true);
  run("codex", "PermissionRequest", { tool_name: "apply_patch" }, true);
  assert.equal(readAgentActivitySummary(trackerDir).waitingSource, "codex");
  assert.equal(readAgentActivitySummary(trackerDir).latestTool, "Edit");
  run("codex", "Stop", { last_assistant_message: "private-response" }, true);
  assert.equal(readAgentActivitySummary(trackerDir).completedSource, "codex");
  cp.execFileSync(process.execPath, [notifyPath, "--source=opencode", "--activity-only", JSON.stringify({
    hook_event_name: "busy", session_id: "private-session",
  })], { timeout: 5000 });
  assert.equal(readAgentActivitySummary(trackerDir).latestSource, "opencode");
  cp.execFileSync(process.execPath, [notifyPath, "--source=opencode", "--activity-only", JSON.stringify({
    hook_event_name: "idle", session_id: "private-session",
  })], { timeout: 5000 });
  assert.equal(readAgentActivitySummary(trackerDir).activeSessions, 0);
  // Legacy Codex notify's completion JSON arrives as the last argv, not stdin.
  cp.execFileSync(process.execPath, [notifyPath, JSON.stringify({
    type: "agent-turn-complete", "thread-id": "legacy-private-thread", "last-assistant-message": "private-answer",
  })], { timeout: 5000 });
  assert.equal(readAgentActivitySummary(trackerDir).completedSource, "codex");
  assert.equal(readAgentActivitySummary(trackerDir, Date.now() + 31_000).completedSource, null);
  const stored = storedText(trackerDir);
  assert.ok(!stored.includes("private-"));
  assert.ok(!stored.includes("agent-turn-complete"));
  assert.ok(!fs.existsSync(path.join(trackerDir, "queue.jsonl")));
  assert.ok(!fs.existsSync(path.join(trackerDir, "agent-activity.json")));
});

test("unknown provider and ineligible future events cannot become a bubble", () => {
  const { summarizeAgentActivity } = require("../src/lib/agent-activity");
  const now = Date.now();
  const at = new Date(now).toISOString();
  const summary = summarizeAgentActivity({ sessions: {
    a: { source: "private-source", active: true, at },
    b: { source: "codex", active: true, at: new Date(now + 1000).toISOString() },
    c: { source: "workbuddy-ai", active: true, tool: "private-tool", at },
  } }, now);
  assert.equal(summary.activeSessions, 1);
  assert.equal(summary.latestSource, "workbuddy-ai");
  assert.equal(summary.latestTool, "tool");
  assert.ok(!JSON.stringify(summary).includes("private-"));
});

test("pet-only callbacks never write shared notify or debug diagnostics", (t) => {
  const trackerDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-activity-only-"));
  t.after(() => fs.rmSync(trackerDir, { recursive: true, force: true }));
  const notifyPath = path.join(trackerDir, "notify.cjs");
  fs.writeFileSync(notifyPath, buildNotifyHandler({ trackerDir }), "utf8");
  for (const [source, event] of [["gemini", "BeforeAgent"], ["gemini", "AfterAgent"], ["workbuddy", "Stop"]]) {
    cp.execFileSync(process.execPath, [notifyPath, "--source=" + source], {
      input: JSON.stringify({hook_event_name:event, session_id:"synthetic"}),
      env: {...process.env, TOKENTRACKER_NOTIFY_DEBUG:"1"}, timeout:5000
    });
  }
  assert.ok(fs.existsSync(path.join(trackerDir, "agent-activity.d")));
  assert.equal(storedEvents(trackerDir).length, 3);
  assert.ok(!fs.existsSync(path.join(trackerDir, "agent-activity.json")));
  assert.ok(!fs.existsSync(path.join(trackerDir, "notify.signal")));
  assert.ok(!fs.existsSync(path.join(trackerDir, "notify.debug.jsonl")));
  assert.ok(!fs.existsSync(path.join(trackerDir, "sync.throttle")));
});

test("future events stay hidden until their timestamp arrives and the cache does not pin them", (t) => {
  const trackerDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-activity-clock-"));
  t.after(() => fs.rmSync(trackerDir, { recursive: true, force: true }));
  const { recordAgentActivity, readAgentActivitySummary } = require("../src/lib/agent-activity");
  const base = Date.now();
  t.mock.method(Date, "now", () => base);
  recordAgentActivity(trackerDir, "gemini", "BeforeAgent", { session_id: "new" });
  assert.equal(readAgentActivitySummary(trackerDir, base - 1000).activeSessions, 0);
  assert.equal(readAgentActivitySummary(trackerDir, base).activeSessions, 1);
});
