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

  runClaudeHook(notifyPath, { hook_event_name: "Stop", session_id: "a" });
  assert.equal(read().a.active, false);
  assert.equal(read().a.tool, undefined);
  assert.equal(read().b.active, true);
  assert.deepEqual(
    fs.readdirSync(trackerDir).filter((name) => name.endsWith(".tmp")),
    [],
  );
});
