"use strict";

// Account-aggregated (cross-device) cloud reads for the local server.
//
// The native menu-bar / tray popover talks only to the local CLI server and
// knows nothing about OAuth/JWT. To make the popover show the SAME cross-device
// totals the dashboard shows in "account view", the local server mints a
// short-lived access token from the InsForge refresh token it already relays
// (see local-api.js cookie relay) and proxies the `tokentracker-account-*` edge
// functions. Those functions mirror the local `tokentracker-usage-*` response
// schema exactly, so the popover renders the cloud payload unchanged.

const { DEFAULT_BASE_URL, DEFAULT_ANON_KEY, CLOUDFLARE_API_URL, dataBaseUrlFor } = require("./runtime-config");
const { expandHeatmapCompact } = require("./heatmap-compact");
const { functionUrlFor, fetchFunctionResponse } = require("./function-url");

// usage-* (local CLI) → account-* (cloud) slug map. Only these have a
// cross-device cloud equivalent; project-usage / usage-limits / category
// breakdown remain local-only and are intentionally absent here.
const USAGE_TO_ACCOUNT_SLUG = {
  "tokentracker-usage-summary": "tokentracker-account-summary",
  "tokentracker-usage-daily": "tokentracker-account-daily",
  "tokentracker-usage-hourly": "tokentracker-account-hourly",
  "tokentracker-usage-monthly": "tokentracker-account-monthly",
  "tokentracker-usage-heatmap": "tokentracker-account-heatmap",
  "tokentracker-usage-model-breakdown": "tokentracker-account-model-breakdown",
};

function accountSlugFor(usageSlug) {
  return USAGE_TO_ACCOUNT_SLUG[usageSlug] || null;
}

// The heatmap renders a 52-week grid out of a handful of active days, so the
// dense form is mostly zero-filled cells and repeated keys: ~42 KB on the wire
// for ~12 KB of data, and this proxy accounts for 94% of those reads. Asking
// for the sparse rows and rebuilding the grid in `expandHeatmapCompact` gives
// the caller a byte-identical payload. An edge that predates the compact branch
// ignores the param and answers densely, which that helper passes through.
const HEATMAP_ACCOUNT_SLUG = "tokentracker-account-heatmap";

// Mirror of dashboard/src/contexts/InsforgeAuthContext.jsx
// `accessTokenFromRefreshPayload`: the refresh response may put the token at the
// top level or nested under `session`, in camelCase or snake_case.
function accessTokenFromRefreshPayload(data) {
  if (!data || typeof data !== "object") return null;
  const session = data.session && typeof data.session === "object" ? data.session : null;
  const raw =
    (typeof data.accessToken === "string" && data.accessToken) ||
    (typeof data.access_token === "string" && data.access_token) ||
    (session && typeof session.accessToken === "string" && session.accessToken) ||
    (session && typeof session.access_token === "string" && session.access_token) ||
    null;
  return raw && raw.length > 0 ? raw : null;
}

function refreshTokenFromRefreshPayload(data) {
  if (!data || typeof data !== "object") return null;
  const session = data.session && typeof data.session === "object" ? data.session : null;
  const raw =
    (typeof data.refreshToken === "string" && data.refreshToken) ||
    (typeof data.refresh_token === "string" && data.refresh_token) ||
    (session && typeof session.refreshToken === "string" && session.refreshToken) ||
    (session && typeof session.refresh_token === "string" && session.refresh_token) ||
    null;
  return raw && raw.length > 0 ? raw : null;
}

function decodeJwtExpMs(token) {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return 0;
    const json = Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const payload = JSON.parse(json);
    if (payload && Number.isFinite(payload.exp)) return payload.exp * 1000;
  } catch {
    /* ignore */
  }
  return 0;
}

// The account id the access token was minted for. Used to key the payload cache
// below on something the backend does NOT rotate: the refresh token changes
// under us on rotation, which would throw away a still-warm cache entry on
// exactly the reads that repeat most.
function decodeJwtSub(token) {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return "";
    const json = Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    const payload = JSON.parse(json);
    if (payload && typeof payload.sub === "string") return payload.sub;
  } catch {
    /* ignore */
  }
  return "";
}

// Module-level access-token cache, keyed by the cloud base URL and refresh token
// that produced it.
// The popover polls frequently, so caching avoids hammering /api/auth/refresh.
let tokenCache = { cacheKey: null, accessToken: null, expMs: 0 };

// In-flight refresh de-duplication ("single flight"), keyed the same way as
// `tokenCache`. A full popover refresh fires six account reads concurrently; on
// a cold cache every one of them used to POST /api/auth/refresh with the SAME
// refresh token. When the backend rotates refresh tokens, the losers of that
// race present an already-consumed token and fail — which is exactly the
// intermittent "Activity silently dropped to this-machine data" symptom.
const mintInflight = new Map();

// Ordinary cross-device reads may lag by two minutes for summaries and five
// minutes for charts. Uploads and explicit refreshes invalidate this window.
// Serialized copies prevent consumers from changing another consumer's data.
const SUMMARY_PAYLOAD_TTL_MS = 120_000;
const PAYLOAD_TTL_MS = 300_000;
const PAYLOAD_CACHE_MAX = 64;
const payloadCache = new Map();
const payloadInflight = new Map();
const payloadVersions = new Map();
let payloadGeneration = 0;
let sessionGeneration = 0;

// Mirrors the params `fetchAccountFunction` actually puts on the wire, so two
// requests share an entry only when they would have produced the same URL.
function payloadCacheKey({ root, sub, slug, searchParams }) {
  const params = accountFunctionParams(slug, searchParams);
  params.sort();
  return `${root}\0${sub}\0${slug}\0${params}`;
}

function accountFunctionParams(slug, searchParams) {
  const params = new URLSearchParams();
  if (searchParams && typeof searchParams.entries === "function") {
    for (const [key, value] of searchParams.entries()) {
      if (key === "account" || key === "scope" || key === "refresh") continue;
      if (value == null || value === "") continue;
      params.set(key, String(value));
    }
  }
  if (slug === HEATMAP_ACCOUNT_SLUG) params.set("format", "compact");
  return params;
}

function payloadCacheGet(key, now) {
  const hit = payloadCache.get(key);
  if (!hit) return null;
  if (hit.expMs <= now()) {
    payloadCache.delete(key);
    return null;
  }
  // Re-insert so the eviction below drops the coldest entry, not this one.
  payloadCache.delete(key);
  payloadCache.set(key, hit);
  try {
    return JSON.parse(hit.body);
  } catch {
    payloadCache.delete(key);
    return null;
  }
}

function payloadCacheSet(key, data, now, ttlMs) {
  let body;
  try {
    body = JSON.stringify(data);
  } catch {
    return; // Not serializable: skip the cache rather than fail the read.
  }
  if (body === undefined) return;
  payloadCache.set(key, { expMs: now() + ttlMs, body });
  while (payloadCache.size > PAYLOAD_CACHE_MAX) {
    const oldest = payloadCache.keys().next();
    if (oldest.done) break;
    payloadCache.delete(oldest.value);
  }
}

function invalidateCloudAccountPayloadCache({ sessionChanged = false } = {}) {
  if (sessionChanged) {
    sessionGeneration += 1;
    tokenCache = { cacheKey: null, accessToken: null, expMs: 0 };
    mintInflight.clear();
  }
  payloadGeneration += 1;
  payloadCache.clear();
  payloadInflight.clear();
  payloadVersions.clear();
}

function getCloudAccountSessionGeneration() {
  return sessionGeneration;
}

function __resetCloudAccountCacheForTests() {
  tokenCache = { cacheKey: null, accessToken: null, expMs: 0 };
  mintInflight.clear();
  invalidateCloudAccountPayloadCache({ sessionChanged: true });
}

// Failure classes surfaced to local-api so it can tell an intentional local
// view ("signed out", "cloud sync off") apart from a temporary cloud outage.
// Node reports every connection failure as a bare "fetch failed" and keeps the
// reason (DNS, refused proxy, TLS) on `cause`. Without it the reconnect notice
// tells the user nothing they can act on (issue #1293).
function describeFetchError(error) {
  const message = error?.message || String(error || "");
  const cause = error?.cause?.errors?.[0] || error?.cause;
  const detail = cause?.message || cause?.code || "";
  return detail && !message.includes(detail) ? `${message}: ${detail}` : message;
}

class AccountAuthError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "AccountAuthError";
    this.code = code;
  }
}

function csrfTokenFromRefreshPayload(data) {
  if (!data || typeof data !== "object") return null;
  const raw =
    (typeof data.csrfToken === "string" && data.csrfToken) ||
    (typeof data.csrf_token === "string" && data.csrf_token) ||
    null;
  return raw && raw.length > 0 ? raw : null;
}

function userFromRefreshPayload(data) {
  if (!data || typeof data !== "object") return null;
  const raw = data.user && typeof data.user === "object" && !Array.isArray(data.user)
    ? data.user
    : data.session && typeof data.session === "object" && data.session.user && typeof data.session.user === "object" && !Array.isArray(data.session.user)
      ? data.session.user
      : null;
  return raw;
}

function userFromAccessToken(accessToken) {
  try {
    const payload = JSON.parse(Buffer.from(String(accessToken).split(".")[1], "base64url").toString("utf8"));
    if (typeof payload?.sub !== "string" || !payload.sub) return null;
    const user = { id: payload.sub };
    if (typeof payload.email === "string" && payload.email) user.email = payload.email;
    return user;
  } catch {
    return null;
  }
}

/**
 * Perform the actual refresh POST. Throws a classified `AccountAuthError` on
 * every failure so callers can distinguish a transient outage (timeout,
 * offline, rotated-token rejection) from an intentionally local view.
 */
async function performMint({ root, anonKey, refreshToken, fetchImpl, now, timeoutMs }) {
  const mintSessionGeneration = sessionGeneration;
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (anonKey) headers.apikey = anonKey;

  let timeoutId;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const signal = controller ? controller.signal : undefined;

  if (controller && timeoutMs && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
  }

  let res;
  try {
    res = await fetchImpl(`${root}/api/auth/refresh?client_type=mobile`, {
      method: "POST",
      headers,
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal,
    });
  } catch (e) {
    const aborted = e && (e.name === "AbortError" || e.name === "TimeoutError");
    throw new AccountAuthError(
      aborted ? "auth_timeout" : "auth_network",
      describeFetchError(e) || "token refresh failed",
    );
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
  if (!res || !res.ok) {
    const err = new AccountAuthError(
      "auth_rejected",
      `token refresh failed with HTTP ${res ? res.status : "?"}`,
    );
    err.status = res ? res.status : 0;
    throw err;
  }

  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    throw new AccountAuthError("auth_invalid", e?.message || "token refresh returned invalid JSON");
  }

  const accessToken = accessTokenFromRefreshPayload(data);
  if (!accessToken) {
    throw new AccountAuthError("auth_invalid", "token refresh returned no access token");
  }

  const expMs = decodeJwtExpMs(accessToken) || now() + 10 * 60_000;
  if (mintSessionGeneration !== sessionGeneration) {
    throw new AccountAuthError("auth_session_changed", "account session changed during token refresh");
  }
  const rotated = refreshTokenFromRefreshPayload(data);
  // The caller persists a rotation before its next account read. Key the
  // still-valid access token by that current refresh token, not the consumed one.
  const user = userFromRefreshPayload(data) || userFromAccessToken(accessToken);
  tokenCache = { cacheKey: `${root}\0${rotated || refreshToken}`, accessToken, expMs, user };
  return {
    accessToken,
    refreshToken: rotated && rotated !== refreshToken ? rotated : null,
    // Rotating the refresh token can invalidate the csrf token paired with the
    // previous session state. Surface the fresh one so the caller can keep the
    // relayed (refresh, csrf) pair in sync — a stale relayed csrf breaks the
    // dashboard's cookie-path refresh with 403 Invalid CSRF.
    csrfToken: csrfTokenFromRefreshPayload(data),
    // The InsForge SDK's refreshSession persists the session only when the
    // response includes a user object alongside the access token.
    user,
  };
}

/**
 * Mint (or reuse a cached) InsForge access token from a refresh token.
 *
 * Concurrent callers with the same (baseUrl, refreshToken) share ONE in-flight
 * refresh; see `mintInflight`.
 *
 * @param {boolean} [throwOnFailure] when true, reject with a classified
 *   `AccountAuthError` instead of resolving to `null`.
 * @returns {Promise<{accessToken: string, refreshToken: string|null, csrfToken: string|null, user: object|null}|null>}
 *   null when no refresh token is available or the refresh failed.
 */
async function mintAccessToken({
  baseUrl,
  anonKey,
  refreshToken,
  fetchImpl = fetch,
  now = Date.now,
  skewMs = 60_000,
  timeoutMs,
  throwOnFailure = false,
} = {}) {
  if (!refreshToken) {
    if (throwOnFailure) throw new AccountAuthError("auth_missing_refresh_token", "not signed in");
    return null;
  }
  const root = String(baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
  const cacheKey = `${root}\0${refreshToken}`;
  if (
    tokenCache.cacheKey === cacheKey &&
    tokenCache.accessToken &&
    tokenCache.expMs - skewMs > now()
  ) {
    return { accessToken: tokenCache.accessToken, refreshToken: null, csrfToken: null, user: tokenCache.user || null };
  }

  let inflight = mintInflight.get(cacheKey);
  if (!inflight) {
    inflight = performMint({ root, anonKey, refreshToken, fetchImpl, now, timeoutMs })
      .finally(() => {
        // Only clear our own entry: a later caller may already have started a
        // fresh mint after this one settled.
        if (mintInflight.get(cacheKey) === inflight) mintInflight.delete(cacheKey);
      });
    mintInflight.set(cacheKey, inflight);
  }

  try {
    return await inflight;
  } catch (e) {
    if (throwOnFailure) throw e;
    return null;
  }
}

/**
 * GET a `tokentracker-account-*` edge function, forwarding the popover's query
 * params (minus `account`/`scope`, which are local-only routing knobs).
 */
async function fetchAccountFunction({
  baseUrl,
  anonKey,
  accessToken,
  slug,
  searchParams,
  preferCloudflare = false,
  fetchImpl = fetch,
  timeoutMs,
} = {}) {
  const root = String(baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
  const readRoot = preferCloudflare ? dataBaseUrlFor(root) : root;
  const url = new URL(functionUrlFor(readRoot, slug));
  url.search = accountFunctionParams(slug, searchParams).toString();
  const headers = { Accept: "application/json", Authorization: `Bearer ${accessToken}` };
  if (anonKey && readRoot !== CLOUDFLARE_API_URL) headers.apikey = anonKey;

  let timeoutId;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const signal = controller ? controller.signal : undefined;

  if (controller && timeoutMs && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
  }

  try {
    const redirect = readRoot === CLOUDFLARE_API_URL ? "error" : undefined;
    const res = await fetchFunctionResponse(url.toString(), { method: "GET", headers, redirect, signal }, fetchImpl);
    if (!res || !res.ok) {
      const err = new Error(`Account fetch failed with HTTP ${res ? res.status : "?"}`);
      err.status = res ? res.status : 0;
      const failure = res?.json ? await res.json().catch(() => ({})) : {};
      if (typeof failure?.code === "string") err.code = failure.code;
      if (typeof failure?.recovery_url === "string") err.recoveryUrl = failure.recovery_url;
      throw err;
    }
    const data = await res.json();
    return slug === HEATMAP_ACCOUNT_SLUG ? expandHeatmapCompact(data) : data;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * High-level helper used by local-api: mint a token from `refreshToken`, then
 * fetch the cross-device aggregate matching `usageSlug`.
 *
 * @returns {Promise<{data: any, rotatedRefreshToken: string|null, rotatedCsrfToken: string|null}|null>}
 *   null when there is no cloud equivalent, no refresh token, or the refresh
 *   failed. Throws only when the account endpoint itself errors (so callers can
 *   distinguish "not signed in" from "cloud request failed").
 */
async function fetchAccountUsage({
  usageSlug,
  searchParams,
  baseUrl = DEFAULT_BASE_URL,
  anonKey = DEFAULT_ANON_KEY,
  refreshToken,
  preferCloudflare = false,
  fetchImpl = fetch,
  now = Date.now,
  timeoutMs,
  onSessionRefreshed,
} = {}) {
  const slug = accountSlugFor(usageSlug);
  if (!slug) return null;
  if (!refreshToken) return null;

  const sessionAtStart = sessionGeneration;
  const startTime = now();
  const getRemainingTimeout = () => {
    if (!timeoutMs) return undefined;
    const elapsed = now() - startTime;
    const remaining = timeoutMs - elapsed;
    return remaining > 0 ? remaining : 1;
  };

  // `throwOnFailure` keeps "not signed in" (null, handled above) distinct from
  // "signed in but the refresh call failed" (throws) so the caller does not
  // silently downgrade an account view into a this-machine view.
  const minted = await mintAccessToken({
    baseUrl,
    anonKey,
    refreshToken,
    fetchImpl,
    now,
    timeoutMs: getRemainingTimeout(),
    throwOnFailure: true,
  });
  if (!minted) return null;
  if (sessionAtStart !== sessionGeneration) {
    throw new AccountAuthError("auth_session_changed", "account session changed during token refresh");
  }

  // The refresh already consumed the old credential. Persist its replacement
  // before an edge read can wait, fail, or overlap a different account query.
  if (typeof onSessionRefreshed === "function" && (minted.refreshToken || minted.csrfToken)) {
    await onSessionRefreshed({ refreshToken: minted.refreshToken, csrfToken: minted.csrfToken });
    if (sessionAtStart !== sessionGeneration) {
      throw new AccountAuthError("auth_session_changed", "account session changed during token persistence");
    }
  }

  // Keyed after the mint so rotation cannot invalidate the entry, and so a
  // revoked session fails here rather than being served from cache.
  const sub = decodeJwtSub(minted.accessToken);
  const root = String(baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
  const readRoot = preferCloudflare ? dataBaseUrlFor(root) : root;
  const cacheKey = sub
    ? payloadCacheKey({ root: readRoot, sub, slug, searchParams })
    : null;
  const force = searchParams?.get("refresh") === "1";
  if (cacheKey && !force) {
    const cached = payloadCacheGet(cacheKey, now);
    if (cached !== null) {
      // Still surface a rotation from this mint: dropping it would leave the
      // caller relaying a refresh token the backend has already consumed.
      return {
        data: cached,
        rotatedRefreshToken: minted.refreshToken,
        rotatedCsrfToken: minted.csrfToken,
      };
    }
  }

  const flightKey = cacheKey ? `${cacheKey}\0${payloadGeneration}\0${force ? "refresh" : `normal:${payloadVersions.get(cacheKey) || 0}`}` : null;
  let pending = flightKey && payloadInflight.get(flightKey);
  if (!pending) {
    // A forced read supersedes an older ordinary read of the same account.
    // Keep concurrent forced consumers together without sharing its old flight.
    if (force && cacheKey) {
      payloadCache.delete(cacheKey);
      payloadVersions.set(cacheKey, (payloadVersions.get(cacheKey) || 0) + 1);
    }
    const generation = payloadGeneration;
    const version = payloadVersions.get(cacheKey) || 0;
    pending = (async () => {
      try {
        const data = await fetchAccountFunction({
          baseUrl, anonKey, accessToken: minted.accessToken, slug, searchParams, preferCloudflare,
          fetchImpl, timeoutMs: getRemainingTimeout(),
        });
        if (generation === payloadGeneration && version === (payloadVersions.get(cacheKey) || 0) && cacheKey && data != null) {
          const hasSummary = slug === "tokentracker-account-summary" ||
            (slug === "tokentracker-account-daily" && ["1", "last_day"].includes(searchParams?.get("include_summary")));
          payloadCacheSet(cacheKey, data, now, hasSummary ? SUMMARY_PAYLOAD_TTL_MS : PAYLOAD_TTL_MS);
        }
        return JSON.stringify(data);
      } catch (error) {
        if (error.status === 401 && sessionAtStart === sessionGeneration) {
          invalidateCloudAccountPayloadCache({ sessionChanged: true });
          error.invalidatedSessionGeneration = sessionGeneration;
        } else if ((error.status === 402 || error.status === 403) && generation === payloadGeneration) {
          // A plan denial revokes cached report access, not the login. Older
          // in-flight results must not warm the cache again after the denial.
          invalidateCloudAccountPayloadCache();
        }
        throw error;
      }
    })();
    if (flightKey) {
      payloadInflight.set(flightKey, pending);
      const cleanup = () => {
        if (payloadInflight.get(flightKey) === pending) payloadInflight.delete(flightKey);
      };
      pending.then(cleanup, cleanup);
    }
  }
  const body = await pending;
  if (sessionAtStart !== sessionGeneration) {
    throw new AccountAuthError("auth_session_changed", "account session changed during account read");
  }
  const data = body === undefined ? undefined : JSON.parse(body);
  return { data, rotatedRefreshToken: minted.refreshToken, rotatedCsrfToken: minted.csrfToken };
}

module.exports = {
  AccountAuthError,
  describeFetchError,
  USAGE_TO_ACCOUNT_SLUG,
  PAYLOAD_TTL_MS,
  SUMMARY_PAYLOAD_TTL_MS,
  invalidateCloudAccountPayloadCache,
  getCloudAccountSessionGeneration,
  HEATMAP_ACCOUNT_SLUG,
  accountSlugFor,
  accessTokenFromRefreshPayload,
  refreshTokenFromRefreshPayload,
  decodeJwtExpMs,
  decodeJwtSub,
  mintAccessToken,
  fetchAccountFunction,
  fetchAccountUsage,
  __resetCloudAccountCacheForTests,
};
