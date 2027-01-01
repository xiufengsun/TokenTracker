const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const fssync = require("node:fs");
const { readJson, writeFileAtomic } = require("./fs");
const { resolveGrokAgentHostRoot } = require("./grok-agent-host");

const GROK_HOOK_FILENAME = "99-tokentracker-usage.json";

function resolveGrokHome(env = process.env, home = os.homedir()) {
  if (env.TOKENTRACKER_GROK_HOME && env.TOKENTRACKER_GROK_HOME.length > 0) {
    return env.TOKENTRACKER_GROK_HOME;
  }
  if (env.GROK_HOME && env.GROK_HOME.length > 0) {
    return env.GROK_HOME;
  }
  return path.join(home, ".grok");
}

function resolveGrokHooksDir(env = process.env, home = os.homedir()) {
  return path.join(resolveGrokHome(env, home), "hooks");
}

function resolveTrackerBinDir(trackerDir) {
  if (!trackerDir) throw new Error("trackerDir is required");
  return path.basename(trackerDir) === "tracker"
    ? path.join(path.dirname(trackerDir), "bin")
    : path.join(trackerDir, "bin");
}

function resolveLegacyTrackerBinDir(trackerDir) {
  if (!trackerDir) throw new Error("trackerDir is required");
  return path.join(trackerDir, "bin");
}

function buildGrokSessionEndHookJson(
  { notifyGrokHandlerPath },
  { platform = process.platform, execPath = process.execPath } = {},
) {
  const cmd = platform === "win32"
    ? `${windowsCommandQuote(execPath)} ${windowsCommandQuote(notifyGrokHandlerPath)}`
    : `/usr/bin/env node ${shellQuote(notifyGrokHandlerPath)}`;
  const entry = () => [{ hooks: [{ type: "command", command: cmd, timeout: 60 }] }];
  return { hooks: { Stop: entry(), SessionEnd: entry() } };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function windowsCommandQuote(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function buildGrokSessionEndHandler({ trackerDir, notifyPath }) {
  // Keep the old entry point for sessions that cached the SessionEnd command.
  // Both Grok layouts are scanned by sync. Never parse hook stdin (which may
  // include messages), or create a second usage estimate from session totals.
  const notify = notifyPath || path.join(resolveTrackerBinDir(trackerDir), "notify.cjs");
  return `#!/usr/bin/env node
'use strict';
const notify = ${JSON.stringify(notify)};
process.argv = [process.execPath, notify, '--source=grok'];
try { require(notify); } catch {} // A missing runtime must not block Stop.
`;
}

function managedGrokCommand(groups, handlerPath) {
  if (!Array.isArray(groups) || groups.length !== 1 || groups[0]?.hooks?.length !== 1) return false;
  const hook = groups[0].hooks[0];
  if (hook?.type !== "command") return false;
  const expected = buildGrokSessionEndHookJson({ notifyGrokHandlerPath: handlerPath });
  return hook.command === expected.hooks.SessionEnd[0].hooks[0].command ||
    hook.command === `/usr/bin/env node ${handlerPath}`;
}

async function probeGrokHookState({ home = os.homedir(), trackerDir, env = process.env, notifyPath } = {}) {
  const grokHome = resolveGrokHome(env, home);
  const grokHooksDir = resolveGrokHooksDir(env, home);
  const hookPath = path.join(grokHooksDir, GROK_HOOK_FILENAME);
  const binDir = resolveTrackerBinDir(trackerDir);
  const handlerPath = path.join(binDir, "grok-session-end-hook.cjs");
  const legacyHandlerPath = path.join(resolveLegacyTrackerBinDir(trackerDir), "grok-session-end-hook.cjs");

  const hookExists = fssync.existsSync(hookPath);
  const handlerExists = fssync.existsSync(handlerPath) || fssync.existsSync(legacyHandlerPath);
  const notifyExists = fssync.existsSync(notifyPath || path.join(binDir, "notify.cjs"));
  const config = hookExists ? await readJson(hookPath) : null;
  const hooks = config?.hooks;
  const stopConfigured = managedGrokCommand(hooks?.Stop, handlerPath);
  const sessionEndConfigured = managedGrokCommand(hooks?.SessionEnd, handlerPath);
  // A runtime refresh can upgrade our old SessionEnd-only file. Never
  // overwrite an unreadable file or replace someone else's hook commands.
  const managed = Boolean(hooks && Object.keys(config).length === 1 &&
    Object.keys(hooks).length > 0 && Object.entries(hooks).every(([event, groups]) =>
      (event === "SessionEnd" || event === "Stop") &&
      (managedGrokCommand(groups, handlerPath) || managedGrokCommand(groups, legacyHandlerPath))));
  const handlerCurrent = handlerExists &&
    (await fs.readFile(handlerPath, "utf8").catch(() => null)) ===
      buildGrokSessionEndHandler({ trackerDir, notifyPath });

  const sessionsDir = path.join(grokHome, "sessions");
  const agentHostSessionsDir = resolveGrokAgentHostRoot(grokHome);

  return {
    configured: stopConfigured && sessionEndConfigured && handlerCurrent && notifyExists,
    managed,
    stopConfigured,
    sessionEndConfigured,
    notifyExists,
    hookExists,
    handlerExists,
    grokHome,
    grokHooksDir,
    hookPath,
    handlerPath,
    legacyHandlerPath,
    hasGrokInstall: managed || fssync.existsSync(path.join(grokHome, "bin", "grok")) ||
      fssync.existsSync(sessionsDir) || fssync.existsSync(agentHostSessionsDir),
    sessionsDir,
    agentHostSessionsDir,
  };
}

async function upsertGrokHook(options = {}) {
  const state = await probeGrokHookState(options);
  if (state.configured) return { ...state, changed: false };
  if (state.hookExists && !state.managed) {
    return { ...state, changed: false, skippedReason: "external-hook" };
  }
  const hookJson = buildGrokSessionEndHookJson({ notifyGrokHandlerPath: state.handlerPath });
  await writeFileAtomic(state.handlerPath, buildGrokSessionEndHandler(options), { mode: 0o755 });
  await writeFileAtomic(state.hookPath, JSON.stringify(hookJson, null, 2) + "\n");
  return { ...await probeGrokHookState(options), changed: true };
}

async function removeGrokHook({ home = os.homedir(), trackerDir, env = process.env } = {}) {
  const { hookPath, handlerPath, legacyHandlerPath, hookExists, managed } =
    await probeGrokHookState({ home, trackerDir, env });
  if (hookExists && !managed) return { removed: false, hookPath, handlerPath, legacyHandlerPath };

  let removed = false;
  try {
    if (fssync.existsSync(hookPath)) {
      fssync.unlinkSync(hookPath);
      removed = true;
    }
  } catch {}
  try {
    if (fssync.existsSync(handlerPath)) {
      fssync.unlinkSync(handlerPath);
      removed = true;
    }
  } catch {}
  if (legacyHandlerPath !== handlerPath) {
    try {
      if (fssync.existsSync(legacyHandlerPath)) {
        fssync.unlinkSync(legacyHandlerPath);
        removed = true;
      }
    } catch {}
  }

  return { removed, hookPath, handlerPath, legacyHandlerPath };
}

module.exports = {
  resolveGrokHome,
  resolveGrokHooksDir,
  buildGrokSessionEndHookJson,
  upsertGrokHook,
  probeGrokHookState,
  removeGrokHook,
  GROK_HOOK_FILENAME,
  buildGrokSessionEndHandler,
};
