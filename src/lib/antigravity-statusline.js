"use strict";

const fs = require("node:fs");
const { createLimitsCache, parseTimeMs, readCacheJson } = require("./limits-cache");

const WINDOWS = {
  "3p-weekly": "primary_window",
  "3p-5h": "secondary_window",
  "gemini-weekly": "tertiary_window",
  "gemini-5h": "quaternary_window",
};
const MAX_SNAPSHOT_AGE_MS = 30 * 60 * 1000;
const STATUSLINE_FRESH_MS = 2 * 60 * 1000;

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
  const raw = readCacheJson(cache.path(options));
  const snapshot = cache.normalize(raw, options);
  // A surviving weekly bucket is useful on failure, but must not suppress a
  // refresh of the 5h bucket that just rolled over.
  if (snapshot && Object.values(WINDOWS).some((key) => raw[key] && !snapshot[key])) {
    snapshot.stale = true;
  }
  return snapshot;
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
  if (windows) cache.write({ configured: true, ...windows }, { ...options, nowMs });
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
  antigravityStatuslineExpiresAt,
  clearAntigravityStatusline: cache.clear,
  normalizeAntigravityQuota,
  readAntigravityStatusline,
  recordAntigravityStatusline,
};
