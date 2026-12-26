const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const cp = require("node:child_process");
const { test } = require("node:test");
const { buildNotifyHandler } = require("../src/commands/init");

function runClaudeHook(notifyPath, payload) {
  cp.execFileSync(process.execPath, [notifyPath, "--source=claude"], {
    input: JSON.stringify(payload),
    timeout: 30_000,
    windowsHide: true,
  });
}

test("Claude hooks mark sessions active on prompt submit and idle on Stop, without storing prompts", (t) => {
  const trackerDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-agent-activity-"));
  t.after(() => fs.rmSync(trackerDir, { recursive: true, force: true }));
  const notifyPath = path.join(trackerDir, "notify.cjs");
  fs.writeFileSync(notifyPath, buildNotifyHandler({ trackerDir }), "utf8");
  // Fresh throttle so the Stop hook does not spawn a real sync.
  fs.writeFileSync(path.join(trackerDir, "sync.throttle"), String(Date.now() + 60_000), "utf8");
  const activityPath = path.join(trackerDir, "agent-activity.json");
  const read = () => {
    const sessions = JSON.parse(fs.readFileSync(activityPath, "utf8")).sessions;
    const key = (id) => "claude:" + require("node:crypto").createHash("sha256").update(id).digest("hex");
    return { a: sessions[key("a")], b: sessions[key("b")] };
  };

  runClaudeHook(notifyPath, { hook_event_name: "UserPromptSubmit", session_id: "a", prompt: "secret prompt" });
  runClaudeHook(notifyPath, { hook_event_name: "UserPromptSubmit", session_id: "b", prompt: "secret prompt" });
  assert.equal(read().a.active, true);
  assert.equal(read().b.active, true);
  assert.equal(read().a.source, "claude");
  assert.ok(!fs.readFileSync(activityPath, "utf8").includes("secret"));

  runClaudeHook(notifyPath, {
    hook_event_name: "PreToolUse",
    session_id: "b",
    tool_name: "Bash",
    tool_input: { command: "cat secret.txt" },
  });
  assert.equal(read().b.tool, "Bash");
  runClaudeHook(notifyPath, { hook_event_name: "PreToolUse", session_id: "b", tool_name: "mcp__private-server__x" });
  assert.equal(read().b.tool, "mcp");
  assert.ok(!fs.readFileSync(activityPath, "utf8").includes("secret"));
  assert.ok(!fs.readFileSync(activityPath, "utf8").includes("private-server"));

  runClaudeHook(notifyPath, { hook_event_name: "PreToolUse", session_id: "b", tool_name: "Bash" });
  runClaudeHook(notifyPath, {
    hook_event_name: "Notification",
    session_id: "b",
    notification_type: "permission_prompt",
    message: "Claude needs your permission to use Bash",
  });
  assert.equal(read().b.waiting, true, "permission prompt waits on the user");
  assert.equal(read().b.tool, "Bash");
  runClaudeHook(notifyPath, { hook_event_name: "PostToolUse", session_id: "b", tool_name: "Bash" });
  assert.equal(read().b.waiting, undefined, "answered: back to work");
  assert.equal(read().b.active, true);
  runClaudeHook(notifyPath, { hook_event_name: "PreToolUse", session_id: "b", tool_name: "AskUserQuestion" });
  assert.equal(read().b.waiting, true, "a question waits on the user");
  assert.ok(!fs.readFileSync(activityPath, "utf8").includes("permission to use"));

  runClaudeHook(notifyPath, { hook_event_name: "Stop", session_id: "a" });
  runClaudeHook(notifyPath, { hook_event_name: "Notification", session_id: "a", notification_type: "idle_prompt" });
  assert.equal(read().a.waiting, undefined, "the idle reminder after a turn is not a question");
  assert.equal(read().a.active, false);
  assert.equal(read().a.tool, undefined);
  assert.equal(read().b.active, true);
  assert.deepEqual(
    fs.readdirSync(trackerDir).filter((name) => name.endsWith(".tmp")),
    [],
  );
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
  run("codex", "UserPromptSubmit", {}, true);
  run("codex", "PermissionRequest", { tool_name: "apply_patch" }, true);
  assert.equal(readAgentActivitySummary(trackerDir).waitingSource, "codex");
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
  const stored = fs.readFileSync(path.join(trackerDir, "agent-activity.json"), "utf8");
  assert.ok(!stored.includes("private-"));
  assert.ok(!fs.existsSync(path.join(trackerDir, "queue.jsonl")));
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
  assert.ok(fs.existsSync(path.join(trackerDir, "agent-activity.json")));
  assert.ok(!fs.existsSync(path.join(trackerDir, "notify.signal")));
  assert.ok(!fs.existsSync(path.join(trackerDir, "notify.debug.jsonl")));
  assert.ok(!fs.existsSync(path.join(trackerDir, "sync.throttle")));
});

test("event that was committed while waiting for the lock is not pruned as future", (t) => {
  const trackerDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-activity-clock-"));
  t.after(() => fs.rmSync(trackerDir, { recursive: true, force: true }));
  const { recordAgentActivity, readAgentActivitySummary } = require("../src/lib/agent-activity");
  const base = Date.now();
  let now = base;
  const origOpen = fs.openSync;
  t.mock.method(Date, "now", () => now);
  t.mock.method(fs, "openSync", (...args) => {
    const result = origOpen(...args);
    if (String(args[0]).endsWith(".lock")) now += 20;
    return result;
  });
  fs.writeFileSync(path.join(trackerDir, "agent-activity.json"), JSON.stringify({
    sessions: { prior: {source:"claude",active:true,at:new Date(base+10).toISOString()} }
  }));
  recordAgentActivity(trackerDir, "gemini", "BeforeAgent", {session_id:"new"});
  assert.equal(readAgentActivitySummary(trackerDir).activeSessions, 2);
});
