const { normalizeCostCoverage } = require("./cost-provenance");
const { hasUnknownBackendCost } = require("./claude-backend");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { promisify } = require("node:util");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const { setImmediate: yieldToRequests } = require("node:timers/promises");
const { createAsyncQueueReader } = require("./async-queue-reader");
const { hasPendingHourlyRepairs, isSupersededHourlySnapshot } = require("./upload-queue");
const { DEFAULT_BASE_URL, CLOUDFLARE_API_URL, dataBaseUrlFor, resolveRuntimeConfig, assertInsforgeRuntime, normalizeInstanceBaseUrl, clearDeviceIdentity, resetInstanceState } = require("./runtime-config");
const {
  filterRowsByUsageScope,
  getSourceScope,
  listExcludedSources,
  normalizeUsageScope,
} = require("./source-metadata");
const { filterRowsByProfile } = require("./profile-source");
const { accountSlugFor, fetchAccountUsage, mintAccessToken, invalidateCloudAccountPayloadCache, getCloudAccountSessionGeneration, describeFetchError } = require("./cloud-account");
const { resetCloudDeviceUsage, readCloudUsageReset } = require("./cloud-usage-reset");
const { createPendingUploadReader, mergeAccountPayload, readUploadStateSync } = require("./account-pending-overlay");
const { getOrCreateMachineId, computeStableMachineId } = require("./machine-id");
const { functionUrlFor, fetchFunctionResponse } = require("./function-url");
const { createCloudDeviceTokenStore } = require("./cloud-device-token");
const { createCloudLimitsPublisher } = require("./cloud-device-limits");
const { parseBearerToken } = require("./bearer-token");
const { t3QuotaSourceConfig, isT3QuotaAuthorized, buildT3QuotaResponse } = require("./t3-quota-source");
const { writeJsonAtomicSync } = require("./atomic-json");
const { negotiateEncoding } = require("./accept-encoding");
const { createLocalUsageTransfer, MAX_BYTES: LOCAL_USAGE_MAX_BYTES } = require("./local-usage-transfer");
const { fetchProviderServiceStatus } = require("./provider-status");
const {
  RELEASES_PAGE_URL,
  normalizeVersion: normalizeWhatsNewVersion,
  compareVersions: compareWhatsNewVersions,
  isNewerVersion: isNewerWhatsNewVersion,
  markSeenVersion: markWhatsNewSeenVersion,
  filterReleasesInRange,
  createWhatsNewService,
} = require("./whats-new");
const { createGithubStarService } = require("./github-star");

// How long a local-sync request waits for its sync child before answering.
// Native clients give up at 130s (macOS) so the server must answer first.
const SYNC_RESPONSE_WAIT_MS = 120_000;
// A failed account-view request should not stall every dashboard refresh
// while an expired session or unreachable backend keeps timing out. The first
// request still falls back normally; subsequent fan-out requests reuse that
// decision for a short cooldown and return local data immediately.
const ACCOUNT_VIEW_FAILURE_BACKOFF_MS = 2 * 60_000;
// A caller stops waiting for the cloud after the response timeout, but the
// read keeps going in the background for this many times as long so a slow
// edge can still fill the payload cache and end the backoff early.
const ACCOUNT_VIEW_BACKGROUND_TIMEOUT_FACTOR = 5;
const TRACKER_BIN = path.resolve(__dirname, "../../bin/tracker.js");
const MAX_DEVICE_NAME_LENGTH = 128;

function getSystemDeviceName() {
  try {
    const hostname = os.hostname()
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, MAX_DEVICE_NAME_LENGTH);
    return hostname || null;
  } catch {
    return null;
  }
}

// Avatar proxy (see /api/avatar-proxy below). In-memory LRU; survives the
// CLI server lifetime, which is good enough — the dashboard reloads cheaply.
const AVATAR_PROXY_TTL_MS = 60 * 60 * 1000; // 1h
const AVATAR_PROXY_MAX_BYTES = 512 * 1024; // 512 KiB per image
const AVATAR_PROXY_MAX_ENTRIES = 64;
const avatarProxyCache = new Map();

// The sessions endpoint serializes ~9MB of row data. Building it twice in a
// row is pure duplicate work when the sidecar and pricing revision have not
// changed; keep the exact JSON bytes keyed by both. A short TTL also covers
// new source session files without requiring a sidecar rebuild; sync's
// writeAtomic() replaces the sidecar and invalidates immediately. Force-refresh
// requests bypass reads but still refresh the cache.
// Keyed by sidecar signature + pricing revision + query, so one entry per
// (include_buckets, range) variant the dashboard has open. Keep a few variants
// but bound the total bytes: the bucket-less summary is ~2.9MB raw while the
// full legacy variant is ~9MB.
const SESSIONS_RESPONSE_CACHE_MAX = 8;
const SESSIONS_RESPONSE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const SESSIONS_RESPONSE_CACHE_TTL_MS = 60 * 1000;
const sessionsResponseCache = new Map();

function sessionsResponseCacheKey({ sidecarPath, from, to, limit, includeBuckets, includeModelDetail, timeZone, offsetMinutes }) {
  try {
    const stat = fs.statSync(sidecarPath);
    return [
      sidecarPath,
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeMs,
      stat.ctimeMs,
      getPricingRevision(),
      from,
      to,
      limit,
      includeBuckets ? 1 : 0,
      includeModelDetail ? 1 : 0,
      timeZone || "",
      Number.isFinite(offsetMinutes) ? offsetMinutes : "",
    ].join("\0");
  } catch {
    return null;
  }
}

function sessionsResponseCacheBytes() {
  let total = 0;
  for (const entry of sessionsResponseCache.values()) {
    total += entry.raw.length + (entry.gzip?.length || 0) + (entry.br?.length || 0);
  }
  return total;
}

function rememberSessionsResponse(key, body) {
  const entry = { raw: body, gzip: null, br: null, expiresAt: Date.now() + SESSIONS_RESPONSE_CACHE_TTL_MS };
  if (!key) return entry;
  // Re-inserting moves the entry to the end, so eviction stays least-recently-used.
  sessionsResponseCache.delete(key);
  sessionsResponseCache.set(key, entry);
  while (sessionsResponseCache.size > SESSIONS_RESPONSE_CACHE_MAX
    || (sessionsResponseCache.size > 1 && sessionsResponseCacheBytes() > SESSIONS_RESPONSE_CACHE_MAX_BYTES)) {
    sessionsResponseCache.delete(sessionsResponseCache.keys().next().value);
  }
  return entry;
}

function getCachedSessionsResponse(key) {
  const entry = sessionsResponseCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sessionsResponseCache.delete(key);
    return null;
  }
  return entry;
}

const gzipAsync = promisify(zlib.gzip);
const brotliCompressAsync = promisify(zlib.brotliCompress);

async function sendSessionsResponse(req, res, entry) {
  const { encoding: accepted, identityAllowed } = negotiateEncoding(req.headers["accept-encoding"]);
  const notAcceptable = () => {
    const message = "Not Acceptable";
    res.writeHead(406, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": Buffer.byteLength(message),
      "Cache-Control": "no-store",
      "Vary": "Accept-Encoding",
    });
    res.end(message);
  };
  if (!accepted && !identityAllowed) {
    notAcceptable();
    return;
  }
  let body = entry.raw;
  let encoding = null;
  if (entry.raw.length > 32 * 1024 && accepted === "br") {
    try {
      entry.br ||= brotliCompressAsync(entry.raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
      body = await entry.br;
      encoding = "br";
    } catch (error) {
      entry.br = null;
      console.warn("[local-api] sessions brotli failed, serving identity:", error?.message || error);
    }
  } else if (entry.raw.length > 32 * 1024 && accepted === "gzip") {
    try {
      entry.gzip ||= gzipAsync(entry.raw);
      body = await entry.gzip;
      encoding = "gzip";
    } catch (error) {
      entry.gzip = null;
      console.warn("[local-api] sessions gzip failed, serving identity:", error?.message || error);
    }
  }
  if (!encoding && !identityAllowed) {
    notAcceptable();
    return;
  }
  const headers = {
    "Content-Type": "application/json",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Vary": "Accept-Encoding",
  };
  if (encoding) headers["Content-Encoding"] = encoding;
  res.writeHead(200, headers);
  res.end(body);
}

// ---------------------------------------------------------------------------
// Per-model pricing — delegated to src/lib/pricing/
//   - CURATED overrides (kiro-*, hy3-*, composer-*, kimi-for-coding, etc.)
//   - LiteLLM live data (mainstream claude / gpt-5 / gemini), 24h disk-cached
//   - Bundled seed snapshot for first-install / offline fallback
// ---------------------------------------------------------------------------

const {
  MODEL_PRICING,
  getModelPricing,
  computeRowCost,
  computeRowTierCosts,
  ensurePricingLoaded,
  getPricingRevision,
  getModelPricingInfo,
} = require("./pricing");

const {
  computeClaudeCategoryBreakdown,
  unsupportedSourcePayload: unsupportedCategoryPayload,
} = require("./claude-categorizer");

const { computeCodexContextBreakdown } = require("./codex-context-breakdown");
const { computeGrokContextBreakdown } = require("./grok-context-breakdown");

const {
  deriveProjectKeyFromRef,
  CLAUDE_MEM_OBSERVER_PROJECT_REF,
} = require("./rollout");

// ---------------------------------------------------------------------------
// Queue data helpers
// ---------------------------------------------------------------------------

function resolveQueuePath() {
  const home = os.homedir();
  return path.join(home, ".tokentracker", "tracker", "queue.jsonl");
}

// Pseudo-project written by the pre-fix claude-mem observer attribution;
// mirrored Claude Code sessions, not a real repository. Excluded at read
// time so historical rows never surface on the Project Usage panel. Derived
// from rollout.js's ref so a rename there cannot silently desync the filter.
const CLAUDE_MEM_OBSERVER_PROJECT_KEY = deriveProjectKeyFromRef(
  CLAUDE_MEM_OBSERVER_PROJECT_REF,
);
const PROJECT_USAGE_MAX_ENTRIES = 10;

// Speed-tier subset columns surfaced by /usage-model-breakdown (issue 886):
// the Codex parser persists these on queue rows as annotations of the base
// columns ("how much of this row came from Fast/Ultrafast requests"), so the
// model breakdown can sum them per model without re-adding volume.
const SPEED_TIER_SUBSET_PREFIXES = ["priority_", "ultrafast_"];
const SPEED_TIER_SUBSET_TOKEN_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
];
const MAX_TIME_ZONE_CACHE_ENTRIES = 16;
// Half-hour buckets: 65536 keys cover 3.7 years, so one full scan stays warm.
const MAX_ZONED_TIMESTAMP_CACHE_ENTRIES = 65536;
const AGGREGATION_BATCH_ROWS = 256;

// The native dashboard fans one refresh out across several local endpoints.
// Keep one immutable, deduped view of the current queue so those endpoints do
// not all read and JSON.parse the same append-only file. A file identity +
// nanosecond timestamp signature invalidates the cache immediately on append,
// in-place rewrite, or atomic replacement.
const dailyAggregationCache = new WeakMap();
const zonedPartsFormatters = new Map();
const zonedTimestampCache = new Map();

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function boundedCacheSet(cache, key, value, maxEntries) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    cache.delete(cache.keys().next().value);
  }
}

function timeZoneContextKey({ timeZone, offsetMinutes } = {}) {
  return `${timeZone || ""}|${Number.isFinite(offsetMinutes) ? offsetMinutes : ""}|p${getPricingRevision()}`;
}

// Shared by project-usage-summary and project-usage-detail: reads the
// deduped project bucket log, drops the claude-mem pseudo project, and
// builds the from/to day-range predicate. Callers compute each row's day
// key ONCE (rowDayKey constructs an Intl.DateTimeFormat per call — the
// dominant per-row cost) and reuse it for both the range check and any
// day bucketing.
async function readProjectUsageContext(qp, url) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const timeZoneContext = getTimeZoneContext(url);
  const hasRange = Boolean(from || to);
  const dayInRange = (day) => {
    if (!hasRange) return true;
    if (!day) return false;
    return (!from || day >= from) && (!to || day <= to);
  };
  const projectQueuePath = path.join(path.dirname(qp), "project.queue.jsonl");
  const projectRows = (await readProjectQueueData(projectQueuePath)).filter(
    (row) => row.project_key !== CLAUDE_MEM_OBSERVER_PROJECT_KEY,
  );
  return { from, to, timeZoneContext, hasRange, dayInRange, projectRows };
}

// Same signature-based caching as readQueueData: the project-usage endpoints
// all fan out from one dashboard refresh, so without this every request
// re-read and re-parsed the whole append-only project queue.
const readProjectQueueData = createAsyncQueueReader({
  label: "readProjectQueueData",
  parseRow(row) {
    return {
      key: `${row.project_key || ""}|${row.source || ""}|${row.hour_start || ""}`,
      row: normalizeQueueRow(row),
    };
  },
});

function isLegacyInclusiveCodexRow(row) {
  if (!row || (row.source !== "codex" && row.source !== "every-code")) return false;
  const inputTokens = Number(row.input_tokens || 0);
  const cachedInputTokens = Number(row.cached_input_tokens || 0);
  const outputTokens = Number(row.output_tokens || 0);
  const totalTokens = Number(row.total_tokens || 0);
  if (!Number.isFinite(inputTokens) || !Number.isFinite(cachedInputTokens)) return false;
  if (cachedInputTokens <= 0 || inputTokens < cachedInputTokens) return false;
  // Legacy Codex queue rows stored input inclusive of cache reads, while
  // total_tokens remained input + output. Canonical rows keep input as pure
  // non-cached input, so cache-heavy legacy rows can be identified by this
  // exact invariant.
  return totalTokens === inputTokens + outputTokens;
}

function normalizeQueueRow(row) {
  let normalized = row;
  if (isLegacyInclusiveCodexRow(normalized)) {
    normalized = {
      ...normalized,
      input_tokens:
        Number(normalized.input_tokens || 0) - Number(normalized.cached_input_tokens || 0),
    };
  }
  // Legacy Cursor rows from versions ≤ 0.26.5 wrote billable_total_tokens = 0
  // for "Included in Pro" / "Enterprise" / "no charge" records (kind-based
  // gating in cursor-config.js#normalizeCursorUsage). The dashboard headline
  // sums billable_total_tokens across sources, so those rows silently
  // disappeared from the displayed total once any other source contributed
  // non-zero billable usage (GitHub issue #106). Treat billing and usage as
  // orthogonal: bump billable up to total_tokens at read time so historical
  // queue.jsonl entries render correctly without requiring a file rewrite.
  // Antigravity had the same symptom from e69e2746a (billable deleted during
  // the O(N) refactoring, leaving 167 local rows with billable=0 until the
  // parser fix). Apply the same read-time healing so upgraded installs show
  // correct heatmap / rolling numbers without a queue rewrite.
  const sourceName = String(normalized.source || "").toLowerCase();
  if (sourceName === "cursor" || sourceName === "antigravity") {
    const totalTokens = Number(normalized.total_tokens || 0);
    const billable = Number(normalized.billable_total_tokens || 0);
    if (totalTokens > 0 && billable < totalTokens) {
      normalized = { ...normalized, billable_total_tokens: totalTokens };
    }
  }
  return normalized;
}

const readQueueData = createAsyncQueueReader({
  label: "readQueueData",
  parseRow(row) {
    if (isSupersededHourlySnapshot(row)) {
      delete row.kind;
      delete row.superseded_hourly;
    } else if (row?.kind === "account_session_state" || row?.kind === "account_sync_watermark") return null;
    return {
      key: `${row.source || ""}|${row.model || ""}|${row.hour_start || ""}`,
      row: normalizeQueueRow(row),
    };
  },
});

function rowDayKey(row, timeZoneContext) {
  const hs = row.hour_start;
  if (!hs) return "";
  if (
    timeZoneContext &&
    (timeZoneContext.timeZone || Number.isFinite(timeZoneContext.offsetMinutes))
  ) {
    const key = getZonedDayKey(hs, timeZoneContext);
    if (key) return key;
  }
  return hs.slice(0, 10);
}

function aggregateByDay(rows, timeZoneContext = null) {
  const normalizedRows = Array.isArray(rows) ? rows : [];
  const cacheKey = timeZoneContextKey(timeZoneContext || {});
  let cachedByTimeZone = dailyAggregationCache.get(normalizedRows);
  if (cachedByTimeZone?.has(cacheKey)) {
    const cached = cachedByTimeZone.get(cacheKey);
    // Touch the entry so the small per-queue map behaves as an LRU.
    cachedByTimeZone.delete(cacheKey);
    cachedByTimeZone.set(cacheKey, cached);
    return cached;
  }

  if (!cachedByTimeZone) {
    cachedByTimeZone = new Map();
    dailyAggregationCache.set(normalizedRows, cachedByTimeZone);
  }
  const pending = buildDailyAggregates(normalizedRows, timeZoneContext).then((daily) => {
    // Pricing can refresh while a large aggregation yields. Rebuild consistently
    // with the current catalog instead of publishing a mix of two revisions.
    if (cacheKey !== timeZoneContextKey(timeZoneContext || {})) {
      cachedByTimeZone.delete(cacheKey);
      return aggregateByDay(normalizedRows, timeZoneContext);
    }
    return daily;
  }).catch((error) => {
    if (cachedByTimeZone.get(cacheKey) === pending) cachedByTimeZone.delete(cacheKey);
    throw error;
  });
  // Share both completed and in-flight aggregates across summary/daily/heatmap.
  boundedCacheSet(cachedByTimeZone, cacheKey, pending, MAX_TIME_ZONE_CACHE_ENTRIES);
  return pending;
}

async function buildDailyAggregates(normalizedRows, timeZoneContext) {
  const byDay = new Map();
  let processed = 0;
  for (const row of normalizedRows) {
    if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
    if (!row.hour_start) continue;
    const day = rowDayKey(row, timeZoneContext);
    if (!day) continue;
    if (!byDay.has(day)) {
      byDay.set(day, {
        day,
        total_tokens: 0,
        billable_total_tokens: 0,
        total_cost_usd: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
        conversation_count: 0,
      });
    }
    const a = byDay.get(day);
    a.total_tokens += row.total_tokens || 0;
    a.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
    a.total_cost_usd += computeRowCost(row);
    a.input_tokens += row.input_tokens || 0;
    a.output_tokens += row.output_tokens || 0;
    a.cached_input_tokens += row.cached_input_tokens || 0;
    a.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
    a.reasoning_output_tokens += row.reasoning_output_tokens || 0;
    a.conversation_count += row.conversation_count || 0;

    if (!a.models) {
      a.models = {};
    }
    const model = row.model || "unknown";
    a.models[model] = (a.models[model] || 0) + (row.total_tokens || 0);
  }
  const daily = Array.from(byDay.values()).sort((a, b) => compareCodeUnits(a.day, b.day));
  return daily;
}

function buildCodexCategoryFallbackFromQueue(queueRows, { from, to, timeZoneContext }) {
  const totals = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
  let conversationCount = 0;

  for (const row of queueRows || []) {
    if ((row?.source || "") !== "codex") continue;
    if (!row.hour_start) continue;
    const day = rowDayKey(row, timeZoneContext);
    if (from && day < from) continue;
    if (to && day > to) continue;
    totals.input_tokens += Number(row.input_tokens || 0);
    totals.cached_input_tokens += Number(row.cached_input_tokens || 0);
    totals.cache_creation_input_tokens += Number(row.cache_creation_input_tokens || 0);
    totals.output_tokens += Number(row.output_tokens || 0);
    totals.reasoning_output_tokens += Number(row.reasoning_output_tokens || 0);
    totals.total_tokens += Number(row.total_tokens || 0);
    conversationCount += Number(row.conversation_count || 0);
  }

  return {
    source: "codex",
    scope: "supported",
    breakdown_status: "queue_fallback",
    totals,
    session_count: 0,
    message_count: conversationCount,
    fallback: "queue_totals",
    message_breakdown: {
      categories: [
        {
          key: "user_input",
          name: "User input",
          totals: {
            input_tokens: totals.input_tokens,
            cached_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            total_tokens: totals.input_tokens,
          },
        },
        {
          key: "conversation_history",
          name: "Conversation history",
          totals: {
            input_tokens: 0,
            cached_input_tokens: totals.cached_input_tokens,
            cache_creation_input_tokens: totals.cache_creation_input_tokens,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            total_tokens: totals.cached_input_tokens + totals.cache_creation_input_tokens,
          },
        },
        {
          key: "assistant_response",
          name: "Assistant response",
          totals: {
            input_tokens: 0,
            cached_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: Math.max(0, totals.output_tokens - totals.reasoning_output_tokens),
            reasoning_output_tokens: 0,
            total_tokens: Math.max(0, totals.output_tokens - totals.reasoning_output_tokens),
          },
        },
      ].sort((a, b) => Number(b.totals.total_tokens || 0) - Number(a.totals.total_tokens || 0)),
      privacy: {
        includes_content: false,
        note: "Queue fallback includes aggregated token categories only; message text is never returned.",
      },
    },
    tool_calls_breakdown: {
      total_calls: 0,
      tools: [],
      categories: [],
      tools_total: 0,
      privacy: {
        includes_inputs: false,
        note: "Codex rollout sessions were unavailable; totals come from TokenTracker queue rows.",
      },
    },
    exec_command_breakdown: {
      by_type: [],
      by_exit: [],
    },
  };
}

function getRequestedUsageScope(url) {
  if (url.searchParams.get("include_account_level") === "1") return "all";
  return normalizeUsageScope(url.searchParams.get("scope"));
}

// ── Local achievements ───────────────────────────────────────────────────────
// Local-only badges (the cloud nine live in scripts/ops/user-badges.sql).
// Thresholds are ordered bronze → silver → gold → diamond. This module is the
// single server-side home for LOCAL thresholds; the dashboard renders whatever
// the payload says and embeds none of these numbers.
const LOCAL_BADGE_THRESHOLDS = {
  project_hopper: [3, 5, 10, 20], // distinct projects
  project_devotion: [1000000, 10000000, 100000000, 1000000000], // max tokens in one project
  night_owl: [5, 20, 60, 150], // active hour buckets between 00:00–05:59 local
};

const LOCAL_TIER_KEYS = ["bronze", "silver", "gold", "diamond"];

/**
 * Compute the local badge set from deduped queue rows.
 * Rows are replayed in hour_start order so each tier's `achieved` timestamp is
 * the hour at which the running metric first crossed that threshold. Local
 * time (night_owl) follows the caller's tz query params like every other
 * usage endpoint.
 */
function computeLocalAchievements(queueRows, projectRows, { timeZoneContext } = {}) {
  const sortByHour = (rows) =>
    rows
      .filter((row) => row && row.hour_start)
      .slice()
      .sort((a, b) => compareCodeUnits(String(a.hour_start), String(b.hour_start)));

  const trackers = {
    project_hopper: { value: 0, achieved: {}, meta: {} },
    project_devotion: { value: 0, achieved: {}, meta: {} },
    night_owl: { value: 0, achieved: {}, meta: {} },
  };

  const bump = (badgeId, newValue, atIso, meta) => {
    const tracker = trackers[badgeId];
    if (newValue <= tracker.value) return;
    tracker.value = newValue;
    if (meta) tracker.meta = meta;
    const thresholds = LOCAL_BADGE_THRESHOLDS[badgeId];
    for (let i = 0; i < thresholds.length; i += 1) {
      const tierKey = LOCAL_TIER_KEYS[i];
      if (newValue >= thresholds[i] && !tracker.achieved[tierKey]) {
        tracker.achieved[tierKey] = atIso;
      }
    }
  };

  const seenProjects = new Set();
  const perProjectTokens = new Map();
  for (const row of sortByHour(projectRows || [])) {
    const projectKey = row.project_key;
    const tokens = Number(row.total_tokens || 0);
    if (!projectKey || tokens <= 0) continue;
    if (!seenProjects.has(projectKey)) {
      seenProjects.add(projectKey);
      bump("project_hopper", seenProjects.size, row.hour_start);
    }
    const running = (perProjectTokens.get(projectKey) || 0) + tokens;
    perProjectTokens.set(projectKey, running);
    if (running > trackers.project_devotion.value) {
      bump("project_devotion", running, row.hour_start, { project_key: projectKey });
    }
  }

  const nightHours = new Set();
  for (const row of sortByHour(queueRows || [])) {
    if (Number(row.total_tokens || 0) <= 0) continue;
    if (nightHours.has(row.hour_start)) continue;
    const parts = getZonedParts(row.hour_start, timeZoneContext || {});
    if (!parts || parts.hour >= 6) continue;
    nightHours.add(row.hour_start);
    bump("night_owl", nightHours.size, row.hour_start);
  }

  return Object.entries(LOCAL_BADGE_THRESHOLDS).map(([badgeId, thresholds]) => {
    const tracker = trackers[badgeId];
    let tier = 0;
    for (let i = 0; i < thresholds.length; i += 1) {
      if (tracker.value >= thresholds[i]) tier = i + 1;
    }
    return {
      id: badgeId,
      tier,
      metric_value: tracker.value,
      thresholds: thresholds.slice(),
      lower_is_better: false,
      next_threshold: tier >= 4 ? null : thresholds[tier],
      achieved: {
        bronze: tracker.achieved.bronze || null,
        silver: tracker.achieved.silver || null,
        gold: tracker.achieved.gold || null,
        diamond: tracker.achieved.diamond || null,
      },
      meta: tracker.meta,
    };
  });
}

function getTimeZoneContext(url) {
  const tz = String(url.searchParams.get("tz") || "").trim();
  const rawOffset = Number(url.searchParams.get("tz_offset_minutes"));
  return {
    timeZone: tz || null,
    offsetMinutes: Number.isFinite(rawOffset) ? Math.trunc(rawOffset) : null,
  };
}

function resolveZonedEntry(date, { timeZone, offsetMinutes } = {}) {
  const isStringKey = typeof date === "string" && date.length > 0;
  const hasExplicitZone = Boolean(timeZone) || Number.isFinite(offsetMinutes);
  const zoneKey = isStringKey && hasExplicitZone
    ? `${timeZone || ""}|${Number.isFinite(offsetMinutes) ? Math.trunc(offsetMinutes) : ""}`
    : null;
  let zoneEntries = zoneKey ? zonedTimestampCache.get(zoneKey) : null;
  if (zoneEntries && zoneEntries.has(date)) {
    const hit = zoneEntries.get(date);
    zoneEntries.delete(date);
    zoneEntries.set(date, hit);
    return hit;
  }

  const dt = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(dt.getTime())) return null;

  let resolvedParts = null;
  let cacheable = false;
  if (timeZone && typeof Intl !== "undefined" && Intl.DateTimeFormat) {
    try {
      let formatter;
      if (zonedPartsFormatters.has(timeZone)) {
        formatter = zonedPartsFormatters.get(timeZone);
      } else {
        try {
          formatter = new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
          });
        } catch {
          // Cache invalid zone ids too; otherwise a bad local query would
          // throw once per queue row before falling back to its fixed offset.
          formatter = null;
        }
        boundedCacheSet(
          zonedPartsFormatters,
          timeZone,
          formatter,
          MAX_TIME_ZONE_CACHE_ENTRIES,
        );
      }
      if (formatter) {
        const parts = formatter.formatToParts(dt);
        let year = NaN;
        let month = NaN;
        let day = NaN;
        let hour = NaN;
        let minute = NaN;
        let second = NaN;
        for (let i = 0; i < parts.length; i += 1) {
          const part = parts[i];
          if (!part || !part.value) continue;
          if (part.type === "year") year = Number(part.value);
          else if (part.type === "month") month = Number(part.value);
          else if (part.type === "day") day = Number(part.value);
          else if (part.type === "hour") hour = Number(part.value);
          else if (part.type === "minute") minute = Number(part.value);
          else if (part.type === "second") second = Number(part.value);
        }
        if (
          Number.isFinite(year) &&
          Number.isFinite(month) &&
          Number.isFinite(day) &&
          Number.isFinite(hour) &&
          Number.isFinite(minute) &&
          Number.isFinite(second)
        ) {
          resolvedParts = { year, month, day, hour, minute, second };
          cacheable = true;
        }
      }
    } catch (_e) {
      // fall through
    }
  }

  if (!resolvedParts && Number.isFinite(offsetMinutes)) {
    const shifted = new Date(dt.getTime() + offsetMinutes * 60 * 1000);
    resolvedParts = {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
    };
    cacheable = true;
  }

  if (!resolvedParts) {
    resolvedParts = {
      year: dt.getFullYear(),
      month: dt.getMonth() + 1,
      day: dt.getDate(),
      hour: dt.getHours(),
      minute: dt.getMinutes(),
      second: dt.getSeconds(),
    };
  }

  const entry = {
    parts: resolvedParts,
    dayKey: `${resolvedParts.year}-${String(resolvedParts.month).padStart(2, "0")}-${String(resolvedParts.day).padStart(2, "0")}`,
  };
  if (zoneKey && cacheable) {
    if (!zoneEntries) {
      zoneEntries = new Map();
      boundedCacheSet(zonedTimestampCache, zoneKey, zoneEntries, MAX_TIME_ZONE_CACHE_ENTRIES);
    }
    boundedCacheSet(zoneEntries, date, entry, MAX_ZONED_TIMESTAMP_CACHE_ENTRIES);
  }
  return entry;
}

function getZonedParts(date, timeZoneContext = {}) {
  const entry = resolveZonedEntry(date, timeZoneContext);
  return entry ? { ...entry.parts } : null;
}

function getZonedDayKey(date, timeZoneContext = {}) {
  const entry = resolveZonedEntry(date, timeZoneContext);
  return entry ? entry.dayKey : "";
}

function formatPartsDayKey(parts) {
  if (!parts) return "";
  return `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

// Compare local wall-clock labels. This keeps both occurrences of a repeated
// DST hour and handles fractional offsets without inventing sub-bucket usage.
function localTimeFilter(url) {
  const raw = url.searchParams.get("time_window");
  if (!raw) return null;
  const [start, end, ...rest] = raw.split("/");
  const valid = (value, allowMidnight) => {
    if (!/^\d{4}-\d{2}-\d{2}T(?:(?:[01]\d|2[0-3]):(?:00|30)|24:00)$/.test(value)) return false;
    if (!allowMidnight && value.endsWith("T24:00")) return false;
    const date = value.slice(0, 10);
    const ms = Date.parse(date + "T00:00:00Z");
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
  };
  if (rest.length || !valid(start, false) || !valid(end, true) || start >= end) return false;
  const zone = getTimeZoneContext(url);
  return row => {
    const entry = resolveZonedEntry(row.hour_start, zone);
    if (!entry) return false;
    const time = entry.dayKey + "T" + String(entry.parts.hour).padStart(2, "0") + ":" + String(entry.parts.minute).padStart(2, "0");
    return time >= start && time < end;
  };
}

async function aggregateHourlyByDay(rows, dayKey, timeZoneContext) {
  const byHour = new Map();
  let processed = 0;
  for (const row of rows) {
    if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
    if (!row.hour_start) continue;
    const entry = resolveZonedEntry(row.hour_start, timeZoneContext || {});
    if (!entry || entry.dayKey !== dayKey) continue;
    const hourKey = `${dayKey}T${String(entry.parts.hour).padStart(2, "0")}:00:00`;
    if (!byHour.has(hourKey)) {
      byHour.set(hourKey, {
        hour: hourKey,
        total_tokens: 0,
        billable_total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
        conversation_count: 0,
      });
    }
    const bucket = byHour.get(hourKey);
    bucket.total_tokens += row.total_tokens || 0;
    bucket.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
    bucket.input_tokens += row.input_tokens || 0;
    bucket.output_tokens += row.output_tokens || 0;
    bucket.cached_input_tokens += row.cached_input_tokens || 0;
    bucket.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
    bucket.reasoning_output_tokens += row.reasoning_output_tokens || 0;
    bucket.conversation_count += row.conversation_count || 0;

    if (!bucket.models) {
      bucket.models = {};
    }
    const model = row.model || "unknown";
    bucket.models[model] = (bucket.models[model] || 0) + (row.total_tokens || 0);
  }
  return Array.from(byHour.values()).sort((a, b) => compareCodeUnits(a.hour, b.hour));
}

// ---------------------------------------------------------------------------
// Usage payload builders
// ---------------------------------------------------------------------------
// One function per local usage endpoint, from queue rows to the response body
// (without scope fields). The account view reuses them to price this device's
// not-yet-uploaded usage exactly as the local view does.

function withUsageScope(payload, scope, excludedSources) {
  return { ...payload, scope, excluded_sources: excludedSources };
}

async function buildUsageSummaryPayload(rows, url, rollingRows = rows) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const timeZoneContext = getTimeZoneContext(url);
  const allDaily = await aggregateByDay(rollingRows, timeZoneContext);
  const selected = rollingRows === rows ? allDaily : await aggregateByDay(rows, timeZoneContext);
  const daily = selected.filter((d) => d.day >= from && d.day <= to);
  const totals = daily.reduce(
    (acc, r) => {
      acc.total_tokens += r.total_tokens;
      acc.billable_total_tokens += r.billable_total_tokens;
      acc.total_cost_usd += r.total_cost_usd || 0;
      acc.input_tokens += r.input_tokens;
      acc.output_tokens += r.output_tokens;
      acc.cached_input_tokens += r.cached_input_tokens;
      acc.cache_creation_input_tokens += r.cache_creation_input_tokens;
      acc.reasoning_output_tokens += r.reasoning_output_tokens;
      acc.conversation_count += r.conversation_count;
      return acc;
    },
    { total_tokens: 0, billable_total_tokens: 0, total_cost_usd: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, conversation_count: 0 },
  );
  const totalCost = totals.total_cost_usd;

  const todayParts = getZonedParts(new Date(), timeZoneContext);
  const todayStr = formatPartsDayKey(todayParts) || new Date().toISOString().slice(0, 10);

  const shiftDay = (dayStr, delta) => {
    const d = new Date(`${dayStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
  };
  const collectDays = (n) => {
    const out = [];
    for (let i = n - 1; i >= 0; i--) {
      const ds = shiftDay(todayStr, -i);
      const dd = allDaily.find((x) => x.day === ds);
      if (dd) out.push(dd);
    }
    return out;
  };
  const sumDays = (days) =>
    days.reduce((a, r) => {
      a.billable_total_tokens += r.billable_total_tokens;
      a.conversation_count += r.conversation_count;
      return a;
    }, { billable_total_tokens: 0, conversation_count: 0 });

  const l7 = collectDays(7);
  const l30 = collectDays(30);
  const l7t = sumDays(l7);
  const l30t = sumDays(l30);
  const l7fromStr = shiftDay(todayStr, -6);
  const l30fromStr = shiftDay(todayStr, -29);

  return {
    from, to, days: daily.length,
    totals: { ...totals, total_cost_usd: totalCost.toFixed(6) },
    rolling: {
      last_7d: { from: l7fromStr, to: todayStr, active_days: l7.length, totals: l7t },
      last_30d: { from: l30fromStr, to: todayStr, active_days: l30.length, totals: l30t, avg_per_active_day: l30.length > 0 ? Math.round(l30t.billable_total_tokens / l30.length) : 0 },
    },
  };
}

async function buildUsageDailyPayload(rows, url) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const timeZoneContext = getTimeZoneContext(url);
  const daily = (await aggregateByDay(rows, timeZoneContext)).filter((d) => d.day >= from && d.day <= to);
  return { from, to, data: daily };
}

async function buildUsageHeatmapPayload(rows, url) {
  const weeks = parseInt(url.searchParams.get("weeks") || "52", 10);
  const timeZoneContext = getTimeZoneContext(url);
  const daily = await aggregateByDay(rows, timeZoneContext);
  const todayParts = getZonedParts(new Date(), timeZoneContext);
  const todayStr = formatPartsDayKey(todayParts) || new Date().toISOString().slice(0, 10);
  const end = new Date(`${todayStr}T00:00:00Z`);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - weeks * 7 + 1);
  const from = start.toISOString().slice(0, 10);
  const to = end.toISOString().slice(0, 10);
  const byDay = new Map(daily.map((d) => [d.day, d]));

  const allValues = daily.map((d) => d.billable_total_tokens).filter((v) => v > 0);
  const maxValue = allValues.length > 0 ? Math.max(...allValues) : 0;
  const calcLevel = (v) => {
    if (v <= 0) return 0;
    if (maxValue === 0) return 1;
    const r = v / maxValue;
    if (r <= 0.25) return 1;
    if (r <= 0.5) return 2;
    if (r <= 0.75) return 3;
    return 4;
  };

  // Build cells and group into weeks (array of 7-cell arrays) for the dashboard
  const cells = [];
  const cursor = new Date(start);
  while (cursor <= end) {
    const day = cursor.toISOString().slice(0, 10);
    const data = byDay.get(day);
    const billable = data?.billable_total_tokens || 0;
    cells.push({ day, total_tokens: data?.total_tokens || 0, billable_total_tokens: billable, level: calcLevel(billable), models: data?.models || null });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const weeksArr = [];
  for (let i = 0; i < cells.length; i += 7) {
    weeksArr.push(cells.slice(i, i + 7));
  }

  let totalCostUsd = 0;
  for (const d of daily) {
    if (d.day >= from && d.day <= to) {
      totalCostUsd += d.total_cost_usd || 0;
    }
  }

  return {
    from,
    to,
    week_starts_on: "sun",
    active_days: cells.filter((c) => c.billable_total_tokens > 0).length,
    streak_days: 0,
    weeks: weeksArr,
    total_cost_usd: totalCostUsd
  };
}

async function buildUsageModelBreakdownPayload(rows, url) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const timeZoneContext = getTimeZoneContext(url);
  const pricingRevision = getPricingRevision();
  const bySource = new Map();
  let processed = 0;
  for (const row of rows) {
    if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
    if (!row.hour_start) continue;
    const day = rowDayKey(row, timeZoneContext);
    if (day < from || day > to) continue;
    const src = row.source || "unknown";
    const mdl = row.model || "unknown";
    if (!bySource.has(src))
      bySource.set(src, { source: src, source_scope: getSourceScope(src), totals: { total_tokens: 0, billable_total_tokens: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, conversation_count: 0, total_cost_usd: "0" }, models: new Map() });
    const sa = bySource.get(src);
    sa.totals.total_tokens += row.total_tokens || 0;
    sa.totals.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
    sa.totals.input_tokens += row.input_tokens || 0;
    sa.totals.output_tokens += row.output_tokens || 0;
    sa.totals.cached_input_tokens += row.cached_input_tokens || 0;
    sa.totals.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
    sa.totals.reasoning_output_tokens += row.reasoning_output_tokens || 0;
    // Request-only sources (#948: credit-billed transcripts that report no
    // tokens) carry their activity solely as conversation_count — thread it
    // through so the dashboard can surface "0 tokens / N requests".
    sa.totals.conversation_count += row.conversation_count || 0;
    if (!sa.models.has(mdl))
      sa.models.set(mdl, { model: mdl, model_id: mdl, pricing: getModelPricingInfo(mdl, { source: src }), totals: { total_tokens: 0, billable_total_tokens: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, conversation_count: 0, total_cost_usd: "0" } });
    const ma = sa.models.get(mdl);
    if (hasUnknownBackendCost(row)) ma.pricing = getModelPricingInfo(mdl, row);
    const coverage = normalizeCostCoverage(row.cost_coverage);
    const reportedCost = coverage ? coverage.reported_events > 0 : ["grok", "cline"].includes(src) && Number(row.total_cost_usd) > 0;
    const costSource = reportedCost && coverage?.missing_events > 0 ? "mixed"
      : coverage?.allocated_events > 0 ? "allocated" : reportedCost ? "provider_reported" : "model_pricing";
    if (coverage?.allocated_events > 0) ma.has_allocated_cost = true;
    ma.cost_source = ma.cost_source && ma.cost_source !== costSource ? "mixed" : costSource;
    ma.totals.total_tokens += row.total_tokens || 0;
    ma.totals.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
    ma.totals.input_tokens += row.input_tokens || 0;
    ma.totals.output_tokens += row.output_tokens || 0;
    ma.totals.cached_input_tokens += row.cached_input_tokens || 0;
    ma.totals.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
    ma.totals.reasoning_output_tokens += row.reasoning_output_tokens || 0;
    ma.totals.conversation_count += row.conversation_count || 0;
    // Price each row, exactly as aggregateByDay does for the hero (#653).
    // computeRowCost is not linear for models with a Fast tier or
    // long-context rates: priority_* / long_context_* mark a subset of the
    // base columns rather than adding volume, so they survive only while the
    // row is intact. Summing the base columns first and pricing once silently
    // dropped every premium — same tokens, fewer dollars than the hero.
    ma.totals.total_cost_usd = Number(ma.totals.total_cost_usd || 0) + computeRowCost(row);
    // Surface the Fast/Ultrafast split (issue 886): per-tier cost allocation
    // plus the observed subset token columns. Tier costs and the implicit
    // standard tier (total minus both) always add up to total_cost_usd.
    const tierCosts = computeRowTierCosts(row);
    ma.totals.priority_cost_usd = Number(ma.totals.priority_cost_usd || 0) + tierCosts.priority;
    ma.totals.ultrafast_cost_usd = Number(ma.totals.ultrafast_cost_usd || 0) + tierCosts.ultrafast;
    for (const prefix of SPEED_TIER_SUBSET_PREFIXES) {
      for (const field of SPEED_TIER_SUBSET_TOKEN_FIELDS) {
        const key = `${prefix}${field}`;
        ma.totals[key] = (ma.totals[key] || 0) + (Number(row[key]) || 0);
      }
    }
  }
  if (pricingRevision !== getPricingRevision()) return buildUsageModelBreakdownPayload(rows, url);

  const sources = Array.from(bySource.values()).map((s) => {
    s.models = Array.from(s.models.values())
      .map((m) => ({
        ...m,
        totals: {
          ...m.totals,
          total_cost_usd: Number(m.totals.total_cost_usd || 0).toFixed(6),
          priority_cost_usd: Number(m.totals.priority_cost_usd || 0).toFixed(6),
          ultrafast_cost_usd: Number(m.totals.ultrafast_cost_usd || 0).toFixed(6),
        },
      }))
      .sort((a, b) => b.totals.total_tokens - a.totals.total_tokens);
    const sourceCost = s.models.reduce((sum, m) => sum + Number(m.totals.total_cost_usd), 0);
    s.totals.total_cost_usd = sourceCost.toFixed(6);
    return s;
  });

  return {
    from, to, days: 0, sources,
    pricing: { model: "per-model", pricing_mode: "per_token_type", source: "litellm", effective_from: new Date().toISOString().slice(0, 10) },
  };
}

async function buildUsageHourlyPayload(rows, url) {
  const day = url.searchParams.get("day") || new Date().toISOString().slice(0, 10);
  const timeZoneContext = getTimeZoneContext(url);
  const data = await aggregateHourlyByDay(rows, day, timeZoneContext);
  return { day, data };
}

async function buildUsageMonthlyPayload(rows, url) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const timeZoneContext = getTimeZoneContext(url);
  const byMonth = new Map();
  let processed = 0;
  for (const row of rows) {
    if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
    if (!row.hour_start) continue;
    const day = rowDayKey(row, timeZoneContext);
    if (!day || day < from || day > to) continue;
    const month = day.slice(0, 7);
    if (!byMonth.has(month))
      byMonth.set(month, { month, total_tokens: 0, billable_total_tokens: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, conversation_count: 0 });
    const a = byMonth.get(month);
    a.total_tokens += row.total_tokens || 0;
    a.billable_total_tokens += row.billable_total_tokens ?? row.total_tokens ?? 0;
    a.input_tokens += row.input_tokens || 0;
    a.output_tokens += row.output_tokens || 0;
    a.cached_input_tokens += row.cached_input_tokens || 0;
    a.cache_creation_input_tokens += row.cache_creation_input_tokens || 0;
    a.reasoning_output_tokens += row.reasoning_output_tokens || 0;
    a.conversation_count += row.conversation_count || 0;

    if (!a.models) {
      a.models = {};
    }
    const model = row.model || "unknown";
    a.models[model] = (a.models[model] || 0) + (row.total_tokens || 0);
  }
  return { from, to, data: Array.from(byMonth.values()).sort((a, b) => compareCodeUnits(a.month, b.month)) };
}

const USAGE_PAYLOAD_BUILDERS = {
  "tokentracker-usage-summary": buildUsageSummaryPayload,
  "tokentracker-usage-daily": buildUsageDailyPayload,
  "tokentracker-usage-heatmap": buildUsageHeatmapPayload,
  "tokentracker-usage-model-breakdown": buildUsageModelBreakdownPayload,
  "tokentracker-usage-hourly": buildUsageHourlyPayload,
  "tokentracker-usage-monthly": buildUsageMonthlyPayload,
};

// ---------------------------------------------------------------------------
// Sync helper
// ---------------------------------------------------------------------------

// Only send stable, allowlisted codes to native UI. Match before trimming
// stderr: a later provider warning can push the first one out of the tail.
function localSyncWarnings(stderr) {
  const text = String(stderr || "");
  const notices = [];
  if (/^Qoder(?: CN)? \(new\) sync: \d+ session paths? could not be read\b/m.test(text)) {
    notices.push("qoder_unreadable");
  }
  if (/^Cursor sync: /m.test(text)) notices.push("cursor_export_failed");
  return notices;
}

function trimOutput(value, max = 4000) {
  const t = String(value || "");
  return t.length <= max ? t : t.slice(t.length - max);
}

function normalizeRemoteHttpBaseUrl(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch (_e) {
    return null;
  }
}

function resolveAllowedInsforgeBaseUrl(value, runtime = resolveRuntimeConfig()) {
  const requested = normalizeRemoteHttpBaseUrl(value);
  if (!requested) return null;

  return requested === normalizeRemoteHttpBaseUrl(runtime.baseUrl) ? requested : null;
}

function parseCookieHeader(value) {
  const out = new Map();
  if (typeof value !== "string" || !value.trim()) return out;
  for (const part of value.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 1) continue;
    const key = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (key) out.set(key, rawValue);
  }
  return out;
}

const LOCAL_HOST_DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PRODUCTION_HOSTNAMES = new Set(["tokentracker.cc", "www.tokentracker.cc"]);

function normalizeHostToken(hostname) {
  if (typeof hostname !== "string") return null;
  if (/[\u0000-\u001f\u007f]/.test(hostname)) return null;
  const raw = hostname.trim().toLowerCase();
  if (!raw || /[\s@/?#\\]/.test(raw)) return null;
  if (raw === "::1" || raw === "[::1]") return "::1";
  if (raw.includes(":")) return null;
  const h = raw.endsWith(".") ? raw.slice(0, -1) : raw;
  if (!h || h.startsWith(".") || h.endsWith(".") || h.includes("..") || h.length > 253) return null;
  return h;
}

function isBuiltinLoopbackHostname(hostname) {
  const h = normalizeHostToken(hostname);
  if (!h) return false;
  if (h === "127.0.0.1" || h === "::1" || h === "localhost") return true;
  if (!h.endsWith(".localhost")) return false;
  const prefix = h.slice(0, -".localhost".length);
  if (!prefix) return false;
  return prefix.split(".").every((label) => LOCAL_HOST_DNS_LABEL_RE.test(label));
}

function normalizeLocalHostAlias(value) {
  const h = normalizeHostToken(value);
  if (!h) return null;
  if (PRODUCTION_HOSTNAMES.has(h)) return null;
  if (/^\d+(?:\.\d+){3}$/.test(h) && h !== "127.0.0.1") return null;
  if (h === "::1") return "::1";
  if (!h.split(".").every((label) => LOCAL_HOST_DNS_LABEL_RE.test(label))) return null;
  return h;
}

function parseLocalHosts(input) {
  let items;
  if (typeof input === "string") {
    items = input.split(",");
  } else if (Array.isArray(input)) {
    items = input;
  } else {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const normalized = normalizeLocalHostAlias(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function isLoopbackHostname(hostname, { localHosts = [] } = {}) {
  const h = normalizeHostToken(hostname);
  if (!h) return false;
  if (isBuiltinLoopbackHostname(h)) return true;
  return parseLocalHosts(localHosts).includes(h);
}

function hasAllowedLoopbackOrigin(headers = {}, { localHosts = [] } = {}) {
  const h = headers && typeof headers === "object" ? headers : {};
  const candidates = [h.origin, h.Origin, h.referer, h.Referer];
  for (const raw of candidates) {
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "string" || !raw.trim() || /[\u0000-\u001f\u007f]/.test(raw)) return false;
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" || url.username || url.password) return false;
      if (!isLoopbackHostname(url.hostname, { localHosts })) return false;
    } catch (_e) {
      return false;
    }
  }
  return true;
}

function isAllowedHostToken(rawHost, { localHosts = [] } = {}) {
  if (typeof rawHost !== "string" || !rawHost) return false;
  if (/[\s@/?#\\]/.test(rawHost) || /[\u0000-\u001f\u007f]/.test(rawHost)) return false;
  try {
    const parsed = new URL(`http://${rawHost}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return false;
    }
    return isLoopbackHostname(parsed.hostname, { localHosts });
  } catch (_e) {
    return false;
  }
}

function isAllowedHostHeader(headers = {}, { localHosts = [] } = {}) {
  const h = headers && typeof headers === "object" ? headers : {};
  const hostCandidates = [h.host, h.Host];
  for (const rawHost of hostCandidates) {
    if (rawHost === undefined || rawHost === null) continue;
    if (!isAllowedHostToken(rawHost, { localHosts })) return false;
  }
  const forwardedCandidates = [h["x-forwarded-host"], h["X-Forwarded-Host"]];
  for (const rawForwarded of forwardedCandidates) {
    if (rawForwarded === undefined || rawForwarded === null) continue;
    if (typeof rawForwarded !== "string" || !rawForwarded || /[\u0000-\u001f\u007f]/.test(rawForwarded)) {
      return false;
    }
    const tokens = rawForwarded.split(",");
    for (const token of tokens) {
      if (!isAllowedHostToken(token.trim(), { localHosts })) return false;
    }
  }
  return true;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (!raw.trim()) return resolve({});
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function readBodyLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        reject(new Error(`Request body exceeds ${Math.ceil(maxBytes / 1024 / 1024)} MB`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on("error", (error) => { if (!failed) reject(error); });
  });
}

function runSyncCommand(extraEnv = {}, opts = {}) {
  return new Promise((resolve, reject) => {
    const args = opts.trackerDataDir
      ? ["-e", `require(${JSON.stringify(path.resolve(__dirname, "../commands/sync.js"))}).cmdSync(process.argv.slice(1), ${JSON.stringify({ trackerDataDir: opts.trackerDataDir, home: path.dirname(opts.trackerDataDir), ...(opts.syncContext || {}) })}).catch(e => { console.error(e.message); process.exitCode = 1; })`, "--"]
      : [TRACKER_BIN, "sync"];
    if (opts.auto === true) args.push("--auto");
    if (opts.background === true) args.push("--background");
    if (opts.publishAccount === true) args.push("--publish-account");
    if (opts.allLocalSources === true) args.push("--all-local-sources");
    if (opts.drain === true) args.push("--drain");
    if (opts.waitForLock === true) args.push("--wait-for-lock");
    if (opts.signal?.aborted) { reject(Object.assign(new Error("Account session changed"), { code: "auth_session_changed", status: 409 })); return; }
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env, ...extraEnv,
        ...(extraEnv.TOKENTRACKER_DEVICE_TOKEN ? {
          TOKENTRACKER_INSFORGE_BASE_URL: extraEnv.TOKENTRACKER_INSFORGE_BASE_URL,
          TOKENTRACKER_INSFORGE_ANON_KEY: extraEnv.TOKENTRACKER_INSFORGE_ANON_KEY || "",
        } : {}),
        TOKENTRACKER_LOCAL_SYNC_DEVICE_TOKEN: extraEnv.TOKENTRACKER_DEVICE_TOKEN || "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const cancel = () => child.kill("SIGTERM");
    opts.signal?.addEventListener("abort", cancel, { once: true });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", cancel);
      fn(v);
    };
    child.stdout?.on("data", (c) => {
      stdout += c;
    });
    child.stderr?.on("data", (c) => {
      stderr += c;
    });
    child.on("error", (e) => {
      finish(reject, Object.assign(e, { stdout: trimOutput(stdout), stderr: trimOutput(stderr) }));
    });
    child.on("close", (code) => {
      if (opts.signal?.aborted) { finish(reject, Object.assign(new Error("Account session changed"), { code: "auth_session_changed", status: 409 })); return; }
      const r = { code: code ?? 1, stdout: trimOutput(stdout), stderr: trimOutput(stderr) };
      if (code === 0) {
        // Lock contention exits zero without inspecting any provider.
        // A skipped scan is not evidence that an earlier error has cleared.
        if (/^Sync skipped: (?:lock_busy|lock_debris)\b/m.test(stderr)) r.sync_skipped = true;
        const warnings = localSyncWarnings(stderr);
        if (warnings.length) r.sync_warnings = warnings;
        finish(resolve, r);
        return;
      }
      const error = Object.assign(
        new Error(r.stderr || r.stdout || `exit ${r.code}`),
        r,
      );
      if (/\bSYNC_BUSY\b/.test(`${r.stderr}\n${r.stdout}`)) {
        error.code = "SYNC_BUSY";
      }
      finish(reject, error);
    });
  });
}

// The sync child owns its own lifetime: it holds the sync lock and commits its
// cursors only after the whole scan finishes. Killing it when the HTTP caller
// stops waiting discarded that progress, so a backlog longer than one wait
// window was rescanned and killed on every attempt and never landed. The
// caller gets an answer after `waitMs`; the child keeps running to completion
// and only an explicit abort (account session change) terminates it.
function waitForSyncResponse(syncPromise, waitMs = SYNC_RESPONSE_WAIT_MS) {
  let tid;
  const expired = new Promise((_, reject) => {
    tid = setTimeout(() => reject(Object.assign(
      new Error("Sync is still running in the background"),
      { code: "SYNC_RUNNING", status: 503 },
    )), waitMs);
  });
  return Promise.race([syncPromise, expired]).finally(() => clearTimeout(tid));
}

// ---------------------------------------------------------------------------
// Project detection helpers
// ---------------------------------------------------------------------------

function parseGitUrl(url) {
  if (!url) return null;
  const ssh = url.match(/git@[^:]+:([^/]+)\/(.+?)(?:\.git)?$/);
  if (ssh) return { owner: ssh[1], repo: ssh[2] };
  const http = url.match(/https?:\/\/[^/]+\/([^/]+)\/(.+?)(?:\.git)?$/);
  if (http) return { owner: http[1], repo: http[2] };
  return null;
}

function extractProjectFromCwd(cwd) {
  const home = os.homedir();
  if (!cwd || cwd === home) return null;
  const rel = cwd.replace(home + "/", "");
  const parts = rel.split("/").filter((p) => p && !p.startsWith(".") && p !== "ext-global");
  return parts.length > 0 ? parts[0] : null;
}

function scanCodexProjects(projectMap) {
  const dir = path.join(os.homedir(), ".codex", "sessions");
  try {
    for (const year of fs.readdirSync(dir)) {
      const yp = path.join(dir, year);
      if (!fs.statSync(yp).isDirectory()) continue;
      for (const month of fs.readdirSync(yp)) {
        const mp = path.join(yp, month);
        if (!fs.statSync(mp).isDirectory()) continue;
        for (const day of fs.readdirSync(mp)) {
          const dp = path.join(mp, day);
          if (!fs.statSync(dp).isDirectory()) continue;
          const files = fs.readdirSync(dp).filter((f) => f.endsWith(".jsonl"));
          for (const file of files.slice(0, 200)) {
            try {
              const first = fs.readFileSync(path.join(dp, file), "utf8").split("\n")[0];
              const d = JSON.parse(first);
              if (d.git?.repository_url) {
                const p = parseGitUrl(d.git.repository_url);
                if (p) {
                  const key = `${p.owner}/${p.repo}`;
                  if (!projectMap.has(key))
                    projectMap.set(key, {
                      project_key: key,
                      project_ref: d.git.repository_url,
                      count: 0,
                    });
                  projectMap.get(key).count++;
                }
              }
            } catch (_e) {}
          }
        }
      }
    }
  } catch (_e) {}
}

function findSubagentsDirs(dir, depth) {
  const out = [];
  if (depth > 3) return out;
  try {
    for (const item of fs.readdirSync(dir)) {
      const fp = path.join(dir, item);
      if (!fs.statSync(fp).isDirectory()) continue;
      if (item === "subagents") out.push(fp);
      else out.push(...findSubagentsDirs(fp, depth + 1));
    }
  } catch (_e) {}
  return out;
}

function scanClaudeProjects(projectMap) {
  const dir = path.join(os.homedir(), ".claude", "projects");
  try {
    for (const subDir of findSubagentsDirs(dir, 0)) {
      const files = fs.readdirSync(subDir).filter((f) => f.endsWith(".jsonl"));
      for (const file of files.slice(0, 100)) {
        try {
          const first = fs.readFileSync(path.join(subDir, file), "utf8").split("\n")[0];
          if (!first) continue;
          const d = JSON.parse(first);
          const name = extractProjectFromCwd(d.cwd);
          if (name) {
            if (!projectMap.has(name))
              projectMap.set(name, {
                project_key: name,
                project_ref: `file://${d.cwd}`,
                count: 0,
              });
            projectMap.get(name).count++;
          }
        } catch (_e) {}
      }
    }
  } catch (_e) {}
}

// ---------------------------------------------------------------------------
// JSON response helper
// ---------------------------------------------------------------------------

function json(res, data, status) {
  // Usage and cost payloads change on every sync, and cost is re-priced on
  // every read (pricing is applied per request, never stored in the queue) —
  // so a cached response can pin stale costs on screen indefinitely. WebView2
  // caches responses that carry no freshness directive, and the dashboard's
  // local fetch path omits `cache: "no-store"` (only the cloud path sets it).
  // Endpoints that care already set this header by hand; do it once here so
  // every JSON response is covered.
  res.writeHead(status || 200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

// ---------------------------------------------------------------------------
// IP check API proxy: dashboard/src/pages/IpCheckPage.jsx is a native React
// page that calls ip.net.coffee's data endpoints (/api/iprisk, /api/geoip,
// /api/dns/result, /favicons, /claude/status.json). Browser-side fetch can't
// hit them cross-origin from the dashboard, so we reverse-proxy /proxy/ipcheck/*
// to https://ip.net.coffee/* and strip embedding-hostile headers.
// (Previously this proxy also served the upstream HTML page for an iframe;
// the iframe and its HTML-rewrite path have been removed.)
// ---------------------------------------------------------------------------

const IP_CHECK_PROXY_PREFIX = "/proxy/ipcheck";
const IP_CHECK_TARGET = "https://ip.net.coffee";

// HTTP hop-by-hop headers (RFC 7230 §6.1) plus headers undici/fetch manages
// internally. Forwarding any of these to `fetch(...)` either silently breaks
// the request (host being wrong) or, on stricter undici versions like the
// 6.24.1 shipped with Node 22.22.2, throws UND_ERR_INVALID_ARG and turns
// every proxied POST into a 502. Keep this set authoritative for every
// reverse-proxy site in this module.
const HOP_BY_HOP_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "proxy-authorization",
  "proxy-authenticate",
  "proxy-connection",
  "te",
  "trailer",
  "trailers",
]);

// Strip forbidden + hop-by-hop headers when forwarding an inbound request to
// fetch(). Honours the Connection header's named-headers list (RFC 7230 §6.1)
// so values like `Connection: keep-alive, x-custom` also drop x-custom.
function buildProxyHeaders(headers) {
  const entries =
    headers && typeof headers.entries === "function"
      ? Array.from(headers.entries())
      : Object.entries(headers || {});

  const connectionNamed = new Set();
  const normalized = [];
  for (const [rawKey, rawValue] of entries) {
    if (rawValue == null) continue;
    const key = String(rawKey).toLowerCase();
    normalized.push([key, rawValue]);
    if (key === "connection") {
      const values = Array.isArray(rawValue) ? rawValue : [rawValue];
      for (const v of values) {
        String(v)
          .split(",")
          .map((part) => part.trim().toLowerCase())
          .filter(Boolean)
          .forEach((part) => connectionNamed.add(part));
      }
    }
  }

  const out = {};
  for (const [key, rawValue] of normalized) {
    if (HOP_BY_HOP_HEADERS.has(key) || connectionNamed.has(key)) continue;
    if (Array.isArray(rawValue)) {
      const joined = rawValue.filter((e) => e != null).map(String).join(", ");
      if (joined) out[key] = joined;
      continue;
    }
    out[key] = String(rawValue);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main handler factory
// ---------------------------------------------------------------------------

function createLocalApiHandler({ queuePath, serverVersion = null, trackerDataDir: isolatedTrackerDataDir = null, syncContext = null, localHosts = null, whatsNewService = null, githubStarService = null }) {
  const t3QuotaSource = t3QuotaSourceConfig(process.env);
  const githubStar = githubStarService || createGithubStarService();
  const qp = queuePath || resolveQueuePath();
  const localUsage = createLocalUsageTransfer({ queuePath: qp, normalizeRow: normalizeQueueRow,
    identity: () => ({ id: getOrCreateMachineId(qp), name: getSystemDeviceName(), platform: process.platform }) });
  async function scopedQueueRows(queuePath, url, inWindow) {
    const scope = getRequestedUsageScope(url);
    const ownRows = await readQueueData(queuePath);
    const selected = url.searchParams.get("device_id") || "";
    // Only offline IDs select a snapshot; other IDs retain the local fallback.
    const device = selected.startsWith("local:") ? selected : "";
    const allRows = url.pathname.startsWith("/functions/tokentracker-usage-") ? await localUsage.view(ownRows, device) : ownRows;
    const scoped = filterRowsByUsageScope(allRows, scope);
    // ?profile=claude@work (or ?profile=claude for the native ~/.claude)
    // narrows every usage endpoint to that one source.
    const rollingRows = filterRowsByProfile(scoped, url.searchParams.get("profile"));
    let rows = rollingRows;
    if (inWindow) {
      rows = [];
      for (let i = 0; i < rollingRows.length; i++) {
        if (i && i % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
        if (inWindow(rollingRows[i])) rows.push(rollingRows[i]);
      }
    }
    return { scope, allRows, rows, rollingRows, excludedSources: listExcludedSources(allRows, scope) };
  }
  const normalizedServerVersion = typeof serverVersion === "string" ? serverVersion.trim() : "";

  // Server-side cookie relay: captures auth cookies from InsForge cloud responses
  // so that both browser and WKWebView share the same login session via the proxy.
  // Persisted to disk so cookies survive server restarts.
  const csrfRelayCookieName = "insforge_csrf_token";
  let relayCookies = new Map();
  const localAuthToken = crypto.randomBytes(24).toString("hex");
  const trackerDataDir = isolatedTrackerDataDir || path.dirname(qp);
  const { createLimitProfiles, ProfileError } = require("./limit-profiles");
  const limitProfiles = createLimitProfiles({ trackerDir: trackerDataDir });
  const cursorLogin = require("./cursor-login").createCursorLogin({ trackerDir: trackerDataDir });
  const whatsNew = whatsNewService || createWhatsNewService({
    cachePath: path.join(trackerDataDir, "releases-cache.json"),
  });
  const cookiePath = path.join(trackerDataDir, "relay-cookies.json");
  const localSyncDeviceTokenStore = createCloudDeviceTokenStore(path.join(trackerDataDir, "cloud-device-token.json"));
  const localSyncDeviceTokenCache = new Map();
  const localSyncDeviceTokenInflight = new Map();
  let localSyncDeviceTokenUserId = "";
  let localCloudSession = null;
  let localCloudGeneration = 0;
  const activeCloudSyncs = new Set();
  const localSyncDeviceMetadata = new Map();
  const cloudLimits = createCloudLimitsPublisher({
    getRuntime,
    enabled: () => getCloudSyncPref() && require("./cloud-sync-prefs").readCloudSyncEnabled(trackerDataDir),
  });
  function invalidateLocalCloudSession() {
    localCloudGeneration += 1;
    localCloudSession = null;
    for (const controller of activeCloudSyncs) controller.abort();
  }
  function clearLocalSyncDeviceTokenCache(nextOwner) {
    cloudLimits.clear(nextOwner);
    invalidateLocalCloudSession();
    localSyncDeviceMetadata.clear();
    localSyncDeviceTokenCache.clear();
    localSyncDeviceTokenInflight.clear();
    localSyncDeviceTokenStore.clear();
    localSyncDeviceTokenUserId = "";
  }
  function invalidateLocalSyncDeviceToken(token) {
    if (!token) return;
    cloudLimits.invalidate(token);
    for (const [key, value] of localSyncDeviceTokenCache) {
      if (value === token) localSyncDeviceTokenCache.delete(key);
    }
    localSyncDeviceTokenStore.invalidate(token);
  }
  function currentCloudUploadFailure(syncStartedAt, { backoff = false, deviceToken, attemptId } = {}) {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(path.dirname(qp), "upload.throttle.json"), "utf8"));
      if (attemptId && state.lastErrorAttemptId === attemptId &&
          Date.parse(state.lastErrorAt || "") >= syncStartedAt && Number(state.lastErrorStatus) > 0) {
        if (state.lastErrorCode === "CLOUD_DEVICE_TOKEN_REJECTED") invalidateLocalSyncDeviceToken(deviceToken);
        return { code: state.lastErrorCode || "CLOUD_UPLOAD_FAILED", status: Number(state.lastErrorStatus), retryAfterMs: Math.max(0, Math.max(Number(state.backoffUntilMs || 0), Number(state.nextAllowedAtMs || 0)) - Date.now()), nextAllowedAt: state.nextAllowedAtMs ? new Date(state.nextAllowedAtMs).toISOString() : null };
      }
      if (backoff && Math.max(Number(state.backoffUntilMs || 0), Number(state.nextAllowedAtMs || 0)) > syncStartedAt) {
        return { code: "SYNC_UPLOAD_BACKOFF", status: 429, retryAfterMs: Math.max(0, Math.max(Number(state.backoffUntilMs || 0), Number(state.nextAllowedAtMs || 0)) - Date.now()), nextAllowedAt: state.nextAllowedAtMs ? new Date(state.nextAllowedAtMs).toISOString() : null };
      }
    } catch { /* no upload failure was recorded */ }
    return null;
  }
  // A dashboard refresh fans out to several account-view endpoints. Keep the
  // circuit-breaker state per session instead of one global slot (a successful
  // request for one account must not clear another account's failure), and
  // suppress the duplicate fan-out while the first cloud probe is pending.
  const accountViewFailures = new Map();
  const accountViewInFlight = new Map();
  let accountUploadState = readAccountUploadState();
  // First-run init, device login and sync may also publish settings while
  // this listener is already accepting dashboard changes.
  const { withJsonFileLock } = require("./fs");
  const runtimeConfigPath = path.join(path.dirname(qp), "config.json");
  const withConfigLock = (task) => withJsonFileLock(runtimeConfigPath, task);
  const hasExplicitLocalHosts = localHosts !== null && localHosts !== undefined;
  const explicitLocalHosts = hasExplicitLocalHosts ? parseLocalHosts(localHosts) : null;

  function getEffectiveLocalHostsSafe() {
    if (hasExplicitLocalHosts) return explicitLocalHosts;
    const envLocalHosts = process.env.TOKENTRACKER_LOCAL_HOSTS;
    if (typeof envLocalHosts === "string" && envLocalHosts.trim().length > 0) {
      return parseLocalHosts(envLocalHosts);
    }
    try {
      const raw = fs.readFileSync(runtimeConfigPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parseLocalHosts(parsed.localHosts);
      }
    } catch {
      /* missing or malformed config.json fails closed to [] */
    }
    return [];
  }
  const instancePath = path.join(trackerDataDir, "runtime-instance.json");
  const issuedAccessTokenInstances = new Map();
  let instanceFingerprint = "";
  try { instanceFingerprint = JSON.parse(fs.readFileSync(instancePath, "utf8")).fingerprint || ""; } catch { /* first start */ }

  function fingerprintFor(runtime) {
    return crypto.createHash("sha256").update(`${runtime.baseUrl}\0${runtime.anonKey || ""}`).digest("hex");
  }

  function isOfficialCutover(runtime) {
    return runtime.baseUrl === CLOUDFLARE_API_URL &&
      (instanceFingerprint ? instanceFingerprint === fingerprintFor({ baseUrl: DEFAULT_BASE_URL, anonKey: runtime.anonKey })
        : runtime.sessionMigrationFrom === DEFAULT_BASE_URL);
  }

  function readRuntimeSnapshot() {
    let config = {};
    let invalid = false;
    try { config = JSON.parse(fs.readFileSync(runtimeConfigPath, "utf8")); }
    catch (error) { invalid = error.code !== "ENOENT"; }
    if (!config || typeof config !== "object" || Array.isArray(config)) { config = {}; invalid = true; }
    const runtime = resolveRuntimeConfig({ config: config || {}, env: process.env });
    if (invalid) runtime.configurationError = "invalid_local_config";
    return { config, runtime };
  }

  function pendingInstanceRepair() {
    // Do not expose credentials before the old instance state is cleared.
    const { runtime } = readRuntimeSnapshot();
    return { ...runtime, deviceToken: null, anonKey: null, configurationError: "instance_cleanup_failed" };
  }

  function getRuntime() {
    let { config, runtime } = readRuntimeSnapshot();
    if (runtime.configurationError || (!fs.existsSync(runtimeConfigPath) && !fs.existsSync(qp))) return runtime;
    const fingerprint = fingerprintFor(runtime);
    if (fingerprint !== instanceFingerprint) {
      // device-login can persist the new URL before the dashboard first sees it.
      const officialCutover = isOfficialCutover(runtime);
      if (!officialCutover && (instanceFingerprint || runtime.baseUrl !== DEFAULT_BASE_URL)) {
        clearRelayCookies("backend instance changed");
        _nativeAuthPending = false; _nativeAuthExpiry = 0;
        // A CLI login can also precede the very first dashboard fingerprint.
        // Clear unverified relay credentials and leave the checkpoint to sync.
        const preserveUploadState = !instanceFingerprint && runtime.baseUrl === CLOUDFLARE_API_URL &&
          config.deviceTokenBaseUrl === CLOUDFLARE_API_URL && Boolean(runtime.deviceToken && config.user_id);
        resetInstanceState(path.dirname(qp), { preserveUploadState });
        if (trackerDataDir !== path.dirname(qp)) resetInstanceState(trackerDataDir, { preserveUploadState });
        accountViewFailures.clear(); accountViewInFlight.clear();
        if (["deviceToken", "deviceId", "user_id"].some(key => config?.[key]) &&
            normalizeInstanceBaseUrl(config.deviceTokenBaseUrl) !== runtime.baseUrl) {
          config = clearDeviceIdentity(config);
          writeJsonAtomicSync(runtimeConfigPath, config);
          runtime.deviceToken = null;
        }
      }
      fs.mkdirSync(trackerDataDir, { recursive: true });
      fs.writeFileSync(instancePath, JSON.stringify({ fingerprint }), { mode: 0o600 });
      instanceFingerprint = fingerprint;
    }
    return runtime;
  }

  function readAccountUploadState() {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(path.dirname(qp), "queue.state.json"), "utf8"));
      return JSON.stringify([Number(state.offset) || 0, state.updatedAt || ""]);
    } catch {
      return "";
    }
  }

  function invalidateAfterAccountUpload() {
    const state = readAccountUploadState();
    if (state !== accountUploadState) {
      accountUploadState = state;
      invalidateCloudAccountPayloadCache();
    }
  }

  function isPlanDenial(error) {
    return (error?.status === 402 || error?.status === 403) &&
      (error.code === "cloud_membership_required" || error.code === "cloud_read_only_expired");
  }

  function rememberAccountViewFailure(failureKey, error) {
    if (error?.status === 400) {
      accountViewFailures.delete(failureKey);
      return;
    }
    const previous = accountViewFailures.get(failureKey);
    const rejected = error?.code === "auth_rejected" && error.status === 401;
    const denied = isPlanDenial(error);
    // Only extend the pause after repeated definitive rejections of the same
    // credential. Network failures retain the normal short retry window.
    const delay = rejected && previous?.rejected
      ? Math.min(15 * 60_000, previous.delay * 2) : ACCOUNT_VIEW_FAILURE_BACKOFF_MS;
    accountViewFailures.set(failureKey, {
      until: Date.now() + delay, delay, rejected, denied,
      reason: denied ? classifyAccountFallback(error) : "transient-backoff",
    });
    // Refresh-token rotation or account switching can produce many keys over a
    // long-lived tray session. Bound the map without affecting the active key.
    while (accountViewFailures.size > 16) {
      const oldest = accountViewFailures.keys().next().value;
      if (!oldest || oldest === failureKey) break;
      accountViewFailures.delete(oldest);
    }
  }

  // Load persisted cookies on startup
  try {
    if (!fs.existsSync(trackerDataDir)) fs.mkdirSync(trackerDataDir, { recursive: true });
    if (fs.existsSync(cookiePath)) {
      const content = fs.readFileSync(cookiePath, "utf8");
      const saved = JSON.parse(content);
      if (saved && typeof saved === "object") {
        let count = 0;
        for (const [k, v] of Object.entries(saved)) {
          relayCookies.set(k, v);
          count++;
        }
        if (count > 0 && process.env.TOKENTRACKER_DEBUG) console.error(`[LocalAPI] Loaded ${count} relay cookies from ${cookiePath}`);
      }
    }
  } catch (e) {
    console.error("[LocalAPI] Failed to load relay cookies:", e.message);
  }

  function persistRelayCookies() {
    try {
      // Sticky semantics: never replace an existing on-disk session with an empty cookie map.
      if (relayCookies.size === 0) return;

      const json = JSON.stringify(Object.fromEntries(relayCookies));
      fs.writeFileSync(cookiePath, json, { encoding: "utf8", mode: 0o600 });
    } catch (e) {
      console.error("[LocalAPI] Failed to persist relay cookies:", e.message);
    }
  }

  function clearRelayCookies(reason) {
    clearLocalSyncDeviceTokenCache();
    invalidateCloudAccountPayloadCache({ sessionChanged: true });
    if (relayCookies.size === 0) return;
    relayCookies.clear();
    try {
      if (fs.existsSync(cookiePath)) fs.unlinkSync(cookiePath);
    } catch (e) {
      console.error("[LocalAPI] Failed to clear relay cookies:", e.message);
      return;
    }
    if (reason) console.warn(`[LocalAPI] Cleared relay cookies: ${reason}`);
  }

  function captureSetCookies(headerValue) {
    if (!headerValue) return;
    const parts = headerValue.split(/,(?=\s*\w+=)/);
    let changed = false;
    for (const raw of parts) {
      const eqIdx = raw.indexOf("=");
      if (eqIdx < 1) continue;
      const name = raw.substring(0, eqIdx).trim();
      if (!name) continue;

      // Basic sticky logic: if it's a deletion cookie (Max-Age=0 or past date),
      // we only remove it if we have it.
      const lower = raw.toLowerCase();
      const isDeletion = lower.includes("max-age=0") || lower.includes("expires=thu, 01 jan 1970");
      
      if (isDeletion) {
        if (relayCookies.has(name)) {
          if (name === "insforge_refresh_token") invalidateCloudAccountPayloadCache({ sessionChanged: true });
          relayCookies.delete(name);
          changed = true;
          console.log(`[LocalAPI] Cookie deleted: ${name}`);
        }
      } else {
        const oldVal = relayCookies.get(name);
        if (oldVal !== raw.trim()) {
          if (name === "insforge_refresh_token") invalidateCloudAccountPayloadCache({ sessionChanged: true });
          relayCookies.set(name, raw.trim());
          changed = true;
          console.log(`[LocalAPI] Cookie captured: ${name}`);
        }
      }
    }
    if (changed) persistRelayCookies();
  }

  function getRelayCookieValue(name, { decode = false } = {}) {
    const raw = relayCookies.get(name);
    if (!raw || typeof raw !== "string") return "";
    const pair = raw.split(";")[0] || "";
    const eqIdx = pair.indexOf("=");
    if (eqIdx < 1) return "";
    const value = pair.substring(eqIdx + 1).trim();
    if (!decode) return value;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function rememberIssuedAccessToken(accessToken, sourceFingerprint) {
    if (!sourceFingerprint || typeof accessToken !== "string" || accessToken.length > 8192) return;
    const hash = crypto.createHash("sha256").update(accessToken).digest("hex");
    if (!issuedAccessTokenInstances.has(hash)) issuedAccessTokenInstances.set(hash, sourceFingerprint);
    while (issuedAccessTokenInstances.size > 64) issuedAccessTokenInstances.delete(issuedAccessTokenInstances.keys().next().value);
  }

  function captureAuthTokensFromBody(bodyBuffer, contentType, { newLogin = false, sourceFingerprint } = {}) {
    if (!bodyBuffer || !String(contentType || "").toLowerCase().includes("application/json")) return;
    let parsed = null;
    try {
      parsed = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
      return;
    }
    rememberIssuedAccessToken(parsed?.accessToken, sourceFingerprint);
    let changed = false;
    const token = typeof parsed?.csrfToken === "string" ? parsed.csrfToken.trim() : "";
    if (token) {
      const cookie = `${csrfRelayCookieName}=${encodeURIComponent(token)}; Path=/; SameSite=Lax`;
      if (relayCookies.get(csrfRelayCookieName) !== cookie) {
        relayCookies.set(csrfRelayCookieName, cookie);
        changed = true;
      }
    }
    const refreshToken = typeof parsed?.refreshToken === "string" ? parsed.refreshToken.trim() : "";
    if (refreshToken) {
      if (newLogin) clearLocalSyncDeviceTokenCache();
      const cookie = `insforge_refresh_token=${encodeURIComponent(refreshToken)}; Path=/; HttpOnly; SameSite=Lax`;
      if (relayCookies.get("insforge_refresh_token") !== cookie) {
        invalidateCloudAccountPayloadCache({ sessionChanged: true });
        relayCookies.set("insforge_refresh_token", cookie);
        changed = true;
      }
    }
    if (changed) persistRelayCookies();
  }

  // --- Account (cross-device) view for the native popover ---------------
  // The popover follows the dashboard: it shows aggregated cross-device data
  // only when the user is signed in (a relayed refresh token exists) AND cloud
  // sync is on. Cloud sync is a dashboard (WebView) preference persisted in
  // localStorage; the dashboard mirrors it here via POST
  // /functions/tokentracker-cloud-sync-pref so the auth-unaware popover can key
  // off the same flag. Defaults OFF, exactly like the dashboard toggle;
  // existing saved choices are preserved.
  const cloudSyncPrefPath = path.join(trackerDataDir, "cloud-sync-pref.json");
  let cloudSyncPrefCache;
  let cloudSyncPrefGeneration = 0;
  function getCloudSyncPref() {
    if (cloudSyncPrefCache === undefined) {
      cloudSyncPrefCache = require("./cloud-sync-prefs").readCloudSyncEnabled(trackerDataDir);
    }
    return cloudSyncPrefCache;
  }
  function setCloudSyncPref(enabled, changedAtMs = Date.now()) {
    // Multiple dashboard windows can deliver mirrors out of order. Keep the
    // newest saved choice; old files without an ordering marker remain valid.
    try {
      const saved = JSON.parse(fs.readFileSync(cloudSyncPrefPath, "utf8"));
      if (Number(saved?.changedAtMs || 0) > changedAtMs ||
          (changedAtMs > 0 && saved?.changedAtMs === changedAtMs && saved?.enabled === false && enabled)) return;
    } catch { /* first choice or an unreadable preference */ }
    if (getCloudSyncPref() !== Boolean(enabled)) {
      cloudSyncPrefGeneration += 1;
      clearLocalSyncDeviceTokenCache();
      invalidateCloudAccountPayloadCache();
    }
    cloudSyncPrefCache = Boolean(enabled);
    try {
      if (!fs.existsSync(trackerDataDir)) fs.mkdirSync(trackerDataDir, { recursive: true });
      fs.writeFileSync(
        cloudSyncPrefPath,
        JSON.stringify({ enabled: cloudSyncPrefCache, changedAtMs, updatedAt: new Date().toISOString() }),
        { encoding: "utf8", mode: 0o600 },
      );
    } catch (e) {
      console.error("[LocalAPI] Failed to persist cloud sync pref:", e.message);
    }
  }

  function getRefreshTokenForCloud() {
    return getRelayCookieValue("insforge_refresh_token", { decode: true });
  }
  function setRelayRefreshToken(token) {
    if (!token || typeof token !== "string") return;
    const cookie = `insforge_refresh_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`;
    if (relayCookies.get("insforge_refresh_token") !== cookie) {
      relayCookies.set("insforge_refresh_token", cookie);
      persistRelayCookies();
    }
  }
  function setRelayCsrfToken(token) {
    if (!token || typeof token !== "string") return;
    const cookie = `${csrfRelayCookieName}=${encodeURIComponent(token)}; Path=/; SameSite=Lax`;
    if (relayCookies.get(csrfRelayCookieName) !== cookie) {
      relayCookies.set(csrfRelayCookieName, cookie);
      persistRelayCookies();
    }
  }

  function localSyncDeviceTokenCacheKey(userId, machineId, baseUrl) {
    return `${baseUrl}\0${userId}\0${machineId}`;
  }

  async function issueDeviceTokenForLocalSync(queuePathForMachineId, options = {}) {
    if (!getCloudSyncPref()) return null;
    const refreshToken = getRefreshTokenForCloud();
    if (!options.accessToken && !refreshToken) return null;
    const machineId = getOrCreateMachineId(queuePathForMachineId);
    if (!machineId) return null;
    const runtime = assertInsforgeRuntime(getRuntime());
    const baseUrl = normalizeRemoteHttpBaseUrl(options.baseUrl) ||
      normalizeRemoteHttpBaseUrl(runtime.baseUrl);
    const sessionAtStart = getCloudAccountSessionGeneration();
    const cloudPrefAtStart = cloudSyncPrefGeneration;
    const generationAtStart = localCloudGeneration;
    const minted = options.accessToken ? { accessToken: options.accessToken } : await mintAccessToken({
      baseUrl, anonKey: runtime.anonKey, refreshToken, timeoutMs: runtime.httpTimeoutMs, throwOnFailure: true,
    }).catch((error) => {
      if (error.status === 401 && sessionAtStart === getCloudAccountSessionGeneration()) clearLocalSyncDeviceTokenCache();
      throw error;
    });
    if (!minted?.accessToken || sessionAtStart !== getCloudAccountSessionGeneration()) return null;
    const rotatedRefreshToken =
      typeof minted.refreshToken === "string" && minted.refreshToken.trim()
        ? minted.refreshToken.trim()
        : "";
    if (rotatedRefreshToken) setRelayRefreshToken(rotatedRefreshToken);
    if (minted.csrfToken) setRelayCsrfToken(minted.csrfToken);
    if (!getCloudSyncPref() || cloudPrefAtStart !== cloudSyncPrefGeneration) return null;
    // Refresh validates native ownership. A browser JWT must additionally pass
    // token issuance upstream before the mirror receives an upload binding.
    let userId = "";
    try {
      const payload = JSON.parse(Buffer.from(minted.accessToken.split(".")[1], "base64url").toString("utf8"));
      userId = typeof payload.sub === "string" ? payload.sub : "";
    } catch { /* legacy opaque access tokens retain their isolated refresh key */ }
    if (options.expectedOwnerId && userId !== options.expectedOwnerId) {
      if (generationAtStart === localCloudGeneration) cloudLimits.clear();
      throw Object.assign(new Error("Account owner mismatch"), { status: 409, code: "auth_owner_mismatch" });
    }
    if (userId && localSyncDeviceTokenUserId && userId !== localSyncDeviceTokenUserId) {
      clearLocalSyncDeviceTokenCache();
    }
    if (userId) localSyncDeviceTokenUserId = userId;
    const identity = userId || `refresh:${rotatedRefreshToken || refreshToken}`;
    const cacheKey = localSyncDeviceTokenCacheKey(identity, machineId, baseUrl);
    const binding = { userId, baseUrl, machineId };
    function issuedResult(token) {
      if (options.returnSession) return localSyncDeviceMetadata.get(token) || null;
      // Native sync proves ownership even when it reuses a disk-cache hit.
      if (token && userId && localSyncDeviceTokenCache.get(cacheKey) === token &&
          generationAtStart === localCloudGeneration && sessionAtStart === getCloudAccountSessionGeneration()) {
        cloudLimits.bind(userId, baseUrl, token);
      }
      return token;
    }
    const cachedToken = !options.accessToken && (localSyncDeviceTokenCache.get(cacheKey) ||
      (userId ? localSyncDeviceTokenStore.get(binding) : null));
    if (cachedToken) {
      localSyncDeviceTokenCache.set(cacheKey, cachedToken);
      if (userId) localSyncDeviceTokenStore.set(binding, cachedToken);
      return issuedResult(cachedToken);
    }
    const inflightToken = localSyncDeviceTokenInflight.get(cacheKey);
    if (inflightToken?.sessionGeneration === sessionAtStart && inflightToken.generation === generationAtStart) {
      const token = await inflightToken.promise;
      return issuedResult(token);
    }

    const issuePromise = (async () => {
      const root = String(baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
      const headers = {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${minted.accessToken}`,
      };
      if (runtime.anonKey) headers.apikey = runtime.anonKey;

      let timeoutId;
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      if (controller && runtime.httpTimeoutMs > 0) {
        timeoutId = setTimeout(() => controller.abort(), runtime.httpTimeoutMs);
      }

      const dashboardPlatform =
        process.platform === "darwin" ? "MacIntel" :
          process.platform === "win32" ? "Win32" :
            process.platform === "linux" ? "Linux x86_64" :
              "web";

      const res = await fetchFunctionResponse(functionUrlFor(root, "tokentracker-device-token-issue"), {
        method: "POST",
        headers,
        signal: controller ? controller.signal : undefined,
        body: JSON.stringify({
          // 必须和 dashboard/src/lib/cloud-sync.ts 使用同一个设备身份。
          // 旧云端设备按 (platform, device_name) 认领；如果这里发明
          // local-sync 身份，会多出一个 active device，账户视图会把历史求和两次。
          device_name: getSystemDeviceName() || `Token Tracker (dashboard) #${machineId.slice(0, 8)}`,
          platform: dashboardPlatform,
          machine_id: machineId,
        }),
      }).finally(() => {
        if (timeoutId) clearTimeout(timeoutId);
      });
      getRuntime();
      if (sessionAtStart !== getCloudAccountSessionGeneration() || !getCloudSyncPref() || cloudPrefAtStart !== cloudSyncPrefGeneration || generationAtStart !== localCloudGeneration) return null;
      if (!res.ok) {
        if (res.status === 401 && sessionAtStart === getCloudAccountSessionGeneration()) {
          localSyncDeviceTokenCache.delete(cacheKey);
          localSyncDeviceTokenStore.clear(binding);
        }
        const denied = await res.json().catch(() => ({}));
        if (typeof denied?.code === "string" && denied.code.startsWith("cloud_")) {
          throw Object.assign(new Error(denied.code), { code: denied.code, status: res.status,
            recoveryUrl: denied.recovery_url });
        }
        return null;
      }
      const data = await res.json().catch(() => null);
      const token = typeof data?.token === "string" ? data.token.trim() : "";
      if (sessionAtStart !== getCloudAccountSessionGeneration() || !getCloudSyncPref() || cloudPrefAtStart !== cloudSyncPrefGeneration || generationAtStart !== localCloudGeneration) return null;
      if (token) {
        localSyncDeviceMetadata.set(token, { token, deviceId: data.device_id, issuedAt: data.created_at || new Date().toISOString() });
        localSyncDeviceTokenCache.set(cacheKey, token);
        if (userId) localSyncDeviceTokenStore.set(binding, token);
      }
      return token || null;
    })();
    localSyncDeviceTokenInflight.set(cacheKey, { promise: issuePromise, sessionGeneration: sessionAtStart, generation: generationAtStart });
    try {
      const token = await issuePromise;
      return issuedResult(token);
    } finally {
      if (localSyncDeviceTokenInflight.get(cacheKey)?.promise === issuePromise) localSyncDeviceTokenInflight.delete(cacheKey);
    }
  }

  // Why a *classified* fallback: the native popover keeps the last successful
  // account (cross-device) snapshot on screen when a cloud read fails
  // transiently, but must switch to this-machine data the moment the user signs
  // out or turns cloud sync off. Both used to look identical from the outside
  // (HTTP 200 + local payload + `X-TokenTracker-Account-View: 0`), so a single
  // timed-out read silently shrank Activity to one device until the next
  // manual sync. See ACCOUNT_FALLBACK_* below for the vocabulary.
  const ACCOUNT_FALLBACK_CLOUD_SYNC_OFF = "cloud-sync-off";
  const ACCOUNT_FALLBACK_SIGNED_OUT = "signed-out";
  // "Rebuild cloud usage" wiped this device's cloud rows and is replaying the
  // queue from offset 0. On the free tier that replay is one upload window
  // (10 batches) per UTC day, so it can take days; until it finishes the cloud
  // aggregate is missing most of this machine's history (typically every
  // recent day). Serving it as the account view showed Today/7d/30d as 0.
  // Not "transient-": clients keep their last account snapshot for transient
  // reasons, and that snapshot is the same incomplete aggregate.
  const ACCOUNT_FALLBACK_CLOUD_REBUILD_PENDING = "cloud-rebuild-pending";

  function cloudUsageRebuildPending() {
    // An unreadable marker also blocks uploads (cloudUsageResetBlocksUpload),
    // so the cloud copy is just as stale: fail toward local data.
    try { return Boolean(readCloudUsageReset(trackerDataDir)); } catch { return true; }
  }

  // Folds this device's not-yet-uploaded usage into the cloud aggregate (see
  // account-pending-overlay.js). Free-tier uploads run once per UTC day, so
  // without this the account view's Today stayed at 0 until tomorrow (#1132).
  const pendingUploadReader = createPendingUploadReader({ normalizeRow: normalizeQueueRow });
  const ACCOUNT_FALLBACK_UPLOAD_IN_PROGRESS = "transient-upload-in-progress";

  // Local URLs that rebuild the delta over the cloud response's own bounds, so
  // both sides of the merge cover the same days. null when the cloud payload
  // lacks the bounds the merge needs.
  function overlayBuildPlan(usageSlug, url, cloud) {
    const withParams = (params, { utc = false } = {}) => {
      const next = new URL(url.href);
      for (const [key, value] of Object.entries(params)) next.searchParams.set(key, value);
      if (utc) { next.searchParams.delete("tz"); next.searchParams.delete("tz_offset_minutes"); }
      return next;
    };
    const isDay = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
    const daily = (from, to) => (isDay(from) && isDay(to) && from <= to
      ? { build: buildUsageDailyPayload, url: withParams({ from, to }) }
      : null);
    switch (usageSlug) {
      case "tokentracker-usage-daily":
        return daily(cloud.from, cloud.to);
      case "tokentracker-usage-model-breakdown":
        return isDay(cloud.from) && isDay(cloud.to)
          ? { build: buildUsageModelBreakdownPayload, url: withParams({ from: cloud.from, to: cloud.to }) }
          : null;
      case "tokentracker-usage-monthly":
        // The monthly edge buckets by UTC day.
        return isDay(cloud.from) && isDay(cloud.to)
          ? { build: buildUsageMonthlyPayload, url: withParams({ from: cloud.from, to: cloud.to }, { utc: true }) }
          : null;
      case "tokentracker-usage-hourly":
        return isDay(cloud.day) ? { build: buildUsageHourlyPayload, url: withParams({ day: cloud.day }) } : null;
      case "tokentracker-usage-heatmap": {
        if (!Array.isArray(cloud.weeks)) return null;
        const days = cloud.weeks.flat().map((cell) => cell?.day).filter(isDay).sort();
        return days.length ? daily(days[0], days[days.length - 1]) : null;
      }
      case "tokentracker-usage-summary": {
        const bounds = [cloud.from, cloud.to, cloud.rolling?.last_7d?.from, cloud.rolling?.last_7d?.to,
          cloud.rolling?.last_30d?.from, cloud.rolling?.last_30d?.to].filter(isDay).sort();
        return bounds.length ? daily(bounds[0], bounds[bounds.length - 1]) : null;
      }
      default:
        return null;
    }
  }

  // Returns the payload to serve, or ACCOUNT_FALLBACK_UPLOAD_IN_PROGRESS when
  // an upload ran or is running alongside the cloud read: the cloud may or may
  // not hold that batch yet, so no sum is safe and the client keeps its last
  // snapshot for one poll instead. Cursors without a known baseline never get
  // an overlay, so their cloud payload is served as before.
  async function overlayPendingUpload(usageSlug, url, cloud, uploadAtStart) {
    const { key, baselineKnown, uploading, delta } = await pendingUploadReader.read(qp);
    const overlayApplies = baselineKnown || uploading ||
      Boolean(uploadAtStart?.baselineKnown || uploadAtStart?.uploading);
    if (overlayApplies && (key !== (uploadAtStart?.key ?? "") || uploading)) return ACCOUNT_FALLBACK_UPLOAD_IN_PROGRESS;
    if (!delta) return cloud;
    // A combined response can cover one selected day and two longer rolling
    // windows. Build the local delta once across all of those dates.
    const combined = usageSlug === "tokentracker-usage-daily" && cloud.summary?.totals;
    const plan = combined
      ? overlayBuildPlan("tokentracker-usage-summary", url, { from: cloud.from, to: cloud.to, rolling: cloud.summary.rolling })
      : overlayBuildPlan(usageSlug, url, cloud);
    if (!plan) return cloud;
    const [plus, minus] = await Promise.all([plan.build(delta.after, plan.url), plan.build(delta.before, plan.url)]);
    let newlyActiveDays;
    if (combined || usageSlug === "tokentracker-usage-summary") {
      // The cloud counts a day as active once any device uploaded a row for
      // it. Days this device had already uploaded rows for are active there;
      // a day only its pending rows touch is counted as new. (Another device
      // may have made it active already; the window clamp bounds that.)
      const timeZoneContext = getTimeZoneContext(url);
      const pendingDays = new Set(delta.after.map((row) => rowDayKey(row, timeZoneContext)));
      const earliest = delta.after.reduce((min, row) => (row.hour_start < min ? row.hour_start : min), delta.after[0].hour_start);
      const horizon = new Date(Date.parse(earliest) - 2 * 86400000).toISOString();
      const uploadedDays = new Set();
      for (const hourStart of delta.uploadedHourStarts) {
        if (hourStart >= horizon) uploadedDays.add(rowDayKey({ hour_start: hourStart }, timeZoneContext));
      }
      newlyActiveDays = (from, to) => {
        let count = 0;
        for (const day of pendingDays) if (day && day >= from && day <= to && !uploadedDays.has(day)) count += 1;
        return count;
      };
    }
    return mergeAccountPayload(usageSlug, cloud, plus, minus, { newlyActiveDays });
  }

  // Every transient reason is prefixed "transient-"; clients only need the
  // prefix, so new reasons can be added without a client change.
  function classifyAccountFallback(err) {
    if (!err) return "transient-error";
    if (err.name === "AbortError" || err.name === "TimeoutError" || err.code === "auth_timeout") {
      return "transient-timeout";
    }
    if (typeof err.code === "string" && err.code.startsWith("cloud_")) return err.code.replaceAll("_", "-");
    if (err.code === "auth_rejected" || err.code === "auth_invalid" || err.status === 401 || err.status === 403) {
      return "transient-auth";
    }
    if (err.code === "auth_network") return "transient-network";
    if (Number.isFinite(err.status) && err.status > 0) return "transient-upstream";
    return "transient-network";
  }

  // Returns "served" when the cross-device aggregate was written to `res`,
  // otherwise a fallback reason (see above) telling the caller — and, through
  // the `X-TokenTracker-Account-Fallback` header, the popover — why the local
  // single-machine data is being served instead.
  const ACCOUNT_VIEW_STILL_PENDING = Symbol("account-view-still-pending");
  async function tryServeAccountView(usageSlug, url, res) {
    if (!getCloudSyncPref()) return ACCOUNT_FALLBACK_CLOUD_SYNC_OFF;
    const refreshToken = getRefreshTokenForCloud();
    if (!refreshToken) return ACCOUNT_FALLBACK_SIGNED_OUT;
    if (cloudUsageRebuildPending()) return ACCOUNT_FALLBACK_CLOUD_REBUILD_PENDING;
    invalidateAfterAccountUpload();
    // Taken before the cloud read starts; compared after it to detect an
    // upload that overlapped the read (see overlayPendingUpload).
    const includeLocalPending = !url.searchParams.get("device_id");
    const uploadAtStart = includeLocalPending ? readUploadStateSync(qp) : null;
    const runtime = getRuntime();
    if (runtime.configurationError) return ACCOUNT_FALLBACK_SIGNED_OUT;
    const sessionAtStart = getCloudAccountSessionGeneration();
    const cloudPrefAtStart = cloudSyncPrefGeneration;
    // A single-device report can succeed even if the account-wide view is denied.
    const scope = url.searchParams.get("device_scope") === "single_if_free" ? "single" : "account";
    const keyFor = (token) => `${runtime.baseUrl}\0${token}\0${sessionAtStart}\0${cloudPrefAtStart}\0${scope}`;
    let failureKey = keyFor(refreshToken);
    const params = new URLSearchParams(url.searchParams);
    params.sort();
    const requestKey = `${failureKey}\0${accountUploadState}\0${usageSlug}\0${params}`;
    const failure = accountViewFailures.get(failureKey);
    const automatic = url.searchParams.get("refresh") !== "1";
    if (automatic && failure?.until > Date.now()) {
      return failure.reason;
    }
    const envTimeout = process.env.TOKENTRACKER_HTTP_TIMEOUT_MS
      ? parseInt(process.env.TOKENTRACKER_HTTP_TIMEOUT_MS, 10)
      : 0;
    // `responseTimeoutMs` bounds how long THIS caller waits before it gets the
    // local fallback. The cloud read itself keeps running in the background
    // for up to ACCOUNT_VIEW_BACKGROUND_TIMEOUT_FACTOR times that: full-history
    // aggregates from far regions often take 2-6 s, and the first read after a
    // backoff window meets an edge that went cold during it. A late success
    // still fills the payload cache and clears the backoff, so the next poll is
    // served instead of timing out again.
    const responseTimeoutMs = envTimeout > 0 ? envTimeout : 4000;
    const requestTimeoutMs = responseTimeoutMs * ACCOUNT_VIEW_BACKGROUND_TIMEOUT_FACTOR;
    let received = false;
    try {
      // An identical overlapping read shares the entire probe, including its
      // token mint. A healthy pending read must not look like a cloud outage
      // and trigger the native client's account recovery loop.
      let pending = accountViewInFlight.get(requestKey);
      if (!pending) {
        // Once a plan denial expires, let one panel recheck access. Followers
        // share only that decision and still fetch their own data on recovery.
        const recheck = automatic && failure?.denied && scope === "account";
        const preceding = recheck && failure.probe;
        let sharedFailure = false;
        const read = (token) => fetchAccountUsage({
          usageSlug,
          searchParams: url.searchParams,
          baseUrl: runtime.baseUrl || DEFAULT_BASE_URL,
          anonKey: runtime.anonKey,
          refreshToken: token,
          preferCloudflare: true,
          timeoutMs: requestTimeoutMs,
          onSessionRefreshed: (session) => {
            getRuntime();
            if (sessionAtStart !== getCloudAccountSessionGeneration()) {
              throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed" });
            }
            if (session.refreshToken) {
              setRelayRefreshToken(session.refreshToken);
              if (recheck && accountViewFailures.get(failureKey) === failure) {
                accountViewFailures.delete(failureKey);
                accountViewFailures.set(keyFor(session.refreshToken), failure);
              }
              failureKey = keyFor(session.refreshToken);
            }
            if (session.csrfToken) setRelayCsrfToken(session.csrfToken);
          },
        });
        if (preceding) {
          pending = preceding.then((denial) => {
            if (denial) {
              sharedFailure = true;
              throw denial;
            }
            getRuntime();
            const current = getRefreshTokenForCloud();
            if (!current || sessionAtStart !== getCloudAccountSessionGeneration() ||
                cloudPrefAtStart !== cloudSyncPrefGeneration) {
              throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed" });
            }
            failureKey = keyFor(current);
            return read(current);
          });
        } else {
          pending = read(refreshToken);
          if (recheck) {
            // A bad date or other query-specific error says nothing about
            // access to another report. Never share a successful payload.
            failure.probe = pending.then(
              () => null,
              (e) => isPlanDenial(e) || e?.status === 401 ? e : null,
            );
          }
        }
        accountViewInFlight.set(requestKey, pending);
        const cleanup = () => {
          if (accountViewInFlight.get(requestKey) === pending) accountViewInFlight.delete(requestKey);
        };
        pending.then(cleanup, cleanup);
        // Settle the backoff from the probe itself, so it also counts when
        // every caller has already stopped waiting.
        pending.then(
          (out) => { if (out && out.data != null) accountViewFailures.delete(failureKey); },
          (e) => {
            if (!sharedFailure && e?.code !== "auth_session_changed") rememberAccountViewFailure(failureKey, e);
          },
        );
      }
      let responseTimer;
      const responseDeadline = new Promise((resolve) => {
        responseTimer = setTimeout(() => resolve(ACCOUNT_VIEW_STILL_PENDING), responseTimeoutMs);
        if (typeof responseTimer.unref === "function") responseTimer.unref();
      });
      let out;
      try {
        out = await Promise.race([pending, responseDeadline]);
        received = true;
      } finally {
        clearTimeout(responseTimer);
      }
      if (out === ACCOUNT_VIEW_STILL_PENDING) {
        // Back the fan-out off as before; the probe clears this on success.
        rememberAccountViewFailure(failureKey);
        if (getRuntime().debug) {
          console.warn(`[LocalAPI] account view still pending after ${responseTimeoutMs}ms for ${usageSlug}; continuing in background`);
        }
        return "transient-timeout";
      }
      getRuntime();
      // `null` here means the slug has no cloud equivalent, or the session
      // vanished mid-request — a routing/session fact, not an outage.
      if (!out) return ACCOUNT_FALLBACK_SIGNED_OUT;
      if (sessionAtStart !== getCloudAccountSessionGeneration()) {
        throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed" });
      }
      if (out.data == null) {
        rememberAccountViewFailure(failureKey);
        return "transient-upstream";
      }
      let body = out.data;
      try {
        if (includeLocalPending) body = await overlayPendingUpload(usageSlug, url, out.data, uploadAtStart);
      } catch (error) {
        // The cloud aggregate is still correct, just behind: serve it as is.
        if (getRuntime().debug) console.warn("[LocalAPI] pending-upload overlay failed:", error?.message || error);
      }
      if (body === ACCOUNT_FALLBACK_UPLOAD_IN_PROGRESS) return body;
      getRuntime();
      if (sessionAtStart !== getCloudAccountSessionGeneration()) {
        throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed" });
      }
      if (!getCloudSyncPref()) return ACCOUNT_FALLBACK_CLOUD_SYNC_OFF;
      if (cloudPrefAtStart !== cloudSyncPrefGeneration) {
        json(res, { error: "Cloud sync preference changed", code: "CLOUD_SYNC_CHANGED" }, 409);
        return "served";
      }
      // The reset writes its marker before the remote wipe, so a read that
      // started before the marker can overlap the wipe and return a partial
      // aggregate. Re-check now that the read has finished.
      if (cloudUsageRebuildPending()) return ACCOUNT_FALLBACK_CLOUD_REBUILD_PENDING;
      accountViewFailures.delete(failureKey);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "X-TokenTracker-Account-View": "1",
      });
      res.end(JSON.stringify(body));
      return "served";
    } catch (e) {
      const currentSession = getCloudAccountSessionGeneration();
      if (e.code === "auth_session_changed" ||
          (sessionAtStart !== currentSession && e.invalidatedSessionGeneration !== currentSession)) {
        json(res, { error: "Account session changed", code: "auth_session_changed" }, 409);
        return "served";
      }
      if (!getCloudSyncPref()) return ACCOUNT_FALLBACK_CLOUD_SYNC_OFF;
      if (cloudPrefAtStart !== cloudSyncPrefGeneration) {
        json(res, { error: "Cloud sync preference changed", code: "CLOUD_SYNC_CHANGED" }, 409);
        return "served";
      }
      // Signed in + cloud sync on, but the cloud read failed (offline, token
      // rejected, edge error, or timeout). Serve local data rather than
      // erroring, but say so: this is a *temporary* downgrade and the client
      // must not treat it as the user's real data scope.
      const reason = classifyAccountFallback(e);
      if (getRuntime().debug) {
        console.warn(`[LocalAPI] account view fallback (${reason}) for ${usageSlug}:`, e?.message || e);
      }
      // A rejected shared probe already updated the cooldown once for all callers.
      if (received) rememberAccountViewFailure(failureKey, e);
      return reason;
    }
  }

  function normalizeCookieHeader(value) {
    if (Array.isArray(value)) return value.filter(Boolean).join("; ");
    return typeof value === "string" ? value : "";
  }

  function buildRelayCookieHeader(clientCookieHeader, { relayPrecedenceNames = [] } = {}) {
    const normalizedClientCookieHeader = normalizeCookieHeader(clientCookieHeader);
    if (relayCookies.size === 0) return normalizedClientCookieHeader;
    const relayPrecedence = new Set(relayPrecedenceNames);
    const clientPairs = new Map();
    if (normalizedClientCookieHeader) {
      for (const part of normalizedClientCookieHeader.split(";")) {
        const eqIdx = part.indexOf("=");
        if (eqIdx < 1) continue;
        const n = part.substring(0, eqIdx).trim();
        if (n) clientPairs.set(n, part.trim());
      }
    }
    // Merge relay cookies. Normal requests keep client precedence; refresh
    // recovery can opt relay cookies into precedence over stale WebView cookies.
    for (const [name, raw] of relayCookies) {
      if (clientPairs.has(name) && !relayPrecedence.has(name)) continue;
      const scIdx = raw.indexOf(";");
      const pair = scIdx > 0 ? raw.substring(0, scIdx).trim() : raw;
      clientPairs.set(name, pair);
    }
    return [...clientPairs.values()].join("; ");
  }

  // Ephemeral auth bridge: WebView sets a "native" flag before opening system browser
  // for OAuth. The callback page (in browser) checks this flag to decide whether to
  // relay the code back to the app or handle it as a normal web flow.
  let _nativeAuthPending = false;
  let _nativeAuthExpiry = 0;

  function isAuthorizedLocalMutation(req) {
    const headerToken = req?.headers?.["x-tokentracker-local-auth"];
    const cookieToken = parseCookieHeader(req?.headers?.cookie).get("tokentracker_local_auth");
    const token = typeof headerToken === "string" && headerToken.trim()
      ? headerToken.trim()
      : cookieToken || "";
    if (!token || token !== localAuthToken) return false;
    return hasAllowedLoopbackOrigin(req?.headers || {}, { localHosts: getEffectiveLocalHostsSafe() });
  }

  function isPrivatePetOrigin(req) {
    return req.headers?.["sec-fetch-site"] !== "cross-site"
      && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket?.remoteAddress)
      && hasAllowedLoopbackOrigin(req.headers || {}) && isAllowedHostHeader(req.headers || {});
  }

  function isPrivatePetRequest(req) {
    return isPrivatePetOrigin(req) && isAuthorizedLocalMutation(req);
  }

  // status.deepseek.com (no public JSON API) and status.opencode.ai (official
  // API but no CORS headers) are both unreadable from the browser, so the
  // dashboard probes them through these same-origin relays instead. The
  // server-side fetch/parse/cache logic lives in provider-status.js (6s
  // timeout, 5-minute cache, last-good fallback); a failed probe surfaces as
  // 502 and the card renders Unreachable.
  const relayProviderStatus = (providerId, label) => async (req, res) => {
    const method = String(req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }
    try {
      const reading = await fetchProviderServiceStatus(providerId);
      if (!reading) {
        json(res, { error: `${label} status unavailable` }, 502);
        return true;
      }
      json(res, {
        page: { updated_at: reading.updated_at },
        status: { indicator: reading.indicator, description: reading.description || "" },
      });
    } catch (error) {
      json(res, { error: `${label} status probe error: ${error?.message || error}` }, 502);
    }
    return true;
  };

  async function handleLocalApi(req, res, url) {
    const p = url.pathname;
    const inWindow = url.searchParams?.has("time_window") ? localTimeFilter(url) : null;
    if (inWindow === false || (inWindow && url.searchParams.get("account") === "1")) {
      json(res, { code: "invalid_time_window" }, 400);
      return true;
    }
    if (p === "/api/deepseek-status") return relayProviderStatus("deepseek", "DeepSeek")(req, res);
    if (p === "/api/opencode-status") return relayProviderStatus("opencode", "OpenCode")(req, res);
    if (p === "/api/github-star") {
      const method = String(req.method || "GET").toUpperCase();
      if (method === "GET") {
        if (!hasAllowedLoopbackOrigin(req.headers || {}, { localHosts: getEffectiveLocalHostsSafe() }) || req.headers?.["sec-fetch-site"] === "cross-site") {
          json(res, { error: "Forbidden" }, 403);
          return true;
        }
        const status = await githubStar.getStatus();
        json(res, status);
        return true;
      }
      if (method === "POST") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { code: "unauthorized", error: "Unauthorized" }, 401);
          return true;
        }
        const result = await githubStar.starRepo();
        json(res, result);
        return true;
      }
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }
    if (p === "/api/local-usage") {
      if (!isAuthorizedLocalMutation(req)) { json(res, { code: "unauthorized" }, 401); return true; }
      try {
        if (req.method === "GET") {
          const from = url.searchParams.get("from") || "";
          const to = url.searchParams.get("to") || "";
          const context = getTimeZoneContext(url);
          const inRange = (row) => {
            if (inWindow && !inWindow(row)) return false;
            const day = rowDayKey(row, context);
            return day && (!from || day >= from) && (!to || day <= to);
          };
          json(res, await localUsage.devices(await readQueueData(qp), inRange));
        } else if (req.method === "POST") {
          const body = JSON.parse((await readBodyLimited(req, LOCAL_USAGE_MAX_BYTES + 4096)).toString("utf8"));
          if (body.action === "export") json(res, { snapshot: await localUsage.exportSnapshot() });
          else if (body.action === "preview") json(res, await localUsage.preview(body.snapshot));
          else if (body.action === "import") json(res, await localUsage.importSnapshot(body.snapshot, body.token));
          else if (body.action === "remove") { await localUsage.remove(body.machine_id); json(res, { ok: true }); }
          else json(res, { code: "invalid_snapshot" }, 400);
        } else json(res, { code: "method_not_allowed" }, 405);
      } catch (error) {
        json(res, { code: error.code && error.status ? error.code : "transfer_failed" }, error.status || 400);
      }
      return true;
    }
    if (p.startsWith("/functions/tokentracker-usage-") && url.searchParams.get("device_id")?.startsWith("local:")) {
      try { await localUsage.view([], url.searchParams.get("device_id")); }
      catch (error) { json(res, { code: error.code || "transfer_failed" }, error.status || 500); return true; }
    }
    // Session recovery and the one-time native callback marker belong to local
    // clients. Reject foreign requests before consuming either, including preflights.
    const nativeMarkerRead = p === "/api/auth-bridge/verifier" && String(req.method).toUpperCase() === "GET";
    if (p.startsWith("/api/auth/") || nativeMarkerRead) {
      if (!hasAllowedLoopbackOrigin(req.headers || {}, { localHosts: getEffectiveLocalHostsSafe() }) || req.headers?.["sec-fetch-site"] === "cross-site") {
        json(res, { code: "untrusted_auth_origin", error: "Authentication requests must come from the local dashboard." }, 403);
        return true;
      }
      if (String(req.method).toUpperCase() === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        });
        res.end();
        return true;
      }
    }
    const isWrapped = p === "/functions/tokentracker-wrapped" || p === "/functions/tokentracker-wrapped-html";
    const isAchievements = p === "/functions/tokentracker-achievements";
    let selectedRuntime;
    try {
      // These reports use only local aggregates. Check the caller against the
      // configured instance without reconciling cloud sessions or upload cursors.
      selectedRuntime = isWrapped || isAchievements ? readRuntimeSnapshot().runtime : getRuntime();
    } catch (error) {
      // Keep repair controls available if a previous save persisted the new
      // target, but clearing old session state or saving its marker failed.
      // Other handlers must not proceed with a partially switched backend.
      if (!["/api/local-auth", "/api/runtime-config.js", "/functions/tokentracker-instance-config"].includes(p)) {
        throw error;
      }
      selectedRuntime = pendingInstanceRepair();
    }
    const callerInstance = req.headers?.["x-tokentracker-instance"];
    if (callerInstance && normalizeInstanceBaseUrl(callerInstance) !== selectedRuntime.baseUrl) {
      json(res, { code: "instance_changed", error: "The configured backend instance changed. Reload and sign in again." }, 409);
      return true;
    }
    const bearer = parseBearerToken(req.headers?.authorization);
    const issuedFor = bearer && issuedAccessTokenInstances.get(crypto.createHash("sha256").update(bearer).digest("hex"));
    if (issuedFor && issuedFor !== fingerprintFor(selectedRuntime)) {
      json(res, { code: "instance_changed", error: "This session belongs to another backend instance. Sign in again." }, 409);
      return true;
    }
    if (p === "/api/runtime-config.js") {
      if (String(req.method).toUpperCase() !== "GET") { json(res, { error: "Method Not Allowed" }, 405); return true; }
      const effectiveLocalHosts = getEffectiveLocalHostsSafe();
      const descriptor = { baseUrl: normalizeInstanceBaseUrl(selectedRuntime.baseUrl) || "",
        anonKey: selectedRuntime.configurationError ? null : selectedRuntime.anonKey,
        dashboardUrl: normalizeInstanceBaseUrl(selectedRuntime.dashboardUrl) || "", configurationError: selectedRuntime.configurationError,
        sessionMigration: process.env.TOKENTRACKER_SESSION_MIGRATION === "1",
        cloudflareReads: dataBaseUrlFor(selectedRuntime.baseUrl) === CLOUDFLARE_API_URL,
        ...(effectiveLocalHosts.length > 0 ? { localHosts: effectiveLocalHosts } : {}) };
      const value = JSON.stringify(descriptor).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(`window.__TOKENTRACKER_RUNTIME_CONFIG__=${value};`);
      return true;
    }

    if (p === "/api/local-auth") {
      if (String(req.method || "GET").toUpperCase() !== "GET") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({
        token: localAuthToken,
        ...(normalizedServerVersion ? { serverVersion: normalizedServerVersion } : {}),
      }));
      return true;
    }

    // --- local Codex-compatible pet assets and package import ---
    const localPetAssetMatch = p.match(/^\/api\/pets\/local\/([a-z0-9-]+)\/spritesheet\.webp$/);
    if (localPetAssetMatch) {
      if (localPetAssetMatch[1].startsWith("avatar-") && !isPrivatePetOrigin(req)) {
        json(res, { error: "Forbidden" }, 403);
        return true;
      }
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      const pet = require("./pet-packages").resolvePetAsset(localPetAssetMatch[1]);
      if (!pet) {
        json(res, { error: "Pet not found" }, 404);
        return true;
      }
      const stat = fs.statSync(pet.spritesheetPath);
      res.writeHead(200, {
        "Content-Type": "image/webp",
        "Content-Length": stat.size,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      if (method === "HEAD") res.end();
      else {
        // An unhandled "error" event on the source stream would crash the process.
        const stream = fs.createReadStream(pet.spritesheetPath);
        stream.on("error", (error) => res.destroy(error));
        stream.pipe(res);
      }
      return true;
    }

    // Preview asset for a Codex pet that hasn't been imported yet (served from
    // ~/.codex/pets or straight out of the Codex.app bundle).
    const codexPetAssetMatch = p.match(/^\/api\/pets\/codex\/([a-z0-9-]+)\/spritesheet\.webp$/);
    if (codexPetAssetMatch) {
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      const asset = require("./pet-packages").readCodexImportableAsset(codexPetAssetMatch[1]);
      if (!asset) {
        json(res, { error: "Pet not found" }, 404);
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "image/webp",
        "Content-Length": asset.buffer.length,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      if (method === "HEAD") res.end();
      else res.end(asset.buffer);
      return true;
    }

    if (p === "/api/pets/import-avatar") {
      if (req.method !== "POST") { json(res, { ok: false, error: "Method Not Allowed" }, 405); return true; }
      if (!isPrivatePetRequest(req)) { json(res, { ok: false, error: "Unauthorized" }, 401); return true; }
      if (req.headers?.["content-type"] !== "image/webp") { json(res, { ok: false, error: "Expected WebP atlas" }, 415); return true; }
      const pets = require("./pet-packages");
      try {
        const name = decodeURIComponent(String(req.headers?.["x-tokentracker-pet-name"] || ""));
        const body = await readBodyLimited(req, pets.MAX_SPRITESHEET_BYTES);
        json(res, { ok: true, pet: pets.importAvatarAtlas(body, name) });
      } catch (_error) {
        if (!res.headersSent) json(res, { ok: false, error: "avatar_encoding_failed" }, 400);
      }
      return true;
    }

    if (p === "/api/pets/import") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { ok: false, error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { ok: false, error: "Unauthorized" }, 401);
        return true;
      }
      const pets = require("./pet-packages");
      try {
        const body = await readBodyLimited(req, pets.MAX_PACKAGE_BYTES);
        json(res, { ok: true, pet: await pets.importPetZip(body) });
      } catch (error) {
        if (!res.headersSent) json(res, { ok: false, error: error?.message || "Pet import failed" }, 400);
      }
      return true;
    }

    // --- Auth bridge: native OAuth flag (WebView ↔ system browser) ---
    if (p === "/api/auth-bridge/verifier") {
      const method = String(req.method || "GET").toUpperCase();
      if (method === "PUT" || method === "POST") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { error: "Unauthorized" }, 401);
          return true;
        }
        const body = await readJsonBody(req);
        _nativeAuthPending = Boolean(body?.native);
        _nativeAuthExpiry = Date.now() + 5 * 60 * 1000; // 5 min TTL
        json(res, { ok: true });
        return true;
      }
      if (method === "GET") {
        const isNative = _nativeAuthPending && Date.now() < _nativeAuthExpiry;
        _nativeAuthPending = false; // one-time read
        _nativeAuthExpiry = 0;
        json(res, { native: isNative });
        return true;
      }
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }

    // --- auth proxy: forward /api/auth/* to InsForge cloud ---
    if (p.startsWith("/api/auth/")) {
      if (String(req.method).toUpperCase() === "POST" && /^\/api\/auth\/(?:logout|sessions|sign-in|oauth\/exchange)$/.test(p)) {
        clearLocalSyncDeviceTokenCache();
        invalidateCloudAccountPayloadCache({ sessionChanged: true });
      }
      const authSessionAtStart = getCloudAccountSessionGeneration();
      const uploadSessionAtStart = localCloudGeneration;
      function stopLimitsForExpiredSession() {
        if (uploadSessionAtStart === localCloudGeneration) cloudLimits.clear();
      }
      const runtime = getRuntime();
      try { assertInsforgeRuntime(runtime); } catch (error) { json(res, { code: error.code, error: error.message }, 503); return true; }
      const insforgeBase = runtime.baseUrl || DEFAULT_BASE_URL;
      if (req.headers.apikey && req.headers.apikey !== runtime.anonKey) {
        json(res, { code: "instance_changed", error: "The public client key belongs to another backend instance." }, 409);
        return true;
      }
      try {
        const targetUrl = `${insforgeBase.replace(/\/$/, "")}${p}${url.search || ""}`;
        const proxyHeaders = buildProxyHeaders(req.headers);
        // This server already verified the dashboard's loopback origin. The upstream
        // receives a server request; the local WebView port is not a hosted web origin.
        delete proxyHeaders.origin;
        delete proxyHeaders.referer;
        // Negotiate only codecs supported by this Node runtime. Chrome also
        // advertises zstd, which embedded Node 22 cannot decode.
        delete proxyHeaders["accept-encoding"];
        // Browser cookies survive changes to the loopback server's backend.
        // Only this instance's captured cookies can be relayed, including when
        // switching from a custom instance back to the official service.
        const hadBrowserCookies = Boolean(normalizeCookieHeader(proxyHeaders.cookie).trim());
        proxyHeaders.cookie = hadBrowserCookies ? buildRelayCookieHeader("") : "";
        if (proxyHeaders["x-csrf-token"] !== getRelayCookieValue(csrfRelayCookieName)) delete proxyHeaders["x-csrf-token"];
        if (insforgeBase !== DEFAULT_BASE_URL && proxyHeaders.authorization && !callerInstance) {
          json(res, { code: "instance_changed", error: "Reload the local dashboard before using a custom backend session." }, 409);
          return true;
        }
        proxyHeaders.apikey = runtime.anonKey;
        const hasClientCookie = normalizeCookieHeader(proxyHeaders["cookie"]).trim().length > 0;
        const hasCsrfHeader = typeof proxyHeaders["x-csrf-token"] === "string" && proxyHeaders["x-csrf-token"].trim().length > 0;
        const relayCsrfToken = getRelayCookieValue(csrfRelayCookieName);
        const relayRefreshToken = getRelayCookieValue("insforge_refresh_token", { decode: true });
        // Issue #1074: the backend rotates refresh tokens, but this proxy and
        // `mintAccessToken` used to POST the same token independently. A page
        // refresh concurrent with a background account read then consumed the
        // token twice — the loser got 401 and the SPA signed the user out.
        // Route every refresh that still has a persisted token through the
        // shared mint (cache + single-flight + one retry against a just-
        // rotated file) so both callers share one result.
        if (p === "/api/auth/refresh" && relayRefreshToken && String(req.method || "GET").toUpperCase() === "POST") {
          for await (const _chunk of req) { /* drain unused body */ }
          const latestRuntime = getRuntime();
          if (latestRuntime.configurationError || latestRuntime.baseUrl !== runtime.baseUrl || latestRuntime.anonKey !== runtime.anonKey) {
            json(res, { code: "instance_changed", error: "The configured backend changed during authentication. Reload and sign in again." }, 409);
            return true;
          }
          const mintOpts = {
            baseUrl: insforgeBase,
            anonKey: runtime.anonKey,
            timeoutMs: runtime.httpTimeoutMs,
            throwOnFailure: true,
          };
          const rejectIfRefreshContextChanged = () => {
            const currentRuntime = getRuntime();
            if (currentRuntime.configurationError || currentRuntime.baseUrl !== runtime.baseUrl || currentRuntime.anonKey !== runtime.anonKey) {
              json(res, { code: "instance_changed", error: "The configured backend changed during authentication. Reload and sign in again." }, 409);
              return true;
            }
            if (authSessionAtStart !== getCloudAccountSessionGeneration()) {
              json(res, { error: "Account session changed", code: "auth_session_changed" }, 409);
              return true;
            }
            return false;
          };
          let minted = null;
          try {
            try {
              minted = await mintAccessToken({ ...mintOpts, refreshToken: relayRefreshToken });
            } catch (error) {
              // Only retry a consumed-token 401 against a just-rotated
              // persisted token for the SAME backend/session. Otherwise a
              // rejected mint from instance A could submit instance B's
              // newly saved refresh token to A.
              if (rejectIfRefreshContextChanged()) return true;
              const latest = getRelayCookieValue("insforge_refresh_token", { decode: true });
              if (latest && latest !== relayRefreshToken && error?.status === 401) {
                minted = await mintAccessToken({ ...mintOpts, refreshToken: latest });
              } else {
                throw error;
              }
            }
          } catch (error) {
            if (rejectIfRefreshContextChanged()) return true;
            // performMint tags every non-OK HTTP status as auth_rejected.
            // Only a real 401 means the credential was consumed/invalid;
            // 429/503 must not sign the SPA out.
            if (error?.status === 401) {
              stopLimitsForExpiredSession();
              json(res, { error: "AUTH_UNAUTHORIZED", message: "Invalid or expired refresh token" }, 401);
              return true;
            }
            if (
              error?.code === "auth_rejected"
              && error.status >= 400
              && error.status < 500
              && error.status !== 408
              && error.status !== 429
            ) {
              json(res, {
                code: error.code,
                error: "AUTH_REJECTED",
                message: error.message || `Auth request rejected (${error.status})`,
              }, error.status);
              return true;
            }
            throw error;
          }
          if (rejectIfRefreshContextChanged()) return true;
          if (!minted?.accessToken) {
            stopLimitsForExpiredSession();
            json(res, { error: "AUTH_UNAUTHORIZED", message: "Invalid or expired refresh token" }, 401);
            return true;
          }
          if (minted.user?.id && localSyncDeviceTokenUserId && minted.user.id !== localSyncDeviceTokenUserId) {
            stopLimitsForExpiredSession();
          }
          const payload = { accessToken: minted.accessToken };
          if (minted.refreshToken) payload.refreshToken = minted.refreshToken;
          if (minted.user) payload.user = minted.user;
          // Persist the rotation without bumping sessionGeneration — that
          // would 409 a concurrent waiter that shared this mint.
          // setRelayRefreshToken matches the background account-read path.
          if (minted.refreshToken) setRelayRefreshToken(minted.refreshToken);
          if (minted.csrfToken) setRelayCsrfToken(minted.csrfToken);
          // Cache hits return csrfToken:null. The SDK still needs the current
          // CSRF to sign out; without it, logout 403s and a reload signs the
          // user back in. Fall back to the relayed token we just persisted.
          const csrfToken = minted.csrfToken || getRelayCookieValue(csrfRelayCookieName);
          if (csrfToken) payload.csrfToken = csrfToken;
          rememberIssuedAccessToken(minted.accessToken, fingerprintFor(runtime));
          const resBody = Buffer.from(JSON.stringify(payload));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(resBody);
          return true;
        }
        // A cookie-less client (fresh WebView after an app update/restart) has no
        // browser session to pair a CSRF token with — the persisted refresh token
        // replayed through the mobile flow is the only viable recovery. The relay
        // csrf token must NOT force the cookie/csrf path here: background mobile
        // rotations (cloud-account.js) can leave it stale, and a stale csrf turns
        // recovery into 403 Invalid CSRF and signs the user out.
        const shouldUseRelayRefreshFallback =
          p === "/api/auth/refresh" && !hasClientCookie && relayRefreshToken;
        if (p === "/api/auth/refresh" && relayCsrfToken && !shouldUseRelayRefreshFallback) {
          proxyHeaders["x-csrf-token"] = relayCsrfToken;
        }
        const hasEffectiveCsrfHeader =
          hasCsrfHeader ||
          (typeof proxyHeaders["x-csrf-token"] === "string" && proxyHeaders["x-csrf-token"].trim().length > 0);
        let shouldInjectRelayCookies =
          p !== "/api/auth/refresh" || hasClientCookie || hasEffectiveCsrfHeader;
        if (shouldUseRelayRefreshFallback) {
          shouldInjectRelayCookies = false;
        }

        // Inject relay cookies so WebView benefits from browser's login session.
        // Refresh requests need either a browser cookie or an explicit CSRF token;
        // otherwise replaying a stale persisted refresh cookie just manufactures
        // Invalid CSRF errors on startup.
        const originalCookieHeader = normalizeCookieHeader(proxyHeaders["cookie"]);
        const mergedCookie = shouldInjectRelayCookies
          ? buildRelayCookieHeader(originalCookieHeader, {
              relayPrecedenceNames: p === "/api/auth/refresh"
                ? [csrfRelayCookieName, "insforge_refresh_token"]
                : [],
            })
          : originalCookieHeader;
        const injectedRelayCookies =
          shouldInjectRelayCookies && relayCookies.size > 0 && mergedCookie !== originalCookieHeader;
        if (mergedCookie) proxyHeaders["cookie"] = mergedCookie;
        else delete proxyHeaders["cookie"];

        const bodyChunks = [];
        for await (const chunk of req) bodyChunks.push(chunk);
        let proxyBody = bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : undefined;
        let effectiveTargetUrl = targetUrl;
        if (shouldUseRelayRefreshFallback) {
          effectiveTargetUrl = `${insforgeBase.replace(/\/$/, "")}/api/auth/refresh?client_type=mobile`;
          proxyHeaders["content-type"] = "application/json";
          delete proxyHeaders["content-length"];
          proxyBody = Buffer.from(JSON.stringify({ refresh_token: relayRefreshToken }), "utf8");
        }
        let proxyRes = await fetch(effectiveTargetUrl, {
          method: req.method || "GET",
          headers: proxyHeaders,
          body: proxyBody,
          credentials: "include",
          redirect: "manual",
        });
        let resBody = Buffer.from(await proxyRes.arrayBuffer());

        // Stale-CSRF rescue: 403 Invalid CSRF on refresh does NOT mean the
        // session is dead — background mobile rotations (cloud-account.js) can
        // desync the relayed csrf from a still-valid refresh token. Replay the
        // persisted refresh token through the csrf-free mobile flow before
        // letting the client sign out.
        const isStaleCsrf403 =
          p === "/api/auth/refresh"
          && proxyRes.status === 403
          && /invalid csrf token/i.test(resBody.toString("utf8"));
        if (isStaleCsrf403 && relayRefreshToken && !shouldUseRelayRefreshFallback) {
          const rescueHeaders = { ...proxyHeaders, "content-type": "application/json" };
          delete rescueHeaders["cookie"];
          delete rescueHeaders["x-csrf-token"];
          delete rescueHeaders["content-length"];
          const rescueRes = await fetch(
            `${insforgeBase.replace(/\/$/, "")}/api/auth/refresh?client_type=mobile`,
            {
              method: "POST",
              headers: rescueHeaders,
              body: JSON.stringify({ refresh_token: relayRefreshToken }),
              credentials: "include",
              redirect: "manual",
            },
          );
          if (rescueRes.ok) {
            proxyRes = rescueRes;
            resBody = Buffer.from(await rescueRes.arrayBuffer());
          }
        }

        const latestRuntime = getRuntime();
        if (latestRuntime.configurationError || latestRuntime.baseUrl !== runtime.baseUrl || latestRuntime.anonKey !== runtime.anonKey) {
          json(res, { code: "instance_changed", error: "The configured backend changed during authentication. Reload and sign in again." }, 409);
          return true;
        }
        // Error responses must not mutate relay state: a 403's deletion
        // set-cookie (insforge_refresh_token=; Expires=1970) would otherwise
        // destroy a still-valid persisted session.
        if ((p === "/api/auth/refresh" || p === "/api/auth/logout") &&
            authSessionAtStart !== getCloudAccountSessionGeneration()) {
          json(res, { error: "Account session changed", code: "auth_session_changed" }, 409);
          return true;
        }
        if (p === "/api/auth/refresh" && proxyRes.status === 401) stopLimitsForExpiredSession();
        const allowRelayCapture = proxyRes.status < 400;
        // fetch has already decoded gzip/br. The upstream byte count and
        // encoding no longer describe the body returned on loopback.
        const responseHeaders = [...proxyRes.headers.entries()]
          .filter(([k]) => !["transfer-encoding", "connection", "content-encoding", "content-length"].includes(k.toLowerCase()))
          .map(([k, v]) => {
            if (k.toLowerCase() === "set-cookie") {
              const rewritten = v.replace(/;\s*[Dd]omain=[^;]*/gi, "");
              if (allowRelayCapture) captureSetCookies(rewritten);
              return [k, rewritten];
            }
            return [k, v];
          });
        res.writeHead(proxyRes.status, Object.fromEntries(responseHeaders));
        if (proxyRes.status >= 200 && proxyRes.status < 300) {
          if (p === "/api/auth/logout") {
            clearRelayCookies("sign out");
          } else {
            captureAuthTokensFromBody(resBody, proxyRes.headers.get("content-type"), {
              newLogin: p !== "/api/auth/refresh", sourceFingerprint: fingerprintFor(runtime),
            });
          }
        }
        if (
          isStaleCsrf403
          && proxyRes.status === 403
          && injectedRelayCookies
          && !hasClientCookie
        ) {
          clearRelayCookies("stale refresh cookie without local CSRF context");
        }
        res.end(resBody);
      } catch (e) {
        const proxyCode = e?.code === "auth_network" || e?.code === "auth_timeout"
          ? e.code
          : "auth_proxy_error";
        json(res, {
          code: proxyCode,
          error: "AUTH_PROXY_ERROR",
          message: `Auth proxy error: ${describeFetchError(e)}`,
        }, 502);
      }
      return true;
    }

    // --- ip-check proxy: reverse-proxy ip.net.coffee (issue #81) ---
    // Lock-down: GET/HEAD only, restricted path prefixes, do not forward
    // browser credentials or fingerprintable headers. Without these limits
    // /proxy/ipcheck is an open reverse-proxy any local process can abuse
    // (exfiltrate dashboard cookies, anonymously POST through user IP).
    if (p.startsWith(`${IP_CHECK_PROXY_PREFIX}/`) || p === IP_CHECK_PROXY_PREFIX) {
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      const targetPath = p === IP_CHECK_PROXY_PREFIX
        ? "/"
        : p.slice(IP_CHECK_PROXY_PREFIX.length) || "/";
      const ALLOWED_PREFIXES = [
        "/api/geoip/",
        "/api/geoip-batch",
        "/api/iprisk/",
        "/api/dns/result/",
        "/claude/status.json",
        "/favicons/",
        "/ip/",
      ];
      if (!ALLOWED_PREFIXES.some((prefix) => targetPath.startsWith(prefix))) {
        json(res, { error: "Path not allowed" }, 403);
        return true;
      }
      const targetUrl = `${IP_CHECK_TARGET}${targetPath}${url.search || ""}`;
      try {
        // Whitelist forwarded headers — no cookies, no auth, no fingerprintable
        // identity. Only what the upstream needs to negotiate content. Do not
        // set `host` explicitly: undici derives it from the URL, and some
        // versions reject a manual host header on fetch() (same forbidden-
        // header family that broke /api/auth/* in 5/13).
        const proxyHeaders = {
          accept: req.headers["accept"] || "*/*",
          "accept-language": req.headers["accept-language"] || "en",
          "accept-encoding": req.headers["accept-encoding"] || "gzip",
          "user-agent": "TokenTracker/IPCheck (https://www.tokentracker.cc)",
          referer: `${IP_CHECK_TARGET}${targetPath}`,
        };

        const proxyRes = await fetch(targetUrl, {
          method,
          headers: proxyHeaders,
          redirect: "manual",
        });

        const stripped = new Set([
          "transfer-encoding",
          "connection",
          "content-length",
          "content-encoding",
          "x-frame-options",
          "content-security-policy",
          "cross-origin-opener-policy",
          "cross-origin-embedder-policy",
          "cross-origin-resource-policy",
        ]);
        const responseHeaders = [...proxyRes.headers.entries()].filter(
          ([k]) => !stripped.has(k.toLowerCase()),
        );

        const resBody = Buffer.from(await proxyRes.arrayBuffer());
        res.writeHead(proxyRes.status, Object.fromEntries(responseHeaders));
        res.end(resBody);
      } catch (e) {
        json(res, { error: `IP check proxy error: ${e?.message || e}` }, 502);
      }
      return true;
    }

    // --- avatar proxy: fetch third-party avatars server-side ---
    // Why: WKWebView in TokenTrackerBar fails to load some users' Google /
    // GitHub avatars directly (network-stack / proxy / TLS quirks vary by
    // environment), even when the same URL renders fine in Safari. Proxying
    // through Node's fetch — which honors system proxy + cookies-of-none —
    // produces a same-origin <img> the WKWebView always accepts.
    // Lock-down: GET only; host allowlist of well-known avatar CDNs (no open
    // proxy); strip cookies/auth; small in-memory cache.
    if (p === "/api/avatar-proxy") {
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      const target = url.searchParams.get("url");
      if (!target) {
        json(res, { error: "Missing url" }, 400);
        return true;
      }
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        json(res, { error: "Invalid url" }, 400);
        return true;
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        json(res, { error: "Only http(s) allowed" }, 400);
        return true;
      }
      const AVATAR_HOST_ALLOWLIST = [
        "lh3.googleusercontent.com",
        "lh4.googleusercontent.com",
        "lh5.googleusercontent.com",
        "lh6.googleusercontent.com",
        "avatars.githubusercontent.com",
        "secure.gravatar.com",
        "www.gravatar.com",
        "gravatar.com",
        "cdn.discordapp.com",
        "pbs.twimg.com",
        "abs.twimg.com",
        "api.dicebear.com",
      ];
      const hostOk = AVATAR_HOST_ALLOWLIST.some(
        (h) => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`),
      );
      if (!hostOk) {
        json(res, { error: "Host not allowed" }, 403);
        return true;
      }

      const cacheKey = parsed.toString();
      const now = Date.now();
      const cached = avatarProxyCache.get(cacheKey);
      if (cached && now - cached.fetchedAt < AVATAR_PROXY_TTL_MS) {
        res.writeHead(200, {
          "Content-Type": cached.contentType,
          "Cache-Control": "public, max-age=3600",
          "X-Avatar-Cache": "HIT",
        });
        res.end(method === "HEAD" ? undefined : cached.body);
        return true;
      }

      try {
        const upstream = await fetch(cacheKey, {
          method,
          redirect: "follow",
          headers: {
            accept: req.headers["accept"] || "image/*",
            "accept-language": req.headers["accept-language"] || "en",
            "user-agent": "TokenTracker/AvatarProxy (https://www.tokentracker.cc)",
          },
        });
        if (!upstream.ok) {
          json(res, { error: `Upstream ${upstream.status}` }, upstream.status);
          return true;
        }
        const contentType = upstream.headers.get("content-type") || "image/png";
        if (!contentType.toLowerCase().startsWith("image/")) {
          json(res, { error: "Not an image" }, 415);
          return true;
        }
        const body = Buffer.from(await upstream.arrayBuffer());
        if (body.length <= AVATAR_PROXY_MAX_BYTES) {
          // Simple LRU: drop oldest if over capacity.
          if (avatarProxyCache.size >= AVATAR_PROXY_MAX_ENTRIES) {
            const oldestKey = avatarProxyCache.keys().next().value;
            if (oldestKey) avatarProxyCache.delete(oldestKey);
          }
          avatarProxyCache.set(cacheKey, { body, contentType, fetchedAt: now });
        }
        res.writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": "public, max-age=3600",
          "X-Avatar-Cache": "MISS",
        });
        res.end(method === "HEAD" ? undefined : body);
      } catch (e) {
        json(res, { error: `Avatar proxy error: ${e?.message || e}` }, 502);
      }
      return true;
    }

    // The browser supplies its current JWT only to prove ownership upstream.
    // Uploads use this server-held binding, never a caller's opaque device token.
    if (p === "/functions/tokentracker-cloud-session") {
      if (String(req.method).toUpperCase() !== "POST") { json(res, { error: "Method Not Allowed" }, 405); return true; }
      if (!isAuthorizedLocalMutation(req)) { json(res, { error: "Unauthorized" }, 401); return true; }
      try {
        const body = await readJsonBody(req);
        assertInsforgeRuntime(getRuntime());
        if (body.clear === true) {
          if (body.session_id && body.session_id === localCloudSession?.id) clearLocalSyncDeviceTokenCache();
          json(res, { ok: true }); return true;
        }
        if (!getCloudSyncPref()) { json(res, { code: "CLOUD_SYNC_DISABLED" }, 409); return true; }
        const accessToken = String(req.headers.authorization || "").replace(/^Bearer /i, "").trim();
        const ownerId = typeof body.expectedOwnerId === "string" ? body.expectedOwnerId.trim() : "";
        if (!accessToken || !ownerId) { json(res, { code: "auth_required" }, 401); return true; }
        const baseUrl = resolveAllowedInsforgeBaseUrl(body.insforgeBaseUrl || getRuntime().baseUrl, getRuntime());
        if (!baseUrl) { json(res, { error: "Unsupported insforgeBaseUrl override" }, 400); return true; }
        clearLocalSyncDeviceTokenCache(ownerId);
        const generation = localCloudGeneration;
        await Promise.all([...activeCloudSyncs].map(controller => controller.done).filter(Boolean));
        const issued = await issueDeviceTokenForLocalSync(qp, { baseUrl, accessToken, expectedOwnerId: ownerId, returnSession: true });
        if (generation !== localCloudGeneration) { json(res, { code: "auth_session_changed" }, 409); return true; }
        if (!issued?.token || !issued.deviceId) { json(res, { code: "auth_rejected" }, 401); return true; }
        localCloudSession = { id: crypto.randomUUID(), ownerId, baseUrl, generation, token: issued.token };
        cloudLimits.bind(ownerId, baseUrl, issued.token);
        json(res, { session_id: localCloudSession.id, device_id: issued.deviceId, created_at: issued.issuedAt });
      } catch (error) { json(res, { error: error.message, code: error.code || null, recovery_url: error.recoveryUrl || null }, error.status || 502); }
      return true;
    }

    if (p === "/functions/tokentracker-cloud-usage-reset") {
      if (!isAuthorizedLocalMutation(req) || req.headers["sec-fetch-site"] === "cross-site") { json(res, { error: "Unauthorized" }, 401); return true; }
      try {
        if (String(req.method).toUpperCase() === "GET") {
          json(res, { pending: Boolean(readCloudUsageReset(trackerDataDir)) }); return true;
        }
        if (String(req.method).toUpperCase() !== "POST") { json(res, { error: "Method Not Allowed" }, 405); return true; }
        const body = await readJsonBody(req);
        const session = localCloudSession;
        if (!getCloudSyncPref() || !session || body.cloudSessionId !== session.id || body.expectedOwnerId !== session.ownerId) {
          json(res, { code: "auth_session_changed" }, 409); return true;
        }
        const metadata = localSyncDeviceMetadata.get(session.token);
        const accessToken = String(req.headers.authorization || "").replace(/^Bearer /i, "").trim();
        const runtime = assertInsforgeRuntime(getRuntime());
        let claims;
        try { claims = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8")); } catch { /* rejected below */ }
        if (claims?.sub !== session.ownerId || !Number.isFinite(claims?.exp) || claims.exp * 1000 <= Date.now()) {
          json(res, { code: "auth_required" }, 401); return true;
        }
        const isCurrent = () => getCloudSyncPref() && localCloudSession === session && session.generation === localCloudGeneration &&
          claims.exp * 1000 > Date.now() && getRuntime().baseUrl === session.baseUrl;
        const result = await resetCloudDeviceUsage({ trackerDir: trackerDataDir, ownerId: session.ownerId,
          deviceId: metadata?.deviceId, baseUrl: session.baseUrl, anonKey: runtime.anonKey, accessToken, isCurrent });
        if (!isCurrent()) { json(res, { code: "auth_session_changed" }, 409); return true; }
        clearLocalSyncDeviceTokenCache();
        invalidateAfterAccountUpload();
        invalidateCloudAccountPayloadCache();
        json(res, { ...result, pending: true });
      } catch (error) { json(res, { error: error.code || "cloud_usage_reset_failed", code: error.code || null }, error.status || 502); }
      return true;
    }

    // --- local-sync (POST) ---
    if (p === "/functions/tokentracker-local-sync") {
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { ok: false, error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { ok: false, error: "Unauthorized" }, 401);
        return true;
      }
      try {
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch {
          body = {};
        }
        const currentRuntime = getRuntime();
        if (body.drain === true || body.cloudSessionId || body.insforgeBaseUrl || body.expectedOwnerId) assertInsforgeRuntime(currentRuntime);
        const extraEnv = { TOKENTRACKER_CLOUD_RECHECK: "0", TOKENTRACKER_INSFORGE_BASE_URL: currentRuntime.baseUrl, TOKENTRACKER_INSFORGE_ANON_KEY: currentRuntime.anonKey || "" };
        const drain = body.drain === true;
        // A user action after membership/resume may probe the server again.
        // The server still enforces membership, paused slots and its deadline.
        if (drain && body.recheckCloudAccess === true && body.auto !== true) {
          extraEnv.TOKENTRACKER_CLOUD_RECHECK = "1";
        }
        // Native Sync Now combines an incremental background scan with a full
        // cloud drain. A plain {drain:true} request remains an exhaustive sync.
        const auto = body.auto === true;
        const background =
          auto && (body.background === true || body.lightweight === true);
        // The local server is the trust boundary for cloud-sync preferences.
        // A persisted device token must not let a native background request
        // upload after the user has explicitly disabled cloud sync.
        const publishAccount =
          background && body.publishAccount === true && getCloudSyncPref();
        const allLocalSources = background && body.allLocalSources === true;
        if (background && body.nativeOnlyWsl === true) {
          extraEnv.TOKENTRACKER_WSL_MODE = "native-only";
        }
        if (body.deviceToken != null && !background) {
          json(res, { ok: false, error: "Use the current cloud session", code: getCloudSyncPref() ? "auth_session_required" : "CLOUD_SYNC_DISABLED" }, 409);
          return true;
        }
        const browserSession = body.cloudSessionId ? localCloudSession : null;
        if (body.cloudSessionId === "" || (body.expectedOwnerId && !body.cloudSessionId)) { json(res, { ok: false, code: "auth_session_required" }, 409); return true; }
        if (body.cloudSessionId && (!browserSession || body.cloudSessionId !== browserSession.id ||
            body.expectedOwnerId !== browserSession.ownerId || browserSession.generation !== localCloudGeneration || !getCloudSyncPref())) {
          json(res, { ok: false, code: "auth_session_changed" }, 409); return true;
        }
        if (browserSession) extraEnv.TOKENTRACKER_DEVICE_TOKEN = browserSession.token;
        let localSyncBaseUrl = null;
        if (body.insforgeBaseUrl != null) {
          const allowedBaseUrl = resolveAllowedInsforgeBaseUrl(body.insforgeBaseUrl, getRuntime());
          if (!allowedBaseUrl) {
            json(res, { ok: false, error: "Unsupported insforgeBaseUrl override" }, 400);
            return true;
          }
          extraEnv.TOKENTRACKER_INSFORGE_BASE_URL = allowedBaseUrl;
          localSyncBaseUrl = allowedBaseUrl;
        }
        if (browserSession) {
          extraEnv.TOKENTRACKER_INSFORGE_BASE_URL = browserSession.baseUrl;
          localSyncBaseUrl = browserSession.baseUrl;
        }
        const uploadGeneration = localCloudGeneration;
        if ((!background || publishAccount) &&
            !extraEnv.TOKENTRACKER_DEVICE_TOKEN &&
            getCloudSyncPref() &&
            getRefreshTokenForCloud()) {
          let issuedToken = null;
          const issuerSessionAtStart = getCloudAccountSessionGeneration();
          const issuerCloudPrefAtStart = cloudSyncPrefGeneration;
          try {
            issuedToken = await issueDeviceTokenForLocalSync(qp, { baseUrl: localSyncBaseUrl, expectedOwnerId: localCloudSession?.ownerId });
          } catch (e) {
            if (e?.code?.startsWith("cloud_") || e?.code === "auth_owner_mismatch") throw e;
            if (getRuntime().debug) {
              console.warn("[LocalAPI] local sync device token issue failed:", e?.message || e);
            }
          }
          if (issuerSessionAtStart !== getCloudAccountSessionGeneration()) {
            json(res, { ok: false, error: "Account session changed", code: "auth_session_changed" }, 409);
            return true;
          }
          if (!getCloudSyncPref() || issuerCloudPrefAtStart !== cloudSyncPrefGeneration) {
            json(res, { ok: false, error: "Cloud sync preference changed", code: "CLOUD_SYNC_CHANGED" }, 409);
            return true;
          }
          if (!issuedToken) {
            if (drain) {
              json(res, { ok: false, error: "Unable to issue cloud device token for local sync" }, 502);
              return true;
            }
          } else {
            extraEnv.TOKENTRACKER_DEVICE_TOKEN = issuedToken;
          }
        }
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN && uploadGeneration !== localCloudGeneration) {
          json(res, { ok: false, code: "auth_session_changed" }, 409); return true;
        }
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN) {
          const metadata = localSyncDeviceMetadata.get(extraEnv.TOKENTRACKER_DEVICE_TOKEN);
          if (metadata?.deviceId) extraEnv.TOKENTRACKER_CLOUD_DEVICE_ID = metadata.deviceId;
        }
        await Promise.all([...activeCloudSyncs].filter(controller => controller.signal.aborted).map(controller => controller.done).filter(Boolean));
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN && uploadGeneration !== localCloudGeneration) throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed", status: 409 });
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN && localSyncDeviceTokenUserId) {
          const uploadBaseUrl = localSyncBaseUrl || getRuntime().baseUrl;
          const reset = readCloudUsageReset(trackerDataDir);
          if (reset && (reset.ownerId !== localSyncDeviceTokenUserId || reset.baseUrl.replace(/\/$/, "") !== uploadBaseUrl.replace(/\/$/, "") ||
              (extraEnv.TOKENTRACKER_CLOUD_DEVICE_ID && reset.deviceId !== extraEnv.TOKENTRACKER_CLOUD_DEVICE_ID))) {
            json(res, { ok: false, code: "cloud_usage_reset_owner_changed" }, 409); return true;
          }
        }
        const controller = new AbortController();
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN) activeCloudSyncs.add(controller);
        const syncStartedAt = Date.now();
        if (localSyncDeviceTokenUserId) extraEnv.TOKENTRACKER_CLOUD_OWNER_ID = localSyncDeviceTokenUserId;
        extraEnv.TOKENTRACKER_LOCAL_SYNC_ATTEMPT_ID = crypto.randomUUID();
        const syncPromise = runSyncCommand(extraEnv, {
          signal: controller.signal,
          trackerDataDir: isolatedTrackerDataDir,
          syncContext,
          drain,
          auto,
          background,
          publishAccount,
          allLocalSources,
          waitForLock:
            !drain && !background && Boolean(extraEnv.TOKENTRACKER_DEVICE_TOKEN),
        });
        // The controller tracks the child, not this request: an account switch
        // must still be able to stop a sync that outlived its HTTP wait.
        controller.done = syncPromise.catch(() => {}).finally(() => activeCloudSyncs.delete(controller));
        const trackerStateDir = path.dirname(qp);
        const readQueuePending = () => {
          try {
            const queueState = JSON.parse(fs.readFileSync(path.join(trackerStateDir, "queue.state.json"), "utf8"));
            return fs.statSync(qp).size > Number(queueState.offset || 0) ||
              hasPendingHourlyRepairs(queueState);
          } catch { return true; }
        };
        const isCloudOwnerSynced = (state, pending) => {
          if (!state || !extraEnv.TOKENTRACKER_DEVICE_TOKEN) return false;
          const verifiedOwnerId = browserSession?.ownerId || localSyncDeviceTokenUserId;
          const lastSuccessMs = Number(state.lastSuccessMs || 0);
          const lastErrorStatus = Number(state.lastErrorStatus || 0);
          if (!verifiedOwnerId || lastSuccessMs <= 0) return false;
          if (lastErrorStatus >= 400 && lastErrorStatus !== 429) return false;
          if (lastSuccessMs >= syncStartedAt && pending) return false;
          try {
            if (readCloudUsageReset(trackerStateDir)) return false;
            const owner = JSON.parse(fs.readFileSync(path.join(trackerStateDir, "cloud-upload-owner.json"), "utf8"));
            const expectedBase = normalizeInstanceBaseUrl(localSyncBaseUrl || getRuntime().baseUrl);
            const ownerBase = normalizeInstanceBaseUrl(owner?.baseUrl);
            return owner?.ownerId === verifiedOwnerId &&
              Boolean(expectedBase) &&
              (ownerBase === expectedBase || (expectedBase === CLOUDFLARE_API_URL && dataBaseUrlFor(ownerBase) === CLOUDFLARE_API_URL));
          } catch { return false; }
        };
        const readUploadThrottleState = () => {
          try {
            return JSON.parse(fs.readFileSync(path.join(trackerStateDir, "upload.throttle.json"), "utf8"));
          } catch { return null; }
        };
        let throttledOwnerResponse = null;
        const result = await waitForSyncResponse(syncPromise).catch((error) => {
          if (uploadGeneration !== localCloudGeneration) throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed", status: 409 });
          const failure = currentCloudUploadFailure(syncStartedAt, { backoff: auto && drain, deviceToken: extraEnv.TOKENTRACKER_DEVICE_TOKEN, attemptId: extraEnv.TOKENTRACKER_LOCAL_SYNC_ATTEMPT_ID });
          if (auto && drain && !background && !publishAccount && browserSession && failure?.code === "SYNC_UPLOAD_BACKOFF") {
            const state = readUploadThrottleState();
            const pending = readQueuePending();
            if (isCloudOwnerSynced(state, pending)) {
              throttledOwnerResponse = {
                ok: true,
                uploaded: false,
                pending,
                throttled: true,
                owner_synced: true,
                ...(failure.nextAllowedAt ? { next_allowed_at: failure.nextAllowedAt } : {}),
              };
              return null;
            }
          }
          if (failure) Object.assign(error, failure);
          throw error;
        });
        if (throttledOwnerResponse) {
          json(res, throttledOwnerResponse);
          return true;
        }
        if (extraEnv.TOKENTRACKER_DEVICE_TOKEN && uploadGeneration !== localCloudGeneration) throw Object.assign(new Error("Account session changed"), { code: "auth_session_changed", status: 409 });
        const failure = currentCloudUploadFailure(syncStartedAt, { deviceToken: extraEnv.TOKENTRACKER_DEVICE_TOKEN, attemptId: extraEnv.TOKENTRACKER_LOCAL_SYNC_ATTEMPT_ID });
        if (failure) throw Object.assign(new Error("Cloud upload failed"), failure);
        invalidateAfterAccountUpload();
        if (drain) invalidateCloudAccountPayloadCache();
        try {
          const { resetUsageLimitsCache } = require("./usage-limits");
          resetUsageLimitsCache();
        } catch (_e) {
          // ignore if module load fails
        }
        let cloudAccess = { uploaded: false, pending: true, owner_synced: false };
        const state = readUploadThrottleState();
        if (state) {
          if (state.nextAllowedAtMs) cloudAccess.next_allowed_at = new Date(state.nextAllowedAtMs).toISOString();
          cloudAccess.uploaded = state.lastSuccessAttemptId === extraEnv.TOKENTRACKER_LOCAL_SYNC_ATTEMPT_ID &&
            Number(state.lastSuccessMs || 0) >= syncStartedAt;
          cloudAccess.pending = readQueuePending();
          cloudAccess.owner_synced = isCloudOwnerSynced(state, cloudAccess.pending);
        }
        json(res, { ok: true, ...result, ...cloudAccess });
      } catch (e) {
        json(res, { ok: false, error: e?.message, code: e?.code ?? null, recovery_url: e?.recoveryUrl ?? null, next_allowed_at: e?.nextAllowedAt ?? null, retry_after_seconds: e?.retryAfterMs ? Math.ceil(e.retryAfterMs / 1000) : null, stdout: e?.stdout || "", stderr: e?.stderr || "" }, e?.status || 500);
      }
      return true;
    }

    // --- wrapped (year-end summary, à la Spotify Wrapped) ---
    if (isWrapped) {
      const yearParam = url.searchParams.get("year");
      const year = yearParam ? Number(yearParam) : null;
      const tzParam = url.searchParams.get("tz");
      const tzOffsetMinutes = tzParam != null && tzParam !== "" && Number.isFinite(Number(tzParam))
        ? Number(tzParam)
        : 0;
      const { rows, scope, excludedSources } = await scopedQueueRows(qp, url);
      const { aggregateWrapped } = require("./wrapped-aggregator");
      const summary = aggregateWrapped(rows, {
        ...(Number.isInteger(year) ? { year } : {}),
        tzOffsetMinutes,
      });

      if (p === "/functions/tokentracker-wrapped-html") {
        const { renderWrappedHtml } = require("./wrapped-html");
        const lang = url.searchParams.get("lang");
        const handle = url.searchParams.get("handle") || "";
        const theme = url.searchParams.get("theme") === "pixel" ? "pixel" : undefined;
        const html = renderWrappedHtml(summary, { handle, lang, theme });
        const headers = {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        };
        if (url.searchParams.get("download") === "1") {
          headers["Content-Disposition"] = `attachment; filename="tokentracker-wrapped-${summary.year}.html"`;
        }
        res.writeHead(200, headers);
        res.end(html);
        return true;
      }

      json(res, { scope, excluded_sources: excludedSources, ...summary });
      return true;
    }

    // --- account (cross-device) view proxy for the native popover ---
    // When ?account=1 and the user is signed in with cloud sync on, serve the
    // same cross-device aggregate the dashboard shows; otherwise tag the
    // response (X-TokenTracker-Account-View: 0 plus an
    // X-TokenTracker-Account-Fallback reason) so the popover knows it got local
    // single-machine data and whether that is permanent (signed out / cloud
    // sync off) or transient, and fall through to the local handler below.
    if (url.searchParams.get("account") === "1") {
      const usageSlug = p.startsWith("/functions/") ? p.slice("/functions/".length) : "";
      if (accountSlugFor(usageSlug)) {
        const result = await tryServeAccountView(usageSlug, url, res);
        if (result === "served") return true;
        res.setHeader("X-TokenTracker-Account-View", "0");
        res.setHeader("X-TokenTracker-Account-Fallback", result);
      }
    }

    // --- usage-summary ---
    if (p === "/functions/tokentracker-usage-summary") {
      const { rows, rollingRows, scope, excludedSources } = await scopedQueueRows(qp, url, inWindow);
      json(res, withUsageScope(await buildUsageSummaryPayload(rows, url, rollingRows), scope, excludedSources));
      return true;
    }

    // --- usage-daily ---
    if (p === "/functions/tokentracker-usage-daily") {
      const { rows, scope, excludedSources } = await scopedQueueRows(qp, url, inWindow);
      json(res, withUsageScope(await buildUsageDailyPayload(rows, url), scope, excludedSources));
      return true;
    }

    // --- outcomes (opt-in quality-per-dollar / Effective Tokens; sidecar) ---
    // Reads the optional ~/.tokentracker/tracker/outcomes.jsonl sidecar and
    // joins it to the existing token/$ rows at READ time. Returns
    // available:false with empty arrays when the user hasn't opted in, so the
    // dashboard renders exactly as before. This path NEVER reads or writes
    // queue.jsonl's schema or the sync path (see GitHub #229).
    if (p === "/functions/tokentracker-outcomes") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const {
        readAllOutcomesData,
        computeQualityPerDollar,
      } = require("./outcomes-engine");
      // Refresh the independent metadata-only sidecars before joining. Any
      // scanner failure degrades to the existing manual outcomes file.
      try {
        const { buildSessionAnalytics } = require("./session-analytics");
        const { buildGitOutcomes } = require("./git-outcomes");
        const sessions = await buildSessionAnalytics();
        await buildGitOutcomes(sessions);
      } catch (error) {
        console.error("[outcomes] automatic Git attribution failed:", error?.message || error);
      }
      const outcomes = readAllOutcomesData();
      if (!outcomes.length) {
        json(res, { available: false, from, to, by_model: [], by_tool: [], totals: null });
        return true;
      }
      const { rows, scope, excludedSources } = await scopedQueueRows(qp, url);
      const result = computeQualityPerDollar(rows, outcomes, { from, to });
      json(res, { from, to, scope, excluded_sources: excludedSources, ...result });
      return true;
    }

    // --- metadata-only Claude/Codex session efficiency ---
    if (p === "/functions/tokentracker-session-insights") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const refresh = ["1", "true"].includes(url.searchParams.get("refresh"));
      const awaitInflight = ["1", "true"].includes(url.searchParams.get("await_inflight"));
      const wantsCsv = url.searchParams.get("format") === "csv";
      try {
        const sessionAnalytics = require("./session-analytics");
        const { summarizeSessions, sessionsToCsv } = sessionAnalytics;
        const canUseSwr =
          !refresh &&
          !awaitInflight &&
          !wantsCsv &&
          typeof sessionAnalytics.peekCachedSessionAnalytics === "function" &&
          sessionAnalytics.buildSessionAnalytics === sessionAnalytics._defaultBuildSessionAnalytics;
        let sessions = null;
        let swrFlags = null;
        if (canUseSwr) {
          const peek = sessionAnalytics.peekCachedSessionAnalytics();
          if (peek) {
            sessions = peek.rows;
            if (peek.stale) {
              sessionAnalytics.buildSessionAnalytics().catch((err) => {
                console.warn("[local-api] background session insights refresh failed:", err?.message || err);
              });
              swrFlags = { stale: true, refreshing: true };
            }
          }
        }
        if (!sessions) {
          // Refresh means "re-walk the session files", not "re-parse everything":
          // recheck skips the TTL but keeps per-file stat reuse.
          sessions = !refresh && awaitInflight && typeof sessionAnalytics.awaitInflightSessionAnalytics === "function"
            ? await sessionAnalytics.awaitInflightSessionAnalytics()
            : await sessionAnalytics.buildSessionAnalytics({ recheck: refresh });
        }
        if (url.searchParams.get("by_model_speed") === "1") {
          const zone = getTimeZoneContext(url);
          const { modelTimings } = require("./session-performance");
          const models = modelTimings(sessions, bucket => {
            if (inWindow) return inWindow(bucket);
            const day = rowDayKey(bucket, zone);
            return day && (!from || day >= from) && (!to || day <= to);
          });
          json(res, { models, ...(swrFlags || {}) });
          return true;
        }
        const includeSessions = wantsCsv || ["1", "true"].includes(url.searchParams.get("include_sessions"));
        const result = summarizeSessions(sessions, { from, to, includeSessions, ...getTimeZoneContext(url) });
        if (wantsCsv) {
          const content = sessionsToCsv(result.sessions);
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/csv; charset=utf-8");
          res.setHeader("Content-Disposition", "attachment; filename=tokentracker-sessions.csv");
          res.end(content);
          return true;
        }
        json(res, { from, to, ...result, ...(swrFlags || {}) });
      } catch (error) {
        json(res, { available: false, error: error?.message || "Session analytics failed" }, 500);
      }
      return true;
    }

    // --- metadata-only session browser (LOCAL ONLY) ---
    // Unlike session-insights this returns per-session rows that retain the
    // raw session_id + local project path so the dashboard can offer one-click
    // resume. It is intentionally served only from the local API and never
    // proxied to the cloud account view.
    if (p === "/functions/tokentracker-sessions") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const refresh = ["1", "true"].includes(url.searchParams.get("refresh"));
      const awaitInflight = ["1", "true"].includes(url.searchParams.get("await_inflight"));
      const limitParam = parseInt(url.searchParams.get("limit") || "0", 10);
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 2000) : 0;
      const includeBuckets = !["0", "false"].includes(String(url.searchParams.get("include_buckets") || "").toLowerCase());
      // The list page renders one model name plus a token/cost/performance
      // triple per model; the remaining per-model counters (~39 of 44 fields)
      // are not read by the dashboard, so the browser can opt out of them.
      const includeModelDetail = !["0", "false"].includes(String(url.searchParams.get("include_model_detail") || "").toLowerCase());
      // This payload contains local paths and resumable session identifiers.
      // The server is loopback-only; additionally prevent browser/proxy caches
      // from retaining the response after the page is closed.
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      try {
        const sessionAnalytics = require("./session-analytics");
        const { listSessionsForBrowser, resolveSessionSidecarPath } = sessionAnalytics;
        const timeZoneContext = getTimeZoneContext(url);
        const cacheParams = {
          sidecarPath: resolveSessionSidecarPath(os.homedir()),
          from,
          to,
          limit,
          includeBuckets,
          includeModelDetail,
          ...timeZoneContext,
        };
        const canUseSwr =
          !refresh &&
          !awaitInflight &&
          typeof sessionAnalytics.peekCachedSessionAnalytics === "function" &&
          sessionAnalytics.buildSessionAnalytics === sessionAnalytics._defaultBuildSessionAnalytics;
        const beforeCacheKey = sessionsResponseCacheKey(cacheParams);
        const cacheKey = (!refresh && !awaitInflight) ? beforeCacheKey : null;
        const cached = cacheKey ? getCachedSessionsResponse(cacheKey) : null;
        if (cached) {
          const freshness = canUseSwr ? sessionAnalytics.peekCachedSessionAnalytics({ includeRows: false }) : null;
          if (!canUseSwr || (freshness && !freshness.stale)) {
            await sendSessionsResponse(req, res, cached);
            return true;
          }
        }
        const peek = canUseSwr ? sessionAnalytics.peekCachedSessionAnalytics() : null;
        if (canUseSwr && peek) {
          if (peek.stale) {
            sessionAnalytics.buildSessionAnalytics().catch((err) => {
              console.warn("[local-api] background session refresh failed:", err?.message || err);
            });
            const result = listSessionsForBrowser(peek.rows, { from, to, limit, includeBuckets, includeModelDetail, ...timeZoneContext });
            const body = JSON.stringify({ from, to, ...result, stale: true, refreshing: true });
            // Never store a transient stale/refreshing payload under the sidecar
            // cache key; a signature-matching background refresh only updates
            // meta.json and leaves session.queue.jsonl's stat key unchanged.
            const entry = rememberSessionsResponse(null, Buffer.from(body));
            await sendSessionsResponse(req, res, entry);
            return true;
          }
          const result = listSessionsForBrowser(peek.rows, { from, to, limit, includeBuckets, includeModelDetail, ...timeZoneContext });
          const afterBuildCacheKey = sessionsResponseCacheKey(cacheParams);
          const body = JSON.stringify({ from, to, ...result });
          const afterSerializeCacheKey = sessionsResponseCacheKey(cacheParams);
          const cacheable = Boolean(afterBuildCacheKey) &&
            afterBuildCacheKey === afterSerializeCacheKey &&
            result.data_health.status !== "partial";
          const entry = rememberSessionsResponse(cacheable ? afterBuildCacheKey : null, Buffer.from(body));
          await sendSessionsResponse(req, res, entry);
          return true;
        }
        const sessions = !refresh && awaitInflight && typeof sessionAnalytics.awaitInflightSessionAnalytics === "function"
          ? await sessionAnalytics.awaitInflightSessionAnalytics()
          : await sessionAnalytics.buildSessionAnalytics({ recheck: refresh });
        const result = listSessionsForBrowser(sessions, { from, to, limit, includeBuckets, includeModelDetail, ...timeZoneContext });
        const afterBuildCacheKey = sessionsResponseCacheKey(cacheParams);
        const body = JSON.stringify({ from, to, ...result });
        const afterSerializeCacheKey = sessionsResponseCacheKey(cacheParams);
        const cacheable = Boolean(afterBuildCacheKey) &&
          afterBuildCacheKey === afterSerializeCacheKey &&
          result.data_health.status !== "partial";
        const entry = rememberSessionsResponse(cacheable ? afterBuildCacheKey : null, Buffer.from(body));
        await sendSessionsResponse(req, res, entry);
      } catch (error) {
        // Node fs errors embed the absolute path ("EACCES ... open '/Users/…'").
        // Keep that out of the HTTP body and log it locally instead.
        console.warn("[local-api] session browser failed:", error?.message || error);
        json(res, { available: false, error: "Session browser failed" }, 500);
      }
      return true;
    }

    // --- fixed context overhead audit (counts and estimates only) ---
    if (p === "/functions/tokentracker-context-health") {
      const { computeContextHealth } = require("./context-health");
      json(res, computeContextHealth({ home: os.homedir(), cwd: process.cwd(), env: process.env }));
      return true;
    }

    // --- usage-heatmap ---
    if (p === "/functions/tokentracker-usage-heatmap") {
      const { rows, scope, excludedSources } = await scopedQueueRows(qp, url);
      json(res, withUsageScope(await buildUsageHeatmapPayload(rows, url), scope, excludedSources));
      return true;
    }

    // --- usage-model-breakdown ---
    if (p === "/functions/tokentracker-usage-model-breakdown") {
      const { rows, scope, excludedSources } = await scopedQueueRows(qp, url, inWindow);
      json(res, withUsageScope(await buildUsageModelBreakdownPayload(rows, url), scope, excludedSources));
      return true;
    }

    // --- usage-category-breakdown (Claude + Codex + Grok) ---
    // Claude: splits historical Claude usage into seven semantic categories
    // mirroring Claude Code's /context view (approx).
    // Codex/Grok: tool-oriented breakdown, attributing per-turn token
    // totals to observed tool calls (heuristic).
    if (p === "/functions/tokentracker-usage-category-breakdown") {
      const from = url.searchParams.get("from") || "";
      const to = url.searchParams.get("to") || "";
      const requestedSource = (url.searchParams.get("source") || "claude").trim().toLowerCase();
      const selected = url.searchParams.get("device_id") || "";
      if (selected.startsWith("local:") ? selected !== `local:${getOrCreateMachineId(qp)}` : !selected && await localUsage.hasImports()) {
        json(res, { from, to, ...unsupportedCategoryPayload(requestedSource), reason: "local_history_only" });
        return true;
      }
      if (requestedSource === "claude") {
        try {
          const result = await computeClaudeCategoryBreakdown({ from, to, projectDir: process.cwd() });
          json(res, { from, to, ...result });
        } catch (e) {
          console.error("[LocalAPI] usage-category-breakdown:", e?.message || e);
          json(res, { from, to, ...unsupportedCategoryPayload("claude"), error: "compute_failed" }, 500);
        }
        return true;
      }

      if (requestedSource === "codex") {
        try {
          const timeZoneContext = getTimeZoneContext(url);
          const result = await computeCodexContextBreakdown({
            from,
            to,
            top: 50,
            timeZoneContext,
          });
          if (!Number(result?.totals?.total_tokens || 0)) {
            const fallback = buildCodexCategoryFallbackFromQueue(await readQueueData(qp), {
              from,
              to,
              timeZoneContext,
            });
            json(res, { from, to, ...fallback });
            return true;
          }
          json(res, { from, to, ...result });
        } catch (e) {
          console.error("[LocalAPI] usage-category-breakdown(codex):", e?.message || e);
          json(res, { from, to, ...unsupportedCategoryPayload("codex"), error: "compute_failed" }, 500);
        }
        return true;
      }

      if (requestedSource === "grok") {
        try {
          const timeZoneContext = getTimeZoneContext(url);
          const result = await computeGrokContextBreakdown({
            from,
            to,
            top: 50,
            timeZoneContext,
          });
          json(res, { from, to, ...result });
        } catch (e) {
          console.error("[LocalAPI] usage-category-breakdown(grok):", e?.message || e);
          json(res, { from, to, ...unsupportedCategoryPayload("grok"), error: "compute_failed" }, 500);
        }
        return true;
      }

      json(res, { from, to, ...unsupportedCategoryPayload(requestedSource) });
      return true;
    }

    // --- project-usage-summary ---
    if (p === "/functions/tokentracker-project-usage-summary") {
      // Use the per-project bucket log that rollout.js emits — it already
      // carries the actual tokens attributed to each (project_key, source,
      // hour_start). Falling back to "session-file count × total tokens"
      // (the old behavior) produced pure fiction: every short-and-hot
      // project got the same weight as every long-and-cold one.
      const limitParam = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(limitParam) && limitParam > 0
        ? Math.min(Math.floor(limitParam), PROJECT_USAGE_MAX_ENTRIES)
        : PROJECT_USAGE_MAX_ENTRIES;
      const { timeZoneContext, hasRange, dayInRange, projectRows } =
        await readProjectUsageContext(qp, url);

      const aggregateEntries = async (rows, keyOf, refOf) => {
        const byKey = new Map();
        let processed = 0;
        for (const row of rows) {
          if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
          if (inWindow && !inWindow(row)) continue;
          if (hasRange && !dayInRange(rowDayKey(row, timeZoneContext))) continue;
          const key = keyOf(row);
          if (!byKey.has(key)) {
            byKey.set(key, {
              project_key: key,
              project_ref: refOf(row),
              total_tokens: 0,
              billable_total_tokens: 0,
              input_tokens: 0,
              output_tokens: 0,
              cached_input_tokens: 0,
              cache_creation_input_tokens: 0,
              reasoning_output_tokens: 0,
              conversation_count: 0,
              sourceTotals: new Map(),
            });
          }
          const agg = byKey.get(key);
          agg.total_tokens += Number(row.total_tokens || 0);
          agg.billable_total_tokens += Number(
            row.billable_total_tokens ?? row.total_tokens ?? 0,
          );
          agg.input_tokens += Number(row.input_tokens || 0);
          agg.output_tokens += Number(row.output_tokens || 0);
          agg.cached_input_tokens += Number(row.cached_input_tokens || 0);
          agg.cache_creation_input_tokens += Number(row.cache_creation_input_tokens || 0);
          agg.reasoning_output_tokens += Number(row.reasoning_output_tokens || 0);
          agg.conversation_count += Number(row.conversation_count || 0);
          if (!agg.project_ref) agg.project_ref = refOf(row);
          const src = row.source || "unknown";
          agg.sourceTotals.set(
            src,
            (agg.sourceTotals.get(src) || 0) + Number(row.total_tokens || 0),
          );
        }
        return Array.from(byKey.values())
          .sort((a, b) => b.billable_total_tokens - a.billable_total_tokens)
          .slice(0, limit)
          .map(({ sourceTotals, ...entry }) => ({
            ...entry,
            total_tokens: String(entry.total_tokens),
            billable_total_tokens: String(entry.billable_total_tokens),
            sources: Array.from(sourceTotals.entries())
              .sort((a, b) => b[1] - a[1])
              .map(([source, totalTokens]) => ({ source, total_tokens: totalTokens })),
          }));
      };

      let entries = await aggregateEntries(
        projectRows,
        (row) => row.project_key || "unknown",
        (row) => row.project_ref || "",
      );

      // If no project-attributed rows exist yet (user hasn't synced project
      // attribution, or never used a project-capable CLI), fall back to
      // per-source aggregation over the main queue so the panel isn't
      // totally empty. This path used to also exist for the non-empty case
      // and produce wrong numbers; keep it only as the empty fallback.
      if (entries.length === 0 && projectRows.length === 0) {
        entries = await aggregateEntries(
          await readQueueData(qp),
          (row) => row.source || "unknown",
          // Synthetic source-only row: leave project_ref empty rather than
          // fabricating `https://${src}.ai`, which resolves to unrelated
          // domains (e.g. codex.ai, cursor.ai) and was sent to the
          // dashboard as a clickable href before v0.11.1 / this commit.
          () => "",
        );
      }

      json(res, { generated_at: new Date().toISOString(), entries });
      return true;
    }

    // --- project-usage-detail ---
    // Per-project drill-down for the Project Usage modal: daily series,
    // per-source breakdown, and aggregate stats. Everything comes from the
    // local project bucket log — no external requests, no git access.
    if (p === "/functions/tokentracker-project-usage-detail") {
      const projectKey = url.searchParams.get("project_key") || "";
      if (!projectKey) {
        json(res, { error: "missing_project_key" }, 400);
        return true;
      }
      const { from, to, timeZoneContext, dayInRange, projectRows } =
        await readProjectUsageContext(qp, url);

      const emptyMeasures = () => ({
        total_tokens: 0,
        billable_total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0,
        conversation_count: 0,
      });
      const addMeasures = (acc, row) => {
        acc.total_tokens += Number(row.total_tokens || 0);
        acc.billable_total_tokens += Number(
          row.billable_total_tokens ?? row.total_tokens ?? 0,
        );
        acc.input_tokens += Number(row.input_tokens || 0);
        acc.output_tokens += Number(row.output_tokens || 0);
        acc.cached_input_tokens += Number(row.cached_input_tokens || 0);
        acc.cache_creation_input_tokens += Number(row.cache_creation_input_tokens || 0);
        acc.reasoning_output_tokens += Number(row.reasoning_output_tokens || 0);
        acc.conversation_count += Number(row.conversation_count || 0);
      };

      let projectRef = "";
      const totals = emptyMeasures();
      const byDay = new Map();
      const bySource = new Map();
      let rangeTotalTokens = 0;
      let processed = 0;
      for (const row of projectRows) {
        if (++processed % AGGREGATION_BATCH_ROWS === 0) await yieldToRequests();
        const day = rowDayKey(row, timeZoneContext);
        if (!dayInRange(day) || (inWindow && !inWindow(row))) continue;
        rangeTotalTokens += Number(row.total_tokens || 0);
        if (row.project_key !== projectKey) continue;
        if (!projectRef && row.project_ref) projectRef = row.project_ref;
        addMeasures(totals, row);

        const src = row.source || "unknown";
        if (day) {
          // `models` keyed by source (project rows carry no model column) —
          // it feeds TrendMonitor's stacked-segment slot so the modal chart
          // colors by provider exactly like the dashboard's Usage Trend.
          if (!byDay.has(day)) byDay.set(day, { day, ...emptyMeasures(), models: {} });
          const dayAgg = byDay.get(day);
          addMeasures(dayAgg, row);
          dayAgg.models[src] = (dayAgg.models[src] || 0) + Number(row.total_tokens || 0);
        }

        if (!bySource.has(src)) {
          bySource.set(src, {
            source: src,
            total_tokens: 0,
            conversation_count: 0,
            dayKeys: new Set(),
          });
        }
        const srcAgg = bySource.get(src);
        srcAgg.total_tokens += Number(row.total_tokens || 0);
        srcAgg.conversation_count += Number(row.conversation_count || 0);
        if (day) srcAgg.dayKeys.add(day);
      }

      json(res, {
        generated_at: new Date().toISOString(),
        from,
        to,
        project_key: projectKey,
        project_ref: projectRef,
        totals,
        days_active: byDay.size,
        // All-project total over the same range so the client can render
        // "share of everything you tracked" without a second request.
        range_total_tokens: rangeTotalTokens,
        daily: Array.from(byDay.values()).sort((a, b) => compareCodeUnits(a.day, b.day)),
        sources: Array.from(bySource.values())
          .sort((a, b) => b.total_tokens - a.total_tokens)
          .map(({ dayKeys, ...src }) => ({ ...src, days_active: dayKeys.size })),
      });
      return true;
    }

    // --- user-status (stub) ---
    // Live "agent is working" state for the web pet (Windows/Linux hosts).
    if (p === "/functions/tokentracker-agent-activity") {
      if (req.method !== "GET") { json(res, { error: "Method Not Allowed" }, 405); return true; }
      if (!isPrivatePetRequest(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      json(res, require("./agent-activity").readAgentActivitySummary(trackerDataDir));
      return true;
    }

    if (p === "/functions/tokentracker-user-status") {
      json(res, {
        user_id: "local-user", email: "local@localhost", name: "Local User", is_public: false,
        created_at: new Date().toISOString(),
        pro: { active: true, sources: ["local"], expires_at: null, partial: false, as_of: new Date().toISOString() },
        // Cross-device popover state: whether account aggregation can be served
        // (signed in) and whether the dashboard's cloud-sync toggle is on.
        account: {
          available: Boolean(getRefreshTokenForCloud()),
          cloud_sync_enabled: getCloudSyncPref(),
          account_view: Boolean(getRefreshTokenForCloud()) && getCloudSyncPref(),
        },
      });
      return true;
    }

    // Explicit Cursor browser authorization. Never return the verifier or session token.
    if (p === "/functions/tokentracker-cursor-connection") {
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      res.setHeader("Cache-Control", "no-store");
      const method = String(req.method || "GET").toUpperCase();
      if (method === "GET") {
        json(res, cursorLogin.status());
        return true;
      }
      if (method !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      let body;
      try { body = await readJsonBody(req); } catch {
        json(res, { error: "Invalid JSON body" }, 400);
        return true;
      }
      try {
        let result;
        switch (body?.action) {
          case "start": result = cursorLogin.start(); break;
          case "poll": result = await cursorLogin.poll(body.attemptId); break;
          case "cancel": result = cursorLogin.cancel(body.attemptId); break;
          case "disconnect": result = cursorLogin.disconnect(); break;
          default:
            json(res, { error: "Unknown Cursor connection action" }, 400);
            return true;
        }
        if (result.status === "connected" || result.status === "disconnected") {
          require("./usage-limits").resetUsageLimitsCache({ invalidateInFlight: true });
        }
        json(res, result);
      } catch {
        json(res, { error: "Could not update the Cursor connection" }, 500);
      }
      return true;
    }

    if (p === "/functions/tokentracker-limit-profiles") {
      if (!isAuthorizedLocalMutation(req) || req.headers["sec-fetch-site"] === "cross-site") {
        json(res, { code: "unauthorized" }, 401);
        return true;
      }
      try {
        const profiles = () => ({
          profiles: limitProfiles.list(),
          traeCnEnabled: require("./trae-cn-config").isTraeCnUsageEnabled(process.env),
        });
        if (req.method === "GET") json(res, profiles());
        else if (req.method === "POST") {
          const input = await readJsonBody(req).catch(() => null);
          if (input?.action === "refresh") {
            const result = input.id === "trae-cn"
              ? await require("./trae-cn-limits").fetchTraeCnLimits()
              : await limitProfiles.refresh(input.id, input.force === true);
            json(res, result);
          } else if (["add", "remove", "rename"].includes(input?.action)) {
            limitProfiles.change(input.action, input);
            json(res, profiles());
          } else json(res, { code: "invalid_action" }, 400);
        } else json(res, { code: "method_not_allowed" }, 405);
      } catch (error) {
        if (error instanceof ProfileError) json(res, { code: error.message }, 400);
        else json(res, { code: "profiles_unavailable" }, 500);
      }
      return true;
    }

    if (p === "/functions/tokentracker-custom-credits-config") {
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { error: "Unauthorized" }, 401);
        return true;
      }
      const config = require("./custom-credits");
      const options = { trackerDir: trackerDataDir };
      const method = String(req.method || "GET").toUpperCase();
      try {
        if (method === "GET") {
          json(res, config.publicConfig(config.readConfig(options)));
          return true;
        }
        let result;
        if (method === "PUT") {
          let body;
          try { body = await readJsonBody(req); } catch {
            json(res, { error: "Invalid JSON body" }, 400);
            return true;
          }
          result = config.saveConfig(options, body);
        } else if (method === "DELETE") {
          result = config.clearConfig(options);
        } else {
          json(res, { error: "Method Not Allowed" }, 405);
          return true;
        }
        require("./usage-limits").resetUsageLimitsCache({ invalidateInFlight: true });
        json(res, result);
      } catch (error) {
        if (error instanceof config.ConfigError) json(res, { error: error.message }, 400);
        else json(res, { error: "Could not access custom credit settings." }, 500);
      }
      return true;
    }

    // --- provider API keys saved from the Limits panel ---
    // The key lives in a 0600 file next to the queue, never in the launch
    // environment: a global `launchctl setenv` reaches every launchd app on
    // macOS, which is exactly the cross-app leak in #837. GET only reports
    // whether a key exists and where it came from; it never echoes the secret.
    if (p === "/functions/tokentracker-provider-key") {
      const {
        envNameForProvider,
        isProviderId,
        normalizeApiKey,
        readStoredApiKey,
        writeStoredApiKey,
      } = require("./provider-api-key-store");
      const method = String(req.method || "GET").toUpperCase();
      if (method === "GET") {
        const provider = String(url.searchParams.get("provider") || "").trim();
        if (!isProviderId(provider)) {
          json(res, { error: "Unknown provider" }, 400);
          return true;
        }
        const envName = envNameForProvider(provider);
        const envValue = envName ? process.env[envName] : "";
        const hasEnvKey = typeof envValue === "string" && Boolean(envValue.trim());
        const hasStoredKey = Boolean(readStoredApiKey({ provider, trackerDir: trackerDataDir }));
        json(res, {
          provider,
          configured: hasEnvKey || hasStoredKey,
          source: hasEnvKey ? "env" : hasStoredKey ? "stored" : "none",
        });
        return true;
      }
      if (method === "POST" || method === "PUT") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { ok: false, error: "Unauthorized" }, 401);
          return true;
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch {
          json(res, { ok: false, error: "Invalid JSON body" }, 400);
          return true;
        }
        const provider = typeof body?.provider === "string" ? body.provider.trim() : "";
        if (!isProviderId(provider)) {
          json(res, { ok: false, error: "Unknown provider" }, 400);
          return true;
        }
        if (!normalizeApiKey(body?.apiKey)) {
          json(res, { ok: false, error: "Invalid API key" }, 400);
          return true;
        }
        try {
          await writeStoredApiKey({ provider, trackerDir: trackerDataDir, apiKey: body.apiKey });
        } catch {
          json(res, { ok: false, error: "Could not save the API key" }, 500);
          return true;
        }
        // The in-memory aggregate would otherwise keep serving the previous
        // credential's row (or "not configured") until its TTL expires.
        try {
          const { resetUsageLimitsCache, resolveOpencodeGoLimitsCachePath } = require("./usage-limits");
          resetUsageLimitsCache({ invalidateInFlight: true });
          if (provider === "opencode-go") {
            // The disk snapshot is the stale-bars fallback; it must not
            // outlive the key that produced it.
            await fs.promises.unlink(resolveOpencodeGoLimitsCachePath({ trackerDir: trackerDataDir }));
          }
        } catch {
          /* cache invalidation is best effort; the stored key is authoritative */
        }
        json(res, { ok: true, configured: true, source: "stored" });
        return true;
      }
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }

    // --- cloud-sync preference mirror ---
    // The dashboard's Settings → Account → Cloud sync toggle (a WebView
    // localStorage flag) is mirrored here so the auth-unaware native popover can
    // gate its account (cross-device) view on the same preference.
    if (p === "/functions/tokentracker-cloud-sync-pref") {
      const method = String(req.method || "GET").toUpperCase();
      if (method === "GET") {
        json(res, {
          enabled: getCloudSyncPref(),
          account_available: Boolean(getRefreshTokenForCloud()),
        });
        return true;
      }
      if (method === "POST" || method === "PUT") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { ok: false, error: "Unauthorized" }, 401);
          return true;
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch {
          body = {};
        }
        // Reject malformed payloads rather than silently coercing them to a
        // persisted `false` — this file is the shared cloud-sync preference, so
        // a bad write would desync the popover from the dashboard.
        if (typeof body?.enabled !== "boolean") {
          json(res, { ok: false, error: "enabled must be a boolean" }, 400);
          return true;
        }
        if (body.changedAtMs != null && (!Number.isSafeInteger(body.changedAtMs) || body.changedAtMs < 0)) {
          json(res, { ok: false, error: "changedAtMs must be a nonnegative safe integer" }, 400);
          return true;
        }
        setCloudSyncPref(body.enabled, body.changedAtMs ?? Date.now());
        json(res, { ok: true, enabled: getCloudSyncPref() });
        return true;
      }
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }

    // --- outbound proxy preference (manual / system / off) ---
    // Persisted on config.json next to the queue. GET is unauthenticated so the
    // settings page can probe availability; POST requires local-auth.
    if (p === "/functions/tokentracker-proxy-config") {
      const {
        normalizeProxyConfig,
        parseProxyPayload,
      } = require("./proxy-settings");
      const {
        applyUndiciProxyIfNeeded,
        getLastProxyApplyError,
        resolveEffectiveProxySource,
        invalidateSystemProxyCache,
      } = require("./proxy-env");
      const { writeFileAtomic, chmod600IfPossible } = require("./fs");
      const configPath = path.join(path.dirname(qp), "config.json");
      const readConfig = () => {
        try {
          const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
          return parsed && typeof parsed === "object" ? parsed : {};
        } catch {
          return {};
        }
      };
      const writeConfig = async (next) => {
        await writeFileAtomic(configPath, JSON.stringify(next, null, 2));
        await chmod600IfPossible(configPath);
      };
      const toResponse = (configObj) => {
        const normalized = normalizeProxyConfig(configObj?.proxy);
        const effective = resolveEffectiveProxySource({
          env: process.env,
          proxyConfig: configObj?.proxy,
        });
        return {
          mode: normalized.mode,
          protocol: normalized.protocol,
          host: normalized.host,
          port: normalized.port,
          effective: effective.source,
          applyError: getLastProxyApplyError(),
        };
      };
      const method = String(req.method || "GET").toUpperCase();
      if (method === "GET") {
        json(res, toResponse(readConfig()));
        return true;
      }
      if (method === "POST" || method === "PUT") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { ok: false, error: "Unauthorized" }, 401);
          return true;
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch {
          json(res, { ok: false, error: "invalid JSON" }, 400);
          return true;
        }
        const parsed = parseProxyPayload(body);
        if (!parsed.ok) {
          json(res, { ok: false, error: parsed.error }, 400);
          return true;
        }
        let proxyConfig;
        try {
          // Read-modify-write under the shared config lock so a concurrent
          // instance save cannot interleave and silently revert either change.
          await withConfigLock(async () => {
            const current = readConfig();
            const prevProxy = current.proxy && typeof current.proxy === "object" && !Array.isArray(current.proxy)
              ? current.proxy
              : {};
            current.proxy = {
              ...prevProxy,
              mode: parsed.value.mode,
              protocol: parsed.value.protocol,
              host: parsed.value.host,
              port: parsed.value.port,
            };
            await writeConfig(current);
            proxyConfig = current.proxy;
          });
        } catch (error) {
          json(res, { ok: false, error: error?.message || "failed to save proxy config" }, 500);
          return true;
        }
        invalidateSystemProxyCache();
        const applyResult = applyUndiciProxyIfNeeded({ proxyConfig });
        json(res, {
          ok: applyResult?.ok !== false,
          unprotected: applyResult?.unprotected === true,
          ...toResponse({ proxy: proxyConfig }),
        });
        return true;
      }
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }

    if (p === "/functions/tokentracker-proxy-test") {
      const { parseProxyPayload, buildProxyUrl } = require("./proxy-settings");
      const { runProxyConnectivityTest } = require("./proxy-env");
      if (String(req.method || "GET").toUpperCase() !== "POST") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      if (!isAuthorizedLocalMutation(req)) {
        json(res, { ok: false, error: "Unauthorized" }, 401);
        return true;
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        json(res, { ok: false, error: "invalid JSON" }, 400);
        return true;
      }
      const parsed = parseProxyPayload({ ...body, mode: "manual" });
      if (!parsed.ok) {
        json(res, { ok: false, error: parsed.error }, 400);
        return true;
      }
      const proxyUrl = buildProxyUrl({ ...parsed.value, mode: "manual" });
      const configPath = path.join(path.dirname(qp), "config.json");
      let config = {};
      try {
        config = JSON.parse(fs.readFileSync(configPath, "utf8")) || {};
      } catch {
        config = {};
      }
      const runtime = resolveRuntimeConfig({ config, env: process.env });
      const targetUrl = runtime.dashboardUrl || runtime.baseUrl;
      const result = await runProxyConnectivityTest({
        proxyUrl,
        targetUrl,
        timeoutMs: 5000,
      });
      json(res, result);
      return true;
    }

    // --- cloud instance target (official cloud vs self-hosted InsForge) ---
    // Persisted on config.json next to the queue. GET is unauthenticated so the
    // settings page can probe availability; POST requires local-auth. Saving
    // only writes the config — the next getRuntime() call notices the changed
    // fingerprint and performs the instance switch cleanup (relay cookies,
    // device identity, account-view state) itself.
    if (p === "/functions/tokentracker-instance-config") {
      const {
        DEFAULT_BASE_URL,
        DEFAULT_ANON_KEY,
        normalizeInstanceBaseUrl: normalizeInstance,
        isPublicAnonKey,
      } = require("./runtime-config");
      const { writeFileAtomic, chmod600IfPossible } = require("./fs");
      const configPath = path.join(path.dirname(qp), "config.json");
      const readConfig = () => {
        try {
          const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8"));
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("invalid_local_config");
          }
          return parsed;
        } catch (error) {
          if (error?.code === "ENOENT") return {};
          // A damaged or unreadable file is not an empty configuration.
          throw new Error("invalid_local_config");
        }
      };
      const writeConfig = async (next) => {
        // config.json carries the device token; keep the replacement private
        // from creation instead of relying on the chmod below (a crash between
        // write and chmod would otherwise leave it world-readable under a
        // permissive umask).
        await writeFileAtomic(configPath, JSON.stringify(next, null, 2), { mode: 0o600 });
        await chmod600IfPossible(configPath);
      };
      const describe = (runtime) => {
        const normalized = normalizeInstance(runtime.baseUrl) || "";
        const officialBase = normalized === CLOUDFLARE_API_URL || process.env.TOKENTRACKER_SESSION_MIGRATION === "1"
          ? CLOUDFLARE_API_URL : DEFAULT_BASE_URL;
        return {
          baseUrl: normalized,
          officialUrl: officialBase,
          custom: Boolean(normalized) && ![DEFAULT_BASE_URL, CLOUDFLARE_API_URL].includes(normalized),
          dashboardUrl: normalizeInstance(runtime.dashboardUrl) || "",
          anonKeySet: Boolean(runtime.anonKey),
          configurationError: runtime.configurationError || null,
        };
      };
      const method = String(req.method || "GET").toUpperCase();
      if (method === "GET") {
        json(res, describe(selectedRuntime));
        return true;
      }
      if (method === "POST" || method === "PUT") {
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { ok: false, error: "Unauthorized" }, 401);
          return true;
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch {
          json(res, { ok: false, error: "invalid JSON" }, 400);
          return true;
        }
        const requested = typeof body?.baseUrl === "string" ? normalizeInstance(body.baseUrl) : null;
        if (!requested) {
          json(res, { ok: false, error: "invalid_instance_url" }, 400);
          return true;
        }
        const official = [DEFAULT_BASE_URL, CLOUDFLARE_API_URL].includes(requested);
        if (!official) {
          const anonKey = typeof body?.anonKey === "string" ? body.anonKey.trim() : "";
          if (!anonKey) {
            json(res, { ok: false, error: "instance_anon_key_required" }, 400);
            return true;
          }
          if (!isPublicAnonKey(anonKey) || anonKey === DEFAULT_ANON_KEY) {
            json(res, { ok: false, error: "invalid_instance_anon_key" }, 400);
            return true;
          }
        }
        // Read-modify-write under the shared config lock so a concurrent proxy
        // save cannot interleave and silently revert either change. Write
        // failures surface as a JSON 500 (same contract as proxy-config),
        // not an unhandled rejection.
        let saved = false;
        let updated;
        try {
          await withConfigLock(async () => {
            let current = readConfig();
            const previous = resolveRuntimeConfig({ config: current, env: process.env });
            const nextKey = official ? DEFAULT_ANON_KEY : body.anonKey.trim();
            // The new server must never see credentials issued by an old
            // instance, even in the interval before getRuntime() runs.
            if (normalizeInstance(previous.baseUrl) !== requested || previous.anonKey !== nextKey) {
              current = clearDeviceIdentity(current);
            }
            if (official) {
              // Persist the official selection explicitly: merely deleting the
              // override would let a custom TOKENTRACKER_INSFORGE_BASE_URL in the
              // environment become active again while the UI reports success.
              current.baseUrl = requested;
              current.anonKey = DEFAULT_ANON_KEY;
              delete current.dashboardUrl;
            } else {
              current.baseUrl = requested;
              current.anonKey = nextKey;
              current.dashboardUrl = requested;
            }
            await writeConfig(current);
            saved = true;
            updated = describe(getRuntime());
          });
        } catch (error) {
          if (saved) {
            const pending = describe(pendingInstanceRepair());
            json(res, { ok: false, error: pending.configurationError, ...pending }, 503);
            return true;
          }
          json(res, { ok: false, error: error?.message === "invalid_local_config"
            ? "invalid_local_config" : "failed to save instance config" }, 500);
          return true;
        }
        json(res, { ok: true, ...updated });
        return true;
      }
      json(res, { error: "Method Not Allowed" }, 405);
      return true;
    }

    // --- telemetry preference (anonymous analytics opt-out mirror) ---
    // The dashboard's analytics init on localhost / native-app surfaces asks
    // this before sending anything, so TOKENTRACKER_NO_TELEMETRY /
    // DO_NOT_TRACK / config.json `"telemetry": false` turn off dashboard
    // analytics together with the daily heartbeat (src/lib/telemetry.js).
    if (p === "/functions/tokentracker-telemetry-pref") {
      const { isTelemetryDisabled } = require("./telemetry");
      let config = {};
      try {
        config = JSON.parse(fs.readFileSync(path.join(path.dirname(qp), "config.json"), "utf8")) || {};
      } catch {
        config = {};
      }
      json(res, { disabled: isTelemetryDisabled({ env: process.env, config }) });
      return true;
    }

    // --- post-update changelog & seen-version / wrapped announcement watermarks ---
    // Persisted in config.json next to the queue so dynamic Windows loopback
    // ports and full WebView localStorage never lose dismissal watermarks.
    if (
      p === "/functions/tokentracker-whats-new" ||
      p === "/functions/tokentracker-whats-new/ack" ||
      p === "/functions/tokentracker-wrapped/announced"
    ) {
      const { writeFileAtomic, chmod600IfPossible } = require("./fs");
      const configPath = path.join(path.dirname(qp), "config.json");
      const readConfigSafe = () => {
        try {
          const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
          return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
        } catch {
          return {};
        }
      };
      const readConfigStrict = () => {
        let raw;
        try {
          raw = fs.readFileSync(configPath, "utf8");
        } catch (err) {
          if (err && err.code === "ENOENT") return {};
          throw err;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("config.json does not contain a JSON object");
        }
        return parsed;
      };
      const writeConfig = async (next) => {
        await writeFileAtomic(configPath, JSON.stringify(next, null, 2), { mode: 0o600 });
        await chmod600IfPossible(configPath);
      };
      const resolvePackageVersion = () => {
        try {
          return require("../../package.json").version || "";
        } catch {
          return "";
        }
      };
      const method = String(req.method || "GET").toUpperCase();

      if (p === "/functions/tokentracker-wrapped/announced") {
        const VALID_KEY_RE = /^tokentracker-wrapped-(?:announced|toolbar)-year(?:\.[0-9a-z]+)?$/;
        const normalizeYear = (value) => {
          const num = Number(value);
          return Number.isInteger(num) && num >= 2000 && num <= 2100 ? num : 0;
        };
        if (method === "GET") {
          const key = String(url.searchParams.get("key") || "");
          if (!VALID_KEY_RE.test(key)) {
            json(res, { ok: false, error: "invalid key" }, 400);
            return true;
          }
          const config = readConfigSafe();
          const map = config.wrappedAnnouncedYears && typeof config.wrappedAnnouncedYears === "object" && !Array.isArray(config.wrappedAnnouncedYears)
            ? config.wrappedAnnouncedYears
            : {};
          json(res, { ok: true, year: normalizeYear(map[key]) });
          return true;
        }
        if (method !== "POST") {
          json(res, { error: "Method Not Allowed" }, 405);
          return true;
        }
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { ok: false, error: "Unauthorized" }, 401);
          return true;
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch {
          json(res, { ok: false, error: "invalid JSON" }, 400);
          return true;
        }
        const key = String(body?.key || "");
        const targetYear = normalizeYear(body?.year);
        if (!VALID_KEY_RE.test(key) || !targetYear) {
          json(res, { ok: false, error: "invalid key or year" }, 400);
          return true;
        }
        let savedYear = targetYear;
        try {
          await withConfigLock(async () => {
            const current = readConfigStrict();
            const map = current.wrappedAnnouncedYears && typeof current.wrappedAnnouncedYears === "object" && !Array.isArray(current.wrappedAnnouncedYears)
              ? { ...current.wrappedAnnouncedYears }
              : {};
            savedYear = Math.max(normalizeYear(map[key]), targetYear);
            map[key] = savedYear;
            current.wrappedAnnouncedYears = map;
            await writeConfig(current);
          });
        } catch (error) {
          json(res, { ok: false, error: error?.message || "failed to save wrapped announcement state" }, 500);
          return true;
        }
        json(res, { ok: true, year: savedYear });
        return true;
      }

      if (p === "/functions/tokentracker-whats-new/ack") {
        if (method !== "POST") {
          json(res, { error: "Method Not Allowed" }, 405);
          return true;
        }
        if (!isAuthorizedLocalMutation(req)) {
          json(res, { ok: false, error: "Unauthorized" }, 401);
          return true;
        }
        let body = {};
        try {
          body = await readJsonBody(req);
        } catch {
          json(res, { ok: false, error: "invalid JSON" }, 400);
          return true;
        }
        const targetVersion =
          normalizeWhatsNewVersion(body?.version) ||
          normalizeWhatsNewVersion(normalizedServerVersion) ||
          normalizeWhatsNewVersion(resolvePackageVersion());
        if (!targetVersion) {
          json(res, { ok: false, error: "invalid version" }, 400);
          return true;
        }
        let seenVersion = "";
        try {
          await withConfigLock(async () => {
            const current = readConfigStrict();
            seenVersion = markWhatsNewSeenVersion(current.whatsNewSeenVersion, targetVersion);
            current.whatsNewSeenVersion = seenVersion;
            await writeConfig(current);
          });
        } catch (error) {
          json(res, { ok: false, error: error?.message || "failed to save whats-new state" }, 500);
          return true;
        }
        json(res, { ok: true, seenVersion });
        return true;
      }

      if (method !== "GET") {
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }

      const mode = url.searchParams.get("mode") === "all" ? "all" : "since";
      const forceRefresh = url.searchParams.get("refresh") === "1";
      const forcePrompt = url.searchParams.get("force") === "1";
      const skipRemote = url.searchParams.get("skip_remote") === "1";
      const bundledParam = url.searchParams.get("bundled") || "";
      const bundledList = bundledParam
        .split(",")
        .map((item) => normalizeWhatsNewVersion(item))
        .filter(Boolean)
        .sort((a, b) => compareWhatsNewVersions(a, b));
      const bundledVersions = new Set(bundledList);
      const minBundledVersion = bundledList[0] || "";
      const currentVersion =
        normalizeWhatsNewVersion(url.searchParams.get("current")) ||
        normalizeWhatsNewVersion(normalizedServerVersion) ||
        normalizeWhatsNewVersion(resolvePackageVersion());

      const config = readConfigSafe();
      const seenVersion = normalizeWhatsNewVersion(config.whatsNewSeenVersion) || null;
      const isFreshInstall = !seenVersion && !fs.existsSync(qp);
      const newer = isNewerWhatsNewVersion(currentVersion, seenVersion);
      const shouldPrompt = mode === "since" && Boolean(currentVersion) && newer && (!isFreshInstall || forcePrompt);

      // Skip external GitHub API calls only when bundled summaries cover every
      // version in `(seenVersion, currentVersion]` without gaps (same major.minor
      // contiguous patches, or first-time single currentVersion when seenVersion is absent).
      const hasContiguousBundledCoverage = () => {
        if (!currentVersion || !bundledVersions.has(currentVersion)) return false;
        if (!seenVersion) return true;
        const seenParts = seenVersion.split(".").map((n) => Number.parseInt(n, 10));
        const curParts = currentVersion.split(".").map((n) => Number.parseInt(n, 10));
        if (seenParts.length !== 3 || curParts.length !== 3) return false;
        if (seenParts[0] !== curParts[0] || seenParts[1] !== curParts[1]) return false;
        const gap = curParts[2] - seenParts[2];
        if (gap <= 0 || gap > 20) return false;
        for (let patch = seenParts[2] + 1; patch <= curParts[2]; patch += 1) {
          if (!bundledVersions.has(`${curParts[0]}.${curParts[1]}.${patch}`)) {
            return false;
          }
        }
        return true;
      };
      const coveredByBundled =
        mode === "since" &&
        !forceRefresh &&
        Boolean(minBundledVersion) &&
        hasContiguousBundledCoverage();

      if ((mode === "since" && !shouldPrompt) || (mode === "since" && (skipRemote || coveredByBundled))) {
        json(res, {
          currentVersion,
          seenVersion,
          shouldPrompt,
          isFreshInstall,
          releasesUrl: RELEASES_PAGE_URL,
          entries: [],
          totalMatching: 0,
          fetchError: false,
          incomplete: false,
        });
        return true;
      }

      const { releases, fetchError, stale } = await whatsNew.getReleases({
        currentVersion,
        forceRefresh,
      });
      const candidates = filterReleasesInRange(releases, seenVersion, currentVersion, { mode });
      const enriched = await whatsNew.enrichEmptyReleases(candidates, {
        skipVersions: bundledVersions,
      });
      const compareIncomplete = enriched.some((entry) => Boolean(entry?.compareIncomplete));
      const currentCovered =
        !currentVersion ||
        bundledVersions.has(currentVersion) ||
        releases.some((r) => compareWhatsNewVersions(r?.version, currentVersion) === 0);
      const incomplete = Boolean(fetchError || compareIncomplete || (stale && !currentCovered));
      const entries = enriched
        .filter((entry) => entry && entry.hasNotes)
        .map(({ compareRange: _omitCompare, compareIncomplete: _omitIncomplete, ...rest }) => rest);

      json(res, {
        currentVersion,
        seenVersion,
        shouldPrompt,
        isFreshInstall,
        releasesUrl: RELEASES_PAGE_URL,
        entries,
        totalMatching: entries.length,
        fetchError: Boolean(fetchError),
        stale: Boolean(stale),
        incomplete,
      });
      return true;
    }

    // --- machine-id (stable per-machine device identity for cloud sync) ---
    // The dashboard reads this before issuing a cloud device token so the
    // device_name keys on the MACHINE, not the browser — see
    // getOrCreateMachineId above and dashboard/src/lib/cloud-sync.ts.
    if (p === "/functions/tokentracker-machine-id") {
      json(res, {
        machineId: await withConfigLock(() => getOrCreateMachineId(qp)),
        deviceName: getSystemDeviceName(),
      });
      return true;
    }

    // --- usage-hourly (stub for day-view) ---
    if (p === "/functions/tokentracker-usage-hourly") {
      const { rows, scope, excludedSources } = await scopedQueueRows(qp, url, inWindow);
      json(res, withUsageScope(await buildUsageHourlyPayload(rows, url), scope, excludedSources));
      return true;
    }

    // --- usage-monthly (stub for trend view) ---
    if (p === "/functions/tokentracker-usage-monthly") {
      const { rows, scope, excludedSources } = await scopedQueueRows(qp, url, inWindow);
      json(res, withUsageScope(await buildUsageMonthlyPayload(rows, url), scope, excludedSources));
      return true;
    }

    // --- Codex-compatible pet manager ---
    if (p === "/functions/tokentracker-pets") {
      const method = String(req.method || "GET").toUpperCase();
      const pets = require("./pet-packages");
      try {
        if (method === "GET") {
          if (url.searchParams.get("scope") === "codex") {
            const importable = pets.listCodexImportablePets();
            json(res, { importable, codexDetected: importable.length > 0 });
            return true;
          }
          json(res, {
            pets: pets.listInstalledPets().filter((pet) => !pet.id.startsWith("avatar-") || isPrivatePetOrigin(req)),
            hiddenBuiltinIds: pets.readHiddenBuiltinIds(),
          });
          return true;
        }
        if (method === "POST") {
          if (!isAuthorizedLocalMutation(req)) {
            json(res, { ok: false, error: "Unauthorized" }, 401);
            return true;
          }
          const body = await readJsonBody(req);
          if (body?.action === "install_url") {
            json(res, { ok: true, pet: await pets.installFromCodexPets(body.url || body.id) });
            return true;
          }
          if (body?.action === "remove") {
            const id = pets.normalizePetId(body.id);
            if (pets.isPrivateAvatarId(id) && !isPrivatePetOrigin(req)) {
              json(res, { ok: false, error: "Forbidden" }, 403);
              return true;
            }
            json(res, { ok: true, ...pets.removeInstalledPet(id) });
            return true;
          }
          if (body?.action === "import_codex") {
            json(res, { ok: true, ...pets.importFromCodex(body.ids) });
            return true;
          }
          json(res, { ok: false, error: "Unknown pets action" }, 400);
          return true;
        }
        json(res, { ok: false, error: "Method Not Allowed" }, 405);
      } catch (error) {
        json(res, { ok: false, error: error?.message || "Pet operation failed" }, 400);
      }
      return true;
    }

    // --- subscription manager (manual billing plans, issue #460) ---
    // User-entered renewal/expiry dates. Local-only store that lives next to
    // queue.jsonl; distinct from usage-limits window resets and the
    // auto-detected subscriptions in subscriptions.js.
    if (p === "/functions/tokentracker-subscription-manager") {
      const method = String(req.method || "GET").toUpperCase();
      const manager = require("./subscription-manager");
      const trackerDir = path.dirname(qp);
      try {
        if (method === "GET") {
          json(res, { subscriptions: await manager.listSubscriptions({ trackerDir }) });
          return true;
        }
        if (method === "POST") {
          if (!isAuthorizedLocalMutation(req)) {
            json(res, { ok: false, error: "Unauthorized" }, 401);
            return true;
          }
          const body = await readJsonBody(req);
          if (body?.action === "create") {
            json(res, {
              ok: true,
              subscription: await manager.createSubscription({
                trackerDir,
                fields: body.subscription || body,
              }),
            });
            return true;
          }
          if (body?.action === "update") {
            json(res, {
              ok: true,
              subscription: await manager.updateSubscription({
                trackerDir,
                id: body.id,
                fields: body.subscription || body,
              }),
            });
            return true;
          }
          if (body?.action === "delete") {
            json(res, {
              ok: true,
              ...(await manager.deleteSubscription({ trackerDir, id: body.id })),
            });
            return true;
          }
          json(res, { ok: false, error: "Unknown subscription-manager action" }, 400);
          return true;
        }
        json(res, { ok: false, error: "Method Not Allowed" }, 405);
      } catch (error) {
        json(res, { ok: false, error: error?.message || "Subscription operation failed" }, 400);
      }
      return true;
    }

    // --- skills manager ---
    if (p === "/functions/tokentracker-skills") {
      const method = String(req.method || "GET").toUpperCase();
      const skills = require("./skills-manager");
      try {
        if (method === "GET") {
          const mode = url.searchParams.get("mode") || "installed";
          if (mode === "installed") {
            json(res, { targets: skills.targetList(), skills: skills.listInstalledSkills() });
            return true;
          }
          if (mode === "repos") {
            json(res, { repos: skills.listRepos() });
            return true;
          }
          if (mode === "discover") {
            const force = url.searchParams.get("force") === "1";
            json(res, await skills.discoverSkills({ force }));
            return true;
          }
          if (mode === "search") {
            const data = await skills.searchSkillsSh(
              url.searchParams.get("q") || "",
              Number(url.searchParams.get("limit") || 20),
              Number(url.searchParams.get("offset") || 0),
            );
            json(res, data);
            return true;
          }
          if (mode === "popular") {
            const force = url.searchParams.get("force") === "1";
            json(res, await skills.fetchPopularSkillsSh({ force }));
            return true;
          }
          if (mode === "updates") {
            const force = url.searchParams.get("force") === "1";
            json(res, await skills.checkUpdates({ force }));
            return true;
          }
          if (mode === "activity") {
            const limit = Number(url.searchParams.get("limit") || 50);
            json(res, { activity: skills.readActivity(limit) });
            return true;
          }
          if (mode === "skill_usage") {
            const force = url.searchParams.get("force") === "1";
            const usage = await require("./skill-usage").scanSkillUsage({ force });
            await ensurePricingLoaded();
            // Join raw per-skill aggregates against installed skills so we can
            // separate user-installed skills (where "dead weight" = unused) from
            // Claude Code built-in tools (bash/agent/…), which dominate the logs
            // and are NOT uninstallable. Price each dated model group before
            // summing so historical invocations retain their effective rates.
            const installed = skills.listInstalledSkills();
            const skillDirectoryLeaf = (value) =>
              String(value || "").replace(/\\/g, "/").split("/").filter(Boolean).pop()?.trim().toLowerCase() || "";
            const leafCounts = new Map();
            for (const s of installed) {
              const leaf = skillDirectoryLeaf(s.directory);
              if (leaf) leafCounts.set(leaf, (leafCounts.get(leaf) || 0) + 1);
            }
            const installedByDirectory = new Map();
            const installedByLeaf = new Map();
            const nameCounts = new Map();
            const installedByName = new Map();
            for (const s of installed) {
              const dir = String(s.directory || "").trim().toLowerCase();
              if (dir) installedByDirectory.set(dir, s);
              const leaf = skillDirectoryLeaf(s.directory);
              if (leaf && leafCounts.get(leaf) === 1) installedByLeaf.set(leaf, s);
              const name = String(s.name || "").trim().toLowerCase();
              if (name) {
                nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
                if (!installedByName.has(name)) installedByName.set(name, s);
              }
            }
            const findInstalledSkill = (value) => {
              const norm = String(value || "").trim().toLowerCase();
              if (!norm) return null;
              if (installedByDirectory.has(norm)) return installedByDirectory.get(norm);
              if (installedByLeaf.has(norm)) return installedByLeaf.get(norm);
              if (nameCounts.get(norm) === 1) return installedByName.get(norm);
              if (leafCounts.get(norm) > 1) return null;
              return null;
            };
            const usedSkillIds = new Set();
            const priced = usage.skills.map((entry) => {
              let cost = 0;
              for (const group of entry.usageGroups) {
                cost += computeRowCost({ ...group, source: "claude" });
              }
              const match = findInstalledSkill(entry.skill);
              if (match?.id) usedSkillIds.add(match.id);
              return {
                skill: entry.skill,
                invocations: entry.invocations,
                lastUsedAt: entry.lastUsedAt,
                tokens: entry.tokens,
                cost,
                installed: Boolean(match),
                skillId: match?.id || null,
                directory: match?.directory || null,
              };
            });
            // Installed skills with zero invocations = dead-weight candidates.
            const unusedInstalled = installed
              .filter((s) => !s.readOnly && !usedSkillIds.has(s.id))
              .map((s) => ({ skillId: s.id, directory: s.directory, name: s.name }));
            json(res, {
              generatedAt: usage.generatedAt,
              scannedFiles: usage.scannedFiles,
              totalInvocations: usage.totalInvocations,
              cached: usage.cached,
              skills: priced,
              unusedInstalled,
            });
            return true;
          }
          json(res, { error: "Unknown skills mode" }, 400);
          return true;
        }

        if (method === "POST") {
          if (!isAuthorizedLocalMutation(req)) {
            json(res, { ok: false, error: "Unauthorized" }, 401);
            return true;
          }
          const body = await readJsonBody(req);
          const action = String(body?.action || "");
          if (action === "install") {
            json(res, { ok: true, skill: await skills.installSkill(body.skill, body.targets || ["claude", "codex"]) });
            return true;
          }
          if (action === "update_all") {
            // Partial success is normal, so this reports per-skill rather than failing.
            json(res, { ok: true, ...(await skills.updateSkills(Array.isArray(body.ids) ? body.ids : [])) });
            return true;
          }
          if (action === "uninstall") {
            json(res, { ok: true, ...(skills.uninstallSkill(body.id) || {}) });
            return true;
          }
          if (action === "restore") {
            json(res, { ok: true, skill: skills.restoreSkill(body.id) });
            return true;
          }
          if (action === "set_targets") {
            json(res, { ok: true, skill: skills.setSkillTargets(body.id, body.targets || []) });
            return true;
          }
          if (action === "import_local") {
            json(res, { ok: true, skill: skills.importLocalSkill(body.directory, body.targets || []) });
            return true;
          }
          if (action === "delete_local") {
            json(res, { ok: true, ...(skills.deleteLocalSkill(body.directory, body.targets || []) || {}) });
            return true;
          }
          if (action === "add_repo") {
            json(res, { ok: true, repo: skills.addRepo(body.repo) });
            return true;
          }
          if (action === "remove_repo") {
            json(res, { ok: true, ...(skills.removeRepo(body.owner, body.name) || {}) });
            return true;
          }
          json(res, { ok: false, error: "Unknown skills action" }, 400);
          return true;
        }

        json(res, { ok: false, error: "Method Not Allowed" }, 405);
      } catch (e) {
        json(res, { ok: false, error: e?.message || "Unknown skills error" }, 500);
      }
      return true;
    }

    // --- achievements (local badges) ---
    if (isAchievements) {
      const timeZoneContext = getTimeZoneContext(url);
      const queueRows = await readQueueData(qp);
      const { listAnnualAwards, listAnnualCatalog } = require("./wrapped-awards");
      const emblems = require("./wrapped/emblems.json");
      const annualAwards = listAnnualAwards(filterRowsByUsageScope(queueRows, getRequestedUsageScope(url)), {
        tzOffsetMinutes: timeZoneContext.offsetMinutes,
      });
      // The one-time dashboard notice needs only the latest medal. Avoid
      // opening the much larger per-project queue on dashboard startup.
      if (url.searchParams.get("annual_only") === "1") {
        const latest = annualAwards[0];
        json(res, { award: latest ? { year: latest.year, ...latest.persona, emblem: emblems[latest.persona.id] } : null });
        return true;
      }
      const { projectRows } = await readProjectUsageContext(qp, url);
      json(res, {
        generated_at: new Date().toISOString(),
        achievements: computeLocalAchievements(queueRows, projectRows, { timeZoneContext }),
        annual_awards: annualAwards,
        annual_catalog: listAnnualCatalog(),
      });
      return true;
    }

    if (p === "/functions/tokentracker-t3-quota") {
      if (!t3QuotaSource) {
        json(res, { error: "Quota source is disabled" }, 404);
      } else if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        json(res, { error: "Method Not Allowed" }, 405);
      } else if (!isT3QuotaAuthorized(req.headers?.authorization, t3QuotaSource)) {
        json(res, { error: "Unauthorized" }, 401);
      } else {
        try {
          const { getUsageLimits, USAGE_LIMITS_PROVIDER_IDS } = require("./usage-limits");
          const snapshot = await getUsageLimits({
            home: os.homedir(),
            trackerDir: trackerDataDir,
            env: process.env,
            platform: process.platform,
            hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "kimi"),
            providerTimeoutMs: 6500,
          });
          const report = buildT3QuotaResponse(snapshot.kimi, t3QuotaSource.providerInstanceId);
          if (report) json(res, report);
          else json(res, { error: "Fresh Kimi quota unavailable" }, 503);
        } catch {
          json(res, { error: "Fresh Kimi quota unavailable" }, 503);
        }
      }
      return true;
    }

    // --- usage-limits ---
    if (p === "/functions/tokentracker-usage-limits") {
      const { getUsageLimits, resetUsageLimitsCache, normalizeHiddenProviders } = require("./usage-limits");
      try {
        // Devin quota is opt-in (Settings > Usage & Limits > Providers). An
        // explicit devin=1 without local authentication is rejected before any
        // cache reset or provider work — silently downgrading it to a disabled
        // response would misreport an enabled client as a disabled provider.
        // Authorization is evaluated unconditionally so the check never depends
        // on the user-controlled opt-in flag itself.
        const localAuthorized = isAuthorizedLocalMutation(req);
        const publishLimits = localAuthorized && req.method === "GET" && req.headers["sec-fetch-site"] !== "cross-site" &&
          !selectedRuntime.configurationError && getCloudSyncPref();
        const limitsGeneration = cloudLimits.generation;
        const devinParam = url.searchParams.get("devin");
        const devinEnabled = devinParam === "1" || devinParam === "true";
        // Provider visibility gate (#956): hidden=<csv> names provider rows to
        // skip entirely — no upstream call, no credential read. Like devin=1,
        // an explicit list is honored only together with the loopback auth
        // header (letting an unauthenticated caller scope the fetch would let
        // it pick exactly which credentials to leave alone). Unknown ids are
        // dropped by the normalizer, so the gate only ever narrows.
        const hiddenProviders = normalizeHiddenProviders(url.searchParams.get("hidden"));
        if ((devinEnabled || hiddenProviders) && !localAuthorized) {
          json(res, { error: "Unauthorized" }, 401);
          return true;
        }
        const refreshParam = url.searchParams.get("refresh");
        const forceRefresh = refreshParam === "1" || refreshParam === "true";
        if (forceRefresh) {
          resetUsageLimitsCache();
          require("./doubao-cookies").resetDoubaoKeychainCooldown();
        }
        const data = await getUsageLimits({
          home: os.homedir(),
          trackerDir: trackerDataDir,
          env: process.env,
          platform: process.platform,
          // Punches through the Claude disk fresh-cache (but not the 429
          // cooldown) — an explicit user refresh should hit upstream.
          forceRefresh,
          devinEnabled,
          // Legacy unauthenticated readers can still fetch public provider
          // rows, but cannot read the custom gateway config or poll its API.
          allowCustomCredits: localAuthorized,
          hiddenProviders,
        });
        const { publicUsageLimitsSnapshot } = require("./usage-limits");
        const snapshot = publicUsageLimitsSnapshot(data);
        json(res, snapshot);
        if (publishLimits && !res.destroyed) cloudLimits.observe(snapshot, selectedRuntime.baseUrl, limitsGeneration);
      } catch (e) {
        json(res, { error: e?.message || "Unknown error" }, 500);
      }
      return true;
    }

    // --- reset-radar ---
    if (p === "/functions/tokentracker-reset-radar") {
      const method = String(req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        json(res, { error: "Method Not Allowed" }, 405);
        return true;
      }
      const { getLocalResetRadar } = require("./reset-radar");
      const {
        getUsageLimits,
        publicUsageLimitsSnapshot,
        USAGE_LIMITS_PROVIDER_IDS,
      } = require("./usage-limits");
      try {
        const refreshParam = url.searchParams.get("refresh");
        const forceRefresh = refreshParam === "1" || refreshParam === "true";
        const radarProviders = new Set(["codex", "claude", "antigravity"]);
        const hiddenProviders = USAGE_LIMITS_PROVIDER_IDS.filter(
          (id) => !radarProviders.has(id),
        );

        // Best-effort read of local cached limits (scoped strictly to the three
        // radar providers) with a tight 250ms budget so cold quota fetches
        // never stall Reset Radar or fan out across 20+ unrelated providers.
        let timer = null;
        let currentLimits = null;
        try {
          currentLimits = await Promise.race([
            getUsageLimits({
              home: os.homedir(),
              trackerDir: trackerDataDir,
              env: process.env,
              platform: process.platform,
              forceRefresh: false,
              devinEnabled: false,
              allowCustomCredits: false,
              hiddenProviders,
            })
              .then((limitsData) => publicUsageLimitsSnapshot(limitsData))
              .catch(() => null),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(null), 250);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }

        const radar = await getLocalResetRadar({
          trackerDir: trackerDataDir,
          currentLimits,
          forceRefresh,
        });
        if (method === "HEAD") {
          const payloadBytes = Buffer.byteLength(JSON.stringify(radar));
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": payloadBytes,
            "Cache-Control": "no-store",
          });
          res.end();
        } else {
          json(res, radar);
        }
      } catch (e) {
        json(res, { error: e?.message || "Unknown error" }, 500);
      }
      return true;
    }

    return false;
  }

  handleLocalApi.isAllowedRequestHost = (headers) =>
    isAllowedHostHeader(headers, { localHosts: getEffectiveLocalHostsSafe() });

  handleLocalApi.warmSessionsCache = async () => {
    try {
      const { getLocalResetRadar } = require("./reset-radar");
      getLocalResetRadar({ trackerDir: trackerDataDir, currentLimits: null, forceRefresh: false }).catch(() => {});
    } catch {
      // Best-effort Reset Radar background prewarm.
    }
    try {
      const sessionAnalytics = require("./session-analytics");
      const { listSessionsForBrowser, resolveSessionSidecarPath } = sessionAnalytics;
      const defaultUrl = new URL("http://localhost/functions/tokentracker-sessions?include_buckets=0&include_model_detail=0");
      const timeZoneContext = getTimeZoneContext(defaultUrl);
      const cacheParams = {
        sidecarPath: resolveSessionSidecarPath(os.homedir()),
        from: "",
        to: "",
        limit: 0,
        includeBuckets: false,
        includeModelDetail: false,
        ...timeZoneContext,
      };
      // First warm sidecarReadCache from disk if available, then ensure the
      // incremental scan is fresh so subsequent page opens hit warm memory.
      const peek = typeof sessionAnalytics.peekCachedSessionAnalytics === "function"
        ? sessionAnalytics.peekCachedSessionAnalytics()
        : null;
      const sessions = peek && !peek.stale
        ? peek.rows
        : await sessionAnalytics.buildSessionAnalytics({ recheck: false });
      const result = listSessionsForBrowser(sessions, {
        from: "",
        to: "",
        limit: 0,
        includeBuckets: false,
        includeModelDetail: false,
        ...timeZoneContext,
      });
      const afterBuildCacheKey = sessionsResponseCacheKey(cacheParams);
      const body = JSON.stringify({ from: "", to: "", ...result });
      const afterSerializeCacheKey = sessionsResponseCacheKey(cacheParams);
      const cacheable = Boolean(afterBuildCacheKey) &&
        afterBuildCacheKey === afterSerializeCacheKey &&
        result.data_health.status !== "partial";
      if (cacheable) {
        const entry = rememberSessionsResponse(afterBuildCacheKey, Buffer.from(body));
        if (entry.raw.length > 32 * 1024 && !entry.br) {
          entry.br = brotliCompressAsync(entry.raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
          entry.br.catch(() => { entry.br = null; });
        }
      }
    } catch {
      // Pre-warming is purely opportunistic; never disturb normal serving.
    }
  };

  // CLI-only read: reuse the normal signed-in account, without invoking
  // instance reconciliation, sync, upload or local pending overlays.
  handleLocalApi.readAccountYear = async ({ year, tzOffsetMinutes }) => {
    const runtime = assertInsforgeRuntime(readRuntimeSnapshot().runtime);
    const generation = getCloudAccountSessionGeneration();
    function checkAccount() {
      if (!getCloudSyncPref() || cloudUsageRebuildPending() ||
          !instanceFingerprint || fingerprintFor(runtime) !== fingerprintFor(readRuntimeSnapshot().runtime) ||
          (instanceFingerprint !== fingerprintFor(runtime) && !isOfficialCutover(runtime)) ||
          generation !== getCloudAccountSessionGeneration()) {
        throw new Error("Confirm your active cloud account in TokenTracker before exporting.");
      }
    }
    checkAccount();
    const refreshToken = getRefreshTokenForCloud();
    if (!refreshToken) throw new Error("Sign in to TokenTracker to review all synced devices.");
    const { baseUrl, anonKey } = runtime;
    const { fetchAccountFunction, decodeJwtSub } = require("./cloud-account");
    const session = await mintAccessToken({
      baseUrl, anonKey, refreshToken, timeoutMs: runtime.httpTimeoutMs, throwOnFailure: true,
    });
    checkAccount();
    if (!session?.accessToken) throw new Error("Account session unavailable.");
    if (session.refreshToken) setRelayRefreshToken(session.refreshToken);
    if (session.csrfToken) setRelayCsrfToken(session.csrfToken);
    const result = await require("./wrapped-remote").readAccountYear({
      year, tzOffsetMinutes,
      publicIdentity: { baseUrl, userId: decodeJwtSub(session.accessToken) },
      read: (kind, params) => fetchAccountFunction({
        baseUrl, anonKey, accessToken: session.accessToken, preferCloudflare: true,
        slug: "tokentracker-account-" + kind, searchParams: new URLSearchParams(params),
        timeoutMs: runtime.httpTimeoutMs,
      }),
    });
    checkAccount();
    return result;
  };


  return handleLocalApi;
}

module.exports = {
  createLocalApiHandler,
  localSyncWarnings,
  normalizeLocalHostAlias,
  parseLocalHosts,
  isLoopbackHostname,
  hasAllowedLoopbackOrigin,
  isAllowedHostHeader,
  resolveAllowedInsforgeBaseUrl,
  resolveQueuePath,
  // Exported for cross-consumer tests (pricing + native contract lock).
  MODEL_PRICING,
  getModelPricing,
  computeRowCost,
  ensurePricingLoaded,
  // Shared legacy-row correction so every queue reader (main queue, project
  // queue, wrapped aggregator) reports the same numbers for the same data.
  normalizeQueueRow,
  // Machine-stable identity (config.json machineId) — shared with
  // `tracker device-login`; the hostname is only a human-readable label.
  getOrCreateMachineId,
  computeStableMachineId,
  getSystemDeviceName,
  // Local achievement compute — exported for test/local-achievements.test.js.
  computeLocalAchievements,
  LOCAL_BADGE_THRESHOLDS,
};
