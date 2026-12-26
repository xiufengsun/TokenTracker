const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { upsertGeminiUsageHooks, removeGeminiUsageHooks } = require("../src/lib/gemini-config");

test("Gemini pet lifecycle install is idempotent and uninstall keeps foreign hooks", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-gemini-pet-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, "settings.json");
  const foreign = { hooks: [{ type: "command", name: "foreign", command: "echo foreign" }] };
  fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { BeforeAgent: [foreign] } }));
  const hookCommand = "node /test/notify.cjs --source=gemini";
  assert.equal((await upsertGeminiUsageHooks({ settingsPath, hookCommand })).changed, true);
  assert.equal((await upsertGeminiUsageHooks({ settingsPath, hookCommand })).changed, false);
  const installed = JSON.parse(fs.readFileSync(settingsPath));
  for (const event of ["SessionEnd", "BeforeAgent", "BeforeTool", "AfterTool", "AfterAgent"]) {
    assert.ok(installed.hooks[event].some((entry) => entry.hooks.some((hook) => hook.command === hookCommand)));
  }
  assert.equal((await removeGeminiUsageHooks({ settingsPath, hookCommand })).removed, true);
  const restored = JSON.parse(fs.readFileSync(settingsPath));
  assert.deepEqual(restored.hooks, { BeforeAgent: [foreign] });
});
