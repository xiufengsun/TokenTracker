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
const {
  MAX_SNAPSHOT_AGE_MS,
  STATUSLINE_FRESH_MS,
  clearAntigravityStatusline,
  clearCacheFileWithSuppression,
  normalizeAntigravityQuota,
  noteCacheFileWritten,
  readAntigravityStatusline,
  readSuppressedCacheJson,
} = require("./antigravity-statusline");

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
  return /(?:unknown|unrecognized|invalid|unexpected)\s+(?:sub)?command\b|(?:unknown|unrecognized)\s+(?:flag|option)\b|\bno such (?:sub)?command\b|^Usage:\s+(?:agy(?:\.exe)?|antigravity)(?:\s+\[(?:flags|options)\])?\s*$/im.test(
    text,
  );
}

function isNotSignedInOutput(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return /\bnot (?:logged|signed) in\b|\blogin required\b|\bsign in\b|\bunauthenticated\b|\bunauthorized\b|\bno active account\b|\bauthentication required\b|\bcredentials? (?:missing|expired|invalid)\b/i.test(
    text,
  );
}

function usageErrorStatus(output) {
  if (isNotSignedInOutput(output)) return "signin";
  if (/\b429\b|rate[ _-]?limit|too many requests|resource_exhausted/i.test(output)) return "rate_limited";
  return "unavailable";
}

function classifyHelpResult(help) {
  if (help?.error || help?.status == null) return null;
  const combined = `${help.stdout || ""}\n${help.stderr || ""}`;
  if (help.status === 0 && /^Usage:\s+(?:agy|antigravity)(?:\.exe)? usage\b/m.test(combined)) return true;
  if (help.status === 0 && /\b(?:usage|commands?|flags?|options?)\b/i.test(combined)) return false;
  if (isExplicitUnsupportedCommandOutput(combined)) return false;
  return null;
}

// First launch on macOS can spend ~20s verifying the binary. Let only the
// capability check finish in the background. The caller stops waiting after
// 8s and no late completion can start a quota query or write quota data.
async function probeUsage(commandRunner, binary, fingerprint, options, timeout, now, persistCapability = true) {
  if (!fingerprint || options.platform !== "darwin" || timeout < HELP_WAIT_MS) {
    const help = await runCommand(commandRunner, binary, ["usage", "--help"], { ...options, timeout });
    const supported = classifyHelpResult(help);
    if (persistCapability && supported !== null && !options.signal?.aborted) {
      writeCapabilityCache(fingerprint, supported, now());
    }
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
      if (persistCapability && supported !== null) writeCapabilityCache(fingerprint, supported, now());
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

function readAntigravityCliCache(options = {}) {
  const raw = readSuppressedCacheJson(cliLimitsCache.path(options));
  return cliLimitsCache.normalize(raw, options);
}

function clearAntigravityCliCache(location, nowMs = Date.now()) {
  return clearCacheFileWithSuppression(cliLimitsCache.path(location), nowMs);
}

function writeAntigravityCliCache(record, { home, trackerDir, nowMs }) {
  cliLimitsCache.write(record, { home, trackerDir, nowMs });
  noteCacheFileWritten(cliLimitsCache.path({ home, trackerDir }), new Date(nowMs).toISOString());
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

function refreshAntigravityObservation(snapshot, { nowMs = Date.now(), observedAtMs } = {}) {
  if (!snapshot || typeof snapshot !== "object") return unavailableResult();
  if (snapshot.configured !== true) return { ...snapshot };

  const isStatusline = snapshot.source === "local-statusline";
  const capturedAtMs = parseTimeMs(snapshot.cached_at) ?? (Number.isFinite(observedAtMs) ? observedAtMs : null);
  const maxAgeMs = isStatusline ? MAX_SNAPSHOT_AGE_MS : CLI_CACHE_MAX_AGE_MS;
  if (capturedAtMs !== null) {
    if (capturedAtMs > nowMs + CLOCK_SKEW_TOLERANCE_MS || nowMs - capturedAtMs > maxAgeMs) {
      return unavailableResult();
    }
  }

  const copy = { ...snapshot };
  delete copy.provenance;
  let hasSurvivor = false;
  let droppedWindow = false;
  for (const key of WINDOW_KEYS) {
    const window = copy[key];
    if (!window || typeof window !== "object") continue;
    const resetAtMs = parseTimeMs(window.reset_at);
    if (resetAtMs !== null && resetAtMs <= nowMs) {
      copy[key] = null;
      droppedWindow = true;
    } else {
      copy[key] = { ...window };
      hasSurvivor = true;
    }
  }
  if (!hasSurvivor) return unavailableResult();

  if (isStatusline) {
    const aged = capturedAtMs !== null && nowMs - capturedAtMs > STATUSLINE_FRESH_MS;
    copy.stale = Boolean(snapshot.stale) || droppedWindow || aged;
  } else if (droppedWindow) {
    copy.stale = true;
    copy.cached = true;
    if (capturedAtMs !== null && !copy.cached_at) {
      copy.cached_at = new Date(capturedAtMs).toISOString();
    }
  }
  return copy;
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
  isSuperseded = () => false,
  onStart = () => {},
  onObservation = () => {},
} = {}) {
  const location = { home, trackerDir };
  const now = () => Number.isFinite(nowMs) ? nowMs : Date.now();
  const start = now();
  const skippedStatuslineAtMs = forceRefresh
    ? parseTimeMs(readAntigravityStatusline({ ...location, nowMs: start })?.cached_at)
    : null;
  onStart({ startMs: start, skippedStatuslineAtMs });
  const superseded = () => Boolean(signal?.aborted) || isSuperseded();
  const canPersist = () => !superseded() && isCurrentGeneration();
  if (superseded()) return unavailableResult();

  // Only a current statusLine can replace a live read. In particular, the
  // CLI disk cache is never an additional polling interval.
  if (!forceRefresh) {
    const latest = latestSnapshot({ ...location, nowMs: start });
    if (latest && !latest.stale) {
      if (canPersist()) {
        onObservation({
          kind: "statusline",
          cleared: false,
          observedAtMs: parseTimeMs(latest.cached_at) ?? start,
          result: latest,
        });
      }
      return latest;
    }
  }
  const fallback = () => (!superseded()
    ? readAntigravityFallback({ ...location, nowMs: now() }) ?? unavailableResult()
    : unavailableResult());
  const noCli = (result) => {
    const observedAt = now();
    if (canPersist()) {
      clearAntigravityCliCache(location, observedAt);
    }
    // Older CLI installations can still publish valid statusLine snapshots.
    const statusline = readAntigravityStatusline({ ...location, nowMs: observedAt });
    const resolved = statusline ?? result;
    if (canPersist()) {
      onObservation({
        kind: "no_cli",
        cleared: !statusline,
        cliCleared: true,
        observedAtMs: statusline ? (parseTimeMs(statusline.cached_at) ?? observedAt) : observedAt,
        fenceAtMs: observedAt,
        result: resolved,
      });
    }
    return resolved;
  };
  const invalidateQuota = () => {
    const observedAt = now();
    if (canPersist()) {
      clearAntigravityCliCache(location, observedAt);
      clearAntigravityStatusline(location, observedAt);
      onObservation({
        kind: "cleared",
        cleared: true,
        observedAtMs: observedAt,
        fenceAtMs: observedAt,
        result: unavailableResult(),
      });
    }
    return unavailableResult();
  };

  const result = await queryAntigravityUsage({
    home, env, platform, globalBinDirs, commandRunner, signal, forceRefresh, providerTimeoutMs, now, superseded,
  });
  if (superseded()) return unavailableResult();
  if (result.status === "not_installed") return noCli(notInstalledResult());
  if (result.status === "unsupported") return noCli(unavailableResult());
  if (result.status === "signin" || result.status === "empty") return invalidateQuota();
  if (result.status !== "ok") return fallback();

  const live = { configured: true, error: null, source: "official-cli", stale: false, ...result.windows };
  if (canPersist()) {
    const done = result.observedAtMs;
    writeAntigravityCliCache(live, { ...location, nowMs: done });
    onObservation({
      kind: "live",
      cleared: false,
      observedAtMs: done,
      fenceAtMs: done,
      result: live,
    });
  }
  return live;
}

// agy resolves its login under the OS home, even when GEMINI_HOME is set.
// Select an existing file-backed login and keep the system keyring and
// inherited Google credentials out of the child process.
function profileEnvironment(env, root) {
  const child = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^(PATH|SystemRoot|WINDIR|TMP|TEMP|TMPDIR|LANG|LC_ALL|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(key)) {
      child[key] = value;
    }
  }
  return {
    ...child,
    HOME: root,
    USERPROFILE: root,
    APPDATA: path.join(root, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(root, "AppData", "Local"),
    GEMINI_HOME: path.join(root, ".gemini"),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  };
}

// Only the executable capability is shared. Extra accounts must never read,
// write or invalidate the default account's CLI and status line snapshots.
async function queryAntigravityUsage({
  home, env, platform = process.platform, globalBinDirs, commandRunner, signal, forceRefresh,
  providerTimeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS, now = Date.now, superseded = () => false,
  profileHome,
}) {
  // Discover agy in the real installation, never in a dashboard-supplied directory.
  const { kind, binary } = resolveAntigravityBinary({ home, env, platform, globalBinDirs });
  if (kind === "override_invalid") return { status: "unavailable" };
  if (!binary) return { status: "not_installed" };

  const fingerprint = binaryFingerprint(binary);
  const capability = readCapabilityCache(fingerprint, { nowMs: now(), forceRefresh });
  if (capability === "unsupported") return { status: "unsupported" };

  const deadline = Number.isFinite(providerTimeoutMs) && providerTimeoutMs > 0
    ? performance.now() + providerTimeoutMs - PROVIDER_BUDGET_GUARD_MS
    : Infinity;
  const remaining = () => Math.floor(deadline - performance.now());
  const options = {
    env: resolvedCliEnvironment(binary, { env: profileHome ? profileEnvironment(env, profileHome) : env, platform }),
    platform,
    signal,
    cwd: home,
    maxBuffer: 128 * 1024,
    killProcessGroup: true,
    windowsHide: true,
  };
  // Capability is a property of the binary, not the selected home. Probe
  // extra accounts with the host environment and never record their result
  // in the shared cache a later main-account lookup would consume.
  const helpOptions = profileHome
    ? { ...options, env: resolvedCliEnvironment(binary, { env, platform }) }
    : options;

  try {
    // Older CLIs can interpret a positional argument as a prompt. Confirm
    // that "usage" is a command before asking it to run.
    if (capability !== "supported") {
      const timeout = Math.min(HELP_WAIT_MS, remaining());
      if (timeout <= 0) return { status: "unavailable" };
      const supported = await probeUsage(
        commandRunner, binary, fingerprint, helpOptions, timeout, now, !profileHome,
      );
      if (superseded() || supported === null) return { status: "unavailable" };
      if (!supported) return { status: "unsupported" };
    }

    const timeout = Number.isFinite(deadline) ? remaining() : DEFAULT_JSON_TIMEOUT_MS;
    if (timeout <= 0) return { status: "unavailable" };
    const result = await runCommand(commandRunner, binary, ["usage", "--json"], { ...options, timeout });
    if (superseded() || result?.error || result?.status == null) return { status: "unavailable" };

    const done = now();
    if (result.status !== 0) {
      const output = `${result.stdout || ""}\n${result.stderr || ""}`;
      const status = usageErrorStatus(output);
      if (status !== "unavailable") return { status };
      if (isExplicitUnsupportedCommandOutput(output)) {
        if (!profileHome) writeCapabilityCache(fingerprint, false, done);
        return { status: "unsupported" };
      }
      return { status: "unavailable" };
    }

    const parsed = JSON.parse(result.stdout);
    if (parsed?.status !== "SUCCESS") {
      const error = `${parsed?.error || ""}\n${parsed?.message || ""}\n${result.stderr || ""}`;
      return { status: usageErrorStatus(error) };
    }
    if (parsed.command?.name !== "usage" || !Array.isArray(parsed.command.data?.groups)) return { status: "unavailable" };
    const windows = extractUsageWindows(parsed, done);
    return windows ? { status: "ok", windows, observedAtMs: done } : { status: "empty" };
  } catch (_error) {
    return { status: "unavailable" };
  }
}

module.exports = {
  fetchAntigravityLimits,
  queryAntigravityUsage,
  readAntigravityCliCache,
  readAntigravityFallback,
  refreshAntigravityObservation,
  antigravityCliCacheExpiresAt,
  resetAntigravityCliCache,
  resolveAntigravityBinary,
  parseUsageReport,
  CLI_CACHE_FILE,
  CLI_CACHE_MAX_AGE_MS,
  CAPABILITY_UNSUPPORTED_TTL_MS,
};
