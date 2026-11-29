"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const { resolveTrackerPaths } = require("../lib/tracker-paths");
const {
  DEFAULT_UPSTREAM,
  readOllamaProxyConfig,
  resolveOllamaLedgerPath,
  writeOllamaProxyConfig,
} = require("../lib/ollama-proxy");

// macOS: Ollama.app reads OLLAMA_HOST from the launchd user environment. A
// LaunchAgent re-applies it at login because `launchctl setenv` is not persistent.
const LAUNCH_AGENT_LABEL = "cc.tokentracker.ollama-host";

function launchAgentPath(home = os.homedir()) {
  return path.join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
}

function buildLaunchAgentPlist(host) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    `  <array><string>/bin/launchctl</string><string>setenv</string><string>OLLAMA_HOST</string><string>${host}</string></array>`,
    "  <key>RunAtLoad</key><true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function run(cmd, args) {
  try {
    cp.execFileSync(cmd, args, { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch (_e) {
    return false;
  }
}

// Ollama.app's "Expose Ollama to the network" forces OLLAMA_HOST=0.0.0.0:11434,
// so the proxy takes that exposure over (listens on 0.0.0.0) and the app's flag
// is switched off while the proxy is enabled, then restored on disable.
function ollamaAppDbPath(home = os.homedir()) {
  return path.join(home, "Library", "Application Support", "Ollama", "db.sqlite");
}

function readOllamaExpose(dbPath = ollamaAppDbPath()) {
  if (!fs.existsSync(dbPath)) return false;
  try {
    return cp.execFileSync("/usr/bin/sqlite3", [dbPath, "select expose from settings"], { encoding: "utf8" }).trim() === "1";
  } catch (_e) {
    return false;
  }
}

function writeOllamaExpose(value, dbPath = ollamaAppDbPath()) {
  if (!fs.existsSync(dbPath)) return false;
  return run("/usr/bin/sqlite3", [dbPath, `update settings set expose=${value ? 1 : 0}`]);
}

function stopOllamaApp() {
  if (!run("/usr/bin/pgrep", ["-x", "Ollama"])) return false;
  const waitGone = () => {
    for (let i = 0; i < 20 && run("/usr/bin/pgrep", ["-x", "Ollama"]); i++) {
      cp.execFileSync("/bin/sleep", ["0.5"]);
    }
  };
  run("/usr/bin/osascript", ["-e", 'quit app "Ollama"']);
  waitGone();
  // AppleScript can be blocked (Automation permission): fall back to SIGTERM.
  if (run("/usr/bin/pgrep", ["-x", "Ollama"])) {
    run("/usr/bin/pkill", ["-TERM", "-x", "Ollama"]);
    waitGone();
  }
  return true;
}

async function cmdOllamaProxy(argv = []) {
  const [action = "status"] = argv;
  const { trackerDir } = await resolveTrackerPaths();
  const config = readOllamaProxyConfig(trackerDir);
  const upstreamHost = new URL(config.upstream || DEFAULT_UPSTREAM).host;
  const out = (line) => process.stdout.write(`${line}\n`);

  if (action === "status") {
    const ledger = resolveOllamaLedgerPath(trackerDir);
    const lines = fs.existsSync(ledger) ? fs.readFileSync(ledger, "utf8").split("\n").filter(Boolean).length : 0;
    out(`Ollama proxy: ${config.enabled ? "enabled" : "disabled"} (${config.listenHost}:11434 -> ${config.upstream})`);
    out(`Recorded responses: ${lines} (${ledger})`);
    if (config.enabled && process.platform === "darwin" && readOllamaExpose()) {
      out("Warning: \"Expose Ollama to the network\" was switched back on; run `ollama-proxy enable` again.");
    }
    return;
  }

  if (action !== "enable" && action !== "disable") {
    throw new Error(`Unknown ollama-proxy action: ${action} (use enable, disable or status)`);
  }

  const enable = action === "enable";
  if (process.platform !== "darwin") {
    writeOllamaProxyConfig(trackerDir, { ...config, enabled: enable });
    out(enable
      ? `Proxy enabled. Start Ollama with OLLAMA_HOST=${upstreamHost}, then restart TokenTracker.`
      : "Proxy disabled. Start Ollama without OLLAMA_HOST, then restart TokenTracker.");
    return;
  }

  const wasRunning = stopOllamaApp();
  let next = { ...config, enabled: enable };
  if (enable && readOllamaExpose()) {
    writeOllamaExpose(false);
    next = { ...next, listenHost: "0.0.0.0", restoreExpose: true };
  } else if (!enable && config.restoreExpose) {
    writeOllamaExpose(true);
    next = { ...next, listenHost: "127.0.0.1", restoreExpose: false };
  }
  writeOllamaProxyConfig(trackerDir, next);

  const agent = launchAgentPath();
  if (enable) {
    fs.mkdirSync(path.dirname(agent), { recursive: true });
    fs.writeFileSync(agent, buildLaunchAgentPlist(upstreamHost), "utf8");
    run("/bin/launchctl", ["setenv", "OLLAMA_HOST", upstreamHost]);
  } else {
    fs.rmSync(agent, { force: true });
    run("/bin/launchctl", ["unsetenv", "OLLAMA_HOST"]);
  }
  const restarted = wasRunning && run("/usr/bin/open", ["-a", "Ollama"]);
  out(enable
    ? `Proxy enabled: Ollama moves to ${upstreamHost}, TokenTracker listens on ${next.listenHost}:11434.`
    : `Proxy disabled: Ollama is back on ${config.restoreExpose ? "0.0.0.0" : "127.0.0.1"}:11434.`);
  out(restarted ? "Ollama app restarted." : "Restart Ollama for the change to apply.");
  out("Restart TokenTracker (or `tracker serve`) so the proxy starts or stops.");
}

module.exports = { cmdOllamaProxy, buildLaunchAgentPlist };
