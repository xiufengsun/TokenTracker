"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createLimitsCache, parseTimeMs } = require("./limits-cache");

const WINDOWS = {
  "3p-weekly": "primary_window",
  "3p-5h": "secondary_window",
  "gemini-weekly": "tertiary_window",
  "gemini-5h": "quaternary_window",
};
const MAX_SNAPSHOT_AGE_MS = 30 * 60 * 1000;
const STATUSLINE_FRESH_MS = 2 * 60 * 1000;
const FUTURE_STAMP_SKEW_MS = 60 * 1000;
const SUPPRESSED_FILES_MAX = 64;

// When clearing a cache file fails (e.g. read-only tracker directory or Windows
// file lock), keep an in-memory watermark + file snapshot per resolved path so
// pre-sign-out snapshots cannot resurface on subsequent reads or fallbacks.
const suppressedCacheFiles = new Map();

function normalizeCachePathKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function statSnapshotKey(stat) {
  if (!stat || !stat.isFile()) return null;
  return `${stat.ino}|${stat.size}|${stat.mtimeMs}|${stat.ctimeMs}`;
}

function readFileWithKey(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { fileKey: null, rawText: null };
    return {
      fileKey: statSnapshotKey(stat),
      rawText: fs.readFileSync(fd, "utf8"),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function rememberSuppressedFile(pathKey, entry) {
  if (!suppressedCacheFiles.has(pathKey) && suppressedCacheFiles.size >= SUPPRESSED_FILES_MAX) {
    const oldestKey = suppressedCacheFiles.keys().next().value;
    if (oldestKey !== undefined) suppressedCacheFiles.delete(oldestKey);
  }
  suppressedCacheFiles.set(pathKey, entry);
}

function clearCacheFileWithSuppression(cachePath, nowMs = Date.now()) {
  const resolvedPath = path.resolve(cachePath);
  const pathKey = normalizeCachePathKey(resolvedPath);
  let clearFailed = false;
  try {
    fs.rmSync(resolvedPath, { force: true });
  } catch (_rmError) {
    // On POSIX a writable file inside a non-writable directory cannot be
    // unlinked, but truncating it still neutralizes the stale payload on disk.
    try {
      fs.truncateSync(resolvedPath, 0);
    } catch (_truncateError) {
      clearFailed = true;
    }
  }
  if (!clearFailed) {
    suppressedCacheFiles.delete(pathKey);
    return true;
  }
  let fileKey = null;
  let rawText = null;
  try {
    ({ fileKey, rawText } = readFileWithKey(resolvedPath));
  } catch (readError) {
    if (readError?.code === "ENOENT") {
      suppressedCacheFiles.delete(pathKey);
      return true;
    }
    try {
      fileKey = statSnapshotKey(fs.statSync(resolvedPath));
    } catch (_statError) {}
  }
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  let existingCachedAtMs = null;
  if (typeof rawText === "string") {
    try {
      const parsedTs = parseTimeMs(JSON.parse(rawText)?.cached_at);
      // Clamp to the same future-skew window that limits-cache accepts so a
      // corrupted far-future stamp cannot permanently block later out-of-process writes.
      if (parsedTs !== null) {
        existingCachedAtMs = Math.min(parsedTs, effectiveNowMs + FUTURE_STAMP_SKEW_MS);
      }
    } catch (_parseError) {}
  }
  const existing = suppressedCacheFiles.get(pathKey);
  const watermarkMs = Math.max(
    effectiveNowMs,
    existingCachedAtMs ?? -Infinity,
    existing?.watermarkMs ?? -Infinity,
  );
  rememberSuppressedFile(pathKey, {
    watermarkMs,
    fileKey,
    rawText,
  });
  return false;
}

function readSuppressedCacheJson(cachePath) {
  const resolvedPath = path.resolve(cachePath);
  const pathKey = normalizeCachePathKey(resolvedPath);
  let fileKey;
  let rawText;
  try {
    ({ fileKey, rawText } = readFileWithKey(resolvedPath));
  } catch (readError) {
    if (readError?.code === "ENOENT") suppressedCacheFiles.delete(pathKey);
    return null;
  }
  if (typeof rawText !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (_parseError) {
    return null;
  }
  const suppressed = suppressedCacheFiles.get(pathKey);
  if (suppressed) {
    if (
      suppressed.fileKey
      && fileKey === suppressed.fileKey
      && (suppressed.rawText === null || rawText === suppressed.rawText)
    ) {
      return null;
    }
    const cachedAtMs = parseTimeMs(parsed?.cached_at);
    if (cachedAtMs === null || cachedAtMs <= suppressed.watermarkMs) {
      return null;
    }
    suppressedCacheFiles.delete(pathKey);
  }
  return parsed;
}

function noteCacheFileWritten(cachePath, expectedCachedAtIso) {
  const resolvedPath = path.resolve(cachePath);
  const pathKey = normalizeCachePathKey(resolvedPath);
  const suppressed = suppressedCacheFiles.get(pathKey);
  if (!suppressed) return;
  let fileKey;
  let rawText;
  try {
    ({ fileKey, rawText } = readFileWithKey(resolvedPath));
  } catch (_readError) {
    return;
  }
  if (typeof rawText !== "string") return;
  const keyChanged = !suppressed.fileKey || (fileKey !== null && fileKey !== suppressed.fileKey);
  if (!keyChanged && (suppressed.rawText === null || rawText === suppressed.rawText)) {
    return;
  }
  try {
    const parsed = JSON.parse(rawText);
    if (expectedCachedAtIso && parsed?.cached_at === expectedCachedAtIso) {
      suppressedCacheFiles.delete(pathKey);
    }
  } catch (_parseError) {}
}

// Use a new file so an upgrade cannot display data from the removed OAuth path.
const cache = createLimitsCache({
  file: "antigravity-statusline-quota.json",
  key: null,
  dirOverride: "trackerDir",
  windowKeys: Object.values(WINDOWS),
  maxAgeMs: MAX_SNAPSHOT_AGE_MS,
  freshTtlMs: STATUSLINE_FRESH_MS,
  stale: "byAge",
  cachedFlag: true,
  source: { const: "local-statusline" },
});

function readAntigravityStatusline(options = {}) {
  const raw = readSuppressedCacheJson(cache.path(options));
  const snapshot = cache.normalize(raw, options);
  // A surviving weekly bucket is useful on failure, but must not suppress a
  // refresh of the 5h bucket that just rolled over.
  if (snapshot && Object.values(WINDOWS).some((key) => raw[key] && !snapshot[key])) {
    snapshot.stale = true;
  }
  return snapshot;
}

function clearAntigravityStatusline(options = {}, nowMs = Date.now()) {
  return clearCacheFileWithSuppression(cache.path(options), nowMs);
}

function antigravityStatuslineExpiresAt(snapshot) {
  if (snapshot?.source !== "local-statusline") return Infinity;
  const capturedAt = parseTimeMs(snapshot.cached_at);
  const resets = Object.values(WINDOWS).map((key) => parseTimeMs(snapshot[key]?.reset_at) ?? Infinity);
  const ttl = snapshot.stale ? MAX_SNAPSHOT_AGE_MS : STATUSLINE_FRESH_MS;
  return Math.min(capturedAt === null ? Infinity : capturedAt + ttl, ...resets);
}

function normalizeAntigravityQuota(quota, nowMs) {
  const windows = {};
  for (const [id, field] of Object.entries(WINDOWS)) {
    const bucket = quota?.[id];
    const remaining = bucket?.remaining_fraction;
    if (bucket?.disabled || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
    const resetAtMs = parseTimeMs(bucket.reset_time);
    if (resetAtMs !== null && resetAtMs <= nowMs) continue;
    windows[field] = {
      used_percent: Math.round((1 - remaining) * 10_000) / 100,
      reset_at: resetAtMs === null ? null : new Date(resetAtMs).toISOString(),
      limit_window_seconds: id.endsWith("-5h") ? 5 * 3600 : 7 * 86400,
    };
  }
  return Object.keys(windows).length > 0 ? windows : null;
}

function recordAntigravityStatusline(payload, { nowMs = Date.now(), ...options } = {}) {
  if (payload?.product !== "antigravity") return;
  const windows = normalizeAntigravityQuota(payload.quota, nowMs);
  // The official CLI can emit an empty quota object before sign-in completes.
  if (windows) {
    cache.write({ configured: true, ...windows }, { ...options, nowMs });
    noteCacheFileWritten(cache.path(options), new Date(nowMs).toISOString());
  }
}

if (require.main === module) {
  try {
    // The status line payload also contains private session metadata. Persist
    // only the recognized quota fields and never echo the payload to stdout.
    recordAntigravityStatusline(JSON.parse(fs.readFileSync(0, "utf8")));
  } catch {
    // Ignore incomplete input without breaking the user's terminal status line.
  }
}

module.exports = {
  MAX_SNAPSHOT_AGE_MS,
  STATUSLINE_FRESH_MS,
  antigravityStatuslineExpiresAt,
  clearAntigravityStatusline,
  clearCacheFileWithSuppression,
  normalizeAntigravityQuota,
  noteCacheFileWritten,
  readAntigravityStatusline,
  readSuppressedCacheJson,
  recordAntigravityStatusline,
};
