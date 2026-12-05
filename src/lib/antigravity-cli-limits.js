"use strict";

const path = require("node:path");
const os = require("node:os");
const { runCommand, statBinaryInDirs } = require("./command-runner");
const { normalizeAntigravityQuota, readAntigravityStatusline } = require("./antigravity-statusline");

const UNAVAILABLE = { configured: false, limits_status: "unavailable" };

function parseUsageReport(stdout) {
  const result = JSON.parse(stdout);
  if (result?.status !== "SUCCESS" || result.command?.name !== "usage") return null;
  const groups = result.command.data?.groups;
  if (!Array.isArray(groups)) return null;
  const buckets = groups.flatMap((group) => Array.isArray(group?.buckets) ? group.buckets : []);
  return normalizeAntigravityQuota(
    Object.fromEntries(buckets.filter((bucket) => typeof bucket?.id === "string").map((bucket) => [bucket.id, bucket])),
    Date.now(),
  );
}

async function fetchAntigravityLimits({
  home = os.homedir(), trackerDir, env = process.env, platform = process.platform, commandRunner, signal, forceRefresh,
}) {
  const snapshot = readAntigravityStatusline({ home, trackerDir });
  if (snapshot && !snapshot.stale && !forceRefresh) return snapshot;

  // Check the official install directory since a desktop app can inherit an
  // older PATH. On Windows execute only the native binary, without cmd.exe.
  const installDir = platform === "win32"
    ? path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "agy", "bin")
    : path.join(home, ".local", "bin");
  const pathEntries = (env.PATH || env.Path || "").split(path.delimiter).filter(path.isAbsolute);
  const binary = statBinaryInDirs(platform === "win32" ? "agy.exe" : "agy", [
    installDir,
    ...pathEntries,
  ], platform);
  if (!binary) return snapshot ?? { configured: false, limits_status: "not_installed" };

  try {
    const options = {
      env, platform, signal, cwd: home, maxBuffer: 128 * 1024,
      killProcessGroup: true, windowsHide: true,
    };
    // Older CLIs can interpret a positional argument as a prompt. Confirm
    // that "usage" is a command before asking it to run.
    const help = await runCommand(commandRunner, binary, ["usage", "--help"], { ...options, timeout: 2000 });
    if (help?.status !== 0 || !/^Usage:\s+agy(?:\.exe)? usage\b/m.test(`${help.stdout}\n${help.stderr}`)) {
      return snapshot ?? UNAVAILABLE;
    }
    const result = await runCommand(commandRunner, binary, ["usage", "--json"], { ...options, timeout: 12_000 });
    const windows = result?.status === 0 ? parseUsageReport(result.stdout) : null;
    if (windows) return { configured: true, error: null, source: "official-cli", ...windows };
  } catch {
    // Older releases, signed-out sessions and invalid reports have no live quota.
  }
  return snapshot ?? UNAVAILABLE;
}

module.exports = { fetchAntigravityLimits };
