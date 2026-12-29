"use strict";

/**
 * Local Reset Radar client + Two-Stage Read-Only Verification Engine.
 *
 * Stage 1 ("announced"): Public announcement received with future effective_at.
 * Stage 2a ("rolling_out"): effective_at has passed; waiting for local read-only
 *   quota refresh to observe real balance recovery or a new Codex reset credit.
 *   Clock arrival NEVER falsely reports "confirmed".
 * Stage 2b ("confirmed"): Local read-only account check verified quota recovery
 *   or an increased banked reset credit count.
 *
 * Strictly read-only: never consumes any reset credit or uploads local credentials.
 */

const fs = require("node:fs");
const path = require("node:path");
const { writeJsonAtomic } = require("./atomic-json");

const DEFAULT_RADAR_URL = "https://api.tokentracker.cc/functions/tokentracker-reset-radar";
const RADAR_CACHE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const MIN_QUOTA_DROP_PERCENT = 5;
const RESET_ADVANCE_TOLERANCE_MS = 60 * 1000;

const PUBLIC_SOURCES_FALLBACK = [
  {
    id: "codex-tibo",
    provider: "codex",
    label: "OpenAI Codex",
    handle: "@thsottiaux",
    url: "https://x.com/thsottiaux",
  },
  {
    id: "claude-devs",
    provider: "claude",
    label: "Claude Code",
    handle: "@ClaudeDevs",
    url: "https://x.com/ClaudeDevs",
  },
  {
    id: "claude-lydia",
    provider: "claude",
    label: "Claude Code",
    handle: "@lydiahallie",
    url: "https://x.com/lydiahallie",
  },
  {
    id: "antigravity-mohan",
    provider: "antigravity",
    label: "Google Antigravity",
    handle: "@_mohansolo",
    url: "https://x.com/_mohansolo",
  },
  {
    id: "reset-beacon",
    provider: "multi",
    label: "Reset Beacon",
    handle: "resetbeacon.com",
    url: "https://resetbeacon.com",
  },
];

let cachedFeed = { data: null, expiresAtMs: 0, url: "" };

function parseTimeMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Extracts a normalized, credential-free snapshot of the local account windows
 * and Codex banked reset-credit count for read-only two-stage verification.
 */
function extractLocalVerificationSnapshot(limits) {
  const snapshot = {
    windows: {},
    codexResetCreditCount: null,
    codexResetCreditIds: [],
  };
  if (!limits || typeof limits !== "object") return snapshot;

  const pushWindow = (key, usedPercent, resetAt) => {
    const pct = Number(usedPercent);
    if (!Number.isFinite(pct)) return;
    snapshot.windows[key] = {
      usedPercent: pct,
      resetAtMs: parseTimeMs(resetAt),
    };
  };

  if (limits.codex?.configured && !limits.codex?.error) {
    if (limits.codex.primary_window) {
      pushWindow("codex.primary", limits.codex.primary_window.used_percent, limits.codex.primary_window.reset_at);
    }
    if (limits.codex.secondary_window) {
      pushWindow("codex.secondary", limits.codex.secondary_window.used_percent, limits.codex.secondary_window.reset_at);
    }
    const rc = limits.codex.reset_credits;
    if (rc && typeof rc === "object") {
      if (Number.isInteger(rc.available_count) && rc.available_count >= 0) {
        snapshot.codexResetCreditCount = rc.available_count;
      } else if (Array.isArray(rc.credits)) {
        snapshot.codexResetCreditCount = rc.credits.length;
      }
      if (Array.isArray(rc.credits)) {
        snapshot.codexResetCreditIds = rc.credits
          .map((c) => (typeof c?.id === "string" && c.id ? c.id : typeof c?.expires_at === "string" ? c.expires_at : null))
          .filter(Boolean);
      }
    }
  }

  if (limits.claude?.configured && !limits.claude?.error) {
    if (limits.claude.five_hour) {
      pushWindow("claude.five_hour", limits.claude.five_hour.utilization, limits.claude.five_hour.resets_at);
    }
    if (limits.claude.seven_day) {
      pushWindow("claude.seven_day", limits.claude.seven_day.utilization, limits.claude.seven_day.resets_at);
    }
  }

  if (limits.antigravity?.configured && !limits.antigravity?.error) {
    if (limits.antigravity.primary_window) {
      pushWindow("antigravity.claude_weekly", limits.antigravity.primary_window.used_percent, limits.antigravity.primary_window.reset_at);
    }
    if (limits.antigravity.secondary_window) {
      pushWindow("antigravity.claude_5h", limits.antigravity.secondary_window.used_percent, limits.antigravity.secondary_window.reset_at);
    }
    if (limits.antigravity.tertiary_window) {
      pushWindow("antigravity.gemini_weekly", limits.antigravity.tertiary_window.used_percent, limits.antigravity.tertiary_window.reset_at);
    }
    if (limits.antigravity.quaternary_window) {
      pushWindow("antigravity.gemini_5h", limits.antigravity.quaternary_window.used_percent, limits.antigravity.quaternary_window.reset_at);
    }
  }

  return snapshot;
}

function windowKeysForEvent(event) {
  if (event.provider === "codex") {
    if (event.scope === "5h") return ["codex.primary"];
    if (event.scope === "weekly") return ["codex.secondary"];
    return ["codex.primary", "codex.secondary"];
  }
  if (event.provider === "claude") {
    if (event.scope === "5h") return ["claude.five_hour"];
    if (event.scope === "weekly") return ["claude.seven_day"];
    return ["claude.five_hour", "claude.seven_day"];
  }
  if (event.provider === "antigravity") {
    if (event.scope === "gemini_pool") return ["antigravity.gemini_weekly", "antigravity.gemini_5h"];
    return [
      "antigravity.gemini_weekly",
      "antigravity.gemini_5h",
      "antigravity.claude_weekly",
      "antigravity.claude_5h",
    ];
  }
  return [];
}

/**
 * Pure two-stage Reset Radar evaluator.
 *
 * Returns `{ events, state }` where each event carries:
 *   - `stage`: "announced" | "rolling_out" | "confirmed"
 *   - `verified_at`: ISO string when confirmed, else null
 *   - `verification_reason`: "quota_recovered" | "credit_added" | "awaiting_local_change" | "before_effective_time"
 *   - `local_account_detected`: boolean
 *   - `newly_confirmed`: boolean (true only on the transition into "confirmed")
 */
function evaluateResetRadarEvents({ announcements, currentLimits, state, nowMs = Date.now() }) {
  const prevState = state && typeof state === "object" ? state : { tracked: {} };
  const nextTracked = { ...(prevState.tracked || {}) };
  const current = extractLocalVerificationSnapshot(currentLimits);
  const events = [];

  for (const raw of Array.isArray(announcements) ? announcements : []) {
    if (!raw || typeof raw !== "object" || !raw.id) continue;
    const expiresMs = parseTimeMs(raw.expires_at);
    if (expiresMs !== null && nowMs > expiresMs) continue;

    const effectiveMs = parseTimeMs(raw.effective_at) ?? parseTimeMs(raw.announced_at) ?? nowMs;
    const keys = windowKeysForEvent(raw);
    const hasLocalProvider =
      raw.kind === "banked_reset_credit"
        ? current.codexResetCreditCount !== null || keys.some((k) => Boolean(current.windows[k]))
        : keys.some((k) => Boolean(current.windows[k]));

    let record = nextTracked[raw.id];
    if (!record) {
      record = {
        firstSeenAt: new Date(nowMs).toISOString(),
        baselineWindows: {},
        baselineCreditCount: current.codexResetCreditCount,
        baselineCreditIds: [...current.codexResetCreditIds],
        confirmedAt: null,
        verificationReason: null,
      };
      for (const k of keys) {
        if (current.windows[k]) record.baselineWindows[k] = { ...current.windows[k] };
      }
      nextTracked[raw.id] = record;
    } else {
      // Backfill any window or credit baseline that wasn't available when the
      // announcement was first spotted (e.g., provider came online later).
      for (const k of keys) {
        if (!record.baselineWindows[k] && current.windows[k]) {
          record.baselineWindows[k] = { ...current.windows[k] };
        }
      }
      if (record.baselineCreditCount === null && current.codexResetCreditCount !== null) {
        record.baselineCreditCount = current.codexResetCreditCount;
        record.baselineCreditIds = [...current.codexResetCreditIds];
      }
    }

    let stage = "announced";
    let verificationReason = "before_effective_time";
    let newlyConfirmed = false;

    if (record.confirmedAt) {
      stage = "confirmed";
      verificationReason = record.verificationReason || "quota_recovered";
    } else if (nowMs >= effectiveMs) {
      stage = "rolling_out";
      verificationReason = "awaiting_local_change";

      if (raw.kind === "banked_reset_credit") {
        const countIncreased =
          record.baselineCreditCount !== null &&
          current.codexResetCreditCount !== null &&
          current.codexResetCreditCount > record.baselineCreditCount;
        const baselineIdSet = new Set(record.baselineCreditIds || []);
        const newCreditId = current.codexResetCreditIds.some((id) => !baselineIdSet.has(id));
        if (countIncreased || newCreditId) {
          stage = "confirmed";
          verificationReason = "credit_added";
          record.confirmedAt = new Date(nowMs).toISOString();
          record.verificationReason = verificationReason;
          newlyConfirmed = true;
        }
      } else {
        for (const k of keys) {
          const base = record.baselineWindows[k];
          const cur = current.windows[k];
          if (!base || !cur) continue;
          const dropped = base.usedPercent - cur.usedPercent >= MIN_QUOTA_DROP_PERCENT;
          const resetAdvanced =
            base.resetAtMs !== null &&
            cur.resetAtMs !== null &&
            cur.resetAtMs > base.resetAtMs + RESET_ADVANCE_TOLERANCE_MS &&
            cur.usedPercent <= base.usedPercent;
          if (dropped || resetAdvanced) {
            stage = "confirmed";
            verificationReason = "quota_recovered";
            record.confirmedAt = new Date(nowMs).toISOString();
            record.verificationReason = verificationReason;
            newlyConfirmed = true;
            break;
          }
        }
      }
    }

    events.push({
      ...raw,
      stage,
      verified_at: record.confirmedAt,
      verification_reason: verificationReason,
      local_account_detected: hasLocalProvider,
      newly_confirmed: newlyConfirmed,
    });
  }

  // Prune tracked entries older than 14 days so state stays compact.
  const pruneCutoff = nowMs - 14 * 24 * 60 * 60 * 1000;
  for (const [id, rec] of Object.entries(nextTracked)) {
    const firstMs = parseTimeMs(rec?.firstSeenAt);
    if (firstMs !== null && firstMs < pruneCutoff) {
      delete nextTracked[id];
    }
  }

  return {
    events,
    state: { tracked: nextTracked, updatedAt: new Date(nowMs).toISOString() },
  };
}

function readRadarState(trackerDir) {
  if (!trackerDir) return { tracked: {} };
  try {
    const raw = fs.readFileSync(path.join(trackerDir, "reset-radar-state.json"), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : { tracked: {} };
  } catch {
    return { tracked: {} };
  }
}

function writeRadarState(trackerDir, state) {
  if (!trackerDir) return;
  try {
    writeJsonAtomic(path.join(trackerDir, "reset-radar-state.json"), state);
  } catch {
    // Non-fatal: radar remains functional in-memory.
  }
}

async function fetchPublicResetRadarFeed({
  radarUrl = process.env.TOKENTRACKER_RESET_RADAR_URL || DEFAULT_RADAR_URL,
  forceRefresh = false,
  fetchImpl = fetch,
  nowMs = Date.now(),
} = {}) {
  if (!forceRefresh && cachedFeed.data && cachedFeed.url === radarUrl && nowMs < cachedFeed.expiresAtMs) {
    return cachedFeed.data;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const target = forceRefresh ? `${radarUrl}${radarUrl.includes("?") ? "&" : "?"}refresh=1` : radarUrl;
    const response = await fetchImpl(target, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Reset Radar upstream returned HTTP ${response.status}`);
    }
    const data = await response.json();
    const normalized = {
      schema_version: 1,
      fetched_at: data?.fetched_at || new Date(nowMs).toISOString(),
      refresh_interval_seconds: Number(data?.refresh_interval_seconds) || 300,
      healthy_sources: Number(data?.healthy_sources) || 0,
      total_sources: Number(data?.total_sources) || PUBLIC_SOURCES_FALLBACK.length,
      sources: Array.isArray(data?.sources) ? data.sources : PUBLIC_SOURCES_FALLBACK.map((s) => ({ ...s, ok: false, checked_at: new Date(nowMs).toISOString(), error: null })),
      events: Array.isArray(data?.events) ? data.events : [],
      upstream_ok: true,
      upstream_error: null,
    };
    cachedFeed = { data: normalized, expiresAtMs: nowMs + RADAR_CACHE_TTL_MS, url: radarUrl };
    return normalized;
  } catch (err) {
    const checkedAt = new Date(nowMs).toISOString();
    return {
      schema_version: 1,
      fetched_at: checkedAt,
      refresh_interval_seconds: 300,
      healthy_sources: 0,
      total_sources: PUBLIC_SOURCES_FALLBACK.length,
      sources: PUBLIC_SOURCES_FALLBACK.map((s) => ({
        ...s,
        ok: false,
        checked_at: checkedAt,
        error: err?.message || "Unavailable",
      })),
      events: [],
      upstream_ok: false,
      upstream_error: err?.message || "Unavailable",
    };
  } finally {
    clearTimeout(timer);
  }
}

function resetRadarMemoryCache() {
  cachedFeed = { data: null, expiresAtMs: 0, url: "" };
}

async function getLocalResetRadar({
  trackerDir,
  currentLimits = null,
  forceRefresh = false,
  radarUrl,
  fetchImpl,
  nowMs = Date.now(),
} = {}) {
  const feed = await fetchPublicResetRadarFeed({ radarUrl, forceRefresh, fetchImpl, nowMs });
  const priorState = readRadarState(trackerDir);
  const { events, state } = evaluateResetRadarEvents({
    announcements: feed.events,
    currentLimits,
    state: priorState,
    nowMs,
  });
  writeRadarState(trackerDir, state);
  return {
    ...feed,
    events,
    local_verification_enabled: true,
    read_only_credit_guard: true,
  };
}

module.exports = {
  DEFAULT_RADAR_URL,
  PUBLIC_SOURCES_FALLBACK,
  extractLocalVerificationSnapshot,
  evaluateResetRadarEvents,
  fetchPublicResetRadarFeed,
  getLocalResetRadar,
  resetRadarMemoryCache,
};
