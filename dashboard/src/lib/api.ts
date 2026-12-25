import {
  getMockUsageDaily,
  getMockUsageHourly,
  getMockUsageHeatmap,
  getMockUsageMonthly,
  getMockUsageModelBreakdown,
  getMockUsageCategoryBreakdown,
  getMockUsageSummary,
  getMockProjectUsageSummary,
  getMockProjectUsageDetail,
  getMockLeaderboard,
  getMockAchievements,
  isMockEnabled,
} from "./mock-data";
import { getInsforgeRemoteUrl, getInsforgeAnonKey } from "./insforge-config";
import { isValidJwtShape, resolveAuthAccessToken, type AuthTokenProvider } from "./auth-token";
import { customCreditRequestRevision } from "./custom-credit-config";
import { getLocalApiAuthHeaders } from "./local-api-auth";
import { expandHeatmapCompact } from "./heatmap-compact";
import { dataBaseUrlFor, functionUrlFor, fetchFunctionResponse } from "./function-url";
import { CLOUDFLARE_API_URL, OFFICIAL_INSFORGE_URL } from "./insforge-deployment-config.mjs";
import { clearCloudPromptFailure, recordCloudPromptFailure } from "./cloud-prompt-policy.js";
import { isLocalDashboardHost } from "./host-mode";
import { parseAccountViewScope, type AccountViewScope } from "./account-view";

type AnyRecord = Record<string, any>;

// React auth/scope resolution can make multiple consumers ask for the exact
// same GET while the first request is still in flight. Coalesce only that
// overlap (no result TTL), so manual refreshes still fetch fresh data.
const inFlightJsonGets = new Map<string, Promise<any>>();
const accountResponseCache = new Map<string, { fetchedAt: number; value: any }>();
const ACCOUNT_SUMMARY_RESPONSE_TTL_MS = 120_000;
const ACCOUNT_RESPONSE_TTL_MS = 300_000;
const ACCOUNT_RESPONSE_STALE_IF_ERROR_MS = 5 * 60_000;
const sessionInsightsResponseCache = new Map<string, { fetchedAt: number; value: any }>();
const SESSION_INSIGHTS_RESPONSE_TTL_MS = 5 * 60_000;
const SESSION_INSIGHTS_RESPONSE_STALE_IF_ERROR_MS = 15 * 60_000;
const verifiedAccountTokens = new Set<string>();
let accountCacheGeneration = 0;
function assertBackendInstance(baseUrl: string, anonKey: string) {
  if (baseUrl === getInsforgeRemoteUrl() && anonKey === getInsforgeAnonKey()) return;
  throw Object.assign(new Error("instance_changed"), { code: "instance_changed", status: 409 });
}

function accountIdentity(accessToken: string) {
  try {
    const payload = JSON.parse(atob(accessToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now()) {
      const error: any = new Error("Account session expired");
      error.status = 401;
      throw error;
    }
    if (typeof payload.sub === "string" && payload.sub) return payload.sub;
  } catch (error) {
    if ((error as any)?.status === 401) {
      invalidateAccountResponseCache();
      throw error;
    }
  }
  // A legacy opaque token can still be sent to the server, but cannot share
  // another token's cache entry without an account identity.
  return accessToken;
}

function coalesceJsonGet(key: string, request: () => Promise<any>) {
  const existing = inFlightJsonGets.get(key);
  if (existing) return existing;

  const pending = request();
  inFlightJsonGets.set(key, pending);
  const cleanup = () => {
    if (inFlightJsonGets.get(key) === pending) inFlightJsonGets.delete(key);
  };
  pending.then(cleanup, cleanup);
  return pending;
}

function cachedAccountJsonGet(url: URL, accessToken: string, request: () => Promise<any>) {
  const params = new URLSearchParams(url.searchParams);
  params.sort();
  const anonEpoch = getInsforgeAnonKey();
  const instanceBase = getInsforgeRemoteUrl();
  const key = `${url.origin}${url.pathname}?${params}\0${accountIdentity(accessToken)}\0${anonEpoch}`;
  const generation = accountCacheGeneration;
  const now = Date.now();
  const cached = accountResponseCache.get(key);
  const ttl = url.pathname.endsWith("tokentracker-account-summary") || url.searchParams.get("include_summary") === "1"
    ? ACCOUNT_SUMMARY_RESPONSE_TTL_MS : ACCOUNT_RESPONSE_TTL_MS;
  const tokenKey = `${url.origin}\0${accessToken}\0${anonEpoch}`;
  const authenticated = verifiedAccountTokens.has(tokenKey);
  if (authenticated && cached && now - cached.fetchedAt < ttl) {
    return Promise.resolve(structuredClone(cached.value)).then((value) => {
      assertBackendInstance(instanceBase, anonEpoch);
      return value;
    });
  }

  // An unseen JWT must reach the server before it can reuse data for its sub.
  return coalesceJsonGet(`${key}\0${generation}\0${authenticated ? "verified" : accessToken}`, async () => {
    try {
      const value = await request();
      assertBackendInstance(instanceBase, anonEpoch);
      if (generation !== accountCacheGeneration) return value;
      verifiedAccountTokens.add(tokenKey);
      if (verifiedAccountTokens.size > 128) verifiedAccountTokens.delete(verifiedAccountTokens.values().next().value!);
      accountResponseCache.set(key, { fetchedAt: Date.now(), value: structuredClone(value) });
      // A dashboard normally uses fewer than 20 keys. Keep a hard ceiling so
      // long-running desktop WebViews cannot retain old ranges indefinitely.
      if (accountResponseCache.size > 64) {
        const oldest = accountResponseCache.keys().next().value;
        if (oldest) accountResponseCache.delete(oldest);
      }
      return value;
    } catch (error) {
      assertBackendInstance(instanceBase, anonEpoch);
      const status = Number((error as any)?.status) || 0;
      // A membership denial also invalidates earlier report permissions.
      // Drop cached data and pending fills, keeping the login session intact.
      if (status === 401 || status === 402 || status === 403) {
        invalidateAccountResponseCache();
        throw error;
      }
      const stale = accountResponseCache.get(key);
      if (
        authenticated && generation === accountCacheGeneration && stale &&
        Date.now() - stale.fetchedAt < ACCOUNT_RESPONSE_STALE_IF_ERROR_MS &&
        (status === 0 || status >= 500)
      ) {
        return structuredClone(stale.value);
      }
      throw error;
    }
  });
}

export function invalidateAccountResponseCache() {
  accountCacheGeneration += 1;
  accountResponseCache.clear();
  verifiedAccountTokens.clear();
}

export function invalidateSessionInsightsCache() {
  sessionInsightsResponseCache.clear();
}

const PATHS = {
  usageSummary: "tokentracker-usage-summary",
  usageDaily: "tokentracker-usage-daily",
  usageHourly: "tokentracker-usage-hourly",
  usageMonthly: "tokentracker-usage-monthly",
  usageHeatmap: "tokentracker-usage-heatmap",
  usageModelBreakdown: "tokentracker-usage-model-breakdown",
  usageCategoryBreakdown: "tokentracker-usage-category-breakdown",
  projectUsageSummary: "tokentracker-project-usage-summary",
  projectUsageDetail: "tokentracker-project-usage-detail",
  achievements: "tokentracker-achievements",
  userStatus: "tokentracker-user-status",
  localSync: "tokentracker-local-sync",
  usageLimits: "tokentracker-usage-limits",
  providerKey: "tokentracker-provider-key",
  outcomes: "tokentracker-outcomes",
  sessionInsights: "tokentracker-session-insights",
  contextHealth: "tokentracker-context-health",
};

/**
 * usage-* (local CLI) → account-* (cloud) slug map. The cloud `account-*`
 * edge functions mirror the local `tokentracker-usage-*` response schema
 * exactly (see their source: "Mirrors local-api.js ... response schema"),
 * so the dashboard components render identically off either source.
 */
const USAGE_TO_ACCOUNT_SLUG: Record<string, string> = {
  "tokentracker-usage-summary": "tokentracker-account-summary",
  "tokentracker-usage-daily": "tokentracker-account-daily",
  "tokentracker-usage-hourly": "tokentracker-account-hourly",
  "tokentracker-usage-monthly": "tokentracker-account-monthly",
  "tokentracker-usage-heatmap": "tokentracker-account-heatmap",
  "tokentracker-usage-model-breakdown": "tokentracker-account-model-breakdown",
};

export function isLocalhostHost() {
  return isLocalDashboardHost();
}

function fetchCloudflareRead(url: URL, headers: Record<string, string>, cache?: RequestCache, signal?: AbortSignal) {
  return fetch(url, {
    headers: { Accept: headers.Accept, ...(headers.Authorization ? { Authorization: headers.Authorization } : {}) },
    cache, credentials: "omit", redirect: "error",
    ...(signal && { signal }),
  });
}

function fetchAccountResponse(url: URL, headers: Record<string, string>) {
  return url.origin === CLOUDFLARE_API_URL
    ? fetchCloudflareRead(url, headers, "no-store")
    : fetchFunctionResponse(url.toString(), { method: "GET", headers, cache: "no-store" });
}

async function fetchLocalJson(slug: string, params?: AnyRecord, options?: AnyRecord) {
  const accessToken = options?.accessToken as string | undefined;
  const accountSlug = USAGE_TO_ACCOUNT_SLUG[slug];

  // Deployed web (e.g. tokentracker.cc): there's no local CLI behind
  // window.location.origin, so usage-* calls would 404. When the visitor is
  // signed in and the slug has a cloud account-* mirror, route to the cloud
  // aggregator (cross-device usage by user_id) with the auth token. Local CLI
  // (localhost) keeps the original same-origin usage-* path.
  if (!isLocalhostHost() && accessToken && accountSlug) {
    const base = getInsforgeRemoteUrl().replace(/\/$/, "");
    const url = new URL(functionUrlFor(dataBaseUrlFor(base), accountSlug));
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value != null && value !== "") url.searchParams.set(key, String(value));
      }
    }
    if (accountSlug === "tokentracker-account-heatmap") url.searchParams.set("format", "compact");
    const headers: Record<string, string> = { Accept: "application/json" };
    const anonKey = getInsforgeAnonKey();
    if (anonKey) headers.apikey = anonKey;
    if (isValidJwtShape(accessToken)) headers.Authorization = `Bearer ${accessToken}`;
    return cachedAccountJsonGet(url, accessToken, async () => {
      const response = await fetchAccountResponse(url, headers);
      if (!response.ok) {
        const err: any = new Error(`Request failed with HTTP ${response.status}`);
        err.status = response.status;
        throw err;
      }
      const data = await response.json();
      return accountSlug === "tokentracker-account-heatmap" ? expandHeatmapCompact(data) : data;
    });
  }

  if (!isLocalhostHost()) {
    const error: any = new Error("Local API is unavailable on this host");
    error.status = 404;
    error.code = "LOCAL_API_UNAVAILABLE";
    throw error;
  }
  const url = new URL(`/functions/${slug}`, window.location.origin);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value != null && value !== "") url.searchParams.set(key, String(value));
    }
  }
  const { accessToken: _omit, ...fetchOptions } = options || {};
  const requestKey = slug === PATHS.usageLimits ? url.toString() + "\0" + customCreditRequestRevision() : url.toString();
  return coalesceJsonGet(requestKey, async () => {
    const response = await fetch(url.toString(), {
      headers: { Accept: "application/json" },
      cache: "no-store",
      ...fetchOptions,
    });
    if (!response.ok) {
      const err: any = new Error(`Request failed with HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    return response.json();
  });
}

function buildLocalUsageUrl(slug: string, params?: AnyRecord) {
  const url = new URL(`/functions/${slug}`, window.location.origin);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value != null && value !== "") url.searchParams.set(key, String(value));
    }
  }
  return url;
}

// Same-origin local GET that keeps the server's account-view authority instead
// of discarding it. Callers that are fine with local fallback but must not mix
// cross-device and this-machine figures use this (the Windows tray popover).
function fetchLocalJsonWithScope(slug: string, params?: AnyRecord) {
  if (!isLocalhostHost()) {
    const error: any = new Error("Local API is unavailable on this host");
    error.status = 404;
    error.code = "LOCAL_API_UNAVAILABLE";
    throw error;
  }
  const url = buildLocalUsageUrl(slug, params);
  const requestKey = url.toString() + "\0scope";
  return coalesceJsonGet(requestKey, async () => {
    const response = await fetch(url.toString(), {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) {
      const err: any = new Error(`Request failed with HTTP ${response.status}`);
      err.status = response.status;
      throw err;
    }
    const scope: AccountViewScope = parseAccountViewScope(
      response.headers.get("X-TokenTracker-Account-View"),
      response.headers.get("X-TokenTracker-Account-Fallback"),
    );
    return { data: await response.json(), scope };
  });
}

function buildTimeZoneParams({ timeZone, tzOffsetMinutes, timeWindow }: AnyRecord = {}) {
  const params: AnyRecord = {};
  if (timeWindow && isLocalhostHost()) params.time_window = timeWindow;
  const tz = typeof timeZone === "string" ? timeZone.trim() : "";
  if (tz) params.tz = tz;
  if (Number.isFinite(tzOffsetMinutes)) {
    params.tz_offset_minutes = String(Math.trunc(tzOffsetMinutes));
  }
  return params;
}

function buildFilterParams({ source, model, device, profile }: AnyRecord = {}) {
  const params: AnyRecord = {};
  // One split profile of a provider ("claude@work", or "claude" for the native
  // ~/.claude). Only the local server understands it; see profile-source.js.
  const normalizedProfile = typeof profile === "string" ? profile.trim().toLowerCase() : "";
  if (normalizedProfile) params.profile = normalizedProfile;
  const normalizedSource = typeof source === "string" ? source.trim().toLowerCase() : "";
  if (normalizedSource) params.source = normalizedSource;
  const normalizedModel = typeof model === "string" ? model.trim() : "";
  if (normalizedModel) params.model = normalizedModel;
  const normalizedDevice = typeof device === "string" ? device.trim() : "";
  if (normalizedDevice) params.device_id = normalizedDevice;
  return params;
}

export async function getUsageSummary({
  from,
  to,
  source,
  model,
  device,
  profile,
  timeZone,
  timeWindow,
  tzOffsetMinutes,
  rolling = false,
  accessToken,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockUsageSummary({ from, to, seed: accessToken, rolling });
  }
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes, timeWindow });
  const filterParams = buildFilterParams({ source, model, device, profile });
  const rollingParams = rolling ? { rolling: "1" } : {};
  return fetchLocalJson(PATHS.usageSummary, { from, to, ...filterParams, ...tzParams, ...rollingParams }, { accessToken });
}

/**
 * Cross-device summary that also reports whether the server actually served
 * an account view, local data as the real scope, or local data because the
 * cloud read failed transiently. Used by the Windows tray popover, which must
 * not silently mix account-wide and this-machine figures.
 */
export async function getUsageSummaryWithScope({
  from,
  to,
  timeZone,
  tzOffsetMinutes,
  rolling = false,
}: AnyRecord = {}) {
  const params: AnyRecord = {
    from,
    to,
    ...buildTimeZoneParams({ timeZone, tzOffsetMinutes }),
    ...(rolling ? { rolling: "1" } : {}),
    account: "1",
  };
  return fetchLocalJsonWithScope(PATHS.usageSummary, params);
}

export async function getProjectUsageSummary({
  from,
  to,
  source,
  limit,
  timeZone,
  timeWindow,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockProjectUsageSummary({ seed: accessToken, limit });
  }
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes, timeWindow });
  const filterParams = buildFilterParams({ source });
  const params: AnyRecord = { ...filterParams, ...tzParams };
  if (from) params.from = from;
  if (to) params.to = to;
  if (limit != null) params.limit = String(limit);
  return fetchLocalJson(PATHS.projectUsageSummary, params);
}

export async function getProjectUsageDetail({
  projectKey,
  from,
  to,
  timeZone,
  timeWindow,
  tzOffsetMinutes,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockProjectUsageDetail({ projectKey, from, to });
  }
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes, timeWindow });
  const params: AnyRecord = { project_key: projectKey, ...tzParams };
  if (from) params.from = from;
  if (to) params.to = to;
  return fetchLocalJson(PATHS.projectUsageDetail, params);
}

/**
 * Local (privacy-scoped) achievements: project_hopper / project_devotion /
 * night_owl, computed by the local CLI from queue data that never leaves the
 * machine. Cloud badges use the badges-only leaderboard profile fast path.
 */
export async function getLocalAchievements({ timeZone, tzOffsetMinutes }: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockAchievements();
  }
  return fetchLocalJson(PATHS.achievements, buildTimeZoneParams({ timeZone, tzOffsetMinutes }));
}

async function fetchInsforgeFunction(slug: string, options: {
  method?: string;
  accessToken?: string;
  params?: AnyRecord;
  body?: unknown;
  cache?: RequestCache;
  signal?: AbortSignal;
} = {}) {
  const baseUrl = getInsforgeRemoteUrl();
  if (!baseUrl) throw new Error("InsForge base URL not configured");
  const root = baseUrl.replace(/\/$/, "");
  const method = options.method || "GET";
  const publishedRead = method === "GET" && [
    "tokentracker-leaderboard", "tokentracker-leaderboard-profile", "tokentracker-community-models",
  ].includes(slug);
  const readCommunityFromCloudflare = slug === "tokentracker-community-models" &&
    import.meta.env.VITE_TOKENTRACKER_CLOUDFLARE_COMMUNITY_READS === "1" &&
    root === OFFICIAL_INSFORGE_URL && typeof window !== "undefined" && !isLocalhostHost();
  const destination = readCommunityFromCloudflare
    ? CLOUDFLARE_API_URL
    : publishedRead ? dataBaseUrlFor(root) : root;
  const url = new URL(functionUrlFor(destination, slug));
  if (options.params) {
    for (const [key, value] of Object.entries(options.params)) {
      if (value != null && value !== "") url.searchParams.set(key, String(value));
    }
  }
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const anonKey = getInsforgeAnonKey();
  if (anonKey) headers.apikey = anonKey;
  // Only attach Authorization if the token is a well-formed JWT. InsForge's
  // platform gateway validates the JWT before user code runs and returns
  // HTTP 500 (JWSError) for any malformed value — which would break
  // public endpoints like leaderboard for users whose stored token got
  // corrupted or truncated.
  if (options.accessToken && isValidJwtShape(options.accessToken)) {
    headers.Authorization = `Bearer ${options.accessToken}`;
  }

  // A public like-count GET on our Worker needs only Accept and any
  // existing bearer. Avoid the legacy gateway headers and CORS preflight.
  // Keep the selected backend for writes and for older deployments.
  const directLikeRead = method === "GET" && slug === "tokentracker-profile-likes";
  const res = (publishedRead || directLikeRead) && destination === CLOUDFLARE_API_URL
    ? await fetchCloudflareRead(url, headers, options.cache, options.signal)
    : await fetchFunctionResponse(url.toString(), {
      method,
      headers,
      cache: options.cache,
      ...(options.signal && { signal: options.signal }),
      ...(options.body != null ? { body: JSON.stringify(options.body) } : {}),
    });
  assertBackendInstance(baseUrl, anonKey);
  if (!res.ok) {
    const err: any = new Error(`Request failed with HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  assertBackendInstance(baseUrl, anonKey);
  return data;
}

export async function getLeaderboard({
  accessToken,
  userId,
  period,
  metric,
  includeTools,
  agent,
  limit,
  offset,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockLeaderboard({ seed: accessToken || userId, period, metric, agent, limit, offset });
  }
  // Public Worker read. user_id is for highlighting named participants only.
  const data = await fetchInsforgeFunction("tokentracker-leaderboard", {
    cache: "no-store",
    params: { period, limit, offset, user_id: userId, tools: includeTools || agent ? 1 : undefined, agent },
  });
  // Old deployments can ignore the agent filter. Never cache their overall
  // rankings under a tool key, including during background preload.
  if (agent && data?.agent !== agent) {
    throw Object.assign(new Error("leaderboard_agent_unavailable"), { code: "leaderboard_agent_unavailable" });
  }
  return data;
}

/**
 * Public, unauthenticated snapshot of privacy-safe community aggregates.
 * Includes models, providers, 30-day growth, token mix, usage bands, and
 * anonymous platform adoption without exposing user-level rows.
 */
export async function getCommunityModels() {
  if (isMockEnabled()) return { top_models: [] };
  return fetchInsforgeFunction("tokentracker-community-models", {});
}

export async function getPublicVisibility({ accessToken }: AnyRecord = {}) {
  return fetchInsforgeFunction("tokentracker-public-visibility", {
    accessToken,
    method: "GET",
  });
}

export async function setPublicVisibility({
  accessToken,
  enabled,
  anonymous,
  display_name,
  github_url,
  show_github_url,
}: AnyRecord = {}) {
  const body: AnyRecord = {};
  if (enabled !== undefined) body.enabled = Boolean(enabled);
  if (anonymous !== undefined) body.anonymous = Boolean(anonymous);
  if (display_name !== undefined) body.display_name = String(display_name);
  // null is a valid value (clears the URL), so check for presence via `in`-style
  if (github_url !== undefined) body.github_url = github_url === null ? null : String(github_url);
  if (show_github_url !== undefined) body.show_github_url = Boolean(show_github_url);
  return fetchInsforgeFunction("tokentracker-public-visibility", {
    accessToken,
    method: "POST",
    body,
  });
}

export async function refreshLeaderboard({ accessToken, period, source }: AnyRecord = {}) {
  const body: AnyRecord = {};
  if (period) body.period = period;
  if (typeof source === "string" && source.trim()) body.source = source.trim();
  return fetchInsforgeFunction("tokentracker-leaderboard-refresh", {
    accessToken,
    method: "POST",
    body,
  });
}

/**
 * Detailed per-user profile used by the leaderboard modal.
 * Returns hero totals, streak, best day, model highlight, per-provider
 * breakdown, 365-day heatmap and a period-scoped daily trend.
 * See dashboard/edge-patches/tokentracker-leaderboard-profile.ts for the
 * canonical response shape.
 */
export async function getLeaderboardProfile({
  accessToken,
  userId,
  period,
  timeZone,
  tzOffsetMinutes,
  signal,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    // Minimal stub for dashboard:dev (no live edge). Frontend layout should
    // render without throwing; numbers don't need to be plausible.
    const mock = getMockLeaderboard({ seed: accessToken, period, metric: "all", limit: 250, offset: 0 });
    const entries = Array.isArray(mock?.entries) ? mock.entries : [];
    const match: any = entries.find((entry: any) => entry?.user_id === userId) || entries[0] || null;
    const tokens = Number(match?.total_tokens) || 0;
    const today = new Date();
    const heatmap = Array.from({ length: 365 }).map((_, i) => {
      const d = new Date(today);
      d.setUTCDate(d.getUTCDate() - (364 - i));
      return { date: d.toISOString().slice(0, 10), total_tokens: i % 7 === 0 ? Math.floor(tokens / 365) : 0 };
    });
    const dailyTrend = heatmap.slice(-7);
    return {
      user: {
        user_id: userId,
        display_name: match?.display_name || "Mock User",
        avatar_url: match?.avatar_url || null,
        github_url: match?.github_url || null,
        is_anonymous: false,
        rank: match?.rank ?? null,
      },
      period: {
        kind: period || "week",
        from: mock?.from ?? null,
        to: mock?.to ?? null,
        generated_at: mock?.generated_at ?? new Date().toISOString(),
      },
      totals: {
        total_tokens: tokens,
        estimated_cost_usd: Number(match?.estimated_cost_usd) || 0,
        active_days: 53,
        avg_per_day_usd: 0,
      },
      streak: { current_days: 3, longest_days: 12 },
      best_day: tokens
        ? { date: today.toISOString().slice(0, 10), total_tokens: Math.floor(tokens / 30), estimated_cost_usd: 0 }
        : null,
      models: { count: 5, favorite: { model_name: "claude-opus-4-7", total_tokens: Math.floor(tokens / 2) } },
      by_provider: [],
      heatmap,
      daily_trend: dailyTrend,
      badges: getMockAchievements().achievements.filter(
        (badge: any) => badge.tier >= 1 && !["project_hopper", "project_devotion", "night_owl"].includes(badge.id),
      ),
      badges_include_unearned: false,
    };
  }
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes });
  return fetchInsforgeFunction("tokentracker-leaderboard-profile", {
    accessToken,
    signal,
    params: { user_id: userId, period, ...tzParams },
  });
}

/**
 * Cloud achievements for the signed-in user.
 *
 * The full leaderboard profile response scans and aggregates up to 365 days
 * of hourly usage for its heatmap and trend. The achievements page needs only
 * the precomputed badge rows, so keep it on the authenticated edge fast path.
 */
export async function getUserBadges({ accessToken, userId }: AnyRecord = {}) {
  if (isMockEnabled()) {
    return {
      badges: getMockAchievements().achievements.filter(
        (badge: any) => !["project_hopper", "project_devotion", "night_owl"].includes(badge.id),
      ),
      badges_include_unearned: true,
    };
  }
  return fetchInsforgeFunction("tokentracker-leaderboard-profile", {
    accessToken,
    method: "GET",
    params: { user_id: userId, view: "badges" },
  });
}

function mockLikeCount(userId: string | undefined | null) {
  if (!userId) return 0;
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = userId.charCodeAt(i) + ((hash << 5) - hash);
  }
  return Math.abs(hash % 165) + 24;
}

export async function getProfileLikes({ userId, anonId, accessToken, signal }: AnyRecord = {}) {
  if (isMockEnabled()) {
    return { count: mockLikeCount(userId), liked: false };
  }
  // `liked` is per-caller: pass anon_id (anonymous) and/or a JWT (signed-in).
  // fetchInsforgeFunction only attaches Authorization when isValidJwtShape passes,
  // so a missing/malformed token degrades to an anonymous read. (isValidJwtShape
  // checks shape, not expiry — a well-formed but expired token could still draw a
  // gateway error; that rare case is caught by the LikeButton fetch catch, which
  // falls back to count=0/liked=false rather than breaking the page.)
  return fetchInsforgeFunction("tokentracker-profile-likes", {
    accessToken,
    signal,
    params: { target_user_id: userId, anon_id: anonId },
  });
}

export async function setProfileLike({ userId, action, anonId, accessToken }: AnyRecord = {}) {
  if (isMockEnabled()) {
    const liked = action === "like";
    return { count: Math.max(0, mockLikeCount(userId) + (liked ? 1 : 0)), liked };
  }
  return fetchInsforgeFunction("tokentracker-profile-likes", {
    accessToken,
    method: "POST",
    body: { target_user_id: userId, action, anon_id: anonId },
  });
}

export async function getUserStatus(_opts: AnyRecord = {}) {
  if (isMockEnabled()) {
    const now = new Date().toISOString();
    return {
      user_id: "local-user",
      created_at: now,
      pro: { active: false, sources: [], expires_at: null, partial: false, as_of: now },
      subscriptions: { partial: false, as_of: now, items: [] },
      install: {
        partial: false,
        as_of: now,
        has_active_device_token: false,
        has_active_device: false,
        active_device_tokens: 0,
        active_devices: 0,
        latest_token_activity_at: null,
        latest_device_seen_at: null,
      },
    };
  }
  return fetchLocalJson(PATHS.userStatus);
}

export async function triggerLocalSync({
  signal,
  auto = false,
  background = false,
  allLocalSources = false,
  drain = false,
}: AnyRecord = {}) {
  const authHeaders = await getLocalApiAuthHeaders();
  const body: AnyRecord = {};
  if (drain) {
    body.drain = true;
  } else if (auto) {
    body.auto = true;
    if (background) {
      body.background = true;
      if (allLocalSources) body.allLocalSources = true;
    }
  }
  const response = await fetch(`/functions/${PATHS.localSync}`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify(body),
    cache: "no-store",
    signal,
  });
  const payload = await response.json().catch(() => ({
    ok: false,
    error: `Local sync request failed with HTTP ${response.status}`,
  }));
  if (!response.ok || payload?.ok === false) {
    const message = payload?.error || payload?.message || `Local sync request failed with HTTP ${response.status}`;
    const error: any = new Error(message);
    error.status = response.status;
    throw error;
  }
  return payload;
}

export async function getUsageModelBreakdown({
  from,
  to,
  source,
  device,
  timeZone,
  timeWindow,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockUsageModelBreakdown({ from, to, seed: accessToken });
  }
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes, timeWindow });
  const filterParams = buildFilterParams({ source, device });
  return fetchLocalJson(PATHS.usageModelBreakdown, { from, to, ...filterParams, ...tzParams }, { accessToken });
}

// Opt-in quality-per-dollar / Effective-Tokens lens. Reads the optional
// outcomes.jsonl sidecar via the local server and joins it to the token/$
// rows at read time. Returns { available:false, … } when the user hasn't
// opted in, so callers render nothing new. See GitHub issue 229.
export async function getOutcomes({
  from,
  to,
  source,
  device,
  accessToken,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return { available: false, by_model: [], by_tool: [], totals: null };
  }
  const filterParams = buildFilterParams({ source, device });
  return fetchLocalJson(PATHS.outcomes, { from, to, ...filterParams }, { accessToken });
}

export function getModelTimings({ from, to, timeZone, tzOffsetMinutes, timeWindow, awaitInflight = false }: AnyRecord) {
  return fetchLocalJson(PATHS.sessionInsights, {
    from,
    to,
    by_model_speed: "1",
    await_inflight: awaitInflight ? "1" : "",
    ...buildTimeZoneParams({ timeZone, tzOffsetMinutes, timeWindow }),
  });
}

export async function getSessionInsights({ from, to, refresh = false, awaitInflight = false }: AnyRecord = {}) {
  if (isMockEnabled()) return { available: false, sessions: [], by_model: [], subagents: [] };
  const cacheKey = `${from || ""}\0${to || ""}`;
  const cached = sessionInsightsResponseCache.get(cacheKey);
  if (!refresh && !awaitInflight && cached && Date.now() - cached.fetchedAt < SESSION_INSIGHTS_RESPONSE_TTL_MS) {
    return cached.value;
  }

  const mode = refresh ? "refresh" : awaitInflight ? "await-inflight" : "normal";
  return coalesceJsonGet(`session-insights:${cacheKey}:${mode}`, async () => {
    try {
      const value = await fetchLocalJson(PATHS.sessionInsights, {
        from,
        to,
        refresh: refresh ? "1" : "",
        await_inflight: awaitInflight ? "1" : "",
      });
      if (!value?.refreshing) {
        sessionInsightsResponseCache.set(cacheKey, { fetchedAt: Date.now(), value });
        if (sessionInsightsResponseCache.size > 32) {
          const oldest = sessionInsightsResponseCache.keys().next().value;
          if (oldest) sessionInsightsResponseCache.delete(oldest);
        }
      }
      return value;
    } catch (error) {
      const stale = sessionInsightsResponseCache.get(cacheKey);
      if (
        stale &&
        Date.now() - stale.fetchedAt < SESSION_INSIGHTS_RESPONSE_STALE_IF_ERROR_MS &&
        !refresh &&
        !awaitInflight
      ) {
        return stale.value;
      }
      throw error;
    }
  });
}

export async function getContextHealth() {
  if (isMockEnabled()) return { estimated_fixed_tokens: 0, severity: "low", breakdown: {}, largest_items: [] };
  return fetchLocalJson(PATHS.contextHealth);
}

export async function getUsageCategoryBreakdown({
  from,
  to,
  source = "claude",
  device,
  timeZone,
  tzOffsetMinutes,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockUsageCategoryBreakdown({ from, to, source });
  }
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes });
  return fetchLocalJson(PATHS.usageCategoryBreakdown, { from, to, source, ...buildFilterParams({ device }), ...tzParams });
}

export async function getUsageDaily({
  from,
  to,
  source,
  model,
  device,
  profile,
  timeZone,
  timeWindow,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockUsageDaily({ from, to, seed: accessToken });
  }
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes, timeWindow });
  const filterParams = buildFilterParams({ source, model, device, profile });
  return fetchLocalJson(PATHS.usageDaily, { from, to, ...filterParams, ...tzParams }, { accessToken });
}

export async function getUsageHourly({
  day,
  source,
  model,
  device,
  profile,
  timeZone,
  timeWindow,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockUsageHourly({ day, seed: accessToken });
  }
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes, timeWindow });
  const filterParams = buildFilterParams({ source, model, device, profile });
  const params = day ? { day, ...filterParams, ...tzParams } : { ...filterParams, ...tzParams };
  return fetchLocalJson(PATHS.usageHourly, params, { accessToken });
}

export async function getUsageMonthly({
  months,
  to,
  source,
  model,
  device,
  profile,
  timeZone,
  timeWindow,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockUsageMonthly({ months, to, seed: accessToken });
  }
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes, timeWindow });
  const filterParams = buildFilterParams({ source, model, device, profile });
  return fetchLocalJson(PATHS.usageMonthly, {
    ...(months ? { months: String(months) } : {}),
    ...(to ? { to } : {}),
    ...filterParams,
    ...tzParams,
  }, { accessToken });
}

export async function getUsageLimits(
  opts: { refresh?: boolean; devinEnabled?: boolean; hiddenProviders?: readonly string[] } = {},
) {
  const params: AnyRecord = opts?.refresh ? { refresh: "1" } : {};
  const options: AnyRecord = {};
  // Devin quota is opt-in: devin=1 is honored by the local API only together
  // with the loopback auth header, so the flag alone can never trigger a
  // credential read. Away from the local backend (e.g. the hosted site) there
  // is nothing to opt in to, so the flag is not sent at all.
  if (opts?.devinEnabled === true && isLocalhostHost()) {
    params.devin = "1";
  }
  // Provider visibility (issue 956): hidden providers are not fetched at all — no
  // upstream call, no credential read. Same loopback-auth requirement as the
  // devin opt-in, same off-host silence; an empty list sends nothing, which
  // keeps legacy clients (and the hosted site) on the fetch-everything path.
  const hiddenProviders = (opts?.hiddenProviders ?? []).filter(
    (id) => typeof id === "string" && id !== "",
  );
  if (hiddenProviders.length > 0 && isLocalhostHost()) {
    params.hidden = hiddenProviders.join(",");
  }
  // The configured private gateway is only available to authenticated local clients.
  if (isLocalhostHost()) {
    options.headers = {
      Accept: "application/json",
      ...(await getLocalApiAuthHeaders()),
    };
  }
  return fetchLocalJson(PATHS.usageLimits, params, options);
}

export type CustomCreditConfig = {
  gatewayBaseUrl: string;
  displayName?: string;
  hasApiKey: boolean;
  dailyCreditLimit: number | null;
  weeklyCreditLimit: number | null;
  monthlyCreditLimit: number | null;
};

export async function customCreditConfig(
  method: "GET" | "PUT" | "DELETE" = "GET",
  config?: Omit<CustomCreditConfig, "hasApiKey"> & { apiKey?: string },
): Promise<CustomCreditConfig> {
  if (!isLocalhostHost()) throw new Error("Custom credit settings require the local dashboard");
  const response = await fetch("/functions/tokentracker-custom-credits-config", {
    method,
    headers: { "Content-Type": "application/json", ...(await getLocalApiAuthHeaders()) },
    ...(config ? { body: JSON.stringify(config) } : {}),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Request failed with HTTP ${response.status}`);
  return response.json();
}

export type CursorConnection = {
  status: "disconnected" | "pending" | "connected" | "expired" | "failed" | "cancelled";
  attemptId?: string;
  authUrl?: string;
  expiresAt?: number | string;
};

export async function updateCursorConnection(
  action?: "start" | "poll" | "cancel" | "disconnect",
  attemptId?: string,
): Promise<CursorConnection> {
  if (!isLocalhostHost()) throw new Error("Cursor connections require the local dashboard");
  const response = await fetch("/functions/tokentracker-cursor-connection", {
    method: action ? "POST" : "GET",
    headers: { Accept: "application/json", "Content-Type": "application/json", ...(await getLocalApiAuthHeaders()) },
    ...(action ? { body: JSON.stringify({ action, attemptId }) } : {}),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Request failed with HTTP ${response.status}`);
  return response.json();
}

/**
 * Saves a provider API key in TokenTracker's own 0600 store (never the launch
 * environment). Only the local backend implements this endpoint; the key is
 * sent to the loopback server and is never logged or echoed back.
 */
export async function saveProviderApiKey(
  provider: "opencode-go" | "command-code" | "deepseek" | "openkodo",
  apiKey: string,
): Promise<{ ok: boolean; configured: boolean; source: string }> {
  const authHeaders = await getLocalApiAuthHeaders();
  const response = await fetch(`/functions/${PATHS.providerKey}`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...authHeaders,
    },
    body: JSON.stringify({ provider, apiKey }),
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`Request failed with HTTP ${response.status}`);
  }
  return response.json();
}

export async function getUsageHeatmap({
  weeks,
  to,
  weekStartsOn,
  source,
  model,
  device,
  profile,
  timeZone,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  if (isMockEnabled()) {
    return getMockUsageHeatmap({ weeks, to, weekStartsOn, seed: accessToken });
  }
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes });
  const filterParams = buildFilterParams({ source, model, device, profile });
  return fetchLocalJson(PATHS.usageHeatmap, {
    weeks: String(weeks),
    to,
    week_starts_on: weekStartsOn,
    ...filterParams,
    ...tzParams,
  }, { accessToken });
}

/** Cross-device heatmap with the same account-view authority as getUsageSummaryWithScope. */
export async function getUsageHeatmapWithScope({
  weeks,
  to,
  weekStartsOn,
  timeZone,
  tzOffsetMinutes,
}: AnyRecord = {}) {
  return fetchLocalJsonWithScope(PATHS.usageHeatmap, {
    weeks: String(weeks),
    to,
    week_starts_on: weekStartsOn,
    ...buildTimeZoneParams({ timeZone, tzOffsetMinutes }),
    account: "1",
  });
}

// ---------------------------------------------------------------------------
// Cloud (account-wide) fetchers. Hit InsForge directly at
// `${INSFORGE_BASE_URL}/functions/tokentracker-account-*` with the user's
// JWT in the Authorization header. The edge functions verify HS256 against
// JWT_SECRET, then aggregate across the user's active devices (dedup by
// (hour, source, model), drop revoked-device historical rows).
//
// Use the same response schema as the corresponding local /functions/* so
// hooks can swap fetchers based on `accountView` with no other transform.
// ---------------------------------------------------------------------------

const ACCOUNT_PATHS = {
  summary: "tokentracker-account-summary",
  daily: "tokentracker-account-daily",
  hourly: "tokentracker-account-hourly",
  monthly: "tokentracker-account-monthly",
  heatmap: "tokentracker-account-heatmap",
  modelBreakdown: "tokentracker-account-model-breakdown",
  devices: "tokentracker-account-devices",
  wrapped: "tokentracker-account-wrapped",
} as const;

async function fetchAccountFunction(
  slug: string,
  params: AnyRecord | undefined,
  auth: AuthTokenProvider,
) {
  const baseUrl = getInsforgeRemoteUrl();
  const anonKey = getInsforgeAnonKey();
  const assertInstance = () => {
    assertBackendInstance(baseUrl, anonKey);
  };
  const accessToken = typeof auth === "string" ? auth.trim() : await resolveAuthAccessToken(auth);
  assertInstance();
  if (!accessToken || !isValidJwtShape(accessToken)) {
    const err: any = new Error("Account view requires a signed-in user");
    err.status = 401;
    throw err;
  }
  if (!baseUrl) {
    const err: any = new Error("InsForge base URL not configured");
    err.status = 0;
    throw err;
  }
  const root = baseUrl.replace(/\/$/, "");
  const url = new URL(functionUrlFor(dataBaseUrlFor(root), slug));
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value != null && value !== "") url.searchParams.set(key, String(value));
    }
  }
  if (slug === ACCOUNT_PATHS.heatmap) url.searchParams.set("format", "compact");
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
  };
  if (anonKey) headers.apikey = anonKey;
  const result = await cachedAccountJsonGet(url, accessToken, async () => {
    assertInstance();
    const response = await fetchAccountResponse(url, headers);
    assertInstance();
    if (!response.ok) {
      const err: any = new Error(`Request failed with HTTP ${response.status}`);
      err.status = response.status;
      const denied = await response.json().catch(() => null);
      assertInstance();
      if (typeof denied?.code === "string") {
        err.code = denied.code;
        if (baseUrl === getInsforgeRemoteUrl())
          recordCloudPromptFailure(accountIdentity(accessToken), denied.code, denied.membership, slug, {
            machineCount: Number.isFinite(denied.machine_count) ? denied.machine_count : undefined,
          });
      }
      throw err;
    }
    const data = await response.json();
    assertInstance();
    if (baseUrl === getInsforgeRemoteUrl()) clearCloudPromptFailure(accountIdentity(accessToken), slug);
    return slug === ACCOUNT_PATHS.heatmap ? expandHeatmapCompact(data) : data;
  });
  assertInstance();
  return result;
}

export async function fetchCloudUsageWrapped({ year, tzOffsetMinutes, accessToken }: AnyRecord) {
  return fetchAccountFunction(
    ACCOUNT_PATHS.wrapped,
    { year, ...buildTimeZoneParams({ tzOffsetMinutes }) },
    accessToken,
  );
}

// Unlike the usage GETs, share status must reflect a revocation immediately.
export async function manageWrappedShare(
  auth: { userId: string; getAccessToken: () => Promise<string | null> },
  year: number,
  body?: { action: "publish"; snapshot: unknown } | { action: "revoke"; year: number },
) {
  const base = getInsforgeRemoteUrl();
  const key = getInsforgeAnonKey();
  if (dataBaseUrlFor(base) !== CLOUDFLARE_API_URL) throw new Error("unsupported_share_host");
  const token = await resolveAuthAccessToken(auth);
  assertBackendInstance(base, key);
  if (!token || !isValidJwtShape(token) || accountIdentity(token) !== auth.userId) {
    throw new Error("wrapped_account_changed");
  }
  const url = new URL(functionUrlFor(CLOUDFLARE_API_URL, "tokentracker-wrapped-share"));
  if (!body) url.searchParams.set("year", String(year));
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body),
    credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
  });
  assertBackendInstance(base, key);
  if (!response.ok) {
    throw Object.assign(new Error("wrapped_share_unavailable"), { status: response.status });
  }
  return response.json();
}

export async function fetchCloudUsageSummary({
  from,
  to,
  source,
  model,
  device,
  timeZone,
  tzOffsetMinutes,
  rolling = false,
  accessToken,
}: AnyRecord = {}) {
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes });
  const filterParams = buildFilterParams({ source, model, device });
  const rollingParams = rolling ? { rolling: "1" } : {};
  return fetchAccountFunction(
    ACCOUNT_PATHS.summary,
    { from, to, ...filterParams, ...tzParams, ...rollingParams },
    accessToken,
  );
}

export async function fetchCloudUsageDaily({
  from,
  to,
  source,
  model,
  device,
  timeZone,
  tzOffsetMinutes,
  includeSummary = false,
  accessToken,
}: AnyRecord = {}) {
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes });
  const filterParams = buildFilterParams({ source, model, device });
  return fetchAccountFunction(
    ACCOUNT_PATHS.daily,
    { from, to, ...filterParams, ...tzParams, ...(includeSummary ? { include_summary: "1" } : {}) },
    accessToken,
  );
}

export async function fetchCloudUsageHourly({
  day,
  source,
  model,
  device,
  timeZone,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes });
  const filterParams = buildFilterParams({ source, model, device });
  const params = day ? { day, ...filterParams, ...tzParams } : { ...filterParams, ...tzParams };
  return fetchAccountFunction(ACCOUNT_PATHS.hourly, params, accessToken);
}

export async function fetchCloudUsageMonthly({
  months,
  to,
  source,
  model,
  device,
  timeZone,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes });
  const filterParams = buildFilterParams({ source, model, device });
  return fetchAccountFunction(
    ACCOUNT_PATHS.monthly,
    {
      ...(months ? { months: String(months) } : {}),
      ...(to ? { to } : {}),
      ...filterParams,
      ...tzParams,
    },
    accessToken,
  );
}

export async function fetchCloudUsageHeatmap({
  weeks,
  to,
  weekStartsOn,
  source,
  model,
  device,
  timeZone,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes });
  const filterParams = buildFilterParams({ source, model, device });
  return fetchAccountFunction(
    ACCOUNT_PATHS.heatmap,
    {
      weeks: String(weeks),
      to,
      week_starts_on: weekStartsOn,
      ...filterParams,
      ...tzParams,
    },
    accessToken,
  );
}

export async function fetchCloudUsageModelBreakdown({
  from,
  to,
  source,
  device,
  timeZone,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes });
  const filterParams = buildFilterParams({ source, device });
  return fetchAccountFunction(
    ACCOUNT_PATHS.modelBreakdown,
    { from, to, ...filterParams, ...tzParams },
    accessToken,
  );
}

export async function fetchAccountDevices({
  from,
  to,
  timeZone,
  tzOffsetMinutes,
  accessToken,
}: AnyRecord = {}) {
  const tzParams = buildTimeZoneParams({ timeZone, tzOffsetMinutes });
  return fetchAccountFunction(ACCOUNT_PATHS.devices, { from, to, ...tzParams }, accessToken);
}

// Rename one of the signed-in account's own devices. The edge function verifies
// the JWT and scopes the UPDATE to (id, user_id), so a user can only rename a
// device they own; a name colliding with another active device → HTTP 409.
export async function renameAccountDevice({ deviceId, name, accessToken }: AnyRecord = {}) {
  // Guard up front so a signed-out caller gets a clear 401 rather than the
  // gateway's opaque error; the POST itself reuses the shared edge helper
  // (base URL, headers, anon key, JWT attach, HTTP error mapping).
  if (!accessToken || !isValidJwtShape(accessToken)) {
    const err: any = new Error("Account view requires a signed-in user");
    err.status = 401;
    throw err;
  }
  const result = await fetchInsforgeFunction("tokentracker-device-rename", {
    accessToken,
    method: "POST",
    body: { device_id: deviceId, device_name: name },
  });
  // Account GETs are cached briefly to collapse dashboard fan-out. A rename
  // changes the device list immediately, so the caller's follow-up refresh
  // must not be satisfied by the pre-mutation snapshot.
  invalidateAccountResponseCache();
  return result;
}
