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
    out(`Ollama proxy: ${config.enabled ? "enabled" : "disabled"} (:11434 -> Ollama on ${config.upstream}, or *:11434 when exposed)`);
    out(`Recorded responses: ${lines} (${ledger})`);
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
  writeOllamaProxyConfig(trackerDir, { ...config, enabled: enable });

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
    ? `Proxy enabled: TokenTracker listens on :11434 (Ollama on ${upstreamHost}, or kept on *:11434 when exposed to the network).`
    : "Proxy disabled: Ollama is back on :11434.");
  out(restarted ? "Ollama app restarted." : "Restart Ollama for the change to apply.");
  out("Restart TokenTracker (or `tracker serve`) so the proxy starts or stops.");
}

module.exports = { cmdOllamaProxy, buildLaunchAgentPlist };
