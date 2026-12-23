const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { resolveGrokAgentHostRoot } = require("./grok-agent-host");

const DEFAULT_BILLING_BASE_URL = "https://cli-chat-proxy.grok.com";
const DEFAULT_CURSOR_RPC_BASE_URL = "https://api2.cursor.sh";
const CURSOR_DASHBOARD_SERVICE = "aiserver.v1.DashboardService";
const CURSOR_CLIENT_TYPE = "cli";
const CURSOR_UNLIMITED_HARD_LIMIT_DOLLARS = 2147483647;
const DEFAULT_BILLING_TIMEOUT_MS = 15_000;
const DEFAULT_SETTINGS_TIMEOUT_MS = 2_000;
const DEFAULT_OIDC_ISSUER = "https://auth.x.ai";
const DEFAULT_TOKEN_ENDPOINT = "https://auth.x.ai/oauth2/token";
// Refresh slightly before wall-clock expiry so Limits doesn't race a just-expired JWT.
const ACCESS_TOKEN_EXPIRY_SKEW_MS = 60_000;
// Default lifetime when `/auth/grok-build-xai-token` omits `expiresInSeconds`.
const DEFAULT_EXCHANGE_CACHE_TTL_MS = 5 * 60_000;
const MAX_EXCHANGE_CACHE_ENTRIES = 8;
// In-memory cache for minted xAI access tokens (never written to disk/auth.json).
// `/auth/grok-build-xai-token` is strictly rate-limited (HTTP 429 on rapid polls)
// even though minted tokens remain valid for hours (`expiresInSeconds: 21600`).
const XAI_EXCHANGE_CACHE = new Map();

function xaiExchangeCacheKey(rpcRoot, cursorAccessToken) {
  return crypto
    .createHash("sha256")
    .update(`${rpcRoot}\0${cursorAccessToken}`)
    .digest("hex");
}

function readCachedXaiExchangeToken(rpcRoot, cursorAccessToken, nowMs = Date.now()) {
  const key = xaiExchangeCacheKey(rpcRoot, cursorAccessToken);
  const entry = XAI_EXCHANGE_CACHE.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= nowMs + ACCESS_TOKEN_EXPIRY_SKEW_MS) {
    XAI_EXCHANGE_CACHE.delete(key);
    return null;
  }
  return entry.accessToken;
}

function writeCachedXaiExchangeToken(rpcRoot, cursorAccessToken, accessToken, expiresInSeconds, nowMs = Date.now()) {
  const ttlMs = Number.isFinite(expiresInSeconds) && expiresInSeconds > 0
    ? expiresInSeconds * 1000
    : DEFAULT_EXCHANGE_CACHE_TTL_MS;
  const expiresAtMs = nowMs + ttlMs;
  if (expiresAtMs <= nowMs + ACCESS_TOKEN_EXPIRY_SKEW_MS) return;
  const key = xaiExchangeCacheKey(rpcRoot, cursorAccessToken);
  XAI_EXCHANGE_CACHE.delete(key);
  XAI_EXCHANGE_CACHE.set(key, { accessToken, expiresAtMs });
  while (XAI_EXCHANGE_CACHE.size > MAX_EXCHANGE_CACHE_ENTRIES) {
    const oldestKey = XAI_EXCHANGE_CACHE.keys().next().value;
    XAI_EXCHANGE_CACHE.delete(oldestKey);
  }
}

function deleteCachedXaiExchangeToken(rpcRoot, cursorAccessToken) {
  XAI_EXCHANGE_CACHE.delete(xaiExchangeCacheKey(rpcRoot, cursorAccessToken));
}

function resetGrokExchangeCache() {
  XAI_EXCHANGE_CACHE.clear();
}

function grokAuthError() {
  const error = new Error("Not logged in to Grok Build. Run `grok login` in Terminal to authenticate.");
  error.code = "GROK_AUTH_REQUIRED";
  return error;
}

function grokReauthError() {
  const error = new Error(
    "Grok session expired. Run `grok login` in Terminal to re-authenticate.",
  );
  error.code = "GROK_REAUTH_REQUIRED";
  return error;
}

function grokBillingTimeoutError() {
  const error = new Error("Grok billing request timed out.");
  error.code = "GROK_BILLING_TIMEOUT";
  return error;
}

async function runBeforeBillingDeadline(operation, deadlineMs) {
  const remainingMs = Math.ceil(deadlineMs - Date.now());
  if (remainingMs <= 0) throw grokBillingTimeoutError();

  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = grokBillingTimeoutError();
      controller.abort(error);
      reject(error);
    }, remainingMs);
  });

  try {
    return await Promise.race([operation(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGrokBillingAttempt(fetchImpl, url, headers, deadlineMs) {
  return runBeforeBillingDeadline(async (signal) => {
    const response = await fetchImpl(url, { method: "GET", headers, redirect: "error", signal });
    if (!response.ok) {
      try {
        await response.body?.cancel?.();
      } catch (_error) {
        // The status remains authoritative even if discarding the body fails.
      }
      if (response.status === 401 || response.status === 403) throw grokAuthError();
      return { ok: false, status: response.status };
    }
    return { ok: true, body: await response.json() };
  }, deadlineMs);
}

function resolveGrokHome({ home, env = process.env } = {}) {
  if (typeof env.TOKENTRACKER_GROK_HOME === "string" && env.TOKENTRACKER_GROK_HOME.trim()) {
    return path.resolve(env.TOKENTRACKER_GROK_HOME.trim());
  }
  if (typeof env.GROK_HOME === "string" && env.GROK_HOME.trim()) {
    return path.resolve(env.GROK_HOME.trim());
  }
  return path.join(home || os.homedir(), ".grok");
}

function resolveGrokBillingBaseUrl(env = process.env) {
  const explicit =
    typeof env.GROK_CLI_CHAT_PROXY_BASE_URL === "string"
      ? env.GROK_CLI_CHAT_PROXY_BASE_URL.trim()
      : typeof env.TOKENTRACKER_GROK_BILLING_BASE_URL === "string"
        ? env.TOKENTRACKER_GROK_BILLING_BASE_URL.trim()
        : "";
  if (explicit) return explicit.replace(/\/$/, "");
  return DEFAULT_BILLING_BASE_URL;
}

function resolveGrokCursorRpcBaseUrl(env = process.env) {
  // A generic Cursor proxy setting must not redirect Grok's session bearer.
  const explicit = env?.TOKENTRACKER_GROK_CURSOR_API_BASE_URL;
  return typeof explicit === "string" && explicit.trim()
    ? explicit.trim().replace(/\/$/, "")
    : DEFAULT_CURSOR_RPC_BASE_URL;
}

function grokValNumber(value) {
  if (value == null) return null;
  if (typeof value === "object" && "val" in value) {
    return grokValNumber(value.val);
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function grokIsoReset(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const ts = Date.parse(value.trim());
  return Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : null;
}

function grokEpochMsToIso(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return null;
      const date = new Date(n);
      return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    }
    return grokIsoReset(trimmed);
  }
  return null;
}

function clampPercent(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n <= 0) return 0;
  if (n >= 100) return 100;
  return n;
}

function buildWindow({ usedPercent, resetAt }) {
  const pct = clampPercent(usedPercent);
  if (pct === null) return null;
  return {
    used_percent: pct,
    reset_at: typeof resetAt === "string" && resetAt ? resetAt : null,
  };
}

/**
 * Map Grok's USAGE_PERIOD_TYPE_* enum (or a bare "weekly"/"monthly" string)
 * into a short period key the UI can switch labels on.
 *
 * Only daily / weekly / monthly are recognized end-to-end (dashboard + macOS).
 * Hourly (and other unknown) types return null so UIs fall back to the generic
 * Month label rather than inventing an unsupported period key.
 */
function normalizeGrokPeriodType(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const upper = value.trim().toUpperCase();
  if (upper.includes("WEEK")) return "weekly";
  if (upper.includes("MONTH")) return "monthly";
  // Prefer explicit DAILY / DAY over accidental "HOUR_OF_DAY" style matches.
  if (upper.includes("DAILY") || /(^|_)DAY($|_)/.test(upper) || upper === "DAY") return "daily";
  return null;
}

/**
 * Infer daily / weekly / monthly from period length when the API omits
 * `currentPeriod.type` (legacy payloads only expose start/end dates).
 *
 * Windows used by Grok today: ~1d, ~7d, ~calendar month. Boundaries leave
 * gaps for odd lengths (e.g. 12d, 2h) so we do not mislabel them.
 */
function inferGrokPeriodTypeFromDates(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const days = (endMs - startMs) / 86_400_000;
  if (days > 0.5 && days <= 1.5) return "daily";
  if (days > 1.5 && days <= 8) return "weekly";
  if (days >= 25 && days <= 35) return "monthly";
  return null;
}

/**
 * Sum per-product attribution percentages into the shared pool total.
 * productUsage breaks down the same cap (GrokBuild + GrokChat + …), not
 * independent quotas — a single product entry undercounts the pool.
 */
function sumProductUsagePercent(productUsage) {
  if (!Array.isArray(productUsage)) return null;
  let sum = 0;
  let sawAny = false;
  for (const entry of productUsage) {
    if (!entry || typeof entry !== "object") continue;
    const pct = clampPercent(entry.usagePercent);
    if (pct === null) continue;
    sawAny = true;
    sum += pct;
  }
  return sawAny ? clampPercent(sum) : null;
}

function isGrokInstalled({ home, env } = {}) {
  const grokHome = resolveGrokHome({ home, env });
  const authPath = path.join(grokHome, "auth.json");
  if (fs.existsSync(authPath)) return true;
  return fs.existsSync(path.join(grokHome, "sessions")) || fs.existsSync(resolveGrokAgentHostRoot(grokHome));
}

function isCursorIssuer(issuer) {
  if (typeof issuer !== "string" || !issuer.trim()) return false;
  try {
    const host = new URL(issuer.trim()).hostname.toLowerCase();
    return (
      host === "cursor.com" ||
      host.endsWith(".cursor.com") ||
      host === "cursor.sh" ||
      host.endsWith(".cursor.sh")
    );
  } catch (_error) {
    return false;
  }
}

function classifyGrokAuthScope(scopeKey, entry) {
  if (scopeKey === "cursor::api_key" || scopeKey === "cursor::xai_api_key") {
    return "ignored";
  }
  if (scopeKey === "cursor::session") {
    return "cursor_session";
  }
  if (typeof scopeKey === "string" && scopeKey.startsWith("cursor::")) {
    // Non-session cursor::* scopes (API keys, auxiliary keys) are not OIDC
    // sessions and must not be sent to auth.x.ai or cursor.com/oauth2/token.
    return "ignored";
  }
  if (isCursorIssuer(entry?.oidc_issuer)) {
    return "cursor_session";
  }
  return "xai_oidc";
}

function loadGrokAuthCandidates({ home, env } = {}) {
  const authPath = path.join(resolveGrokHome({ home, env }), "auth.json");
  if (!fs.existsSync(authPath)) {
    return { cursorSession: null, cursorSessionNeedsReauth: null, xaiOidc: null };
  }
  let cursorSession = null;
  let cursorSessionNeedsReauth = null;
  let xaiKeyed = null;
  let xaiRefreshOnly = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { cursorSession: null, cursorSessionNeedsReauth: null, xaiOidc: null };
    }
    for (const [scopeKey, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const kind = classifyGrokAuthScope(scopeKey, value);
      if (kind === "ignored") continue;
      const key = typeof value.key === "string" ? value.key.trim() : "";
      const refreshToken =
        typeof value.refresh_token === "string" ? value.refresh_token.trim() : "";
      if (kind === "cursor_session") {
        if (key && !cursorSession) {
          cursorSession = { kind: "cursor_session", entry: value, authPath, scopeKey, authFile: parsed };
        } else if (!key && refreshToken && !cursorSessionNeedsReauth) {
          cursorSessionNeedsReauth = {
            kind: "cursor_session",
            entry: value,
            authPath,
            scopeKey,
            authFile: parsed,
          };
        }
        continue;
      }
      // Entries with an access token win outright. A refresh-token-only entry
      // is only usable when a client id is resolvable, and must not shadow a
      // later keyed entry — keep it as a fallback instead.
      if (key && !xaiKeyed) {
        xaiKeyed = { kind: "xai_oidc", entry: value, authPath, scopeKey, authFile: parsed };
      } else if (refreshToken && !xaiRefreshOnly && resolveGrokOidcClientId(value, scopeKey)) {
        xaiRefreshOnly = { kind: "xai_oidc", entry: value, authPath, scopeKey, authFile: parsed };
      }
    }
  } catch (_error) {
    return { cursorSession: null, cursorSessionNeedsReauth: null, xaiOidc: null };
  }
  return {
    cursorSession,
    cursorSessionNeedsReauth,
    xaiOidc: xaiKeyed || xaiRefreshOnly,
  };
}

function loadGrokAuthEntry({ home, env, nowMs = Date.now(), kind = null } = {}) {
  const { cursorSession, cursorSessionNeedsReauth, xaiOidc } = loadGrokAuthCandidates({ home, env });
  if (kind === "cursor_session") {
    return cursorSession || cursorSessionNeedsReauth || null;
  }
  if (kind === "xai_oidc") {
    return xaiOidc || null;
  }
  if (cursorSession) {
    if (!xaiOidc || !isGrokAccessTokenExpired(cursorSession.entry.expires_at, nowMs)) {
      return cursorSession;
    }
    return xaiOidc;
  }
  if (xaiOidc) return xaiOidc;
  return cursorSessionNeedsReauth || null;
}

function readGrokAccessToken({ home, env } = {}) {
  const loaded = loadGrokAuthEntry({ home, env });
  const key = typeof loaded?.entry?.key === "string" ? loaded.entry.key.trim() : "";
  return key || null;
}

function isGrokAccessTokenExpired(expiresAt, nowMs = Date.now(), skewMs = ACCESS_TOKEN_EXPIRY_SKEW_MS) {
  if (expiresAt == null || expiresAt === "") return false;
  const ts = typeof expiresAt === "number" ? expiresAt : Date.parse(String(expiresAt));
  if (!Number.isFinite(ts)) return false;
  const skew = Number.isFinite(skewMs) && skewMs >= 0 ? skewMs : ACCESS_TOKEN_EXPIRY_SKEW_MS;
  return ts <= nowMs + skew;
}

function resolveGrokOidcClientId(entry, scopeKey) {
  if (
    (typeof scopeKey === "string" && scopeKey.startsWith("cursor::")) ||
    isCursorIssuer(entry?.oidc_issuer)
  ) {
    return null;
  }
  if (entry && typeof entry.oidc_client_id === "string" && entry.oidc_client_id.trim()) {
    return entry.oidc_client_id.trim();
  }
  if (typeof scopeKey === "string" && scopeKey.includes("::")) {
    const suffix = scopeKey.slice(scopeKey.lastIndexOf("::") + 2).trim();
    if (suffix) return suffix;
  }
  return null;
}

function resolveGrokOidcIssuer(entry) {
  if (entry && typeof entry.oidc_issuer === "string" && entry.oidc_issuer.trim()) {
    return entry.oidc_issuer.trim().replace(/\/$/, "");
  }
  return DEFAULT_OIDC_ISSUER;
}

function resolveGrokTokenEndpoint(entry, env = process.env) {
  if (typeof env.TOKENTRACKER_GROK_TOKEN_ENDPOINT === "string" && env.TOKENTRACKER_GROK_TOKEN_ENDPOINT.trim()) {
    return env.TOKENTRACKER_GROK_TOKEN_ENDPOINT.trim();
  }
  if (typeof env.GROK_OIDC_TOKEN_ENDPOINT === "string" && env.GROK_OIDC_TOKEN_ENDPOINT.trim()) {
    return env.GROK_OIDC_TOKEN_ENDPOINT.trim();
  }
  const issuer = resolveGrokOidcIssuer(entry);
  if (issuer === DEFAULT_OIDC_ISSUER) return DEFAULT_TOKEN_ENDPOINT;
  return `${issuer}/oauth2/token`;
}

function grokEntryRefreshToken(entry) {
  return entry && typeof entry.refresh_token === "string" ? entry.refresh_token.trim() : "";
}

function grokEntryAccessToken(entry) {
  return entry && typeof entry.key === "string" ? entry.key.trim() : "";
}

// Non-secret account id for cache partitioning: the OIDC `sub` claim inside the
// access token, read with an unverified decode (only "who is this token for" —
// never trusted for auth). Opaque tokens return null.
function grokTokenSubject(token) {
  if (typeof token !== "string" || !token.trim()) return null;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const subject = payload?.sub;
    return typeof subject === "string" && subject.trim() ? subject.trim() : null;
  } catch (_error) {
    return null;
  }
}

// Errors that tell the user to re-login. They are actionable and must surface
// instead of being masked by the stale disk-cache fallback (opencode-go
// auth_error precedent).
function isGrokAuthErrorCode(error) {
  return error?.code === "GROK_AUTH_REQUIRED" || error?.code === "GROK_REAUTH_REQUIRED";
}

/**
 * Public xAI OIDC client refresh (auth method "none").
 * Matches Grok Build CLI's refresh against https://auth.x.ai/oauth2/token.
 */
async function refreshGrokTokens({
  refreshToken,
  clientId,
  tokenEndpoint = DEFAULT_TOKEN_ENDPOINT,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_BILLING_TIMEOUT_MS,
} = {}) {
  if (typeof refreshToken !== "string" || !refreshToken.trim()) {
    const err = new Error("Grok refresh skipped: no refresh_token in auth.json");
    err.code = "NO_REFRESH_TOKEN";
    throw err;
  }
  if (typeof clientId !== "string" || !clientId.trim()) {
    const err = new Error("Grok refresh skipped: missing oidc_client_id");
    err.code = "NO_CLIENT_ID";
    throw err;
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken.trim(),
    client_id: clientId.trim(),
  });

  // Same abort deadline discipline as fetchGrokBilling — a stalled token
  // endpoint must not block fetchGrokLimits (and its poller) indefinitely.
  // The timer stays armed through the body reads below, not just the headers.
  const normalizedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BILLING_TIMEOUT_MS;
  const controller = new AbortController();
  const timeoutError = new Error("Grok token refresh timed out.");
  timeoutError.code = "GROK_REFRESH_TIMEOUT";
  const timer = setTimeout(() => controller.abort(timeoutError), normalizedTimeoutMs);

  try {
    const res = await fetchImpl(tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      redirect: "error",
      signal: controller.signal,
    });

    if (res.status === 400 || res.status === 401) {
      let oauthError = null;
      try {
        const payload = await res.json();
        oauthError =
          (typeof payload?.error === "string" && payload.error) ||
          (payload?.error && typeof payload.error === "object" && payload.error.code) ||
          null;
      } catch (_error) {
        // Status remains authoritative.
      }
      const err = grokReauthError();
      err.oauthError = oauthError;
      err.status = res.status;
      throw err;
    }

    if (!res.ok) {
      const err = new Error(`Grok token refresh failed: HTTP ${res.status}`);
      err.code = "REFRESH_HTTP_ERROR";
      err.status = res.status;
      throw err;
    }

    let payload;
    try {
      payload = await res.json();
    } catch (parseError) {
      if (controller.signal.aborted && controller.signal.reason === timeoutError) {
        throw timeoutError;
      }
      const err = new Error("Grok token refresh returned an invalid response (expected JSON)", {
        cause: parseError,
      });
      err.code = "REFRESH_INVALID_RESPONSE";
      throw err;
    }
    const accessToken =
      typeof payload?.access_token === "string" ? payload.access_token.trim() : "";
    if (!accessToken) {
      const err = new Error("Grok token refresh response missing access_token");
      err.code = "REFRESH_INVALID_RESPONSE";
      throw err;
    }

    const nextRefresh =
      typeof payload?.refresh_token === "string" && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : refreshToken.trim();

    let expiresAt = null;
    const expiresIn = Number(payload?.expires_in);
    if (Number.isFinite(expiresIn) && expiresIn > 0) {
      expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    } else if (typeof payload?.expires_at === "string" && payload.expires_at.trim()) {
      const parsed = Date.parse(payload.expires_at.trim());
      if (Number.isFinite(parsed)) expiresAt = new Date(parsed).toISOString();
    }

    return {
      access_token: accessToken,
      refresh_token: nextRefresh,
      expires_at: expiresAt,
      token_type: typeof payload?.token_type === "string" ? payload.token_type : null,
    };
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason === timeoutError) {
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function persistGrokRefreshedAuth(authPath, authFile, scopeKey, entry, newTokens) {
  if (!authPath || !scopeKey || !entry || !newTokens?.access_token) {
    throw new Error("Grok auth persist requires auth path, scope, entry, and access_token");
  }
  const nextEntry = {
    ...entry,
    key: newTokens.access_token,
    refresh_token: newTokens.refresh_token || entry.refresh_token,
  };
  if (newTokens.expires_at) {
    nextEntry.expires_at = newTokens.expires_at;
  } else {
    // Unknown new lifetime: drop the stale timestamp, otherwise the next poll
    // sees an already-expired expires_at next to a fresh key and refreshes
    // again on every cycle (burning a rotation each time).
    delete nextEntry.expires_at;
  }
  const merged = {
    ...authFile,
    [scopeKey]: nextEntry,
  };
  const tmp = `${authPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.promises.writeFile(tmp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
    await fs.promises.rename(tmp, authPath);
  } catch (error) {
    // Never leave a tmp file holding fresh tokens behind.
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  try {
    await fs.promises.chmod(authPath, 0o600);
  } catch (_error) {
    // Best-effort; some filesystems reject chmod on rename targets.
  }
  return { entry: nextEntry, authFile: merged, authPath, scopeKey };
}

/**
 * Return a usable access token, refreshing via OIDC when expired or forced.
 * Does not throw for missing install; throws GROK_REAUTH_REQUIRED when refresh is rejected.
 */
async function resolveGrokAccessToken({
  home,
  env = process.env,
  fetchImpl = fetch,
  forceRefresh = false,
  nowMs = Date.now(),
  kind = null,
  onIdentity,
  timeoutMs,
} = {}) {
  const loaded = loadGrokAuthEntry({ home, env, nowMs, kind });
  if (!loaded) {
    return {
      accessToken: null,
      configured: false,
      canRefresh: false,
      refreshed: false,
    };
  }

  const accessToken = grokEntryAccessToken(loaded.entry);
  onIdentity?.(grokTokenSubject(accessToken));
  if (loaded.kind === "cursor_session") {
    if (!accessToken) {
      return {
        accessToken: null,
        configured: true,
        canRefresh: false,
        refreshed: false,
        kind: loaded.kind,
        loaded,
        error: grokReauthError(),
      };
    }
    return {
      accessToken,
      configured: true,
      canRefresh: false,
      refreshed: false,
      kind: loaded.kind,
      loaded,
    };
  }

  const refreshToken = grokEntryRefreshToken(loaded.entry);
  const expired = isGrokAccessTokenExpired(loaded.entry.expires_at, nowMs);
  const canRefresh = Boolean(refreshToken && resolveGrokOidcClientId(loaded.entry, loaded.scopeKey));
  const needsRefresh = forceRefresh || !accessToken || expired;

  if (!needsRefresh) {
    return {
      accessToken,
      configured: true,
      canRefresh,
      refreshed: false,
      kind: loaded.kind,
      loaded,
    };
  }

  if (!canRefresh) {
    if (accessToken) {
      // Stale key still present — let billing decide (may 401).
      return {
        accessToken,
        configured: true,
        canRefresh: false,
        refreshed: false,
        kind: loaded.kind,
        loaded,
      };
    }
    return {
      accessToken: null,
      configured: true,
      canRefresh: false,
      refreshed: false,
      kind: loaded.kind,
      loaded,
      error: grokAuthError(),
    };
  }

  const clientId = resolveGrokOidcClientId(loaded.entry, loaded.scopeKey);
  const tokens = await refreshGrokTokens({
    refreshToken,
    clientId,
    tokenEndpoint: resolveGrokTokenEndpoint(loaded.entry, env),
    fetchImpl,
    timeoutMs,
  });
  onIdentity?.(grokTokenSubject(tokens.access_token));
  const persisted = await persistGrokRefreshedAuth(
    loaded.authPath,
    loaded.authFile,
    loaded.scopeKey,
    loaded.entry,
    tokens,
  );

  return {
    accessToken: tokens.access_token,
    configured: true,
    canRefresh: true,
    refreshed: true,
    kind: loaded.kind,
    loaded: { ...persisted, kind: loaded.kind },
  };
}

// Grok Build enriches billing with a display tier from remote settings. The
// billing HTTP response itself may contain only `config`.
const GROK_PLAN_TIERS = new Map([
  ["supergrokheavy", "SuperGrok Heavy"],
  ["supergrokplus", "SuperGrok Plus"],
  ["supergroklite", "SuperGrok Lite"],
  ["supergrok", "SuperGrok"],
  ["xpremiumplus", "X Premium+"],
  ["premiumplus", "X Premium+"],
  ["xpremium", "X Premium+"],
  ["apikey", "API Key"],
  ["free", "Free"],
  // Grok Build 2.0 unified Cursor/xAI plan names from GetPlanInfo.planInfo.planName
  ["plus", "Plus"],
  ["premium", "Premium"],
  ["super", "Super"],
  ["pro", "Pro"],
  ["proplus", "Pro+"],
  ["ultra", "Ultra"],
  ["teams", "Teams"],
  ["team", "Team"],
  ["business", "Business"],
  ["enterprise", "Enterprise"],
]);

/**
 * Map xAI's subscription tier to the name its own UI shows.
 *
 * Separators are folded away before matching so the same table covers whichever
 * casing the API returns ("SuperGrok Heavy", "SUPER_GROK_HEAVY", "superGrokHeavy").
 * Unknown values return null rather than being passed through: the Limits panel
 * falls back to the bare brand name, which is better than rendering a raw enum
 * (issue #130 shipped "Kimi Type_event" that way).
 */
function deriveGrokPlanLabel(rawTier) {
  if (rawTier == null) return null;
  const trimmed = String(rawTier).trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === "pro+") return "Pro+";
  const key = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (!key) return null;
  // Exact match only. Prefix matching would read an unseen tier such as
  // "SuperGrok Business" as plain "SuperGrok", and a confidently wrong plan on
  // the card is worse than no plan at all.
  return GROK_PLAN_TIERS.get(key) ?? null;
}

// Billing product ids → the name grok.com shows in the usage legend.
// Unknown ids are humanized below so a new product still gets a row.
const GROK_PRODUCT_LABELS = new Map([
  ["GrokBuild", "Grok Build"],
  ["GrokBot", "Grok Bot"],
  ["GrokChat", "Chat"],
  ["GrokImagine", "Imagine"],
  ["GrokVoice", "Voice"],
  ["Cursor", "Grok Build"],
]);

function normalizeGrokProductId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(id)) return null;
  return id;
}

function humanizeGrokProductId(productId) {
  const spaced = productId
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return spaced.slice(0, 40) || null;
}

/**
 * Per-product shares of the same pool as creditUsagePercent.
 * A 12% Grok Bot row is 12 points of the weekly cap, not its own 100% quota.
 * Zero and non-finite rows are omitted (grok.com hides unused products).
 * API order is preserved; a repeated product id keeps the first finite row.
 */
function normalizeGrokProductUsage(productUsage, resetAt) {
  if (!Array.isArray(productUsage)) return [];
  const seen = new Set();
  const products = [];
  for (const entry of productUsage) {
    if (!entry || typeof entry !== "object") continue;
    const product = normalizeGrokProductId(entry.product);
    if (!product || seen.has(product)) continue;
    const raw = Number(entry.usagePercent);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const window = buildWindow({ usedPercent: raw, resetAt });
    if (!window || !(window.used_percent > 0)) continue;
    const label = GROK_PRODUCT_LABELS.get(product) || humanizeGrokProductId(product);
    if (!label) continue;
    seen.add(product);
    products.push({ product, label, window });
  }
  // Unified billing still records Grok Build usage on the Cursor product line.
  // If both ids arrive, they are one share of the same pool.
  const cursorIndex = products.findIndex((entry) => entry.product === "Cursor");
  const buildIndex = products.findIndex((entry) => entry.product === "GrokBuild");
  if (cursorIndex >= 0 && buildIndex >= 0) {
    const combined = products[cursorIndex].window.used_percent + products[buildIndex].window.used_percent;
    const window = buildWindow({ usedPercent: combined, resetAt });
    products[buildIndex] = { product: "GrokBuild", label: "Grok Build", window };
    products.splice(cursorIndex, 1);
  }
  return products;
}

/**
 * Parse either:
 *   - Unified billing (`?format=credits`): weekly/monthly period + creditUsagePercent
 *   - Legacy monthly credits: monthlyLimit / used + calendar-month billingPeriod*
 *
 * Prefer the unified shape; legacy remains as a fallback for older accounts.
 */
function normalizeGrokBillingResponse(body) {
  const config = body?.config;
  if (!config || typeof config !== "object") {
    throw new Error("Could not parse Grok billing: missing config");
  }

  const currentPeriod =
    config.currentPeriod && typeof config.currentPeriod === "object" ? config.currentPeriod : null;

  const periodStart =
    grokIsoReset(currentPeriod?.start) || grokIsoReset(config.billingPeriodStart);
  const resetAt = grokIsoReset(currentPeriod?.end) || grokIsoReset(config.billingPeriodEnd);

  let periodType = normalizeGrokPeriodType(currentPeriod?.type);
  if (!periodType) {
    periodType = inferGrokPeriodTypeFromDates(periodStart, resetAt);
  }

  // Unified billing: overall pool percent is what gates "You hit your weekly limit".
  // productUsage is attribution across products that share the same pool — sum it.
  let usedPercent = clampPercent(config.creditUsagePercent);
  if (usedPercent === null) {
    usedPercent = sumProductUsagePercent(config.productUsage);
  }

  // Legacy monthly credit counters (pre-unified / non-format=credits responses).
  const monthlyLimit = grokValNumber(config.monthlyLimit);
  const used = grokValNumber(config.used);
  if (usedPercent === null && Number.isFinite(monthlyLimit) && monthlyLimit > 0 && Number.isFinite(used)) {
    usedPercent = (used / monthlyLimit) * 100;
    if (!periodType) periodType = "monthly";
  }

  // Unified billing omits creditUsagePercent (and productUsage) entirely when
  // nothing was used this period. A valid currentPeriod window with the usage
  // fields absent means 0%, not an unparseable response. Present-but-malformed
  // fields still fall through to the parse error below.
  if (
    usedPercent === null &&
    currentPeriod &&
    (periodStart || resetAt) &&
    config.creditUsagePercent === undefined &&
    config.productUsage === undefined
  ) {
    usedPercent = 0;
  }

  let onDemandCap = grokValNumber(config.onDemandCap);
  let onDemandUsed = grokValNumber(config.onDemandUsed);
  let onDemandReset = resetAt;
  let onDemandUnit = null;
  // Unified billing reports paid additional usage separately from the weekly
  // included pool (in USD cents). The legacy on-demand counters stay
  // authoritative when the account still publishes them; only additionalUsageLimit
  // and unified-billing accounts are known to be denominated in USD cents.
  const additional = config.additionalUsageLimit && typeof config.additionalUsageLimit === "object"
    ? config.additionalUsageLimit
    : null;
  const additionalLimit = grokValNumber(additional?.limit);
  const additionalSpent = grokValNumber(additional?.spent);
  if (!(Number.isFinite(onDemandCap) && onDemandCap > 0) && Number.isFinite(additionalLimit) && additionalLimit > 0) {
    onDemandCap = additionalLimit;
    onDemandUsed = Number.isFinite(additionalSpent) ? additionalSpent : 0;
    onDemandReset = grokIsoReset(additional?.resetsAt) || resetAt;
    onDemandUnit = "usd_cents";
  } else if (config.isUnifiedBillingUser === true && Number.isFinite(onDemandCap) && onDemandCap > 0) {
    onDemandUnit = "usd_cents";
  }
  const prepaidBalance = grokValNumber(config.prepaidBalance);

  const primaryWindow = buildWindow({ usedPercent, resetAt });

  let secondaryWindow = null;
  if (Number.isFinite(onDemandCap) && onDemandCap > 0 && Number.isFinite(onDemandUsed)) {
    secondaryWindow = buildWindow({
      usedPercent: (onDemandUsed / onDemandCap) * 100,
      resetAt: onDemandReset,
    });
  }

  if (!primaryWindow && !secondaryWindow) {
    throw new Error("Could not parse Grok billing: no quota windows in response");
  }

  return {
    // Read from the response root, not from `config`.
    plan_label: deriveGrokPlanLabel(body?.subscriptionTier),
    period_type: periodType,
    monthly_credits_limit: monthlyLimit,
    monthly_credits_used: used,
    // Effective percent used for the primary bar (API creditUsagePercent, or
    // productUsage / legacy monthly counters when the raw field is absent).
    credit_usage_percent: usedPercent == null ? null : clampPercent(usedPercent),
    on_demand_cap: onDemandCap,
    on_demand_used: onDemandUsed,
    on_demand_unit: onDemandUnit,
    prepaid_balance: prepaidBalance,
    billing_period_start: periodStart,
    primary_window: primaryWindow,
    secondary_window: secondaryWindow,
    // Shares of primary_window. Do not add these on top of credit_usage_percent.
    products: normalizeGrokProductUsage(config.productUsage, resetAt),
    // Unified billing is the merged weekly pool. The subscription page name
    // still comes from GetPlanInfo when that lookup succeeds.
    ...(config.isUnifiedBillingUser === true ? { plan_merged: true } : {}),
  };
}

// GetPlanInfo is the subscription page's plan name (Plus / Premium / Super /
// Ultra). xAI settings can still say SuperGrok after the account has moved.
async function fetchGrokUnifiedPlan(accessToken, { fetchImpl = fetch, env, timeoutMs, signal: outerSignal } = {}) {
  if (!accessToken || !(timeoutMs > 0) || outerSignal?.aborted) return null;
  const root = resolveGrokCursorRpcBaseUrl(env).replace(/\/$/, "");
  try {
    const result = await runBeforeBillingDeadline(
      (signal) => fetchGrokCursorDashboardRpc(
        fetchImpl,
        root,
        "GetPlanInfo",
        accessToken,
        outerSignal ? AbortSignal.any([signal, outerSignal]) : signal,
      ),
      Date.now() + timeoutMs,
    );
    if (!result?.ok || !result.body || typeof result.body !== "object") return null;
    const planName = result.body.planInfo?.planName ?? result.body.planName ?? null;
    return {
      plan_label: deriveGrokPlanLabel(planName),
      plan_merged: result.body.isMerged === true,
    };
  } catch (_error) {
    return null;
  }
}

function applyUnifiedGrokPlan(limits, unified) {
  if (!limits || !unified) return limits;
  if (unified.plan_label) limits.plan_label = unified.plan_label;
  if (unified.plan_merged) limits.plan_merged = true;
  return limits;
}

/**
 * Fetch Grok billing. Prefer `?format=credits` (unified weekly/monthly pool
 * used by the Grok Build TUI). Fall back to the bare `/v1/billing` payload for
 * older accounts that only expose monthlyLimit/used.
 */
async function fetchGrokBilling(
  accessToken,
  { fetchImpl = fetch, baseUrl, env, timeoutMs = DEFAULT_BILLING_TIMEOUT_MS } = {},
) {
  const root = (baseUrl || resolveGrokBillingBaseUrl(env)).replace(/\/$/, "");
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
  const normalizedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BILLING_TIMEOUT_MS;
  const deadlineMs = Date.now() + normalizedTimeoutMs;

  const creditsUrl = `${root}/v1/billing?format=credits`;
  let creditsFailure = "request failed";
  try {
    const creditsResult = await fetchGrokBillingAttempt(
      fetchImpl,
      creditsUrl,
      headers,
      deadlineMs,
    );
    if (creditsResult.ok) {
      // Keep the unified pool even when its fields are malformed. The caller
      // must surface its parse error rather than substitute a legacy pool.
      if (creditsResult.body?.config?.currentPeriod) return creditsResult.body;
      try {
        // Only a response without a unified period is eligible for shape
        // fallback; a parseable legacy response can already be used as-is.
        normalizeGrokBillingResponse(creditsResult.body);
        return creditsResult.body;
      } catch (error) {
        creditsFailure = `unrecognized response (${error?.message || "invalid billing data"})`;
      }
    } else {
      creditsFailure = `HTTP ${creditsResult.status}`;
    }
  } catch (error) {
    if (error?.code === "GROK_AUTH_REQUIRED") throw error;
    if (error?.code === "GROK_BILLING_TIMEOUT") throw error;
  }

  // Non-auth HTTP, network, response-decoding, or shape failure → try the
  // legacy shape once, while sharing the original request deadline.
  let legacyResult;
  try {
    legacyResult = await fetchGrokBillingAttempt(
      fetchImpl,
      `${root}/v1/billing`,
      headers,
      deadlineMs,
    );
  } catch (error) {
    if (error?.code === "GROK_AUTH_REQUIRED" || error?.code === "GROK_BILLING_TIMEOUT") throw error;
    throw new Error(`Grok billing request failed (format=credits: ${creditsFailure})`, {
      cause: error,
    });
  }
  if (!legacyResult.ok) {
    throw new Error(
      `Grok billing API returned ${legacyResult.status} (format=credits: ${creditsFailure})`,
    );
  }
  return legacyResult.body;
}

async function fetchGrokPlanLabel(accessToken, { fetchImpl = fetch, env, timeoutMs } = {}) {
  const root = resolveGrokBillingBaseUrl(env);
  if (timeoutMs <= 0) return null;
  try {
    const result = await fetchGrokBillingAttempt(
      fetchImpl,
      `${root}/v1/settings`,
      { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      Date.now() + Math.min(timeoutMs || DEFAULT_SETTINGS_TIMEOUT_MS, DEFAULT_SETTINGS_TIMEOUT_MS),
    );
    if (!result.ok) return null;
    return deriveGrokPlanLabel(
      result.body?.subscription_tier_display ?? result.body?.subscription_tier,
    );
  } catch (_error) {
    // A failed settings lookup must not hide a successfully fetched quota.
    return null;
  }
}

/**
 * Exchange a Grok Build 2.0 Cursor session token for a short-lived xAI access
 * token via Cursor's read-only bridge endpoint. The minted token is kept only
 * in memory (never written to auth.json) and used to fetch the full
 * per-product usage breakdown from cli-chat-proxy.grok.com.
 */
async function exchangeGrokCursorTokenForXai(
  cursorAccessToken,
  { fetchImpl = fetch, baseUrl, env, timeoutMs = DEFAULT_BILLING_TIMEOUT_MS } = {},
) {
  const token = typeof cursorAccessToken === "string" ? cursorAccessToken.trim() : "";
  if (!token) return { ok: false };

  const root = (baseUrl || resolveGrokCursorRpcBaseUrl(env)).replace(/\/$/, "");
  const url = `${root}/auth/grok-build-xai-token`;
  const normalizedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BILLING_TIMEOUT_MS;
  const deadlineMs = Date.now() + normalizedTimeoutMs;

  try {
    return await runBeforeBillingDeadline(async (signal) => {
      let response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "x-cursor-client-type": CURSOR_CLIENT_TYPE,
          },
          redirect: "error",
          signal,
        });
      } catch (_fetchError) {
        if (signal.aborted) {
          throw signal.reason?.code === "GROK_BILLING_TIMEOUT"
            ? signal.reason
            : grokBillingTimeoutError();
        }
        return { ok: false };
      }

      if (!response || !response.ok) {
        try {
          await response?.body?.cancel?.();
        } catch (_error) {
          // The status remains authoritative even if discarding the body fails.
        }
        if (response?.status === 401 || response?.status === 403) {
          throw grokReauthError();
        }
        return { ok: false };
      }

      if (response.status != null && response.status !== 200) {
        try {
          await response.body?.cancel?.();
        } catch (_error) {
          // Ignore cancel failure on unexpected 2xx status.
        }
        return { ok: false };
      }

      let body;
      try {
        body = await response.json();
      } catch (_parseError) {
        if (signal.aborted) {
          throw signal.reason?.code === "GROK_BILLING_TIMEOUT"
            ? signal.reason
            : grokBillingTimeoutError();
        }
        return { ok: false };
      }

      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { ok: false };
      }

      const errorCode =
        typeof body.code === "string"
          ? body.code.trim().toLowerCase()
          : typeof body.error?.code === "string"
            ? body.error.code.trim().toLowerCase()
            : "";
      if (errorCode === "unauthenticated" || errorCode === "permission_denied") {
        throw grokReauthError();
      }

      if (
        body.outcome === "token" &&
        typeof body.accessToken === "string" &&
        body.accessToken.trim()
      ) {
        const rawExpires =
          typeof body.expiresInSeconds === "number" ||
          (typeof body.expiresInSeconds === "string" && body.expiresInSeconds.trim() !== "")
            ? Number(body.expiresInSeconds)
            : NaN;
        const expiresInSeconds =
          Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : null;
        return {
          ok: true,
          accessToken: body.accessToken.trim(),
          expiresInSeconds,
        };
      }

      return { ok: false };
    }, deadlineMs);
  } catch (error) {
    if (error?.code === "GROK_BILLING_TIMEOUT" || isGrokAuthErrorCode(error)) {
      throw error;
    }
    return { ok: false };
  }
}

async function fetchGrokCursorDashboardRpc(
  fetchImpl,
  baseUrl,
  method,
  accessToken,
  signal,
) {
  const url = `${baseUrl}/${CURSOR_DASHBOARD_SERVICE}/${method}`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-cursor-client-type": CURSOR_CLIENT_TYPE,
    },
    body: "{}",
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    try {
      await response.body?.cancel?.();
    } catch (_error) {
      // The status remains authoritative even if discarding the body fails.
    }
    if (response.status === 401 || response.status === 403) {
      throw grokReauthError();
    }
    return { ok: false, status: response.status };
  }
  let body;
  try {
    body = await response.json();
  } catch (parseError) {
    if (signal?.aborted) {
      throw signal.reason || grokBillingTimeoutError();
    }
    throw new Error(`Grok ${method} returned an invalid response (expected JSON)`, {
      cause: parseError,
    });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(`Grok ${method} returned an unexpected payload`);
  }
  if (typeof body.code === "string" && typeof body.message === "string") {
    if (body.code === "unauthenticated" || body.code === "permission_denied") {
      throw grokReauthError();
    }
    const detail = body.message.replace(/\s+/g, " ").trim().slice(0, 160);
    throw new Error(detail ? `Grok ${method} failed: ${detail}` : `Grok ${method} failed`);
  }
  return { ok: true, body };
}

/**
 * Fetch Grok Build 2.0 account usage via Cursor's unified DashboardService RPCs
 * (matching Grok Build 2.0's own `account-usage` daemon reader).
 */
async function fetchGrokCursorBilling(
  accessToken,
  { fetchImpl = fetch, baseUrl, env, timeoutMs = DEFAULT_BILLING_TIMEOUT_MS } = {},
) {
  const root = (baseUrl || resolveGrokCursorRpcBaseUrl(env)).replace(/\/$/, "");
  const normalizedTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BILLING_TIMEOUT_MS;
  const deadlineMs = Date.now() + normalizedTimeoutMs;

  const siblingsController = new AbortController();
  let planInfoRes = { ok: false, status: null };
  let hardLimitRes = { ok: false, status: null };
  let planInfoTrack;
  let hardLimitTrack;
  let currentUsageRes;
  try {
    currentUsageRes = await runBeforeBillingDeadline(async (signal) => {
      const siblingSignal =
        typeof AbortSignal.any === "function"
          ? AbortSignal.any([signal, siblingsController.signal])
          : siblingsController.signal;
      planInfoTrack = fetchGrokCursorDashboardRpc(
        fetchImpl,
        root,
        "GetPlanInfo",
        accessToken,
        siblingSignal,
      )
        .then((res) => {
          planInfoRes = res;
        })
        .catch(() => {});
      hardLimitTrack = fetchGrokCursorDashboardRpc(
        fetchImpl,
        root,
        "GetHardLimit",
        accessToken,
        siblingSignal,
      )
        .then((res) => {
          hardLimitRes = res;
        })
        .catch(() => {});

      return fetchGrokCursorDashboardRpc(
        fetchImpl,
        root,
        "GetCurrentPeriodUsage",
        accessToken,
        signal,
      );
    }, deadlineMs);
  } catch (error) {
    siblingsController.abort(error);
    throw error;
  }

  if (!currentUsageRes.ok) {
    siblingsController.abort();
    throw new Error(`Grok billing API returned ${currentUsageRes.status}`);
  }

  const remainingMs = optionalLookupBudget(deadlineMs);
  let siblingTimer;
  try {
    await Promise.race([
      Promise.all([planInfoTrack, hardLimitTrack]),
      new Promise((resolve) => {
        siblingTimer = setTimeout(() => {
          siblingsController.abort();
          resolve();
        }, remainingMs);
      }),
    ]);
  } finally {
    clearTimeout(siblingTimer);
  }

  return {
    currentUsage: currentUsageRes.body,
    planInfo: planInfoRes.ok ? planInfoRes.body : null,
    hardLimit: hardLimitRes.ok ? hardLimitRes.body : null,
  };
}

/**
 * Normalize Grok Build 2.0's Cursor DashboardService usage payload into the
 * same shape as `normalizeGrokBillingResponse` so dashboard, menu bar, and
 * disk cache consume both backends identically.
 */
function normalizeGrokCursorUsageResponse({ currentUsage, planInfo = null, hardLimit = null } = {}) {
  if (!currentUsage || typeof currentUsage !== "object") {
    throw new Error("Could not parse Grok billing: missing usage payload");
  }

  const plan =
    planInfo?.planInfo && typeof planInfo.planInfo === "object" ? planInfo.planInfo : null;
  const planUsage =
    currentUsage.planUsage && typeof currentUsage.planUsage === "object"
      ? currentUsage.planUsage
      : null;

  const periodStart = grokEpochMsToIso(currentUsage.billingCycleStart);
  const cycleEnd = grokEpochMsToIso(currentUsage.billingCycleEnd);
  const planWeeklyReset = grokEpochMsToIso(plan?.includedUsageResetsAt);
  const planCycleEnd = grokEpochMsToIso(plan?.billingCycleEnd);

  let periodType = normalizeGrokPeriodType(plan?.includedUsagePeriod);
  const resetAt =
    periodType === "weekly" ? planWeeklyReset || cycleEnd : cycleEnd || planCycleEnd;
  if (!periodType) {
    periodType = inferGrokPeriodTypeFromDates(periodStart, resetAt);
  }

  // DashboardService still names the two model limits Auto and API. On legacy
  // two-pool accounts they are independent caps; on merged unified plans
  // (`isMerged: true`), `apiPercentUsed` is omitted and `autoPercentUsed` merely
  // mirrors `totalPercentUsed` for the same weekly pool, so drop the duplicate.
  const isMerged = planInfo?.isMerged === true;
  const modelWindow = (usedPercent) =>
    typeof usedPercent === "number" || (typeof usedPercent === "string" && usedPercent.trim())
      ? buildWindow({ usedPercent, resetAt })
      : null;
  const otherModelsWindow = modelWindow(planUsage?.apiPercentUsed);
  const rawGrokModelsWindow = modelWindow(planUsage?.autoPercentUsed);
  const grokModelsWindow =
    isMerged && !otherModelsWindow ? null : rawGrokModelsWindow;
  let usedPercent = null;
  if (planUsage) {
    usedPercent = clampPercent(planUsage.totalPercentUsed);
    if (usedPercent === null) {
      const limit = Number(planUsage.limit);
      // A model-only payload gives no weighting from which to derive a
      // total. Keep the proto3 zero default only on an otherwise empty plan.
      const defaultSpend = grokModelsWindow || otherModelsWindow ? null : 0;
      const includedSpend = planUsage.includedSpend == null ? defaultSpend : Number(planUsage.includedSpend);
      if (
        Number.isFinite(limit) &&
        limit > 0 &&
        Number.isFinite(includedSpend) &&
        includedSpend >= 0
      ) {
        usedPercent = clampPercent((includedSpend / limit) * 100);
      }
    }
    // Proto3 JSON may omit zero-valued usage fields on a fresh period.
    if (
      usedPercent === null &&
      currentUsage.enabled === true &&
      (periodStart || resetAt) &&
      planUsage.totalPercentUsed === undefined &&
      planUsage.limit === undefined &&
      planUsage.includedSpend === undefined &&
      planUsage.autoPercentUsed === undefined &&
      planUsage.apiPercentUsed === undefined
    ) {
      usedPercent = 0;
    }
  }

  const primaryWindow = buildWindow({ usedPercent, resetAt });

  const spend =
    currentUsage.spendLimitUsage && typeof currentUsage.spendLimitUsage === "object"
      ? currentUsage.spendLimitUsage
      : null;
  const rawOnDemandUsed =
    spend?.individualUsed === undefined || spend?.individualUsed === null
      ? null
      : Number(spend.individualUsed);
  const onDemandUsed = Number.isFinite(rawOnDemandUsed) ? rawOnDemandUsed : null;

  let onDemandCap = null;
  const individualLimit = Number(spend?.individualLimit);
  if (Number.isFinite(individualLimit) && individualLimit > 0) {
    onDemandCap = individualLimit;
  } else if (
    spend?.limitType !== "team" &&
    hardLimit &&
    typeof hardLimit === "object" &&
    !hardLimit.noUsageBasedAllowed
  ) {
    const hlDollars = Number(hardLimit.hardLimit);
    if (
      Number.isFinite(hlDollars) &&
      hlDollars > 0 &&
      hlDollars < CURSOR_UNLIMITED_HARD_LIMIT_DOLLARS
    ) {
      onDemandCap = hlDollars * 100;
    }
  }

  let secondaryWindow = null;
  // On merged X-subscription plans, DashboardService often reports the cap
  // (`individualLimit`) while omitting `individualUsed` because additional usage
  // spend is tracked on xAI's `/v1/billing`. Do not fabricate a false 0% bar.
  if (Number.isFinite(onDemandCap) && onDemandCap > 0 && (!isMerged || onDemandUsed !== null)) {
    secondaryWindow = buildWindow({
      usedPercent: ((onDemandUsed ?? 0) / onDemandCap) * 100,
      resetAt: planCycleEnd || cycleEnd || resetAt,
    });
  }

  if (!primaryWindow && !secondaryWindow && !grokModelsWindow && !otherModelsWindow) {
    throw new Error("Could not parse Grok billing: no quota windows in response");
  }

  return {
    plan_label: deriveGrokPlanLabel(plan?.planName),
    period_type: periodType,
    monthly_credits_limit: null,
    monthly_credits_used: null,
    credit_usage_percent: usedPercent == null ? null : clampPercent(usedPercent),
    on_demand_cap: onDemandCap,
    on_demand_used: onDemandUsed,
    on_demand_unit: Number.isFinite(onDemandCap) && onDemandCap > 0 ? "usd_cents" : null,
    billing_period_start: periodStart,
    primary_window: primaryWindow,
    secondary_window: secondaryWindow,
    grok_models_window: grokModelsWindow,
    other_models_window: otherModelsWindow,
    products: [],
  };
}

// Keep the quota even when the optional plan lookup hangs. Leave enough
// time to return it before the provider-wide timeout races the lookup.
function optionalLookupBudget(deadlineMs) {
  if (deadlineMs === null) return DEFAULT_SETTINGS_TIMEOUT_MS;
  return Math.max(0, Math.min(Math.floor((deadlineMs - Date.now()) / 2), DEFAULT_SETTINGS_TIMEOUT_MS));
}

async function fetchGrokXaiLimits({
  home,
  env,
  fetchImpl = fetch,
  timeoutMs,
  deadlineMs,
  nowMs,
  onIdentity,
} = {}) {
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  let legacyCacheIdentity = null;
  const trackIdentity = (identity) => {
    legacyCacheIdentity = identity;
    onIdentity?.(identity);
  };

  const effectiveDeadlineMs = Number.isFinite(deadlineMs)
    ? deadlineMs
    : Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Date.now() + timeoutMs
      : null;
  const remainingBudgetMs = () => {
    if (effectiveDeadlineMs === null) return undefined;
    const remaining = Math.ceil(effectiveDeadlineMs - Date.now());
    if (remaining <= 0) throw grokBillingTimeoutError();
    return remaining;
  };

  let resolved;
  try {
    resolved = await resolveGrokAccessToken({
      home,
      env,
      fetchImpl,
      nowMs: effectiveNowMs,
      kind: "xai_oidc",
      onIdentity: trackIdentity,
      timeoutMs: remainingBudgetMs(),
    });
  } catch (error) {
    return {
      configured: true,
      error: error?.message || "Unknown error",
      // A rejected refresh is actionable (re-login) and must not be hidden
      // behind the stale disk-cache fallback. Internal marker — stripped
      // before the payload is served.
      ...(isGrokAuthErrorCode(error) ? { auth_error: true } : {}),
      cache_identity: legacyCacheIdentity,
    };
  }

  if (!resolved.configured) {
    return { configured: false };
  }
  if (!resolved.accessToken) {
    return {
      configured: true,
      error: resolved.error?.message || grokAuthError().message,
      ...(isGrokAuthErrorCode(resolved.error) ? { auth_error: true } : {}),
      cache_identity: legacyCacheIdentity,
    };
  }

  try {
    let accessToken = resolved.accessToken;
    let body;
    try {
      body = await fetchGrokBilling(resolved.accessToken, {
        fetchImpl,
        env,
        timeoutMs: remainingBudgetMs(),
      });
    } catch (error) {
      // Access token rejected — refresh once when a refresh_token is available.
      if (
        error?.code === "GROK_AUTH_REQUIRED" &&
        resolved.canRefresh &&
        !resolved.refreshed
      ) {
        const retry = await resolveGrokAccessToken({
          home,
          env,
          fetchImpl,
          forceRefresh: true,
          nowMs: effectiveNowMs,
          kind: "xai_oidc",
          onIdentity: trackIdentity,
          timeoutMs: remainingBudgetMs(),
        });
        if (!retry.accessToken) {
          throw retry.error || grokReauthError();
        }
        accessToken = retry.accessToken;
        body = await fetchGrokBilling(retry.accessToken, {
          fetchImpl,
          env,
          timeoutMs: remainingBudgetMs(),
        });
      } else {
        throw error;
      }
    }
    const limits = normalizeGrokBillingResponse(body);
    if (!limits.plan_label && limits.plan_merged !== true) {
      const settingsBudgetMs = optionalLookupBudget(effectiveDeadlineMs);
      if (settingsBudgetMs > 0) {
        limits.plan_label = await fetchGrokPlanLabel(accessToken, {
          fetchImpl,
          env,
          timeoutMs: settingsBudgetMs,
        });
      }
    }
    return {
      configured: true,
      error: null,
      ...limits,
      // Internal cache-partition key (stripped before the payload is served).
      // An opaque token yields null → the cache write/read is refused, so an
      // unattributable login can never pin another account's bars (no token
      // fingerprint fallback: credentials must not enter even a label hash —
      // CodeQL js/insufficient-password-hash precedent).
      cache_identity: legacyCacheIdentity,
    };
  } catch (error) {
    return {
      configured: true,
      error: error?.message || "Unknown error",
      ...(isGrokAuthErrorCode(error) ? { auth_error: true } : {}),
      cache_identity: legacyCacheIdentity,
    };
  }
}

async function fetchGrokLimits({
  home,
  env,
  fetchImpl = fetch,
  timeoutMs,
  nowMs,
  onIdentity,
  useExchangeCache = fetchImpl === fetch,
} = {}) {
  if (!isGrokInstalled({ home, env })) {
    return { configured: false };
  }

  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const { cursorSession, cursorSessionNeedsReauth, xaiOidc } = loadGrokAuthCandidates({ home, env });

  if (!cursorSession && !xaiOidc) {
    if (cursorSessionNeedsReauth) {
      return {
        configured: true,
        error: grokReauthError().message,
        auth_error: true,
      };
    }
    return { configured: false };
  }

  const preferCursorSession =
    Boolean(cursorSession) &&
    (!xaiOidc || !isGrokAccessTokenExpired(cursorSession.entry.expires_at, effectiveNowMs));

  if (preferCursorSession) {
    const cursorAccessToken = grokEntryAccessToken(cursorSession.entry);
    const cacheIdentity = grokTokenSubject(cursorAccessToken);
    onIdentity?.(cacheIdentity);
    const normalizedTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BILLING_TIMEOUT_MS;
    const deadlineMs = Date.now() + normalizedTimeoutMs;
    const remainingMs = () => deadlineMs - Date.now();

    try {
      const rpcRoot = resolveGrokCursorRpcBaseUrl(env).replace(/\/$/, "");
      let xaiAccessToken = useExchangeCache
        ? readCachedXaiExchangeToken(rpcRoot, cursorAccessToken, effectiveNowMs)
        : null;
      let usedCachedExchange = Boolean(xaiAccessToken);

      if (!xaiAccessToken) {
        const exchangeBudgetMs = remainingMs();
        if (exchangeBudgetMs <= 0) throw grokBillingTimeoutError();
        const exchange = await exchangeGrokCursorTokenForXai(cursorAccessToken, {
          fetchImpl,
          env,
          timeoutMs: exchangeBudgetMs,
        });
        if (exchange.ok && exchange.accessToken) {
          xaiAccessToken = exchange.accessToken;
          if (useExchangeCache) {
            writeCachedXaiExchangeToken(
              rpcRoot,
              cursorAccessToken,
              exchange.accessToken,
              exchange.expiresInSeconds,
              effectiveNowMs,
            );
          }
        }
      }

      if (xaiAccessToken) {
        const billingBudgetMs = remainingMs();
        if (billingBudgetMs <= 0) throw grokBillingTimeoutError();
        try {
          const planAbort = new AbortController();
          const planPromise = fetchGrokUnifiedPlan(cursorAccessToken, {
            fetchImpl,
            env,
            timeoutMs: optionalLookupBudget(deadlineMs),
            signal: planAbort.signal,
          });
          let body;
          try {
            try {
              body = await fetchGrokBilling(xaiAccessToken, {
                fetchImpl,
                env,
                timeoutMs: billingBudgetMs,
              });
            } catch (firstErr) {
              // If a cached minted xAI token was revoked early, evict and re-exchange once.
              if (usedCachedExchange && firstErr?.code === "GROK_AUTH_REQUIRED") {
                deleteCachedXaiExchangeToken(rpcRoot, cursorAccessToken);
                usedCachedExchange = false;
                const retryExchangeBudgetMs = remainingMs();
                if (retryExchangeBudgetMs <= 0) throw grokBillingTimeoutError();
                const fresh = await exchangeGrokCursorTokenForXai(cursorAccessToken, {
                  fetchImpl,
                  env,
                  timeoutMs: retryExchangeBudgetMs,
                });
                if (!fresh.ok || !fresh.accessToken) throw firstErr;
                xaiAccessToken = fresh.accessToken;
                writeCachedXaiExchangeToken(
                  rpcRoot,
                  cursorAccessToken,
                  fresh.accessToken,
                  fresh.expiresInSeconds,
                  effectiveNowMs,
                );
                const retryBillingBudgetMs = remainingMs();
                if (retryBillingBudgetMs <= 0) throw grokBillingTimeoutError();
                body = await fetchGrokBilling(xaiAccessToken, {
                  fetchImpl,
                  env,
                  timeoutMs: retryBillingBudgetMs,
                });
              } else {
                throw firstErr;
              }
            }
          } catch (billingErr) {
            planAbort.abort();
            throw billingErr;
          }
          const limits = normalizeGrokBillingResponse(body);
          const unified = await planPromise;
          applyUnifiedGrokPlan(limits, unified);
          // Settings can still say SuperGrok after the subscription page has
          // moved to Plus / Premium / Super / Ultra. Use that legacy name only
          // when this account is not on unified billing.
          if (!limits.plan_label && limits.plan_merged !== true) {
            const settingsBudgetMs = optionalLookupBudget(deadlineMs);
            if (settingsBudgetMs > 0) {
              limits.plan_label = await fetchGrokPlanLabel(xaiAccessToken, {
                fetchImpl,
                env,
                timeoutMs: settingsBudgetMs,
              });
            }
          }
          return {
            configured: true,
            error: null,
            ...limits,
            cache_identity: cacheIdentity,
            // Live-only evidence for matching the two providers. An xAI
            // login with a similar subject is not a Cursor session.
            cursor_pool: {
              total: clampPercent(body.config.creditUsagePercent),
              merged: limits.plan_merged === true,
            },
          };
        } catch (xaiError) {
          if (xaiError?.code === "GROK_BILLING_TIMEOUT") {
            throw xaiError;
          }
          // Non-timeout cli-chat-proxy failure (5xx, 401 on minted token,
          // network error, parse error) falls through to Cursor DashboardService
          // using the remaining shared budget instead of failing the card.
        }
      }

      const fallbackBudgetMs = remainingMs();
      if (fallbackBudgetMs <= 0) throw grokBillingTimeoutError();
      const payload = await fetchGrokCursorBilling(cursorAccessToken, {
        fetchImpl,
        env,
        timeoutMs: fallbackBudgetMs,
      });
      const limits = normalizeGrokCursorUsageResponse(payload);
      applyUnifiedGrokPlan(limits, {
        plan_label: limits.plan_label,
        plan_merged: payload.planInfo?.isMerged === true,
      });
      return {
        configured: true,
        error: null,
        ...limits,
        cache_identity: cacheIdentity,
        cursor_pool: {
          total: clampPercent(payload.currentUsage.planUsage?.totalPercentUsed),
          merged: payload.planInfo?.isMerged,
        },
      };
    } catch (error) {
      // If Grok 2.0's Cursor session is rejected/expired and a legacy xAI OIDC
      // entry is also present in auth.json, fall back to the xAI path before
      // surfacing a re-login error.
      if (isGrokAuthErrorCode(error) && xaiOidc) {
        const legacyCacheIdentity = grokTokenSubject(grokEntryAccessToken(xaiOidc.entry));
        onIdentity?.(legacyCacheIdentity);
        const legacyBudgetMs = remainingMs();
        if (legacyBudgetMs <= 0) {
          return {
            configured: true,
            error: grokBillingTimeoutError().message,
            cache_identity: legacyCacheIdentity,
          };
        }
        return fetchGrokXaiLimits({
          home,
          env,
          fetchImpl,
          timeoutMs: legacyBudgetMs,
          onIdentity,
          deadlineMs,
          nowMs: effectiveNowMs,
        });
      }
      return {
        configured: true,
        error: error?.message || "Unknown error",
        ...(isGrokAuthErrorCode(error) ? { auth_error: true } : {}),
        cache_identity: cacheIdentity,
      };
    }
  }

  return fetchGrokXaiLimits({ home, env, fetchImpl, timeoutMs, onIdentity, nowMs: effectiveNowMs });
}

module.exports = {
  resolveGrokHome,
  resolveGrokBillingBaseUrl,
  resolveGrokCursorRpcBaseUrl,
  DEFAULT_CURSOR_RPC_BASE_URL,
  DEFAULT_TOKEN_ENDPOINT,
  ACCESS_TOKEN_EXPIRY_SKEW_MS,
  isGrokInstalled,
  loadGrokAuthCandidates,
  loadGrokAuthEntry,
  readGrokAccessToken,
  isGrokAccessTokenExpired,
  grokTokenSubject,
  resolveGrokOidcClientId,
  resolveGrokOidcIssuer,
  resolveGrokTokenEndpoint,
  refreshGrokTokens,
  persistGrokRefreshedAuth,
  resolveGrokAccessToken,
  normalizeGrokPeriodType,
  inferGrokPeriodTypeFromDates,
  sumProductUsagePercent,
  deriveGrokPlanLabel,
  fetchGrokUnifiedPlan,
  normalizeGrokProductUsage,
  normalizeGrokBillingResponse,
  normalizeGrokCursorUsageResponse,
  fetchGrokBilling,
  exchangeGrokCursorTokenForXai,
  fetchGrokCursorBilling,
  fetchGrokLimits,
  resetGrokExchangeCache,
};
