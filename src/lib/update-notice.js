const path = require("node:path");

const pkg = require("../../package.json");
const { readJson, writeJson } = require("./fs");
const { isTelemetryDisabled, resolveShell } = require("./telemetry");

const LATEST_URL = "https://registry.npmjs.org/tokentracker-cli/latest";
const STATE_FILE = "update-check.json";
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(value || ""));
  return match && match.slice(1).map(Number);
}

function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  const i = a.findIndex((n, index) => n !== b[index]);
  return i >= 0 && a[i] > b[i];
}

// A bare `npx tokentracker-cli` keeps running the copy already in the npx
// cache, so the suggested command has to name @latest.
function updateCommand(dir = __dirname) {
  const normalized = dir.replace(/\\/g, "/");
  if (normalized.includes("/Cellar/")) return "brew upgrade tokentracker";
  if (normalized.includes("/_npx/")) return "npx tokentracker-cli@latest";
  return "npm install -g tokentracker-cli@latest";
}

/**
 * Newer published version for command line users, or null. Desktop apps have
 * their own updater. One anonymous GET a day, silent on every failure.
 */
async function findUpdate({ trackerDir, fetchImpl = fetch, nowMs = Date.now(), env = process.env,
  version = pkg.version, timeoutMs = 3000 } = {}) {
  try {
    if (!trackerDir || resolveShell(env) !== "cli") return null;
    if (env.CI || env.NODE_TEST_CONTEXT !== undefined) return null;
    const config = (await readJson(path.join(trackerDir, "config.json"))) || {};
    if (isTelemetryDisabled({ env, config })) return null;

    const statePath = path.join(trackerDir, STATE_FILE);
    const state = (await readJson(statePath)) || {};
    const age = nowMs - Number(state.checkedAt);
    let latest = state.latest;
    if (!(age >= 0 && age < CHECK_INTERVAL_MS)) {
      const response = await fetchImpl(LATEST_URL, { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) latest = (await response.json()).version;
      await writeJson(statePath, { checkedAt: nowMs, latest });
    }
    return isNewer(latest, version) ? latest : null;
  } catch {
    return null;
  }
}

async function printUpdateNotice({ write = (text) => process.stdout.write(text), version = pkg.version, ...options } = {}) {
  const latest = await findUpdate({ version, ...options });
  if (latest) write(`\n  Update available: ${version} -> ${latest}\n  Run: ${updateCommand()}\n\n`);
}

module.exports = { LATEST_URL, STATE_FILE, findUpdate, isNewer, printUpdateNotice, updateCommand };
