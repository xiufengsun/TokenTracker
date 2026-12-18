"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const {
  runCommand,
  commonGlobalBinDirectories,
  isExecutableFile,
  statBinaryInDirs,
  resolvedCliEnvironment,
} = require("./command-runner");
const { createLimitsCache, parseTimeMs } = require("./limits-cache");
const { clearAntigravityStatusline, normalizeAntigravityQuota, readAntigravityStatusline } = require("./antigravity-statusline");

const WINDOW_KEYS = [
  "primary_window",
  "secondary_window",
  "tertiary_window",
  "quaternary_window",
];

// Dedicated cache file for `official-cli` reads (separate from the legacy
// OAuth `usage-limits-cache.json` and from `antigravity-statusline-quota.json`).
const CLI_CACHE_FILE = "antigravity-cli-quota.json";
const CLI_CACHE_MAX_AGE_MS = 30 * 60 * 1000;

// Mirrors DEFAULT_PROVIDER_TIMEOUT_MS in usage-limits.js; kept local to avoid
// a circular require. Reserves a 1.5s kill-escalation guard so SIGTERM->SIGKILL
// settles inside the outer provider budget and disk-cache fallbacks can run.
const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;
const PROVIDER_BUDGET_GUARD_MS = 1_500;
const HELP_WAIT_MS = 8_000;
const COLD_HELP_TIMEOUT_MS = 25_000;
const DEFAULT_JSON_TIMEOUT_MS = 12_000;

// Capability probe (`agy usage --help`) cache keyed by binary file fingerprint.
// Unsupported entries expire after a bounded TTL and can be bypassed with
// `forceRefresh` so wrapper/shim upgrades are never locked out permanently.
const CAPABILITY_UNSUPPORTED_TTL_MS = 15 * 60 * 1000;
const CAPABILITY_CACHE_MAX_ENTRIES = 32;

const CLOCK_SKEW_TOLERANCE_MS = 60_000;

const capabilityCache = new Map();
const pendingHelp = new Map();

// Persist ONLY normalized quota windows + cached_at — never email, response
// text, paths, or stderr.
const cliLimitsCache = createLimitsCache({
  file: CLI_CACHE_FILE,
  key: null,
  dirOverride: "trackerDir",
  windowKeys: WINDOW_KEYS,
  maxAgeMs: CLI_CACHE_MAX_AGE_MS,
  stale: true,
  cachedFlag: true,
  source: { const: "official-cli" },
});

function unavailableResult() {
  return { configured: false, limits_status: "unavailable" };
}

function notInstalledResult() {
  return { configured: false, limits_status: "not_installed" };
}

function isAbsoluteForPlatform(entry, platform) {
  if (typeof entry !== "string" || !entry) return false;
  return platform === "win32" ? path.win32.isAbsolute(entry) : path.posix.isAbsolute(entry);
}

function getEnvValue(env, key, platform) {
  if (!env || typeof env !== "object") return "";
  if (typeof env[key] === "string" && env[key].trim()) return env[key];
  if (platform !== "win32") return typeof env[key] === "string" ? env[key] : "";
  const lower = key.toLowerCase();
  const match = Object.keys(env).find(
    (k) => k.toLowerCase() === lower && typeof env[k] === "string" && env[k].trim(),
  );
  return match ? env[match] : "";
}

function stripWindowsQuotes(value, platform) {
  if (platform === "win32" && value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).trim();
  }
  return value;
}

function parsePathDirs(env, platform) {
  const rawPath = getEnvValue(env, "PATH", platform);
  if (!rawPath) return [];
  const delimiter = platform === "win32" ? ";" : ":";
  return rawPath
    .split(delimiter)
    .map((entry) => stripWindowsQuotes(entry.trim(), platform))
    .filter((entry) => isAbsoluteForPlatform(entry, platform));
}

function validateExplicitOverride(env, platform) {
  const raw = getEnvValue(env, "TOKENTRACKER_ANTIGRAVITY_CLI_PATH", platform).trim();
  if (!raw) return null;
  const candidate = stripWindowsQuotes(raw, platform);
  const validWinExt = platform !== "win32" || /\.exe$/i.test(candidate);
  if (!isAbsoluteForPlatform(candidate, platform) || !validWinExt || !isExecutableFile(candidate, platform)) {
    return { kind: "override_invalid", binary: null };
  }
  return { kind: "found", binary: candidate };
}

// Discovery precedence:
//  1. env.TOKENTRACKER_ANTIGRAVITY_CLI_PATH (fail-closed if invalid)
//  2. env.PATH (case-insensitive on Windows)
//  3. official install dir (~/.local/bin or %LOCALAPPDATA%\agy\bin)
//  4. globalBinDirs (when passed as an array) else commonGlobalBinDirectories()
function resolveAntigravityBinary({ home = os.homedir(), env = process.env, platform = process.platform, globalBinDirs } = {}) {
  const override = validateExplicitOverride(env, platform);
  if (override) return override;

  const pathEntries = parsePathDirs(env, platform);
  const localAppData = getEnvValue(env, "LOCALAPPDATA", platform).trim() || path.join(home, "AppData", "Local");
  const installDir = platform === "win32"
    ? path.join(localAppData, "agy", "bin")
    : path.join(home, ".local", "bin");
  const fallbackDirs = Array.isArray(globalBinDirs)
    ? globalBinDirs
    : commonGlobalBinDirectories({ home, platform });

  const searchDirs = [...new Set([...pathEntries, installDir, ...fallbackDirs].filter(Boolean))];
  const binary = statBinaryInDirs(
    platform === "win32" ? "agy.exe" : "agy",
    searchDirs,
    platform,
    { allowCmdShim: false },
  );
  if (!binary) return { kind: "not_installed", binary: null };
  return { kind: "found", binary };
}

function binaryFingerprint(binaryPath) {
  if (typeof binaryPath !== "string" || !binaryPath) return null;
  try {
    let resolved = binaryPath;
    try {
      resolved = fs.realpathSync(binaryPath);
    } catch (_error) {}
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;
    return `${resolved}|${stat.mtimeMs}|${stat.ctimeMs}|${stat.size}|${stat.ino}`;
  } catch (_error) {
    return null;
  }
}

function readCapabilityCache(fingerprint, { nowMs, forceRefresh }) {
  if (!fingerprint) return null;
  const entry = capabilityCache.get(fingerprint);
  if (!entry) return null;
  if (entry.supported === true) return "supported";
  if (forceRefresh) return null;
  if (entry.cachedAtMs > nowMs + CLOCK_SKEW_TOLERANCE_MS || nowMs - entry.cachedAtMs > CAPABILITY_UNSUPPORTED_TTL_MS) {
    capabilityCache.delete(fingerprint);
    return null;
  }
  return "unsupported";
}

function writeCapabilityCache(fingerprint, supported, nowMs) {
  if (!fingerprint) return;
  if (!capabilityCache.has(fingerprint) && capabilityCache.size >= CAPABILITY_CACHE_MAX_ENTRIES) {
    const oldestKey = capabilityCache.keys().next().value;
    if (oldestKey !== undefined) capabilityCache.delete(oldestKey);
  }
  capabilityCache.set(fingerprint, { supported: Boolean(supported), cachedAtMs: nowMs });
}

function isExplicitUnsupportedCommandOutput(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return /(?:unknown|unrecognized|invalid|unexpected)\s+(?:sub)?command\b|(?:unknown|unrecognized)\s+(?:flag|option)\b|\bno such (?:sub)?command\b|^Usage:\s+agy(?:\.exe)?(?:\s+\[(?:flags|options)\])?\s*$/im.test(
    text,
  );
}

function isNotSignedInOutput(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return /\bnot (?:logged|signed) in\b|\blogin required\b|\bsign in\b|\bunauthenticated\b|\bunauthorized\b|\bno active account\b|\bauthentication required\b|\bcredentials? (?:missing|expired|invalid)\b/i.test(
    text,
  );
}

function classifyHelpResult(help) {
  if (help?.error || help?.status == null) return null;
  const combined = `${help.stdout || ""}\n${help.stderr || ""}`;
  if (help.status === 0 && /^Usage:\s+agy(?:\.exe)? usage\b/m.test(combined)) return true;
  if (help.status === 0 && /\b(?:usage|commands?|flags?|options?)\b/i.test(combined)) return false;
  if (isExplicitUnsupportedCommandOutput(combined)) return false;
  return null;
}

// First launch on macOS can spend ~20s verifying the binary. Let only the
// capability check finish in the background. The caller stops waiting after
// 8s and no late completion can start a quota query or write quota data.
async function probeUsage(commandRunner, binary, fingerprint, options, timeout, now) {
  if (!fingerprint || options.platform !== "darwin" || timeout < HELP_WAIT_MS) {
    const help = await runCommand(commandRunner, binary, ["usage", "--help"], { ...options, timeout });
    const supported = classifyHelpResult(help);
    if (supported !== null && !options.signal?.aborted) writeCapabilityCache(fingerprint, supported, now());
    return supported;
  }

  let probe = pendingHelp.get(fingerprint);
  if (!probe) {
    const controller = new AbortController();
    const result = runCommand(commandRunner, binary, ["usage", "--help"], {
      ...options, signal: controller.signal, timeout: COLD_HELP_TIMEOUT_MS,
    }).then(classifyHelpResult, () => null).then((supported) => {
      if (controller.signal.aborted) return null;
      pendingHelp.delete(fingerprint);
      if (supported !== null) writeCapabilityCache(fingerprint, supported, now());
      return supported;
    });
    probe = { controller, result };
    pendingHelp.set(fingerprint, probe);
  }
  let timer;
  try {
    return await Promise.race([
      probe.result,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeout); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function resetAntigravityCliCache() {
  for (const probe of pendingHelp.values()) probe.controller.abort();
  pendingHelp.clear();
  capabilityCache.clear();
}

function readAntigravityCliCache({ home, trackerDir, nowMs } = {}) {
  return cliLimitsCache.read({ home, trackerDir, nowMs });
}

function latestSnapshot(options) {
  const snapshot = readAntigravityStatusline(options);
  const cli = readAntigravityCliCache(options);
  if (!snapshot || !cli) return snapshot ?? cli;
  return parseTimeMs(cli.cached_at) > parseTimeMs(snapshot.cached_at) ? cli : snapshot;
}

function readAntigravityFallback(options) {
  const latest = latestSnapshot(options);
  return latest && { ...latest, stale: true };
}

function antigravityCliCacheExpiresAt(snapshot) {
  if (snapshot?.source !== "official-cli" || snapshot?.cached !== true) return Infinity;
  const capturedAt = parseTimeMs(snapshot.cached_at);
  const resets = WINDOW_KEYS.map((key) => parseTimeMs(snapshot[key]?.reset_at) ?? Infinity);
  return Math.min(capturedAt === null ? Infinity : capturedAt + CLI_CACHE_MAX_AGE_MS, ...resets);
}

function extractUsageWindows(result, nowMs = Date.now()) {
  if (result?.status !== "SUCCESS" || result.command?.name !== "usage") return null;
  const groups = result.command.data?.groups;
  if (!Array.isArray(groups)) return null;
  const buckets = groups.flatMap((group) => (Array.isArray(group?.buckets) ? group.buckets : []));
  return normalizeAntigravityQuota(
    Object.fromEntries(buckets.filter((bucket) => typeof bucket?.id === "string").map((bucket) => [bucket.id, bucket])),
    nowMs,
  );
}

function parseUsageReport(stdout, nowMs = Date.now()) {
  return extractUsageWindows(JSON.parse(stdout), nowMs);
}

async function fetchAntigravityLimits({
  home = os.homedir(),
  trackerDir,
  env = process.env,
  platform = process.platform,
  commandRunner,
  signal,
  forceRefresh = false,
  globalBinDirs,
  providerTimeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  nowMs,
  isCurrentGeneration = () => true,
  onObservation = () => {},
} = {}) {
  const location = { home, trackerDir };
  const now = () => Number.isFinite(nowMs) ? nowMs : Date.now();
  const current = () => !signal?.aborted && isCurrentGeneration();
  if (!current()) return unavailableResult();

  // Only a current statusLine can replace a live read. In particular, the
  // CLI disk cache is never an additional polling interval.
  const start = now();
  if (!forceRefresh) {
    const latest = latestSnapshot({ ...location, nowMs: start });
    if (latest && !latest.stale) return latest;
  }
  const fallback = () => current()
    ? readAntigravityFallback({ ...location, nowMs: now() }) ?? unavailableResult()
    : unavailableResult();
  const noCli = (result) => {
    cliLimitsCache.clear(location);
    // Older CLI installations can still publish valid statusLine snapshots.
    return readAntigravityStatusline({ ...location, nowMs: now() }) ?? result;
  };
  const invalidateQuota = () => {
    cliLimitsCache.clear(location);
    clearAntigravityStatusline(location);
    onObservation({ cleared: true });
    return unavailableResult();
  };

  const { kind, binary } = resolveAntigravityBinary({ home, env, platform, globalBinDirs });
  if (kind === "override_invalid") return fallback();
  if (!binary) return noCli(notInstalledResult());

  const fingerprint = binaryFingerprint(binary);
  const capability = readCapabilityCache(fingerprint, { nowMs: start, forceRefresh });
  if (capability === "unsupported") return noCli(unavailableResult());

  const deadline = Number.isFinite(providerTimeoutMs) && providerTimeoutMs > 0
    ? performance.now() + providerTimeoutMs - PROVIDER_BUDGET_GUARD_MS
    : Infinity;
  const remaining = () => Math.floor(deadline - performance.now());
  const options = {
    env: resolvedCliEnvironment(binary, { env, platform }),
    platform,
    signal,
    cwd: home,
    maxBuffer: 128 * 1024,
    killProcessGroup: true,
    windowsHide: true,
  };

  try {
    // Older CLIs can interpret a positional argument as a prompt. Confirm
    // that "usage" is a command before asking it to run.
    if (capability !== "supported") {
      const timeout = Math.min(HELP_WAIT_MS, remaining());
      if (timeout <= 0) return fallback();
      const supported = await probeUsage(commandRunner, binary, fingerprint, options, timeout, now);
      if (!current()) return unavailableResult();
      if (supported === null) return fallback();
      if (!supported) return noCli(unavailableResult());
    }

    const timeout = Number.isFinite(deadline) ? remaining() : DEFAULT_JSON_TIMEOUT_MS;
    if (timeout <= 0) return fallback();
    const result = await runCommand(commandRunner, binary, ["usage", "--json"], { ...options, timeout });
    if (!current()) return unavailableResult();
    if (result?.error || result?.status == null) return fallback();

    const done = now();
    if (result.status !== 0) {
      const output = `${result.stdout || ""}\n${result.stderr || ""}`;
      if (isNotSignedInOutput(output)) return invalidateQuota();
      if (isExplicitUnsupportedCommandOutput(output)) {
        writeCapabilityCache(fingerprint, false, done);
        return noCli(unavailableResult());
      }
      return fallback();
    }

    const parsed = JSON.parse(result.stdout);
    if (parsed?.status !== "SUCCESS") {
      const error = `${parsed?.error || ""}\n${parsed?.message || ""}\n${result.stderr || ""}`;
      return isNotSignedInOutput(error) ? invalidateQuota() : fallback();
    }
    if (parsed.command?.name !== "usage" || !Array.isArray(parsed.command.data?.groups)) return fallback();
    const windows = extractUsageWindows(parsed, done);
    if (!windows) return invalidateQuota();

    const live = { configured: true, error: null, source: "official-cli", stale: false, ...windows };
    cliLimitsCache.write(live, { ...location, nowMs: done });
    onObservation({ cleared: false });
    return live;
  } catch (_error) {
    return fallback();
  }
}

module.exports = {
  fetchAntigravityLimits,
  readAntigravityCliCache,
  readAntigravityFallback,
  antigravityCliCacheExpiresAt,
  resetAntigravityCliCache,
  resolveAntigravityBinary,
  parseUsageReport,
  CLI_CACHE_FILE,
  CLI_CACHE_MAX_AGE_MS,
  CAPABILITY_UNSUPPORTED_TTL_MS,
};
