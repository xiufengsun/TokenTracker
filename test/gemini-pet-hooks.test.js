const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { upsertGeminiUsageHooks, removeGeminiUsageHooks, areGeminiUsageHooksConfigured, geminiActivityCommand, upsertGeminiHook } = require("../src/lib/gemini-config");

test("Gemini pet lifecycle install is idempotent and uninstall keeps foreign hooks", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-gemini-pet-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, "settings.json");
  const foreign = { hooks: [{ type: "command", name: "foreign", command: "echo foreign" }] };
  fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { BeforeAgent: [foreign] } }));
  const hookCommand = "node /test/notify.cjs --source=gemini";
  await upsertGeminiHook({ settingsPath, hookCommand });
  // A first-preview registration did not yet carry --activity-only.
  await upsertGeminiHook({settingsPath, hookCommand, event:"BeforeAgent", matcher:""});
  assert.equal(await areGeminiUsageHooksConfigured({settingsPath, hookCommand}), false);
  assert.equal((await upsertGeminiUsageHooks({ settingsPath, hookCommand })).changed, true);
  assert.equal((await upsertGeminiUsageHooks({ settingsPath, hookCommand })).changed, false);
  assert.equal(await areGeminiUsageHooksConfigured({settingsPath, hookCommand}), true);
  const installed = JSON.parse(fs.readFileSync(settingsPath));
  for (const event of ["SessionEnd", "BeforeAgent", "BeforeTool", "AfterTool", "AfterAgent"]) {
    assert.ok(installed.hooks[event].some((entry) => entry.hooks.some((hook) => hook.command === (event === "SessionEnd" ? hookCommand : geminiActivityCommand(hookCommand)))));
  }
  assert.equal((await removeGeminiUsageHooks({ settingsPath, hookCommand })).removed, true);
  const restored = JSON.parse(fs.readFileSync(settingsPath));
  assert.deepEqual(restored.hooks, { BeforeAgent: [foreign] });
});

test("Gemini activity flag stays inside the Windows PowerShell command", () => {
  assert.equal(geminiActivityCommand('powershell.exe -NoProfile -Command "& node notify.cjs --source=gemini"'),
    'powershell.exe -NoProfile -Command "& node notify.cjs --source=gemini --activity-only"');
});

test("same-name Gemini hooks are not overwritten, disabled, or removed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-gemini-ownership-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, "settings.json");
  const hookCommand = "node /test/notify.cjs --source=gemini";
  const foreign = { matcher: "custom", hooks: [{ type: "command", name: "tokentracker", command: "echo user-owned" }] };
  fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { BeforeAgent: [foreign], SessionEnd: [foreign] } }));
  await upsertGeminiUsageHooks({settingsPath, hookCommand});
  const config = JSON.parse(fs.readFileSync(settingsPath));
  for (const event of ["BeforeAgent", "SessionEnd"]) {
    assert.deepEqual(config.hooks[event][0], foreign);
    assert.notEqual(config.hooks[event][1].hooks[0].name, foreign.hooks[0].name);
  }
  assert.equal((await upsertGeminiUsageHooks({settingsPath, hookCommand})).changed, false);
  assert.equal(await areGeminiUsageHooksConfigured({settingsPath, hookCommand}), true);
  await removeGeminiUsageHooks({settingsPath, hookCommand});
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath)).hooks, { BeforeAgent: [foreign], SessionEnd: [foreign] });
});

test("Gemini install/uninstall rejects corrupt config instead of treating it as missing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-gemini-invalid-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const settingsPath = path.join(dir, "settings.json");
  const hookCommand = "node /test/notify.cjs --source=gemini";
  fs.writeFileSync(settingsPath, "{ broken");
  await assert.rejects(upsertGeminiUsageHooks({settingsPath, hookCommand}), /Cannot verify Gemini hooks/);
  await assert.rejects(removeGeminiUsageHooks({settingsPath, hookCommand}), /Cannot verify Gemini hooks/);
  assert.equal(fs.readFileSync(settingsPath, "utf8"), "{ broken");
});
