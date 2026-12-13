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
  const read = () => JSON.parse(fs.readFileSync(activityPath, "utf8")).sessions;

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
  assert.deepEqual(summary, { activeSessions: 2, latestTool: "Bash", waitingSessions: 1 });
  assert.deepEqual(summarizeAgentActivity(null, now), { activeSessions: 0, latestTool: null, waitingSessions: 0 });
});
