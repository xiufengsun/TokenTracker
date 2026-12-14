"use strict";

// Token Lab (api.tokenlab.amd.com, AMD) budget monitoring.
//
// Token Lab is a pay-as-you-go gateway in front of AMD-hosted open models. It
// publishes NO usage or balance endpoint: the documented surface is
// /v1/chat/completions, /v1/messages, /v1/messages/count_tokens, /v1/models,
// /v1/ocr, /v1/audio/speech and /v1/systemone, and every one of them except a
// successful chat completion answers without quota information. The remaining
// budget only appears in the `x-ratelimit-*-user-budget-usd` header family of a
// 200 `POST /v1/chat/completions` response:
//
//   x-ratelimit-limit-user-budget-usd:     5.000000
//   x-ratelimit-remaining-user-budget-usd: 4.991557
//   x-ratelimit-used-user-budget-usd:      0.008443
//   x-ratelimit-reset-user-budget-usd:     1799659891   (epoch seconds)
//   x-ratelimit-limit-user-rpm:            30
//   x-ratelimit-remaining-user-rpm:        29
//
// (/v1/models, /v1/messages, /v1/messages/count_tokens, 4xx bodies and OPTIONS
// were each verified to carry no such headers.)
//
// Reading them therefore costs one *billed* completion, so this module spends
// the smallest possible one: one-token prompt, `max_tokens: 1`, and the
// cheapest model in the catalog. The in-memory refresh gate
// (TOKENLAB_LIVE_REFRESH_MS) keeps that to one probe per five minutes per
// key/endpoint/model triple regardless of how often the dashboard polls, and
// the last-good disk cache (0600 JSON, written only on a live success, bound to
// the API key fingerprint) survives restarts and transient failures.
//
// The budget is a dollar allowance with a server-supplied reset instant, which
// is exactly the shape the panel's window bar renders, so this provider
// publishes one window plus the informative per-minute request rate. Nothing
// here invents quota windows: an unreadable header set yields an error, never a
// fabricated 0% bar.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readStoredApiKey } = require("./provider-api-key-store");

const TOKENLAB_DEFAULT_BASE_URL = "https://api.tokenlab.amd.com/v1";
const TOKENLAB_ENV_NAME = "TOKENLAB_API_KEY";
const TOKENLAB_BASE_URL_ENV_NAME = "TOKENLAB_BASE_URL";
const TOKENLAB_PROBE_MODEL_ENV_NAME = "TOKENLAB_PROBE_MODEL";
const TOKENLAB_LIMITS_CACHE_FILE = "tokenlab-limits-cache.json";
// The aggregate fetch wraps this provider in a 15s budget (DEFAULT_PROVIDER_TIMEOUT_MS),
// so the catalog read and the probe stay under it: an expired outer budget would
// return an error and skip the last-good cache fallback.
const TOKENLAB_CATALOG_TIMEOUT_MS = 5_000;
const TOKENLAB_REQUEST_TIMEOUT_MS = 9_000;
// One billed probe per refresh window. The panel may poll every minute; the
// budget headers cannot move faster than real traffic anyway.
const TOKENLAB_LIVE_REFRESH_MS = 5 * 60 * 1000;
// A dollar budget with a reset instant ages like a balance between top-ups, so
// the last-good copy is bounded by a pure TTL (the ark/deepseek rule) rather
// than by the next reset instant.
const TOKENLAB_BALANCE_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const TOKENLAB_PROBE_MAX_TOKENS = 1;
// Smallest catalog entries first: the probe only needs any 200 response, so
// picking the cheapest model keeps the refresh cost at a fraction of a cent.
const TOKENLAB_PREFERRED_PROBE_MODELS = Object.freeze([
  "MiniCPM5-2B",
  "MiniCPM-V-4.7-1B",
  "Gemma-4-31B-IT",
  "Qwen3.8-27B",
]);
const TOKENLAB_PROBE_PROMPT = "hi";

const BUDGET_LIMIT_HEADER = "x-ratelimit-limit-user-budget-usd";
const BUDGET_REMAINING_HEADER = "x-ratelimit-remaining-user-budget-usd";
const BUDGET_USED_HEADER = "x-ratelimit-used-user-budget-usd";
const BUDGET_RESET_HEADER = "x-ratelimit-reset-user-budget-usd";
const RPM_LIMIT_HEADER = "x-ratelimit-limit-user-rpm";
const RPM_REMAINING_HEADER = "x-ratelimit-remaining-user-rpm";

const MIN_RESET_EPOCH_SECONDS = Date.UTC(2000, 0, 1) / 1000;
const MAX_RESET_EPOCH_SECONDS = Date.UTC(2100, 0, 1) / 1000;

function readTokenlabApiKey({ home, trackerDir, env = process.env } = {}) {
  const envKey =
    env && typeof env === "object" && typeof env[TOKENLAB_ENV_NAME] === "string"
      ? env[TOKENLAB_ENV_NAME].trim()
      : "";
  if (envKey) return { apiKey: envKey, source: "env" };
  const stored = readStoredApiKey({ provider: "tokenlab", trackerDir, home });
  return stored ? { apiKey: stored, source: "stored" } : null;
}

function resolveTokenlabBaseUrl(env = process.env) {
  const raw =
    env && typeof env === "object" && typeof env[TOKENLAB_BASE_URL_ENV_NAME] === "string"
      ? env[TOKENLAB_BASE_URL_ENV_NAME].trim()
      : "";
  const base = raw || TOKENLAB_DEFAULT_BASE_URL;
  return base.replace(/\/+$/, "");
}

/**
 * Header lookup that accepts both a fetch `Headers` instance and a plain
 * object (tests and proxies hand back either). Header names are
 * case-insensitive on the wire, so the plain-object path must match loosely.
 */
function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    const direct = headers.get(name);
    return typeof direct === "string" ? direct : null;
  }
  if (typeof headers !== "object") return null;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() !== wanted) continue;
    if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : null;
    return typeof value === "string" ? value : value == null ? null : String(value);
  }
  return null;
}

// Budget numbers are decimal strings ("4.991557"). An empty or unparseable
// value must drop out instead of coercing to 0, which would read as a full
// budget left.
function headerNumber(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function resetInstantIso(value) {
  const seconds = headerNumber(value);
  if (seconds === null) return null;
  if (seconds < MIN_RESET_EPOCH_SECONDS || seconds > MAX_RESET_EPOCH_SECONDS) return null;
  const ms = Math.round(seconds * 1000);
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * Normalize the budget headers into the numbers the window bar needs.
 * Returns null when the allowance itself is missing or non-positive — without
 * a limit there is no percentage to show, and a 0% bar would be a lie.
 */
function parseTokenlabRateLimitHeaders(headers) {
  const limit = headerNumber(headerValue(headers, BUDGET_LIMIT_HEADER));
  if (limit === null || limit <= 0) return null;
  const remainingRaw = headerNumber(headerValue(headers, BUDGET_REMAINING_HEADER));
  const usedRaw = headerNumber(headerValue(headers, BUDGET_USED_HEADER));
  let used = usedRaw;
  let remaining = remainingRaw;
  if (used === null && remaining !== null) used = Math.max(0, limit - remaining);
  if (remaining === null && used !== null) remaining = Math.max(0, limit - used);
  if (used === null || remaining === null) return null;
  return {
    limit_usd: limit,
    used_usd: Math.min(used, limit),
    remaining_usd: remaining,
    reset_at: resetInstantIso(headerValue(headers, BUDGET_RESET_HEADER)),
    limit_rpm: headerNumber(headerValue(headers, RPM_LIMIT_HEADER)),
    remaining_rpm: headerNumber(headerValue(headers, RPM_REMAINING_HEADER)),
  };
}

/** One window row for the panel: dollars used against the dollar allowance. */
function tokenlabBudgetWindow(reading) {
  if (!reading || !(reading.limit_usd > 0)) return null;
  const pct = Math.min(100, Math.max(0, (reading.used_usd / reading.limit_usd) * 100));
  return {
    used_percent: pct,
    reset_at: reading.reset_at,
    used_credits: reading.used_usd,
    limit_credits: reading.limit_usd,
    remaining_credits: reading.remaining_usd,
    unit: "usd",
  };
}

// The fingerprint labels a credential, so it comes from a memory-hard KDF
// rather than a bare fast hash (CodeQL flags sha256 over stored/env keys; the
// deepseek and ark key labels hit the same alert). Memoized per key: scrypt is
// intentionally slow.
const TOKENLAB_FINGERPRINT_SALT = "tokentracker/tokenlab-limits-cache/v1";
let fingerprintMemo = null;

function keyFingerprint(apiKey) {
  const key = String(apiKey);
  if (fingerprintMemo?.key === key) return fingerprintMemo.hex;
  const hex = crypto
    .scryptSync(key, TOKENLAB_FINGERPRINT_SALT, 16, {
      N: 2 ** 15,
      r: 8,
      p: 1,
      maxmem: 128 * 2 ** 15 * 8 * 2,
    })
    .toString("hex");
  fingerprintMemo = { key, hex };
  return hex;
}

function resolveTokenlabLimitsCachePath({ trackerDir, home } = {}) {
  const dir =
    typeof trackerDir === "string" && trackerDir.trim()
      ? trackerDir.trim()
      : path.join(home || os.homedir(), ".tokentracker", "tracker");
  return path.join(dir, TOKENLAB_LIMITS_CACHE_FILE);
}

/**
 * Last-good budget snapshot. `keyFingerprint` (when given) must match the key
 * that produced the cache: a different key is a different account, and its
 * remaining budget would be a wrong answer rather than a stale one.
 */
function readTokenlabLimitsCache({ trackerDir, home, nowMs = Date.now(), keyFingerprint: expectedFingerprint } = {}) {
  const cachePath = resolveTokenlabLimitsCachePath({ trackerDir, home });
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"))?.tokenlab;
  } catch (_error) {
    return null;
  }
  const cachedAtMs = Date.parse(parsed?.cached_at || "");
  if (!Number.isFinite(cachedAtMs)) return null;
  if (cachedAtMs > nowMs + 60_000) return null;
  if (nowMs - cachedAtMs > TOKENLAB_BALANCE_CACHE_TTL_MS) return null;
  if (expectedFingerprint && parsed?.key_fingerprint !== expectedFingerprint) return null;
  const window = parsed?.primary_window;
  if (!window || !Number.isFinite(window.limit_credits) || !(window.limit_credits > 0)) return null;
  return {
    configured: true,
    error: null,
    primary_window: window,
    request_rate: parsed.request_rate || null,
    probe_model: parsed.probe_model || null,
    source: "disk-cache",
    stale: true,
    cached_at: parsed.cached_at,
  };
}

function writeTokenlabLimitsCache(limits, { trackerDir, home, nowMs = Date.now(), keyFingerprint: fingerprint } = {}) {
  if (!limits?.configured || limits.error || !limits.primary_window) return;
  const cachePath = resolveTokenlabLimitsCachePath({ trackerDir, home });
  const payload = {
    tokenlab: {
      primary_window: limits.primary_window,
      request_rate: limits.request_rate || null,
      probe_model: limits.probe_model || null,
      key_fingerprint: fingerprint || null,
      cached_at: new Date(nowMs).toISOString(),
    },
  };
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, cachePath);
  } catch (_error) {}
}

/**
 * In-memory refresh gate. Every served reading inside TOKENLAB_LIVE_REFRESH_MS
 * replays the last live probe instead of billing another one, keyed by
 * endpoint + probe model + key fingerprint so switching any of them can never
 * replay another account's numbers.
 */
const liveMemoByKey = new Map();

function liveMemoKey({ baseUrl, model, fingerprint }) {
  return `${baseUrl}\u0000${model}\u0000${fingerprint}`;
}

function resetTokenlabLiveMemoForTests() {
  liveMemoByKey.clear();
}

async function readTokenlabCatalog({ apiKey, baseUrl, fetchImpl, timeoutMs = TOKENLAB_CATALOG_TIMEOUT_MS }) {
  let response;
  try {
    response = await fetchImpl(`${baseUrl}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (_error) {
    return null;
  }
  if (!response.ok) {
    try {
      await response.body?.cancel?.();
    } catch (_error) {}
    return null;
  }
  let body;
  try {
    body = await response.json();
  } catch (_error) {
    return null;
  }
  const entries = Array.isArray(body?.data) ? body.data : [];
  return entries
    .filter((entry) => typeof entry?.id === "string" && entry.id.trim())
    .map((entry) => ({
      id: entry.id.trim(),
      // Decision/classifier models answer non-chat operations and cannot
      // serve the probe.
      chat: !(Array.isArray(entry?.architecture?.output_modalities)
        && entry.architecture.output_modalities.includes("decision")),
    }))
    .filter((entry) => entry.chat);
}

/**
 * Cheapest usable probe model: the explicit override, else the first preferred
 * id the key can actually see, else the catalog's first chat model. /v1/models
 * is free, so discovery never adds cost.
 */
async function resolveTokenlabProbeModel({ apiKey, baseUrl, fetchImpl, env = process.env, timeoutMs = TOKENLAB_CATALOG_TIMEOUT_MS }) {
  const override =
    env && typeof env === "object" && typeof env[TOKENLAB_PROBE_MODEL_ENV_NAME] === "string"
      ? env[TOKENLAB_PROBE_MODEL_ENV_NAME].trim()
      : "";
  if (override) return override;
  const catalog = await readTokenlabCatalog({ apiKey, baseUrl, fetchImpl, timeoutMs });
  if (!catalog || catalog.length === 0) return TOKENLAB_PREFERRED_PROBE_MODELS[0];
  const available = new Set(catalog.map((entry) => entry.id));
  const preferred = TOKENLAB_PREFERRED_PROBE_MODELS.find((id) => available.has(id));
  return preferred || catalog[0].id;
}

/**
 * One billed probe: a single-token completion whose only purpose is the
 * response headers. Returns {ok, reading} on a usable header set,
 * {auth_error: true, error} when the key itself is rejected (actionable, never
 * masked by cache), {error} otherwise.
 */
async function probeTokenlabBudget({ apiKey, baseUrl, model, fetchImpl, timeoutMs = TOKENLAB_REQUEST_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: TOKENLAB_PROBE_PROMPT }],
        max_tokens: TOKENLAB_PROBE_MAX_TOKENS,
        stream: false,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { error: `Token Lab budget probe failed: ${err?.message || err}` };
  }
  if (response.status === 401 || response.status === 403) {
    try {
      await response.body?.cancel?.();
    } catch (_error) {}
    return {
      auth_error: true,
      error: `Token Lab API key was rejected (${response.status}). Check the key at notebooks.amd.com/tokenlab.`,
    };
  }
  // The body carries no budget data; discard it so an idle socket cannot keep
  // the poll alive.
  try {
    await response.body?.cancel?.();
  } catch (_error) {}
  if (!response.ok) {
    return { error: `Token Lab budget probe returned ${response.status}` };
  }
  const reading = parseTokenlabRateLimitHeaders(response.headers);
  if (!reading) {
    return { error: "Token Lab returned no budget headers for this key." };
  }
  return { ok: true, reading };
}

/**
 * Fetch the Token Lab budget window. `persistCache: false` lets the caller
 * suppress the disk write while its aggregate cache generation is stale (a
 * provider-key save mid-fetch must not republish pre-save data, #837).
 */
async function fetchTokenlabLimits({
  home = os.homedir(),
  trackerDir,
  env = process.env,
  fetchImpl = fetch,
  nowMs = Date.now(),
  timeoutMs = TOKENLAB_REQUEST_TIMEOUT_MS,
  persistCache = true,
} = {}) {
  const credential = readTokenlabApiKey({ home, trackerDir, env });
  if (!credential) return { configured: false };
  const fingerprint = keyFingerprint(credential.apiKey);
  const baseUrl = resolveTokenlabBaseUrl(env);
  const model = await resolveTokenlabProbeModel({
    apiKey: credential.apiKey,
    baseUrl,
    fetchImpl,
    env,
    timeoutMs: Math.min(timeoutMs, TOKENLAB_CATALOG_TIMEOUT_MS),
  });

  const memoKey = liveMemoKey({ baseUrl, model, fingerprint });
  const memo = liveMemoByKey.get(memoKey);
  if (memo && nowMs - memo.atMs < TOKENLAB_LIVE_REFRESH_MS) {
    return { ...memo.payload, source: "probe-cache", credential_source: credential.source };
  }

  const live = await probeTokenlabBudget({ apiKey: credential.apiKey, baseUrl, model, fetchImpl, timeoutMs });
  if (live.ok) {
    const result = {
      configured: true,
      error: null,
      primary_window: tokenlabBudgetWindow(live.reading),
      request_rate: {
        limit_per_minute: live.reading.limit_rpm,
        remaining_per_minute: live.reading.remaining_rpm,
      },
      probe_model: model,
      credential_source: credential.source,
      source: "rate-limit-headers",
      stale: false,
      cached_at: new Date(nowMs).toISOString(),
    };
    liveMemoByKey.set(memoKey, { atMs: nowMs, payload: result });
    if (persistCache) {
      writeTokenlabLimitsCache(result, { trackerDir, home, nowMs, keyFingerprint: fingerprint });
    }
    return result;
  }
  if (live.auth_error) {
    liveMemoByKey.delete(memoKey);
    return { configured: true, error: live.error, auth_error: true, credential_source: credential.source };
  }
  const cached = readTokenlabLimitsCache({ trackerDir, home, nowMs, keyFingerprint: fingerprint });
  if (cached) {
    return { ...cached, probe_model: cached.probe_model || model, credential_source: credential.source };
  }
  return { configured: true, error: live.error, credential_source: credential.source };
}

module.exports = {
  TOKENLAB_DEFAULT_BASE_URL,
  TOKENLAB_ENV_NAME,
  TOKENLAB_BASE_URL_ENV_NAME,
  TOKENLAB_PROBE_MODEL_ENV_NAME,
  TOKENLAB_LIMITS_CACHE_FILE,
  TOKENLAB_CATALOG_TIMEOUT_MS,
  TOKENLAB_REQUEST_TIMEOUT_MS,
  TOKENLAB_LIVE_REFRESH_MS,
  TOKENLAB_BALANCE_CACHE_TTL_MS,
  TOKENLAB_PREFERRED_PROBE_MODELS,
  TOKENLAB_PROBE_MAX_TOKENS,
  fetchTokenlabLimits,
  headerValue,
  keyFingerprint,
  parseTokenlabRateLimitHeaders,
  probeTokenlabBudget,
  readTokenlabApiKey,
  readTokenlabLimitsCache,
  resetTokenlabLiveMemoForTests,
  resolveTokenlabBaseUrl,
  resolveTokenlabLimitsCachePath,
  resolveTokenlabProbeModel,
  tokenlabBudgetWindow,
  writeTokenlabLimitsCache,
};
