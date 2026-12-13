import { useEffect, useState } from "react";
import { getLeaderboard, getCommunityModels } from "../lib/api";

const FETCH_TIMEOUT_MS = 6000;
const MODEL_FETCH_TIMEOUT_MS = 2500;
// Totals come from the aggregate and the board metadata. Only the landing
// page renders individual entries, and it needs just the first three.
const PODIUM_SIZE = 3;

function withTimeout(promise, ms) {
  let timeoutId;
  const timeout = new Promise((_resolve, reject) => {
    timeoutId = setTimeout(() => reject(new Error("landing stats timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId != null) clearTimeout(timeoutId);
  });
}

// Share aggregate data across routes. Only share a podium request while it
// is running, since a user can choose to hide their identity at any time.
const CACHE_TTL_MS = 5 * 60_000;
const PERSISTED_MAX_AGE_MS = 24 * 60 * 60_000;
export const COMMUNITY_STATS_STORAGE_KEY = "tokentracker:community-stats:v2";
const COMMUNITY_AGGREGATE_FIELDS = [
  "topModels",
  "providers",
  "dailyGrowth",
  "tokenMix",
  "userDistribution",
  "platforms",
];
const COMMUNITY_RESPONSE_FIELDS = [
  "top_models",
  "providers",
  "daily_growth",
  "token_mix",
  "user_distribution",
  "platforms",
];
let cachedFetch = null;
let pendingPodium = null;

function normalizeCachedData(value) {
  const tokenFloor = Number(value?.tokenFloor) || 0;
  const totalEntries = Number(value?.totalEntries) || 0;
  const hasAggregateFields = COMMUNITY_AGGREGATE_FIELDS.every((key) => Array.isArray(value?.[key]));
  if (!(tokenFloor > 0) || !(totalEntries > 0) || !hasAggregateFields
    || typeof value?.generatedAt !== "string" || !value.generatedAt) return null;
  return {
    tokenFloor,
    totalEntries,
    top: [],
    topModels: Array.isArray(value?.topModels) ? value.topModels : [],
    providers: Array.isArray(value?.providers) ? value.providers : [],
    dailyGrowth: Array.isArray(value?.dailyGrowth) ? value.dailyGrowth : [],
    tokenMix: Array.isArray(value?.tokenMix) ? value.tokenMix : [],
    userDistribution: Array.isArray(value?.userDistribution) ? value.userDistribution : [],
    platforms: Array.isArray(value?.platforms) ? value.platforms : [],
    activeDevelopersTotal: Number(value?.activeDevelopersTotal) || 0,
    activeDevelopers30d: Number(value?.activeDevelopers30d) || 0,
    tokens30d: Number(value?.tokens30d) || 0,
    tokenGrowthPct: value?.tokenGrowthPct != null
      && Number.isFinite(Number(value.tokenGrowthPct))
      ? Number(value.tokenGrowthPct)
      : null,
    developerGrowthPct: value?.developerGrowthPct != null
      && Number.isFinite(Number(value.developerGrowthPct))
      ? Number(value.developerGrowthPct)
      : null,
    generatedAt: typeof value?.generatedAt === "string" ? value.generatedAt : null,
  };
}

function readPersistentCache() {
  if (typeof window === "undefined" || !window.localStorage) return null;
  try {
    const parsed = JSON.parse(window.localStorage.getItem(COMMUNITY_STATS_STORAGE_KEY) || "null");
    const cachedAt = Number(parsed?.cachedAt) || 0;
    const data = normalizeCachedData(parsed?.data);
    const age = Date.now() - cachedAt;
    if (!data || age < 0 || age > PERSISTED_MAX_AGE_MS) return null;
    return { data, isFresh: age < CACHE_TTL_MS };
  } catch {
    return null;
  }
}

function writePersistentCache(data) {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(COMMUNITY_STATS_STORAGE_KEY, JSON.stringify({
      cachedAt: Date.now(),
      data: { ...data, top: [] },
    }));
  } catch {
    // Storage can be unavailable in private mode or at quota; memory state is
    // still enough for the current page.
  }
}

function fetchPodium() {
  if (pendingPodium) return pendingPodium;
  const request = withTimeout(
    getLeaderboard({ period: "total", limit: PODIUM_SIZE, offset: 0 }),
    FETCH_TIMEOUT_MS,
  ).finally(() => {
    if (pendingPodium === request) pendingPodium = null;
  });
  pendingPodium = request;
  return request;
}

function fetchCommunityData() {
  if (cachedFetch && Date.now() - cachedFetch.at < CACHE_TTL_MS) return cachedFetch.promise;
  const promise = withTimeout(getCommunityModels(), MODEL_FETCH_TIMEOUT_MS).catch(() => null);
  cachedFetch = { at: Date.now(), promise };
  promise.then(data => {
    if (!data && cachedFetch?.promise === promise) cachedFetch = null;
  });
  return promise;
}

export function resetCommunityStatsCacheForTests() {
  cachedFetch = null;
  pendingPodium = null;
}

/**
 * Reuse the unfiltered lifetime board's count when available. Other
 * contexts get it from the public podium. The community endpoint alone
 * supplies the authoritative usage and model aggregates.
 * Never throws: cached data stays visible through transient failures; only an
 * uncached leaderboard failure becomes "error" and falls back to static copy.
 */
export function useCommunityStats({ enabled = true, boardCount = null, includeTop = false } = {}) {
  const [persistentCache] = useState(() => readPersistentCache());
  const [state, setState] = useState(() => persistentCache
    ? { status: "ready", ...persistentCache.data }
    : {
        status: "loading",
        tokenFloor: null,
        totalEntries: null,
        top: [],
      });

  useEffect(() => {
    if (!enabled) return undefined;
    if (persistentCache?.isFresh && !includeTop) return undefined;
    let cancelled = false;
    let idleId = null;
    let timerId = null;

    const run = async () => {
      try {
        const reuseBoard = !includeTop && Number.isSafeInteger(boardCount) && boardCount > 0;
        const [data, modelsData] = await Promise.all([
          reuseBoard ? null : fetchPodium(),
          persistentCache?.isFresh ? null : fetchCommunityData(),
        ]);
        if (cancelled) return;
        const entries = Array.isArray(data?.entries) ? data.entries : [];
        const top = includeTop ? entries.slice(0, PODIUM_SIZE) : [];
        const totalEntries = reuseBoard ? boardCount : Number(data?.total_entries) || entries.length;
        const communityTotalTokens = Number(modelsData?.total_tokens) || 0;
        const hasAggregateData = communityTotalTokens > 0
          && COMMUNITY_RESPONSE_FIELDS.every((key) => Array.isArray(modelsData?.[key]));
        if ((!reuseBoard && !entries.length) || !hasAggregateData) {
          if (!persistentCache?.isFresh && !hasAggregateData) cachedFetch = null;
          setState((prev) => prev.status === "ready"
            ? {
                ...prev,
                totalEntries: totalEntries || prev.totalEntries,
                top,
              }
            : { ...prev, status: "error" });
          return;
        }

        const tokenFloor = communityTotalTokens;

        // Real model-level breakdown from the dedicated endpoint
        const topModels = Array.isArray(modelsData?.top_models)
          ? modelsData.top_models
          : (persistentCache?.data?.topModels || []);

        const readyData = {
          tokenFloor,
          totalEntries,
          top,
          topModels,
          providers: Array.isArray(modelsData?.providers) ? modelsData.providers : [],
          dailyGrowth: Array.isArray(modelsData?.daily_growth) ? modelsData.daily_growth : [],
          tokenMix: Array.isArray(modelsData?.token_mix) ? modelsData.token_mix : [],
          userDistribution: Array.isArray(modelsData?.user_distribution)
            ? modelsData.user_distribution
            : [],
          platforms: Array.isArray(modelsData?.platforms) ? modelsData.platforms : [],
          activeDevelopersTotal: Number(modelsData?.active_developers_total) || 0,
          activeDevelopers30d: Number(modelsData?.active_developers_30d) || 0,
          tokens30d: Number(modelsData?.tokens_30d) || 0,
          tokenGrowthPct: modelsData?.token_growth_pct == null
            ? null
            : Number(modelsData.token_growth_pct),
          developerGrowthPct: modelsData?.developer_growth_pct == null
            ? null
            : Number(modelsData.developer_growth_pct),
          generatedAt: typeof modelsData?.generated_at === "string"
            ? modelsData.generated_at
            : null,
        };
        setState({ status: "ready", ...readyData });
        // Do not make an old authoritative total look fresh when only the
        // lightweight leaderboard request recovered. Keeping the old storage
        // timestamp makes the next mount retry model revalidation.
        writePersistentCache(readyData);
      } catch (_e) {
        // Keep the last successful snapshot visible during transient backend
        // failures. Only first-time visitors with no cache fall back to copy.
        if (!cancelled) {
          setState((prev) => prev.status === "ready"
            ? prev
            : { ...prev, status: "error" });
        }
      }
    };

    // Idle-time so the fetch never competes with first paint / LCP.
    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      idleId = window.requestIdleCallback(run, { timeout: 1500 });
    } else {
      timerId = setTimeout(run, 400);
    }

    return () => {
      cancelled = true;
      if (idleId != null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
      if (timerId != null) clearTimeout(timerId);
    };
  }, [enabled, persistentCache, boardCount, includeTop]);

  return !includeTop && state.status === "ready" && Number.isSafeInteger(boardCount) && boardCount > 0
    ? { ...state, totalEntries: boardCount }
    : state;
}
