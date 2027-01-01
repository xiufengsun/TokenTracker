const assert = require("node:assert/strict");
const cp = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const { test } = require("node:test");
const { buildNotifyHandler } = require("../src/commands/init");

const {
  GROK_HOOK_FILENAME,
  buildGrokSessionEndHookJson,
  probeGrokHookState,
  removeGrokHook,
  resolveGrokHome,
  upsertGrokHook,
} = require("../src/lib/grok-hook");

test("resolveGrokHome prefers TokenTracker-prefixed override", () => {
  assert.equal(
    resolveGrokHome({
      TOKENTRACKER_GROK_HOME: "/tmp/tokentracker-grok",
      GROK_HOME: "/tmp/legacy-grok",
    }),
    "/tmp/tokentracker-grok",
  );
  assert.equal(resolveGrokHome({ GROK_HOME: "/tmp/legacy-grok" }), "/tmp/legacy-grok");
});

test("Grok Stop and SessionEnd only wake a local, Grok-scoped sync", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-handler-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const trackerDir = path.join(tmp, ".tokentracker", "tracker");
  const binDir = path.join(tmp, ".tokentracker", "bin");
  const grokHome = path.join(tmp, ".grok");
  const notifyPath = path.join(binDir, "notify.cjs");
  const runtime = path.join(trackerDir, "app", "bin", "tracker.js");
  await fs.mkdir(path.dirname(runtime), { recursive: true });
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(runtime, "");
  await fs.writeFile(notifyPath, buildNotifyHandler({ trackerDir }));
  const { handlerPath } = await upsertGrokHook({ home: tmp, trackerDir, env: {} });

  // Exercise both generated scripts, but intercept detached spawns and verify
  // no reads of hook payloads, Grok session files or Codex's saved command.
  const guard = path.join(tmp, "guard.cjs");
  await fs.writeFile(guard, `const fs = require('node:fs');
const trace = { reads: [], spawns: [] };
for (const name of ['readFileSync', 'createReadStream']) {
  const original = fs[name];
  fs[name] = function(file, ...args) {
    if (file === 0 || String(file).startsWith(process.env.GROK_HOME) || String(file).endsWith('codex_notify_original.json')) {
      trace.reads.push(file);
      throw new Error('unexpected read');
    }
    return original(file, ...args);
  };
}
require('node:child_process').spawn = (command, args, opts) => {
  trace.spawns.push([command, args, opts.stdio, opts.detached]);
  return { unref() {} };
};
process.on('exit', () => process.stdout.write(JSON.stringify(trace)));
`);
  async function invoke(event, session = {}, throttled = false) {
    const throttlePath = path.join(trackerDir, "sync.throttle");
    if (throttled) await fs.writeFile(throttlePath, String(Date.now()));
    else await fs.rm(throttlePath, { force: true });
    const result = cp.spawnSync(process.execPath, ["-r", guard, handlerPath, "--source=claude"], {
      cwd: tmp,
      env: {
        HOME: tmp, USERPROFILE: tmp, GROK_HOME: grokHome, GROK_HOOK_EVENT: event, ...session,
      },
      input: '{"hook_event_name":"Stop","last_assistant_message":"sensitive"}',
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  }

  const expected = {
    reads: [],
    spawns: [[process.execPath, [runtime, "sync", "--auto", "--from-notify", "--source", "grok"], "ignore", true]],
  };
  // Stop may fire before usage.json is created, and a hook need not receive an id.
  assert.deepEqual(await invoke("stop"), expected);
  const legacy = path.join(grokHome, "sessions", encodeURIComponent(tmp), "same-id");
  const host = path.join(grokHome, "agent-host", "sessions", "same-id");
  await fs.mkdir(legacy, { recursive: true });
  await fs.mkdir(host, { recursive: true });
  await fs.writeFile(path.join(legacy, "signals.json"), '{"contextTokensUsed":500}');
  await fs.writeFile(path.join(host, "usage.json"), '{"session":{"totalTokens":1200}}');
  const session = { GROK_SESSION_ID: "same-id", GROK_WORKSPACE_ROOT: tmp };
  assert.deepEqual(await invoke("session_end", session), expected);
  assert.deepEqual(await invoke("stop", session, true), { reads: [], spawns: [] });
  assert.ok(Number.isFinite(Date.parse(await fs.readFile(path.join(trackerDir, "notify.signal"), "utf8"))));
  await assert.rejects(fs.stat(path.join(trackerDir, "grok-last-session.json")), /ENOENT/);
  await assert.rejects(fs.stat(path.join(trackerDir, "grok-session-end.trigger")), /ENOENT/);

  // An incomplete installation must never fall back to executing npx from the workspace.
  await fs.rm(runtime);
  assert.deepEqual(await invoke("stop", session), { reads: [], spawns: [] });
  await fs.rm(notifyPath);
  assert.deepEqual(await invoke("session_end", session), { reads: [], spawns: [] });
});

test("buildGrokSessionEndHookJson quotes handler paths for shell command", () => {
  const hookJson = buildGrokSessionEndHookJson({
    notifyGrokHandlerPath: "/tmp/Token Tracker's/bin/grok-session-end-hook.cjs",
  }, { platform: "linux" });

  assert.equal(
    hookJson.hooks.SessionEnd[0].hooks[0].command,
    "/usr/bin/env node '/tmp/Token Tracker'\\''s/bin/grok-session-end-hook.cjs'",
  );
  assert.deepEqual(hookJson.hooks.Stop, hookJson.hooks.SessionEnd);
});

test("buildGrokSessionEndHookJson uses the Node executable on Windows", () => {
  const hookJson = buildGrokSessionEndHookJson(
    {
      notifyGrokHandlerPath: "C:\\Users\\Ricky\\Token Tracker\\grok-session-end-hook.cjs",
    },
    {
      platform: "win32",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
    },
  );

  const command = hookJson.hooks.SessionEnd[0].hooks[0].command;
  assert.equal(
    command,
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Ricky\\Token Tracker\\grok-session-end-hook.cjs"',
  );
  assert.ok(!command.includes("/usr/bin/env"));
});

test("upsertGrokHook writes handler to canonical tokentracker bin dir and detects 2.x-only install", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-hook-"));
  try {
    const trackerDir = path.join(tmp, ".tokentracker", "tracker");
    const grokHome = path.join(tmp, ".grok");

    assert.equal((await probeGrokHookState({ home: tmp, trackerDir, env: { GROK_HOME: grokHome } })).hasGrokInstall, false);
    await fs.mkdir(path.join(grokHome, "agent-host", "sessions", "sess-1"), { recursive: true });
    assert.equal((await probeGrokHookState({ home: tmp, trackerDir, env: { GROK_HOME: grokHome } })).hasGrokInstall, true);

    const result = await upsertGrokHook({
      home: tmp,
      trackerDir,
      env: { GROK_HOME: grokHome },
    });

    const hookPath = path.join(grokHome, "hooks", GROK_HOOK_FILENAME);
    const handlerPath = path.join(tmp, ".tokentracker", "bin", "grok-session-end-hook.cjs");
    const legacyHandlerPath = path.join(trackerDir, "bin", "grok-session-end-hook.cjs");

    assert.equal(result.hookPath, hookPath);
    assert.equal(result.handlerPath, handlerPath);
    const hookJson = JSON.parse(await fs.readFile(hookPath, "utf8"));
    assert.ok(hookJson.hooks.SessionEnd[0].hooks[0].command.includes(handlerPath));
    assert.deepEqual(hookJson.hooks.Stop, hookJson.hooks.SessionEnd);
    await fs.stat(handlerPath);
    await assert.rejects(fs.stat(legacyHandlerPath), /ENOENT/);

    assert.equal(result.configured, false, "the shared notify script is missing");
    await fs.writeFile(path.join(path.dirname(handlerPath), "notify.cjs"), "");
    const state = await probeGrokHookState({
      home: tmp,
      trackerDir,
      env: { GROK_HOME: grokHome },
    });
    assert.equal(state.configured, true);
    assert.equal(state.handlerExists, true);
    assert.equal((await upsertGrokHook({ home: tmp, trackerDir, env: {} })).changed, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Grok hook repair leaves foreign commands and malformed configs untouched", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-foreign-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const options = { home, trackerDir: path.join(home, ".tokentracker", "tracker"), env: {} };
  const { hookPath, handlerPath } = await probeGrokHookState(options);
  await fs.mkdir(path.dirname(hookPath), { recursive: true });
  const config = buildGrokSessionEndHookJson({ notifyGrokHandlerPath: handlerPath });
  config.hooks.SessionEnd[0].hooks.push({ type: "command", command: "echo other" });
  for (const content of [JSON.stringify(config), "{"]) {
    await fs.writeFile(hookPath, content);
    assert.equal((await upsertGrokHook(options)).skippedReason, "external-hook");
    assert.equal((await removeGrokHook(options)).removed, false);
    assert.equal(await fs.readFile(hookPath, "utf8"), content);
    await assert.rejects(fs.stat(handlerPath), /ENOENT/);
  }
});
