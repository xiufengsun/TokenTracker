"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { DEFAULT_CLI_ATTEMPT_TIMEOUT_MS, fetchQoderCliLimits, readQoderCliCredentials } = require("./qoder-cli-limits");
const { fetchQoderCnCliLimits, readQoderCnCliCredentials } = require("./qoder-cn-cli-limits");
const { readProcessStarttime: readOsProcessStarttime, readProcessState, processStateIsDead, filenameSafeLockIdentity } = require("./qoder-lock-liveness");
const { createLimitsCache } = require("./limits-cache");

const QODER_SITES = {
  international: {
    id: "international",
    origin: "https://qoder.com",
    usageUrl: "https://qoder.com/api/v2/me/usages/big_model_credits",
    activityUrl: "https://openapi.qoder.sh/algo/api/v2/activity",
    domains: new Set(["qoder.com", "www.qoder.com"]),
  },
  china: {
    id: "china",
    origin: "https://qoder.cn",
    usageUrl: "https://qoder.cn/api/v2/me/usages/big_model_credits",
    activityUrl: "https://openapi.qoder.com.cn/algo/api/v2/activity",
    domains: new Set(["qoder.cn", "www.qoder.cn", "qoder.com.cn", "www.qoder.com.cn"]),
  },
};

const QODER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

// Qoder 1.18 serves promotional call buckets (including Ultimate Free Calls)
// from its OpenAPI activity endpoint. The request uses the same COSY envelope
// as Qoder CLI 1.0.22. Authentication comes from Qoder's already-running local
// service over JSON-RPC; TokenTracker never persists or logs those credentials.
const QODER_ACTIVITY_URL = "https://openapi.qoder.sh/algo/api/v2/activity";
const QODER_ULTIMATE_ACTIVITY_ID = "ultimate_200_free_invoke";
const QODER_COSY_VERSION = "1.0.22";
const QODER_ACTIVITY_CACHE_FILE = "qoder-activity-cache.json";
const QODER_ACTIVITY_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const QODER_LIMITS_CACHE_FILE = "qoder-usage-limits-cache.json";
const QODER_LIMITS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const QODER_LIMITS_CACHE_UNKNOWN_RESET_TTL_MS = 12 * 60 * 60 * 1000;
// Align with usage-limits provenance aging (10 min): a cache hit fresher than
// this inherits its written source and is not flagged stale (#955 self-lock).
const QODER_LIMITS_CACHE_FRESH_TTL_MS = 10 * 60 * 1000;
// Qoder Desktop 0.4+ writes its account usage summary to main.log, which can
// accumulate a whole session before the quota is read. Scan a bounded window
// backwards instead of assuming the summary is near EOF.
const QODER_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const QODER_LOG_SCAN_MAX_BYTES = 8 * 1024 * 1024;
const QODER_LOG_SCAN_CHUNK_BYTES = 512 * 1024;
const QODER_LOG_SCAN_OVERLAP_BYTES = 64 * 1024;
const QODER_LOG_MAX_FILES = 8;
const QODER_SERVER_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`;

function finiteNumber(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new Error(`Qoder usage response is missing ${field}.`);
  }
  return number;
}

function firstDefined(object, camel, snake) {
  return object?.[camel] ?? object?.[snake];
}

function identityString(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? value.trim() : "";
}

function organizationIdFromUsageResponse(response) {
  if (!response || typeof response !== "object") return "";
  const containers = [response, response.totalQuota, response.total_quota, response.data];
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    for (const key of ["organization_id", "organizationId", "orgId", "org_id"]) {
      const id = identityString(container[key]);
      if (id) return id;
    }
  }
  return "";
}

function normalizeResetAt(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" || /^\d+(?:\.\d+)?$/.test(String(value).trim())) {
    const raw = Number(value);
    if (!Number.isFinite(raw)) return null;
    const milliseconds = raw > 10_000_000_000 ? raw : raw * 1000;
    const date = new Date(milliseconds);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function quotaSummary(container) {
  return firstDefined(container, "quotaSummary", "quota_summary") || null;
}

function normalizeQuotaSummary(summary) {
  if (!summary || typeof summary !== "object") {
    throw new Error("Qoder usage response is missing totalQuota.quotaSummary.");
  }
  const used = finiteNumber(firstDefined(summary, "usedValue", "used_value"), "usedValue");
  const total = finiteNumber(firstDefined(summary, "limitValue", "limit_value"), "limitValue");
  const rawRemaining = firstDefined(summary, "remainingValue", "remaining_value");
  const remaining = rawRemaining === null || rawRemaining === undefined
    ? Math.max(0, total - used)
    : finiteNumber(rawRemaining, "remainingValue");
  const rawPercentage = firstDefined(summary, "usagePercentage", "usage_percentage");
  const providedPercentage = rawPercentage === null || rawPercentage === undefined
    ? null
    : finiteNumber(rawPercentage, "usagePercentage");

  if (used < 0 || total < 0 || remaining < 0) {
    throw new Error("Qoder quota values must be nonnegative.");
  }
  if (total === 0 && (used !== 0 || remaining !== 0)) {
    throw new Error("Qoder zero total quota must have zero usage and remaining.");
  }
  // An empty 0/0 quota (no active plan) renders as 0%, matching Qoder's own
  // Credits UI and the desktop/CLI paths; a server-provided percentage still
  // wins when present.
  const usagePercentage = providedPercentage ?? (total > 0 ? (used / total) * 100 : 0);
  return {
    used,
    total,
    remaining,
    usagePercentage: Math.max(0, Math.min(100, usagePercentage)),
    unit: typeof summary.unit === "string" && summary.unit.trim() ? summary.unit.trim() : null,
  };
}

function normalizeQoderUsageResponse(response) {
  if (!response || typeof response !== "object") {
    throw new Error("Qoder usage response is not an object.");
  }
  const totalContainer = firstDefined(response, "totalQuota", "total_quota");
  const sharedContainer = firstDefined(response, "sharedQuota", "shared_quota");
  const base = normalizeQuotaSummary(quotaSummary(totalContainer));
  const sharedSummary = quotaSummary(sharedContainer);
  const shared = sharedSummary ? normalizeQuotaSummary(sharedSummary) : null;

  const used = base.used + (shared?.used || 0);
  const total = base.total + (shared?.total || 0);
  const remaining = base.remaining + (shared?.remaining || 0);
  const usedPercent = shared
    ? total > 0
      ? (used / total) * 100
      : 0
    : base.usagePercentage;

  const organizationId = organizationIdFromUsageResponse(response);
  const usageUserId = identityString(response.user_id)
    || identityString(response.userId)
    || identityString(response.accountId)
    || identityString(response.id);

  return {
    configured: true,
    error: null,
    ...(organizationId ? { organization_id: organizationId } : {}),
    ...(usageUserId ? { user_id: usageUserId } : {}),
    primary_window: {
      used_percent: Math.max(0, Math.min(100, usedPercent)),
      reset_at: normalizeResetAt(firstDefined(response, "nextResetAt", "next_reset_at")),
      used_credits: used,
      limit_credits: total,
      remaining_credits: remaining,
      unit: base.unit || shared?.unit || null,
    },
    source: "provider-api",
  };
}

function qoderDataRoot({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  appDir = "Qoder",
  envPrefix = "QODER",
} = {}) {
  const homeKey = `${envPrefix}_HOME`;
  if (typeof env[homeKey] === "string" && env[homeKey].trim()) {
    return path.resolve(env[homeKey].trim());
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", appDir);
  }
  if (platform === "win32") {
    return path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), appDir);
  }
  return path.join(home, ".config", appDir);
}

function qoderRpcRequest(method, params = {}, {
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  appDir = "Qoder",
  envPrefix = "QODER",
  timeoutMs = 1500,
  netModule = net,
} = {}) {
  return new Promise((resolve, reject) => {
    const infoPath = path.join(qoderDataRoot({ home, env, platform, appDir, envPrefix }), "SharedClientCache", ".info.json");
    let info;
    try {
      info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
    } catch (_error) {
      reject(new Error("Qoder local service is not running."));
      return;
    }
    const socketPath = typeof info?.ipcServerPath === "string" ? info.ipcServerPath.trim() : "";
    if (!socketPath) {
      reject(new Error("Qoder local service endpoint is unavailable."));
      return;
    }

    let settled = false;
    let buffer = Buffer.alloc(0);
    const socket = netModule.createConnection(socketPath);
    const timer = setTimeout(() => finish(new Error("Qoder local service request timed out.")), timeoutMs);

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    }

    socket.on("connect", () => {
      const body = Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }));
      socket.write(`Content-Length: ${body.length}\r\n\r\n`);
      socket.write(body);
    });
    socket.on("error", (error) => finish(error));
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const match = /Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, headerEnd).toString("ascii"));
      if (!match) {
        finish(new Error("Qoder local service returned an invalid response."));
        return;
      }
      const bodyLength = Number(match[1]);
      const bodyStart = headerEnd + 4;
      if (!Number.isFinite(bodyLength) || bodyLength < 0 || bodyLength > 4 * 1024 * 1024) {
        finish(new Error("Qoder local service response is too large."));
        return;
      }
      if (buffer.length < bodyStart + bodyLength) return;
      try {
        const message = JSON.parse(buffer.subarray(bodyStart, bodyStart + bodyLength).toString("utf8"));
        if (message.error) {
          finish(new Error(message.error.message || "Qoder local service request failed."));
        } else {
          finish(null, message.result);
        }
      } catch (_error) {
        finish(new Error("Qoder local service returned invalid JSON."));
      }
    });
  });
}

function quotaAmount(value) {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

// "missing", omitted, and empty values are absent. Any other non-numeric or
// negative amount is corrupt input and must not be treated as a missing window.
function isQuotaAmountSentinel(value) {
  if (value == null) return true;
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return !trimmed || trimmed.toLowerCase() === "missing";
}

function isExplicitInvalidQuotaAmount(value) {
  if (isQuotaAmountSentinel(value)) return false;
  if (typeof value === "number") return !Number.isFinite(value) || value < 0;
  if (typeof value === "string") {
    const amount = Number(value.trim());
    return !Number.isFinite(amount) || amount < 0;
  }
  return true;
}

function normalizeQoderQuotaWindow(quota, label, fallbackTotal) {
  if (!quota || typeof quota !== "object" || quota.available === false) return null;
  if (isExplicitInvalidQuotaAmount(quota.used)
    || isExplicitInvalidQuotaAmount(quota.total)
    || isExplicitInvalidQuotaAmount(quota.remaining)
    || (quotaAmount(quota.total) == null && isExplicitInvalidQuotaAmount(fallbackTotal))) {
    throw new Error(`Qoder ${label} has invalid quota values.`);
  }
  const used = quotaAmount(quota.used);
  const total = quotaAmount(quota.total) ?? quotaAmount(fallbackTotal);
  if (used === null && total === null) {
    // A remaining-only package is malformed, not an unused omission.
    // Throw so a later source can run instead of falling back to 0/0.
    const remainingOnly = isQuotaAmountSentinel(quota.remaining) ? null : quotaAmount(quota.remaining);
    if (remainingOnly != null) {
      throw new Error(`Qoder ${label} has invalid quota values.`);
    }
    return null;
  }
  // "missing" remaining is the same as omission: derive it from used/total.
  const remaining = isQuotaAmountSentinel(quota.remaining)
    ? (used !== null && total !== null ? Math.max(0, total - used) : null)
    : quotaAmount(quota.remaining);
  if (used === null || total === null || remaining === null || (total === 0 && (used !== 0 || remaining !== 0))) {
    throw new Error(`Qoder ${label} has invalid quota values.`);
  }
  return {
    used_percent: total > 0 ? Math.min(100, (used / total) * 100) : 0,
    reset_at: null,
    used_credits: used,
    limit_credits: total,
    remaining_credits: remaining,
    unit: typeof quota.unit === "string" && quota.unit.trim() ? quota.unit.trim() : "credits",
  };
}

function normalizeQoderRpcUsage(response) {
  if (!response || typeof response !== "object") return null;
  const userWindow = normalizeQoderQuotaWindow(response.userQuota, "user quota");
  let orgWindow = null;
  if (!(userWindow?.limit_credits > 0)) {
    const org = response.orgResourcePackage;
    try {
      orgWindow = normalizeQoderQuotaWindow(org, "organization quota", org?.cap);
    } catch (error) {
      // An unused or invalid organization package must not discard a
      // usable personal window. A zero personal plan still needs the
      // package as its primary fallback; rethrow so a later source can run.
      if (!(userWindow?.limit_credits > 0)) throw error;
    }
  }
  const addOnWindow = normalizeQoderQuotaWindow(response.addOnQuota, "add-on quota");
  // Teams can report an empty personal plan while drawing credits from the organization.
  const primaryWindow = userWindow?.limit_credits > 0 ? userWindow : orgWindow ?? userWindow;
  if (!primaryWindow && !addOnWindow) return null;
  if (primaryWindow) {
    // isQuotaExceeded is account metadata. It may force a 100% personal-plan
    // bar when Qoder reports an exhausted paid plan, but it must not overwrite
    // an organization package's own used/limit percentage.
    if (primaryWindow === userWindow && primaryWindow.limit_credits > 0
      && !addOnWindow && response.isQuotaExceeded === true) {
      primaryWindow.used_percent = 100;
    }
    const expiry = normalizeResetAt(response.expiresAt);
    // Qoder uses 9999-12-31 as a no-expiry sentinel for Free accounts.
    if (expiry && Date.parse(expiry) < Date.UTC(2100, 0, 1)) primaryWindow.reset_at = expiry;
  }
  const organizationId = organizationIdFromUsageResponse(response);
  const planLabel = typeof response.userType === "string" ? response.userType : null;
  const usageUserId = identityString(response.user_id)
    || identityString(response.userId)
    || identityString(response.id)
    || identityString(response.accountId);
  const personalOwner = usageUserId && isPersonalPlan({ plan_label: planLabel })
    ? `__personal__:${usageUserId}`
    : "";
  return {
    configured: true,
    error: null,
    plan_label: planLabel,
    quota_exceeded: response.isQuotaExceeded === true,
    // Survives so cookie/CLI 0/0 merges can adopt an org package without
    // restoring a stale personal plan from main.log.
    organization_quota: Boolean(orgWindow && primaryWindow === orgWindow),
    ...(organizationId ? { organization_id: organizationId } : {}),
    ...(usageUserId ? { user_id: usageUserId } : {}),
    ...(personalOwner ? { personal_owner: personalOwner } : {}),
    primary_window: primaryWindow,
    ...(addOnWindow ? { tertiary_window: addOnWindow } : {}),
    source: "local-ipc",
  };
}

function normalizeQoderActivityResponse(response, { nowMs = Date.now() } = {}) {
  if (!response || typeof response !== "object") {
    throw new Error("Qoder activity response is not an object.");
  }
  if (response.code !== undefined && Number(response.code) !== 0) {
    throw new Error(`Qoder activity API returned ${response.msg || `code ${response.code}`}.`);
  }
  const activities = Array.isArray(response.data?.activities) ? response.data.activities : [];
  const activity = activities.find((entry) => {
    if (!entry || entry.activityId !== QODER_ULTIMATE_ACTIVITY_ID || entry.eligible === false) return false;
    if (String(entry.tagStyle || "").toUpperCase() === "EXPIRED") return false;
    const endAt = Number(entry.activityEndAt);
    return !Number.isFinite(endAt) || endAt <= 0 || endAt > nowMs;
  });
  if (!activity) return null;
  const used = finiteNumber(activity.used, "activity.used");
  const total = finiteNumber(activity.limit, "activity.limit");
  const rawRemaining = Number(activity.remaining);
  const remaining = Number.isFinite(rawRemaining) ? rawRemaining : Math.max(0, total - used);
  if (used < 0 || total <= 0 || remaining < 0) {
    throw new Error("Qoder activity quota values are invalid.");
  }
  const endAt = Number(activity.activityEndAt);
  // activityEndAt <= 0 is an accepted "no end date" sentinel, not 1970.
  const resetAt = Number.isFinite(endAt) && endAt <= 0 ? null : normalizeResetAt(activity.activityEndAt);
  return {
    used_percent: Math.max(0, Math.min(100, (used / total) * 100)),
    reset_at: resetAt,
    used_credits: used,
    limit_credits: total,
    remaining_credits: remaining,
    unit: "calls",
    activity_id: QODER_ULTIMATE_ACTIVITY_ID,
  };
}

function qoderActivityCachePath({ home = os.homedir(), namespace } = {}) {
  const file = namespace
    ? `qoder-${namespace}-activity-cache.json`
    : QODER_ACTIVITY_CACHE_FILE;
  return path.join(home, ".tokentracker", "tracker", file);
}

function activityUsersMatch(left, right) {
  const a = identityString(left);
  const b = identityString(right);
  if (!a || !b) return false;
  const normalize = (value) => (value.startsWith("__personal__:") ? value.slice("__personal__:".length) : value);
  return normalize(a) === normalize(b);
}

function readQoderActivityRecord({
  home = os.homedir(),
  nowMs = Date.now(),
  namespace,
  maxAgeMs = QODER_ACTIVITY_CACHE_MAX_AGE_MS,
  organizationId,
  userId,
} = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(qoderActivityCachePath({ home, namespace }), "utf8"));
    const window = parsed?.activity_window;
    const cachedAtMs = Date.parse(parsed?.cached_at || "");
    if (!window || !Number.isFinite(cachedAtMs) || cachedAtMs > nowMs + 60_000) return null;
    const cachedOrg = typeof parsed?.organization_id === "string" ? parsed.organization_id.trim() : "";
    const requestedOrg = typeof organizationId === "string" ? organizationId.trim() : "";
    if (requestedOrg && cachedOrg !== requestedOrg) return null;
    const cachedUser = identityString(parsed?.user_id);
    const requestedUser = identityString(userId);
    if (requestedUser && cachedUser && !activityUsersMatch(cachedUser, requestedUser)) return null;
    const resetAtMs = Date.parse(window.reset_at || "");
    if (Number.isFinite(resetAtMs)) {
      if (resetAtMs <= nowMs) return null;
    } else if (nowMs - cachedAtMs > maxAgeMs) {
      return null;
    }
    const used = Number(window.used_credits);
    const total = Number(window.limit_credits);
    const remaining = Number(window.remaining_credits);
    if (!Number.isFinite(used) || !Number.isFinite(total) || !Number.isFinite(remaining)
      || used < 0 || total <= 0 || remaining < 0) return null;
    const nextWindow = {
      ...window,
      ...(cachedUser ? { user_id: cachedUser } : {}),
    };
    const resolvedOrg = canonicalOrganizationId(nextWindow.organization_id)
      || canonicalOrganizationId(cachedOrg);
    if (resolvedOrg) nextWindow.organization_id = resolvedOrg;
    else delete nextWindow.organization_id;
    return {
      window: nextWindow,
      cachedAtMs,
      organizationId: cachedOrg,
    };
  } catch (_error) {
    return null;
  }
}

function readQoderActivityCache(opts = {}) {
  return readQoderActivityRecord(opts)?.window || null;
}

function readQoderActivityCachedAtMs({ home = os.homedir(), namespace } = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(qoderActivityCachePath({ home, namespace }), "utf8"));
    return Date.parse(parsed?.cached_at || "");
  } catch (_error) {
    return NaN;
  }
}

function writeQoderActivityCache(window, {
  home = os.homedir(),
  nowMs = Date.now(),
  namespace,
  organizationId,
  userId,
} = {}) {
  if (!window) return;
  const cachePath = qoderActivityCachePath({ home, namespace });
  const payload = {
    activity_window: window,
    cached_at: new Date(nowMs).toISOString(),
    organization_id: identityString(organizationId) || null,
    user_id: identityString(userId) || null,
  };
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, cachePath);
  } catch (_error) {}
}

// The active region partitions the cache by filename (cn vs global); the
// record itself stays account-agnostic. A window without a parseable reset is
// kept only within the 12h unknown-reset TTL, and the global max-age only
// bounds snapshots with no future-dated window — a dated survivor outlives it.
// Provenance must describe the data's age, not the transport (#955): a fresh
// hit re-serves the winning source it was written with, an older hit honestly
// reports the disk cache.
const qoderLimitsCache = createLimitsCache({
  file: ({ namespace }) => (namespace
    ? `qoder-${namespace}-usage-limits-cache.json`
    : QODER_LIMITS_CACHE_FILE),
  key: "qoder",
  maxAgeMs: QODER_LIMITS_CACHE_MAX_AGE_MS,
  maxAgeGate: "ifNoDatedSurvivor",
  unknownResetTtlMs: QODER_LIMITS_CACHE_UNKNOWN_RESET_TTL_MS,
  fields: {
    plan_label: "string",
    quota_exceeded: "boolTrue",
    organization_quota: "boolTrue",
    organization_id: "string",
    personal_owner: "string",
    user_id: "string",
    addon_user_id: "string",
    addon_personal_owner: "string",
    pat_owner: "string",
    token_owner: "string",
    disk_organization_id: "string",
    cookie_owner: "string",
    cookie_organization_id: {
      // Empty string is an explicit "cookie did not verify an organization"
      // marker and must not be collapsed to null (which means unset/legacy).
      write: (record) => (typeof record?.cookie_organization_id === "string"
        ? record.cookie_organization_id
        : null),
      read: (raw) => (typeof raw?.cookie_organization_id === "string"
        ? raw.cookie_organization_id
        : null),
    },
    cookie_source: "string",
    site: "string",
    // Remember the winning source so a fresh re-serve keeps honest provenance
    // instead of always claiming "disk-cache" (#955).
    source: { write: (record) => (typeof record?.source === "string" ? record.source : null) },
  },
  windowKeys: ["primary_window", "secondary_window", "tertiary_window"],
  // tertiary_window is written only when present and read back only when it
  // survives — primary/secondary always appear (null when dead).
  sparseWindowKeys: ["tertiary_window"],
  stale: "byAge",
  freshTtlMs: QODER_LIMITS_CACHE_FRESH_TTL_MS,
  cachedFlag: true,
  source: "provenance",
});

function qoderLimitsCachePath({ home = os.homedir(), namespace } = {}) {
  return qoderLimitsCache.path({ home, namespace });
}

function readQoderLimitsCache({
  home = os.homedir(),
  nowMs = Date.now(),
  namespace,
} = {}) {
  const record = qoderLimitsCache.read({ home, nowMs, namespace });
  if (!record) return record;
  const writeAtMs = Date.parse(record.cached_at || "");
  const observedAtMs = Date.parse(record.primary_window?.observed_at
    || record.tertiary_window?.observed_at
    || record.cached_at
    || "");
  // Age shown to the dashboard is the window's observation time, not the
  // rewrite stamp. Freshness and written provenance stay keyed to the write
  // so a just-recorded log is not marked stale by an older observation.
  if (Number.isFinite(writeAtMs)) {
    record._cacheWrittenAt = new Date(writeAtMs).toISOString();
    record.stale = nowMs - writeAtMs > QODER_LIMITS_CACHE_FRESH_TTL_MS;
  }
  if (Number.isFinite(observedAtMs)) {
    record.cached_at = new Date(observedAtMs).toISOString();
  }
  return record;
}

function isInheritedLogSource(source) {
  const value = String(source || "");
  return value.includes("local-log") || value.includes("disk-cache");
}

// A directly observed 0/0 must start a new unknown-reset TTL. Reusing the
// previous write's observation time would expire a still-valid exhausted
// plan 12 hours after the first hit, not the latest successful poll.
function stampDirectlyObservedZeroWindows(limits, nowMs) {
  if (!limits || isInheritedLogSource(limits.source)) return limits;
  const primary = limits.primary_window;
  // A live re-observed 0/0 may start a new TTL, but an inherited zero
  // that already has a stamp must not be advanced when only a sibling
  // (for example an add-on) was refreshed.
  if (primary && primary.limit_credits === 0
    && !primary.observed_at
    && !Number.isFinite(Date.parse(primary.observed_at || ""))
    && !Number.isFinite(primary._fileObservedAtMs)) {
    limits.primary_window = stampWindowObservedAt(primary, nowMs);
  }
  return limits;
}

function preserveUnstampedWindowObservations(limits, prior) {
  if (!limits || !prior) return limits;
  if (organizationIdentitiesConflict(limits, prior)) return limits;
  const priorCachedAtMs = Date.parse(prior.cached_at || "");
  for (const key of ["primary_window", "secondary_window", "tertiary_window"]) {
    if (!limits[key] || Number.isFinite(Date.parse(limits[key].observed_at || ""))) continue;
    // Only carry a prior write-time onto the same inherited window. A new live
    // snapshot (different credits, or a newly introduced window) keeps its own stamp.
    if (!prior[key]) continue;
    if (limits[key].limit_credits !== prior[key].limit_credits
      || limits[key].remaining_credits !== prior[key].remaining_credits) {
      continue;
    }
    const priorLineObs = Date.parse(prior[key].observed_at || "");
    if (Number.isFinite(priorLineObs)) {
      limits[key] = stampWindowObservedAt(limits[key], priorLineObs);
    } else if (Number.isFinite(prior[key]._fileObservedAtMs)) {
      if (!Number.isFinite(limits[key]._fileObservedAtMs)) {
        limits[key] = { ...limits[key], _fileObservedAtMs: prior[key]._fileObservedAtMs };
      }
    } else {
      const priorObs = windowObservedAtMs(prior[key], priorCachedAtMs);
      if (Number.isFinite(priorObs)) limits[key] = stampWindowObservedAt(limits[key], priorObs);
    }
  }
  return limits;
}


function preservedCachedAddOnFields(cacheRow, resolvedOwner = "") {
  if (!cacheRow?.tertiary_window) return {};
  const explicitUser = identityString(cacheRow.addon_user_id);
  const explicitPersonal = identityString(cacheRow.addon_personal_owner);
  const implied = identityString(resolvedOwner)
    || explicitUser
    || explicitPersonal
    || usageUserIdOf(cacheRow)
    || personalOwnerOf(cacheRow);
  const fields = { tertiary_window: cacheRow.tertiary_window };
  if (explicitUser) fields.addon_user_id = explicitUser;
  else if (implied && !implied.startsWith("__personal__:")) fields.addon_user_id = implied;
  if (explicitPersonal) fields.addon_personal_owner = explicitPersonal;
  else if (!fields.addon_user_id && implied) fields.addon_personal_owner = implied;
  return fields;
}

function sameOrganizationForPreservedAddOn(local, cacheRow) {
  return Boolean(
    cacheRow?.tertiary_window
    && organizationIdOf(local)
    && organizationIdOf(local) === organizationIdOf(cacheRow)
    && !organizationIdentitiesConflict(local, cacheRow)
  );
}

function writeQoderLimitsCache(limits, {
  home = os.homedir(),
  nowMs = Date.now(),
  namespace,
  personalOwner,
  diskOrganizationId,
} = {}) {
  if (limits) {
    limits = { ...limits };
    delete limits._fileObservedAtMs;
    delete limits._adoptedCachePrimary;
    delete limits._adoptedLogPrimary;
    delete limits._addonWindowSource;
    delete limits._cacheWrittenAt;
    if (limits.tertiary_window?.limit_credits > 0
      && !identityString(limits.addon_user_id)
      && !identityString(limits.addon_personal_owner)) {
      if (usageUserIdOf(limits)) limits.addon_user_id = usageUserIdOf(limits);
      else if (personalOwnerOf(limits)) limits.addon_personal_owner = personalOwnerOf(limits);
    }
    if (personalOwner && isPersonalPlan(limits) && !limits.personal_owner) {
      limits.personal_owner = personalOwner;
    }
    // Keep per-window _fileObservedAtMs so untimestamped log windows can
    // still expire by file age after they are written to cache.
    stampDirectlyObservedZeroWindows(limits, nowMs);
  }
  const prior = qoderLimitsCache.read({ home, nowMs, namespace });
  if (limits) {
    const sameUser = Boolean(
      (usageUserIdOf(limits) && usageUserIdOf(limits) === usageUserIdOf(prior))
      || (personalOwnerOf(limits) && personalOwnerOf(limits) === personalOwnerOf(prior)),
    );
    const samePlanFamily = isPersonalPlan(limits) === isPersonalPlan(prior)
      && Boolean(limits?.organization_quota) === Boolean(prior?.organization_quota);
    if (sameUser && samePlanFamily && !organizationIdentitiesConflict(limits, prior)
      && !identityString(limits.token_owner) && identityString(prior?.token_owner)) {
      limits.token_owner = prior.token_owner;
    }
    if (sameUser && samePlanFamily && !organizationIdentitiesConflict(limits, prior)
      && !identityString(limits.pat_owner) && identityString(prior?.pat_owner)) {
      limits.pat_owner = prior.pat_owner;
    }
    const sameFingerprint = Boolean(
      (identityString(limits.token_owner) && identityString(limits.token_owner) === identityString(prior?.token_owner))
      || (identityString(limits.pat_owner) && identityString(limits.pat_owner) === identityString(prior?.pat_owner)),
    );
    if (sameFingerprint && !identityString(limits.user_id) && identityString(prior?.user_id)
      && !usageUserIdsConflict(limits, prior)
      && !personalOwnersConflict(limits, prior)
      && !organizationIdentitiesConflict(limits, prior)) {
      limits.user_id = prior.user_id;
    }
    if (identityString(limits.pat_owner)) {
      if (diskOrganizationId !== undefined) {
        const diskOrg = identityString(diskOrganizationId);
        if (diskOrg) limits.disk_organization_id = diskOrg;
        else delete limits.disk_organization_id;
      } else if (!identityString(limits.disk_organization_id)
        && identityString(prior?.disk_organization_id)
        && sameFingerprint
        && !organizationIdentitiesConflict(limits, prior)) {
        limits.disk_organization_id = prior.disk_organization_id;
      }
    } else {
      delete limits.disk_organization_id;
    }
  }
  preserveUnstampedWindowObservations(limits, prior);
  qoderLimitsCache.write(limits, { home, nowMs, namespace });
}

function buildQoderActivityHeaders(authStatus, {
  nowMs = Date.now(),
  randomUUID = crypto.randomUUID,
} = {}) {
  const userId = identityString(authStatus?.id) || identityString(authStatus?.accountId);
  const accessToken = String(authStatus?.token || "").trim();
  if (!userId || !accessToken) {
    throw new Error("Qoder local session is missing activity credentials.");
  }
  const temporaryKey = Buffer.from(randomUUID().replace(/-/g, "").slice(0, 16), "ascii");
  const cosyKey = crypto.publicEncrypt(
    { key: QODER_SERVER_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_PADDING },
    temporaryKey,
  ).toString("base64");
  const identity = {
    name: authStatus.name || "",
    aid: userId,
    uid: userId,
    yx_uid: authStatus.yxUid || "",
    organization_id: identityString(authStatus.orgId) || identityString(authStatus.organizationId),
    organization_name: authStatus.orgName || "",
    user_type: authStatus.userType || "personal_standard",
    security_oauth_token: accessToken,
    refresh_token: authStatus.refreshToken || "",
  };
  const cipher = crypto.createCipheriv("aes-128-cbc", temporaryKey, temporaryKey);
  const info = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(identity), "utf8")),
    cipher.final(),
  ]).toString("base64");
  const payload = Buffer.from(JSON.stringify({
    version: "v1",
    requestId: randomUUID(),
    info,
    cosyVersion: QODER_COSY_VERSION,
    ideVersion: "",
  }), "utf8").toString("base64");
  const cosyDate = String(Math.floor(nowMs / 1000));
  const signature = crypto
    .createHash("md5")
    .update(`${payload}\n${cosyKey}\n${cosyDate}\n\n/api/v2/activity`, "utf8")
    .digest("hex");
  const machineId = randomUUID();
  return {
    "cosy-data-policy": "agree",
    "cosy-machinetype": "5",
    "cosy-clienttype": "5",
    "cosy-date": cosyDate,
    "cosy-user": userId,
    "cosy-key": cosyKey,
    "cache-control": "no-cache",
    "cosy-business-product": "cli",
    "cosy-business-type": "agent",
    "cosy-scene": "assistant",
    accept: "application/json",
    authorization: `Bearer COSY.${payload}.${signature}`,
    "accept-encoding": "identity",
    "cosy-version": QODER_COSY_VERSION,
    "cosy-machineid": machineId,
    "cosy-machinetoken": machineId,
    "login-version": "v2",
    "user-agent": "Go-http-client/2.0",
  };
}

async function fetchQoderActivity(authStatus, fetchImpl = fetch, options = {}) {
  const activityUrl = options.activityUrl || QODER_ACTIVITY_URL;
  const response = await fetchImpl(activityUrl, {
    method: "GET",
    headers: buildQoderActivityHeaders(authStatus, options),
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error("Qoder activity session expired.");
  }
  if (!response.ok) {
    throw new Error(`Qoder activity API returned HTTP ${response.status}.`);
  }
  return normalizeQoderActivityResponse(await response.json(), options);
}

function qoderRequestHeaders(cookieHeader, site) {
  return {
    Cookie: cookieHeader,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": QODER_USER_AGENT,
    Origin: site.origin,
    Referer: `${site.origin}/account/usage`,
    "X-Requested-With": "XMLHttpRequest",
    "Bx-V": "2.5.35",
  };
}

async function fetchQoderUsage(cookieHeader, site, fetchImpl) {
  const response = await fetchImpl(site.usageUrl, {
    method: "GET",
    headers: qoderRequestHeaders(cookieHeader, site),
  });
  if (response.status === 401 || response.status === 403) {
    const error = new Error("Qoder login expired. Sign in at qoder.com again.");
    error.code = "AUTH_EXPIRED";
    throw error;
  }
  if (!response.ok) {
    throw new Error(`Qoder usage API returned HTTP ${response.status}.`);
  }
  return normalizeQoderUsageResponse(await response.json());
}

function qoderLogRoots({
  home = os.homedir(),
  platform = process.platform,
  env = process.env,
  appDir = "Qoder",
  envPrefix = "QODER",
} = {}) {
  const explicitLogRoot = env[`${envPrefix}_LOG_ROOT`];
  if (typeof explicitLogRoot === "string" && explicitLogRoot.trim()) {
    return [path.resolve(explicitLogRoot.trim())];
  }
  const configuredHome = env[`${envPrefix}_HOME`];
  if (typeof configuredHome === "string" && configuredHome.trim()) {
    return [path.join(path.resolve(configuredHome.trim()), "logs")];
  }
  const base = platform === "darwin"
    ? path.join(home, "Library", "Application Support")
    : platform === "win32"
      ? (env.APPDATA || path.join(home, "AppData", "Roaming"))
      : path.join(home, ".config");
  // Qoder Desktop 0.4.x moved its Electron profile from Qoder[CN]/ to the
  // bundle id directory and writes the account usage summary to main.log.
  const bundleId = appDir === "QoderCN" || envPrefix === "QODER_CN"
    ? "com.qodercn.app.stable"
    : "com.qoder.app.stable";
  return [
    path.join(base, appDir, "logs"),
    path.join(base, bundleId, "logs"),
  ];
}

function listRecentQoderLogs(logRoot, maxFiles = QODER_LOG_MAX_FILES) {
  if (!fs.existsSync(logRoot)) return [];
  const files = [];
  const stack = [{ dir: logRoot, depth: 0 }];
  while (stack.length > 0 && files.length < 2000) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch (_error) {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory() && current.depth < 4) {
        stack.push({ dir: full, depth: current.depth + 1 });
      } else if (entry.isFile() && (entry.name === "main.log" || entry.name === "renderer.log")) {
        let mtimeMs = 0;
        let size = 0;
        try {
          const stat = fs.statSync(full);
          mtimeMs = stat.mtimeMs;
          size = stat.size;
        } catch (_error) {}
        files.push({ full, mtimeMs, size });
      }
    }
  }
  return files
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxFiles);
}

// Returns a parse hit, or null after a completed scan with no hit; undefined
// means the scan itself failed (open/read) so callers must not treat it as
// "no summary".
function scanQoderLogFromEnd(logPath, parse, {
  maxBytes = QODER_LOG_SCAN_MAX_BYTES,
  chunkBytes = QODER_LOG_SCAN_CHUNK_BYTES,
  overlapBytes = QODER_LOG_SCAN_OVERLAP_BYTES,
  accumulate = null,
} = {}) {
  let collected = null;
  let fd;
  try {
    fd = fs.openSync(logPath, "r");
  } catch (_error) {
    return undefined;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const floor = Math.max(0, size - maxBytes);
    let end = size;
    let carry = "";
    while (end > floor) {
      const start = Math.max(floor, end - chunkBytes);
      const length = end - start;
      const buffer = Buffer.alloc(length);
      const read = fs.readSync(fd, buffer, 0, length, start);
      const text = buffer.subarray(0, read).toString("utf8") + carry;
      const parsed = parse(text);
      if (parsed && !accumulate) return parsed;
      if (parsed && accumulate) collected = collected == null ? parsed : accumulate(collected, parsed);
      // Keep this chunk's head so a line split across the boundary parses
      // when the previous chunk is prepended.
      carry = text.slice(0, overlapBytes);
      end = start;
    }
    return accumulate ? (collected ?? null) : null;
  } catch (_error) {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
  return accumulate ? (collected ?? null) : null;
}

function parseQoderAccountUsageLog(text, { fallbackObservedAtMs = null } = {}) {
  if (typeof text !== "string" || !text.includes('"qoderUsage"')) return null;
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.includes('"qoderUsage"')) continue;
    const jsonStart = line.indexOf('{"') >= 0 ? line.indexOf('{"') : line.indexOf("{");
    if (jsonStart < 0) continue;
    let payload;
    try {
      payload = JSON.parse(line.slice(jsonStart));
    } catch (_error) {
      try {
        payload = JSON.parse(line.slice(jsonStart, line.lastIndexOf("}") + 1));
      } catch (_error2) {
        continue;
      }
    }
    const usage = payload?.qoderUsage;
    if (!usage || typeof usage !== "object") continue;
    let limits;
    try {
      limits = normalizeQoderRpcUsage(usage);
    } catch (_error) {
      continue;
    }
    if (!limits) continue;
    limits.source = "local-log";
    if (!organizationIdOf(limits)) {
      const payloadOrg = organizationIdFromUsageResponse(payload)
        || organizationIdFromUsageResponse(usage);
      if (payloadOrg) limits.organization_id = payloadOrg;
    }
    const timestampMatch = /^\[([^\]]+)\]/.exec(line);
    const lineObservedAtMs = timestampMatch ? Date.parse(timestampMatch[1]) : NaN;
    return {
      limits,
      observedAtMs: Number.isFinite(lineObservedAtMs) ? lineObservedAtMs : fallbackObservedAtMs,
      // The summary's own timestamp, or null when the line carries no parseable
      // one and observedAtMs fell back to the file mtime. Callers that order
      // this snapshot against other sources must use it, not observedAtMs: an
      // mtime bump from an unrelated append would otherwise masquerade as a
      // fresh observation.
      lineObservedAtMs: Number.isFinite(lineObservedAtMs) ? lineObservedAtMs : null,
    };
  }
  return null;
}

function cloneLogScan(scan) {
  if (!scan?.limits) return scan;
  return {
    ...scan,
    limits: {
      ...scan.limits,
      primary_window: scan.limits.primary_window ? { ...scan.limits.primary_window } : scan.limits.primary_window,
      tertiary_window: scan.limits.tertiary_window ? { ...scan.limits.tertiary_window } : scan.limits.tertiary_window,
      secondary_window: scan.limits.secondary_window ? { ...scan.limits.secondary_window } : scan.limits.secondary_window,
    },
  };
}

function logPrimaryMayReplace(log, cachedLimits, nowMs, observedAtMs) {
  if (!log?.primary_window) return false;
  if (organizationWindowUnusable(log, nowMs, observedAtMs)) return false;
  if (cachedLimits?.organization_quota && cachedLimits.primary_window?.limit_credits > 0
    && !organizationWindowUnusable(cachedLimits, nowMs)
    && log.organization_quota !== true
    && !usageUserIdOf(log) && !personalOwnerOf(log)) {
    // A still-usable organization package is not replaced by an unlabeled
    // member userQuota. A same-log add-on may still be merged separately.
    return false;
  }
  if (log.primary_window.limit_credits > 0) return true;
  if (log.organization_quota === true) return false;
  // A 0/0 personal snapshot may replace a personal plan, never a still-usable
  // organization package or another member's positive quota.
  if (cachedLimits?.organization_quota && cachedLimits.primary_window?.limit_credits > 0
    && !organizationWindowUnusable(cachedLimits, nowMs)) {
    return false;
  }
  const cachedPrimaryUser = usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits);
  const logPrimaryUser = usageUserIdOf(log) || personalOwnerOf(log);
  const cachedPrimaryVerified = Boolean(
    cachedPrimaryUser
    || identityString(cachedLimits?.token_owner)
    || identityString(cachedLimits?.pat_owner)
    || identityString(cachedLimits?.cookie_owner)
  );
  if (cachedLimits?.primary_window?.limit_credits > 0
    && log.primary_window.limit_credits === 0
    && cachedPrimaryVerified
    && !activityUsersMatch(cachedPrimaryUser, logPrimaryUser)) {
    return false;
  }
  return !windowUnusable(log.primary_window, nowMs, observedAtMs);
}

function stampScanWindows(scan) {
  if (!scan?.limits) return scan;
  // Only a parseable line timestamp may stamp a window. File mtime is not an
  // observation and must not let an untimestamped summary beat the cache.
  const obs = scan.lineObservedAtMs;
  const limits = { ...scan.limits };
  if (limits.primary_window) {
    limits.primary_window = stampWindowObservedAt(
      limits.primary_window,
      windowObservedAtMs(limits.primary_window, obs),
    );
  }
  if (limits.tertiary_window) {
    limits.tertiary_window = stampWindowObservedAt(
      limits.tertiary_window,
      windowObservedAtMs(limits.tertiary_window, obs),
    );
  }
  return { ...scan, limits };
}

function mergeParsedLogScans(current, incoming, nowMs, { incomingIsLaterInFile = true, preferredOrganizationId = "", preferredPersonalOwner = "", preferredPlanLabel = "" } = {}) {
  if (!incoming?.limits) return current;
  // Incoming lines must already carry their own stamps. Re-running
  // stampScanWindows here would copy a later sibling's line time onto an
  // untimestamped primary from an earlier line in the same merged scan.
  const stampedIncoming = cloneLogScan(incoming);
  if (!current?.limits) return stampedIncoming;
  if (planLabelsConflict(current.limits.plan_label, stampedIncoming.limits.plan_label)
    || organizationIdentitiesConflict(current.limits, stampedIncoming.limits)
    || personalOwnersConflict(current.limits, stampedIncoming.limits)
    || usageUserIdsConflict(current.limits, stampedIncoming.limits)) {
    const preferred = identityString(preferredOrganizationId);
    if (preferred) {
      const incomingMatches = organizationIdOf(stampedIncoming.limits) === preferred;
      const currentMatches = organizationIdOf(current.limits) === preferred;
      if (currentMatches && !incomingMatches) return current;
      if (incomingMatches && !currentMatches) return stampedIncoming;
    }
    const preferredPersonal = identityString(preferredPersonalOwner);
    if (preferredPersonal) {
      const incomingMatches = limitsMatchPreferredPersonal(stampedIncoming.limits, preferredPersonal);
      const currentMatches = limitsMatchPreferredPersonal(current.limits, preferredPersonal);
      if (currentMatches && !incomingMatches) return current;
      if (incomingMatches && !currentMatches) return stampedIncoming;
    }
    // A verified desktop plan beats "the entry with an organization ID wins"
    // when both summaries identify the same user. Otherwise a later personal
    // quota is discarded in favor of an older Enterprise/Teams package, and
    // the personal-session check then rejects that package with nothing left.
    const preferredPlan = canonicalQoderPlanLabel(preferredPlanLabel);
    if (preferredPlan) {
      const currentMatchesPlan = logMatchesPreferredPlan(current.limits, preferredPlan);
      const incomingMatchesPlan = logMatchesPreferredPlan(stampedIncoming.limits, preferredPlan);
      if (currentMatchesPlan && !incomingMatchesPlan) return current;
      if (incomingMatchesPlan && !currentMatchesPlan) return stampedIncoming;
    }
    // An unnamed line must not replace a named organization entry. When no
    // preferred owner is known, keep the latest complete organization snapshot.
    if (organizationIdentitiesConflict(current.limits, stampedIncoming.limits)) {
      const incomingObs = stampedIncoming.lineObservedAtMs;
      const currentObs = current.lineObservedAtMs;
      const incomingIsNewer = Number.isFinite(incomingObs)
        && (!Number.isFinite(currentObs) || incomingObs > currentObs);
      const incomingIsLaterOrTied = incomingIsLaterInFile && (
        (!Number.isFinite(incomingObs) && !Number.isFinite(currentObs))
        || (Number.isFinite(incomingObs) && incomingObs === currentObs)
      );
      if (incomingIsNewer || incomingIsLaterOrTied) return stampedIncoming;
      return current;
    }
    if (organizationIdOf(current.limits) && !organizationIdOf(stampedIncoming.limits)) return current;
    if (organizationIdOf(stampedIncoming.limits) && !organizationIdOf(current.limits)) return stampedIncoming;
    const incomingObs = stampedIncoming.lineObservedAtMs;
    const currentObs = current.lineObservedAtMs;
    const incomingIsNewer = Number.isFinite(incomingObs)
      && (!Number.isFinite(currentObs) || incomingObs > currentObs);
    const incomingIsLaterOrTied = incomingIsLaterInFile && (
      (!Number.isFinite(incomingObs) && !Number.isFinite(currentObs))
      || (Number.isFinite(incomingObs) && incomingObs === currentObs)
    );
    if (incomingIsNewer || incomingIsLaterOrTied) return stampedIncoming;
    return current;
  }
  const mergedLimits = { ...current.limits };
  const incomingPrimaryObs = windowObservedAtMs(stampedIncoming.limits.primary_window, null);
  if (logPrimaryMayReplace(stampedIncoming.limits, current.limits, nowMs, incomingPrimaryObs)) {
    // Use each primary's own stamp. A later 0/0 line must not keep itself
    // just because it is newer than a still-usable organization package, and
    // it must not lend its timestamp to an older unstamped sibling.
    const currentObs = windowObservedAtMs(current.limits.primary_window, null);
    const currentMayHold = logPrimaryMayReplace(
      current.limits,
      stampedIncoming.limits,
      nowMs,
      currentObs,
    );
    const incomingIsNewer = Number.isFinite(incomingPrimaryObs)
      && (!Number.isFinite(currentObs) || incomingPrimaryObs > currentObs);
    const incomingIsLaterOrTied = incomingIsLaterInFile && (
      (!Number.isFinite(incomingPrimaryObs) && !Number.isFinite(currentObs))
      || (Number.isFinite(incomingPrimaryObs) && incomingPrimaryObs === currentObs)
    );
    const preferred = identityString(preferredOrganizationId);
    const currentIsPreferred = Boolean(preferred && organizationIdOf(current.limits) === preferred);
    const incomingIsPreferred = Boolean(preferred && organizationIdOf(stampedIncoming.limits) === preferred);
    const incomingMayHold = logPrimaryMayReplace(
      stampedIncoming.limits,
      current.limits,
      nowMs,
      incomingPrimaryObs,
    );
    const takeIncomingPrimary = incomingIsPreferred && !currentIsPreferred
      && stampedIncoming.limits.primary_window && incomingMayHold;
    const keepCurrentPrimary = currentIsPreferred && !incomingIsPreferred
      && currentMayHold && current.limits.primary_window;
    if (takeIncomingPrimary
      || (!keepCurrentPrimary && (!current.limits.primary_window || incomingIsNewer || incomingIsLaterOrTied || !currentMayHold))) {
      if (!keepCurrentPrimary) {
        mergedLimits.primary_window = stampedIncoming.limits.primary_window;
        mergedLimits.organization_quota = stampedIncoming.limits.organization_quota === true;
        mergedLimits.plan_label = stampedIncoming.limits.plan_label || mergedLimits.plan_label || null;
        mergedLimits.quota_exceeded = stampedIncoming.limits.quota_exceeded === true;
        // Keep the organization that owns the adopted primary. Do not retain the
        // previous entry's owner when the newer primary belongs to another account.
        if (organizationIdOf(stampedIncoming.limits)) {
          mergedLimits.organization_id = organizationIdOf(stampedIncoming.limits);
        } else {
          delete mergedLimits.organization_id;
        }
        if (personalOwnerOf(stampedIncoming.limits)) {
          mergedLimits.personal_owner = personalOwnerOf(stampedIncoming.limits);
        } else {
          delete mergedLimits.personal_owner;
        }
        if (usageUserIdOf(stampedIncoming.limits)) {
          mergedLimits.user_id = usageUserIdOf(stampedIncoming.limits);
        } else {
          delete mergedLimits.user_id;
        }
        // A retained add-on from the previous primary must not follow a
        // newly adopted owner unless that previous entry shared the owner.
        if (mergedLimits.tertiary_window
          && !addonBelongsToPrimary(current.limits, mergedLimits)) {
          delete mergedLimits.tertiary_window;
        }
      }
    }
  }
  if (stampedIncoming.limits.tertiary_window?.limit_credits > 0
    && !windowUnusable(
      stampedIncoming.limits.tertiary_window,
      nowMs,
      windowObservedAtMs(stampedIncoming.limits.tertiary_window, stampedIncoming.fileObservedAtMs),
    )) {
    const currentAddonObs = windowObservedAtMs(current.limits.tertiary_window, null);
    const incomingAddonObs = windowObservedAtMs(stampedIncoming.limits.tertiary_window, null);
    const currentAddonTtl = windowObservedAtMs(
      current.limits.tertiary_window,
      current.limits.tertiary_window?._fileObservedAtMs ?? current.fileObservedAtMs,
    );
    const currentAddonUnusable = !(current.limits.tertiary_window?.limit_credits > 0)
      || windowUnusable(current.limits.tertiary_window, nowMs, currentAddonTtl);
    const addonIncomingIsNewer = Number.isFinite(incomingAddonObs)
      && (!Number.isFinite(currentAddonObs) || incomingAddonObs > currentAddonObs);
    const addonIncomingIsLaterOrTied = incomingIsLaterInFile && (
      (!Number.isFinite(incomingAddonObs) && !Number.isFinite(currentAddonObs))
      || (Number.isFinite(incomingAddonObs) && incomingAddonObs === currentAddonObs)
    );
    const preferredAddon = identityString(preferredOrganizationId);
    const currentAddonFromPreferred = Boolean(preferredAddon
      && organizationIdOf(current.limits) === preferredAddon
      && current.limits.tertiary_window?.limit_credits > 0);
    const incomingAddonFromPreferred = Boolean(preferredAddon
      && organizationIdOf(stampedIncoming.limits) === preferredAddon);
    const mergedPrimaryOrg = organizationIdOf(mergedLimits);
    const incomingAddonBelongs = addonBelongsToPrimary(stampedIncoming.limits, mergedLimits);
    if (preferredAddon && incomingAddonFromPreferred && !currentAddonFromPreferred
      && incomingAddonBelongs) {
      mergedLimits.tertiary_window = stampedIncoming.limits.tertiary_window;
    } else if (preferredAddon && currentAddonFromPreferred && !incomingAddonFromPreferred) {
      // Keep the preferred organization's add-on.
    } else if (preferredAddon && mergedPrimaryOrg === preferredAddon && !incomingAddonFromPreferred) {
      // Do not attach an unnamed or foreign add-on to the preferred primary.
    } else if (!incomingAddonBelongs) {
      // Do not attach an add-on that does not belong to the chosen primary,
      // even when no preferred organization was supplied.
    } else if (currentAddonUnusable
      || addonIncomingIsNewer
      || addonIncomingIsLaterOrTied) {
      mergedLimits.tertiary_window = stampedIncoming.limits.tertiary_window;
    }
  }
  if (organizationIdOf(current.limits) && !organizationIdOf(mergedLimits)
    && mergedLimits.primary_window === current.limits.primary_window) {
    mergedLimits.organization_id = organizationIdOf(current.limits);
  }
  const keptIncomingPrimary = mergedLimits.primary_window === stampedIncoming.limits.primary_window;
  return {
    limits: mergedLimits,
    observedAtMs: Number.isFinite(stampedIncoming.observedAtMs) && keptIncomingPrimary
      ? stampedIncoming.observedAtMs
      : current.observedAtMs,
    // The retained primary keeps its own line stamp. A discarded add-on or
    // other-file entry must not make an untimestamped primary look newer.
    lineObservedAtMs: keptIncomingPrimary
      ? stampedIncoming.lineObservedAtMs
      : current.lineObservedAtMs,
    // The surviving primary keeps its own file age so a later stale file
    // cannot make a still-valid window look expired.
    fileObservedAtMs: keptIncomingPrimary
      ? (stampedIncoming.fileObservedAtMs ?? current.fileObservedAtMs)
      : (current.fileObservedAtMs ?? stampedIncoming.fileObservedAtMs),
  };
}

function parseAllQoderAccountUsageLogs(text, { fallbackObservedAtMs = null, nowMs = Date.now(), preferredOrganizationId = "", preferredPersonalOwner = "", preferredPlanLabel = "" } = {}) {
  if (typeof text !== "string" || !text.includes('"qoderUsage"')) return null;
  const lines = text.split(/\r?\n/);
  let merged = null;
  for (const line of lines) {
    if (!line.includes('"qoderUsage"')) continue;
    const parsed = parseQoderAccountUsageLog(`${line}\n`, { fallbackObservedAtMs });
    if (!parsed) continue;
    const prepared = stampScanWindows(parsed);
    if (prepared?.limits) {
      dropWindowsOlderThanLogMaxAge(
        prepared.limits,
        nowMs,
        prepared.fileObservedAtMs ?? fallbackObservedAtMs,
      );
      for (const key of ["primary_window", "tertiary_window"]) {
        const window = prepared.limits[key];
        if (!window) continue;
        const age = windowObservedAtMs(window, window._fileObservedAtMs ?? fallbackObservedAtMs);
        if (windowUnusable(window, nowMs, age)) {
          delete prepared.limits[key];
          if (key === "primary_window") prepared.limits.organization_quota = false;
        }
      }
    }
    if (!prepared?.limits?.primary_window && !prepared?.limits?.tertiary_window) continue;
    merged = mergeParsedLogScans(merged, prepared, nowMs, { preferredOrganizationId, preferredPersonalOwner, preferredPlanLabel });
  }
  return merged;
}

function parseQoderQuotaLog(text) {
  if (typeof text !== "string" || !text) return null;
  const matches = Array.from(text.matchAll(
    /userType=([^,\s]+)[\s\S]*?isQuotaExceeded=(true|false)[\s\S]*?userQuota(?:=|\s+)used=([0-9.]+),\s*total=([0-9.]+),\s*remaining=([0-9.]+),\s*percentage=([0-9.]+),\s*unit=([^,\s]+)/g,
  ));
  const match = matches.at(-1);
  if (!match) return null;
  const quotaExceeded = match[2] === "true";
  const used = Number(match[3]);
  const total = Number(match[4]);
  const remaining = Number(match[5]);
  const percentage = Number(match[6]);
  if (![used, total, remaining, percentage].every(Number.isFinite)) return null;
  return {
    configured: true,
    error: null,
    plan_label: match[1],
    quota_exceeded: quotaExceeded,
    primary_window: {
      used_percent: total === 0
        ? 0
        : quotaExceeded
          ? 100
          : Math.max(0, Math.min(100, percentage)),
      reset_at: null,
      used_credits: used,
      limit_credits: total,
      remaining_credits: remaining,
      unit: match[7],
    },
    source: "local-log",
  };
}

// Maps a log path to its "size:mtimeMs" signature from the last completed
// scan that found no usable summary (failed I/O is never recorded). Qoder
// only appends to these logs, so an unchanged signature cannot have gained
// one; pruning to the current candidate set keeps the map bounded.
const qoderNoSummaryScans = new Map();



function dropWindowsOlderThanLogMaxAge(limits, nowMs, fileMs, maxAgeMs = QODER_LOG_MAX_AGE_MS) {
  if (!limits || !Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs)) return limits;
  for (const key of ["primary_window", "tertiary_window"]) {
    const window = limits[key];
    if (!window) continue;
    const age = windowObservedAtMs(window, window._fileObservedAtMs ?? fileMs);
    if (Number.isFinite(age) && nowMs - age > maxAgeMs) {
      delete limits[key];
      if (key === "primary_window") limits.organization_quota = false;
    }
  }
  return limits;
}

function newestLogWindowMs(scan, mtimeMs) {
  const values = [
    Date.parse(scan?.limits?.primary_window?.observed_at || ""),
    Date.parse(scan?.limits?.tertiary_window?.observed_at || ""),
    scan?.limits?.primary_window?._fileObservedAtMs,
    scan?.limits?.tertiary_window?._fileObservedAtMs,
  ];
  const hasUntimestampedWindow = (
    (scan?.limits?.primary_window && !Number.isFinite(Date.parse(scan.limits.primary_window.observed_at || "")))
    || (scan?.limits?.tertiary_window && !Number.isFinite(Date.parse(scan.limits.tertiary_window.observed_at || "")))
  );
  if (hasUntimestampedWindow) {
    values.push(mtimeMs, scan?.fileObservedAtMs);
  } else {
    values.push(scan?.lineObservedAtMs);
  }
  const stamped = values.filter(Number.isFinite);
  if (stamped.length) return Math.max(...stamped);
  return scan?.observedAtMs ?? mtimeMs;
}

function readQoderLocalQuotaWithAge({
  home = os.homedir(),
  platform = process.platform,
  env = process.env,
  appDir = "Qoder",
  envPrefix = "QODER",
  nowMs = Date.now(),
  maxAgeMs = QODER_LOG_MAX_AGE_MS,
  olderThanMs = -Infinity,
  preferredOrganizationId = "",
  preferredPersonalOwner = "",
  preferredPlanLabel = "",
} = {}) {
  const candidates = [];
  for (const logRoot of qoderLogRoots({ home, platform, env, appDir, envPrefix })) {
    for (const entry of listRecentQoderLogs(logRoot)) {
      if (nowMs - entry.mtimeMs > maxAgeMs) continue;
      // A file last written at or before the cache snapshot cannot hold an
      // observation newer than it (a line's time never exceeds the file
      // mtime), so scanning it could never win the timestamp comparison.
      if (entry.mtimeMs <= olderThanMs) continue;
      candidates.push(entry);
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const scanned = candidates.slice(0, QODER_LOG_MAX_FILES);
  const seenPaths = new Set();
  let best = null;
  for (const { full, mtimeMs, size } of scanned) {
    seenPaths.add(full);
    const signature = `${size}:${mtimeMs}`;
    if (qoderNoSummaryScans.get(full) === signature) continue;
    // A stale modern summary must not end the scan: fall through so a legacy
    // match in the same chunk — or deeper — can still be used; only a fresh
    // modern result returns early.
    const parsed = scanQoderLogFromEnd(full, (text) => {
      const accountUsage = parseAllQoderAccountUsageLogs(text, { fallbackObservedAtMs: mtimeMs, nowMs, preferredOrganizationId, preferredPersonalOwner, preferredPlanLabel });
      if (accountUsage?.limits) {
        dropWindowsOlderThanLogMaxAge(accountUsage.limits, nowMs, mtimeMs, maxAgeMs);
      }
      if (accountUsage && (accountUsage.limits?.primary_window || accountUsage.limits?.tertiary_window)
        && nowMs - newestLogWindowMs(accountUsage, mtimeMs) <= maxAgeMs) {
        return accountUsage;
      }
      const legacy = parseQoderQuotaLog(text);
      return legacy ? { limits: legacy, observedAtMs: mtimeMs, lineObservedAtMs: null } : null;
    }, {
      accumulate: (current, incoming) => mergeParsedLogScans(current, incoming, nowMs, { incomingIsLaterInFile: false, preferredOrganizationId, preferredPersonalOwner, preferredPlanLabel }),
    });
    if (parsed === undefined) continue; // Scan failed (I/O); retry on the next call.
    if (!parsed) {
      qoderNoSummaryScans.set(full, signature);
      continue;
    }
    const observedAtMs = parsed.observedAtMs ?? mtimeMs;
    if (parsed.limits) dropWindowsOlderThanLogMaxAge(parsed.limits, nowMs, mtimeMs, maxAgeMs);
    if (!(parsed.limits?.primary_window || parsed.limits?.tertiary_window)) continue;
    if (nowMs - newestLogWindowMs(parsed, mtimeMs) > maxAgeMs) continue;
    // A summary that cannot beat the cache cutoff is not eligible: keep
    // scanning, a deeper file may still hold a newer line that can.
    // An add-on-only line may still carry a window newer than the floor even
    // when an earlier primary in the same file is older.
    const newestWindowMs = Math.max(
      parsed.lineObservedAtMs ?? 0,
      Date.parse(parsed.limits?.primary_window?.observed_at || "") || 0,
      Date.parse(parsed.limits?.tertiary_window?.observed_at || "") || 0,
    );
    if (newestWindowMs <= olderThanMs) continue;
    const lineObservedAtMs = parsed.lineObservedAtMs ?? null;
    const limitsWithAge = { ...parsed.limits, _fileObservedAtMs: mtimeMs };
    for (const key of ["primary_window", "tertiary_window"]) {
      if (limitsWithAge[key] && !Number.isFinite(limitsWithAge[key]._fileObservedAtMs)) {
        limitsWithAge[key] = { ...limitsWithAge[key], _fileObservedAtMs: mtimeMs };
      }
    }
    const candidate = { limits: limitsWithAge, lineObservedAtMs, fileObservedAtMs: mtimeMs, observedAtMs };
    best = best ? mergeParsedLogScans(best, candidate, nowMs, { incomingIsLaterInFile: false, preferredOrganizationId, preferredPersonalOwner, preferredPlanLabel }) : candidate;
    const retainedIncomingQuota = Boolean(
      candidate.limits
      && best?.limits
      && (
        (usageUserIdOf(candidate.limits) && usageUserIdOf(best.limits)
          && activityUsersMatch(usageUserIdOf(candidate.limits), usageUserIdOf(best.limits)))
        || (organizationIdOf(candidate.limits) && organizationIdOf(candidate.limits) === organizationIdOf(best.limits))
      )
      && !usageUserIdsConflict(candidate.limits, best.limits)
      && !organizationIdentitiesConflict(candidate.limits, best.limits)
    );
    if (retainedIncomingQuota
      && (candidate.lineObservedAtMs ?? 0) > (best.lineObservedAtMs ?? 0)) {
      best.lineObservedAtMs = candidate.lineObservedAtMs;
      best.fileObservedAtMs = candidate.fileObservedAtMs;
    }
  }
  for (const cachedPath of qoderNoSummaryScans.keys()) {
    if (!seenPaths.has(cachedPath)) qoderNoSummaryScans.delete(cachedPath);
  }
  if (best?.limits && Number.isFinite(best.fileObservedAtMs)) {
    best.limits = { ...best.limits, _fileObservedAtMs: best.fileObservedAtMs };
    for (const key of ["primary_window", "tertiary_window"]) {
      if (best.limits[key] && !Number.isFinite(best.limits[key]._fileObservedAtMs)) {
        best.limits[key] = { ...best.limits[key], _fileObservedAtMs: best.fileObservedAtMs };
      }
    }
  }
  return best;
}

function readQoderLocalQuota(options = {}) {
  return readQoderLocalQuotaWithAge(options)?.limits ?? null;
}

function siteFromEnv(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "cn" || normalized === "china" || normalized.includes(".cn")
    ? QODER_SITES.china
    : QODER_SITES.international;
}

const QODER_PROVIDER_TIMEOUT_MS = 15_000;
const QODER_FALLBACK_RESERVE_MS = 500;

function liveAttemptTimeoutMs(startedAtMs, {
  providerTimeoutMs = QODER_PROVIDER_TIMEOUT_MS,
  reserveMs = QODER_FALLBACK_RESERVE_MS,
  ceilingMs,
} = {}) {
  const budget = Number.isFinite(providerTimeoutMs) && providerTimeoutMs > 0
    ? providerTimeoutMs - (performance.now() - startedAtMs)
    : Infinity;
  let reserve = Number.isFinite(reserveMs) && reserveMs > 0 ? reserveMs : 0;
  // Keep a proportional reserve so a 501ms budget does not leave a 1ms
  // attempt, but never reserve the entire remaining window.
  if (Number.isFinite(budget) && budget > 0) {
    reserve = Math.min(reserve, Math.floor(budget / 2));
  }
  const remaining = budget - reserve;
  const ceiling = Number.isFinite(ceilingMs) && ceilingMs > 0 ? ceilingMs : remaining;
  const timeoutMs = Math.min(remaining, ceiling);
  if (!Number.isFinite(timeoutMs)) return timeoutMs;
  return Math.floor(timeoutMs);
}

function organizationWindowExpired(limits, nowMs) {
  const resetAtMs = Date.parse(limits?.primary_window?.reset_at || "");
  return Number.isFinite(resetAtMs) && Number.isFinite(nowMs) && resetAtMs <= nowMs;
}

function windowObservedAtMs(window, fallbackMs) {
  const observed = Date.parse(window?.observed_at || "");
  return Number.isFinite(observed) ? observed : fallbackMs;
}

function stampWindowObservedAt(window, observedAtMs) {
  if (!window || !Number.isFinite(observedAtMs)) return window;
  return { ...window, observed_at: new Date(observedAtMs).toISOString() };
}

function organizationWindowUnusable(limits, nowMs, observedAtMs) {
  if (!limits?.primary_window) return true;
  if (organizationWindowExpired(limits, nowMs)) return true;
  if (Number.isFinite(Date.parse(limits.primary_window.reset_at || ""))) return false;
  const observed = windowObservedAtMs(
    limits.primary_window,
    observedAtMs ?? limits.primary_window?._fileObservedAtMs ?? Date.parse(limits.cached_at || ""),
  );
  return Number.isFinite(observed) && Number.isFinite(nowMs)
    && nowMs - observed > QODER_LIMITS_CACHE_UNKNOWN_RESET_TTL_MS;
}

function planLabelsConflict(left, right) {
  const a = typeof left === "string" ? left : "";
  const b = typeof right === "string" ? right : "";
  return Boolean(a && b && a !== b);
}

function canonicalOrganizationId(value) {
  const id = identityString(value);
  return id.startsWith("__personal__:") ? "" : id;
}

function organizationIdOf(limits) {
  return canonicalOrganizationId(limits?.organization_id);
}

function incomingActivityEstablishesDiskOrganization(onDiskActivityRecord, window, opts = {}) {
  const diskRecordOrg = canonicalOrganizationId(onDiskActivityRecord?.organizationId)
    || canonicalOrganizationId(onDiskActivityRecord?.window?.organization_id);
  const incomingOrg = canonicalOrganizationId(opts?.organizationId)
    || canonicalOrganizationId(window?.organization_id);
  // Unverified org-less incoming must not erase a named organization.
  // A verified different organization may replace the on-disk record only
  // when the request has already selected that incoming organization.
  // If the selected organization is still unknown, defer so a later CLI
  // identification can still recover the standalone record.
  const diskRecordIsPersonal = identityString(onDiskActivityRecord?.organizationId).startsWith("__personal__:")
    || identityString(onDiskActivityRecord?.window?.organization_id).startsWith("__personal__:");
  if (diskRecordOrg && !incomingOrg) return false;
  if ((diskRecordOrg && incomingOrg && diskRecordOrg !== incomingOrg) || (diskRecordIsPersonal && incomingOrg)) {
    const selectedOrg = canonicalOrganizationId(opts?.selectedOrganization);
    if (!(selectedOrg && selectedOrg === incomingOrg)) return false;
  }
  const diskUser = identityString(onDiskActivityRecord?.window?.user_id)
    || identityString(onDiskActivityRecord?.userId);
  const incomingUser = identityString(opts?.userId) || identityString(window?.user_id);
  if (diskUser && incomingUser && !activityUsersMatch(diskUser, incomingUser)) {
    const selectedUser = identityString(opts?.selectedUser);
    return Boolean(selectedUser && activityUsersMatch(selectedUser, incomingUser));
  }
  return true;
}

function dropInheritedAddOnForSelectedUser(dest, selectedUser) {
  if (!dest) return dest;
  const inheritedAddOnUser = identityString(dest.addon_user_id)
    || identityString(dest.addon_personal_owner)
    || identityString(dest.tertiary_window?.user_id);
  if (selectedUser && inheritedAddOnUser
    && !activityUsersMatch(selectedUser, inheritedAddOnUser)
    && dest._addonWindowSource !== "dest") {
    delete dest.tertiary_window;
    delete dest.addon_user_id;
    delete dest.addon_personal_owner;
  }
  delete dest._addonWindowSource;
  return dest;
}

function cookieAllowsActivityOrganization(cookieVerifiedOrganizationId, activityOrganizationId) {
  const cookieOrg = canonicalOrganizationId(cookieVerifiedOrganizationId);
  const activityOrg = canonicalOrganizationId(activityOrganizationId);
  // A cookie verified for a named organization must not accept a personal
  // or org-less window: canonicalOrganizationId strips __personal__: to empty.
  if (!cookieOrg) return true;
  return Boolean(activityOrg && cookieOrg === activityOrg);
}

function knownTeamsActivityLacksOrganization(rpcAuth, activityOwnerId, window) {
  if (canonicalOrganizationId(activityOwnerId) || canonicalOrganizationId(window?.organization_id)) {
    return false;
  }
  return isOrganizationAccountType(rpcAuth?.userType);
}



function personalDesktopOwnerId(rpcAuth) {
  if (!rpcAuth || typeof rpcAuth !== "object") return "__personal__";
  const id = identityString(rpcAuth.id)
    || identityString(rpcAuth.accountId)
    || identityString(rpcAuth.userId)
    || identityString(rpcAuth.uid);
  return id ? `__personal__:${id}` : "__personal__";
}

function canonicalQoderPlanLabel(label) {
  return String(label || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function isOrganizationAccountType(userType) {
  const label = canonicalQoderPlanLabel(userType);
  return label.startsWith("team") || label.startsWith("enterprise");
}

function isPersonalPlan(limits) {
  return canonicalQoderPlanLabel(limits?.plan_label).startsWith("personal")
    && !organizationIdOf(limits);
}

function logMatchesPreferredPlan(limits, preferredPlanLabel) {
  const preferred = canonicalQoderPlanLabel(preferredPlanLabel);
  if (!preferred || !limits) return false;
  if (preferred.startsWith("personal")) return isPersonalPlan(limits);
  if (isOrganizationAccountType(preferred)) return isOrganizationAccountType(limits.plan_label);
  return canonicalQoderPlanLabel(limits.plan_label) === preferred;
}

function teamsPlanConflictsWithPersonalSession(snapshot, knownPersonalDesktop, rpcAuth, credentialOrganizationId) {
  if (!snapshot || !isOrganizationAccountType(snapshot.plan_label)) return false;
  // A selected organization credential may still display its Teams package
  // even if the desktop session is personal.
  if (credentialOrganizationId && organizationIdOf(snapshot) === credentialOrganizationId) return false;
  if (knownPersonalDesktop) return true;
  return typeof rpcAuth?.userType === "string" && rpcAuth.userType.startsWith("personal");
}

function activityCompatibleWithResult(result, activityOwnerId, personalDesktopOwner = "", selectedOwner = "", activityUserId = "", requestCookieOwner = "", fromVerifiedPersonalLookup = false) {
  if (!result) return false;
  // Callers must still check activityWindow; this helper only compares owners.
  const resultUser = usageUserIdOf(result);
  if (identityString(activityUserId) && !activityUsersMatch(resultUser, activityUserId)) return false;
  const effectiveOwner = organizationIdOf(result) || selectedOwner || "";
  if (organizationIdentitiesConflict({ organization_id: effectiveOwner }, { organization_id: activityOwnerId })) return false;
  const resultPersonal = isPersonalPlan(result)
    ? (identityString(result?.personal_owner) || personalDesktopOwner)
    : identityString(result?.personal_owner);
  if (isPersonalPlan(result) && activityOwnerId && activityOwnerId !== resultPersonal) return false;
  if (!isPersonalPlan(result) && activityOwnerId && activityOwnerId === personalDesktopOwner) return false;
  const destIsTeams = Boolean(organizationIdOf(result))
    || result.organization_quota === true
    || isOrganizationAccountType(result.plan_label);
  // A personal-owner marker is not an organization ID. It must not attach a
  // personal Ultimate to a Teams destination, including when the desktop is
  // closed and the selected PAT later identifies the same user.
  if (destIsTeams && identityString(activityOwnerId).startsWith("__personal__")) return false;
  // An unowned live result must not inherit another account's Ultimate window
  // unless it is already displaying that organization's snapshot.
  if (!effectiveOwner && activityOwnerId
    && !(isPersonalPlan(result) && activityOwnerId === resultPersonal)) {
    return false;
  }
  // Ownerless pre-upgrade activity may follow the current desktop session
  // only when that session already identified the live result. An
  // unidentified CLI or PAT result must not inherit it by falling back to
  // the desktop owner.
  if (isPersonalPlan(result) && !activityOwnerId) {
    // Only a verified personal disk lookup may attach a same-user ownerless
    // record when the desktop session belongs to someone else. Live Teams
    // activity that omitted its organization must not use this exception.
    if (fromVerifiedPersonalLookup
      && identityString(activityUserId) && activityUsersMatch(resultUser, activityUserId)) return true;
    return Boolean(identityString(result?.personal_owner))
      && resultPersonal === personalDesktopOwner
      && Boolean(personalDesktopOwner);
  }
  if (effectiveOwner && !activityOwnerId) return false;
  // Ownerless pre-upgrade activity must not attach to a cookie result just
  // because that response also omitted user and organization IDs.
  if ((identityString(result?.cookie_owner) || identityString(requestCookieOwner))
    && !activityOwnerId
    && !identityString(activityUserId)) {
    return false;
  }
  return true;
}

function organizationIdentitiesConflict(left, right) {
  const a = organizationIdOf(left);
  const b = organizationIdOf(right);
  return Boolean(a && b && a !== b);
}

function personalOwnerOf(limits) {
  const owner = identityString(limits?.personal_owner);
  return owner.startsWith("__personal__:") ? owner : "";
}

function usageUserIdOf(limits) {
  const direct = identityString(limits?.user_id);
  if (direct) return direct;
  const personal = personalOwnerOf(limits);
  return personal.startsWith("__personal__:") ? personal.slice("__personal__:".length) : "";
}

function limitsMatchPreferredPersonal(limits, preferredPersonalOwner) {
  const preferred = identityString(preferredPersonalOwner);
  if (!preferred) return false;
  if (personalOwnerOf(limits) === preferred) return true;
  const userId = usageUserIdOf(limits);
  return Boolean(userId && preferred === `__personal__:${userId}`);
}

function personalOwnersConflict(left, right) {
  const a = personalOwnerOf(left);
  const b = personalOwnerOf(right);
  return Boolean(a && b && a !== b);
}

function usageUserIdsConflict(left, right) {
  const a = usageUserIdOf(left);
  const b = usageUserIdOf(right);
  return Boolean(a && b && a !== b);
}

function namedIdentityConflictsWithPatOwnedCache(incoming, cachedLimits, requestPatOwner) {
  if (!requestPatOwner || identityString(cachedLimits?.pat_owner) !== requestPatOwner) return false;
  if (personalOwnersConflict(incoming, cachedLimits)) return true;
  if (organizationIdentitiesConflict(incoming, cachedLimits)) return true;
  if (usageUserIdsConflict(incoming, cachedLimits)) return true;
  const incomingNamed = Boolean(
    usageUserIdOf(incoming) || personalOwnerOf(incoming) || organizationIdOf(incoming),
  );
  const cacheNamed = Boolean(
    usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits) || organizationIdOf(cachedLimits),
  );
  // A named log or IPC snapshot needs affirmative owner agreement with a
  // PAT-owned cache. An unidentified PAT primary must not inherit one.
  if (incomingNamed && !cacheNamed) return true;
  const cachePersonal = personalOwnerOf(cachedLimits);
  const incomingUser = usageUserIdOf(incoming);
  if (cachePersonal && incomingUser && cachePersonal !== `__personal__:${incomingUser}`) return true;
  if (isPersonalPlan(cachedLimits) && organizationIdOf(incoming)) return true;
  return false;
}

function namedIdentityConflictsWithTokenOwnedCache(incoming, cachedLimits, requestTokenOwner) {
  if (!requestTokenOwner || identityString(cachedLimits?.token_owner) !== requestTokenOwner) return false;
  // Desktop-only personal_owner on a token is not a sticky credential binding.
  // A usage user_id established by a live fetch is.
  if (!identityString(cachedLimits?.user_id)) return false;
  if (personalOwnersConflict(incoming, cachedLimits)) return true;
  if (organizationIdentitiesConflict(incoming, cachedLimits)) return true;
  if (usageUserIdsConflict(incoming, cachedLimits)) return true;
  const incomingNamed = Boolean(
    usageUserIdOf(incoming) || personalOwnerOf(incoming) || organizationIdOf(incoming),
  );
  const cacheNamed = Boolean(
    usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits) || organizationIdOf(cachedLimits),
  );
  if (incomingNamed && !cacheNamed) return true;
  const cachePersonal = personalOwnerOf(cachedLimits);
  const incomingUser = usageUserIdOf(incoming);
  if (cachePersonal && incomingUser && cachePersonal !== `__personal__:${incomingUser}`) return true;
  if (isPersonalPlan(cachedLimits) && organizationIdOf(incoming)) return true;
  return false;
}

function stampSelectedTokenOnIdentifiedIpc(rpcUsage, cachedLimits, requestTokenOwner, credentialUserId) {
  if (!requestTokenOwner || !rpcUsage || identityString(rpcUsage.token_owner)) return;
  if (!(usageUserIdOf(rpcUsage) || personalOwnerOf(rpcUsage))) return;
  const priorToken = identityString(cachedLimits?.token_owner);
  if (priorToken && priorToken !== requestTokenOwner) return;
  // User-specific IPC needs a user match established independently of this
  // IPC fallback being cached: the selected credential user, or a user
  // already bound to this token. Do not first-bind from org or from a
  // cache user that was written by a previous IPC fallback.
  const ipcUser = usageUserIdOf(rpcUsage) || personalOwnerOf(rpcUsage);
  const credentialMatch = Boolean(credentialUserId && activityUsersMatch(credentialUserId, ipcUser));
  const establishedTokenUserMatch = Boolean(
    priorToken === requestTokenOwner
    && identityString(cachedLimits?.user_id)
    && activityUsersMatch(cachedLimits.user_id, ipcUser),
  );
  if (!credentialMatch && !establishedTokenUserMatch) return;
  if (namedIdentityConflictsWithTokenOwnedCache(rpcUsage, cachedLimits, requestTokenOwner)) return;
  if (usageUserIdsConflict(rpcUsage, cachedLimits) || personalOwnersConflict(rpcUsage, cachedLimits)) return;
  rpcUsage.token_owner = requestTokenOwner;
}

function namedIdentityConflictsWithSelectedOwnedCache(incoming, cachedLimits, requestPatOwner, requestTokenOwner) {
  return namedIdentityConflictsWithPatOwnedCache(incoming, cachedLimits, requestPatOwner)
    || namedIdentityConflictsWithTokenOwnedCache(incoming, cachedLimits, requestTokenOwner);
}

function addonBelongsToPrimary(addonSource, primaryLimits) {
  if (!addonSource || !primaryLimits) return false;
  const primaryUser = usageUserIdOf(primaryLimits);
  const addonUser = identityString(addonSource.addon_user_id) || usageUserIdOf(addonSource);
  if (primaryUser && addonUser && !activityUsersMatch(primaryUser, addonUser)) return false;
  if (addonUser && !primaryUser) return false;
  const primaryOrg = organizationIdOf(primaryLimits);
  const addonOrg = organizationIdOf(addonSource);
  if (primaryOrg) return addonOrg === primaryOrg;
  const primaryPersonal = personalOwnerOf(primaryLimits);
  const addonPersonal = personalOwnerOf(addonSource);
  if (primaryPersonal) return addonPersonal === primaryPersonal;
  if (primaryUser) return addonUser === primaryUser;
  // An unidentified primary must not inherit a differently identified add-on.
  return !addonOrg && !addonPersonal && !addonUser;
}

function ipcPersonalConflictsWithSelected(limits, credentialUserId) {
  const selected = identityString(credentialUserId);
  if (!selected) return false;
  const usagePersonal = personalOwnerOf(limits);
  if (usagePersonal && usagePersonal !== `__personal__:${selected}`) return true;
  const usageUser = usageUserIdOf(limits);
  return Boolean(usageUser && usageUser !== selected);
}

function logMatchesRejectedCredentialCache(cachedLimits, logLimits, {
  requestPatOwner = "",
  requestTokenOwner = "",
  credentialUserId = "",
  credentialOrganizationId = "",
  liveLimits = null,
} = {}) {
  if (!cachedLimits || !logLimits) return false;
  if (credentialOrganizationId
    && organizationIdOf(cachedLimits) === credentialOrganizationId) {
    return false;
  }
  const stablePersonal = Boolean(credentialUserId
    && identityString(cachedLimits.personal_owner) === `__personal__:${credentialUserId}`);
  const rejected = Boolean(
    (requestPatOwner && identityString(cachedLimits.pat_owner) && cachedLimits.pat_owner !== requestPatOwner)
    || (requestTokenOwner && identityString(cachedLimits.token_owner) && cachedLimits.token_owner !== requestTokenOwner)
    || (requestPatOwner && !requestTokenOwner && identityString(cachedLimits.token_owner))
    || (requestTokenOwner && !requestPatOwner && identityString(cachedLimits.pat_owner))
    || cookieOwnedCacheIneligibleForLive(liveLimits, cachedLimits)
  );
  if (!rejected || stablePersonal) return false;
  const logOrg = organizationIdOf(logLimits);
  if (logOrg) return logOrg === organizationIdOf(cachedLimits);
  return Boolean(
    logLimits.organization_quota === true
    || (logLimits.primary_window && cachedLimits.primary_window
      && logLimits.primary_window.limit_credits === cachedLimits.primary_window.limit_credits)
    || (logLimits.tertiary_window && cachedLimits.tertiary_window
      && logLimits.tertiary_window.limit_credits === cachedLimits.tertiary_window.limit_credits)
  );
}

function unidentifiedLiveMustNotWrite(liveLimits, {
  ownerVerified = false,
  requestPatOwner = "",
  requestTokenOwner = "",
  credentialUserId = "",
  credentialOrganizationId = "",
  cachedLimits = null,
} = {}) {
  if (ownerVerified) return false;
  if (organizationIdOf(liveLimits)
    || identityString(liveLimits?.pat_owner)
    || identityString(liveLimits?.token_owner)
    || identityString(liveLimits?.personal_owner)) {
    return false;
  }
  // An existing cache is still protected by shouldWriteLiveLimits. This
  // guard is for the first write into an empty selected-credential slot.
  if (logHasUsableWindow(cachedLimits)) return false;
  return Boolean(
    requestPatOwner
    || requestTokenOwner
    || credentialUserId
    || credentialOrganizationId
  );
}

function identifiedLiveMayReplaceForeignCache(liveLimits, cachedLimits) {
  if (!(liveLimits?.primary_window?.limit_credits > 0)) return false;
  const livePersonal = identityString(liveLimits?.personal_owner);
  const identifiedPersonal = livePersonal.startsWith("__personal__:");
  const liveToken = identityString(liveLimits?.token_owner);
  // A PAT fingerprint is not a personal account identity. It must not
  // replace a named organization's cache by itself.
  if (!identifiedPersonal && !liveToken) return false;
  if (identifiedPersonal && identityString(cachedLimits?.personal_owner) === livePersonal) return false;
  // Same token is not by itself a foreign-account replacement, but an
  // identified personal snapshot may still replace that token's org cache.
  if (liveToken && identityString(cachedLimits?.token_owner) === liveToken && !identifiedPersonal) return false;
  return true;
}

// An unidentified main.log must not be treated as a match when the live
// credentials and last-good snapshot already disagree.
function unidentifiedLogConflictsWithKnownMismatch(liveLimits, cachedLimits, logLimits) {
  return Boolean(
    organizationIdOf(liveLimits)
    && organizationIdOf(cachedLimits)
    && organizationIdOf(liveLimits) !== organizationIdOf(cachedLimits)
    && !organizationIdOf(logLimits),
  );
}

// An unidentified main.log is the desktop session's file. It must not be
// adopted onto a different selected CLI (or cookie) organization.
function unidentifiedLogConflictsWithDesktopMismatch(selectedIdentity, desktopIdentity, logLimits, cachedLimits) {
  if (organizationIdOf(logLimits)) return false;
  const selected = organizationIdOf(selectedIdentity) || organizationIdOf(cachedLimits);
  if (!selected) return false;
  if (organizationIdentitiesConflict({ organization_id: selected }, desktopIdentity)) return true;
  if (organizationIdentitiesConflict(
    { organization_id: selected },
    { organization_id: desktopIdentity?.credential_organization_id },
  )) return true;
  // A successful personal desktop session is not "unknown"; its log must
  // not be adopted onto a selected organization.
  return Boolean(desktopIdentity?.known_personal);
}

// An unowned last-good cache must not be inherited by a known live organization.
function unownedCacheIneligibleForKnownOwner(knownIdentity, cachedLimits) {
  return Boolean(organizationIdOf(knownIdentity) && cachedLimits && !organizationIdOf(cachedLimits));
}

function isLocalLogSource(source) {
  // Only a freshly scanned log carries _fileObservedAtMs. A cached record
  // that happened to be written from a log is still an unowned/owned cache.
  return Number.isFinite(source?._fileObservedAtMs);
}

function inheritedSourceIneligible(dest, source, desktopIdentity, cachedLimits, personalDesktopOwner = "", diskCredentialsUnresolved = false) {
  if (!source) return true;
  // A timed-out disk read is not "no credentials". Do not attach an
  // unidentified add-on (or other unnamed window) to a live result.
  if (diskCredentialsUnresolved && !organizationIdOf(source) && !personalOwnerOf(source)) return true;
  if (usageUserIdsConflict(dest, source)) return true;
  {
    const destUser = usageUserIdOf(dest) || personalOwnerOf(dest);
    const sourceAddOnUser = identityString(source.addon_user_id) || identityString(source.addon_personal_owner)
      || (source.tertiary_window?.limit_credits > 0 && isLocalLogSource(source)
        ? (usageUserIdOf(source) || personalOwnerOf(source))
        : "");
    const destAddOnUser = identityString(dest.addon_user_id) || identityString(dest.addon_personal_owner);
    const sameCookie = Boolean(identityString(dest.cookie_owner)
      && dest.cookie_owner === identityString(source.cookie_owner));
    // A later account in the same org must not inherit another member's add-on.
    if (sourceAddOnUser && destUser && !activityUsersMatch(destUser, sourceAddOnUser)) return true;
    if (sourceAddOnUser && !destUser && !sameCookie) return true;
    if (destAddOnUser && usageUserIdOf(source) && !activityUsersMatch(destAddOnUser, usageUserIdOf(source))) return true;
  }
  if (identityString(dest?.pat_owner)
    && !usageUserIdOf(dest)
    && !personalOwnerOf(dest)
    && (usageUserIdOf(source) || personalOwnerOf(source)
      || (!organizationIdOf(dest) && organizationIdOf(source)))
    && identityString(source.pat_owner) !== dest.pat_owner) {
    return true;
  }
  if (identityString(dest?.token_owner)
    && !usageUserIdOf(dest)
    && !personalOwnerOf(dest)
    && (usageUserIdOf(source) || personalOwnerOf(source)
      || (!organizationIdOf(dest) && organizationIdOf(source)))
    && identityString(source.token_owner) !== dest.token_owner) {
    return true;
  }
  const destSelectedUser = usageUserIdOf(dest) || (
    personalOwnerOf(dest) && personalOwnerOf(dest).startsWith("__personal__:")
      ? personalOwnerOf(dest).slice("__personal__:".length)
      : ""
  );
  if (desktopIdentity?.session_user && destSelectedUser
    && !activityUsersMatch(desktopIdentity.session_user, destSelectedUser)
    && isLocalLogSource(source)
    && !(usageUserIdOf(source) && activityUsersMatch(usageUserIdOf(source), destSelectedUser))) {
    return true;
  }
  const destOwner = organizationIdOf(dest) ? dest : cachedLimits;
  const destPersonal = isPersonalPlan(dest)
    ? (identityString(dest?.personal_owner) || personalDesktopOwner)
    : identityString(dest?.personal_owner);
  const sourcePersonal = identityString(source.personal_owner);
  const destPat = identityString(dest?.pat_owner);
  const sourcePat = identityString(source.pat_owner);
  if (destPat && sourcePat && destPat !== sourcePat) return true;
  const destToken = identityString(dest?.token_owner);
  const sourceToken = identityString(source.token_owner);
  if (destToken && sourceToken && destToken !== sourceToken) {
    const stableOrgMatch = Boolean(organizationIdOf(dest) && organizationIdOf(source)
      && organizationIdOf(dest) === organizationIdOf(source));
    const stablePersonalMatch = Boolean(
      destPersonal
      && sourcePersonal
      && destPersonal === sourcePersonal
      && destPersonal.startsWith("__personal__:"),
    );
    if (!stableOrgMatch && !stablePersonalMatch) return true;
    // Same organization is not enough to carry an add-on across different
    // token fingerprints unless the same member is known to own it.
    const destMember = usageUserIdOf(dest) || personalOwnerOf(dest);
    const sourceAddOnOwner = identityString(source.addon_user_id)
      || identityString(source.addon_personal_owner)
      || usageUserIdOf(source)
      || personalOwnerOf(source);
    if (source.tertiary_window?.limit_credits > 0
      && !(destMember && sourceAddOnOwner && activityUsersMatch(destMember, sourceAddOnOwner))) {
      return true;
    }
  }
  // PAT and disk-token fingerprints are different credential types. A
  // destination authenticated with one must not inherit the other's windows.
  if ((destPat && sourceToken) || (destToken && sourcePat)) return true;
  // A PAT or disk token must not recover a rejected prior credential's
  // quota through an unowned log. Matching organization IDs may still share a log.
  if (isLocalLogSource(source)
    && (
      (destPat && identityString(cachedLimits?.pat_owner) && destPat !== cachedLimits.pat_owner)
      || (destToken && identityString(cachedLimits?.token_owner) && destToken !== cachedLimits.token_owner)
      || (destPat && !sourcePat && identityString(cachedLimits?.token_owner))
      || (destToken && !sourceToken && identityString(cachedLimits?.pat_owner))
      || cookieOwnedCacheIneligibleForLive(dest, cachedLimits)
    )
    && !(organizationIdOf(dest) && organizationIdOf(source)
      && organizationIdOf(dest) === organizationIdOf(source))) {
    return true;
  }
  if (destPersonal && sourcePersonal && destPersonal !== sourcePersonal) return true;
  if (sourcePersonal && destPersonal !== sourcePersonal) return true;
  if (destPersonal && organizationIdOf(source)) return true;
  if (sourcePersonal && organizationIdOf(destOwner)) return true;
  if (organizationIdentitiesConflict(source, destOwner || dest)) return true;
  if (!organizationIdOf(dest) && organizationIdOf(source)) return true;
  if (destPersonal && isLocalLogSource(source) && !organizationIdOf(source) && !sourcePersonal) {
    const adoptedThisLog = Boolean(
      dest?.primary_window
      && source.primary_window
      && dest.primary_window.limit_credits === source.primary_window.limit_credits
      && dest.primary_window.used_credits === source.primary_window.used_credits
      && dest.primary_window.remaining_credits === source.primary_window.remaining_credits
      && String(dest.source || "").includes("local-log"),
    );
    const ownedCacheAlready = identityString(cachedLimits?.personal_owner) === destPersonal
      && source.tertiary_window?.limit_credits > 0
      && cachedLimits?.tertiary_window?.limit_credits === source.tertiary_window.limit_credits
      && cachedLimits?.tertiary_window?.used_credits === source.tertiary_window.used_credits
      && cachedLimits?.tertiary_window?.remaining_credits === source.tertiary_window.remaining_credits;
    if (adoptedThisLog || ownedCacheAlready) return false;
    return true;
  }
  if (destPersonal && destPersonal.startsWith("__personal__:")
    && !sourcePersonal && !organizationIdOf(source) && !isLocalLogSource(source)) {
    return true;
  }
  if (organizationIdOf(source) || !organizationIdOf(destOwner)) return false;
  if (source?.source && String(source.source).startsWith("local-ipc")
    && organizationIdOf(source)
    && !desktopIdentity?.known_personal
    && !organizationIdentitiesConflict(destOwner, desktopIdentity)
    && !isPersonalPlan(source)) {
    return false;
  }
  if (isLocalLogSource(source)) {
    if (unidentifiedLogConflictsWithDesktopMismatch(destOwner, desktopIdentity, source, cachedLimits)
      || unidentifiedLogConflictsWithKnownMismatch(destOwner, cachedLimits, source)) {
      return true;
    }
    // An unidentified desktop log must not fill a known organization's
    // windows without evidence it belongs to that account.
    if (!organizationIdOf(source) && organizationIdOf(destOwner)) {
      const desktopMatchesDest = organizationIdOf(desktopIdentity)
        && organizationIdOf(desktopIdentity) === organizationIdOf(destOwner)
        && !desktopIdentity?.known_personal;
      const adoptedThisLog = Boolean(
        dest?.primary_window
        && source.primary_window
        && dest.primary_window.limit_credits === source.primary_window.limit_credits
        && dest.primary_window.used_credits === source.primary_window.used_credits
        && dest.primary_window.remaining_credits === source.primary_window.remaining_credits
        && String(dest.source || "").includes("local-log"),
      );
      const cacheHasSameAddOn = source.tertiary_window?.limit_credits > 0
        && cachedLimits?.tertiary_window?.limit_credits === source.tertiary_window.limit_credits
        && cachedLimits?.tertiary_window?.used_credits === source.tertiary_window.used_credits
        && cachedLimits?.tertiary_window?.remaining_credits === source.tertiary_window.remaining_credits;
      const addonObs = Date.parse(source.tertiary_window?.observed_at || "");
      const primaryObs = Date.parse(source.primary_window?.observed_at || "");
      const laterIndependentAddOn = source.tertiary_window?.limit_credits > 0
        && dest?.primary_window?.limit_credits > 0
        && Number.isFinite(addonObs)
        && (!Number.isFinite(primaryObs) || addonObs > primaryObs)
        && (source.primary_window?.limit_credits !== dest.primary_window.limit_credits
          || source.primary_window?.used_credits !== dest.primary_window.used_credits
          || source.primary_window?.remaining_credits !== dest.primary_window.remaining_credits);
      // Dest's own cache of the same primary is not evidence that a same-line
      // log add-on belongs to dest. A later add-on-only line may still attach.
      const ownedCacheAlready = organizationIdOf(cachedLimits)
        && organizationIdOf(cachedLimits) === organizationIdOf(destOwner)
        && (cacheHasSameAddOn || laterIndependentAddOn);
      // Matching balances alone are not adoption. An unidentified log may
      // donate windows only with desktop, cache-owner, or same-log evidence.
      if (desktopMatchesDest || adoptedThisLog || ownedCacheAlready) return false;
      // An add-on-only line has no primary that could identify another account.
      if (!(source.primary_window?.limit_credits > 0)) return false;
      return true;
    }
    return false;
  }
  return true;
}

function stampAdoptedLogWindows(dest, logLimits, fileObservedAtMs, priorCache) {
  if (!dest || !logLimits || !Number.isFinite(fileObservedAtMs)) return dest;
  for (const key of ["primary_window", "tertiary_window"]) {
    if (!dest[key] || !logLimits[key]) continue;
    if (Number.isFinite(Date.parse(dest[key].observed_at || ""))) continue;
    const prior = priorCache?.[key];
    // Inherited unstamped cache windows keep their missing observed_at so
    // the cache writer can preserve the original write-time TTL.
    if (prior && prior.limit_credits === dest[key].limit_credits
      && prior.remaining_credits === dest[key].remaining_credits
      && !Number.isFinite(Date.parse(prior.observed_at || ""))) {
      continue;
    }
    // File modification time is for expiry only. Only a parseable line
    // timestamp may be stored as observed_at and used for later ordering.
    const lineObs = Date.parse(logLimits[key].observed_at || "");
    if (Number.isFinite(lineObs)) {
      dest[key] = stampWindowObservedAt(dest[key], lineObs);
      continue;
    }
    const age = logLimits[key]._fileObservedAtMs ?? fileObservedAtMs;
    if (Number.isFinite(age)) {
      dest[key] = { ...dest[key], _fileObservedAtMs: age };
    }
  }
  return dest;
}

function assignKnownOrganizationId(limits, ...identities) {
  if (!limits || organizationIdOf(limits)) return limits;
  for (const identity of identities) {
    const id = organizationIdOf(identity);
    if (!id) continue;
    // Never copy a cached owner onto a snapshot that already conflicts with it.
    if (organizationIdentitiesConflict(limits, identity)) continue;
    limits.organization_id = id;
    return limits;
  }
  return limits;
}

function personalAccessTokenKeys(envPrefix) {
  return envPrefix === "QODER_CN"
    ? ["QODERCN_PERSONAL_ACCESS_TOKEN", "QODER_CN_PERSONAL_ACCESS_TOKEN"]
    : [`${envPrefix}_PERSONAL_ACCESS_TOKEN`];
}

function envHasPersonalAccessToken(env, envPrefix) {
  return personalAccessTokenKeys(envPrefix).some(
    (key) => typeof env?.[key] === "string" && env[key].trim(),
  );
}

function personalAccessTokenOwnerFromValue(value) {
  const token = typeof value === "string" ? value.trim() : "";
  if (!token) return "";
  const digest = crypto.createHash("sha256").update(token, "utf8").digest("hex").slice(0, 16);
  return `__pat__:${digest}`;
}

function resolvePersonalAccessTokenValue(env, envPrefix) {
  for (const key of personalAccessTokenKeys(envPrefix)) {
    const value = typeof env?.[key] === "string" ? env[key].trim() : "";
    if (value) return value;
  }
  return "";
}

function personalAccessTokenOwner(env, envPrefix) {
  return personalAccessTokenOwnerFromValue(resolvePersonalAccessTokenValue(env, envPrefix));
}

function selectedPatValue(preloadedPat, env, envPrefix) {
  return preloadedPat !== undefined
    ? (typeof preloadedPat === "string" ? preloadedPat.trim() : "")
    : resolvePersonalAccessTokenValue(env, envPrefix);
}

function tokenOwnerFromFingerprint(fingerprint) {
  const value = identityString(fingerprint);
  return value ? `__token__:${value}` : "";
}

function requestPersonalOwner(env, envPrefix, personalDesktopOwner = "", credentialUserId = "", preloadedPat) {
  if (selectedPatValue(preloadedPat, env, envPrefix)) {
    return personalAccessTokenOwnerFromValue(selectedPatValue(preloadedPat, env, envPrefix));
  }
  if (credentialUserId) return `__personal__:${credentialUserId}`;
  if (personalDesktopOwner) return personalDesktopOwner;
  return "";
}

function credentialTokenFingerprint(credentials) {
  const token = typeof credentials?.token === "string" ? credentials.token.trim() : "";
  if (!token) return "";
  return crypto.createHash("sha256").update(token, "utf8").digest("hex").slice(0, 16);
}

async function readCliCredentialsForEdition({ home, env, envPrefix, credentialsRequest } = {}) {
  const reader = credentialsRequest
    || (envPrefix === "QODER_CN" ? readQoderCnCliCredentials : readQoderCliCredentials);
  try {
    return await reader({ home, env }) || null;
  } catch (error) {
    if (error && error.code === "QODER_CREDENTIALS_UNRESOLVED") throw error;
    return null;
  }
}

function identityFromCredentials(credentials) {
  return {
    organizationId: organizationIdOf({ organization_id: credentials?.organizationId }),
    userId: identityString(credentials?.userId),
    tokenFingerprint: credentialTokenFingerprint(credentials),
    credentials,
  };
}

function selectedCookieFingerprint(env = {}, envPrefix = "QODER") {
  const cookie = typeof env[`${envPrefix}_COOKIE`] === "string" ? env[`${envPrefix}_COOKIE`].trim() : "";
  if (!cookie) return "";
  const siteId = envPrefix === "QODER_CN"
    ? "china"
    : (siteFromEnv(env.QODER_SITE || "")?.id || "international");
  return crypto.createHash("sha256").update(`${envPrefix}:${siteId}:${cookie}`).digest("hex").slice(0, 32);
}

async function loadQoderAccountSelection({
  home,
  env = process.env,
  includeInternational = true,
  includeCn = true,
} = {}) {
  const parts = [];
  const snapshots = { QODER: null, QODER_CN: null };
  const pats = { QODER: undefined, QODER_CN: undefined };
  const unresolved = { QODER: false, QODER_CN: false };
  const disk = { QODER: identityFromCredentials(null), QODER_CN: identityFromCredentials(null) };
  const editions = [];
  if (includeInternational) editions.push("QODER");
  if (includeCn) editions.push("QODER_CN");
  const editionKeys = { QODER: "", QODER_CN: "" };
  for (const prefix of editions) {
    let diskCredentials = null;
    try {
      diskCredentials = await readCliCredentialsForEdition({ home, env, envPrefix: prefix });
    } catch (error) {
      if (error && error.code === "QODER_CREDENTIALS_UNRESOLVED") unresolved[prefix] = true;
      diskCredentials = null;
    }
    disk[prefix] = identityFromCredentials(diskCredentials);
    const pat = resolvePersonalAccessTokenValue(env, prefix);
    pats[prefix] = pat;
    snapshots[prefix] = diskCredentials;
    const identity = disk[prefix];
    const editionParts = [];
    if (pat) {
      const patOwner = personalAccessTokenOwnerFromValue(pat);
      if (patOwner) editionParts.push(`${prefix}:${patOwner}`);
    }
    if (identity.userId || identity.organizationId || identity.tokenFingerprint) {
      editionParts.push(`${prefix}:disk:${identity.userId}:${identity.organizationId}:${identity.tokenFingerprint}`);
    }
    const cookieOwner = selectedCookieFingerprint(env, prefix);
    if (cookieOwner) editionParts.push(`${prefix}:cookie:${cookieOwner}`);
    editionKeys[prefix] = editionParts.join("|");
    parts.push(...editionParts);
  }
  return { key: parts.join("|"), editionKeys, snapshots, pats, disk, unresolved };
}

async function qoderAccountSelectionKey(options = {}) {
  return (await loadQoderAccountSelection(options)).key;
}

async function resolveLiveCliIdentity({ home, env, envPrefix, credentialsRequest, preloadedCredentials, preloadedPat } = {}) {
  if (selectedPatValue(preloadedPat, env, envPrefix)) return { organizationId: "", userId: "" };
  if (preloadedCredentials !== undefined) return identityFromCredentials(preloadedCredentials);
  const credentials = await readCliCredentialsForEdition({ home, env, envPrefix, credentialsRequest });
  return identityFromCredentials(credentials);
}

// A PAT snapshot records the leftover disk organization present at write
// time. Later reads — live 0/0 merges and offline fallback — must use that
// recorded context, not only whether the usage organization matches the
// current leftover disk organization.
function patSnapshotEligibleForCurrentDisk(cachedLimits, desktopIdentity) {
  if (!cachedLimits) return false;
  const currentDiskOrg = identityString(desktopIdentity?.credential_organization_id);
  const writtenDiskOrg = identityString(cachedLimits.disk_organization_id);
  if (writtenDiskOrg) return !currentDiskOrg || writtenDiskOrg === currentDiskOrg;
  if (currentDiskOrg && organizationIdOf(cachedLimits)
    && organizationIdOf(cachedLimits) !== currentDiskOrg) {
    return false;
  }
  return true;
}

function cookieOwnedCacheIneligibleForLive(liveLimits, cachedLimits) {
  const cacheCookie = identityString(cachedLimits?.cookie_owner);
  if (!cacheCookie) return false;
  if (cacheCookie === identityString(liveLimits?.cookie_owner)) return false;
  const sameOrg = Boolean(organizationIdOf(liveLimits) && organizationIdOf(liveLimits) === organizationIdOf(cachedLimits));
  const sameUser = Boolean(usageUserIdOf(liveLimits) && activityUsersMatch(usageUserIdOf(liveLimits), usageUserIdOf(cachedLimits)));
  return !sameOrg && !sameUser;
}


function cookieVerifiedPrimaryUserFromCache(requestCookieOwner, cachedLimits) {
  if (!requestCookieOwner || requestCookieOwner !== identityString(cachedLimits?.cookie_owner)) {
    return "";
  }
  return usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits) || "";
}

function cookieVerifiedOrganizationIdFromCache(requestCookieOwner, cachedLimits) {
  if (!requestCookieOwner || requestCookieOwner !== identityString(cachedLimits?.cookie_owner)) {
    return "";
  }
  // Only the organization the cookie itself verified counts. A missing
  // field is not proof that the row's usage organization is cookie-verified:
  // an inherited cookie_owner on an IPC or desktop snapshot must not
  // authorize a later cross-org write.
  if (typeof cachedLimits?.cookie_organization_id === "string") {
    return canonicalOrganizationId(cachedLimits.cookie_organization_id);
  }
  return "";
}

function stampCookieOrganizationId(dest, requestCookieOwner, cachedLimits, cookieOwnOrganizationId) {
  if (!dest || !requestCookieOwner) return dest;
  dest.cookie_owner = requestCookieOwner;
  if (typeof cookieOwnOrganizationId === "string") {
    dest.cookie_organization_id = canonicalOrganizationId(cookieOwnOrganizationId);
    return dest;
  }
  if (typeof dest.cookie_organization_id === "string") return dest;
  if (typeof cachedLimits?.cookie_organization_id === "string"
    && requestCookieOwner === identityString(cachedLimits.cookie_owner)) {
    dest.cookie_organization_id = cachedLimits.cookie_organization_id;
    return dest;
  }
  dest.cookie_organization_id = "";
  return dest;
}

function cookieVerifiedConflictsForeignOrganization(snapshot, cookieVerifiedOrganizationId) {
  if (!cookieVerifiedOrganizationId || !snapshot) return false;
  const snapOrg = organizationIdOf(snapshot);
  if (!snapOrg) return false;
  return snapOrg !== cookieVerifiedOrganizationId;
}

function cookieVerifiedConflictsUnmatchedSharedPrimary(snapshot, cookieVerifiedPrimaryUser, cookieVerifiedOrganizationId) {
  if (!cookieVerifiedPrimaryUser || !snapshot || snapshot.organization_quota !== true) return false;
  if (!snapshot.primary_window && snapshot.quota_exceeded !== true) return false;
  const snapUser = usageUserIdOf(snapshot) || personalOwnerOf(snapshot);
  if (snapUser && activityUsersMatch(cookieVerifiedPrimaryUser, snapUser)) return false;
  const snapOrg = organizationIdOf(snapshot);
  // A package that names a different user (or is unlabeled as to the user
  // while carrying a foreign org) needs a positive organization match.
  // An unlabeled shared package from another user cannot be relabeled as A.
  if (snapUser) {
    return !cookieVerifiedOrganizationId || !snapOrg || cookieVerifiedOrganizationId !== snapOrg;
  }
  if (!snapOrg) return false;
  return !cookieVerifiedOrganizationId || cookieVerifiedOrganizationId !== snapOrg;
}

function cookieAllowsActivityAttachment(hasSelectedCookie, cookieVerifiedPrimaryUser, activityUserId, desktopSessionUser, activitySource) {
  if (!hasSelectedCookie) return true;
  if (!cookieVerifiedPrimaryUser) return false;
  // An ownerless legacy activity record must not inherit today's desktop user.
  if (activitySource === "disk-cache") {
    if (!activityUserId) return false;
    return activityUsersMatch(cookieVerifiedPrimaryUser, activityUserId);
  }
  const activityUser = activityUserId || desktopSessionUser;
  if (!activityUser) return false;
  return activityUsersMatch(cookieVerifiedPrimaryUser, activityUser);
}


function cookieAllowsEmbeddedActivity(snapshot, {
  hasSelectedCookie = false,
  requestCookieOwner = "",
  cookieVerifiedPrimaryUser = "",
  selectedUser = "",
  requestPatOwner = "",
  requestTokenOwner = "",
  credentialOrganizationId = "",
  credentialUserId = "",
} = {}) {
  if (!snapshot?.secondary_window) return true;
  const embeddedActivityUser = snapshot.secondary_window.user_id || "";
  const cliCredentialSelected = cliCredentialIsSelected({
    requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId,
  });
  const windowOrg = identityString(snapshot.secondary_window.organization_id);
  const rowOrg = organizationIdOf(snapshot);
  if (windowOrg && rowOrg && windowOrg !== rowOrg) return false;
  if (!hasSelectedCookie) {
    // An ownerless leftover Ultimate is not evidence for a selected CLI
    // credential, including an organization-only token.
    if (!embeddedActivityUser) return !cliCredentialSelected;
    // A named teammate Ultimate needs a verified selected user, including
    // when the CLI credential identifies only the organization.
    if (!selectedUser) return false;
    return activityUsersMatch(selectedUser, embeddedActivityUser);
  }
  const cookieOwnsRow = Boolean(
    requestCookieOwner && requestCookieOwner === identityString(snapshot.cookie_owner)
  );
  return (cookieOwnsRow && !embeddedActivityUser)
    || Boolean(
      cookieOwnsRow
      && cookieVerifiedPrimaryUser
      && activityUsersMatch(cookieVerifiedPrimaryUser, embeddedActivityUser)
    );
}

function stripIneligibleEmbeddedActivity(snapshot, cookieCtx) {
  if (!snapshot || cookieAllowsEmbeddedActivity(snapshot, cookieCtx)) return snapshot;
  const returned = { ...snapshot };
  delete returned.secondary_window;
  return returned;
}

function stampActivityOwner(activityWindow, { userId = "", organizationId = "" } = {}) {
  if (!activityWindow) return activityWindow;
  const stamped = { ...activityWindow };
  const user = identityString(userId);
  if (user) {
    stamped.user_id = user.startsWith("__personal__:") ? user.slice("__personal__:".length) : user;
  }
  const org = identityString(organizationId);
  if (org && !org.startsWith("__personal__:")) stamped.organization_id = org;
  return stamped;
}

function cliCredentialIsSelected({
  requestPatOwner = "",
  requestTokenOwner = "",
  credentialOrganizationId = "",
  credentialUserId = "",
} = {}) {
  return Boolean(requestPatOwner || requestTokenOwner || credentialOrganizationId || credentialUserId);
}

function credentialFingerprintOf(snapshot, { requestPatOwner = "", requestTokenOwner = "" } = {}) {
  return (requestPatOwner && identityString(snapshot?.pat_owner))
    || (requestTokenOwner && identityString(snapshot?.token_owner))
    || identityString(snapshot?.pat_owner)
    || identityString(snapshot?.token_owner)
    || "";
}

function ownerlessAddOnUnverifiedForSelectedCredential(dest, sourceCache = dest, {
  requestPatOwner = "",
  requestTokenOwner = "",
} = {}) {
  if (!(dest?.tertiary_window?.limit_credits > 0)) return false;
  // The merged primary's user is not evidence that an inherited add-on
  // belonged to that member. Use only the original add-on / source-row owner,
  // and ignore a dest owner that was copied from the merged primary.
  const originalAddOnUser = identityString(sourceCache?.addon_user_id)
    || identityString(sourceCache?.addon_personal_owner)
    || (sourceCache?.tertiary_window?.limit_credits > 0
      ? (usageUserIdOf(sourceCache) || personalOwnerOf(sourceCache))
      : "")
    || "";
  const destAddOnUser = identityString(dest?.addon_user_id)
    || identityString(dest?.addon_personal_owner)
    || "";
  const destOwnerIsCopiedPrimary = Boolean(
    destAddOnUser
    && !originalAddOnUser
    && (
      (usageUserIdOf(dest) && activityUsersMatch(destAddOnUser, usageUserIdOf(dest)))
      || (personalOwnerOf(dest) && activityUsersMatch(destAddOnUser, personalOwnerOf(dest)))
    )
  );
  const addOnUser = originalAddOnUser || (destOwnerIsCopiedPrimary ? "" : destAddOnUser);
  if (addOnUser) return false;
  const selectedCredentialFingerprint = requestPatOwner || requestTokenOwner || "";
  const cacheCredentialFingerprint = credentialFingerprintOf(sourceCache, {
    requestPatOwner, requestTokenOwner,
  }) || credentialFingerprintOf(dest, { requestPatOwner, requestTokenOwner });
  return Boolean(
    selectedCredentialFingerprint
    && cacheCredentialFingerprint
    && cacheCredentialFingerprint !== selectedCredentialFingerprint
  );
}


function selectedCredentialAllowsNamedActivity(activityUserId, selectedUser, credentialCtx) {
  if (!activityUserId) return true;
  if (!cliCredentialIsSelected(credentialCtx)) return true;
  return Boolean(selectedUser && activityUsersMatch(selectedUser, activityUserId));
}

function selectedCredentialAllowsCachedActivity(activityUserId, selectedUser, credentialCtx, resultHasOrganization) {
  // A selected PAT/token whose current row has no organization must not
  // inherit an ownerless leftover Ultimate. An identified org may still
  // keep that org's cached window.
  if (cliCredentialIsSelected(credentialCtx) && !resultHasOrganization) {
    return Boolean(activityUserId && selectedUser && activityUsersMatch(selectedUser, activityUserId));
  }
  return selectedCredentialAllowsNamedActivity(activityUserId, selectedUser, credentialCtx);
}

function dropCacheSourcedAddOnWithoutSelectedUser(dest, {
  requestPatOwner = "",
  requestTokenOwner = "",
  credentialOrganizationId = "",
  credentialUserId = "",
  establishedSelectedUser = "",
  liveIdentity = null,
} = {}) {
  if (!dest) return dest;
  const fromCache = dest._addonWindowSource === "cache";
  delete dest._addonWindowSource;
  if (!fromCache) return dest;
  if (!cliCredentialIsSelected({
    requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId,
  })) return dest;
  const selected = credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity) || "";
  const addOnUser = identityString(dest.addon_user_id) || identityString(dest.addon_personal_owner);
  if (selected && addOnUser && activityUsersMatch(selected, addOnUser)) return dest;
  delete dest.tertiary_window;
  delete dest.addon_user_id;
  delete dest.addon_personal_owner;
  return dest;
}


function releaseLockOwnerFd(fd) {
  if (fd == null) return;
  try {
    fs.ftruncateSync(fd, 0);
    fs.fsyncSync(fd);
  } catch (_error) {}
  try { fs.closeSync(fd); } catch (_error) {}
}

function cookieVerifiedConflictsMemberPrimary(snapshot, cookieVerifiedPrimaryUser) {
  if (!cookieVerifiedPrimaryUser || !snapshot || snapshot.organization_quota === true) return false;
  const memberUser = usageUserIdOf(snapshot) || personalOwnerOf(snapshot);
  if (!memberUser) {
    // A cookie-verified user requires a matching member identity, including
    // unlabeled and zero-balance member primaries.
    return Boolean(snapshot.primary_window || snapshot.quota_exceeded === true);
  }
  return !activityUsersMatch(cookieVerifiedPrimaryUser, memberUser);
}

function cookieVerifiedShouldDropAddOn(snapshot, cookieVerifiedPrimaryUser, desktopSessionUser) {
  if (!snapshot || !cookieVerifiedPrimaryUser || !(snapshot.tertiary_window?.limit_credits > 0)) return false;
  const addOnOwner = identityString(snapshot.addon_user_id)
    || identityString(snapshot.addon_personal_owner);
  if (addOnOwner) return !activityUsersMatch(cookieVerifiedPrimaryUser, addOnOwner);
  const implicitOwner = usageUserIdOf(snapshot) || personalOwnerOf(snapshot) || desktopSessionUser;
  if (!implicitOwner) return false;
  return !activityUsersMatch(cookieVerifiedPrimaryUser, implicitOwner);
}

function applyCookieVerifiedWindowFilter(snapshot, cookieVerifiedPrimaryUser, {
  requestCookieOwner = "",
  desktopSessionUser = "",
  cookieVerifiedOrganizationId = "",
} = {}) {
  if (!snapshot || !cookieVerifiedPrimaryUser) return snapshot;
  if (cookieVerifiedConflictsForeignOrganization(snapshot, cookieVerifiedOrganizationId)) {
    return snapshot;
  }
  if (cookieVerifiedShouldDropAddOn(snapshot, cookieVerifiedPrimaryUser, desktopSessionUser)) {
    delete snapshot.tertiary_window;
    delete snapshot.addon_user_id;
    delete snapshot.addon_personal_owner;
  }
  if (requestCookieOwner) {
    stampCookieOrganizationId(snapshot, requestCookieOwner, null, cookieVerifiedOrganizationId);
  }
  const cookieUserId = cookieVerifiedPrimaryUser.startsWith("__personal__:")
    ? cookieVerifiedPrimaryUser.slice("__personal__:".length)
    : cookieVerifiedPrimaryUser;
  if (cookieUserId) {
    const currentUser = usageUserIdOf(snapshot) || personalOwnerOf(snapshot);
    if (!currentUser || !activityUsersMatch(cookieVerifiedPrimaryUser, currentUser)) {
      snapshot.user_id = cookieUserId;
      if (personalOwnerOf(snapshot)) delete snapshot.personal_owner;
    }
  }
  return snapshot;
}

function adoptCookieVerifiedIdentityForSharedPrimary(snapshot, cookieVerifiedPrimaryUser, {
  requestCookieOwner = "",
  cookieVerifiedOrganizationId = "",
} = {}) {
  if (!snapshot || !cookieVerifiedPrimaryUser || snapshot.organization_quota !== true) return snapshot;
  if (cookieVerifiedConflictsForeignOrganization(snapshot, cookieVerifiedOrganizationId)) return snapshot;
  if (requestCookieOwner) {
    stampCookieOrganizationId(snapshot, requestCookieOwner, null, cookieVerifiedOrganizationId);
  }
  const cookieUserId = cookieVerifiedPrimaryUser.startsWith("__personal__:")
    ? cookieVerifiedPrimaryUser.slice("__personal__:".length)
    : cookieVerifiedPrimaryUser;
  if (cookieUserId) {
    snapshot.user_id = cookieUserId;
    if (personalOwnerOf(snapshot)) delete snapshot.personal_owner;
  }
  return snapshot;
}

function cookieVerifiedConflictsUnlabeledMember(snapshot, cookieVerifiedPrimaryUser, desktopSessionUser) {
  if (!cookieVerifiedPrimaryUser || !desktopSessionUser) return false;
  if (activityUsersMatch(cookieVerifiedPrimaryUser, desktopSessionUser)) return false;
  if (!snapshot || snapshot.organization_quota === true) return false;
  if (!snapshot.primary_window && snapshot.quota_exceeded !== true) return false;
  if (usageUserIdOf(snapshot) || personalOwnerOf(snapshot)) return false;
  return true;
}

function selectedAccountMayAdoptNamedSnapshot(snapshot, {
  credentialUserId = "",
  establishedSelectedUser = "",
  liveIdentity = null,
  credentialOrganizationId = "",
  desktopIdentity = null,
  requestPatOwner = "",
  requestTokenOwner = "",
  requestCookieOwner = "",
  cookieVerifiedOrganizationId = "",
  cookieVerifiedPrimaryUser = "",
} = {}) {
  const named = organizationIdOf(snapshot) || usageUserIdOf(snapshot) || personalOwnerOf(snapshot);
  if (!named) {
    // Cookie A vs desktop B: an unlabeled member quota is not adoptable.
    // A compatible unlabeled org package may still refresh.
    if (cookieVerifiedConflictsUnlabeledMember(
      snapshot,
      cookieVerifiedPrimaryUser,
      desktopIdentity?.session_user,
    )) {
      return false;
    }
    return true;
  }
  const memberPrimary = Boolean(
    snapshot?.primary_window
    && snapshot.organization_quota !== true
    && snapshot.primary_window.limit_credits > 0
  );
  const addOnOnly = Boolean(
    snapshot?.tertiary_window?.limit_credits > 0
    && !(snapshot?.primary_window?.limit_credits > 0)
  );
  const hasSelected = Boolean(
    credentialUserId
    || establishedSelectedUser
    || usageUserIdOf(liveIdentity)
    || organizationIdOf(liveIdentity)
    || credentialOrganizationId
    || desktopIdentity?.credential_organization_id
    || desktopIdentity?.session_user
    || requestPatOwner
    || requestTokenOwner
    || requestCookieOwner
  );
  if (!hasSelected) return true;
  const userMatch = Boolean(
    (credentialUserId && usageUserIdOf(snapshot)
      && activityUsersMatch(credentialUserId, usageUserIdOf(snapshot)))
    || (credentialUserId && personalOwnerOf(snapshot)
      && activityUsersMatch(credentialUserId, personalOwnerOf(snapshot)))
    || (establishedSelectedUser && usageUserIdOf(snapshot)
      && activityUsersMatch(establishedSelectedUser, usageUserIdOf(snapshot)))
    || (usageUserIdOf(liveIdentity) && usageUserIdOf(snapshot)
      && activityUsersMatch(usageUserIdOf(liveIdentity), usageUserIdOf(snapshot)))
    || (usageUserIdOf(liveIdentity) && personalOwnerOf(snapshot)
      && activityUsersMatch(usageUserIdOf(liveIdentity), personalOwnerOf(snapshot)))
    || (desktopIdentity?.session_user && usageUserIdOf(snapshot)
      && activityUsersMatch(desktopIdentity.session_user, usageUserIdOf(snapshot)))
    || (desktopIdentity?.session_user && personalOwnerOf(snapshot)
      && activityUsersMatch(desktopIdentity.session_user, personalOwnerOf(snapshot)))
    || (cookieVerifiedPrimaryUser && usageUserIdOf(snapshot)
      && activityUsersMatch(cookieVerifiedPrimaryUser, usageUserIdOf(snapshot)))
    || (cookieVerifiedPrimaryUser && personalOwnerOf(snapshot)
      && activityUsersMatch(cookieVerifiedPrimaryUser, personalOwnerOf(snapshot)))
  );
  const orgMatch = Boolean(
    (organizationIdOf(liveIdentity) && organizationIdOf(liveIdentity) === organizationIdOf(snapshot))
    || (!requestPatOwner && credentialOrganizationId && credentialOrganizationId === organizationIdOf(snapshot))
    || (!requestPatOwner && desktopIdentity?.credential_organization_id
      && desktopIdentity.credential_organization_id === organizationIdOf(snapshot))
    || (cookieVerifiedOrganizationId && cookieVerifiedOrganizationId === organizationIdOf(snapshot))
  );
  if (cookieVerifiedOrganizationId && organizationIdOf(snapshot)
    && cookieVerifiedOrganizationId !== organizationIdOf(snapshot)) {
    return false;
  }
  if (cookieVerifiedConflictsUnmatchedSharedPrimary(
    snapshot,
    cookieVerifiedPrimaryUser,
    cookieVerifiedOrganizationId,
  )) {
    return false;
  }
  // An organization match alone still authorizes only an org package primary.
  // An unnamed same-organization add-on may still refresh. A named teammate
  // add-on needs a user match, including on the standalone cookie fallback.
  // A cookie-verified user takes precedence over a conflicting desktop user
  // for a member primary.
  const snapshotMemberUser = usageUserIdOf(snapshot) || personalOwnerOf(snapshot);
  if (cookieVerifiedPrimaryUser && snapshot.organization_quota !== true && snapshotMemberUser
    && !activityUsersMatch(cookieVerifiedPrimaryUser, snapshotMemberUser)) {
    return false;
  }
  if (orgMatch && !userMatch && snapshot.organization_quota !== true && !addOnOnly) return false;
  if (addOnOnly && orgMatch) {
    const namedAddOnUser = usageUserIdOf(snapshot) || personalOwnerOf(snapshot)
      || identityString(snapshot.addon_user_id) || identityString(snapshot.addon_personal_owner);
    if (!namedAddOnUser) return true;
    return userMatch || Boolean(
      (credentialUserId && activityUsersMatch(credentialUserId, namedAddOnUser))
      || (establishedSelectedUser && activityUsersMatch(establishedSelectedUser, namedAddOnUser))
      || (usageUserIdOf(liveIdentity) && activityUsersMatch(usageUserIdOf(liveIdentity), namedAddOnUser))
      || (desktopIdentity?.session_user && activityUsersMatch(desktopIdentity.session_user, namedAddOnUser))
      || (cookieVerifiedPrimaryUser && activityUsersMatch(cookieVerifiedPrimaryUser, namedAddOnUser))
    );
  }
  return userMatch || orgMatch;
}

function preferCachedOrganizationQuota(localScan, cachedLimits, nowMs, liveLimits, desktopIdentity, credentialUserId = "", {
  requestPatOwner = "",
  requestTokenOwner = "",
  requestCookieOwner = "",
  diskCredentialsUnresolved = false,
} = {}) {
  if (!cachedLimits?.organization_quota || !(cachedLimits.primary_window?.limit_credits > 0)) return false;
  if (cookieOwnedCacheIneligibleForLive(liveLimits, cachedLimits)) return false;
  if (organizationWindowUnusable(cachedLimits, nowMs)) return false;
  if (planLabelsConflict(liveLimits?.plan_label, cachedLimits.plan_label)) {
    // A positive live result from the same owner (or an unowned-to-unowned
    // personal plan change) replaces the previous plan. An unowned live
    // snapshot must not overwrite a known organization's cache.
    if (organizationIdOf(cachedLimits) && !organizationIdOf(liveLimits)) return false;
    return Boolean(
      liveLimits?.primary_window?.limit_credits > 0
      || liveLimits?.tertiary_window?.limit_credits > 0
    );
  }
  if (organizationIdentitiesConflict(liveLimits, cachedLimits)) return false;
  if (usageUserIdsConflict(liveLimits, cachedLimits)) {
    const cacheOrg = organizationIdOf(cachedLimits);
    const liveOrg = organizationIdOf(liveLimits);
    if (!(cacheOrg && liveOrg && cacheOrg === liveOrg)) return false;
  }
  if (personalOwnersConflict(liveLimits, cachedLimits)) return false;
  if (credentialUserId && usageUserIdOf(cachedLimits) && usageUserIdOf(cachedLimits) !== credentialUserId) {
    // A shared organization package may still be adopted when the live
    // response verifies the same organization; member add-ons are filtered later.
    const cacheOrg = organizationIdOf(cachedLimits);
    const liveOrg = organizationIdOf(liveLimits);
    if (!(cacheOrg && liveOrg && cacheOrg === liveOrg)) return false;
  }
  {
    const cacheOrg = organizationIdOf(cachedLimits);
    const selectedOrgEvidence = organizationIdOf(liveLimits)
      || desktopIdentity?.credential_organization_id
      || "";
    const selectedUser = usageUserIdOf(liveLimits) || credentialUserId;
    const cacheNamedOwner = cacheOrg || usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits);
    const userMatch = Boolean(selectedUser && (
      (usageUserIdOf(cachedLimits) && activityUsersMatch(selectedUser, usageUserIdOf(cachedLimits)))
      || (personalOwnerOf(cachedLimits) && activityUsersMatch(selectedUser, personalOwnerOf(cachedLimits)))
    ));
    const orgMatch = Boolean(cacheOrg && selectedOrgEvidence && cacheOrg === selectedOrgEvidence);
    // A live 0/0 that only names user A must not inherit a cache that only names org B.
    if (cacheNamedOwner && (selectedUser || selectedOrgEvidence) && !userMatch && !orgMatch) return false;
  }
  if (identityString(cachedLimits?.pat_owner) && identityString(liveLimits?.pat_owner)
    && cachedLimits.pat_owner !== liveLimits.pat_owner) return false;
  if (identityString(cachedLimits?.token_owner) && identityString(liveLimits?.token_owner)
    && cachedLimits.token_owner !== liveLimits.token_owner) {
    const stableOrgMatch = Boolean(organizationIdOf(liveLimits)
      && organizationIdOf(liveLimits) === organizationIdOf(cachedLimits));
    const livePersonal = identityString(liveLimits?.personal_owner);
    const stablePersonalMatch = Boolean(
      livePersonal
      && livePersonal === identityString(cachedLimits?.personal_owner)
      && livePersonal.startsWith("__personal__:"),
    );
    if (!stableOrgMatch && !stablePersonalMatch) return false;
  }
  if ((identityString(cachedLimits?.pat_owner) && identityString(liveLimits?.token_owner))
    || (identityString(cachedLimits?.token_owner) && identityString(liveLimits?.pat_owner))) {
    return false;
  }
  if (identityString(cachedLimits?.pat_owner) && !identityString(liveLimits?.pat_owner)
    && identityString(liveLimits?.token_owner)) return false;
  if (identityString(cachedLimits?.token_owner) && !identityString(liveLimits?.token_owner)
    && identityString(liveLimits?.pat_owner)) return false;
  if (unownedCacheIneligibleForKnownOwner(liveLimits, cachedLimits)) return false;
  if (identityString(liveLimits?.pat_owner)
    && !organizationIdOf(liveLimits)
    && organizationIdOf(cachedLimits)
    && cachedLimits.pat_owner !== liveLimits.pat_owner
    && organizationIdOf(cachedLimits) !== desktopIdentity?.credential_organization_id) {
    return false;
  }
  if (identityString(liveLimits?.pat_owner)
    && !patSnapshotEligibleForCurrentDisk(cachedLimits, desktopIdentity)) {
    return false;
  }
  if (identityString(liveLimits?.pat_owner)
    && !usageUserIdOf(liveLimits)
    && (usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits)
      || (!organizationIdOf(liveLimits) && organizationIdOf(cachedLimits)))
    && identityString(cachedLimits?.pat_owner) !== liveLimits.pat_owner
    && !(organizationIdOf(cachedLimits)
      && organizationIdOf(cachedLimits) === desktopIdentity?.credential_organization_id
      && !usageUserIdOf(cachedLimits) && !personalOwnerOf(cachedLimits))
    && !(credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits)))) {
    return false;
  }
  if (identityString(liveLimits?.token_owner)
    && !usageUserIdOf(liveLimits)
    && (usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits)
      || (!organizationIdOf(liveLimits) && organizationIdOf(cachedLimits)))
    && identityString(cachedLimits?.token_owner) !== liveLimits.token_owner
    && !(organizationIdOf(cachedLimits)
      && organizationIdOf(cachedLimits) === desktopIdentity?.credential_organization_id
      && !usageUserIdOf(cachedLimits) && !personalOwnerOf(cachedLimits))
    && !(credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits)))) {
    return false;
  }
  const log = localScan?.limits;
  // Compare the log primary using its own observation, not a later add-on line.
  const logPrimaryObs = windowObservedAtMs(log?.primary_window, null);
  const cachedPrimaryObs = cacheWindowObservedAtMs(cachedLimits.primary_window, cachedLimits);
  // A newer log may replace the cache only when it is unexpired and compatible.
  if (log?.organization_quota && log.primary_window?.limit_credits > 0
    && !organizationWindowUnusable(
      log,
      nowMs,
      windowObservedAtMs(log.primary_window, localScan.fileObservedAtMs ?? log._fileObservedAtMs),
    )
    && !unidentifiedLogConflictsWithKnownMismatch(liveLimits, cachedLimits, log)
    && !unidentifiedLogConflictsWithDesktopMismatch(liveLimits, desktopIdentity, log, cachedLimits)
    && !planLabelsConflict(log.plan_label, cachedLimits.plan_label)
    && !planLabelsConflict(log.plan_label, liveLimits?.plan_label)
    && !organizationIdentitiesConflict(log, cachedLimits)
    && !organizationIdentitiesConflict(log, liveLimits)
    && !usageUserIdsConflict(log, cachedLimits)
    && !usageUserIdsConflict(log, liveLimits)
    && !(credentialUserId && usageUserIdOf(log) && usageUserIdOf(log) !== credentialUserId)
    && !(usageUserIdOf(log) && !(
      (credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(log)))
      || (usageUserIdOf(liveLimits) && activityUsersMatch(usageUserIdOf(liveLimits), usageUserIdOf(log)))
    ))
    && !(usageUserIdOf(cachedLimits) && !usageUserIdOf(log)
      && desktopIdentity?.session_user
      && !activityUsersMatch(desktopIdentity.session_user, usageUserIdOf(cachedLimits)))
    && Number.isFinite(logPrimaryObs)
    && (!Number.isFinite(cachedPrimaryObs) || logPrimaryObs > cachedPrimaryObs)
    && selectedAccountMayAdoptNamedSnapshot(log, {
      credentialUserId,
      liveIdentity: liveLimits,
      desktopIdentity,
      requestPatOwner,
      requestTokenOwner,
      requestCookieOwner,
      cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdFromCache(
        requestCookieOwner,
        cachedLimits,
      ),
      cookieVerifiedPrimaryUser: requestCookieOwner
        && requestCookieOwner === identityString(cachedLimits?.cookie_owner)
        ? (usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits))
        : "",
    })
    && canAdoptOrganizationLog(liveLimits, cachedLimits, localScan, nowMs, desktopIdentity, {
      requestPatOwner,
      requestTokenOwner,
      credentialUserId,
      diskCredentialsUnresolved,
    })) {
    return false;
  }
  return true;
}

function logHasUsableWindow(limits) {
  return Boolean(
    limits?.primary_window?.limit_credits > 0
    || limits?.secondary_window?.limit_credits > 0
    || limits?.tertiary_window?.limit_credits > 0,
  );
}

function logObservationMs(localScan) {
  if (Number.isFinite(localScan?.lineObservedAtMs)) return localScan.lineObservedAtMs;
  if (Number.isFinite(localScan?.fileObservedAtMs)) return localScan.fileObservedAtMs;
  return NaN;
}

function logQuotaObservationMs(localScan) {
  // Only a quota line or window stamp on the retained primary may order it
  // against a verified activity owner. Untimestamped primaries stay unordered.
  const primaryMs = Date.parse(localScan?.limits?.primary_window?.observed_at || "");
  if (Number.isFinite(primaryMs) && primaryMs > 0) return primaryMs;
  if (Number.isFinite(localScan?.lineObservedAtMs) && localScan.lineObservedAtMs > 0) {
    const primaryFileMs = localScan?.limits?.primary_window?._fileObservedAtMs ?? localScan?.fileObservedAtMs;
    if (Number.isFinite(primaryFileMs) && Number.isFinite(localScan.fileObservedAtMs)
      && primaryFileMs !== localScan.fileObservedAtMs) {
      return NaN;
    }
    return localScan.lineObservedAtMs;
  }
  return NaN;
}

function exclusiveLockFlag() {
  const flag = fs.constants.O_EXLOCK;
  return Number.isInteger(flag) ? flag : 0;
}

function takeoverRenameIsDestinationCollision(error, tokenDir) {
  if (!error) return false;
  if (error.code === "EEXIST" || error.code === "ENOTEMPTY") return true;
  // Windows reports EPERM when rename() targets a nonempty directory.
  if (error.code !== "EPERM") return false;
  try {
    return fs.statSync(tokenDir).isDirectory();
  } catch (_error) {
    return false;
  }
}

const heldLockFds = new Map();
function rememberHeldLockFd(filePath, fd) {
  if (fd == null || !filePath) return;
  heldLockFds.set(filePath, fd);
}

function closeHeldLockFd(filePath) {
  if (!filePath || !heldLockFds.has(filePath)) return;
  const fd = heldLockFds.get(filePath);
  heldLockFds.delete(filePath);
  releaseLockOwnerFd(fd);
}

// When O_EXLOCK is available (macOS/BSD), a held descriptor is released by
// the kernel on process exit. Acquiring that lock means the writer is gone,
// even if a later process reused its PID.
function fileLockHeldByLivingProcess(filePath) {
  const exclusive = exclusiveLockFlag();
  if (!exclusive) return null;
  let fd = null;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | exclusive,
    );
    return false;
  } catch (error) {
    if (error && (error.code === "EAGAIN" || error.code === "EWOULDBLOCK" || error.code === "EACCES")) {
      return true;
    }
    return null;
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch (_error) {}
  }
}

function readProcessStarttime(pid = process.pid) {
  const start = readOsProcessStarttime(pid);
  if (start) return start;
  if (Number(pid) === process.pid && cachedProcessStarttime) return cachedProcessStarttime;
  return "";
}

let cachedProcessStarttime = null;
function currentProcessStarttime() {
  if (cachedProcessStarttime) return cachedProcessStarttime;
  const start = readProcessStarttime(process.pid) || "";
  // Do not invent a process-local token: a later successful ps reading for
  // the same writer would not match it and could look like PID reuse.
  if (start) cachedProcessStarttime = start;
  return start;
}

function writeLockOwner(fd) {
  const start = currentProcessStarttime();
  const payload = Buffer.from(start ? `${process.pid} ${start}\n` : `${process.pid}\n`);
  const written = fs.writeSync(fd, payload, 0, payload.length, 0);
  if (written < payload.length) throw new Error("short lock owner write");
  fs.fsyncSync(fd);
}

function publishingDirPath(lockPath) {
  return `${lockPath}.publishing`;
}

function publishingOwnerPath(lockPath) {
  return path.join(publishingDirPath(lockPath), "owner");
}


// Windows 64-bit file indexes (dev/ino) can exceed Number.MAX_SAFE_INTEGER;
// default numeric stat rounds them, so two distinct lock files can collapse
// onto one identity. Every lock identity check, diag and path token uses
// bigint stat and exact decimal strings instead.
function qoderStatDev(st) {
  return st && typeof st.dev === "bigint" ? st.dev.toString() : String(st && st.dev);
}
function qoderStatIno(st) {
  return st && typeof st.ino === "bigint" ? st.ino.toString() : String(st && st.ino);
}
function qoderSameInode(a, b) {
  if (!a || !b) return false;
  const exact = (value) => typeof value === "bigint" ||
    (typeof value === "string" && /^-?\d+$/.test(value)) ||
    Number.isSafeInteger(value);
  return [a.dev, a.ino, b.dev, b.ino].every(exact) &&
    qoderStatDev(a) === qoderStatDev(b) && qoderStatIno(a) === qoderStatIno(b);
}

// Coordination path names must remain compatible with older processes sharing
// the same cache. These keys are not identity checks; comparisons above use
// exact stat values. Rounded coordination keys may serialize extra contenders.
function qoderLockCoordinationKey(st) {
  return `${Number(st.dev)}-${Number(st.ino)}`;
}
function qoderStatMtimeMs(st) {
  return st ? Number(st.mtimeMs) : NaN;
}
function qoderStatAgeMs(st) {
  const ms = qoderStatMtimeMs(st);
  return Number.isFinite(ms) ? Date.now() - ms : null;
}

let lastStaleLockRetireReason = "";
function lastStaleLockRetireDiagnostic() {
  return lastStaleLockRetireReason || "";
}
function staleLockDiagJson(extra) {
  try {
    return JSON.stringify(extra, (_key, value) => (
      typeof value === "bigint" ? value.toString() : value
    ));
  } catch (_error) {
    return String(extra);
  }
}
function staleLockRetireFail(reason, extra) {
  lastStaleLockRetireReason = extra === undefined ? reason : `${reason} ${staleLockDiagJson(extra)}`;
  return false;
}
function staleLockClaimFail(reason, extra) {
  lastStaleLockRetireReason = extra === undefined ? `claim:${reason}` : `claim:${reason} ${staleLockDiagJson(extra)}`;
  return null;
}
function listLockSiblings(lockPath) {
  try {
    const dir = path.dirname(lockPath);
    return fs.readdirSync(dir).map((name) => {
      const child = path.join(dir, name);
      try {
        const st = fs.statSync(child, { bigint: true });
        return {
          name,
          isDir: st.isDirectory(),
          dev: qoderStatDev(st),
          ino: qoderStatIno(st),
          size: st.isDirectory() ? null : Number(st.size),
          mtimeAgeMs: qoderStatAgeMs(st),
        };
      } catch (error) {
        return { name, error: error.code || error.message };
      }
    });
  } catch (error) {
    return { error: error.code || error.message };
  }
}
function publishingDirDiag(lockPath) {
  const dir = publishingDirPath(lockPath);
  try {
    return fs.readdirSync(dir).map((name) => {
      const child = path.join(dir, name);
      const info = { name };
      try { info.size = Number(fs.statSync(child, { bigint: true }).size); } catch (_error) {}
      if (name === "owner" || name.startsWith("owner-")) {
        try { info.alive = fileOwnerAlive(child); } catch (_error) {}
        try { info.text = fs.readFileSync(child, "utf8").slice(0, 80); } catch (_error) {}
      }
      return info;
    });
  } catch (error) {
    return { error: error.code || error.message };
  }
}

function exclusivePublishInProgress(lockPath) {
  const dir = publishingDirPath(lockPath);
  let dirStat = null;
  try {
    dirStat = fs.statSync(dir, { bigint: true });
    if (!dirStat.isDirectory()) return false;
  } catch (_error) {
    return false;
  }
  let hasOwnerFile = false;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === "owner" || name.startsWith("owner-")) {
        hasOwnerFile = true;
        if (fileOwnerAlive(path.join(dir, name))) return true;
      }
    }
  } catch (_error) {}
  // A leftover dir whose owner records are already dead must not block
  // recovery for 10s. The mtime grace only covers the synchronous window
  // after mkdir and before the owner file exists.
  if (hasOwnerFile) return false;
  try {
    if (fs.readdirSync(dir).length === 0) {
      fs.rmdirSync(dir);
      return false;
    }
  } catch (_error) {}
  return Number.isFinite(qoderStatMtimeMs(dirStat)) && Date.now() - qoderStatMtimeMs(dirStat) <= 10_000;
}

function retireStalePublishingDir(lockPath) {
  if (exclusivePublishInProgress(lockPath)) return false;
  const dir = publishingDirPath(lockPath);
  const ownerPath = publishingOwnerPath(lockPath);
  let dirStat = null;
  let ownerStat = null;
  try {
    dirStat = fs.statSync(dir, { bigint: true });
    if (!dirStat.isDirectory()) return false;
  } catch (_error) {
    return false;
  }
  try { ownerStat = fs.statSync(ownerPath, { bigint: true }); } catch (_error) {}
  if (fileOwnerAlive(ownerPath)) return false;
  if (Number.isFinite(qoderStatMtimeMs(dirStat)) && Date.now() - qoderStatMtimeMs(dirStat) <= 10_000) return false;
  if (ownerStat && Number.isFinite(qoderStatMtimeMs(ownerStat)) && Date.now() - qoderStatMtimeMs(ownerStat) <= 10_000) {
    return false;
  }
  try {
    const currentDir = fs.statSync(dir, { bigint: true });
    if (!qoderSameInode(currentDir, dirStat)) return false;
  } catch (_error) {
    return false;
  }
  if (ownerStat) {
    try {
      const currentOwner = fs.statSync(ownerPath, { bigint: true });
      if (!qoderSameInode(currentOwner, ownerStat)) return false;
    } catch (_error) {
      ownerStat = null;
    }
    if (fileOwnerAlive(ownerPath)) return false;
  } else {
    try {
      fs.statSync(ownerPath, { bigint: true });
      return false;
    } catch (_error) {}
  }
  if (ownerStat) unlinkPathIfSameInode(ownerPath, ownerStat);
  try {
    const currentDir = fs.statSync(dir, { bigint: true });
    if (!qoderSameInode(currentDir, dirStat)) return false;
    for (const name of fs.readdirSync(dir)) {
      if (name === "owner" || !name.startsWith("owner-")) continue;
      const child = path.join(dir, name);
      if (fileOwnerAlive(child)) return false;
      let childStat = null;
      try { childStat = fs.statSync(child, { bigint: true }); } catch (_error) { continue; }
      if (Number.isFinite(qoderStatMtimeMs(childStat)) && Date.now() - qoderStatMtimeMs(childStat) <= 10_000) {
        return false;
      }
      unlinkPathIfSameInode(child, childStat);
    }
    if (fs.readdirSync(dir).length) return false;
    fs.rmdirSync(dir);
    return true;
  } catch (_error) {
    return false;
  }
}

function retireStalePublishingDirsForLock(lockPath) {
  retireStalePublishingDir(lockPath);
  const dir = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.retiring-`;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith(".publishing")) continue;
      const claimPath = path.join(dir, name.slice(0, -".publishing".length));
      retireStalePublishingDir(claimPath);
    }
  } catch (_error) {}
}

function beginExclusivePublish(lockPath) {
  const dir = publishingDirPath(lockPath);
  try {
    fs.mkdirSync(dir);
  } catch (error) {
    if (error && error.code === "EEXIST") {
      const exists = new Error("lock publish in progress");
      exists.code = "EEXIST";
      throw exists;
    }
    throw error;
  }
  const uniquePath = path.join(dir, `owner-${process.pid}-${process.hrtime.bigint()}`);
  const ownerPath = publishingOwnerPath(lockPath);
  let ownerFd = null;
  let uniqueStat = null;
  try {
    ownerFd = fs.openSync(
      uniquePath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      0o600,
    );
    writeLockOwner(ownerFd);
    uniqueStat = fs.fstatSync(ownerFd, { bigint: true });
  } catch (error) {
    releaseLockOwnerFd(ownerFd);
    try { fs.unlinkSync(uniquePath); } catch (_error) {}
    try { fs.rmdirSync(dir); } catch (_error) {}
    throw error;
  }
  let publishedPath = uniquePath;
  let publishedStat = uniqueStat;
  try {
    fs.linkSync(uniquePath, ownerPath);
  } catch (error) {
    if (error && ["EOPNOTSUPP", "ENOSYS", "ENOTSUP", "EPERM"].includes(error.code)) {
      return {
        dir,
        uniquePath,
        uniqueStat,
        publishedPath: uniquePath,
        publishedStat: uniqueStat,
        ownerFd,
      };
    }
    releaseLockOwnerFd(ownerFd);
    try { fs.unlinkSync(uniquePath); } catch (_error) {}
    try { fs.rmdirSync(dir); } catch (_error) {}
    throw error;
  }
  // The hard link shares the inode already captured by fstatSync. Do not
  // re-stat ownerPath: a transient EPERM there must not be treated as an
  // unsupported link or leave the owner link behind. Keep the owner
  // descriptor open so cleanup can blank a marker that unlink failed to
  // remove.
  return {
    dir,
    uniquePath,
    uniqueStat,
    publishedPath: ownerPath,
    publishedStat: uniqueStat,
    ownerFd,
  };
}

function endExclusivePublish(lockPath, publication) {
  // Close the owner descriptor before removing the staging directory.
  // Windows cannot delete a pathname this process still has open, and a
  // leftover publishing dir younger than 10s blocks stale-lock recovery.
  // Remove the exclusive dir by name after close: inode-checked unlinks can
  // disagree with later stat results on Windows and leave the dir in place.
  // Retry EBUSY/EPERM/ENOTEMPTY: Windows often reports the dir as busy for a
  // short time after the last handle is closed.
  if (publication?.ownerFd != null) {
    // Blank the owner record before close. If Windows still cannot remove
    // the staging path, a leftover live-PID file would look in-progress to
    // later recovery in this same process.
    try {
      fs.ftruncateSync(publication.ownerFd, 0);
      fs.fsyncSync(publication.ownerFd);
    } catch (_error) {}
    try { fs.closeSync(publication.ownerFd); } catch (_error) {}
  }
  // Unlink staging names without an inode check. After close, Windows can
  // remove them; a stale inode comparison would leave a live-PID owner file
  // that blocks recovery.
  for (const stagingPath of [publication?.publishedPath, publication?.uniquePath]) {
    if (!stagingPath) continue;
    try { fs.unlinkSync(stagingPath); } catch (_error) {}
  }
  const dir = publication?.dir || publishingDirPath(lockPath);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  } catch (_error) {}
}

function lockStillAbandoned(fd, lockPath, st) {
  if (exclusivePublishInProgress(lockPath)) {
    lastStaleLockRetireReason = `lockStillAbandoned:exclusivePublishInProgress ${staleLockDiagJson({
      lockPath,
      publishing: publishingDirDiag(lockPath),
    })}`;
    return false;
  }
  let current;
  try {
    current = fs.fstatSync(fd, { bigint: true });
  } catch (error) {
    lastStaleLockRetireReason = `lockStillAbandoned:fstat ${staleLockDiagJson({
      code: error && error.code,
      message: error && error.message,
    })}`;
    return false;
  }
  if (st && (!qoderSameInode(current, st))) {
    lastStaleLockRetireReason = `lockStillAbandoned:inode-changed ${staleLockDiagJson({
      expectedDev: qoderStatDev(st),
      expectedIno: qoderStatIno(st),
      currentDev: qoderStatDev(current),
      currentIno: qoderStatIno(current),
    })}`;
    return false;
  }
  if (!Number.isFinite(qoderStatMtimeMs(current)) || Date.now() - qoderStatMtimeMs(current) <= 10_000) {
    lastStaleLockRetireReason = `lockStillAbandoned:mtime-fresh ${staleLockDiagJson({
      mtimeMs: qoderStatMtimeMs(current),
      ageMs: qoderStatAgeMs(current),
    })}`;
    return false;
  }
  if (fileOwnerAlive(lockPath)) {
    lastStaleLockRetireReason = `lockStillAbandoned:owner-alive ${staleLockDiagJson({ lockPath })}`;
    return false;
  }
  return true;
}

function acquireExclusiveLockFile(lockPath) {
  const tmpPath = `${lockPath}.owner-${process.pid}-${process.hrtime.bigint()}`;
  let fd = null;
  try {
    const exclusive = exclusiveLockFlag();
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | exclusive
      | (exclusive ? fs.constants.O_NONBLOCK : 0);
    fd = fs.openSync(tmpPath, flags, 0o600);
    writeLockOwner(fd);
    try {
      fs.linkSync(tmpPath, lockPath);
    } catch (error) {
      if (!error || !["EOPNOTSUPP", "ENOSYS", "ENOTSUP", "EPERM"].includes(error.code)) throw error;
      // Filesystems without hard links cannot publish via link(2). Fall
      // back to an exclusive create of the stable lock path. Write the
      // owner before returning, and drop the path if initialization
      // fails or the pathname no longer names this descriptor.
      try { fs.closeSync(fd); } catch (_error) {}
      fd = null;
      try { fs.unlinkSync(tmpPath); } catch (_error) {}
      // Serialize publication with stale retirement: advertise a live
      // owner in an exclusive publishing directory before the stable
      // path exists, so recovery will not unlink this inode mid-write.
      const publication = beginExclusivePublish(lockPath);
      try {
        fd = fs.openSync(lockPath, flags, 0o600);
        try {
          writeLockOwner(fd);
          const fdStat = fs.fstatSync(fd, { bigint: true });
          const pathStat = fs.lstatSync(lockPath, { bigint: true });
          if (!qoderSameInode(fdStat, pathStat)) {
            const mismatch = new Error("exclusive lock inode mismatch");
            mismatch.code = "EEXIST";
            throw mismatch;
          }
          return fd;
        } catch (publishError) {
          const failedFd = fd;
          fd = null;
          try {
            const rst = fs.fstatSync(failedFd, { bigint: true });
            unlinkPathIfSameInode(lockPath, rst, failedFd);
          } catch (_error) {
            try { fs.closeSync(failedFd); } catch (_error2) {}
          }
          throw publishError;
        }
      } finally {
        endExclusivePublish(lockPath, publication);
      }
    }
    try { fs.unlinkSync(tmpPath); } catch (_error) {}
    return fd;
  } catch (error) {
    if (fd != null) {
      try { fs.closeSync(fd); } catch (_error) {}
    }
    try { fs.unlinkSync(tmpPath); } catch (_error) {}
    throw error;
  }
}

function fileOwnerAliveFromRecord(text) {
  const trimmed = String(text || "").trim();
  const space = trimmed.indexOf(" ");
  const pid = Number.parseInt(space < 0 ? trimmed : trimmed.slice(0, space), 10);
  const starttime = space < 0 ? "" : trimmed.slice(space + 1).trim();
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (!(error && error.code === "EPERM")) return false;
    // EPERM means a process exists at this PID, but it may be a reused
    // identity we cannot signal. Still compare start times when visible.
  }
  if (processStateIsDead(readProcessState(pid))) return false;
  if (starttime) {
    const currentStart = readProcessStarttime(pid);
    if (currentStart && currentStart !== starttime) return false;
    if (!currentStart) {
      // The process exists; a start-time I/O failure is not proof that the
      // owner has been recycled. Leave the claim alone.
      return true;
    }
  }
  return true;
}

function fileOwnerAlive(filePath) {
  const held = fileLockHeldByLivingProcess(filePath);
  if (held === false) return false;
  if (held === true) return true;
  try {
    return fileOwnerAliveFromRecord(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    // EPERM, EACCES, and other I/O failures are unknown ownership.
    return true;
  }
}

function claimStaleLockInode(lockPath, rst) {
  // The claim is a distinct inode, published with its owner record already
  // present. Takeover renames an abandoned claim aside rather than unlinking
  // a pathname another waiter may have just acquired.
  const claimPath = `${lockPath}.retiring-${qoderLockCoordinationKey(rst)}`;
  const publish = () => {
    const fd = acquireExclusiveLockFile(claimPath);
    let st = null;
    try {
      try { st = fs.fstatSync(fd, { bigint: true }); } catch (_error) {
        try { st = fs.statSync(claimPath, { bigint: true }); } catch (_error2) {}
      }
      if (st) {
        rememberHeldLockFd(claimPath, fd);
        return { path: claimPath, dev: qoderStatDev(st), ino: qoderStatIno(st) };
      }
      releaseOwnedLockPath(claimPath, fd, st);
      return staleLockClaimFail("publish-no-stat", { claimPath });
    } catch (error) {
      releaseLockOwnerFd(fd);
      throw error;
    } finally {
      if (!st) {
        releaseLockOwnerFd(fd);
      }
    }
  };
  try {
    return publish();
  } catch (error) {
    if (!error || error.code !== "EEXIST") {
      return staleLockClaimFail("publish-error", {
        code: error && error.code,
        message: error && error.message,
        claimPath,
        siblings: listLockSiblings(lockPath),
      });
    }
    retireStalePublishingDir(claimPath);
    if (exclusivePublishInProgress(claimPath)) {
      return staleLockClaimFail("exclusive-after-exist", {
        claimPath,
        publishing: publishingDirDiag(claimPath),
        siblings: listLockSiblings(lockPath),
      });
    }
    try {
      return publish();
    } catch (retryError) {
      if (!retryError || retryError.code !== "EEXIST") {
        return staleLockClaimFail("retry-error", {
          code: retryError && retryError.code,
          message: retryError && retryError.message,
          claimPath,
          siblings: listLockSiblings(lockPath),
        });
      }
    }
    if (exclusivePublishInProgress(claimPath)) {
      return staleLockClaimFail("exclusive-after-retry", {
        claimPath,
        publishing: publishingDirDiag(claimPath),
        siblings: listLockSiblings(lockPath),
      });
    }
    let inspectFd = null;
    try {
      inspectFd = fs.openSync(claimPath, "r");
    } catch (error) {
      return staleLockClaimFail("open-claim-failed", {
        code: error && error.code,
        message: error && error.message,
        claimPath,
        siblings: listLockSiblings(lockPath),
      });
    }
    try {
      const existing = fs.fstatSync(inspectFd, { bigint: true });
      if (!Number.isFinite(qoderStatMtimeMs(existing)) || Date.now() - qoderStatMtimeMs(existing) <= 10_000) {
        return staleLockClaimFail("claim-mtime-fresh", {
          claimPath,
          dev: qoderStatDev(existing),
          ino: qoderStatIno(existing),
          mtimeMs: qoderStatMtimeMs(existing),
          ageMs: qoderStatAgeMs(existing),
        });
      }
      let ownerText = "";
      try {
        const buf = Buffer.alloc(256);
        const n = fs.readSync(inspectFd, buf, 0, buf.length, 0);
        ownerText = buf.slice(0, Math.max(0, n)).toString("utf8");
      } catch (_error) {
        // An I/O failure is not an empty/dead owner record.
        return staleLockClaimFail("read-owner-failed", { claimPath });
      }
      if (fileOwnerAlive(claimPath) || fileOwnerAliveFromRecord(ownerText)) {
        return staleLockClaimFail("claim-owner-alive", {
          claimPath,
          ownerText: String(ownerText).slice(0, 80),
          alivePath: fileOwnerAlive(claimPath),
          aliveRecord: fileOwnerAliveFromRecord(ownerText),
        });
      }
      if (exclusivePublishInProgress(claimPath)) {
        return staleLockClaimFail("exclusive-before-occupy", {
          claimPath,
          publishing: publishingDirDiag(claimPath),
          siblings: listLockSiblings(lockPath),
        });
      }
      // mkdir is exclusive. Only the waiter that occupies this token may
      // unlink the abandoned claim pathname, so a later unlink cannot
      // remove another waiter's newly published claim.
      const tokenDir = `${claimPath}.takeover-${qoderLockCoordinationKey(existing)}`;
      const occupy = () => {
        const tmpDir = `${tokenDir}.tmp-${process.pid}-${process.hrtime.bigint()}`;
        fs.mkdirSync(tmpDir);
        const start = currentProcessStarttime();
        const ownerName = `owner-${process.pid}-${filenameSafeLockIdentity(start || 0)}-${process.hrtime.bigint()}`;
        const tmpOwnerPath = path.join(tmpDir, ownerName);
        let ownerFd = null;
        try {
          const exclusive = exclusiveLockFlag();
          const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL
            | exclusive
            | (exclusive ? fs.constants.O_NONBLOCK : 0);
          ownerFd = fs.openSync(tmpOwnerPath, flags, 0o600);
          writeLockOwner(ownerFd);
          const ownerStat = fs.fstatSync(ownerFd, { bigint: true });
          // Windows cannot rename a directory while this process still has a
          // file open inside it (EPERM). Close first, then reopen after the
          // token directory is published. Do not truncate via
          // releaseLockOwnerFd: the owner record must remain intact.
          try { fs.fsyncSync(ownerFd); } catch (_error) {}
          try { fs.closeSync(ownerFd); } catch (_error) {}
          ownerFd = null;
          fs.renameSync(tmpDir, tokenDir);
          const ownerPath = path.join(tokenDir, ownerName);
          ownerFd = fs.openSync(ownerPath, "r+");
          rememberHeldLockFd(ownerPath, ownerFd);
          return {
            ownerName,
            ownerPath,
            ownerStat,
          };
        } catch (error) {
          if (ownerFd != null) {
            releaseLockOwnerFd(ownerFd);
            ownerFd = null;
          }
          try { fs.unlinkSync(tmpOwnerPath); } catch (_error) {}
          try { fs.rmdirSync(tmpDir); } catch (_error) {}
          throw error;
        }
      };
      let publishedTakeover = null;
      try {
        publishedTakeover = occupy();
      } catch (error) {
        if (!takeoverRenameIsDestinationCollision(error, tokenDir)) {
          return staleLockClaimFail("occupy-not-collision", {
            code: error && error.code,
            message: error && error.message,
            tokenDir,
            siblings: listLockSiblings(lockPath),
          });
        }
        try {
          const liveOwnerPath = takeoverOwnerPath(tokenDir);
          if (liveOwnerPath && fileOwnerAlive(liveOwnerPath)) {
            return staleLockClaimFail("leftover-live-owner", { liveOwnerPath, tokenDir });
          }
          const tokenStat = fs.statSync(tokenDir, { bigint: true });
          // Ignore mtime when no live owner is present. Leftover residue is
          // only owner.stale-* files, and Windows may not honor utimes() on
          // directories, so a 10s grace would block recovery permanently.
          if (liveOwnerPath && (
            !Number.isFinite(qoderStatMtimeMs(tokenStat)) || Date.now() - qoderStatMtimeMs(tokenStat) <= 10_000
          )) {
            return staleLockClaimFail("leftover-mtime-fresh", {
              liveOwnerPath,
              tokenDir,
              mtimeMs: qoderStatMtimeMs(tokenStat),
              ageMs: qoderStatAgeMs(tokenStat),
            });
          }
          // Never rename the live token pathname aside: that can vacate a
          // replacement published after the first stat. Remove only the
          // inspected owner inode, then rmdir if this is still the same
          // empty directory. A live replacement is nonempty or a new inode,
          // so rmdir fails and leaves it in place.
          const ownerPath = takeoverOwnerPath(tokenDir);
          try {
            const ownerStat = fs.statSync(ownerPath, { bigint: true });
            if (fileOwnerAlive(ownerPath)) {
              return staleLockClaimFail("leftover-owner-alive-on-retire", { ownerPath, tokenDir });
            }
            retireFileIfSameInode(ownerPath, ownerStat, path.dirname(tokenDir), tokenStat);
          } catch (_error) {}
          try {
            const current = fs.statSync(tokenDir, { bigint: true });
            if (!qoderSameInode(current, tokenStat)) {
              return staleLockClaimFail("leftover-inode-changed", {
                tokenDir,
                expectedDev: qoderStatDev(tokenStat),
                expectedIno: qoderStatIno(tokenStat),
                currentDev: qoderStatDev(current),
                currentIno: qoderStatIno(current),
              });
            }
            removeStaleTakeoverResidues(tokenDir);
            try {
              fs.rmdirSync(tokenDir);
            } catch (_error) {
              const still = fs.statSync(tokenDir, { bigint: true });
              if (!qoderSameInode(still, tokenStat)) {
                return staleLockClaimFail("leftover-inode-changed-after-rmdir", {
                  tokenDir,
                  expectedDev: qoderStatDev(tokenStat),
                  expectedIno: qoderStatIno(tokenStat),
                  currentDev: qoderStatDev(still),
                  currentIno: qoderStatIno(still),
                });
              }
              const liveOwner = takeoverOwnerPath(tokenDir);
              if (liveOwner && fileOwnerAlive(liveOwner)) {
                return staleLockClaimFail("leftover-live-owner-after-rmdir", { liveOwner, tokenDir });
              }
              fs.rmSync(tokenDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
            }
          } catch (error) {
            return staleLockClaimFail("leftover-cleanup-error", {
              code: error && error.code,
              message: error && error.message,
              tokenDir,
              siblings: listLockSiblings(lockPath),
            });
          }
          publishedTakeover = occupy();
        } catch (error) {
          return staleLockClaimFail("leftover-reoccupy-error", {
            code: error && error.code,
            message: error && error.message,
            tokenDir,
            siblings: listLockSiblings(lockPath),
          });
        }
      }
      let occupied = null;
      let occupiedOwner = publishedTakeover?.ownerStat || null;
      let occupiedOwnerPath = publishedTakeover?.ownerPath || null;
      try {
        try { occupied = fs.statSync(tokenDir, { bigint: true }); } catch (_error) {}
        if (!occupiedOwnerPath) occupiedOwnerPath = takeoverOwnerPath(tokenDir);
        if (!occupiedOwner && occupiedOwnerPath) {
          try { occupiedOwner = fs.statSync(occupiedOwnerPath, { bigint: true }); } catch (_error) {}
        }
        try {
          if (exclusivePublishInProgress(claimPath)) {
            return staleLockClaimFail("exclusive-after-occupy", {
              claimPath,
              publishing: publishingDirDiag(claimPath),
              siblings: listLockSiblings(lockPath),
            });
          }
          if (fileOwnerAlive(claimPath)) {
            return staleLockClaimFail("claim-alive-after-occupy", { claimPath });
          }
          const inspectToClose = inspectFd;
          inspectFd = null;
          unlinkPathIfSameInode(claimPath, existing, inspectToClose);
          return publish();
        } catch (error) {
          return staleLockClaimFail("unlink-or-republish-error", {
            code: error && error.code,
            message: error && error.message,
            claimPath,
            siblings: listLockSiblings(lockPath),
          });
        }
      } finally {
        if (publishedTakeover) {
          const ownerPath = occupiedOwnerPath || publishedTakeover.ownerPath;
          const ownerStat = occupiedOwner || publishedTakeover.ownerStat;
          closeHeldLockFd(ownerPath);
          try {
            const current = fs.statSync(tokenDir, { bigint: true });
            if (!occupied || (qoderSameInode(current, occupied))) {
              retireFileIfSameInode(ownerPath, ownerStat, path.dirname(tokenDir), occupied || current);
              removeStaleTakeoverResidues(tokenDir);
              try { fs.rmdirSync(tokenDir); } catch (_error) {}
            }
          } catch (_error) {
            try { retireFileIfSameInode(ownerPath, ownerStat, path.dirname(tokenDir), null); } catch (_error2) {}
            try { removeStaleTakeoverResidues(tokenDir); } catch (_error2) {}
            try { fs.rmdirSync(tokenDir); } catch (_error2) {}
          }
        }
      }
    } catch (error) {
      return staleLockClaimFail("inspect-path-error", {
        code: error && error.code,
        message: error && error.message,
        claimPath,
        siblings: listLockSiblings(lockPath),
      });
    } finally {
      if (inspectFd != null) {
        try { fs.closeSync(inspectFd); } catch (_error) {}
      }
    }
  }
}

function unlinkPathIfSameInode(lockPath, rst, fd = null) {
  const tryUnlink = () => {
    try {
      const current = fs.statSync(lockPath, { bigint: true });
      if (rst && qoderSameInode(current, rst)) {
        fs.unlinkSync(lockPath);
      }
    } catch (error) {
      if (error && error.code === "ENOENT") return;
    }
  };
  tryUnlink();
  closeHeldLockFd(lockPath);
  if (fd != null) {
    try { fs.closeSync(fd); } catch (_error) {}
  }
  // Windows cannot unlink a pathname while this process still holds a
  // descriptor. Retry after those descriptors are closed, and only if
  // the path still names the same inode.
  tryUnlink();
}

// Retire a regular file (for example a takeover-token owner) without
// unlinking a replacement inode that reused the same pathname. Rename
// the path aside, keep the aside only if it is still the inspected
// inode, and put a mismatched file back.
function takeoverOwnerPath(tokenDir) {
  try {
    const names = fs.readdirSync(tokenDir);
    const matches = names.filter((name) => (
      name === "owner"
      || (name.startsWith("owner-") && !name.startsWith("owner.stale"))
    ));
    if (matches.length === 0) return null;
    for (const name of matches) {
      const ownerPath = path.join(tokenDir, name);
      if (fileOwnerAlive(ownerPath)) return ownerPath;
    }
    return path.join(tokenDir, matches[0]);
  } catch (_error) {
    return null;
  }
}

function removeStaleTakeoverResidues(tokenDir) {
  try {
    for (const name of fs.readdirSync(tokenDir)) {
      if (!name.startsWith("owner.stale-")) continue;
      try { fs.unlinkSync(path.join(tokenDir, name)); } catch (_error) {}
    }
  } catch (_error) {}
}

function retireFileIfSameInode(filePath, rst, asideDirectory = path.dirname(filePath), parentRst = null) {
  if (!rst) return;
  if (parentRst) {
    try {
      const parent = fs.statSync(path.dirname(filePath), { bigint: true });
      if (!qoderSameInode(parent, parentRst)) return;
    } catch (_error) {
      return;
    }
  }
  const aside = path.join(
    asideDirectory,
    `${path.basename(filePath)}.stale-${qoderStatDev(rst)}-${qoderStatIno(rst)}-${process.pid}-${process.hrtime.bigint()}`,
  );
  // Hard-link the inspected inode aside instead of renaming the pathname.
  // A rename would vacate a replacement published at this path, and rolling
  // that rename back can overwrite a newer owner record.
  try {
    fs.linkSync(filePath, aside);
  } catch (error) {
    if (!error || !["EOPNOTSUPP", "ENOSYS", "ENOTSUP", "EPERM"].includes(error.code)) return;
    if (parentRst) {
      try {
        const parent = fs.statSync(path.dirname(filePath), { bigint: true });
        if (!qoderSameInode(parent, parentRst)) return;
      } catch (_error) {
        return;
      }
    }
    try {
      const current = fs.statSync(filePath, { bigint: true });
      if (qoderSameInode(current, rst)) {
        try { fs.unlinkSync(filePath); } catch (_error) {}
      }
    } catch (_error) {}
    closeHeldLockFd(filePath);
    return;
  }
  try {
    const snapshot = fs.statSync(aside, { bigint: true });
    if (!qoderSameInode(snapshot, rst)) {
      try { fs.unlinkSync(aside); } catch (_error) {}
      return;
    }
    if (parentRst) {
      try {
        const parent = fs.statSync(path.dirname(filePath), { bigint: true });
        if (!qoderSameInode(parent, parentRst)) return;
      } catch (_error) {
        return;
      }
    }
    try {
      const current = fs.statSync(filePath, { bigint: true });
      if (qoderSameInode(current, rst)) {
        try { fs.unlinkSync(filePath); } catch (_error) {}
      }
    } catch (_error) {}
  } finally {
    try { fs.unlinkSync(aside); } catch (_error) {}
    closeHeldLockFd(filePath);
  }
}

function retireStaleQoderLock(lockPath) {
  // Serialize recovery so two waiters that both observed a stale inode
  // cannot unlink a live lock that replaced it. Hold an exclusive recovery
  // lock across the stale check and the pathname unlink, open the existing
  // inode, hard-link it to a unique name, and remove lockPath only if it
  // still names that same inode. Never rename the recovery pathname aside
  // before confirming the inode: that would vacate a live owner's path.
  // A live recovery owner is also left alone past the age threshold.
  lastStaleLockRetireReason = "";
  const recoveryPath = `${lockPath}.recovery`;
  retireStalePublishingDirsForLock(lockPath);
  retireStalePublishingDir(recoveryPath);
  retireStalePublishingDirsForLock(recoveryPath);
  if (exclusivePublishInProgress(lockPath) || exclusivePublishInProgress(recoveryPath)) {
    return staleLockRetireFail("exclusive-at-start", {
      lockPublishing: exclusivePublishInProgress(lockPath),
      recoveryPublishing: exclusivePublishInProgress(recoveryPath),
      lockDir: publishingDirDiag(lockPath),
      recoveryDir: publishingDirDiag(recoveryPath),
      siblings: listLockSiblings(lockPath),
    });
  }
  let recoveryFd = null;
  try {
    recoveryFd = acquireExclusiveLockFile(recoveryPath);
  } catch (error) {
    if (!error || error.code !== "EEXIST") {
      return staleLockRetireFail("acquire-recovery-error", {
        code: error && error.code,
        message: error && error.message,
        recoveryPath,
        siblings: listLockSiblings(lockPath),
      });
    }
    try {
      let inspectFd = null;
      try {
        inspectFd = fs.openSync(recoveryPath, "r+");
      } catch (error) {
        return staleLockRetireFail("open-recovery-failed", {
          code: error && error.code,
          message: error && error.message,
          recoveryPath,
          siblings: listLockSiblings(lockPath),
        });
      }
      try {
        const rst = fs.fstatSync(inspectFd, { bigint: true });
        if (!Number.isFinite(qoderStatMtimeMs(rst)) || Date.now() - qoderStatMtimeMs(rst) <= 10_000) {
          return staleLockRetireFail("recovery-mtime-fresh", {
            recoveryPath,
            dev: qoderStatDev(rst),
            ino: qoderStatIno(rst),
            mtimeMs: qoderStatMtimeMs(rst),
            ageMs: qoderStatAgeMs(rst),
            siblings: listLockSiblings(lockPath),
          });
        }
        if (fileOwnerAlive(recoveryPath)) {
          return staleLockRetireFail("recovery-owner-alive", { recoveryPath });
        }
        const claim = claimStaleLockInode(recoveryPath, rst);
        if (!claim) {
          lastStaleLockRetireReason = `recovery-claim-failed: ${lastStaleLockRetireReason}`;
          return false;
        }
        try {
          if (!lockStillAbandoned(inspectFd, recoveryPath, rst)) {
            lastStaleLockRetireReason = `recovery-not-abandoned: ${lastStaleLockRetireReason}`;
            return false;
          }
          const inspectToClose = inspectFd;
          inspectFd = null;
          unlinkPathIfSameInode(recoveryPath, rst, inspectToClose);
        } finally {
          unlinkPathIfSameInode(claim.path, claim);
        }
      } finally {
        try { fs.closeSync(inspectFd); } catch (_error) {}
      }
      try {
        recoveryFd = acquireExclusiveLockFile(recoveryPath);
      } catch (error) {
        return staleLockRetireFail("reacquire-recovery-failed", {
          code: error && error.code,
          message: error && error.message,
          recoveryPath,
          siblings: listLockSiblings(lockPath),
        });
      }
    } catch (error) {
      return staleLockRetireFail("recover-existing-error", {
        code: error && error.code,
        message: error && error.message,
        recoveryPath,
        reason: lastStaleLockRetireReason,
        siblings: listLockSiblings(lockPath),
      });
    }
  }
  if (recoveryFd == null) return staleLockRetireFail("recovery-fd-null", { recoveryPath });
  let recoveryOwned = null;
  try {
    try { recoveryOwned = fs.fstatSync(recoveryFd, { bigint: true }); } catch (_error) {
      try { recoveryOwned = fs.statSync(recoveryPath, { bigint: true }); } catch (_error2) {}
    }
    let fd = null;
    try {
      fd = fs.openSync(lockPath, "r+");
    } catch (error) {
      return staleLockRetireFail("open-lock-failed", {
        code: error && error.code,
        message: error && error.message,
        lockPath,
        siblings: listLockSiblings(lockPath),
      });
    }
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      if (exclusivePublishInProgress(lockPath)) {
        return staleLockRetireFail("exclusive-before-lock-claim", {
          lockPath,
          publishing: publishingDirDiag(lockPath),
          siblings: listLockSiblings(lockPath),
        });
      }
      if (!Number.isFinite(qoderStatMtimeMs(st)) || Date.now() - qoderStatMtimeMs(st) <= 10_000) {
        return staleLockRetireFail("lock-mtime-fresh", {
          lockPath,
          dev: qoderStatDev(st),
          ino: qoderStatIno(st),
          mtimeMs: qoderStatMtimeMs(st),
          ageMs: qoderStatAgeMs(st),
        });
      }
      if (fileOwnerAlive(lockPath)) {
        return staleLockRetireFail("lock-owner-alive", { lockPath });
      }
      const claim = claimStaleLockInode(lockPath, st);
      if (!claim) {
        lastStaleLockRetireReason = `lock-claim-failed: ${lastStaleLockRetireReason}`;
        return false;
      }
      try {
        if (!lockStillAbandoned(fd, lockPath, st)) {
          lastStaleLockRetireReason = `lock-not-abandoned: ${lastStaleLockRetireReason}`;
          return false;
        }
        const lockToClose = fd;
        fd = null;
        unlinkPathIfSameInode(lockPath, st, lockToClose);
        return true;
      } finally {
        unlinkPathIfSameInode(claim.path, claim);
      }
    } finally {
      try { fs.closeSync(fd); } catch (_error) {}
    }
  } finally {
    releaseOwnedLockPath(recoveryPath, recoveryFd, recoveryOwned);
    try { fs.closeSync(recoveryFd); } catch (_error) {}
  }
}

function releaseOwnedLockPath(lockPath, fd, owned) {
  const tryUnlinkIfSame = () => {
    if (!owned) return false;
    try {
      const current = fs.statSync(lockPath, { bigint: true });
      if (!qoderSameInode(current, owned)) return true;
      fs.unlinkSync(lockPath);
      return true;
    } catch (error) {
      return Boolean(error && error.code === "ENOENT");
    }
  };
  if (tryUnlinkIfSame()) {
    closeHeldLockFd(lockPath);
    if (fd != null) {
      try { fs.closeSync(fd); } catch (_error) {}
    }
    return;
  }
  closeHeldLockFd(lockPath);
  if (fd != null) {
    try { fs.closeSync(fd); } catch (_error) {}
  }
  // Windows cannot unlink or rename a pathname while this process still
  // holds the descriptor. Retry after closing, and only if the path still
  // names this acquisition's inode.
  if (tryUnlinkIfSame()) return;
  if (owned) {
    try {
      const current = fs.statSync(lockPath, { bigint: true });
      if (!qoderSameInode(current, owned)) return;
      const aside = `${lockPath}.released-${qoderStatDev(owned)}-${qoderStatIno(owned)}-${process.pid}-${process.hrtime.bigint()}`;
      fs.renameSync(lockPath, aside);
      try { fs.unlinkSync(aside); } catch (_error) {}
      return;
    } catch (_error) {}
  }
}

function withQoderCacheLock(cachePath, fn, { propagateAcquireErrors = false } = {}) {
  const lockPath = `${cachePath}.lock`;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch (error) {
    if (propagateAcquireErrors) throw error;
    return undefined;
  }
  const acquireDeadlineMs = process.platform === "win32" ? 500 : 100;
  const startedAt = Date.now();
  let fd = null;
  let owned = null;
  while (fd == null && Date.now() - startedAt < acquireDeadlineMs) {
    try {
      fd = acquireExclusiveLockFile(lockPath);
    } catch (error) {
      if (!error || error.code !== "EEXIST") {
        if (propagateAcquireErrors) throw error;
        return undefined;
      }
      let retired = false;
      try { retired = retireStaleQoderLock(lockPath); } catch (_error) {}
      if (retired) {
        // A successful retirement can outlast the wait budget, especially on
        // Windows when publication falls back to an exclusive directory.
        try { fd = acquireExclusiveLockFile(lockPath); } catch (retryError) {
          if (!retryError || retryError.code !== "EEXIST") {
            if (propagateAcquireErrors) throw retryError;
            return undefined;
          }
        }
        if (fd != null) break;
        continue;
      }
      const pauseUntil = Date.now() + 5;
      while (Date.now() < pauseUntil) { /* brief retry */ }
    }
  }
  if (fd == null) return undefined;
  try {
    try { owned = fs.fstatSync(fd, { bigint: true }); } catch (_error) {
      try { owned = fs.statSync(lockPath, { bigint: true }); } catch (_error2) {}
    }
    return fn();
  } finally {
    releaseOwnedLockPath(lockPath, fd, owned);
  }
}

function snapshotWriteAtMs(snapshot) {
  const written = Date.parse(snapshot?._cacheWrittenAt || snapshot?.cached_at || "");
  return Number.isFinite(written) ? written : NaN;
}

function windowObservedAtMsFromStamp(window, snapshot) {
  const observed = Date.parse(window?.observed_at || "");
  if (Number.isFinite(observed)) return observed;
  return snapshot ? snapshotWriteAtMs(snapshot) : NaN;
}

function preferNewerCompatibleWindow(pending, disk, pendingSnapshot, diskSnapshot, {
  keepDiskWhenMissing = false,
} = {}) {
  if (!disk) return pending;
  const diskObs = windowObservedAtMsFromStamp(disk, diskSnapshot);
  if (!pending) {
    // A primary-only update must keep an eligible disk Ultimate. Add-on and
    // primary omissions still follow the later complete-view rule so a live
    // refresh can drop a foreign or replaced window.
    if (keepDiskWhenMissing) return disk;
    const pendingSnapshotObs = windowObservedAtMsFromStamp(
      pendingSnapshot?.primary_window, pendingSnapshot,
    );
    if (!Number.isFinite(pendingSnapshotObs)) return disk;
    if (Number.isFinite(diskObs) && diskObs >= pendingSnapshotObs) return disk;
    return pending;
  }
  const pendingObs = windowObservedAtMsFromStamp(pending, pendingSnapshot);
  if (Number.isFinite(diskObs) && (!Number.isFinite(pendingObs) || diskObs >= pendingObs)) return disk;
  return pending;
}

function ultimateSourceRow(window, stamped, onDisk) {
  if (window && onDisk && window === onDisk.secondary_window) return onDisk;
  if (window && stamped && window === stamped.secondary_window) return stamped;
  return null;
}

function ultimateSourceRowOrganization(window, stamped, onDisk) {
  const windowOrg = canonicalOrganizationId(window?.organization_id);
  if (windowOrg) return windowOrg;
  return canonicalOrganizationId(ultimateSourceRow(window, stamped, onDisk)?.organization_id);
}

function ultimateSourceIsTeams(window, stamped, onDisk) {
  const row = ultimateSourceRow(window, stamped, onDisk);
  return Boolean(
    canonicalOrganizationId(row?.organization_id)
    || row?.organization_quota === true
    || isOrganizationAccountType(row?.plan_label)
  );
}

function ultimateConflictsWithDestination(window, destSnapshot, stamped, onDisk) {
  if (!window || !destSnapshot) return true;
  const windowOrg = canonicalOrganizationId(window.organization_id);
  const sourceRowOrg = ultimateSourceRowOrganization(window, stamped, onDisk);
  const destOrg = organizationIdOf(destSnapshot);
  const effectiveOrg = windowOrg || sourceRowOrg;
  const destUser = usageUserIdOf(destSnapshot) || personalOwnerOf(destSnapshot) || "";
  const embeddedUser = identityString(window.user_id);
  const destIsTeams = Boolean(destOrg)
    || destSnapshot.organization_quota === true
    || isOrganizationAccountType(destSnapshot.plan_label);
  const sourceIsTeams = ultimateSourceIsTeams(window, stamped, onDisk);
  const orgConflict = Boolean(
    (windowOrg && sourceRowOrg && windowOrg !== sourceRowOrg)
    || (effectiveOrg && destOrg && effectiveOrg !== destOrg)
    || (effectiveOrg && !destOrg)
    || (destOrg && !effectiveOrg)
    || (isPersonalPlan(destSnapshot) && (effectiveOrg || sourceIsTeams))
    || (destIsTeams && !effectiveOrg && !sourceIsTeams)
  );
  const ownerConflict = Boolean(
    embeddedUser && destUser && !activityUsersMatch(destUser, embeddedUser)
  );
  return orgConflict || ownerConflict;
}

function reconcileDestinationSnapshot(stamped, onDisk) {
  if (!stamped || !onDisk) return stamped;
  const primary = preferNewerCompatibleWindow(
    stamped.primary_window,
    onDisk.primary_window,
    stamped,
    onDisk,
  );
  if (!(primary === onDisk.primary_window && onDisk.primary_window)) return stamped;
  const next = { ...stamped };
  next.plan_label = onDisk.plan_label;
  next.organization_quota = onDisk.organization_quota;
  next.quota_exceeded = onDisk.quota_exceeded;
  if (usageUserIdOf(onDisk)) next.user_id = onDisk.user_id;
  else delete next.user_id;
  if (organizationIdOf(onDisk)) next.organization_id = onDisk.organization_id;
  else delete next.organization_id;
  if (personalOwnerOf(onDisk)) next.personal_owner = onDisk.personal_owner;
  else delete next.personal_owner;
  return next;
}

function pendingHasNewerCompatibleWindow(stamped, onDisk) {
  for (const field of ["primary_window", "tertiary_window"]) {
    if (!stamped?.[field]) continue;
    const pendingObs = windowObservedAtMsFromStamp(stamped[field], stamped);
    const diskObs = onDisk?.[field]
      ? windowObservedAtMsFromStamp(onDisk[field], onDisk)
      : NaN;
    if (Number.isFinite(pendingObs) && (!Number.isFinite(diskObs) || pendingObs > diskObs)) return true;
  }
  if (!stamped?.secondary_window) return false;
  const destSnapshot = reconcileDestinationSnapshot(stamped, onDisk);
  // An older pending Teams Ultimate must not become eligible just because
  // the newer disk Enterprise primary has no Ultimate of its own.
  if (planLabelsConflict(
    canonicalQoderPlanLabel(stamped.plan_label),
    canonicalQoderPlanLabel(destSnapshot.plan_label),
  )) return false;
  if (ultimateConflictsWithDestination(stamped.secondary_window, destSnapshot, stamped, onDisk)) return false;
  const diskEligible = Boolean(onDisk?.secondary_window)
    && !ultimateConflictsWithDestination(onDisk.secondary_window, destSnapshot, stamped, onDisk);
  if (!diskEligible) return true;
  const pendingObs = windowObservedAtMsFromStamp(stamped.secondary_window, stamped);
  const diskObs = windowObservedAtMsFromStamp(onDisk.secondary_window, onDisk);
  return Number.isFinite(pendingObs) && (!Number.isFinite(diskObs) || pendingObs > diskObs);
}

function reconcileCompatibleWindowsWithDisk(stamped, onDisk) {
  if (!stamped || !onDisk) return stamped;
  const planChanged = planLabelsConflict(
    canonicalQoderPlanLabel(stamped.plan_label),
    canonicalQoderPlanLabel(onDisk.plan_label),
  );
  const primary = preferNewerCompatibleWindow(
    stamped.primary_window,
    onDisk.primary_window,
    stamped,
    onDisk,
  );
  const next = { ...stamped };
  const retainedDiskPrimary = primary === onDisk.primary_window && onDisk.primary_window;
  // Only drop previous-plan disk windows when the new plan's primary is
  // adopted. Keeping the disk primary must also keep that plan's Ultimate.
  const dropDiskWindowsFromPreviousPlan = planChanged && !retainedDiskPrimary;
  const tertiary = dropDiskWindowsFromPreviousPlan
    ? stamped.tertiary_window
    : preferNewerCompatibleWindow(
      stamped.tertiary_window,
      onDisk.tertiary_window,
      stamped,
      onDisk,
    );
  if (retainedDiskPrimary) {
    next.plan_label = onDisk.plan_label;
    next.organization_quota = onDisk.organization_quota;
    next.quota_exceeded = onDisk.quota_exceeded;
    // The retained primary's identity is the destination the Ultimate must match.
    if (usageUserIdOf(onDisk)) next.user_id = onDisk.user_id;
    else delete next.user_id;
    if (organizationIdOf(onDisk)) next.organization_id = onDisk.organization_id;
    else delete next.organization_id;
    if (personalOwnerOf(onDisk)) next.personal_owner = onDisk.personal_owner;
    else delete next.personal_owner;
  }
  if (primary) next.primary_window = primary;
  else delete next.primary_window;
  if (tertiary) next.tertiary_window = tertiary;
  else delete next.tertiary_window;
  const destSnapshot = retainedDiskPrimary ? next : stamped;
  const stampedSecondaryOk = Boolean(stamped.secondary_window)
    && !(planChanged && retainedDiskPrimary)
    && !ultimateConflictsWithDestination(stamped.secondary_window, destSnapshot, stamped, onDisk);
  const diskSecondaryOk = !dropDiskWindowsFromPreviousPlan
    && Boolean(onDisk.secondary_window)
    && !ultimateConflictsWithDestination(onDisk.secondary_window, destSnapshot, stamped, onDisk);
  let secondary = null;
  if (stampedSecondaryOk && diskSecondaryOk) {
    secondary = preferNewerCompatibleWindow(
      stamped.secondary_window,
      onDisk.secondary_window,
      stamped,
      onDisk,
      { keepDiskWhenMissing: true },
    );
  } else if (stampedSecondaryOk) {
    secondary = stamped.secondary_window;
  } else if (diskSecondaryOk) {
    secondary = onDisk.secondary_window;
  }
  if (secondary) {
    let copied = secondary;
    if (secondary === onDisk.secondary_window
      && !copied.observed_at
      && !Number.isFinite(copied._fileObservedAtMs)) {
      const writeAt = snapshotWriteAtMs(onDisk);
      if (Number.isFinite(writeAt)) {
        copied = { ...copied, observed_at: new Date(writeAt).toISOString() };
      }
    }
    next.secondary_window = copied;
  } else delete next.secondary_window;
  if (tertiary && tertiary === onDisk.tertiary_window) {
    const preserved = preservedCachedAddOnFields(onDisk);
    if (preserved.addon_user_id) next.addon_user_id = preserved.addon_user_id;
    else delete next.addon_user_id;
    if (preserved.addon_personal_owner) next.addon_personal_owner = preserved.addon_personal_owner;
    else delete next.addon_personal_owner;
  } else if (!tertiary) {
    delete next.addon_user_id;
    delete next.addon_personal_owner;
  }
  return next;
}

function stampDirectObservation(snapshot, observedAtMs) {
  if (!snapshot || !Number.isFinite(observedAtMs)) return snapshot;
  const source = String(snapshot.source || "");
  // A sibling cached-activity suffix must not skip stamping a live primary.
  const liveSource = /\b(cli-api|local-ipc|provider-api)\b/.test(source)
    || (!source.includes("local-log") && !source.includes("disk-cache") && !source.includes("cached-activity") && !source.includes("cached-"));
  if (!liveSource && source.includes("local-log")) return snapshot;
  const stampLiveWindow = (window) => {
    if (!window || window.observed_at || Number.isFinite(window._fileObservedAtMs)) return window;
    // A previously cached unstamped sibling is dated by cached_at; don't
    // extend its TTL when another window is refreshed.
    if (snapshot.cached_at) return window;
    return stampWindowObservedAt(window, observedAtMs);
  };
  const primary = liveSource || !String(source).includes("local-log")
    ? stampLiveWindow(snapshot.primary_window)
    : snapshot.primary_window;
  const tertiary = liveSource || !String(source).includes("local-log")
    ? stampLiveWindow(snapshot.tertiary_window)
    : snapshot.tertiary_window;
  if (primary === snapshot.primary_window && tertiary === snapshot.tertiary_window) return snapshot;
  return {
    ...snapshot,
    primary_window: primary,
    tertiary_window: tertiary,
    ...(snapshot.cached_at ? {} : { cached_at: new Date(observedAtMs).toISOString() }),
  };
}

function limitsSnapshotObservedAtMs(limits) {
  const times = [
    Date.parse(limits?.primary_window?.observed_at || ""),
    Date.parse(limits?.tertiary_window?.observed_at || ""),
    Date.parse(limits?.secondary_window?.observed_at || ""),
    Date.parse(limits?._cacheWrittenAt || limits?.cached_at || ""),
  ].filter((value) => Number.isFinite(value));
  return times.length > 0 ? Math.max(...times) : NaN;
}

function attachActivityWindow(dest, activityWindow, activityCachedAtMs, activitySource, activityOwner = {}) {
  if (!dest || !activityWindow) return;
  const observedAtMs = activityWindowObservedAtMs(
    activityWindow,
    activityCachedAtMs,
    activitySource,
  );
  const existing = dest.secondary_window;
  if (existing?.limit_credits > 0) {
    const existingObs = activityWindowObservedAtMs(
      existing,
      Date.parse(existing.observed_at || dest._cacheWrittenAt || dest.cached_at || ""),
      null,
    );
    if (Number.isFinite(existingObs) && Number.isFinite(observedAtMs) && existingObs > observedAtMs) {
      const existingUser = existing.user_id || usageUserIdOf(dest) || "";
      const incomingUser = activityOwner.userId || activityWindow.user_id || "";
      if (!existingUser || !incomingUser || activityUsersMatch(existingUser, incomingUser)) {
        return;
      }
    }
  }
  const stamped = stampActivityOwner(
    (activityWindow.observed_at || !Number.isFinite(observedAtMs))
      ? activityWindow
      : { ...activityWindow, observed_at: new Date(observedAtMs).toISOString() },
    activityOwner,
  );
  dest.secondary_window = stamped;
}

function activityWindowObservedAtMs(activityWindow, activityCachedAtMs, activitySource, nowMs) {
  const times = [
    Date.parse(activityWindow?.observed_at || ""),
    activityCachedAtMs,
    activitySource === "provider-api" && Number.isFinite(nowMs) ? nowMs : NaN,
  ].filter((value) => Number.isFinite(value));
  return times.length > 0 ? Math.max(...times) : NaN;
}

function snapshotConflictsWithNewerActivity(snapshot, snapshotObsMs, activity) {
  if (!snapshot || !activity?.window) return false;
  const ownerConflict = Boolean(
    (activity.userId && usageUserIdOf(snapshot)
      && !activityUsersMatch(usageUserIdOf(snapshot), activity.userId))
    || (activity.ownerId && activity.ownerId.startsWith("__personal__:")
      && (
        organizationIdOf(snapshot)
        || snapshot.organization_quota === true
        || isOrganizationAccountType(snapshot.plan_label)
        || (personalOwnerOf(snapshot)
          && personalOwnerOf(snapshot) !== activity.ownerId
          && !activityUsersMatch(personalOwnerOf(snapshot), activity.userId))
      ))
    || (activity.ownerId && !activity.ownerId.startsWith("__personal__:")
      && (
        organizationIdentitiesConflict(snapshot, { organization_id: activity.ownerId })
        || isPersonalPlan(snapshot)
        || Boolean(personalOwnerOf(snapshot))
        || (usageUserIdOf(snapshot) && !organizationIdOf(snapshot))
      ))
  );
  if (!ownerConflict) return false;
  // A newer verified plan must not be displaced by an older activity owner.
  if (Number.isFinite(snapshotObsMs) && Number.isFinite(activity.observedAtMs)
    && snapshotObsMs > activity.observedAtMs) {
    return false;
  }
  return true;
}

function liveConflictsWithCache(liveLimits, cachedLimits) {
  if (!liveLimits || !cachedLimits) return false;
  return planLabelsConflict(liveLimits.plan_label, cachedLimits.plan_label)
    || organizationIdentitiesConflict(liveLimits, cachedLimits);
}

function selectNewestCompatibleAddOn(dest, sources, nowMs, desktopIdentity, cachedLimits, personalDesktopOwner = "", diskCredentialsUnresolved = false) {
  if (!dest) return dest;
  let best = dest.tertiary_window?.limit_credits > 0 ? dest.tertiary_window : null;
  let bestSource = best ? dest : null;
  let bestObs = Date.parse(best?.observed_at || "") || NaN;
  let bestWriteObs = Number.isFinite(bestObs)
    ? bestObs
    : (Number.isFinite(best?._fileObservedAtMs) ? NaN : snapshotWriteAtMs(dest));
  const bestTtl = Number.isFinite(bestObs)
    ? bestObs
    : (best?._fileObservedAtMs ?? snapshotWriteAtMs(dest) ?? dest?._fileObservedAtMs);
  if (best && windowUnusable(best, nowMs, bestTtl)) {
    best = null;
    bestObs = NaN;
    delete dest.tertiary_window;
  }
  for (const source of sources) {
    if (!(source?.tertiary_window?.limit_credits > 0)) continue;
    if (planLabelsConflict(source.plan_label, dest.plan_label)) continue;
    if (inheritedSourceIneligible(dest, source, desktopIdentity, cachedLimits, personalDesktopOwner, diskCredentialsUnresolved)) continue;
    // Line timestamps win recency. An unstamped cache window may use the
    // preserved row write time; untimestamped log windows still ignore file age.
    const obs = Date.parse(source.tertiary_window.observed_at || "") || NaN;
    const sourceWriteObs = Number.isFinite(obs)
      ? obs
      : (Number.isFinite(source.tertiary_window?._fileObservedAtMs)
        ? NaN
        : (snapshotWriteAtMs(source) || snapshotWriteAtMs(dest)));
    const ttlObs = Number.isFinite(obs)
      ? obs
      : (source.tertiary_window._fileObservedAtMs
        ?? snapshotWriteAtMs(source)
        ?? source?._fileObservedAtMs);
    if (windowUnusable(source.tertiary_window, nowMs, ttlObs)) continue;
    const bestRecency = Number.isFinite(bestObs) ? bestObs : bestWriteObs;
    const sourceRecency = Number.isFinite(obs) ? obs : sourceWriteObs;
    if (!best
      || (Number.isFinite(sourceRecency) && (!Number.isFinite(bestRecency) || sourceRecency > bestRecency))
      || (!Number.isFinite(bestRecency) && !Number.isFinite(sourceRecency))) {
      best = source.tertiary_window;
      bestSource = source;
      bestObs = Number.isFinite(obs) ? obs : NaN;
      bestWriteObs = sourceWriteObs;
    }
  }
  if (best) {
    if (Number.isFinite(bestObs)) {
      dest.tertiary_window = stampWindowObservedAt(best, bestObs);
    } else if (Number.isFinite(bestWriteObs)) {
      // Preserve a cache-origin write time for TTL, not for later log ordering.
      dest.tertiary_window = stampWindowObservedAt(best, bestWriteObs);
    } else {
      dest.tertiary_window = best;
    }
    // Track add-on ownership separately from the primary/cookie user so a
    // later userQuota cannot treat the add-on owner as the cookie's identity.
    // Copy the winning window's owner even when the destination already names
    // the same user, so later write guards can distinguish a verified replacement.
    if (bestSource) {
      const explicitAddOnUser = identityString(bestSource.addon_user_id);
      const explicitAddOnPersonal = identityString(bestSource.addon_personal_owner);
      const addOnUser = explicitAddOnUser
        || (!explicitAddOnPersonal ? usageUserIdOf(bestSource) : "");
      const addOnPersonal = explicitAddOnPersonal
        || (!explicitAddOnUser ? personalOwnerOf(bestSource) : "");
      const destCredential = identityString(dest.pat_owner) || identityString(dest.token_owner);
      const sourceCredential = identityString(bestSource.pat_owner) || identityString(bestSource.token_owner);
      const inheritedFromDifferentCredential = Boolean(
        sourceCredential && destCredential !== sourceCredential
      );
      if (addOnUser) dest.addon_user_id = addOnUser;
      else if (bestSource === dest
        && usageUserIdOf(dest) && !identityString(dest.addon_user_id)
        && !identityString(dest.addon_personal_owner) && !explicitAddOnPersonal
        && !inheritedFromDifferentCredential) {
        dest.addon_user_id = usageUserIdOf(dest);
      }
      if (addOnPersonal) dest.addon_personal_owner = addOnPersonal;
    }
    dest._addonWindowSource = bestSource === cachedLimits
      ? "cache"
      : (bestSource === dest ? "dest" : "live");
  }
  return dest;
}

function canCopyLiveAddOn(source, dest) {
  if (!(source?.tertiary_window?.limit_credits > 0) || !dest) return false;
  if (planLabelsConflict(source.plan_label, dest.plan_label)) return false;
  if (organizationIdentitiesConflict(source, dest)) return false;
  return true;
}

function cacheWindowObservedAtMs(window, cachedLimits) {
  const lineObs = Date.parse(window?.observed_at || "");
  if (Number.isFinite(lineObs)) return lineObs;
  // Unstamped log-adopted windows must not use file or write time as a
  // recency floor against a later-scanned line-timestamped log.
  if (Number.isFinite(window?._fileObservedAtMs)) return NaN;
  return Date.parse(cachedLimits?._cacheWrittenAt || cachedLimits?.cached_at || "");
}

function logMayReplaceCache(localScan, cachedLimits, nowMs, {
  allowNamedLogReplacement = false,
  requestCookieOwner = "",
} = {}) {
  const log = localScan?.limits;
  const observedAtMs = logObservationMs(localScan);
  const emptyPersonal = Boolean(log?.primary_window)
    && log.primary_window.limit_credits === 0
    && log.organization_quota !== true
    && !windowUnusable(log.primary_window, nowMs, observedAtMs);
  if (!logHasUsableWindow(log) && !emptyPersonal) return false;
  // A cookie-owned 0/0 (or any cookie snapshot) with no user/org IDs does
  // not "conflict" with a later named log. Still require evidence that the
  // log's named owner belongs to this cookie before replacing the cache.
  const logNamedOwner = organizationIdOf(log) || usageUserIdOf(log) || personalOwnerOf(log);
  // Only a currently selected cookie blocks named-log replacement. A leftover
  // cookie_owner after the cookie is removed must not hide a desktop switch.
  const cookieOwned = Boolean(requestCookieOwner);
  if (cookieOwned) {
    const sameOrg = Boolean(organizationIdOf(cachedLimits) && organizationIdOf(cachedLimits) === organizationIdOf(log));
    const sameUser = Boolean(usageUserIdOf(cachedLimits) && usageUserIdOf(log)
      && activityUsersMatch(usageUserIdOf(cachedLimits), usageUserIdOf(log)));
    // A userQuota primary is user-specific even when the log omits every id.
    // An organization match alone still authorizes only an org package.
    const logAddOnOnly = Boolean(
      log?.tertiary_window?.limit_credits > 0
      && !(log?.primary_window?.limit_credits > 0)
    );
    const logAddOnNamed = Boolean(
      logAddOnOnly && (usageUserIdOf(log) || personalOwnerOf(log))
    );
    const logUserSpecific = Boolean(
      usageUserIdOf(log) || personalOwnerOf(log)
      || (log.organization_quota !== true && log?.primary_window && !logAddOnOnly)
    );
    if (logAddOnNamed && !sameUser) return false;
    if (logUserSpecific && !sameUser && !logAddOnOnly) return false;
    if (logNamedOwner && !sameOrg && !sameUser && !logAddOnOnly) return false;
  }
  const ownersConflict = organizationIdentitiesConflict(cachedLimits, log)
    || usageUserIdsConflict(cachedLimits, log);
  if (ownersConflict) {
    // Check ownership before balances or timestamps, including a verified
    // cookie 0/0 that is not a "usable" positive window.
    const logOrg = organizationIdOf(log);
    const logPrimaryObs = windowObservedAtMs(log.primary_window, null);
    const cachedPrimaryObs = cacheWindowObservedAtMs(cachedLimits?.primary_window, cachedLimits);
    const logNewer = Number.isFinite(logPrimaryObs)
      && (!Number.isFinite(cachedPrimaryObs) || logPrimaryObs > cachedPrimaryObs);
    if (allowNamedLogReplacement && log.primary_window?.limit_credits > 0 && logNewer
      && (logOrg || usageUserIdOf(log))) {
      return true;
    }
    return false;
  }
  if (logHasUsableWindow(cachedLimits)) {
    if (planLabelsConflict(cachedLimits.plan_label, log.plan_label)) {
      // A later same-owner primary may replace the previous plan as a whole
      // (Teams → Enterprise in the same organization). Rejecting on the plan
      // label alone would leave the old balance on screen while live sources
      // are offline.
      const sameOwner = !organizationIdentitiesConflict(cachedLimits, log)
        && !usageUserIdsConflict(cachedLimits, log)
        && !personalOwnersConflict(cachedLimits, log)
        && (
          (organizationIdOf(cachedLimits) && organizationIdOf(cachedLimits) === organizationIdOf(log))
          || (usageUserIdOf(cachedLimits) && usageUserIdOf(log)
            && activityUsersMatch(usageUserIdOf(cachedLimits), usageUserIdOf(log)))
        );
      const planChangeObs = windowObservedAtMs(log.primary_window, null);
      const cachedPlanObs = cacheWindowObservedAtMs(cachedLimits?.primary_window, cachedLimits);
      const newerSameOwnerPrimary = Boolean(log.primary_window?.limit_credits > 0)
        && Number.isFinite(planChangeObs)
        && (!Number.isFinite(cachedPlanObs) || planChangeObs > cachedPlanObs);
      if (!(sameOwner && newerSameOwnerPrimary)) return false;
    }
  }
  const logPrimaryUsable = logPrimaryMayReplace(log, cachedLimits, nowMs, observedAtMs);
  const logAddonUsable = log.tertiary_window?.limit_credits > 0
    && !windowUnusable(log.tertiary_window, nowMs, observedAtMs);
  if (!logPrimaryUsable && !logAddonUsable) return false;
  const cachedPrimaryObs = cacheWindowObservedAtMs(cachedLimits?.primary_window, cachedLimits);
  const cachedAddonObs = cacheWindowObservedAtMs(cachedLimits?.tertiary_window, cachedLimits);
  const logPrimaryObs = windowObservedAtMs(log.primary_window, null);
  const logAddonObs = windowObservedAtMs(log.tertiary_window, null);
  const primaryNewer = logPrimaryUsable
    && Number.isFinite(logPrimaryObs)
    && (!(cachedLimits?.primary_window?.limit_credits > 0) || !Number.isFinite(cachedPrimaryObs) || logPrimaryObs > cachedPrimaryObs);
  const addonNewer = logAddonUsable
    && Number.isFinite(logAddonObs)
    && (!(cachedLimits?.tertiary_window?.limit_credits > 0) || !Number.isFinite(cachedAddonObs) || logAddonObs > cachedAddonObs);
  return primaryNewer || addonNewer;
}

function mergeCompatibleLogWindows(cachedLimits, localScan, nowMs, desktopIdentity, personalDesktopOwner = "") {
  const log = localScan?.limits;
  const observedAtMs = logObservationMs(localScan);
  const merged = cachedLimits ? { ...cachedLimits } : { ...log, source: log?.source || "local-log" };
  let adoptedLogPrimary = !cachedLimits;
  if (cachedLimits) {
    if (cachedLimits.primary_window) merged.primary_window = cachedLimits.primary_window;
    if (cachedLimits.tertiary_window) merged.tertiary_window = cachedLimits.tertiary_window;
    if (cachedLimits.secondary_window) merged.secondary_window = cachedLimits.secondary_window;
  }
  if (logPrimaryMayReplace(log, cachedLimits, nowMs, windowObservedAtMs(log.primary_window, null))) {
    const cachedPrimaryObs = cacheWindowObservedAtMs(cachedLimits?.primary_window, cachedLimits);
    const logPrimaryObs = windowObservedAtMs(log.primary_window, null);
    if (!(cachedLimits?.primary_window) || !Number.isFinite(cachedPrimaryObs) || logPrimaryObs > cachedPrimaryObs) {
      merged.primary_window = stampWindowObservedAt(log.primary_window, logPrimaryObs);
      merged.organization_quota = log.organization_quota === true;
      merged.plan_label = log.plan_label || merged.plan_label || null;
      merged.quota_exceeded = log.quota_exceeded === true;
      adoptedLogPrimary = true;
      if (cachedLimits && planLabelsConflict(cachedLimits.plan_label, log.plan_label)) {
        delete merged.secondary_window;
        delete merged.tertiary_window;
        delete merged.addon_user_id;
        delete merged.addon_personal_owner;
      }
      if (organizationIdOf(log)) merged.organization_id = organizationIdOf(log);
      else delete merged.organization_id;
      if (personalOwnerOf(log)) merged.personal_owner = personalOwnerOf(log);
      else delete merged.personal_owner;
      if (usageUserIdOf(log)) merged.user_id = usageUserIdOf(log);
      else if (log.organization_quota === true
        && organizationIdOf(log)
        && organizationIdOf(cachedLimits)
        && organizationIdOf(log) === organizationIdOf(cachedLimits)
        && identityString(cachedLimits?.cookie_owner)) {
        // Keep the cookie-verified user on a same-org package refresh.
      } else {
        // An organization package belongs to the org, not to a teammate
        // whose user_id was left on the previous shared row or add-on.
        if (merged.tertiary_window?.limit_credits > 0
          && !identityString(merged.addon_user_id)
          && !identityString(merged.addon_personal_owner)
          && usageUserIdOf(merged)) {
          merged.addon_user_id = usageUserIdOf(merged);
        }
        delete merged.user_id;
      }
      const memberPrimaryLacksUserMatch = log.organization_quota !== true
        && !(usageUserIdOf(log) && usageUserIdOf(cachedLimits)
          && activityUsersMatch(usageUserIdOf(log), usageUserIdOf(cachedLimits)));
      if (usageUserIdOf(merged) !== usageUserIdOf(cachedLimits)
        || personalOwnersConflict(cachedLimits, merged)
        || organizationIdentitiesConflict(cachedLimits, merged)
        || memberPrimaryLacksUserMatch) {
        delete merged.pat_owner;
        delete merged.token_owner;
        delete merged.cookie_owner;
      }
      if (merged.tertiary_window && !addonBelongsToPrimary(cachedLimits, merged)) {
        delete merged.tertiary_window;
        delete merged.addon_user_id;
        delete merged.addon_personal_owner;
      }
      if (merged.secondary_window && (
        personalOwnersConflict(cachedLimits, merged)
        || organizationIdentitiesConflict(cachedLimits, merged)
        || usageUserIdsConflict(cachedLimits, merged)
        || (personalOwnerOf(cachedLimits) && !personalOwnerOf(merged))
        || (organizationIdOf(cachedLimits) && !organizationIdOf(merged))
        || (usageUserIdOf(cachedLimits) && !usageUserIdOf(merged))
      )) {
        delete merged.secondary_window;
      }
    }
  }
  if (log.tertiary_window?.limit_credits > 0 && !windowUnusable(log.tertiary_window, nowMs, windowObservedAtMs(log.tertiary_window, null))
    && addonBelongsToPrimary(log, merged)
    && !inheritedSourceIneligible(merged, log, desktopIdentity, cachedLimits, personalDesktopOwner)) {
    const cachedAddonObs = cacheWindowObservedAtMs(cachedLimits?.tertiary_window, cachedLimits);
    const logAddonObs = windowObservedAtMs(log.tertiary_window, null);
    if (!(cachedLimits?.tertiary_window?.limit_credits > 0) || !Number.isFinite(cachedAddonObs) || logAddonObs > cachedAddonObs) {
      merged.tertiary_window = stampWindowObservedAt(log.tertiary_window, logAddonObs);
      const addOnUser = usageUserIdOf(log);
      const addOnPersonal = personalOwnerOf(log);
      if (addOnUser) merged.addon_user_id = addOnUser;
      else delete merged.addon_user_id;
      if (addOnPersonal) merged.addon_personal_owner = addOnPersonal;
      else delete merged.addon_personal_owner;
    }
  }
  if (organizationIdOf(cachedLimits) && !organizationIdOf(merged)) {
    merged.organization_id = organizationIdOf(cachedLimits);
  }
  // Keep the cache source unless this merge actually adopted the log primary.
  // Relabeling a cache primary as local-log would let a later add-on check
  // treat the unidentified log as already adopted.
  merged.source = adoptedLogPrimary ? "local-log" : (cachedLimits?.source || "local-log");
  merged.configured = true;
  merged.error = null;
  if (adoptedLogPrimary) merged._adoptedLogPrimary = true;
  else delete merged._adoptedLogPrimary;
  return merged;
}

function stampInheritedWindows(limits, observedAtMs) {
  if (!limits || !Number.isFinite(observedAtMs)) return limits;
  if (limits.primary_window) {
    limits.primary_window = stampWindowObservedAt(
      limits.primary_window,
      windowObservedAtMs(limits.primary_window, observedAtMs),
    );
  }
  if (limits.tertiary_window) {
    limits.tertiary_window = stampWindowObservedAt(
      limits.tertiary_window,
      windowObservedAtMs(limits.tertiary_window, observedAtMs),
    );
  }
  return limits;
}

function canAdoptOrganizationLog(liveLimits, cachedLimits, localScan, nowMs, desktopIdentity, {
  requestPatOwner = "",
  requestTokenOwner = "",
  diskCredentialsUnresolved = false,
  credentialUserId = "",
} = {}) {
  const log = localScan?.limits;
  if (!log?.organization_quota || !(log.primary_window?.limit_credits > 0)) return false;
  const logPrimaryTtl = windowObservedAtMs(log.primary_window, localScan.fileObservedAtMs ?? log._fileObservedAtMs);
  if (organizationWindowUnusable(log, nowMs, logPrimaryTtl)) return false;
  if (planLabelsConflict(liveLimits?.plan_label, log.plan_label)) return false;
  if (organizationIdentitiesConflict(liveLimits, log)) return false;
  if (unidentifiedLogConflictsWithKnownMismatch(liveLimits, cachedLimits, log)) return false;
  if (unidentifiedLogConflictsWithDesktopMismatch(liveLimits, desktopIdentity, log, cachedLimits)) return false;
  const selectedOrgEvidence = organizationIdOf(liveLimits)
    || (!requestPatOwner && desktopIdentity?.credential_organization_id)
    || "";
  const logOrg = organizationIdOf(log);
  // Compare the selected credential's organization evidence with the log owner.
  // An unidentified PAT must not adopt a log that already names an organization.
  // A timed-out disk read is not "no credentials": do not adopt an unnamed log.
  if (diskCredentialsUnresolved && requestPatOwner && !logOrg) return false;
  if (logOrg && requestPatOwner && !selectedOrgEvidence) return false;
  if (logOrg && selectedOrgEvidence && logOrg !== selectedOrgEvidence) return false;
  if ((usageUserIdOf(log) || personalOwnerOf(log)) && requestPatOwner
    && !usageUserIdOf(liveLimits) && !credentialUserId) return false;
  if ((usageUserIdOf(log) || personalOwnerOf(log)) && requestTokenOwner
    && !usageUserIdOf(liveLimits) && !credentialUserId
    && !(identityString(cachedLimits?.token_owner) === requestTokenOwner
      && usageUserIdOf(log) && activityUsersMatch(cachedLimits?.user_id, usageUserIdOf(log)))) return false;
  if (logOrg && requestTokenOwner
    && !usageUserIdOf(liveLimits) && !credentialUserId
    && !usageUserIdOf(log) && !personalOwnerOf(log)
    && !(logOrg && selectedOrgEvidence && logOrg === selectedOrgEvidence)
    && !(identityString(cachedLimits?.token_owner) === requestTokenOwner
      && logOrg === organizationIdOf(cachedLimits))) return false;
  if (usageUserIdsConflict(liveLimits, log)) return false;
  if (credentialUserId && usageUserIdOf(log) && usageUserIdOf(log) !== credentialUserId) return false;
  const selectedUser = usageUserIdOf(liveLimits) || credentialUserId;
  const logNamedOwner = logOrg || usageUserIdOf(log) || personalOwnerOf(log);
  const userMatch = Boolean(selectedUser && (
    (usageUserIdOf(log) && activityUsersMatch(selectedUser, usageUserIdOf(log)))
    || (personalOwnerOf(log) && activityUsersMatch(selectedUser, personalOwnerOf(log)))
  ));
  const orgMatch = Boolean(logOrg && selectedOrgEvidence && logOrg === selectedOrgEvidence);
  // A named log needs a matching user or an already established organization.
  // A CLI 0/0 that only names user A must not adopt a log that only names org B.
  if (logNamedOwner && !userMatch && !orgMatch) return false;
  if (desktopIdentity?.session_user && selectedUser
    && desktopIdentity.session_user !== `__personal__:${selectedUser}`) {
    if (!usageUserIdOf(log) || usageUserIdOf(log) !== selectedUser) return false;
  }
  const stableDiskOrg = organizationIdOf(cachedLimits)
    && selectedOrgEvidence
    && organizationIdOf(cachedLimits) === selectedOrgEvidence;
  const stableLiveOrg = organizationIdOf(cachedLimits)
    && organizationIdOf(liveLimits)
    && organizationIdOf(cachedLimits) === organizationIdOf(liveLimits);
  if (cachedLimits && !stableDiskOrg && !stableLiveOrg
    && logMatchesRejectedCredentialCache(cachedLimits, log, {
      requestPatOwner, requestTokenOwner, liveLimits,
    })) {
    return false;
  }
  return true;
}

function annotateInheritedObservation(result, observedAtMs, nowMs) {
  if (!result) return;
  if (result.primary_window?.limit_credits > 0) {
    // Never borrow a sibling window's time. An unstamped inherited primary
    // keeps its missing observed_at so the cache writer can preserve the
    // prior write time and the 12-hour unknown-reset TTL.
    const existing = Date.parse(result.primary_window.observed_at || "");
    const stampMs = Number.isFinite(existing) ? existing : NaN;
    if (Number.isFinite(stampMs)) {
      result.primary_window = stampWindowObservedAt(result.primary_window, stampMs);
      result.cached_at = result.primary_window.observed_at;
    }
    const ageFrom = Date.parse(result.primary_window.observed_at || "");
    if (Number.isFinite(ageFrom)) {
      result.stale = nowMs - ageFrom > QODER_LIMITS_CACHE_FRESH_TTL_MS;
    }
  }
}

function shouldWriteLiveLimits(liveLimits, cachedLimits, nowMs) {
  if (!logHasUsableWindow(cachedLimits)) return true;
  if (usageUserIdsConflict(liveLimits, cachedLimits)
    && (identityString(liveLimits?.pat_owner)
      || identityString(liveLimits?.token_owner)
      || identityString(liveLimits?.personal_owner)
      || usageUserIdOf(liveLimits))) {
    return true;
  }
  const liveOwner = identityString(liveLimits?.personal_owner);
  const cachedOwner = identityString(cachedLimits?.personal_owner);
  if ((liveOwner && cachedOwner && liveOwner !== cachedOwner)
    || (liveOwner && isPersonalPlan(cachedLimits) && !cachedOwner)) {
    return Boolean(
      logHasUsableWindow(liveLimits)
      || (liveLimits?.primary_window && liveLimits.primary_window.limit_credits === 0 && !liveLimits.organization_quota)
    );
  }
  if (organizationIdOf(cachedLimits) && !organizationIdOf(liveLimits)) {
    if (identifiedLiveMayReplaceForeignCache(liveLimits, cachedLimits)) return true;
    return false;
  }
  if ((identityString(cachedLimits.token_owner) || identityString(cachedLimits.pat_owner))
    && !identityString(liveLimits?.token_owner)
    && !identityString(liveLimits?.pat_owner)
    && !organizationIdOf(liveLimits)
    && !identityString(liveLimits?.personal_owner)) {
    return false;
  }
  if (unownedCacheIneligibleForKnownOwner(liveLimits, cachedLimits)) {
    return Boolean(
      liveLimits?.primary_window?.limit_credits > 0
      || liveLimits?.tertiary_window?.limit_credits > 0
    );
  }
  if (organizationIdentitiesConflict(liveLimits, cachedLimits)) {
    return Boolean(
      liveLimits?.primary_window?.limit_credits > 0
      || liveLimits?.tertiary_window?.limit_credits > 0
    );
  }
  const verifiedEmptyPersonal = isPersonalPlan(liveLimits)
    && liveLimits?.primary_window
    && liveLimits.primary_window.limit_credits === 0
    && (liveLimits.quota_exceeded === true
      || identityString(liveLimits.personal_owner) === identityString(cachedLimits.personal_owner));
  const verifiedExhaustedMember = Boolean(
    liveLimits
    && liveLimits.organization_quota !== true
    && !isPersonalPlan(liveLimits)
    && liveLimits.primary_window
    && liveLimits.primary_window.limit_credits === 0
    && liveLimits.quota_exceeded === true
    && (usageUserIdOf(liveLimits) || personalOwnerOf(liveLimits))
  );
  if (planLabelsConflict(liveLimits?.plan_label, cachedLimits.plan_label)) {
    // A positive live result from the same owner replaces the previous plan.
    // An unowned live snapshot must not overwrite a known organization's cache.
    // An identified new personal/PAT/token account may still replace it.
    if (organizationIdOf(cachedLimits) && !organizationIdOf(liveLimits)) {
      if (identifiedLiveMayReplaceForeignCache(liveLimits, cachedLimits)) return true;
      return false;
    }
    if (verifiedEmptyPersonal) return true;
    return Boolean(
      liveLimits?.primary_window?.limit_credits > 0
      || liveLimits?.tertiary_window?.limit_credits > 0
    );
  }
  // Compatible live add-on may update its own window. An empty 0/0 add-on
  // object must not overwrite a still-usable cached add-on, even when a
  // positive (possibly inherited) primary is present. A verified exhausted
  // personal snapshot must still replace the previous balance. Preserve a
  // cached add-on only for the same owner; a new account's live primary
  // must still be written.
  if (cachedLimits.tertiary_window?.limit_credits > 0
    && !(liveLimits?.tertiary_window?.limit_credits > 0)) {
    if (verifiedEmptyPersonal || verifiedExhaustedMember) return true;
    const sameOrg = Boolean(organizationIdOf(liveLimits)
      && organizationIdOf(liveLimits) === organizationIdOf(cachedLimits));
    const samePersonal = Boolean(liveOwner && cachedOwner && liveOwner === cachedOwner);
    const samePat = Boolean(identityString(liveLimits?.pat_owner)
      && identityString(cachedLimits?.pat_owner)
      && liveLimits.pat_owner === cachedLimits.pat_owner);
    const sameToken = Boolean(identityString(liveLimits?.token_owner)
      && identityString(cachedLimits?.token_owner)
      && liveLimits.token_owner === cachedLimits.token_owner);
    const cachedAddOnOwner = identityString(cachedLimits.addon_user_id)
      || identityString(cachedLimits.addon_personal_owner);
    const liveAddOnOwnerEvidence = usageUserIdOf(liveLimits) || personalOwnerOf(liveLimits);
    const cachedAddonBelongsToOtherAccount = Boolean(
      usageUserIdsConflict(liveLimits, cachedLimits)
      || personalOwnersConflict(liveLimits, cachedLimits)
      || ((usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits))
        && !usageUserIdOf(liveLimits) && !personalOwnerOf(liveLimits))
      || (cachedAddOnOwner && liveAddOnOwnerEvidence
        && !activityUsersMatch(liveAddOnOwnerEvidence, cachedAddOnOwner))
    );
    if (!(sameOrg || samePersonal || samePat || sameToken) || cachedAddonBelongsToOtherAccount) {
      return Boolean(liveLimits?.primary_window?.limit_credits > 0) || verifiedExhaustedMember;
    }
    return liveLimits?.primary_window?.limit_credits > 0
      && !cachedLimits.primary_window;
  }
  if (liveLimits?.primary_window?.limit_credits > 0) return true;
  if (verifiedEmptyPersonal || verifiedExhaustedMember) return true;
  return liveLimits?.tertiary_window?.limit_credits > 0;
}

function pruneUnusableInheritedWindows(limits, nowMs, fallbackObservedAtMs) {
  if (!limits) return limits;
  const writeAtMs = snapshotWriteAtMs(limits) || fallbackObservedAtMs;
  if (limits.primary_window && windowUnusable(
    limits.primary_window,
    nowMs,
    windowObservedAtMs(limits.primary_window, limits.primary_window._fileObservedAtMs ?? writeAtMs),
  )) {
    if (limits.organization_quota) {
      limits.primary_window = { ...limits.primary_window, limit_credits: 0, used_credits: 0, remaining_credits: 0, used_percent: 0 };
      limits.organization_quota = false;
    } else {
      limits.primary_window = null;
    }
  }
  if (limits.tertiary_window && windowUnusable(
    limits.tertiary_window,
    nowMs,
    windowObservedAtMs(limits.tertiary_window, limits.tertiary_window._fileObservedAtMs ?? writeAtMs),
  )) {
    delete limits.tertiary_window;
  }
  return limits;
}

function windowUnusable(window, nowMs, observedAtMs) {
  if (!window) return true;
  const resetAtMs = Date.parse(window.reset_at || "");
  if (Number.isFinite(resetAtMs)) return Number.isFinite(nowMs) && resetAtMs <= nowMs;
  const observed = windowObservedAtMs(window, observedAtMs);
  return Number.isFinite(observed) && Number.isFinite(nowMs)
    && nowMs - observed > QODER_LIMITS_CACHE_UNKNOWN_RESET_TTL_MS;
}

function logHasServableSnapshot(limits, nowMs, observedAtMs) {
  if (!limits) return false;
  pruneUnusableInheritedWindows(limits, nowMs, observedAtMs);
  if (organizationWindowUnusable(limits, nowMs, observedAtMs) && !logHasUsableWindow(limits)
    && limits.quota_exceeded !== true && !(limits.primary_window && limits.primary_window.limit_credits === 0 && !limits.organization_quota)) {
    return false;
  }
  return logHasUsableWindow(limits)
    || limits.quota_exceeded === true
    || (limits.primary_window && limits.primary_window.limit_credits === 0 && !limits.organization_quota
      && !windowUnusable(limits.primary_window, nowMs, observedAtMs));
}

function mergeEmptyPrimaryWithOrganization(result, {
  home, nowMs, namespace, localQuotaOptions, activityWindow, activitySource,
  desktopIdentity, personalDesktopOwner = "", addOnSources = [],
  preloadedLocalScan,
  requestPatOwner = "",
  requestTokenOwner = "",
  diskCredentialsUnresolved = false,
  credentialUserId = "",
  credentialOrganizationId = "",
} = {}) {
  const destWasUnowned = !organizationIdOf(result);
  const cachedOrganization = readQoderLimitsCache({ home, nowMs, namespace });
  const localOrganization = preloadedLocalScan !== undefined
    ? preloadedLocalScan
    : readQoderLocalQuotaWithAge(localQuotaOptions);
  let adoptedCompatibleSnapshot = false;
  let adoptedOrganizationLog = false;
  if (preferCachedOrganizationQuota(localOrganization, cachedOrganization, nowMs, result, desktopIdentity, credentialUserId, {
    requestPatOwner,
    requestTokenOwner,
    diskCredentialsUnresolved,
  })) {
    const priorSource = result.source;
    const cachedPrimaryLineObs = Date.parse(cachedOrganization.primary_window?.observed_at || "");
    const observedAtMs = Number.isFinite(cachedPrimaryLineObs)
      ? cachedPrimaryLineObs
      : (Number.isFinite(cachedOrganization.primary_window?._fileObservedAtMs)
        ? NaN
        : Date.parse(cachedOrganization.cached_at || ""));
    if (applyLocalOrganizationQuota(result, cachedOrganization, {
      nowMs,
      sourceSuffix: null,
      preserveSource: true,
      observedAtMs,
    })) {
      adoptedCompatibleSnapshot = true;
      result._adoptedCachePrimary = true;
      annotateInheritedObservation(result, observedAtMs, nowMs);
      if (activityWindow && typeof priorSource === "string" && priorSource.includes("activity")
        && typeof result.source === "string" && !result.source.includes("activity")) {
        result.source += priorSource.includes("cached-activity") ? "+cached-activity" : "+activity";
      }
    }
  }
  if (!adoptedCompatibleSnapshot
    && canAdoptOrganizationLog(result, cachedOrganization, localOrganization, nowMs, desktopIdentity, {
      requestPatOwner,
      requestTokenOwner,
      diskCredentialsUnresolved,
      credentialUserId,
    })) {
    const observedAtMs = windowObservedAtMs(
      localOrganization.limits.primary_window,
      null,
    );
    if (applyLocalOrganizationQuota(result, localOrganization.limits, { nowMs, observedAtMs })) {
      adoptedCompatibleSnapshot = true;
      adoptedOrganizationLog = true;
      stampAdoptedLogWindows(result, localOrganization.limits, localOrganization.fileObservedAtMs, cachedOrganization);
      annotateInheritedObservation(result, observedAtMs, nowMs);
    }
  }
  // Copy a cached owner onto a result that already named an organization, or
  // onto an unidentified adopted log whose cached owner matches the disk org.
  if (adoptedCompatibleSnapshot
    && !planLabelsConflict(result.plan_label, cachedOrganization?.plan_label)
    && !organizationIdentitiesConflict(result, cachedOrganization)) {
    if (organizationIdOf(result)) {
      assignKnownOrganizationId(result, result, cachedOrganization);
    } else if (adoptedOrganizationLog
      && !organizationIdOf(localOrganization?.limits)
      && organizationIdOf(cachedOrganization)
      && (
        (desktopIdentity?.credential_organization_id
          && organizationIdOf(cachedOrganization) === desktopIdentity.credential_organization_id)
        || (credentialOrganizationId
          && credentialOrganizationId === organizationIdOf(cachedOrganization))
        || (organizationIdOf(result)
          && organizationIdOf(result) === organizationIdOf(cachedOrganization))
      )) {
      assignKnownOrganizationId(result, cachedOrganization);
    }
  }
  // The adopted org primary owns the snapshot. An unowned live PAT add-on
  // must not be persisted under a known organization's cache.
  // destWasUnowned means the live response had no organization id. A
  // PAT fingerprint TokenTracker previously wrote onto an adopted org
  // snapshot is not independent evidence that this PAT owns that org.
  if (destWasUnowned && result.tertiary_window
    && organizationIdOf(cachedOrganization)
    && (adoptedOrganizationLog || result._adoptedCachePrimary)) {
    delete result.tertiary_window;
  }
  selectNewestCompatibleAddOn(
    result,
    [cachedOrganization, localOrganization?.limits, ...addOnSources],
    nowMs,
    desktopIdentity,
    cachedOrganization,
    personalDesktopOwner,
    diskCredentialsUnresolved,
  );
  return result;
}

function applyLocalOrganizationQuota(result, localLimits, { nowMs, sourceSuffix = "local-log", preserveSource = false, observedAtMs } = {}) {
  if (!result || result.primary_window?.limit_credits > 0) return false;
  if (!localLimits?.organization_quota || !(localLimits.primary_window?.limit_credits > 0)) return false;
  // A live personal CLI/cookie plan must not inherit a different account's
  // Teams organization balance from main.log or last-good cache.
  if (planLabelsConflict(result.plan_label, localLimits.plan_label)) return false;
  if (organizationIdentitiesConflict(result, localLimits)) return false;
  if (organizationWindowUnusable(localLimits, nowMs, observedAtMs)) return false;
  // Substitute only the organization primary window. A live add-on stays put.
  // File age is for expiry only; do not promote cached_at into observed_at.
  const lineObs = Date.parse(localLimits.primary_window.observed_at || "");
  const fileAge = localLimits.primary_window._fileObservedAtMs;
  if (Number.isFinite(lineObs)) {
    result.primary_window = stampWindowObservedAt(localLimits.primary_window, lineObs);
  } else if (Number.isFinite(fileAge)) {
    result.primary_window = { ...localLimits.primary_window, _fileObservedAtMs: fileAge };
  } else if (Number.isFinite(observedAtMs)) {
    result.primary_window = stampWindowObservedAt(localLimits.primary_window, observedAtMs);
  } else {
    const writeObs = Date.parse(localLimits.cached_at || "");
    result.primary_window = Number.isFinite(writeObs)
      ? stampWindowObservedAt(localLimits.primary_window, writeObs)
      : { ...localLimits.primary_window };
  }
  result.organization_quota = true;
  result.plan_label = localLimits.plan_label || result.plan_label || null;
  if (organizationIdOf(localLimits)) result.organization_id = organizationIdOf(localLimits);
  if (localLimits.quota_exceeded === true) result.quota_exceeded = true;
  if (preserveSource && typeof localLimits.source === "string" && localLimits.source.trim()) {
    result.source = localLimits.source;
  } else if (sourceSuffix && typeof result.source === "string" && !result.source.includes(sourceSuffix)) {
    result.source = `${result.source}+${sourceSuffix}`;
  }
  return true;
}

function raceTimeout(promise, timeoutMs, message) {
  if (!Number.isFinite(timeoutMs)) return promise;
  if (timeoutMs <= 0) return Promise.reject(new Error(message));
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), Math.max(1, Math.floor(timeoutMs)));
    }),
  ]).finally(() => clearTimeout(timer));
}

async function fetchQoderLimits({
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
  appDir = "Qoder",
  envPrefix = "QODER",
  site = QODER_SITES.international,
  sitePinned = false,
  cacheNamespace,
  fetchImpl = fetch,
  rpcRequest = qoderRpcRequest,
  nowMs = Date.now(),
  cliLimitsRequest = fetchQoderCliLimits,
  cliTimeoutMs,
  providerTimeoutMs = QODER_PROVIDER_TIMEOUT_MS,
  preloadedCredentials,
  diskCredentials,
  preloadedPat,
  diskCredentialsUnresolved: predeclaredDiskCredentialsUnresolved = false,
  shouldPersistCache,
  onApprovedCacheWrite,
  onApprovedActivityWrite,
  onResolvedAccount,
} = {}) {
  const startedAtMs = performance.now();
  const shouldPersist = typeof shouldPersistCache === "function" ? shouldPersistCache : () => true;
  const persistContext = { patOwner: "", diskOrganizationId: "" };
  const persistLimits = (limits, opts) => {
    const writeOpts = persistContext.patOwner
      ? { ...opts, diskOrganizationId: persistContext.diskOrganizationId }
      : opts;
    const snapshot = limits && persistContext.patOwner
      ? {
        ...limits,
        ...(identityString(persistContext.diskOrganizationId)
          ? { disk_organization_id: persistContext.diskOrganizationId }
          : {}),
      }
      : limits;
    const observedAtMs = writeOpts?.nowMs ?? nowMs;
    const stamped = stampDirectObservation(snapshot, observedAtMs);
    if (typeof onApprovedCacheWrite === "function" && stamped) {
      onApprovedCacheWrite(stamped, writeOpts);
    }
    if (!shouldPersist()) return;
    const writeHome = writeOpts?.home ?? home;
    const writeNamespace = writeOpts?.namespace ?? cacheNamespace;
    const lockPath = path.join(
      writeHome || os.homedir(),
      ".tokentracker",
      "tracker",
      writeNamespace ? `qoder-${writeNamespace}-usage-limits-cache.json` : "qoder-usage-limits-cache.json",
    );
    const identifiedSelection = Boolean(
      persistContext.patOwner
      || identityString(stamped?.token_owner)
      || (sharedCredentials && (sharedCredentials.userId || sharedCredentials.organizationId || sharedCredentials.accessToken || sharedCredentials.access_token))
    );
    withQoderCacheLock(lockPath, () => {
      const onDisk = readQoderLimitsCache({
        home: writeHome,
        nowMs: Math.max(Date.now(), Number(observedAtMs) || 0, Number(nowMs) || 0),
        namespace: writeNamespace,
      });
      const stampedCookieOwner = identityString(stamped?.cookie_owner);
      const diskCookieOwner = identityString(onDisk?.cookie_owner);
      const mayInheritCookieBinding = Boolean(
        requestCookieOwner
        && !stampedCookieOwner
        && requestCookieOwner === diskCookieOwner
        && onDisk
        && stamped
        && !organizationIdentitiesConflict(stamped, onDisk)
        && usageUserIdOf(stamped)
        && usageUserIdOf(onDisk)
        && activityUsersMatch(usageUserIdOf(stamped), usageUserIdOf(onDisk))
      );
      // Only stamp a cookie binding when the result already came from that
      // cookie, or when it updates a verified same-account cookie row.
      if (stamped && (stampedCookieOwner || mayInheritCookieBinding)) {
        stampCookieOrganizationId(
          stamped,
          stampedCookieOwner || requestCookieOwner,
          stampedCookieOwner && diskCookieOwner && stampedCookieOwner !== diskCookieOwner
            ? null
            : onDisk,
        );
      }
      const diskObs = limitsSnapshotObservedAtMs(onDisk);
      const pendingObs = limitsSnapshotObservedAtMs(stamped);
      const stampedUser = usageUserIdOf(stamped);
      const diskUser = usageUserIdOf(onDisk);
      // A shared token, PAT, or cookie fingerprint is not enough to merge two
      // member primaries that already name different users.
      const differentIdentifiedUsers = Boolean(
        stampedUser && diskUser && !activityUsersMatch(stampedUser, diskUser)
      );
      const sameAccount = Boolean(
        onDisk && stamped
        && !organizationIdentitiesConflict(stamped, onDisk)
        && !differentIdentifiedUsers
        && (
          (stamped.pat_owner && onDisk.pat_owner && stamped.pat_owner === onDisk.pat_owner)
          || (stamped.token_owner && onDisk.token_owner && stamped.token_owner === onDisk.token_owner)
          || (stamped.cookie_owner && onDisk.cookie_owner && stamped.cookie_owner === onDisk.cookie_owner)
          || (stampedUser && diskUser
            && activityUsersMatch(stampedUser, diskUser)
            && organizationIdOf(stamped) === organizationIdOf(onDisk))
        )
      );
      const diskNotOlder = Boolean(
        onDisk
        && Number.isFinite(diskObs)
        && (!Number.isFinite(pendingObs) || diskObs >= pendingObs)
      );
      const identifiedDifferentAccount = Boolean(
        onDisk && stamped && !sameAccount && (
          (stamped.pat_owner && onDisk.pat_owner)
          || (stamped.token_owner && onDisk.token_owner)
          || (stamped.cookie_owner && onDisk.cookie_owner)
          || (usageUserIdOf(stamped) && usageUserIdOf(onDisk))
          || organizationIdentitiesConflict(stamped, onDisk)
        )
      );
      // An organization conflict must beat the primary-window recency
      // exception, even when a shared PAT or user fingerprint matches.
      if ((identifiedDifferentAccount || organizationIdentitiesConflict(stamped, onDisk)) && diskNotOlder) return;
      const diskPrimaryObs = Date.parse(onDisk?.primary_window?.observed_at || "")
        || (onDisk?.primary_window ? snapshotWriteAtMs(onDisk) : NaN);
      const pendingPrimaryObs = Date.parse(stamped?.primary_window?.observed_at || "")
        || (stamped?.primary_window ? snapshotWriteAtMs(stamped) : NaN);
      const pendingPrimaryNewer = Number.isFinite(pendingPrimaryObs)
        && (!Number.isFinite(diskPrimaryObs) || pendingPrimaryObs > diskPrimaryObs);
      if (sameAccount && onDisk) {
        if (!pendingHasNewerCompatibleWindow(stamped, onDisk) && (diskNotOlder || !pendingPrimaryNewer)) return;
        writeQoderLimitsCache(reconcileCompatibleWindowsWithDisk(stamped, onDisk), writeOpts);
        return;
      }
      if (diskNotOlder && !pendingPrimaryNewer) return;
      writeQoderLimitsCache(stamped, writeOpts);
    });
  };
  const persistActivity = (window, opts) => {
    const recordApprovedActivityWrite = () => {
      if (typeof onApprovedActivityWrite === "function" && window) {
        onApprovedActivityWrite(window, opts);
      }
    };
    if (!shouldPersist()) {
      recordApprovedActivityWrite();
      return;
    }
    const writeHome = opts?.home ?? home;
    const writeNamespace = opts?.namespace ?? cacheNamespace;
    const activityPath = qoderActivityCachePath({ home: writeHome, namespace: writeNamespace });
    const identifiedSelection = Boolean(
      persistContext.patOwner
      || (sharedCredentials && (sharedCredentials.userId || sharedCredentials.organizationId || sharedCredentials.accessToken || sharedCredentials.access_token))
    );
    const wrote = withQoderCacheLock(activityPath, () => {
      const onDiskActivityRecord = readQoderActivityRecord({
        home: writeHome,
        nowMs: Math.max(Date.now(), Number(opts?.nowMs) || 0, Number(nowMs) || 0),
        namespace: writeNamespace,
      });
      const onDiskActivity = onDiskActivityRecord?.window;
      const diskActObs = onDiskActivityRecord?.cachedAtMs;
      const pendingActObs = Number.isFinite(opts?.nowMs) ? opts.nowMs : nowMs;
      const sameActivityUser = Boolean(
        onDiskActivity
        && (
          (opts?.userId && onDiskActivity.user_id && activityUsersMatch(opts.userId, onDiskActivity.user_id))
          || (opts?.organizationId && (
            (onDiskActivity.organization_id && opts.organizationId === onDiskActivity.organization_id)
            || (onDiskActivityRecord.organizationId && opts.organizationId === onDiskActivityRecord.organizationId)
          ))
        )
      );
      const diskNotOlder = Boolean(
        onDiskActivity
        && Number.isFinite(diskActObs)
        && (!Number.isFinite(pendingActObs) || diskActObs >= pendingActObs)
      );
      if (diskNotOlder) return false;
      if (!incomingActivityEstablishesDiskOrganization(onDiskActivityRecord, window, opts)) return false;
      writeQoderActivityCache(window, opts);
      return true;
    });
    if (wrote) recordApprovedActivityWrite();
  };
  let rpcUsage = null;
  let rpcAuth = null;
  let ipcOwnerVerified = false;
  let activityWindow = null;
  let activityUserId = "";
  let activitySource = null;
  let activityOwnerId = "";
  let activityCachedAtMs = NaN;
  const rpcOptions = { home, env, platform, appDir, envPrefix };
  const localQuotaOptions = { home, platform, env, appDir, envPrefix, nowMs };
  // Qoder's shared client accepts only one reliable request at a time. Parallel
  // connections intermittently time out even while the desktop app is running.
  // Budget serial desktop IPC so a stalled local socket cannot consume the
  // whole provider deadline before last-good cache or CLI fallback can run.
  const usageRpcTimeoutMs = liveAttemptTimeoutMs(startedAtMs, { providerTimeoutMs, ceilingMs: 1500 });
  if (usageRpcTimeoutMs > 0) {
    try {
      rpcUsage = normalizeQoderRpcUsage(await raceTimeout(
        rpcRequest("credit/usage", {}, { ...rpcOptions, timeoutMs: usageRpcTimeoutMs }),
        usageRpcTimeoutMs,
        "Qoder local service request timed out.",
      ));
    } catch (_error) {}
  }
  const authRpcTimeoutMs = liveAttemptTimeoutMs(startedAtMs, { providerTimeoutMs, ceilingMs: 1500 });
  if (authRpcTimeoutMs > 0) {
    try {
      const authResult = await raceTimeout(
        rpcRequest("auth/status", {}, { ...rpcOptions, timeoutMs: authRpcTimeoutMs }),
        authRpcTimeoutMs,
        "Qoder local service request timed out.",
      );
      if (authResult && typeof authResult === "object") rpcAuth = authResult;
    } catch (_error) {}
  }
  // Capture the PAT once. Later owner stamps and the CLI exchange must not
  // reread a rotated environment value. Do not let preloadedCredentials: null
  // hide a separately supplied disk snapshot used for log ownership.
  const selectedPat = selectedPatValue(preloadedPat, env, envPrefix);
  let sharedCredentials = preloadedCredentials != null
    ? preloadedCredentials
    : diskCredentials;
  let diskCredentialsUnresolved = predeclaredDiskCredentialsUnresolved === true;
  if (sharedCredentials === undefined) {
    if (selectedPat) {
      // Bound the leftover disk lookup so a slow .auth read cannot consume
      // the remaining provider budget before the PAT exchange runs.
      const diskTimeoutMs = liveAttemptTimeoutMs(startedAtMs, {
        providerTimeoutMs,
        ceilingMs: 50,
        reserveMs: 200,
      });
      if (diskTimeoutMs > 0) {
        const raced = await Promise.race([
          readCliCredentialsForEdition({ home, env, envPrefix }).then(
            (credentials) => ({ timedOut: false, unresolved: false, credentials }),
            (error) => ({
              timedOut: false,
              unresolved: error && error.code === "QODER_CREDENTIALS_UNRESOLVED",
              credentials: null,
            }),
          ),
          new Promise((resolve) => {
            setTimeout(() => resolve({ timedOut: true, credentials: null }), Math.max(1, diskTimeoutMs));
          }),
        ]);
        diskCredentialsUnresolved = raced.timedOut === true || raced.unresolved === true;
        sharedCredentials = raced.credentials;
      } else {
        diskCredentialsUnresolved = true;
        sharedCredentials = null;
      }
    } else {
      // The aggregate identity lookup may already have timed out. Do not
      // let a stalled leftover .auth read consume the remaining provider
      // budget when desktop IPC or another fallback can still serve.
      const diskTimeoutMs = liveAttemptTimeoutMs(startedAtMs, {
        providerTimeoutMs,
        ceilingMs: 100,
        reserveMs: QODER_FALLBACK_RESERVE_MS,
      });
      if (diskTimeoutMs > 0) {
        const raced = await Promise.race([
          readCliCredentialsForEdition({ home, env, envPrefix }).then(
            (credentials) => ({ timedOut: false, unresolved: false, credentials }),
            (error) => ({
              timedOut: false,
              unresolved: error && error.code === "QODER_CREDENTIALS_UNRESOLVED",
              credentials: null,
            }),
          ),
          new Promise((resolve) => {
            setTimeout(() => resolve({ timedOut: true, credentials: null }), Math.max(1, diskTimeoutMs));
          }),
        ]);
        diskCredentialsUnresolved = raced.timedOut === true || raced.unresolved === true;
        sharedCredentials = raced.credentials;
      } else {
        diskCredentialsUnresolved = true;
        sharedCredentials = null;
      }
    }
  }
  const liveCliIdentity = await resolveLiveCliIdentity({
    home, env, envPrefix,
    preloadedCredentials: selectedPat ? preloadedCredentials : sharedCredentials,
    preloadedPat: selectedPat,
  });
  const credentialOrganizationId = liveCliIdentity.organizationId;
  const credentialUserId = liveCliIdentity.userId;
  const diskCliIdentity = identityFromCredentials(sharedCredentials ?? null);
  const desktopIdentity = {
    organization_id: identityString(rpcAuth?.orgId) || identityString(rpcAuth?.organizationId),
    credential_organization_id: identityString(diskCliIdentity.organizationId)
      || identityString(credentialOrganizationId),
  };
  const requestPatOwner = personalAccessTokenOwnerFromValue(selectedPat);
  const requestCookieOwner = selectedCookieFingerprint(env, envPrefix);
  const hasSelectedCookie = Boolean(requestCookieOwner);
  const requestTokenOwner = !requestPatOwner
    ? tokenOwnerFromFingerprint(diskCliIdentity.tokenFingerprint)
    : "";
  persistContext.patOwner = requestPatOwner || "";
  persistContext.diskOrganizationId = desktopIdentity.credential_organization_id || "";
  if (typeof onResolvedAccount === "function") {
    onResolvedAccount({
      // Match loadQoderAccountSelection: leftover disk identity is part of the
      // persist key even when a PAT is the selected credential.
      userId: diskCliIdentity.userId || credentialUserId,
      organizationId: diskCliIdentity.organizationId
        || desktopIdentity.credential_organization_id
        || credentialOrganizationId,
      tokenFingerprint: diskCliIdentity.tokenFingerprint,
      patOwner: requestPatOwner,
    });
  }
  // A successful auth/status with an empty orgId is a known personal session,
  // not "desktop unavailable", unless the account type is an organization
  // plan. Teams and Enterprise sessions may omit orgId and must not be
  // treated as personal, or a valid organization package is discarded.
  const knownPersonalDesktop = Boolean(
    rpcAuth
    && !organizationIdOf(desktopIdentity)
    && !isOrganizationAccountType(rpcAuth?.userType)
  );
  desktopIdentity.known_personal = knownPersonalDesktop;
  desktopIdentity.session_user = rpcAuth && identityString(rpcAuth.id || rpcAuth.accountId || rpcAuth.userId || rpcAuth.uid)
    ? personalDesktopOwnerId(rpcAuth)
    : "";
  const personalDesktopOwner = knownPersonalDesktop ? personalDesktopOwnerId(rpcAuth) : "";
  const desktopSessionUser = rpcAuth && identityString(rpcAuth.id || rpcAuth.accountId || rpcAuth.userId || rpcAuth.uid)
    ? personalDesktopOwnerId(rpcAuth)
    : "";
  const desktopUserConflicts = Boolean(
    credentialUserId
    && desktopSessionUser
    && desktopSessionUser !== `__personal__:${credentialUserId}`,
  );
  const cachedForSelectedAccount = readQoderLimitsCache({ home, nowMs, namespace: cacheNamespace });
  const patEstablishedUser = requestPatOwner
    && identityString(cachedForSelectedAccount?.pat_owner) === requestPatOwner
    ? (usageUserIdOf(cachedForSelectedAccount)
      || (personalOwnerOf(cachedForSelectedAccount)
        ? personalOwnerOf(cachedForSelectedAccount).slice("__personal__:".length)
        : ""))
    : "";
  const patActivityConflicts = Boolean(
    patEstablishedUser
    && desktopSessionUser
    && desktopSessionUser !== `__personal__:${patEstablishedUser}`,
  );
  const tokenEstablishedUser = requestTokenOwner
    && identityString(cachedForSelectedAccount?.token_owner) === requestTokenOwner
    ? identityString(cachedForSelectedAccount?.user_id)
    : "";
  const tokenActivityConflicts = Boolean(
    tokenEstablishedUser
    && desktopSessionUser
    && desktopSessionUser !== `__personal__:${tokenEstablishedUser}`,
  );
  const establishedSelectedUser = credentialUserId || patEstablishedUser || tokenEstablishedUser || "";
  const desktopConflictsWithEstablished = Boolean(
    establishedSelectedUser
    && desktopSessionUser
    && !activityUsersMatch(desktopSessionUser, establishedSelectedUser),
  );
  // A leftover disk organization must not hide a later PAT-named snapshot.
  // A conflicting desktop organization must not outrank the selected personal user.
  localQuotaOptions.preferredOrganizationId = requestPatOwner
    ? ""
    : (desktopIdentity.credential_organization_id
      || (!desktopUserConflicts && !credentialUserId && organizationIdOf(desktopIdentity))
      || "");
  localQuotaOptions.preferredPersonalOwner = establishedSelectedUser
    ? `__personal__:${establishedSelectedUser}`
    : (desktopSessionUser || "");
  if (typeof rpcAuth?.userType === "string" && rpcAuth.userType.trim()) {
    localQuotaOptions.preferredPlanLabel = rpcAuth.userType;
  }
  if (rpcAuth) {
    try {
      const activityTimeoutMs = liveAttemptTimeoutMs(startedAtMs, { providerTimeoutMs });
      if (activityTimeoutMs > 0) {
        const activityFetch = Number.isFinite(activityTimeoutMs)
          ? (url, options = {}) => fetchImpl(url, {
            ...options,
            signal: AbortSignal.timeout(activityTimeoutMs),
          })
          : fetchImpl;
        activityWindow = await fetchQoderActivity(rpcAuth, activityFetch, { nowMs, activityUrl: site.activityUrl });
        if (activityWindow) {
          const activityOwner = personalDesktopOwner
            || organizationIdOf(desktopIdentity)
            || identityString(rpcAuth.orgId)
            || identityString(rpcAuth.organizationId)
            || "";
          const cachedForActivity = readQoderLimitsCache({ home, nowMs, namespace: cacheNamespace });
          // When no credential selects another account, a verified desktop
          // session is the selected owner. A leftover cache organization must
          // not hide that session's Ultimate window.
          const selectedOwner = credentialOrganizationId
            || (organizationIdOf(cachedForActivity)
              && (
                (requestPatOwner && (
                  identityString(cachedForActivity?.pat_owner) === requestPatOwner
                  || (!identityString(cachedForActivity?.pat_owner)
                    && organizationIdOf(cachedForActivity) === desktopIdentity.credential_organization_id)
                ))
                || (requestTokenOwner && (
                  identityString(cachedForActivity?.token_owner) === requestTokenOwner
                  || (!identityString(cachedForActivity?.token_owner)
                    && organizationIdOf(cachedForActivity) === desktopIdentity.credential_organization_id)
                ))
              )
              && organizationIdOf(cachedForActivity))
            || organizationIdOf(desktopIdentity)
            || "";
          // A desktop session for a different organization (or a known personal
          // session) must not overwrite the selected account's Ultimate cache.
          const cookieVerifiedUserForLiveActivity = cookieVerifiedPrimaryUserFromCache(
            requestCookieOwner,
            cachedForActivity,
          );
          const cookieVerifiedOrganizationIdForLiveActivity = cookieVerifiedOrganizationIdFromCache(
            requestCookieOwner,
            cachedForActivity,
          );
          const activityUserConflictsCookie = Boolean(
            cookieVerifiedUserForLiveActivity
            && desktopSessionUser
            && !activityUsersMatch(cookieVerifiedUserForLiveActivity, desktopSessionUser)
          );
          if (organizationIdentitiesConflict({ organization_id: selectedOwner }, { organization_id: activityOwner })
            || (selectedOwner && knownPersonalDesktop)
            || desktopUserConflicts
            || patActivityConflicts
            || tokenActivityConflicts
            || activityUserConflictsCookie) {
            activityWindow = null;
            activityOwnerId = "";
          } else {
            activitySource = "provider-api";
            // Do not inherit the selected CLI organization's ID when the
            // desktop activity itself never established that organization.
            activityOwnerId = activityOwner || "";
            activityCachedAtMs = nowMs;
            activityUserId = desktopSessionUser;
            activityWindow = stampActivityOwner(activityWindow, {
              userId: activityUserId,
              organizationId: activityOwnerId,
            });
            const mayPersistLiveActivity = !hasSelectedCookie
              || (
                activityUsersMatch(cookieVerifiedUserForLiveActivity, desktopSessionUser)
                && cookieAllowsActivityOrganization(
                  cookieVerifiedOrganizationIdForLiveActivity,
                  activityOwnerId,
                )
              );
            if (mayPersistLiveActivity
              && !knownTeamsActivityLacksOrganization(rpcAuth, activityOwnerId, activityWindow)) {
              persistActivity(activityWindow, {
                home, nowMs, namespace: cacheNamespace,
                organizationId: activityOwnerId,
                userId: desktopSessionUser,
                selectedOrganization: hasSelectedCookie
                  ? (canonicalOrganizationId(cookieVerifiedOrganizationIdForLiveActivity) || "")
                  : (credentialOrganizationId
                    || cookieVerifiedOrganizationIdForLiveActivity
                    || ""),
                selectedUser: hasSelectedCookie
                  ? (cookieVerifiedUserForLiveActivity || "")
                  : (credentialUserId || cookieVerifiedUserForLiveActivity || ""),
              });
            }
          }
        }
      }
    } catch (_error) {}
  }
  // A desktop session for a different organization must not leak its Ultimate
  // window onto the selected CLI account, including via an unowned cache.
  if (activityWindow && (
    organizationIdentitiesConflict({ organization_id: credentialOrganizationId }, desktopIdentity)
    || (credentialOrganizationId && knownPersonalDesktop)
    || desktopUserConflicts
    || patActivityConflicts
    || tokenActivityConflicts
  )) {
    activityWindow = null;
    activitySource = null;
    activityOwnerId = "";
    activityUserId = "";
  }
  // Qoder's activity endpoint occasionally succeeds with an empty activities
  // array while the promotion is still active. Treat that as a transient
  // omission, not an authoritative deletion: an activity carries its own
  // expiry, so the last observed window remains valid until reset_at.
  const requestHasIndependentOwner = Boolean(
    requestPatOwner || requestTokenOwner || personalDesktopOwner
    || credentialUserId || credentialOrganizationId || desktopSessionUser
    || organizationIdOf(desktopIdentity),
  );
  const liveActivityEstablishedOrg = canonicalOrganizationId(activityOwnerId)
    || canonicalOrganizationId(activityWindow?.organization_id);
  const liveActivityMissesSelectedOrg = Boolean(
    activityWindow
    && credentialOrganizationId
    && liveActivityEstablishedOrg !== credentialOrganizationId
  );
  const liveTeamsActivityLacksOrganization = Boolean(
    activityWindow
    && activitySource === "provider-api"
    && knownTeamsActivityLacksOrganization(rpcAuth, activityOwnerId, activityWindow)
  );
  const cachedForActivityLookup = readQoderLimitsCache({ home, nowMs, namespace: cacheNamespace });
  const cookiePersonalCache = Boolean(
    hasSelectedCookie
    && requestCookieOwner === identityString(cachedForActivityLookup?.cookie_owner)
    && isPersonalPlan(cachedForActivityLookup)
  );
  const liveActivityConflictsCookiePersonal = Boolean(
    cookiePersonalCache
    && activityWindow
    && activitySource === "provider-api"
    && liveActivityEstablishedOrg
  );
  if ((!activityWindow || liveActivityMissesSelectedOrg || liveTeamsActivityLacksOrganization
      || liveActivityConflictsCookiePersonal || cookiePersonalCache)
    && !desktopUserConflicts && !patActivityConflicts && !tokenActivityConflicts
    && !(diskCredentialsUnresolved && !requestHasIndependentOwner)) {
    const cachedForActivity = cachedForActivityLookup;
    const activityLookupId = cookiePersonalCache
      ? undefined
      : credentialOrganizationId
      || (organizationIdOf(cachedForActivity)
        && (
          (requestPatOwner && (
            identityString(cachedForActivity?.pat_owner) === requestPatOwner
            || (!identityString(cachedForActivity?.pat_owner)
              && organizationIdOf(cachedForActivity) === desktopIdentity.credential_organization_id)
          ))
          || (requestTokenOwner && (
            identityString(cachedForActivity?.token_owner) === requestTokenOwner
            || (!identityString(cachedForActivity?.token_owner)
              && organizationIdOf(cachedForActivity) === desktopIdentity.credential_organization_id)
          ))
        )
        && organizationIdOf(cachedForActivity))
      || (knownPersonalDesktop ? "" : organizationIdOf(desktopIdentity))
      || undefined;
    const cookieVerifiedUserForActivity = (requestCookieOwner
      && requestCookieOwner === identityString(cachedForActivity?.cookie_owner))
      ? (usageUserIdOf(cachedForActivity) || personalOwnerOf(cachedForActivity))
      : "";
    const activityLookupUser = credentialUserId || patEstablishedUser || tokenEstablishedUser
      || cookieVerifiedUserForActivity
      || (!cliCredentialIsSelected({
        requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId,
      }) ? desktopSessionUser : "")
      || "";
    const activityRecord = readQoderActivityRecord({
      home, nowMs, namespace: cacheNamespace,
      organizationId: activityLookupId,
      userId: activityLookupUser,
    });
    const diskActivityWindow = activityRecord?.window || null;
    if (diskActivityWindow) {
      const recordOrg = canonicalOrganizationId(activityRecord.organizationId)
        || canonicalOrganizationId(diskActivityWindow.organization_id);
      const recordMatchesSelected = !credentialOrganizationId || recordOrg === credentialOrganizationId;
      if (!activityWindow
        || (liveActivityMissesSelectedOrg && recordMatchesSelected)
        || (liveTeamsActivityLacksOrganization && recordMatchesSelected)
        || liveActivityConflictsCookiePersonal) {
        activityWindow = diskActivityWindow;
        activitySource = "disk-cache";
        activityOwnerId = organizationIdOf(activityWindow) || activityRecord.organizationId || activityLookupId || "";
        activityUserId = identityString(activityWindow.user_id);
        activityCachedAtMs = activityRecord.cachedAtMs;
      }
    }
  }
  // A verified desktop session must not adopt another user's usage payload.
  if (rpcUsage && desktopSessionUser && usageUserIdOf(rpcUsage)
    && !activityUsersMatch(usageUserIdOf(rpcUsage), desktopSessionUser)) {
    rpcUsage = null;
  }
  if (rpcUsage && knownPersonalDesktop && (
    organizationIdOf(rpcUsage)
    || rpcUsage.organization_quota === true
    || isOrganizationAccountType(rpcUsage.plan_label)
  )) {
    rpcUsage = null;
  }
  if (rpcUsage && organizationIdentitiesConflict(rpcUsage, desktopIdentity)
    && (organizationIdOf(desktopIdentity) || knownPersonalDesktop)) {
    rpcUsage = null;
  }
  if (rpcUsage) {
    if (!rpcUsage.plan_label && typeof rpcAuth?.userType === "string") {
      rpcUsage.plan_label = rpcAuth.userType;
    }
    if (isPersonalPlan(rpcUsage) && personalDesktopOwner && !rpcUsage.personal_owner) {
      rpcUsage.personal_owner = personalDesktopOwner;
    }
    if (!rpcUsage.organization_id && rpcAuth && organizationIdOf(desktopIdentity)
      && !isPersonalPlan(rpcUsage)
      && !personalOwnerOf(rpcUsage)) {
      rpcUsage.organization_id = organizationIdOf(desktopIdentity);
    }
    if (!usageUserIdOf(rpcUsage) && desktopSessionUser
      && !(knownPersonalDesktop && (
        rpcUsage.organization_quota === true
        || organizationIdOf(rpcUsage)
        || isOrganizationAccountType(rpcUsage.plan_label)
      ))) {
      const sessionUser = desktopSessionUser.startsWith("__personal__:")
        ? desktopSessionUser.slice("__personal__:".length)
        : desktopSessionUser;
      if (sessionUser) rpcUsage.user_id = sessionUser;
    }
    // An unverified desktop session must not inherit the selected CLI
    // organization. Doing so would persist its windows under that org.
    if (activityWindow && activityCompatibleWithResult(rpcUsage, activityOwnerId, personalDesktopOwner, "", activityUserId)
      && cookieAllowsActivityAttachment(
        hasSelectedCookie,
        cookieVerifiedPrimaryUserFromCache(requestCookieOwner, readQoderLimitsCache({ home, nowMs, namespace: cacheNamespace })),
        activityUserId,
        desktopSessionUser,
        activitySource,
      )
      && (activitySource !== "disk-cache"
        || selectedCredentialAllowsNamedActivity(
          activityUserId,
          credentialUserId || establishedSelectedUser || "",
          { requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId },
        ))) {
      attachActivityWindow(rpcUsage, activityWindow, activityCachedAtMs, activitySource, {
        userId: activityUserId,
        organizationId: activityOwnerId,
      });
    }
    rpcUsage.source = rpcUsage.secondary_window
      ? `local-ipc+${activitySource === "disk-cache" ? "cached-activity" : "provider-api"}`
      : "local-ipc";
    ipcOwnerVerified = Boolean(rpcAuth && (organizationIdOf(desktopIdentity) || knownPersonalDesktop));
    if (requestTokenOwner && !identityString(rpcUsage.token_owner)
      && (usageUserIdOf(rpcUsage) || personalOwnerOf(rpcUsage))) {
      const cachedForTokenStamp = readQoderLimitsCache({ home, nowMs, namespace: cacheNamespace });
      const priorToken = identityString(cachedForTokenStamp?.token_owner);
      const tokenLinkedToIpc = Boolean(
        (credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(rpcUsage) || personalOwnerOf(rpcUsage)))
        || (priorToken === requestTokenOwner
          && (
            activityUsersMatch(cachedForTokenStamp?.user_id, usageUserIdOf(rpcUsage))
            || (
              organizationIdOf(cachedForTokenStamp)
              && organizationIdOf(cachedForTokenStamp) === organizationIdOf(rpcUsage)
              && !usageUserIdOf(rpcUsage)
              && !personalOwnerOf(rpcUsage)
              && !identityString(cachedForTokenStamp?.user_id)
            )
          ))
        || (
          credentialOrganizationId && organizationIdOf(rpcUsage) === credentialOrganizationId
          && !usageUserIdOf(rpcUsage) && !personalOwnerOf(rpcUsage)
        ),
      );
      if (tokenLinkedToIpc
        && !namedIdentityConflictsWithTokenOwnedCache(rpcUsage, cachedForTokenStamp, requestTokenOwner)
        && !usageUserIdsConflict(rpcUsage, cachedForTokenStamp)
        && !personalOwnersConflict(rpcUsage, cachedForTokenStamp)
        && (!priorToken || priorToken === requestTokenOwner)) {
        rpcUsage.token_owner = requestTokenOwner;
      }
    }
    const ipcMatchesCredentials = ipcOwnerVerified
      && !organizationIdentitiesConflict(
        { organization_id: credentialOrganizationId },
        rpcUsage,
      ) && !(credentialOrganizationId && (knownPersonalDesktop || isPersonalPlan(rpcUsage)))
      && !(credentialUserId
        && personalDesktopOwner
        && personalDesktopOwner.startsWith("__personal__:")
        && personalDesktopOwner !== `__personal__:${credentialUserId}`)
      && !desktopUserConflicts
      && !ipcPersonalConflictsWithSelected(rpcUsage, credentialUserId);
    if (rpcUsage.tertiary_window && !rpcUsage.tertiary_window.observed_at) {
      rpcUsage.tertiary_window = stampWindowObservedAt(rpcUsage.tertiary_window, nowMs);
    }
    if (rpcUsage.primary_window && (rpcUsage.primary_window.limit_credits > 0
      || rpcUsage.primary_window.limit_credits === 0)
      && !rpcUsage.primary_window.observed_at) {
      rpcUsage.primary_window = stampWindowObservedAt(rpcUsage.primary_window, nowMs);
    }
    if (rpcUsage.primary_window?.limit_credits > 0) {
      // A PAT-selected poll must still attempt the PAT exchange. Desktop IPC
      // can otherwise return another account's quota without contacting the PAT.
      if (ipcMatchesCredentials && !requestPatOwner) {
        const cachedForIpc = readQoderLimitsCache({ home, nowMs, namespace: cacheNamespace });
        const tokenOwnedByRequest = Boolean(
          requestTokenOwner
          && identityString(cachedForIpc?.token_owner) === requestTokenOwner,
        );
        const tokenCacheUser = usageUserIdOf(cachedForIpc) || (
          personalOwnerOf(cachedForIpc) ? personalOwnerOf(cachedForIpc).slice("__personal__:".length) : ""
        );
        const ipcConflictsWithTokenOwnedCache = Boolean(
          tokenOwnedByRequest
          && (
            usageUserIdsConflict(rpcUsage, cachedForIpc)
            || personalOwnersConflict(rpcUsage, cachedForIpc)
            || (tokenCacheUser && desktopSessionUser
              && desktopSessionUser !== `__personal__:${tokenCacheUser}`)
          ),
        );
        const localForIpc = readQoderLocalQuotaWithAge(localQuotaOptions);
        const tokenFingerprintMismatch = Boolean(
          requestTokenOwner
          && identityString(cachedForIpc?.token_owner)
          && cachedForIpc.token_owner !== requestTokenOwner,
        );
        const ipcOwnsCache = !organizationIdOf(cachedForIpc)
          || organizationIdOf(rpcUsage) === organizationIdOf(cachedForIpc);
        const cookieVerifiedPrimaryUserForIpc = cookieVerifiedPrimaryUserFromCache(
          requestCookieOwner,
          cachedForIpc,
        );
        const cookieConflictsIpcMember = cookieVerifiedConflictsMemberPrimary(
          rpcUsage,
          cookieVerifiedPrimaryUserForIpc,
        );
        const cookieVerifiedOrganizationIdForIpc = cookieVerifiedOrganizationIdFromCache(
          requestCookieOwner,
          cachedForIpc,
        );
        const cookieConflictsIpcOrganization = cookieVerifiedConflictsForeignOrganization(
          rpcUsage,
          cookieVerifiedOrganizationIdForIpc,
        ) || cookieVerifiedConflictsUnmatchedSharedPrimary(
          rpcUsage,
          cookieVerifiedPrimaryUserForIpc,
          cookieVerifiedOrganizationIdForIpc,
        );
        if (ipcOwnsCache && !ipcConflictsWithTokenOwnedCache && !tokenFingerprintMismatch
          && !desktopConflictsWithEstablished
          && !cookieConflictsIpcMember
          && !cookieConflictsIpcOrganization
          && !(hasSelectedCookie && !cookieVerifiedPrimaryUserForIpc)
          && !(requestTokenOwner && identityString(rpcUsage.token_owner) !== requestTokenOwner)) {
          applyCookieVerifiedWindowFilter(rpcUsage, cookieVerifiedPrimaryUserForIpc, {
            requestCookieOwner,
            desktopSessionUser,
            cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdForIpc,
          });
          adoptCookieVerifiedIdentityForSharedPrimary(rpcUsage, cookieVerifiedPrimaryUserForIpc, {
            requestCookieOwner,
            cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdForIpc,
          });
          selectNewestCompatibleAddOn(rpcUsage, [cachedForIpc, localForIpc?.limits], nowMs, desktopIdentity, cachedForIpc, personalDesktopOwner);
          applyCookieVerifiedWindowFilter(rpcUsage, cookieVerifiedPrimaryUserForIpc, {
            requestCookieOwner,
            desktopSessionUser,
            cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdForIpc,
          });
          if (cachedForIpc?.secondary_window?.limit_credits > 0) {
            const cachedActivityUser = cachedForIpc.secondary_window.user_id || "";
            const windowOrg = identityString(cachedForIpc.secondary_window.organization_id);
            const rowOrg = organizationIdOf(cachedForIpc);
            const liveOrg = organizationIdOf(rpcUsage);
            const liveUser = usageUserIdOf(rpcUsage)
              || (desktopSessionUser
                ? (desktopSessionUser.startsWith("__personal__:")
                  ? desktopSessionUser.slice("__personal__:".length)
                  : desktopSessionUser)
                : "");
            const orgConflict = Boolean(
              (windowOrg && rowOrg && windowOrg !== rowOrg)
              || (windowOrg && liveOrg && windowOrg !== liveOrg)
              || (rowOrg && liveOrg && !windowOrg && rowOrg !== liveOrg)
            );
            const ownersCompatible = Boolean(
              cachedActivityUser
              && liveUser
              && activityUsersMatch(liveUser, cachedActivityUser)
            );
            const cachedActivityOrg = canonicalOrganizationId(windowOrg) || canonicalOrganizationId(rowOrg);
            const personalToPersonal = Boolean(
              isPersonalPlan(rpcUsage)
              && isPersonalPlan(cachedForIpc)
              && ownersCompatible
              && !liveOrg
              && !cachedActivityOrg
            );
            const orgsCompatible = personalToPersonal || Boolean(
              !isPersonalPlan(rpcUsage)
              && liveOrg
              && cachedActivityOrg
              && liveOrg === cachedActivityOrg
              && !orgConflict
            );
            if (ownersCompatible && orgsCompatible
              && cookieAllowsEmbeddedActivity(cachedForIpc, {
                selectedUser: liveUser,
                hasSelectedCookie,
                requestCookieOwner,
                cookieVerifiedPrimaryUser: cookieVerifiedPrimaryUserForIpc,
                requestPatOwner,
                requestTokenOwner,
                credentialOrganizationId,
                credentialUserId,
              })) {
              const copied = { ...cachedForIpc.secondary_window };
              if (!copied.observed_at && !Number.isFinite(copied._fileObservedAtMs)) {
                const writeAt = snapshotWriteAtMs(cachedForIpc);
                if (Number.isFinite(writeAt)) {
                  copied.observed_at = new Date(writeAt).toISOString();
                }
              }
              // Compare with a standalone window already attached above so a
              // newer embedded 40 is not skipped in favor of an older 50.
              attachActivityWindow(rpcUsage, copied, Date.parse(copied.observed_at || "")
                || snapshotWriteAtMs(cachedForIpc), "disk-cache", {
                userId: cachedActivityUser,
                organizationId: windowOrg || rowOrg || liveOrg,
              });
            }
          }
          if (!rpcUsage.cached_at && !rpcUsage._cacheWrittenAt) {
            rpcUsage.cached_at = new Date(nowMs).toISOString();
          }
          if (shouldWriteLiveLimits(rpcUsage, cachedForIpc, nowMs)
            && !unidentifiedLiveMustNotWrite(rpcUsage, {
              ownerVerified: ipcOwnerVerified,
              requestPatOwner,
              requestTokenOwner,
              credentialUserId,
              credentialOrganizationId,
              cachedLimits: cachedForIpc,
            })) {
            if (hasSelectedCookie && requestCookieOwner) {
              stampCookieOrganizationId(rpcUsage, requestCookieOwner, cachedForIpc);
            }
            persistLimits(rpcUsage, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
          }
          if (activityWindow && activitySource === "provider-api"
            && !knownTeamsActivityLacksOrganization(rpcAuth, activityOwnerId, activityWindow)) {
            const cookieOrgForWrite = cookieVerifiedOrganizationIdFromCache(requestCookieOwner, cachedForIpc);
            const cookieUserForWrite = cookieVerifiedPrimaryUserFromCache(requestCookieOwner, cachedForIpc);
            const mayPersistIpcActivity = !hasSelectedCookie
              || (
                activityUsersMatch(cookieUserForWrite, activityUserId || desktopSessionUser)
                && cookieAllowsActivityOrganization(
                  cookieOrgForWrite,
                  activityOwnerId || activityWindow?.organization_id,
                )
              );
            const ipcVerifiedOrg = organizationIdOf(rpcUsage)
              || canonicalOrganizationId(activityOwnerId)
              || canonicalOrganizationId(activityWindow?.organization_id)
              || "";
            const liveActivityOrg = canonicalOrganizationId(activityOwnerId)
              || canonicalOrganizationId(activityWindow?.organization_id);
            const selectedOrganization = hasSelectedCookie
              ? (canonicalOrganizationId(cookieOrgForWrite) || "")
              : ipcVerifiedOrg;
            if (mayPersistIpcActivity && ipcVerifiedOrg && liveActivityOrg && ipcVerifiedOrg === liveActivityOrg) {
              persistActivity(activityWindow, {
                home, nowMs, namespace: cacheNamespace,
                organizationId: activityOwnerId,
                userId: activityUserId,
                selectedOrganization,
                selectedUser: hasSelectedCookie
                  ? (cookieUserForWrite || credentialUserId || "")
                  : (usageUserIdOf(rpcUsage) || credentialUserId || ""),
              });
            }
          }
          return rpcUsage;
        }
        // An unverified or foreign IPC snapshot must not overwrite a known
        // organization's cache or skip the selected account's live CLI.
      }
    }
    // A 0/0 IPC result is not authoritative and must not inherit cache or
    // write a 0/0 snapshot before the live CLI attempt and cookie fallback.
  }

  let cliError = null;
  if (cliLimitsRequest) {
    const timeoutMs = liveAttemptTimeoutMs(startedAtMs, {
      providerTimeoutMs,
      ceilingMs: cliTimeoutMs ?? DEFAULT_CLI_ATTEMPT_TIMEOUT_MS,
    });
    if (timeoutMs > 0) {
      try {
        const cliUsage = await cliLimitsRequest({
          home,
          env,
          fetchImpl,
          normalizeRpcUsage: normalizeQoderRpcUsage,
          timeoutMs,
          preloadedCredentials: selectedPat ? preloadedCredentials : sharedCredentials,
          preloadedPat: selectedPat,
        });
        if (cliUsage) {
          if (credentialOrganizationId && !cliUsage.organization_id && !isPersonalPlan(cliUsage)) {
            cliUsage.organization_id = credentialOrganizationId;
          }
          const liveOrg = organizationIdOf(cliUsage);
          if (liveOrg && localQuotaOptions.preferredOrganizationId !== liveOrg) {
            localQuotaOptions.preferredOrganizationId = liveOrg;
          }
          if (cliUsage.tertiary_window && !cliUsage.tertiary_window.observed_at
            && !Number.isFinite(cliUsage.tertiary_window._fileObservedAtMs)) {
            cliUsage.tertiary_window = stampWindowObservedAt(cliUsage.tertiary_window, nowMs);
          }
          const patOwner = requestPatOwner;
          const patIdentifiedOrganization = organizationIdOf(cliUsage);
          if (patOwner) cliUsage.pat_owner = patOwner;
          const tokenOwner = !patOwner
            ? tokenOwnerFromFingerprint(diskCliIdentity.tokenFingerprint)
            : "";
          if (tokenOwner) cliUsage.token_owner = tokenOwner;
          if (isPersonalPlan(cliUsage)) {
            if (!identityString(cliUsage.personal_owner).startsWith("__personal__:")) {
              if (credentialUserId) cliUsage.personal_owner = `__personal__:${credentialUserId}`;
              else if (patOwner && !cliUsage.personal_owner) cliUsage.personal_owner = patOwner;
            }
          }
          if (!usageUserIdOf(cliUsage)) {
            const inferredUser = credentialUserId || patEstablishedUser || tokenEstablishedUser;
            if (inferredUser) cliUsage.user_id = inferredUser;
          }
          const liveUser = usageUserIdOf(cliUsage) || credentialUserId || patEstablishedUser || tokenEstablishedUser;
          if (liveUser) localQuotaOptions.preferredPersonalOwner = `__personal__:${liveUser}`;
          const cliDesktopUserConflicts = Boolean(
            desktopUserConflicts
            || (desktopSessionUser && liveUser && desktopSessionUser !== `__personal__:${liveUser}`),
          );
          const cliPersonalOwner = isPersonalPlan(cliUsage)
            ? (cliUsage.personal_owner || "")
            : "";
          const cachedForCli = readQoderLimitsCache({ home, nowMs, namespace: cacheNamespace });
          const localForCli = readQoderLocalQuotaWithAge(localQuotaOptions);
          if (!(cliUsage.primary_window?.limit_credits > 0)) {
            mergeEmptyPrimaryWithOrganization(cliUsage, {
              home, nowMs, namespace: cacheNamespace, localQuotaOptions, activityWindow, activitySource,
              desktopIdentity, personalDesktopOwner: cliPersonalOwner, addOnSources: cliDesktopUserConflicts ? [] : [rpcUsage],
              preloadedLocalScan: localForCli,
              requestPatOwner: patOwner,
              requestTokenOwner: tokenOwner,
              diskCredentialsUnresolved,
              credentialUserId,
              credentialOrganizationId,
            });
            // A PAT fingerprint on an adopted organization is not proof that
            // this PAT belongs to that org. Keep the stamp only when the live
            // usage already named the organization.
            if (!patIdentifiedOrganization && organizationIdOf(cliUsage)) {
              delete cliUsage.pat_owner;
            }
          } else {
            if (cliUsage.primary_window && !cliUsage.primary_window.observed_at) {
              cliUsage.primary_window = stampWindowObservedAt(cliUsage.primary_window, nowMs);
            }
            selectNewestCompatibleAddOn(cliUsage, [cachedForCli, cliDesktopUserConflicts ? null : rpcUsage, localForCli?.limits], nowMs, desktopIdentity, cachedForCli, cliPersonalOwner, diskCredentialsUnresolved);
            if (cliUsage.tertiary_window && !cliUsage.tertiary_window.observed_at
              && !Number.isFinite(cliUsage.tertiary_window._fileObservedAtMs)) {
              cliUsage.tertiary_window = stampWindowObservedAt(cliUsage.tertiary_window, nowMs);
            }
          }
          dropInheritedAddOnForSelectedUser(cliUsage, credentialUserId || establishedSelectedUser || "");
          const adoptedCacheOwner = cliUsage._adoptedCachePrimary
            && !organizationIdOf(cliUsage)
            && organizationIdOf(cachedForCli)
            ? organizationIdOf(cachedForCli)
            : "";
          delete cliUsage._adoptedCachePrimary;
          // A live PAT must not inherit the desktop session's personal owner.
          const cliActivitySelectedUser = credentialUserId || establishedSelectedUser || usageUserIdOf(cliUsage) || "";
          const cliHasOrganization = Boolean(organizationIdOf(cliUsage) || adoptedCacheOwner);
          const cliCredentialCtx = { requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId };
          if (!cliUsage.secondary_window && cachedForCli?.secondary_window?.limit_credits > 0) {
            const cachedActivityUser = cachedForCli.secondary_window.user_id || "";
            const windowOrg = identityString(cachedForCli.secondary_window.organization_id);
            const rowOrg = organizationIdOf(cachedForCli);
            // The window's own organization wins. A conflicting row org must
            // not override it or authorize a copy onto a different live org.
            const orgConflict = Boolean(
              (windowOrg && rowOrg && windowOrg !== rowOrg)
              || (windowOrg && (organizationIdOf(cliUsage) || adoptedCacheOwner)
                && windowOrg !== (organizationIdOf(cliUsage) || adoptedCacheOwner))
            );
            const cachedActivityOrg = windowOrg || rowOrg;
            const liveOrg = organizationIdOf(cliUsage) || adoptedCacheOwner;
            const liveUser = usageUserIdOf(cliUsage);
            const ownerConflict = Boolean(
              cachedActivityUser && liveUser
              && !activityUsersMatch(liveUser, cachedActivityUser)
            ) || Boolean(
              liveUser && cliActivitySelectedUser
              && !activityUsersMatch(liveUser, cliActivitySelectedUser)
            );
            // Use only the embedded window's own owner. Do not copy a Teams
            // Ultimate onto a personal or org-less result, or an unowned window.
            const ownersCompatible = Boolean(
              cachedActivityUser
              && cliActivitySelectedUser
              && activityUsersMatch(cliActivitySelectedUser, cachedActivityUser)
              && !ownerConflict
            );
            const personalToPersonal = Boolean(
              isPersonalPlan(cliUsage)
              && isPersonalPlan(cachedForCli)
              && ownersCompatible
              && !canonicalOrganizationId(liveOrg)
              && !canonicalOrganizationId(cachedActivityOrg)
            );
            const orgsCompatible = personalToPersonal || Boolean(
              !isPersonalPlan(cliUsage)
              && liveOrg
              && cachedActivityOrg
              && liveOrg === cachedActivityOrg
              && !orgConflict
            );
            if (ownersCompatible && orgsCompatible
              && cookieAllowsEmbeddedActivity(cachedForCli, {
                selectedUser: cliActivitySelectedUser,
                requestPatOwner,
                requestTokenOwner,
                credentialOrganizationId,
                credentialUserId,
              })) {
              const copied = { ...cachedForCli.secondary_window };
              if (!identityString(copied.organization_id) && organizationIdOf(cachedForCli)) {
                copied.organization_id = organizationIdOf(cachedForCli);
              }
              if (!copied.observed_at && !Number.isFinite(copied._fileObservedAtMs)) {
                const writeAt = snapshotWriteAtMs(cachedForCli);
                if (Number.isFinite(writeAt)) {
                  copied.observed_at = new Date(writeAt).toISOString();
                }
              }
              cliUsage.secondary_window = copied;
            }
          }
          const cliEstablishedOrg = organizationIdOf(cliUsage) || adoptedCacheOwner || "";
          const currentActivityOrg = canonicalOrganizationId(activityOwnerId)
            || canonicalOrganizationId(activityWindow?.organization_id);
          const cliEstablishedUser = usageUserIdOf(cliUsage) || credentialUserId || establishedSelectedUser || "";
          const currentActivityUser = activityUserId || "";
          const cliActivityUserMismatch = Boolean(
            cliEstablishedUser && currentActivityUser
            && !activityUsersMatch(currentActivityUser, cliEstablishedUser)
          );
          const shouldRetryCliActivity = (
            cliEstablishedOrg && (
              !activityWindow
              || currentActivityOrg !== cliEstablishedOrg
              || cliActivityUserMismatch
            )
          ) || (
            !cliEstablishedOrg && isPersonalPlan(cliUsage) && cliEstablishedUser
            && (!activityWindow || cliActivityUserMismatch || currentActivityOrg)
          );
          if (shouldRetryCliActivity) {
            const cliActivityRecord = readQoderActivityRecord({
              home, nowMs, namespace: cacheNamespace,
              organizationId: cliEstablishedOrg || undefined,
              userId: cliEstablishedUser || activityUserId,
            });
            const cliDiskWindow = cliActivityRecord?.window || null;
            const cliRecordOrg = canonicalOrganizationId(cliActivityRecord?.organizationId)
              || canonicalOrganizationId(cliDiskWindow?.organization_id);
            const cliRecordUser = identityString(cliDiskWindow?.user_id);
            const orgCompatible = cliEstablishedOrg
              ? cliRecordOrg === cliEstablishedOrg
              : !cliRecordOrg;
            const userCompatible = !cliEstablishedUser
              || (cliRecordUser && activityUsersMatch(cliRecordUser, cliEstablishedUser));
            if (cliDiskWindow && orgCompatible && userCompatible) {
              activityWindow = cliDiskWindow;
              activitySource = "disk-cache";
              activityOwnerId = organizationIdOf(activityWindow)
                || cliActivityRecord.organizationId
                || cliEstablishedOrg
                || "";
              activityUserId = cliRecordUser;
              activityCachedAtMs = cliActivityRecord.cachedAtMs;
            }
          }
          const cliAllowsDiskActivity = activitySource !== "disk-cache"
            || selectedCredentialAllowsCachedActivity(
              activityUserId,
              cliActivitySelectedUser,
              cliCredentialCtx,
              cliHasOrganization,
            );
          if (activityWindow && activityCompatibleWithResult(
            cliUsage,
            activityOwnerId,
            identityString(cliUsage.personal_owner) ? personalDesktopOwner : "",
            organizationIdOf(cliUsage) || adoptedCacheOwner,
            activityUserId,
            "",
            activitySource === "disk-cache" && isPersonalPlan(cliUsage) && !canonicalOrganizationId(activityOwnerId),
          )
            && cliAllowsDiskActivity) {
            attachActivityWindow(cliUsage, activityWindow, activityCachedAtMs, activitySource, {
        userId: activityUserId,
        organizationId: activityOwnerId,
      });
            cliUsage.source += activitySource === "disk-cache" ? "+cached-activity" : "+activity";
            if (activitySource === "provider-api") {
              const cliVerifiedOrg = organizationIdOf(cliUsage) || adoptedCacheOwner || "";
              const liveActivityOrg = canonicalOrganizationId(activityOwnerId)
                || canonicalOrganizationId(activityWindow?.organization_id);
              if (cliVerifiedOrg && liveActivityOrg && cliVerifiedOrg === liveActivityOrg) {
                persistActivity(activityWindow, {
                  home, nowMs, namespace: cacheNamespace,
                  organizationId: activityOwnerId,
                  userId: activityUserId,
                  selectedOrganization: cliVerifiedOrg,
                  selectedUser: usageUserIdOf(cliUsage) || credentialUserId || "",
                });
              }
            }
          } else if (cliUsage.secondary_window && !organizationIdOf(cliUsage) && activityOwnerId) {
            const keepPersonalCopy = isPersonalPlan(cliUsage)
              && identityString(cliUsage.secondary_window.user_id)
              && usageUserIdOf(cliUsage)
              && activityUsersMatch(usageUserIdOf(cliUsage), cliUsage.secondary_window.user_id)
              && !canonicalOrganizationId(cliUsage.secondary_window.organization_id);
            if (!keepPersonalCopy) delete cliUsage.secondary_window;
          }
          if (shouldWriteLiveLimits(cliUsage, cachedForCli, nowMs)) {
            const writePersonalOwner = isPersonalPlan(cliUsage)
              ? (cliUsage.personal_owner || (credentialUserId ? `__personal__:${credentialUserId}` : ""))
              : "";
            persistLimits(cliUsage, { home, nowMs, namespace: cacheNamespace, personalOwner: writePersonalOwner });
          }
          return cliUsage;
        }
      } catch (error) {
        cliError = error;
        if (error?.organizationId && !cliError.liveOrganizationId) {
          cliError.liveOrganizationId = error.organizationId;
        }
      }
    }
  }

  // A 0.4.x desktop app refreshes its main.log summary whenever the account
  // page reloads, so the newest line can be newer than the last-good cache.
  // Compare the summary's own timestamp against the cache instead of always
  // trusting the cache: only a parseable line timestamp may win, and files
  // last written before the cache are skipped without a scan. Without a valid
  // cache there is nothing to compare against, so the summary defers to the
  // live manual-cookie session below and only serves as its fallback.
  const tokenHasEstablishedIdentity = Boolean(
    requestTokenOwner
    && identityString(cachedForSelectedAccount?.token_owner) === requestTokenOwner
    && (identityString(cachedForSelectedAccount?.user_id) || organizationIdOf(cachedForSelectedAccount)),
  );
  const tokenEstablishedOrg = tokenHasEstablishedIdentity
    ? organizationIdOf(cachedForSelectedAccount)
    : "";
  const liveIdentity = {
    organization_id: identityString(cliError?.organizationId)
      || identityString(cliError?.liveOrganizationId)
      || credentialOrganizationId
      || tokenEstablishedOrg
      || (!requestPatOwner && !desktopUserConflicts && !tokenHasEstablishedIdentity && rpcAuth && (
        identityString(rpcAuth.orgId) || identityString(rpcAuth.organizationId)
      ))
      || "",
  };
  if (organizationIdOf(liveIdentity) && localQuotaOptions.preferredOrganizationId !== organizationIdOf(liveIdentity)) {
    localQuotaOptions.preferredOrganizationId = organizationIdOf(liveIdentity);
  }
  const cachedLimits = readQoderLimitsCache({ home, nowMs, namespace: cacheNamespace });
  const ipcLive = rpcUsage && (logHasUsableWindow(rpcUsage) || rpcUsage.primary_window)
    ? rpcUsage
    : null;
  const ipcForCache = ipcLive
    && !desktopUserConflicts
    && !desktopConflictsWithEstablished
    && !namedIdentityConflictsWithSelectedOwnedCache(ipcLive, cachedLimits, requestPatOwner, requestTokenOwner)
    && !organizationIdentitiesConflict(liveIdentity, ipcLive)
    && !(credentialOrganizationId && (knownPersonalDesktop || (ipcOwnerVerified && isPersonalPlan(ipcLive))))
    && !ipcPersonalConflictsWithSelected(ipcLive, credentialUserId)
    && !(personalOwnerOf(cachedLimits)
      && credentialUserId
      && personalOwnerOf(cachedLimits) === `__personal__:${credentialUserId}`
      && personalOwnersConflict(ipcLive, cachedLimits))
    ? ipcLive
    : null;
  const primaryServable = cachedLimits?.primary_window?.limit_credits > 0
    && !organizationWindowUnusable(
      cachedLimits,
      nowMs,
      cachedLimits.primary_window?._fileObservedAtMs,
    );
  const addonServable = cachedLimits?.tertiary_window?.limit_credits > 0
    && !windowUnusable(
      cachedLimits.tertiary_window,
      nowMs,
      windowObservedAtMs(
        cachedLimits.tertiary_window,
        cachedLimits.tertiary_window._fileObservedAtMs
          ?? snapshotWriteAtMs(cachedLimits)
          ?? Date.parse(cachedLimits.cached_at || ""),
      ),
    );
  const activityServable = cachedLimits?.secondary_window?.limit_credits > 0
    && !windowUnusable(
      cachedLimits.secondary_window,
      nowMs,
      windowObservedAtMs(
        cachedLimits.secondary_window,
        cachedLimits.secondary_window._fileObservedAtMs
          ?? snapshotWriteAtMs(cachedLimits)
          ?? Date.parse(cachedLimits.cached_at || ""),
      ),
    );
  const fallbackPersonalOwner = requestPersonalOwner(
    env, envPrefix, personalDesktopOwner, credentialUserId, preloadedPat,
  );
  const emptyPersonalServable = Boolean(cachedLimits?.primary_window)
    && cachedLimits.primary_window.limit_credits === 0
    && cachedLimits.organization_quota !== true
    && !windowUnusable(
      cachedLimits.primary_window,
      nowMs,
      windowObservedAtMs(
        cachedLimits.primary_window,
        cachedLimits.primary_window._fileObservedAtMs ?? Date.parse(cachedLimits.cached_at || ""),
      ),
    );
  const cookieCacheIndependentlyVerified = Boolean(
    (requestPatOwner && identityString(cachedLimits?.pat_owner) === requestPatOwner)
    || (requestTokenOwner && identityString(cachedLimits?.token_owner) === requestTokenOwner)
    || (credentialOrganizationId && organizationIdOf(cachedLimits) === credentialOrganizationId
      && (cachedLimits.organization_quota === true
        || (!usageUserIdOf(cachedLimits) && !personalOwnerOf(cachedLimits))))
    || (credentialUserId && usageUserIdOf(cachedLimits)
      && activityUsersMatch(credentialUserId, usageUserIdOf(cachedLimits))),
  );
  const servableCache = cachedLimits
    && !(hasSelectedCookie
      && identityString(cachedLimits.cookie_owner) !== requestCookieOwner
      && !cookieCacheIndependentlyVerified)
    && !(identityString(cachedLimits.cookie_owner)
      && !hasSelectedCookie
      && (requestPatOwner || requestTokenOwner || credentialUserId || credentialOrganizationId)
      && !(credentialOrganizationId && organizationIdOf(cachedLimits) === credentialOrganizationId)
      && !(credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(cachedLimits))))
    && !(hasSelectedCookie
      && (identityString(cachedLimits.pat_owner) || identityString(cachedLimits.token_owner))
      && !requestPatOwner && !requestTokenOwner)
    && !(diskCredentialsUnresolved
      && !requestPatOwner && !requestTokenOwner && !personalDesktopOwner
      && !credentialUserId && !credentialOrganizationId
      && !(organizationIdOf(desktopIdentity)
        && organizationIdOf(cachedLimits) === organizationIdOf(desktopIdentity)
        && !identityString(cachedLimits.pat_owner)
        && !identityString(cachedLimits.token_owner)
        && (
          !personalOwnerOf(cachedLimits)
          || (desktopSessionUser && activityUsersMatch(personalOwnerOf(cachedLimits), desktopSessionUser))
        )
        && (
          !usageUserIdOf(cachedLimits)
          || (desktopSessionUser && activityUsersMatch(usageUserIdOf(cachedLimits), desktopSessionUser))
        ))
      && (identityString(cachedLimits.pat_owner)
        || identityString(cachedLimits.token_owner)
        || usageUserIdOf(cachedLimits)
        || personalOwnerOf(cachedLimits)
        || organizationIdOf(cachedLimits)))
    && !organizationIdentitiesConflict(liveIdentity, cachedLimits)
    && !teamsPlanConflictsWithPersonalSession(cachedLimits, knownPersonalDesktop, rpcAuth, credentialOrganizationId)
    && !(organizationIdOf(liveIdentity) && !organizationIdOf(cachedLimits)
      && !(hasSelectedCookie
        && requestCookieOwner === identityString(cachedLimits.cookie_owner)
        && isPersonalPlan(cachedLimits)))
    && !(personalDesktopOwner && isPersonalPlan(cachedLimits)
      && identityString(cachedLimits.personal_owner) !== personalDesktopOwner
      && !(credentialUserId
        && identityString(cachedLimits.personal_owner) === `__personal__:${credentialUserId}`)
      && !(requestPatOwner && identityString(cachedLimits.pat_owner) === requestPatOwner)
      && !(requestTokenOwner && identityString(cachedLimits.token_owner) === requestTokenOwner
        && identityString(cachedLimits.user_id)))
    && !(fallbackPersonalOwner && identityString(cachedLimits.personal_owner)
      && identityString(cachedLimits.personal_owner) !== fallbackPersonalOwner
      && !(requestPatOwner && identityString(cachedLimits.pat_owner) === requestPatOwner)
      && !(requestTokenOwner && identityString(cachedLimits.token_owner) === requestTokenOwner
        && identityString(cachedLimits.user_id)))
    && !(identityString(cachedLimits.pat_owner)
      && cachedLimits.pat_owner !== requestPatOwner
      && !(credentialOrganizationId
        && organizationIdOf(cachedLimits) === credentialOrganizationId
        && cachedLimits.organization_quota === true)
      && !(requestTokenOwner && identityString(cachedLimits.token_owner) === requestTokenOwner)
      && !(credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits)))
      && (requestPatOwner || requestTokenOwner || personalDesktopOwner
        || credentialUserId || credentialOrganizationId))
    && !(identityString(cachedLimits.pat_owner)
      && cachedLimits.pat_owner !== requestPatOwner
      && cachedLimits.organization_quota !== true
      && !(credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits)))
      && !(desktopSessionUser && usageUserIdOf(cachedLimits)
        && activityUsersMatch(desktopSessionUser, usageUserIdOf(cachedLimits)))
      && !(requestTokenOwner && identityString(cachedLimits.token_owner) === requestTokenOwner)
      && !(requestCookieOwner && requestCookieOwner === identityString(cachedLimits.cookie_owner)))
    && !(identityString(cachedLimits.token_owner)
      && cachedLimits.token_owner !== requestTokenOwner
      && !(
        (credentialOrganizationId
          && organizationIdOf(cachedLimits) === credentialOrganizationId)
        || (credentialUserId
          && identityString(cachedLimits.personal_owner) === `__personal__:${credentialUserId}`)
      )
      && !(requestPatOwner && identityString(cachedLimits.pat_owner) === requestPatOwner)
      && (requestTokenOwner || requestPatOwner || personalDesktopOwner
        || credentialUserId || credentialOrganizationId))
    && !(
      !(credentialOrganizationId && organizationIdOf(cachedLimits) === credentialOrganizationId)
      && !(credentialUserId && identityString(cachedLimits.personal_owner) === `__personal__:${credentialUserId}`)
      && !(requestTokenOwner && identityString(cachedLimits.token_owner) === requestTokenOwner)
      && !(requestPatOwner && identityString(cachedLimits.pat_owner) === requestPatOwner)
      && ((identityString(cachedLimits.pat_owner) && requestTokenOwner && !requestPatOwner)
        || (identityString(cachedLimits.token_owner) && requestPatOwner && !requestTokenOwner))
    )
    && !(requestPatOwner && organizationIdOf(cachedLimits)
      && cachedLimits.pat_owner !== requestPatOwner
      && organizationIdOf(cachedLimits) !== organizationIdOf(liveIdentity)
      && organizationIdOf(cachedLimits) !== desktopIdentity.credential_organization_id)
    && !((knownPersonalDesktop || personalDesktopOwner
      || (credentialUserId && !credentialOrganizationId))
      && organizationIdOf(cachedLimits)
      && !credentialOrganizationId
      && !(requestPatOwner && identityString(cachedLimits.pat_owner) === requestPatOwner)
      && !(requestTokenOwner && identityString(cachedLimits.token_owner) === requestTokenOwner
        && identityString(cachedLimits.user_id)))
    && !(requestPatOwner && !credentialUserId && !credentialOrganizationId
      && (organizationIdOf(cachedLimits) || usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits))
      && identityString(cachedLimits.pat_owner) !== requestPatOwner
      && !(organizationIdOf(cachedLimits)
        && organizationIdOf(cachedLimits) === desktopIdentity.credential_organization_id
        && !usageUserIdOf(cachedLimits) && !personalOwnerOf(cachedLimits)))
    && !(requestPatOwner && !patSnapshotEligibleForCurrentDisk(cachedLimits, desktopIdentity))
    && !(cachedLimits.organization_quota !== true
      && organizationIdOf(cachedLimits)
      && (cachedLimits.primary_window || cachedLimits.quota_exceeded === true)
      && !usageUserIdOf(cachedLimits) && !personalOwnerOf(cachedLimits)
      && (credentialUserId || desktopSessionUser)
      && !(desktopSessionUser && usageUserIdOf(cachedLimits)
        && activityUsersMatch(desktopSessionUser, usageUserIdOf(cachedLimits)))
      && !(requestTokenOwner && identityString(cachedLimits.token_owner) === requestTokenOwner)
      && !(requestPatOwner && identityString(cachedLimits.pat_owner) === requestPatOwner)
      && !(requestCookieOwner && requestCookieOwner === identityString(cachedLimits.cookie_owner)))
    && !(requestTokenOwner
      && identityString(cachedLimits.token_owner)
      && identityString(cachedLimits.token_owner) !== requestTokenOwner
      && cachedLimits.organization_quota !== true
      && !(credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits)))
      && !(desktopSessionUser && usageUserIdOf(cachedLimits)
        && activityUsersMatch(desktopSessionUser, usageUserIdOf(cachedLimits)))
      && !(requestCookieOwner && requestCookieOwner === identityString(cachedLimits.cookie_owner)))
    && !(requestTokenOwner && !credentialUserId
      && identityString(cachedLimits.token_owner) !== requestTokenOwner
      && (organizationIdOf(cachedLimits) || cachedLimits.organization_quota === true
        || usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits))
      && (usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits)
        || organizationIdOf(cachedLimits) || identityString(cachedLimits.token_owner))
      && !(emptyPersonalServable && isPersonalPlan(cachedLimits) && !identityString(cachedLimits.token_owner)
        && !(cachedLimits.tertiary_window?.limit_credits > 0)
        && !(cachedLimits.secondary_window?.limit_credits > 0))
      && !(organizationIdOf(cachedLimits)
        && organizationIdOf(cachedLimits) === credentialOrganizationId
        && !usageUserIdOf(cachedLimits) && !personalOwnerOf(cachedLimits)
        && (cachedLimits.organization_quota === true || identityString(cachedLimits.cookie_owner)))
      && !(desktopSessionUser && usageUserIdOf(cachedLimits)
        && activityUsersMatch(desktopSessionUser, usageUserIdOf(cachedLimits))))
    && !(credentialUserId && usageUserIdOf(cachedLimits) && usageUserIdOf(cachedLimits) !== credentialUserId)
    && !(desktopSessionUser && usageUserIdOf(cachedLimits)
      && !activityUsersMatch(desktopSessionUser, usageUserIdOf(cachedLimits))
      && !patEstablishedUser && !tokenEstablishedUser
      && !(credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(cachedLimits)))
      && !(requestCookieOwner && requestCookieOwner === identityString(cachedLimits.cookie_owner)))
    && (primaryServable || addonServable || activityServable || emptyPersonalServable)
    && !liveConflictsWithCache(ipcForCache, cachedLimits)
    ? cachedLimits
    : null;
  const verifiedActivity = activityWindow
    ? {
      window: activityWindow,
      userId: activityUserId,
      ownerId: activityOwnerId,
      observedAtMs: activityWindowObservedAtMs(activityWindow, activityCachedAtMs, activitySource, nowMs),
    }
    : null;
  // Compare each window on its own timestamp. A sibling primary's line
  // time must not skip files that may still hold a better add-on.
  const localScan = readQoderLocalQuotaWithAge({
    ...localQuotaOptions,
    olderThanMs: -Infinity,
  });
  // A positive IPC result for the selected, verified-or-same-org account
  // must still beat last-good cache after the live CLI/cookie attempts.
  // Unowned or foreign IPC must not skip or overwrite an owned cache.
  const cookieVerifiedPrimaryUserForLive = cookieVerifiedPrimaryUserFromCache(
    requestCookieOwner,
    cachedLimits,
  );
  const cookieVerifiedOrganizationIdForLive = cookieVerifiedOrganizationIdFromCache(
    requestCookieOwner,
    cachedLimits,
  );
  const usableIpc = ipcLive
    && !(hasSelectedCookie && !cookieVerifiedPrimaryUserForLive)
    && !desktopUserConflicts
    && !desktopConflictsWithEstablished
    && !cookieVerifiedConflictsMemberPrimary(ipcLive, cookieVerifiedPrimaryUserForLive)
    && !cookieVerifiedConflictsForeignOrganization(ipcLive, cookieVerifiedOrganizationIdForLive)
    && !cookieVerifiedConflictsUnmatchedSharedPrimary(
      ipcLive,
      cookieVerifiedPrimaryUserForLive,
      cookieVerifiedOrganizationIdForLive,
    )
    && !namedIdentityConflictsWithSelectedOwnedCache(ipcLive, cachedLimits, requestPatOwner, requestTokenOwner)
    && ipcLive.primary_window?.limit_credits > 0
    && !organizationIdentitiesConflict(liveIdentity, ipcLive)
    && !(credentialOrganizationId && (knownPersonalDesktop || (ipcOwnerVerified && isPersonalPlan(ipcLive))))
    && !(organizationIdOf(cachedLimits) && !organizationIdOf(ipcLive)
      && !identifiedLiveMayReplaceForeignCache(ipcLive, cachedLimits)
      && !ipcPersonalConflictsWithSelected(cachedLimits, credentialUserId))
    && !organizationIdentitiesConflict(ipcLive, cachedLimits)
    && !ipcPersonalConflictsWithSelected(ipcLive, credentialUserId)
    && !(personalOwnerOf(cachedLimits)
      && personalOwnersConflict(ipcLive, cachedLimits)
      && personalOwnerOf(cachedLimits) === (credentialUserId ? `__personal__:${credentialUserId}` : ""));
  const verifiedEmptyPersonal = ipcLive
    && !desktopUserConflicts
    && !desktopConflictsWithEstablished
    && !namedIdentityConflictsWithSelectedOwnedCache(ipcLive, cachedLimits, requestPatOwner, requestTokenOwner)
    && ipcOwnerVerified
    && isPersonalPlan(ipcLive)
    && ipcLive.primary_window
    && ipcLive.primary_window.limit_credits === 0
    && !organizationIdentitiesConflict(liveIdentity, ipcLive)
    && !(credentialOrganizationId && (knownPersonalDesktop || (ipcOwnerVerified && isPersonalPlan(ipcLive))))
    && !ipcPersonalConflictsWithSelected(ipcLive, credentialUserId)
    && !(personalOwnerOf(cachedLimits)
      && personalOwnersConflict(ipcLive, cachedLimits)
      && personalOwnerOf(cachedLimits) === (credentialUserId ? `__personal__:${credentialUserId}` : ""));
  const ipcMatchesEstablishedTokenUser = !requestTokenOwner
    || identityString(cachedLimits?.token_owner) !== requestTokenOwner
    || !(usageUserIdOf(ipcLive) || personalOwnerOf(ipcLive))
    || (credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(ipcLive) || personalOwnerOf(ipcLive)))
    || (identityString(cachedLimits?.user_id)
      && activityUsersMatch(cachedLimits.user_id, usageUserIdOf(ipcLive) || personalOwnerOf(ipcLive)));
  const ipcMatchesEstablishedPatUser = !requestPatOwner
    || !(usageUserIdOf(ipcLive) || personalOwnerOf(ipcLive))
    || (credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(ipcLive) || personalOwnerOf(ipcLive)))
    || (patEstablishedUser && activityUsersMatch(patEstablishedUser, usageUserIdOf(ipcLive) || personalOwnerOf(ipcLive)))
    || (identityString(cachedLimits?.pat_owner) === requestPatOwner
      && identityString(cachedLimits?.user_id)
      && activityUsersMatch(cachedLimits.user_id, usageUserIdOf(ipcLive) || personalOwnerOf(ipcLive)));
  const ipcMatchesEstablishedOwner = ipcMatchesEstablishedTokenUser && ipcMatchesEstablishedPatUser;
  if (verifiedEmptyPersonal && ipcMatchesEstablishedOwner
    && !(hasSelectedCookie && !cookieVerifiedPrimaryUserForLive)
    && !cookieVerifiedConflictsMemberPrimary(ipcLive, cookieVerifiedPrimaryUserForLive)) {
    applyCookieVerifiedWindowFilter(ipcLive, cookieVerifiedPrimaryUserForLive, {
      requestCookieOwner,
      desktopSessionUser,
      cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdForLive,
    });
    if (cachedLimits?.secondary_window?.limit_credits > 0
      && isPersonalPlan(ipcLive)
      && isPersonalPlan(cachedLimits)
      && !organizationIdOf(ipcLive)
      && !organizationIdOf(cachedLimits)
      && !canonicalOrganizationId(cachedLimits.secondary_window.organization_id)
      && usageUserIdOf(ipcLive)
      && identityString(cachedLimits.secondary_window.user_id)
      && activityUsersMatch(usageUserIdOf(ipcLive), cachedLimits.secondary_window.user_id)) {
      const copied = { ...cachedLimits.secondary_window };
      if (!copied.observed_at && !Number.isFinite(copied._fileObservedAtMs)) {
        const writeAt = snapshotWriteAtMs(cachedLimits);
        if (Number.isFinite(writeAt)) copied.observed_at = new Date(writeAt).toISOString();
      }
      attachActivityWindow(ipcLive, copied, Date.parse(copied.observed_at || "")
        || snapshotWriteAtMs(cachedLimits), "disk-cache", {
        userId: copied.user_id,
        organizationId: "",
      });
    }
    if (shouldWriteLiveLimits(ipcLive, cachedLimits, nowMs)) {
      stampSelectedTokenOnIdentifiedIpc(ipcLive, cachedLimits, requestTokenOwner, credentialUserId);
      persistLimits(ipcLive, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
    }
    return ipcLive;
  }
  if (usableIpc && ipcMatchesEstablishedOwner) {
    applyCookieVerifiedWindowFilter(ipcLive, cookieVerifiedPrimaryUserForLive, {
      requestCookieOwner,
      desktopSessionUser,
      cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdForLive,
    });
    adoptCookieVerifiedIdentityForSharedPrimary(ipcLive, cookieVerifiedPrimaryUserForLive, {
      requestCookieOwner,
      cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdForLive,
    });
    selectNewestCompatibleAddOn(ipcLive, [cachedLimits, localScan?.limits], nowMs, desktopIdentity, cachedLimits, personalDesktopOwner);
    dropCacheSourcedAddOnWithoutSelectedUser(ipcLive, {
      requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId,
      establishedSelectedUser, liveIdentity,
    });
    applyCookieVerifiedWindowFilter(ipcLive, cookieVerifiedPrimaryUserForLive, {
      requestCookieOwner,
      desktopSessionUser,
      cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdForLive,
    });
    if (activityWindow && !ipcLive.secondary_window
      && activityCompatibleWithResult(ipcLive, activityOwnerId, personalDesktopOwner, "", activityUserId)
      && cookieAllowsActivityAttachment(
        hasSelectedCookie,
        cookieVerifiedPrimaryUserForLive,
        activityUserId,
        desktopSessionUser,
        activitySource,
      )
      && (activitySource !== "disk-cache"
        || selectedCredentialAllowsNamedActivity(
          activityUserId,
          credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity) || "",
          { requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId },
        ))) {
      attachActivityWindow(ipcLive, activityWindow, activityCachedAtMs, activitySource, {
        userId: activityUserId,
        organizationId: activityOwnerId,
      });
    }
    if (shouldWriteLiveLimits(ipcLive, cachedLimits, nowMs)
      && !unidentifiedLiveMustNotWrite(ipcLive, {
        ownerVerified: ipcOwnerVerified,
        requestPatOwner, requestTokenOwner, credentialUserId, credentialOrganizationId,
        cachedLimits,
      })) {
      stampSelectedTokenOnIdentifiedIpc(ipcLive, cachedLimits, requestTokenOwner, credentialUserId);
      persistLimits(ipcLive, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
    }

          if (activityWindow && activitySource === "provider-api") {
            const mayPersistIpcActivity = !hasSelectedCookie
              || (
                activityUsersMatch(cookieVerifiedPrimaryUserForLive, activityUserId || desktopSessionUser)
                && cookieAllowsActivityOrganization(
                  cookieVerifiedOrganizationIdForLive,
                  activityOwnerId || activityWindow?.organization_id,
                )
              );
            const ipcVerifiedOrg = organizationIdOf(ipcLive)
              || canonicalOrganizationId(activityOwnerId)
              || canonicalOrganizationId(activityWindow?.organization_id)
              || "";
            const liveActivityOrg = canonicalOrganizationId(activityOwnerId)
              || canonicalOrganizationId(activityWindow?.organization_id);
            const selectedOrganization = hasSelectedCookie
              ? (canonicalOrganizationId(cookieVerifiedOrganizationIdForLive) || "")
              : ipcVerifiedOrg;
            if (mayPersistIpcActivity
              && !knownTeamsActivityLacksOrganization(rpcAuth, activityOwnerId, activityWindow)
              && ipcVerifiedOrg && liveActivityOrg && ipcVerifiedOrg === liveActivityOrg) {
              persistActivity(activityWindow, {
                home, nowMs, namespace: cacheNamespace,
                organizationId: activityOwnerId,
                userId: activityUserId,
                selectedOrganization,
                selectedUser: hasSelectedCookie
                  ? (cookieVerifiedPrimaryUserForLive || credentialUserId || "")
                  : (usageUserIdOf(ipcLive) || activityUserId || credentialUserId || ""),
              });
            }
          }
    return ipcLive;
  }
  const namedLogUser = usageUserIdOf(localScan?.limits) || personalOwnerOf(localScan?.limits);
  const namedLogHasIndependentUserMatch = Boolean(
    (credentialUserId && activityUsersMatch(credentialUserId, namedLogUser))
    || (establishedSelectedUser && activityUsersMatch(establishedSelectedUser, namedLogUser))
    || (usageUserIdOf(liveIdentity) && activityUsersMatch(usageUserIdOf(liveIdentity), namedLogUser))
    || (desktopSessionUser && activityUsersMatch(desktopSessionUser, namedLogUser) && !requestPatOwner)
    || (requestTokenOwner && identityString(cachedLimits?.token_owner) === requestTokenOwner
      && identityString(cachedLimits?.user_id)
      && activityUsersMatch(cachedLimits.user_id, namedLogUser))
    || (requestPatOwner && identityString(cachedLimits?.pat_owner) === requestPatOwner
      && identityString(cachedLimits?.user_id)
      && activityUsersMatch(cachedLimits.user_id, namedLogUser))
  );
  if (servableCache && localScan
    && !(namedLogUser && (requestPatOwner || requestTokenOwner) && !namedLogHasIndependentUserMatch)
    && logMayReplaceCache(localScan, servableCache, nowMs, {
      allowNamedLogReplacement: !requestPatOwner && !requestTokenOwner
        && !credentialOrganizationId && !credentialUserId
        && !hasSelectedCookie,
      requestCookieOwner,
    })
    && selectedAccountMayAdoptNamedSnapshot(localScan.limits, {
      credentialUserId,
      establishedSelectedUser,
      liveIdentity,
      credentialOrganizationId,
      desktopIdentity,
      requestPatOwner,
      requestTokenOwner,
      requestCookieOwner,
      cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdFromCache(
        requestCookieOwner,
        servableCache || cachedLimits,
      ),
      cookieVerifiedPrimaryUser: requestCookieOwner
        && requestCookieOwner === identityString((servableCache || cachedLimits)?.cookie_owner)
        ? (usageUserIdOf(servableCache || cachedLimits) || personalOwnerOf(servableCache || cachedLimits))
        : "",
    })
    && !unidentifiedLogConflictsWithKnownMismatch(liveIdentity, cachedLimits, localScan.limits)
    && !unidentifiedLogConflictsWithDesktopMismatch(liveIdentity, desktopIdentity, localScan.limits, servableCache)
    && !(organizationIdentitiesConflict(liveIdentity, desktopIdentity) && !organizationIdOf(localScan.limits))
    && !(credentialOrganizationId && knownPersonalDesktop && !organizationIdOf(localScan.limits))
    && !teamsPlanConflictsWithPersonalSession(localScan.limits, knownPersonalDesktop, rpcAuth, credentialOrganizationId)
    && !(isPersonalPlan(localScan.limits) && (organizationIdOf(liveIdentity) || organizationIdOf(servableCache)))
    && !(credentialUserId && personalOwnerOf(localScan.limits)
      && personalOwnerOf(localScan.limits) !== `__personal__:${credentialUserId}`)
    && !(credentialUserId && usageUserIdOf(localScan.limits)
      && usageUserIdOf(localScan.limits) !== credentialUserId)
    && !(establishedSelectedUser && usageUserIdOf(localScan.limits)
      && !activityUsersMatch(establishedSelectedUser, usageUserIdOf(localScan.limits)))
    && !(desktopSessionUser && usageUserIdOf(localScan.limits)
      && !activityUsersMatch(desktopSessionUser, usageUserIdOf(localScan.limits))
      && !establishedSelectedUser)
    && !namedIdentityConflictsWithSelectedOwnedCache(localScan.limits, servableCache, requestPatOwner, requestTokenOwner)
    && !(diskCredentialsUnresolved && !requestHasIndependentOwner
      && (usageUserIdOf(localScan.limits) || personalOwnerOf(localScan.limits)
        || organizationIdOf(localScan.limits)
        || identityString(cachedLimits?.pat_owner)
        || identityString(cachedLimits?.token_owner)
        || usageUserIdOf(cachedLimits)
        || personalOwnerOf(cachedLimits)
        || organizationIdOf(cachedLimits)))
    && !(diskCredentialsUnresolved && requestPatOwner && !organizationIdOf(localScan.limits)
      && !personalOwnerOf(localScan.limits) && !usageUserIdOf(localScan.limits))
    && !organizationIdentitiesConflict(liveIdentity, localScan.limits)
    && !liveConflictsWithCache(ipcForCache, localScan.limits)
    && !snapshotConflictsWithNewerActivity(localScan.limits, logQuotaObservationMs(localScan), verifiedActivity)
    && logHasServableSnapshot(localScan.limits, nowMs, logObservationMs(localScan))) {
    const replaceNamedCache = organizationIdentitiesConflict(servableCache, localScan.limits)
      || usageUserIdsConflict(servableCache, localScan.limits);
    const local = replaceNamedCache
      ? { ...localScan.limits, source: localScan.limits.source || "local-log" }
      : mergeCompatibleLogWindows(servableCache, localScan, nowMs, desktopIdentity, personalDesktopOwner);
    pruneUnusableInheritedWindows(local, nowMs, logObservationMs(localScan));
    const cookieVerifiedPrimaryUserForMerge = (requestCookieOwner
      && requestCookieOwner === identityString(servableCache?.cookie_owner))
      ? (usageUserIdOf(servableCache) || personalOwnerOf(servableCache) || usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits))
      : "";
    if (!replaceNamedCache) {
      const addOnCandidateAllowed = (source) => {
        if (!source) return false;
        const named = identityString(source.addon_user_id)
          || identityString(source.addon_personal_owner)
          || usageUserIdOf(source)
          || personalOwnerOf(source);
        if (!named) return true;
        if (!hasSelectedCookie) return true;
        return Boolean(cookieVerifiedPrimaryUserForMerge
          && activityUsersMatch(cookieVerifiedPrimaryUserForMerge, named));
      };
      if (!addOnCandidateAllowed(local)) {
        delete local.tertiary_window;
        delete local.addon_user_id;
        delete local.addon_personal_owner;
      }
      selectNewestCompatibleAddOn(
        local,
        [
          addOnCandidateAllowed(servableCache) ? servableCache : null,
          addOnCandidateAllowed(localScan.limits) ? localScan.limits : null,
          addOnCandidateAllowed(ipcForCache) ? ipcForCache : null,
        ],
        nowMs,
        desktopIdentity,
        servableCache,
        personalDesktopOwner,
        diskCredentialsUnresolved,
      );
    }
    stampAdoptedLogWindows(local, localScan.limits, localScan.fileObservedAtMs, replaceNamedCache ? localScan.limits : servableCache);
    if (activityWindow && activityCompatibleWithResult(local, activityOwnerId, personalDesktopOwner, "", activityUserId)
      && cookieAllowsActivityAttachment(
        hasSelectedCookie,
        cookieVerifiedPrimaryUserFromCache(requestCookieOwner, servableCache || cachedLimits),
        activityUserId,
        desktopSessionUser,
        activitySource,
      )
        && selectedCredentialAllowsNamedActivity(
          activityUserId,
          credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity) || "",
          { requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId },
        )
    ) {
      attachActivityWindow(local, activityWindow, activityCachedAtMs, activitySource, {
        userId: activityUserId,
        organizationId: activityOwnerId,
      });
      local.source += activitySource === "disk-cache" ? "+cached-activity" : "+activity";
    }
    annotateInheritedObservation(local, Date.parse(local.primary_window?.observed_at || ""), nowMs);
    if (!replaceNamedCache) {
      assignKnownOrganizationId(local, liveIdentity, servableCache);
    }
    const orgOnlySelectionForMerge = Boolean(
      (organizationIdOf(liveIdentity) || credentialOrganizationId
        || (requestCookieOwner && requestCookieOwner === identityString(servableCache?.cookie_owner)
          && organizationIdOf(servableCache)))
      && !credentialUserId && !establishedSelectedUser && !usageUserIdOf(liveIdentity)
      && !desktopSessionUser && !cookieVerifiedPrimaryUserForMerge
    );
    const credentialAddOnUserForMerge = credentialUserId || establishedSelectedUser
      || usageUserIdOf(liveIdentity)
      || cookieVerifiedPrimaryUserForMerge
      || "";
    const desktopAddOnUserForMerge = desktopSessionUser && desktopSessionUser.startsWith("__personal__:")
      ? desktopSessionUser.slice("__personal__:".length)
      : desktopSessionUser;
    const cachedAddOnUserForMerge = identityString(servableCache?.addon_user_id)
      || identityString(servableCache?.addon_personal_owner)
      || (servableCache?.tertiary_window?.limit_credits > 0
        ? (usageUserIdOf(servableCache) || personalOwnerOf(servableCache))
        : "");
    const independentlySelectedAddOnUserForMerge = credentialAddOnUserForMerge
      || desktopAddOnUserForMerge;
    const selectedAddOnUserForMerge = independentlySelectedAddOnUserForMerge
      || (!orgOnlySelectionForMerge ? usageUserIdOf(local) : "");
    const mergedAddOnUser = identityString(local.addon_user_id) || identityString(local.addon_personal_owner);
    const cachedAddOnWindow = servableCache?.tertiary_window;
    const mergedAddOnWindow = local.tertiary_window;
    const addOnIsCachedSource = local._addonWindowSource === "cache"
      || (
        local._addonWindowSource !== "live"
        && Boolean(
          cachedAddOnWindow
          && mergedAddOnWindow
          && cachedAddOnWindow.limit_credits === mergedAddOnWindow.limit_credits
          && cachedAddOnWindow.remaining_credits === mergedAddOnWindow.remaining_credits
          && (cachedAddOnWindow.observed_at || "") === (mergedAddOnWindow.observed_at || "")
          && cachedAddOnUserForMerge
          && mergedAddOnUser
          && activityUsersMatch(cachedAddOnUserForMerge, mergedAddOnUser)
        )
      );
    delete local._addonWindowSource;
    const selectedUserForCachedAddOn = (
      addOnIsCachedSource
      && cliCredentialIsSelected({
        requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId,
      })
      && !credentialAddOnUserForMerge
    ) ? "" : selectedAddOnUserForMerge;
    const mergeAddOnLinked = Boolean(
      (
        (selectedUserForCachedAddOn && activityUsersMatch(selectedUserForCachedAddOn, mergedAddOnUser))
        || (requestCookieOwner && requestCookieOwner === identityString(local.cookie_owner)
          && !mergedAddOnUser)
      )
      && (
        !hasSelectedCookie
        || !mergedAddOnUser
        || (cookieVerifiedPrimaryUserForMerge && activityUsersMatch(cookieVerifiedPrimaryUserForMerge, mergedAddOnUser))
      )
    );
    const addOnCopiedFromCache = addOnIsCachedSource || Boolean(
      local.tertiary_window?.limit_credits > 0
      && servableCache?.tertiary_window?.limit_credits > 0
      && local.tertiary_window.limit_credits === servableCache.tertiary_window.limit_credits
      && local.tertiary_window.remaining_credits === servableCache.tertiary_window.remaining_credits
      && (local.tertiary_window.observed_at || "") === (servableCache.tertiary_window.observed_at || "")
    );
    const strippedForeignAddOn = Boolean(
      (mergedAddOnUser && !mergeAddOnLinked)
      || (addOnCopiedFromCache && ownerlessAddOnUnverifiedForSelectedCredential(local, servableCache, {
        requestPatOwner, requestTokenOwner,
      }))
      || (
        local.tertiary_window
        && cachedAddOnUserForMerge
        && usageUserIdOf(local)
        && !activityUsersMatch(usageUserIdOf(local), cachedAddOnUserForMerge)
        && !(identityString(local.addon_user_id)
          && activityUsersMatch(local.addon_user_id, usageUserIdOf(local)))
      )
    );
    if (strippedForeignAddOn) {
      delete local.tertiary_window;
      delete local.addon_user_id;
      delete local.addon_personal_owner;
    }
    // Do not persist a drop of another account's stored add-on from the shared cache.
    const droppedForeignCachedAddOn = Boolean(
      cachedAddOnUserForMerge
      && (
        !(selectedUserForCachedAddOn && activityUsersMatch(selectedUserForCachedAddOn, cachedAddOnUserForMerge))
        || (hasSelectedCookie && !(cookieVerifiedPrimaryUserForMerge
          && activityUsersMatch(cookieVerifiedPrimaryUserForMerge, cachedAddOnUserForMerge)))
      )
      && (identityString(local.addon_user_id) || identityString(local.addon_personal_owner)) !== cachedAddOnUserForMerge
    );
    const independentlyVerifiedReplacementAddOn = Boolean(
      local.tertiary_window?.limit_credits > 0
      && (identityString(local.addon_user_id) || identityString(local.addon_personal_owner))
      && (
        (selectedAddOnUserForMerge && activityUsersMatch(
          selectedAddOnUserForMerge,
          identityString(local.addon_user_id) || identityString(local.addon_personal_owner),
        ))
        || (requestCookieOwner && requestCookieOwner === identityString(local.cookie_owner))
      )
    );
    const mergePrimaryUserMatch = Boolean(
      (credentialUserId && usageUserIdOf(local)
        && activityUsersMatch(credentialUserId, usageUserIdOf(local)))
      || (establishedSelectedUser && usageUserIdOf(local)
        && activityUsersMatch(establishedSelectedUser, usageUserIdOf(local)))
      || (usageUserIdOf(liveIdentity) && usageUserIdOf(local)
        && activityUsersMatch(usageUserIdOf(liveIdentity), usageUserIdOf(local)))
      || (desktopSessionUser && usageUserIdOf(local)
        && activityUsersMatch(desktopSessionUser, usageUserIdOf(local)))
      || (cookieVerifiedPrimaryUserForMerge && usageUserIdOf(local)
        && activityUsersMatch(cookieVerifiedPrimaryUserForMerge, usageUserIdOf(local)))
      || (credentialUserId && personalOwnerOf(local)
        && activityUsersMatch(credentialUserId, personalOwnerOf(local)))
      || (establishedSelectedUser && personalOwnerOf(local)
        && activityUsersMatch(establishedSelectedUser, personalOwnerOf(local)))
      || (usageUserIdOf(liveIdentity) && personalOwnerOf(local)
        && activityUsersMatch(usageUserIdOf(liveIdentity), personalOwnerOf(local)))
      || (desktopSessionUser && personalOwnerOf(local)
        && activityUsersMatch(desktopSessionUser, personalOwnerOf(local)))
    );
    const adoptedLogPrimary = local._adoptedLogPrimary === true;
    delete local._adoptedLogPrimary;
    if (orgOnlySelectionForMerge
      && adoptedLogPrimary
      && local.organization_quota !== true
      && (local.primary_window || local.quota_exceeded === true)
      && !mergePrimaryUserMatch) {
      delete local.primary_window;
      delete local.quota_exceeded;
    }
    const selectedUserConflictsCachedAddOn = Boolean(
      cachedAddOnUserForMerge
      && (
        (usageUserIdOf(local) && !activityUsersMatch(usageUserIdOf(local), cachedAddOnUserForMerge))
        || (credentialUserId && !activityUsersMatch(credentialUserId, cachedAddOnUserForMerge))
        || (establishedSelectedUser && !activityUsersMatch(establishedSelectedUser, cachedAddOnUserForMerge))
      )
    );
    if (logHasUsableWindow(local) || local.quota_exceeded === true
      || (local.primary_window && local.primary_window.limit_credits === 0 && local.organization_quota !== true)) {
        if (selectedUserConflictsCachedAddOn) {
        const localAddOnUser = identityString(local.addon_user_id) || identityString(local.addon_personal_owner);
        const selectedForAddOn = usageUserIdOf(local) || credentialUserId || establishedSelectedUser || "";
        const keepReplacementAddOn = Boolean(
          local.tertiary_window?.limit_credits > 0
          && (
            (localAddOnUser && selectedForAddOn && activityUsersMatch(localAddOnUser, selectedForAddOn))
            || (
              local.tertiary_window.limit_credits !== servableCache?.tertiary_window?.limit_credits
              || local.tertiary_window.remaining_credits !== servableCache?.tertiary_window?.remaining_credits
              || (local.tertiary_window.observed_at || "") !== (servableCache?.tertiary_window?.observed_at || "")
            )
          )
        );
        if (!keepReplacementAddOn) {
          delete local.tertiary_window;
          delete local.addon_user_id;
          delete local.addon_personal_owner;
        }
        const keepForeignAddOnOnDisk = Boolean(
          !keepReplacementAddOn
          && sameOrganizationForPreservedAddOn(local, servableCache)
          && (credentialUserId || establishedSelectedUser || !requestTokenOwner)
        );
        if (keepForeignAddOnOnDisk) {
          persistLimits({
            ...local,
            ...preservedCachedAddOnFields(servableCache, cachedAddOnUserForMerge),
          }, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
        } else {
          persistLimits(local, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
        }
      } else if (droppedForeignCachedAddOn && !independentlyVerifiedReplacementAddOn
        && sameOrganizationForPreservedAddOn(local, servableCache)) {
        persistLimits({
          ...local,
          ...preservedCachedAddOnFields(servableCache, cachedAddOnUserForMerge),
        }, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
      } else if (!strippedForeignAddOn && (!droppedForeignCachedAddOn || independentlyVerifiedReplacementAddOn)) {
        persistLimits(local, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
      } else if (selectedUserConflictsCachedAddOn || strippedForeignAddOn) {
        persistLimits(local, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
      }
      const served = stripIneligibleEmbeddedActivity(local, {
        hasSelectedCookie,
        requestCookieOwner,
        cookieVerifiedPrimaryUser: cookieVerifiedPrimaryUserForMerge,
        selectedUser: credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity)
          || (!(requestPatOwner || requestTokenOwner || credentialOrganizationId || credentialUserId)
            && desktopSessionUser
            ? (desktopSessionUser.startsWith("__personal__:")
              ? desktopSessionUser.slice("__personal__:".length)
              : desktopSessionUser)
            : "")
          || "",
        requestPatOwner,
        requestTokenOwner,
        credentialOrganizationId,
        credentialUserId,
      });
      if (logHasUsableWindow(served)
        || (served.primary_window && served.primary_window.limit_credits === 0 && served.organization_quota !== true)) {
        return served;
      }
    }
  }
  if (servableCache) {
    pruneUnusableInheritedWindows(
      servableCache,
      nowMs,
      snapshotWriteAtMs(servableCache)
        || servableCache.tertiary_window?._fileObservedAtMs
        || servableCache.primary_window?._fileObservedAtMs
        || Date.parse(servableCache.cached_at || ""),
    );
    const cookieVerifiedPrimaryUser = (requestCookieOwner
      && requestCookieOwner === identityString(servableCache.cookie_owner))
      ? (usageUserIdOf(servableCache) || personalOwnerOf(servableCache))
      : "";
    const selectedAddOnUser = credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity)
      || cookieVerifiedPrimaryUser
      || (!cliCredentialIsSelected({
        requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId,
      }) && desktopSessionUser
        ? (desktopSessionUser.startsWith("__personal__:")
          ? desktopSessionUser.slice("__personal__:".length)
          : desktopSessionUser)
        : "");
    const cachedAddOnUser = identityString(servableCache.addon_user_id)
      || identityString(servableCache.addon_personal_owner)
      || (servableCache.tertiary_window?.limit_credits > 0
        ? (usageUserIdOf(servableCache) || personalOwnerOf(servableCache))
        : "");
    const cacheAddOnLinked = Boolean(
      (
        (selectedAddOnUser && activityUsersMatch(selectedAddOnUser, cachedAddOnUser))
        || (requestCookieOwner && requestCookieOwner === identityString(servableCache.cookie_owner)
          && !cachedAddOnUser)
      )
      && (
        !hasSelectedCookie
        || !cachedAddOnUser
        || (cookieVerifiedPrimaryUser && activityUsersMatch(cookieVerifiedPrimaryUser, cachedAddOnUser))
      )
    );
    const crossCredentialUnverifiedAddOn = ownerlessAddOnUnverifiedForSelectedCredential(
      servableCache,
      servableCache,
      { requestPatOwner, requestTokenOwner },
    );
    if ((cachedAddOnUser && !cacheAddOnLinked) || crossCredentialUnverifiedAddOn) {
      const returned = { ...servableCache };
      delete returned.tertiary_window;
      delete returned.addon_user_id;
      delete returned.addon_personal_owner;
      const served = stripIneligibleEmbeddedActivity(returned, {
        hasSelectedCookie,
        requestCookieOwner,
        cookieVerifiedPrimaryUser,
        selectedUser: credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity)
          || (!(requestPatOwner || requestTokenOwner || credentialOrganizationId || credentialUserId)
            && desktopSessionUser
            ? (desktopSessionUser.startsWith("__personal__:")
              ? desktopSessionUser.slice("__personal__:".length)
              : desktopSessionUser)
            : "")
          || "",
        requestPatOwner,
        requestTokenOwner,
        credentialOrganizationId,
        credentialUserId,
      });
      const returnedPrimaryServable = served.primary_window?.limit_credits > 0
        && !organizationWindowUnusable(served, nowMs, served.primary_window?._fileObservedAtMs);
      const returnedEmptyPersonal = Boolean(served.primary_window)
        && served.primary_window.limit_credits === 0
        && served.organization_quota !== true
        && !windowUnusable(
          served.primary_window,
          nowMs,
          windowObservedAtMs(
            served.primary_window,
            served.primary_window._fileObservedAtMs ?? Date.parse(served.cached_at || ""),
          ),
        );
      const returnedActivityServable = served.secondary_window?.limit_credits > 0
        && !windowUnusable(
          served.secondary_window,
          nowMs,
          windowObservedAtMs(
            served.secondary_window,
            served.secondary_window._fileObservedAtMs
              ?? snapshotWriteAtMs(served)
              ?? Date.parse(served.cached_at || ""),
          ),
        );
      if (returnedPrimaryServable || returnedEmptyPersonal || returnedActivityServable) {
        if (activityWindow
          && !(activitySource === "provider-api"
            && knownTeamsActivityLacksOrganization(rpcAuth, activityOwnerId, activityWindow))
          && activityCompatibleWithResult(served, activityOwnerId, personalDesktopOwner, "", activityUserId)
          && cookieAllowsActivityAttachment(
            hasSelectedCookie,
            cookieVerifiedPrimaryUser,
            activityUserId,
            desktopSessionUser,
            activitySource,
          )
          && selectedCredentialAllowsCachedActivity(
            activityUserId,
            credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity) || "",
            { requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId },
            Boolean(organizationIdOf(served)),
          )) {
          attachActivityWindow(served, activityWindow, activityCachedAtMs, activitySource, {
        userId: activityUserId,
        organizationId: activityOwnerId,
      });
        }
        return served;
      }
    } else {
    const priorAddonObs = cacheWindowObservedAtMs(servableCache.tertiary_window, servableCache);
    const priorAddonRemaining = servableCache.tertiary_window?.remaining_credits;
    const ipcAddOnUser = identityString(ipcForCache?.addon_user_id)
      || identityString(ipcForCache?.addon_personal_owner)
      || usageUserIdOf(ipcForCache)
      || personalOwnerOf(ipcForCache);
    const ipcAddOnAllowed = !(hasSelectedCookie && ipcAddOnUser
      && !(cookieVerifiedPrimaryUser && activityUsersMatch(cookieVerifiedPrimaryUser, ipcAddOnUser)));
    selectNewestCompatibleAddOn(
      servableCache,
      [ipcAddOnAllowed ? ipcForCache : null],
      nowMs,
      desktopIdentity,
      servableCache,
      personalDesktopOwner,
    );
    const mergedAddOnUser = identityString(servableCache.addon_user_id)
      || identityString(servableCache.addon_personal_owner)
      || (servableCache.tertiary_window?.limit_credits > 0
        ? (usageUserIdOf(servableCache) || personalOwnerOf(servableCache))
        : "");
    if (hasSelectedCookie && mergedAddOnUser
      && !(cookieVerifiedPrimaryUser && activityUsersMatch(cookieVerifiedPrimaryUser, mergedAddOnUser))) {
      delete servableCache.tertiary_window;
      delete servableCache.addon_user_id;
      delete servableCache.addon_personal_owner;
    } else if (mergedAddOnUser && cliCredentialIsSelected({
      requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId,
    })) {
      const selectedAddOnOwner = credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity) || "";
      if (!(selectedAddOnOwner && activityUsersMatch(selectedAddOnOwner, mergedAddOnUser))) {
        delete servableCache.tertiary_window;
        delete servableCache.addon_user_id;
        delete servableCache.addon_personal_owner;
      }
    }
    const nextAddonObs = Date.parse(servableCache.tertiary_window?.observed_at || "");
    if (servableCache.tertiary_window?.remaining_credits !== priorAddonRemaining
      || (Number.isFinite(nextAddonObs) && nextAddonObs !== priorAddonObs)) {
      persistLimits(servableCache, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
    }
    const cacheConflictsVerifiedActivity = snapshotConflictsWithNewerActivity(
      servableCache,
      limitsSnapshotObservedAtMs(servableCache),
      verifiedActivity,
    ) && !(cookieVerifiedPrimaryUser
      && activityUsersMatch(
        cookieVerifiedPrimaryUser,
        usageUserIdOf(servableCache) || personalOwnerOf(servableCache),
      ));
    if (!cacheConflictsVerifiedActivity) {
      const returned = stripIneligibleEmbeddedActivity(servableCache, {
        hasSelectedCookie,
        requestCookieOwner,
        cookieVerifiedPrimaryUser,
        selectedUser: credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity)
          || (!(requestPatOwner || requestTokenOwner || credentialOrganizationId || credentialUserId)
            && desktopSessionUser
            ? (desktopSessionUser.startsWith("__personal__:")
              ? desktopSessionUser.slice("__personal__:".length)
              : desktopSessionUser)
            : "")
          || "",
        requestPatOwner,
        requestTokenOwner,
        credentialOrganizationId,
        credentialUserId,
      });
      const returnedPrimaryServable = returned.primary_window?.limit_credits > 0
        && !organizationWindowUnusable(returned, nowMs, returned.primary_window?._fileObservedAtMs);
      const returnedEmptyPersonal = Boolean(returned.primary_window)
        && returned.primary_window.limit_credits === 0
        && returned.organization_quota !== true
        && !windowUnusable(
          returned.primary_window,
          nowMs,
          windowObservedAtMs(
            returned.primary_window,
            returned.primary_window._fileObservedAtMs ?? Date.parse(returned.cached_at || ""),
          ),
        );
      const returnedActivityServable = returned.secondary_window?.limit_credits > 0
        && !windowUnusable(
          returned.secondary_window,
          nowMs,
          windowObservedAtMs(
            returned.secondary_window,
            returned.secondary_window._fileObservedAtMs
              ?? snapshotWriteAtMs(returned)
              ?? Date.parse(returned.cached_at || ""),
          ),
        );
      const returnedAddOnServable = returned.tertiary_window?.limit_credits > 0
        && !windowUnusable(
          returned.tertiary_window,
          nowMs,
          windowObservedAtMs(
            returned.tertiary_window,
            returned.tertiary_window._fileObservedAtMs
              ?? snapshotWriteAtMs(returned)
              ?? Date.parse(returned.cached_at || ""),
          ),
        );
      if (returnedPrimaryServable || returnedEmptyPersonal || returnedActivityServable
        || returnedAddOnServable) {
        if (activityWindow
          && !(activitySource === "provider-api"
            && knownTeamsActivityLacksOrganization(rpcAuth, activityOwnerId, activityWindow))
          && activityCompatibleWithResult(returned, activityOwnerId, personalDesktopOwner, "", activityUserId)
          && cookieAllowsActivityAttachment(
            hasSelectedCookie,
            cookieVerifiedPrimaryUser,
            activityUserId,
            desktopSessionUser,
            activitySource,
          )
          && selectedCredentialAllowsCachedActivity(
            activityUserId,
            credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity) || "",
            { requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId },
            Boolean(organizationIdOf(returned)),
          )) {
          attachActivityWindow(returned, activityWindow, activityCachedAtMs, activitySource, {
        userId: activityUserId,
        organizationId: activityOwnerId,
      });
        }
        return returned;
      }
    }
    }
  }

  // Manual-cookie fallback reads an envPrefix-specific key: QODER_COOKIE for
  // the international flow, QODER_CN_COOKIE for the CN flow — the two installs
  // hold different sessions and must never share a cookie.
  const cookieKey = `${envPrefix}_COOKIE`;
  const manualCookie = typeof env[cookieKey] === "string" ? env[cookieKey].trim() : "";
  // QODER_SITE is an international-flow knob. A pinned site (the CN fetch)
  // must never be overridden by it — the CN flow always targets china.
  const manualSite = sitePinned ? site : env.QODER_SITE ? siteFromEnv(env.QODER_SITE) : site;
  const sessions = manualCookie
    ? [{
        cookieHeader: manualCookie,
        site: manualSite,
        sourceLabel: cookieKey,
        cookieOwner: selectedCookieFingerprint({ ...env, [cookieKey]: manualCookie }, envPrefix),
      }]
    : [];

  let lastError = cliError;
  for (const session of sessions) {
    const cookieTimeoutMs = liveAttemptTimeoutMs(startedAtMs, { providerTimeoutMs });
    if (cookieTimeoutMs <= 0) break;
    try {
      const cookieFetch = Number.isFinite(cookieTimeoutMs)
        ? (url, options = {}) => fetchImpl(url, {
          ...options,
          signal: AbortSignal.timeout(Math.max(1, Math.floor(cookieTimeoutMs))),
        })
        : fetchImpl;
      const result = await fetchQoderUsage(session.cookieHeader, session.site, cookieFetch);
      // Capture the cookie session's own organization before any local merge
      // can assign a disk/desktop/cache owner onto an unidentified 0/0.
      const cookieOwnOrganizationId = organizationIdOf(result);
      // Qoder 1.18 can return an all-zero active plan with usage_percentage=0
      // while the desktop client separately marks the account quota-exceeded.
      // Preserve that status as metadata, but match Qoder's Credits UI by
      // rendering an empty 0/0 bucket as 0%, not a full red 100% bar. With no
      // valid cache the log scan above only ran as a companion — it lost its
      // spot ahead of this session — so its result is still available here.
      // Only merge a desktop log from the same edition. QODER_SITE may point
      // the cookie at qoder.cn while this fetch still reads international logs.
      const cookieOwnUserId = usageUserIdOf(result);
      const zeroPlanLocal = result.primary_window?.limit_credits === 0
        && session.site.id === site.id
        ? (
          (cookieOwnOrganizationId || cookieOwnUserId)
            ? readQoderLocalQuotaWithAge({
              ...localQuotaOptions,
              preferredOrganizationId: cookieOwnOrganizationId || localQuotaOptions.preferredOrganizationId || "",
              preferredPersonalOwner: cookieOwnUserId
                ? `__personal__:${cookieOwnUserId}`
                : (localQuotaOptions.preferredPersonalOwner || ""),
              olderThanMs: -Infinity,
            })
            : localScan
        )
        : null;
      const cookieLogPrimaryObs = windowObservedAtMs(zeroPlanLocal?.limits?.primary_window, null);
      const cookieLogTtlObs = windowObservedAtMs(
        zeroPlanLocal?.limits?.primary_window,
        zeroPlanLocal?.fileObservedAtMs,
      );
      const cookieLogNamedOwner = organizationIdOf(zeroPlanLocal?.limits)
        || usageUserIdOf(zeroPlanLocal?.limits)
        || personalOwnerOf(zeroPlanLocal?.limits);
      const cookieLogOwnerMatches = Boolean(zeroPlanLocal?.limits && (
        (cookieOwnOrganizationId && organizationIdOf(zeroPlanLocal.limits) === cookieOwnOrganizationId)
        || (cookieOwnUserId && usageUserIdOf(zeroPlanLocal.limits)
          && activityUsersMatch(cookieOwnUserId, usageUserIdOf(zeroPlanLocal.limits)))
      ));
      // An unlabeled organization package may follow a cookie that already
      // named its organization. A named log still needs a matching user or org.
      const unlabeledOrgPackage = Boolean(zeroPlanLocal?.limits?.organization_quota)
        && !cookieLogNamedOwner;
      const cookieLogSafe = Boolean(zeroPlanLocal?.limits)
        && (
          (cookieLogNamedOwner && cookieLogOwnerMatches)
          || (unlabeledOrgPackage && Boolean(cookieOwnOrganizationId))
          || (
            !cookieLogNamedOwner
            && !cookieOwnOrganizationId
            && !cookieOwnUserId
            && !(credentialOrganizationId
              || organizationIdOf(desktopIdentity)
              || organizationIdOf(cachedLimits)
              || organizationIdOf(liveIdentity))
          )
        )
        && !(organizationIdOf(zeroPlanLocal.limits)
          && cookieOwnOrganizationId
          && organizationIdOf(zeroPlanLocal.limits) !== cookieOwnOrganizationId)
        && !unidentifiedLogConflictsWithKnownMismatch(result, cachedLimits, zeroPlanLocal.limits)
        && !unidentifiedLogConflictsWithKnownMismatch(liveIdentity, cachedLimits, zeroPlanLocal.limits)
        && !unidentifiedLogConflictsWithDesktopMismatch(result, desktopIdentity, zeroPlanLocal.limits, cachedLimits)
        && !unidentifiedLogConflictsWithDesktopMismatch(liveIdentity, desktopIdentity, zeroPlanLocal.limits, cachedLimits)
        && !organizationIdentitiesConflict(result, zeroPlanLocal.limits)
        && !organizationIdentitiesConflict(liveIdentity, zeroPlanLocal.limits)
        && !liveConflictsWithCache(result, zeroPlanLocal.limits)
        && !liveConflictsWithCache(liveIdentity, zeroPlanLocal.limits)
        && !(cookieOwnOrganizationId && !organizationIdOf(zeroPlanLocal.limits)
          && organizationIdentitiesConflict({ organization_id: cookieOwnOrganizationId }, desktopIdentity))
        && !unidentifiedLogConflictsWithDesktopMismatch(result, liveIdentity, zeroPlanLocal.limits, cachedLimits)
        && !(cookieOwnOrganizationId && organizationIdOf(liveIdentity)
          && cookieOwnOrganizationId !== organizationIdOf(liveIdentity)
          && !organizationIdOf(zeroPlanLocal.limits))
        && !logMatchesRejectedCredentialCache(cachedLimits, zeroPlanLocal.limits, {
          requestPatOwner, requestTokenOwner, credentialUserId, credentialOrganizationId,
          liveLimits: result,
        })
        && !usageUserIdsConflict(result, zeroPlanLocal.limits)
        && !(credentialUserId && usageUserIdOf(zeroPlanLocal.limits)
          && usageUserIdOf(zeroPlanLocal.limits) !== credentialUserId)
        && !(cookieOwnUserId && desktopIdentity?.session_user
          && !activityUsersMatch(desktopIdentity.session_user, cookieOwnUserId)
          && !usageUserIdOf(zeroPlanLocal.limits)
          && !organizationIdOf(zeroPlanLocal.limits)
          && !personalOwnerOf(zeroPlanLocal.limits))
        && !(cookieOwnUserId && usageUserIdOf(zeroPlanLocal.limits)
          && !activityUsersMatch(cookieOwnUserId, usageUserIdOf(zeroPlanLocal.limits)))
        && !((usageUserIdOf(zeroPlanLocal.limits) || personalOwnerOf(zeroPlanLocal.limits))
          && !cookieOwnUserId)
        && !(diskCredentialsUnresolved && !requestHasIndependentOwner
          && !cookieOwnOrganizationId && !cookieOwnUserId
          && (usageUserIdOf(zeroPlanLocal.limits) || personalOwnerOf(zeroPlanLocal.limits)
            || organizationIdOf(zeroPlanLocal.limits)
            || identityString(cachedLimits?.pat_owner)
            || identityString(cachedLimits?.token_owner)
            || usageUserIdOf(cachedLimits)
            || personalOwnerOf(cachedLimits)
            || organizationIdOf(cachedLimits)))
        && !(diskCredentialsUnresolved && requestPatOwner && !organizationIdOf(zeroPlanLocal.limits)
          && !personalOwnerOf(zeroPlanLocal.limits) && !usageUserIdOf(zeroPlanLocal.limits))
        && !teamsPlanConflictsWithPersonalSession(zeroPlanLocal.limits, knownPersonalDesktop, rpcAuth, credentialOrganizationId)
        && !organizationWindowUnusable(zeroPlanLocal.limits, nowMs, cookieLogTtlObs);
      if (zeroPlanLocal && cookieLogSafe) {
        const local = zeroPlanLocal.limits;
        result.quota_exceeded = local.quota_exceeded === true;
        result.source = "provider-api+local-log";
        result.plan_label = local.plan_label || result.plan_label || null;
        // Only an organization package may replace a live 0/0 cookie plan.
        // A stale personal main.log must not be revived over the cookie quota.
        if (!applyLocalOrganizationQuota(result, local, {
          nowMs,
          observedAtMs: cookieLogPrimaryObs,
        })) {
          result.primary_window.reset_at = null;
        } else {
          stampAdoptedLogWindows(result, local, zeroPlanLocal.fileObservedAtMs, cachedLimits);
          pruneUnusableInheritedWindows(result, nowMs, cookieLogTtlObs);
          annotateInheritedObservation(result, cookieLogPrimaryObs, nowMs);
          // Only a cookie that named its own organization may adopt a
          // known disk/desktop/cache owner after a log merge.
          if (cookieOwnOrganizationId) {
            assignKnownOrganizationId(result, liveIdentity, cachedLimits);
          }
          if (!(result.primary_window?.limit_credits > 0)) {
            result.primary_window.reset_at = null;
          }
        }
      } else if (zeroPlanLocal) {
        result.primary_window.reset_at = null;
      }
      const cookieMatchesEdition = session.site.id === site.id;
      // Desktop must match the organization that would receive the write,
      // not merely the previous cache owner (which may be a different org).
      // Desktop/CLI agreement names who would receive a write. The cookie
      // session still needs its own owner evidence and must not inherit B
      // just because the desktop and credentials both name B.
      const cookieOwnerVerified = Boolean(cookieOwnOrganizationId);
      const cookieAdoptedLogPrimary = Boolean(
        cookieLogSafe
        && result.primary_window?.limit_credits > 0
        && String(result.source || "").includes("local-log")
      );
      if (cookieMatchesEdition) {
        if (cookieOwnerVerified) {
          assignKnownOrganizationId(result, liveIdentity, cachedLimits);
          // Agreement between disk and desktop names those local sources
          // only. An unidentified cookie must not inherit their add-on
          // unless this cookie actually adopted a compatible log primary
          // or named the same user.
          // Adopting an organization primary does not establish ownership of
          // a named user's add-on. Check each source's owner independently.
          const cookieAddOnSourceAllowed = (source) => {
            if (!source) return false;
            const named = identityString(source.addon_user_id)
              || identityString(source.addon_personal_owner)
              || usageUserIdOf(source)
              || personalOwnerOf(source);
            if (!named) return true;
            if (cookieOwnUserId) return activityUsersMatch(cookieOwnUserId, named);
            // A live same-session IPC add-on may accompany an adopted org
            // log primary. A selected cookie that has not verified a user
            // must not inherit a named add-on from CLI credentials alone.
            return source === ipcForCache
              && Boolean(cookieAdoptedLogPrimary)
              && Boolean(desktopSessionUser)
              && activityUsersMatch(desktopSessionUser, named);
          };
          const cookieLogSource = zeroPlanLocal
            ? (cookieLogSafe ? zeroPlanLocal.limits : null)
            : localScan?.limits;
          selectNewestCompatibleAddOn(
            result,
            [
              cookieAddOnSourceAllowed(cachedLimits) ? cachedLimits : null,
              cookieAddOnSourceAllowed(cookieLogSource) ? cookieLogSource : null,
              cookieAddOnSourceAllowed(ipcForCache) ? ipcForCache : null,
            ],
            nowMs,
            desktopIdentity,
            cachedLimits,
            personalDesktopOwner,
            diskCredentialsUnresolved,
          );
        }
        const cookieResultUser = usageUserIdOf(result) || cookieVerifiedPrimaryUserForLive;
        const cookieConflictsLiveActivity = Boolean(
          hasSelectedCookie
          && activityWindow
          && (activityUserId || desktopSessionUser)
          && cookieResultUser
          && !activityUsersMatch(cookieResultUser, activityUserId || desktopSessionUser)
        );
        if (cookieConflictsLiveActivity) {
          activityWindow = null;
          activityOwnerId = "";
          activityUserId = "";
        } else if (activityWindow
          && !knownTeamsActivityLacksOrganization(rpcAuth, activityOwnerId, activityWindow)
          && activityCompatibleWithResult(result, activityOwnerId, personalDesktopOwner, "", activityUserId, session.cookieOwner)) {
          attachActivityWindow(result, activityWindow, activityCachedAtMs, activitySource, {
        userId: activityUserId,
        organizationId: activityOwnerId,
      });
          result.source += activitySource === "disk-cache" ? "+cached-activity" : "+activity";
          if (hasSelectedCookie && activitySource === "provider-api") {
            persistActivity(activityWindow, {
              home, nowMs, namespace: cacheNamespace,
              organizationId: activityOwnerId,
              userId: activityUserId || desktopSessionUser,
              selectedOrganization: credentialOrganizationId
                || cookieOwnOrganizationId
                || cookieVerifiedOrganizationIdForLive
                || "",
              selectedUser: credentialUserId
                || cookieVerifiedPrimaryUserForLive
                || usageUserIdOf(result)
                || "",
            });
          }
        }
      }
      // A fresh live cookie primary must be stamped with the poll time, not a
      // previous organization's inherited observation.
      if (result.primary_window?.limit_credits > 0 && !result.primary_window.observed_at
        && !(cookieMatchesEdition && zeroPlanLocal && result.source && String(result.source).includes("local-log"))) {
        result.primary_window = stampWindowObservedAt(result.primary_window, nowMs);
      }
      const liveResult = {
        ...result,
        cookie_source: session.sourceLabel,
        site: session.site.id,
        cookie_owner: session.cookieOwner || requestCookieOwner,
        cookie_organization_id: cookieOwnOrganizationId || "",
      };
      const mayWriteCookie = cookieMatchesEdition
        && (cookieOwnerVerified || (
          !organizationIdOf(cachedLimits)
          && !credentialOrganizationId
          && !identityString(cachedLimits?.pat_owner)
          && !identityString(cachedLimits?.token_owner)
          && !requestPatOwner
          && !requestTokenOwner
          && !credentialUserId
        ))
        && shouldWriteLiveLimits(liveResult, cachedLimits, nowMs);
      if (mayWriteCookie) {
        persistLimits(liveResult, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
      }
      return liveResult;
    } catch (error) {
      lastError = error;
    }
  }

  if (localScan
    && !unidentifiedLogConflictsWithKnownMismatch(liveIdentity, cachedLimits, localScan.limits)
    && !unidentifiedLogConflictsWithDesktopMismatch(liveIdentity, desktopIdentity, localScan.limits, servableCache)
    && !(organizationIdentitiesConflict(liveIdentity, desktopIdentity) && !organizationIdOf(localScan.limits))
    && !organizationIdentitiesConflict(liveIdentity, localScan.limits)
    && !teamsPlanConflictsWithPersonalSession(localScan.limits, knownPersonalDesktop, rpcAuth, credentialOrganizationId)
    && !(credentialOrganizationId && knownPersonalDesktop && !organizationIdOf(localScan.limits))
    && !((knownPersonalDesktop || personalDesktopOwner
      || (credentialUserId && !credentialOrganizationId))
      && !credentialOrganizationId
      && organizationIdOf(cachedLimits)
      && (organizationIdOf(localScan.limits) || localScan.limits?.organization_quota === true))
    && !((knownPersonalDesktop || personalDesktopOwner
      || (credentialUserId && !credentialOrganizationId))
      && !credentialOrganizationId
      && !requestPatOwner
      && identityString(cachedLimits?.pat_owner)
      && cachedLimits.pat_owner !== requestPatOwner
      && (organizationIdOf(localScan.limits)
        || localScan.limits?.organization_quota === true
        || (localScan.limits?.primary_window && cachedLimits.primary_window
          && localScan.limits.primary_window.limit_credits === cachedLimits.primary_window.limit_credits)))
    && !(cachedLimits && !servableCache
      && logMatchesRejectedCredentialCache(cachedLimits, localScan.limits, {
        requestPatOwner, requestTokenOwner, credentialUserId, credentialOrganizationId,
        liveLimits: liveIdentity,
      }))
    && !(requestPatOwner && organizationIdOf(localScan.limits)
      && organizationIdOf(localScan.limits) !== organizationIdOf(liveIdentity))
    && !(diskCredentialsUnresolved && !requestHasIndependentOwner
      && (usageUserIdOf(localScan.limits) || personalOwnerOf(localScan.limits)
        || organizationIdOf(localScan.limits)
        || identityString(cachedLimits?.pat_owner)
        || identityString(cachedLimits?.token_owner)
        || usageUserIdOf(cachedLimits)
        || personalOwnerOf(cachedLimits)
        || organizationIdOf(cachedLimits)))
    && !(diskCredentialsUnresolved && requestPatOwner && !organizationIdOf(localScan.limits))
    && !(credentialUserId && personalOwnerOf(localScan.limits)
      && personalOwnerOf(localScan.limits) !== `__personal__:${credentialUserId}`)
    && !(credentialUserId && usageUserIdOf(localScan.limits)
      && usageUserIdOf(localScan.limits) !== credentialUserId)
    && !(establishedSelectedUser && usageUserIdOf(localScan.limits)
      && !activityUsersMatch(establishedSelectedUser, usageUserIdOf(localScan.limits)))
    && !(desktopSessionUser && usageUserIdOf(localScan.limits)
      && !activityUsersMatch(desktopSessionUser, usageUserIdOf(localScan.limits))
      && !establishedSelectedUser)
    && !(requestPatOwner && (personalOwnerOf(localScan.limits) || isPersonalPlan(localScan.limits))
      && personalOwnerOf(localScan.limits) !== personalOwnerOf(ipcLive))
    && !(requestPatOwner && (usageUserIdOf(localScan.limits) || personalOwnerOf(localScan.limits))
      && !credentialUserId
      && !(usageUserIdOf(liveIdentity) && activityUsersMatch(usageUserIdOf(liveIdentity), usageUserIdOf(localScan.limits))))
    && !(requestPatOwner && organizationIdOf(localScan.limits)
      && !usageUserIdOf(localScan.limits) && !personalOwnerOf(localScan.limits)
      && !(
        (usageUserIdOf(liveIdentity) && usageUserIdOf(liveIdentity) === usageUserIdOf(localScan.limits))
        || (organizationIdOf(liveIdentity) && organizationIdOf(liveIdentity) === organizationIdOf(localScan.limits))
      ))
    && !(requestTokenOwner && (usageUserIdOf(localScan.limits) || personalOwnerOf(localScan.limits))
      && !credentialUserId
      && (
        (identityString(cachedLimits?.token_owner) && cachedLimits.token_owner !== requestTokenOwner)
        || !cachedLimits
        || (identityString(cachedLimits?.token_owner) === requestTokenOwner)
        || (!identityString(cachedLimits?.token_owner) && !usageUserIdOf(cachedLimits) && !personalOwnerOf(cachedLimits))
      )
      && !(usageUserIdOf(liveIdentity) && activityUsersMatch(usageUserIdOf(liveIdentity), usageUserIdOf(localScan.limits)))
      && !(establishedSelectedUser && activityUsersMatch(establishedSelectedUser, usageUserIdOf(localScan.limits))))
    && !namedIdentityConflictsWithTokenOwnedCache(localScan.limits, cachedLimits, requestTokenOwner)
    && !(requestTokenOwner && identityString(cachedLimits?.token_owner) === requestTokenOwner
      && (identityString(cachedLimits?.user_id) || organizationIdOf(cachedLimits))
      && (
        usageUserIdsConflict(localScan.limits, cachedLimits)
        || organizationIdentitiesConflict(localScan.limits, cachedLimits)
        || (
          (organizationIdOf(localScan.limits) || usageUserIdOf(localScan.limits) || personalOwnerOf(localScan.limits))
          && !activityUsersMatch(usageUserIdOf(localScan.limits), cachedLimits.user_id)
          && organizationIdOf(localScan.limits) !== organizationIdOf(cachedLimits)
        )
      ))
    && !(organizationIdOf(localScan.limits)
      && organizationIdentitiesConflict(liveIdentity, localScan.limits))
    && selectedAccountMayAdoptNamedSnapshot(localScan.limits, {
      credentialUserId,
      establishedSelectedUser,
      liveIdentity,
      credentialOrganizationId,
      desktopIdentity,
      requestPatOwner,
      requestTokenOwner,
      requestCookieOwner,
      cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdFromCache(
        requestCookieOwner,
        servableCache || cachedLimits,
      ),
      cookieVerifiedPrimaryUser: requestCookieOwner
        && requestCookieOwner === identityString((servableCache || cachedLimits)?.cookie_owner)
        ? (usageUserIdOf(servableCache || cachedLimits) || personalOwnerOf(servableCache || cachedLimits))
        : "",
    })
    && !(isPersonalPlan(localScan.limits) && (organizationIdOf(liveIdentity) || organizationIdOf(servableCache) || credentialOrganizationId))
    && !liveConflictsWithCache(ipcForCache, localScan.limits)
    && !(namedLogUser && (requestPatOwner || requestTokenOwner) && !namedLogHasIndependentUserMatch)
    && !snapshotConflictsWithNewerActivity(localScan.limits, logQuotaObservationMs(localScan), verifiedActivity)
    && logHasServableSnapshot(localScan.limits, nowMs, logObservationMs(localScan))) {
    const local = localScan.limits;
    pruneUnusableInheritedWindows(
      local,
      nowMs,
      windowObservedAtMs(local.primary_window, localScan.fileObservedAtMs),
    );
    const trustedCache = (diskCredentialsUnresolved && !requestHasIndependentOwner)
      || (diskCredentialsUnresolved && organizationIdOf(desktopIdentity)
        && organizationIdOf(cachedLimits) !== organizationIdOf(desktopIdentity))
      ? null
      : cachedLimits;
    assignKnownOrganizationId(local, liveIdentity, trustedCache);
    selectNewestCompatibleAddOn(local, [trustedCache, ipcForCache], nowMs, desktopIdentity, trustedCache, personalDesktopOwner);
    stampAdoptedLogWindows(local, local, localScan.fileObservedAtMs, trustedCache);
    const independentlyVerifiedActivityUser = credentialUserId || establishedSelectedUser
      || usageUserIdOf(liveIdentity)
      || ((requestCookieOwner && requestCookieOwner === identityString(cachedLimits?.cookie_owner))
        ? (usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits))
        : "")
      || (!cliCredentialIsSelected({
        requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId,
      }) && desktopSessionUser
        ? (desktopSessionUser.startsWith("__personal__:")
          ? desktopSessionUser.slice("__personal__:".length)
          : desktopSessionUser)
        : "");
    if (activityWindow && activityCompatibleWithResult(local, activityOwnerId, personalDesktopOwner, "", activityUserId)
      && !(independentlyVerifiedActivityUser && identityString(activityUserId)
        && !activityUsersMatch(independentlyVerifiedActivityUser, activityUserId))
      && cookieAllowsActivityAttachment(
        hasSelectedCookie,
        cookieVerifiedPrimaryUserFromCache(requestCookieOwner, cachedLimits),
        activityUserId,
        desktopSessionUser,
        activitySource,
      )
      && selectedCredentialAllowsNamedActivity(
        activityUserId,
        independentlyVerifiedActivityUser || "",
        { requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId },
      )) {
      attachActivityWindow(local, activityWindow, activityCachedAtMs, activitySource, {
        userId: activityUserId,
        organizationId: activityOwnerId,
      });
      local.source += activitySource === "disk-cache" ? "+cached-activity" : "+activity";
    }
    annotateInheritedObservation(local, Date.parse(local.primary_window?.observed_at || ""), nowMs);
    const patLinkedToNamedLog = Boolean(
      requestPatOwner
      && (
        (usageUserIdOf(liveIdentity) && usageUserIdOf(liveIdentity) === usageUserIdOf(local))
        || (organizationIdOf(liveIdentity) && organizationIdOf(liveIdentity) === organizationIdOf(local)
          && !usageUserIdOf(local) && !personalOwnerOf(local))
        || (!usageUserIdOf(local) && !personalOwnerOf(local) && !organizationIdOf(local))
      ),
    );
    if (requestPatOwner && (!usageUserIdOf(local) && !personalOwnerOf(local) && !organizationIdOf(local) || patLinkedToNamedLog)) {
      local.pat_owner = requestPatOwner;
    }
    const tokenLinkedToNamedLog = Boolean(
      requestTokenOwner
      && (
        (credentialUserId && activityUsersMatch(credentialUserId, usageUserIdOf(local) || personalOwnerOf(local)))
        || (identityString(cachedLimits?.token_owner) === requestTokenOwner
          && identityString(cachedLimits?.user_id)
          && activityUsersMatch(cachedLimits.user_id, usageUserIdOf(local) || personalOwnerOf(local)))
        || (organizationIdOf(cachedLimits) && organizationIdOf(cachedLimits) === organizationIdOf(local)
          && !usageUserIdOf(local) && !personalOwnerOf(local)
          && !usageUserIdOf(cachedLimits) && !personalOwnerOf(cachedLimits))
        || (!usageUserIdOf(local) && !personalOwnerOf(local) && !organizationIdOf(local)
          && !identityString(cachedLimits?.user_id) && !organizationIdOf(cachedLimits))
      ),
    );
    if (requestTokenOwner && tokenLinkedToNamedLog) local.token_owner = requestTokenOwner;
    const cookieVerifiedPrimaryUserForStandalone = (requestCookieOwner
      && requestCookieOwner === identityString(cachedLimits?.cookie_owner))
      ? (usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits))
      : "";
    const orgOnlySelection = Boolean(
      (organizationIdOf(liveIdentity) || credentialOrganizationId
        || (requestCookieOwner && requestCookieOwner === identityString(cachedLimits?.cookie_owner)
          && organizationIdOf(cachedLimits)))
      && !credentialUserId && !establishedSelectedUser && !usageUserIdOf(liveIdentity)
      && !desktopSessionUser && !cookieVerifiedPrimaryUserForStandalone
    );
    const independentlySelectedAddOnUser = credentialUserId || establishedSelectedUser
      || usageUserIdOf(liveIdentity)
      || cookieVerifiedPrimaryUserForStandalone
      || (desktopSessionUser && desktopSessionUser.startsWith("__personal__:")
        ? desktopSessionUser.slice("__personal__:".length)
        : desktopSessionUser);
    const selectedAddOnUserForStandalone = independentlySelectedAddOnUser
      || (!orgOnlySelection ? usageUserIdOf(local) : "");
    const standaloneNamedAddOnUser = identityString(local.addon_user_id)
      || identityString(local.addon_personal_owner);
    if (standaloneNamedAddOnUser
      && !(selectedAddOnUserForStandalone && activityUsersMatch(selectedAddOnUserForStandalone, standaloneNamedAddOnUser))) {
      delete local.tertiary_window;
      delete local.addon_user_id;
      delete local.addon_personal_owner;
    }
    const standalonePrimaryUserMatch = Boolean(
      (credentialUserId && usageUserIdOf(local)
        && activityUsersMatch(credentialUserId, usageUserIdOf(local)))
      || (establishedSelectedUser && usageUserIdOf(local)
        && activityUsersMatch(establishedSelectedUser, usageUserIdOf(local)))
      || (usageUserIdOf(liveIdentity) && usageUserIdOf(local)
        && activityUsersMatch(usageUserIdOf(liveIdentity), usageUserIdOf(local)))
      || (desktopSessionUser && usageUserIdOf(local)
        && activityUsersMatch(desktopSessionUser, usageUserIdOf(local)))
      || (cookieVerifiedPrimaryUserForStandalone && usageUserIdOf(local)
        && activityUsersMatch(cookieVerifiedPrimaryUserForStandalone, usageUserIdOf(local)))
      || (credentialUserId && personalOwnerOf(local)
        && activityUsersMatch(credentialUserId, personalOwnerOf(local)))
      || (establishedSelectedUser && personalOwnerOf(local)
        && activityUsersMatch(establishedSelectedUser, personalOwnerOf(local)))
      || (usageUserIdOf(liveIdentity) && personalOwnerOf(local)
        && activityUsersMatch(usageUserIdOf(liveIdentity), personalOwnerOf(local)))
      || (desktopSessionUser && personalOwnerOf(local)
        && activityUsersMatch(desktopSessionUser, personalOwnerOf(local)))
    );
    const cookieConflictsMemberPrimary = Boolean(
      cookieVerifiedPrimaryUserForStandalone
      && local.organization_quota !== true
      && (
        ((usageUserIdOf(local) || personalOwnerOf(local))
          && !activityUsersMatch(
            cookieVerifiedPrimaryUserForStandalone,
            usageUserIdOf(local) || personalOwnerOf(local),
          ))
        || cookieVerifiedConflictsUnlabeledMember(
          local,
          cookieVerifiedPrimaryUserForStandalone,
          desktopSessionUser,
        )
      )
    );
    if (cookieConflictsMemberPrimary
      || (orgOnlySelection
        && local.organization_quota !== true
        && (local.primary_window || local.quota_exceeded === true)
        && !standalonePrimaryUserMatch)) {
      delete local.primary_window;
      delete local.quota_exceeded;
    }
    const cachedAddOnUserForStandalone = identityString(cachedLimits?.addon_user_id)
      || identityString(cachedLimits?.addon_personal_owner)
      || (cachedLimits?.tertiary_window?.limit_credits > 0
        ? (usageUserIdOf(cachedLimits) || personalOwnerOf(cachedLimits))
        : "");
    const droppedForeignCachedAddOn = Boolean(
      cachedAddOnUserForStandalone
      && cachedLimits?.tertiary_window?.limit_credits > 0
      && !(selectedAddOnUserForStandalone && activityUsersMatch(selectedAddOnUserForStandalone, cachedAddOnUserForStandalone))
      && !(requestCookieOwner && requestCookieOwner === identityString(cachedLimits?.cookie_owner))
      && (identityString(local.addon_user_id) || identityString(local.addon_personal_owner)) !== cachedAddOnUserForStandalone
    );
    const selectedUserConflictsCachedAddOnStandalone = Boolean(
      cachedAddOnUserForStandalone
      && (
        (usageUserIdOf(local) && !activityUsersMatch(usageUserIdOf(local), cachedAddOnUserForStandalone))
        || (credentialUserId && !activityUsersMatch(credentialUserId, cachedAddOnUserForStandalone))
        || (establishedSelectedUser && !activityUsersMatch(establishedSelectedUser, cachedAddOnUserForStandalone))
      )
    );
    const standaloneAddOnUser = identityString(local.addon_user_id)
      || identityString(local.addon_personal_owner)
      || usageUserIdOf(local);
    const independentlyVerifiedReplacementAddOn = Boolean(
      local.tertiary_window?.limit_credits > 0
      && standaloneAddOnUser
      && (
        (selectedAddOnUserForStandalone && activityUsersMatch(selectedAddOnUserForStandalone, standaloneAddOnUser))
        || (requestCookieOwner && requestCookieOwner === identityString(local.cookie_owner))
      )
    );
    const standaloneAddOnCopiedFromCache = Boolean(
      local.tertiary_window?.limit_credits > 0
      && cachedLimits?.tertiary_window?.limit_credits > 0
      && local.tertiary_window.limit_credits === cachedLimits.tertiary_window.limit_credits
      && local.tertiary_window.remaining_credits === cachedLimits.tertiary_window.remaining_credits
      && (local.tertiary_window.observed_at || "") === (cachedLimits.tertiary_window.observed_at || "")
    );
    if (standaloneAddOnCopiedFromCache
      && ownerlessAddOnUnverifiedForSelectedCredential(local, cachedLimits, {
        requestPatOwner, requestTokenOwner,
      })) {
      delete local.tertiary_window;
      delete local.addon_user_id;
      delete local.addon_personal_owner;
    }
    const standaloneStillServable = Boolean(
      logHasUsableWindow(local)
      || local.quota_exceeded === true
      || (local.primary_window && local.primary_window.limit_credits === 0 && local.organization_quota !== true)
    );
    if (standaloneStillServable) {
      if (selectedUserConflictsCachedAddOnStandalone) {
        const localAddOnUser = identityString(local.addon_user_id) || identityString(local.addon_personal_owner);
        const selectedForAddOn = usageUserIdOf(local) || credentialUserId || establishedSelectedUser || "";
        const keepReplacementAddOn = Boolean(
          local.tertiary_window?.limit_credits > 0
          && (
            (localAddOnUser && selectedForAddOn && activityUsersMatch(localAddOnUser, selectedForAddOn))
            || (
              local.tertiary_window.limit_credits !== cachedLimits?.tertiary_window?.limit_credits
              || local.tertiary_window.remaining_credits !== cachedLimits?.tertiary_window?.remaining_credits
              || (local.tertiary_window.observed_at || "") !== (cachedLimits?.tertiary_window?.observed_at || "")
            )
          )
        );
        if (!keepReplacementAddOn) {
          delete local.tertiary_window;
          delete local.addon_user_id;
          delete local.addon_personal_owner;
        }
        const keepForeignAddOnOnDisk = Boolean(
          !keepReplacementAddOn
          && sameOrganizationForPreservedAddOn(local, cachedLimits)
          && (credentialUserId || establishedSelectedUser || !requestTokenOwner)
        );
        if (keepForeignAddOnOnDisk) {
          persistLimits({
            ...local,
            ...preservedCachedAddOnFields(cachedLimits, cachedAddOnUserForStandalone),
          }, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
        } else {
          persistLimits(local, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
        }
      } else if (!droppedForeignCachedAddOn || independentlyVerifiedReplacementAddOn) {
        persistLimits(local, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
      } else if (droppedForeignCachedAddOn
        && sameOrganizationForPreservedAddOn(local, cachedLimits)) {
        persistLimits({
          ...local,
          ...preservedCachedAddOnFields(cachedLimits, cachedAddOnUserForStandalone),
        }, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
      }
      return local;
    }
  }
  if (ipcLive && !desktopUserConflicts
    && !desktopConflictsWithEstablished
    && !cookieVerifiedConflictsMemberPrimary(ipcLive, cookieVerifiedPrimaryUserForLive)
    && !cookieVerifiedConflictsForeignOrganization(ipcLive, cookieVerifiedOrganizationIdForLive)
    && !cookieVerifiedConflictsUnmatchedSharedPrimary(
      ipcLive,
      cookieVerifiedPrimaryUserForLive,
      cookieVerifiedOrganizationIdForLive,
    )
    && !namedIdentityConflictsWithSelectedOwnedCache(ipcLive, cachedLimits, requestPatOwner, requestTokenOwner)
    && !organizationIdentitiesConflict(liveIdentity, ipcLive)
    && !(credentialOrganizationId && (knownPersonalDesktop || (ipcOwnerVerified && isPersonalPlan(ipcLive))))
    && !ipcPersonalConflictsWithSelected(ipcLive, credentialUserId)
    && !(personalOwnerOf(cachedLimits)
      && credentialUserId
      && personalOwnerOf(cachedLimits) === `__personal__:${credentialUserId}`
      && personalOwnersConflict(ipcLive, cachedLimits))
    && !(organizationIdOf(cachedLimits) && !organizationIdOf(ipcLive)
      && !identifiedLiveMayReplaceForeignCache(ipcLive, cachedLimits))
    && !(isPersonalPlan(ipcLive) && organizationIdOf(cachedLimits)
      && !identifiedLiveMayReplaceForeignCache(ipcLive, cachedLimits))
    && !(hasSelectedCookie && cookieVerifiedOrganizationIdForLive
      && isPersonalPlan(ipcLive)
      && !(cookieVerifiedPrimaryUserForLive
        && activityUsersMatch(
          cookieVerifiedPrimaryUserForLive,
          usageUserIdOf(ipcLive) || personalOwnerOf(ipcLive),
        )))) {
    if (activityWindow && !ipcLive.secondary_window
      && activityCompatibleWithResult(ipcLive, activityOwnerId, personalDesktopOwner, "", activityUserId)
      && cookieAllowsActivityAttachment(
        hasSelectedCookie,
        cookieVerifiedPrimaryUserForLive,
        activityUserId,
        desktopSessionUser,
        activitySource,
      )
      && (activitySource !== "disk-cache"
        || selectedCredentialAllowsNamedActivity(
          activityUserId,
          credentialUserId || establishedSelectedUser || usageUserIdOf(liveIdentity) || "",
          { requestPatOwner, requestTokenOwner, credentialOrganizationId, credentialUserId },
        ))) {
      attachActivityWindow(ipcLive, activityWindow, activityCachedAtMs, activitySource, {
        userId: activityUserId,
        organizationId: activityOwnerId,
      });
    }
    const mayWriteIpc = !(organizationIdOf(cachedLimits) && !organizationIdOf(ipcLive)
        && !identifiedLiveMayReplaceForeignCache(ipcLive, cachedLimits))
      && !(organizationIdOf(cachedLimits) && !ipcOwnerVerified
        && !identifiedLiveMayReplaceForeignCache(ipcLive, cachedLimits))
      && shouldWriteLiveLimits(ipcLive, cachedLimits, nowMs)
      && !unidentifiedLiveMustNotWrite(ipcLive, {
        ownerVerified: ipcOwnerVerified,
        requestPatOwner, requestTokenOwner, credentialUserId, credentialOrganizationId,
        cachedLimits,
      });
    applyCookieVerifiedWindowFilter(ipcLive, cookieVerifiedPrimaryUserForLive, {
      requestCookieOwner,
      desktopSessionUser,
      cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdForLive,
    });
    if (mayWriteIpc && ipcMatchesEstablishedOwner) {
      stampSelectedTokenOnIdentifiedIpc(ipcLive, cachedLimits, requestTokenOwner, credentialUserId);
      persistLimits(ipcLive, { home, nowMs, namespace: cacheNamespace, personalOwner: personalDesktopOwner });
    }

          if (activityWindow && activitySource === "provider-api" && ipcMatchesEstablishedOwner) {
            const mayPersistIpcActivity = !hasSelectedCookie
              || (
                activityUsersMatch(cookieVerifiedPrimaryUserForLive, activityUserId || desktopSessionUser)
                && cookieAllowsActivityOrganization(
                  cookieVerifiedOrganizationIdForLive,
                  activityOwnerId || activityWindow?.organization_id,
                )
              );
            const ipcVerifiedOrg = organizationIdOf(ipcLive)
              || canonicalOrganizationId(activityOwnerId)
              || canonicalOrganizationId(activityWindow?.organization_id)
              || "";
            const liveActivityOrg = canonicalOrganizationId(activityOwnerId)
              || canonicalOrganizationId(activityWindow?.organization_id);
            const selectedOrganization = hasSelectedCookie
              ? (canonicalOrganizationId(cookieVerifiedOrganizationIdForLive) || "")
              : ipcVerifiedOrg;
            if (mayPersistIpcActivity
              && !knownTeamsActivityLacksOrganization(rpcAuth, activityOwnerId, activityWindow)
              && ipcVerifiedOrg && liveActivityOrg && ipcVerifiedOrg === liveActivityOrg) {
              persistActivity(activityWindow, {
                home, nowMs, namespace: cacheNamespace,
                organizationId: activityOwnerId,
                userId: activityUserId,
                selectedOrganization,
                selectedUser: hasSelectedCookie
                  ? (cookieVerifiedPrimaryUserForLive || credentialUserId || "")
                  : (usageUserIdOf(ipcLive) || activityUserId || credentialUserId || ""),
              });
            }
          }
    if (ipcMatchesEstablishedOwner) return ipcLive;
  }

  const activityFileUser = activityUserId || "";
  const activityMatchesSelectedCredential = !requestPatOwner && !requestTokenOwner
    || (credentialUserId && activityFileUser && activityUsersMatch(credentialUserId, activityFileUser))
    || (patEstablishedUser && activityFileUser && activityUsersMatch(patEstablishedUser, activityFileUser))
    || (tokenEstablishedUser && activityFileUser && activityUsersMatch(tokenEstablishedUser, activityFileUser))
    || (requestPatOwner && identityString(cachedLimits?.pat_owner) === requestPatOwner
      && identityString(cachedLimits?.user_id)
      && activityFileUser
      && activityUsersMatch(cachedLimits.user_id, activityFileUser))
    || (requestTokenOwner && identityString(cachedLimits?.token_owner) === requestTokenOwner
      && identityString(cachedLimits?.user_id)
      && activityFileUser
      && activityUsersMatch(cachedLimits.user_id, activityFileUser))
    || (!(requestPatOwner || requestTokenOwner) && !(desktopSessionUser || activityUserId));
  if (activityWindow && !desktopUserConflicts && activityMatchesSelectedCredential
    && !(diskCredentialsUnresolved && !requestHasIndependentOwner && activitySource === "disk-cache")
    && !(hasSelectedCookie && activitySource === "disk-cache")
    && !(cookieVerifiedPrimaryUserForLive && (activityUserId || desktopSessionUser)
      && !activityUsersMatch(cookieVerifiedPrimaryUserForLive, activityUserId || desktopSessionUser))
    && cookieAllowsActivityOrganization(
      cookieVerifiedOrganizationIdForLive,
      activityOwnerId || activityWindow?.organization_id,
    )
    && cookieAllowsActivityAttachment(
      hasSelectedCookie,
      cookieVerifiedPrimaryUserForLive,
      activityUserId,
      desktopSessionUser,
      activitySource,
    )) {
    const selectedActivityUser = (desktopSessionUser
      ? (desktopSessionUser.startsWith("__personal__:")
        ? desktopSessionUser.slice("__personal__:".length)
        : desktopSessionUser)
      : "") || credentialUserId || patEstablishedUser || tokenEstablishedUser || "";
    const cachedActivityUser = activityUserId.startsWith("__personal__:")
      ? activityUserId.slice("__personal__:".length)
      : activityUserId;
    // When no credential is selected, keep the cached activity owner so a
    // desktop-only session can recover its Ultimate window after close.
    const activityOnlyUser = selectedActivityUser
      || (!credentialUserId && !credentialOrganizationId && !requestPatOwner && !requestTokenOwner
        && !diskCredentialsUnresolved
        ? cachedActivityUser
        : "")
      || "";
    const activityLooksPersonal = Boolean(
      knownPersonalDesktop
      || (credentialUserId && !credentialOrganizationId)
      || (identityString(activityOwnerId) && activityOwnerId.startsWith("__personal__:")),
    );
    const cachedPlanOwnerMatches = typeof cachedLimits?.plan_label === "string"
      && cachedLimits.plan_label.startsWith("personal")
      && Boolean(activityOnlyUser)
      && (
        activityUsersMatch(cachedLimits.user_id, activityOnlyUser)
        || activityUsersMatch(personalOwnerOf(cachedLimits), activityOnlyUser)
        || activityUsersMatch(personalOwnerOf(cachedLimits), `__personal__:${activityOnlyUser}`)
      );
    const verifiedPersonalPlan = typeof rpcAuth?.userType === "string" && rpcAuth.userType.startsWith("personal")
      ? rpcAuth.userType
      : (cachedPlanOwnerMatches ? cachedLimits.plan_label : "");
    const activityOnlyPlan = verifiedPersonalPlan || null;
    const activityOnlyPlanForMatch = activityOnlyPlan || (activityLooksPersonal ? "personal" : null);
    const cachedActivityOrganization = identityString(activityOwnerId)
      && !activityOwnerId.startsWith("__personal__:")
      ? activityOwnerId
      : "";
    const displayedOwner = knownPersonalDesktop || activityLooksPersonal
      ? ""
      : (credentialOrganizationId || organizationIdOf(desktopIdentity)
        || (!credentialUserId && !credentialOrganizationId && !requestPatOwner && !requestTokenOwner
          && !diskCredentialsUnresolved
          ? cachedActivityOrganization
          : "")
        || "");
    const activityOnlyPersonalOwner = activityLooksPersonal && activityOnlyUser
      ? `__personal__:${activityOnlyUser}`
      : "";
    const activityOnlyResult = {
      plan_label: activityOnlyPlanForMatch,
      organization_id: displayedOwner,
      ...(activityOnlyUser ? { user_id: activityOnlyUser } : {}),
      ...(activityOnlyPersonalOwner ? { personal_owner: activityOnlyPersonalOwner } : {}),
    };
    if (activityCompatibleWithResult(activityOnlyResult, activityOwnerId, personalDesktopOwner, displayedOwner, activityUserId)) {
      const activityOnlyLimits = {
        configured: true,
        error: null,
        plan_label: displayedOwner ? null : activityOnlyPlan,
        organization_id: displayedOwner || undefined,
        ...(activityOnlyUser ? { user_id: activityOnlyUser } : {}),
        ...(activityOnlyPersonalOwner ? { personal_owner: activityOnlyPersonalOwner } : {}),
        primary_window: null,
        source: activitySource === "disk-cache" ? "cached-activity" : "local-ipc+provider-api",
      };
      attachActivityWindow(activityOnlyLimits, activityWindow, activityCachedAtMs, activitySource, {
        userId: activityUserId,
        organizationId: activityOwnerId,
      });
      if (activitySource !== "disk-cache"
        && (canonicalOrganizationId(activityOwnerId) || canonicalOrganizationId(activityWindow?.organization_id))) {
        persistActivity(activityWindow, {
          home, nowMs, namespace: cacheNamespace,
          organizationId: activityOwnerId,
          userId: activityUserId,
          selectedOrganization: hasSelectedCookie
            ? (canonicalOrganizationId(cookieVerifiedOrganizationIdForLive) || "")
            : (credentialOrganizationId
              || (activitySource !== "disk-cache"
                ? (canonicalOrganizationId(activityOwnerId)
                  || canonicalOrganizationId(activityWindow?.organization_id)
                  || "")
                : "")
              || ""),
          selectedUser: credentialUserId
            || cookieVerifiedPrimaryUserForLive
            || (
              !requestPatOwner && !requestTokenOwner && !credentialUserId && !hasSelectedCookie
              && activitySource !== "disk-cache"
                ? activityUserId
                : ""
            )
            || "",
        });
      }
      return activityOnlyLimits;
    }
  }
  if (cachedLimits
    && requestCookieOwner
    && requestCookieOwner === identityString(cachedLimits.cookie_owner)
    && cachedLimits.organization_quota === true
    && cachedLimits.primary_window?.limit_credits > 0
    && !organizationWindowUnusable(
      cachedLimits,
      nowMs,
      cachedLimits.primary_window?._fileObservedAtMs ?? Date.parse(cachedLimits.cached_at || ""),
    )) {
    const returned = { ...cachedLimits };
    applyCookieVerifiedWindowFilter(returned, cookieVerifiedPrimaryUserForLive, {
      requestCookieOwner,
      desktopSessionUser,
      cookieVerifiedOrganizationId: cookieVerifiedOrganizationIdForLive,
    });
    const addOnOwner = identityString(returned.addon_user_id)
      || identityString(returned.addon_personal_owner);
    if (addOnOwner
      && !(cookieVerifiedPrimaryUserForLive
        && activityUsersMatch(cookieVerifiedPrimaryUserForLive, addOnOwner))) {
      delete returned.tertiary_window;
      delete returned.addon_user_id;
      delete returned.addon_personal_owner;
    }
    const embeddedActivityUser = identityString(returned.secondary_window?.user_id);
    if (returned.secondary_window && cookieVerifiedPrimaryUserForLive
      && embeddedActivityUser
      && !activityUsersMatch(cookieVerifiedPrimaryUserForLive, embeddedActivityUser)) {
      delete returned.secondary_window;
    }
    if (cookieVerifiedOrganizationIdForLive) {
      const cookieActivityRecord = readQoderActivityRecord({
        home, nowMs, namespace: cacheNamespace,
        organizationId: cookieVerifiedOrganizationIdForLive,
        userId: cookieVerifiedPrimaryUserForLive,
      });
      const cookieDiskWindow = cookieActivityRecord?.window;
      const cookieRecordOrg = canonicalOrganizationId(cookieActivityRecord?.organizationId)
        || canonicalOrganizationId(cookieDiskWindow?.organization_id);
      const cookieRecordUser = identityString(cookieDiskWindow?.user_id);
      if (cookieDiskWindow
        && cookieRecordOrg === canonicalOrganizationId(cookieVerifiedOrganizationIdForLive)
        && cookieRecordUser
        && cookieVerifiedPrimaryUserForLive
        && activityUsersMatch(cookieRecordUser, cookieVerifiedPrimaryUserForLive)) {
        attachActivityWindow(returned, cookieDiskWindow, cookieActivityRecord.cachedAtMs, "disk-cache", {
          userId: cookieRecordUser,
          organizationId: cookieRecordOrg,
        });
      }
    }
    return stripIneligibleEmbeddedActivity(returned, {
      hasSelectedCookie: true,
      requestCookieOwner,
      cookieVerifiedPrimaryUser: cookieVerifiedPrimaryUserForLive,
      selectedUser: credentialUserId || cookieVerifiedPrimaryUserForLive || "",
      requestPatOwner,
      requestTokenOwner,
      credentialOrganizationId,
      credentialUserId,
    });
  }
  if (lastError) {
    return {
      configured: true,
      error: lastError.message || "Qoder usage fetch failed.",
      auth_action_required: lastError.code === "AUTH_EXPIRED" ? "reauth" : undefined,
      ...(requestCookieOwner ? { cookie_owner: requestCookieOwner } : {}),
      ...(requestPatOwner ? { pat_owner: requestPatOwner } : {}),
      ...(requestTokenOwner ? { token_owner: requestTokenOwner } : {}),
    };
  }
  return {
    configured: false,
    ...(requestCookieOwner ? { cookie_owner: requestCookieOwner } : {}),
    ...(requestPatOwner ? { pat_owner: requestPatOwner } : {}),
    ...(requestTokenOwner ? { token_owner: requestTokenOwner } : {}),
  };
}

// CN has its own CLI credentials, legacy desktop root and cache namespace.
function fetchQoderCnLimits(opts = {}) {
  return fetchQoderLimits({
    ...opts,
    appDir: "QoderCN",
    envPrefix: "QODER_CN",
    site: QODER_SITES.china,
    sitePinned: true,
    cacheNamespace: "cn",
    cliLimitsRequest: fetchQoderCnCliLimits,
  });
}

module.exports = {
  QODER_SITES,
  qoderAccountSelectionKey,
  loadQoderAccountSelection,
  normalizeQoderUsageResponse,
  normalizeQoderRpcUsage,
  normalizeQoderActivityResponse,
  qoderRequestHeaders,
  fetchQoderUsage,
  qoderRpcRequest,
  buildQoderActivityHeaders,
  fetchQoderActivity,
  readQoderActivityCache,
  readQoderActivityRecord,
  incomingActivityEstablishesDiskOrganization,
  QODER_ACTIVITY_CACHE_MAX_AGE_MS,
  qoderSameInode,
  qoderLockCoordinationKey,
  withQoderCacheLock,
  retireStaleQoderLock,
  lastStaleLockRetireDiagnostic,
  retireFileIfSameInode,
  fileOwnerAlive,
  fileOwnerAliveFromRecord,
  currentProcessStarttime,
  reconcileCompatibleWindowsWithDisk,
  pendingHasNewerCompatibleWindow,
  activityUsersMatch,
  usageUserIdOf,
  activityCompatibleWithResult,
  selectedCookieFingerprint,
  canonicalQoderPlanLabel,
  isPersonalPlan,
  isOrganizationAccountType,
  readQoderActivityCachedAtMs,
  writeQoderActivityCache,
  readQoderLimitsCache,
  writeQoderLimitsCache,
  parseQoderQuotaLog,
  parseQoderAccountUsageLog,
  readQoderLocalQuota,
  fetchQoderLimits,
  fetchQoderCnLimits,
  takeoverRenameIsDestinationCollision,
};
