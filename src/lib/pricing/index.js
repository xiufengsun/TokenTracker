const { normalizeCostCoverage } = require("../cost-provenance");
const { hasUnknownBackendCost, isKnownArkaBackend, routedBackendParts, TOKEN_FIELDS } = require("../claude-backend");
// Public pricing API. Replaces the hard-coded MODEL_PRICING table that used
// to live in src/lib/local-api.js. Keeps the same synchronous shape so all
// existing callers (computeRowCost, /functions/* handlers, tests) work
// unchanged after `await ensurePricingLoaded()` is awaited once at startup.

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const curatedOverrides = require("./curated-overrides.json");
const {
  lookupPricing,
  buildLitellmPerMillionMap,
  normalizeAntigravityModel,
  normalizeCursorModel,
  normalizeZedModel,
  normalizeClaudeModel,
} = require("./matcher");

const SOURCE_MODEL_NORMALIZERS = {
  antigravity: normalizeAntigravityModel,
  cursor: normalizeCursorModel,
  zed: normalizeZedModel,
  claude: normalizeClaudeModel,
  "pi-anthropic": normalizeClaudeModel,
  "prime-agent-anthropic": normalizeClaudeModel,
};
const { loadLitellmData } = require("./litellm-fetcher");

const ZERO_PRICING = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
const PI_SUBSCRIPTION_SOURCES = new Set([
  "pi-github-copilot",
  "pi-copilot",
  "prime-agent-github-copilot",
  "prime-agent-copilot",
]);
// LM Studio's server logs describe inference served by the local developer
// server (including LM Link). Secure Cloud usage has a separate billing path
// and is not present in these logs.
const LOCAL_INFERENCE_SOURCES = new Set(["lmstudio"]);
// OpenAI long-context pricing depends on a single request's raw input,
// including cached tokens, never a session/day aggregate. Astra supports
// a larger context window; only observed request subsets receive the premium.
const OPENAI_LONG_CONTEXT_INPUT_THRESHOLD = 272_000;
const SOURCES_WITH_AUTHORITATIVE_COST = new Set(["grok", "cline"]);
const SEED_SNAPSHOT_PATH = path.resolve(__dirname, "seed-snapshot.json");
const DEEPSEEK_TIME_PRICED_MODELS = [
  "deepseek-v4-flash",
  "deepseek-v4.1-flash",
  "deepseek-flash",
  "deepseek-v4-pro",
];
// Sync seed load. Done at require-time so callers that haven't awaited
// ensurePricingLoaded() (e.g. tests, vite mock startup, edge functions) still
// get LiteLLM-backed pricing instead of all-zero. ensurePricingLoaded() will
// later upgrade this to fresh disk cache or upstream data.
function loadSeedSync() {
  try {
    const raw = fs.readFileSync(SEED_SNAPSHOT_PATH, "utf8");
    const parsed = JSON.parse(raw);
    delete parsed._meta;
    return parsed;
  } catch (e) {
    return {};
  }
}

const seedRaw = loadSeedSync();

const MAX_POSITIVE_CACHE_ENTRIES = 4096;
// Undated UI/response caches must expire when a scheduled rate becomes current.
const PRICE_CHANGE_TIMES = [...new Set(Object.values(curatedOverrides.exact)
  .map((value) => Date.parse(value.price_change?.at)).filter(Number.isFinite))];
const currentPricePeriod = () => PRICE_CHANGE_TIMES.filter((at) => Date.now() >= at).length;

const state = {
  loaded: false,
  generation: 0,
  loadingPromise: null,
  revision: 0,
  pricePeriod: currentPricePeriod(),
  litellmRawMap: seedRaw, // raw per-token; field shape from LiteLLM JSON
  litellmPerMillionMap: buildLitellmPerMillionMap(seedRaw), // USD/MTok
  source: Object.keys(seedRaw).length ? "seed-snapshot:sync" : null,
  // negativeCache prevents re-walking the LiteLLM map for models we've already
  // determined are unknown; positiveCache avoids repeating normalizers, regexes,
  // and 2.5k-key scans for known models on every queue row. Both clear on reload.
  negativeCache: new Set(),
  positiveCache: new Map(),
  refreshPromise: null,
  refreshOptions: null,
  lastRefreshAttempt: 0,
  fetchedAt: null,
  refreshFailed: false,
};

function defaultCachePath() {
  return path.join(os.homedir(), ".tokentracker", "cache", "pricing.json");
}

async function ensurePricingLoaded(opts = {}) {
  if (state.loaded) return state;
  if (state.loadingPromise) return state.loadingPromise;

  state.loadingPromise = (async () => {
    try {
      const cachePath = opts.cachePath || defaultCachePath();
      const { data, source } = await loadLitellmData({ ...opts, cachePath });
      state.litellmRawMap = data || {};
      state.litellmPerMillionMap = buildLitellmPerMillionMap(state.litellmRawMap);
      state.source = source;
      state.refreshOptions = { ...opts, cachePath };
      state.fetchedAt = source === "upstream" ? new Date().toISOString() : null;
      state.loaded = true;
      state.revision += 1;
      state.negativeCache.clear();
      state.positiveCache.clear();
      return state;
    } finally {
      state.loadingPromise = null;
    }
  })();

  return state.loadingPromise;
}

// Misses never block a synchronous calculation. Only initialized server processes
// refresh automatically; a module import (tests, offline tools) does not fetch.
function refreshPricing(opts = {}) {
  if (state.refreshPromise) return state.refreshPromise;
  const now = opts.now ?? Date.now();
  if (state.lastRefreshAttempt && now - state.lastRefreshAttempt < 60_000) return Promise.resolve(false);
  state.lastRefreshAttempt = now;
  const generation = state.generation;
  const options = { ...(state.refreshOptions || {}), ...opts };
  state.refreshPromise = (async () => {
    try {
      const result = await loadLitellmData({ ...options, cachePath: options.cachePath || defaultCachePath(), ttlMs: 0 });
      if (generation !== state.generation) return false;
      if (result.source !== "upstream") { state.refreshFailed = true; return false; }
      const map = buildLitellmPerMillionMap(result.data);
      if (!Object.keys(map).length) { state.refreshFailed = true; return false; }
      state.litellmRawMap = result.data;
      state.litellmPerMillionMap = map;
      state.source = result.source;
      state.fetchedAt = new Date().toISOString();
      state.refreshFailed = false;
      state.revision += 1;
      state.negativeCache.clear();
      state.positiveCache.clear();
      return true;
    } catch (_) { if (generation === state.generation) state.refreshFailed = true; return false; }
    finally { if (generation === state.generation) state.refreshPromise = null; }
  })();
  return state.refreshPromise;
}

function getPricingHealth() {
  return { source: state.source, revision: getPricingRevision(), fetched_at: state.fetchedAt,
    refreshing: !!state.refreshPromise, status: state.refreshFailed || (state.fetchedAt && Date.now() - Date.parse(state.fetchedAt) > 24 * 60 * 60_000) ? "stale" : state.fetchedAt ? "fresh" : "cached",
    known_models: Object.keys(state.litellmPerMillionMap).length };
}

// For tests: drop loaded state so a fresh call can re-load. Seeds with the
// bundled snapshot so getModelPricing() still works without ensurePricingLoaded.
function resetPricingForTests() {
  state.generation += 1;
  state.loaded = false;
  state.refreshOptions = null;
  state.lastRefreshAttempt = 0;
  state.refreshFailed = false;
  state.fetchedAt = null;
  state.refreshPromise = null;
  state.loadingPromise = null;
  state.litellmRawMap = seedRaw;
  state.litellmPerMillionMap = buildLitellmPerMillionMap(seedRaw);
  state.source = Object.keys(seedRaw).length ? "seed-snapshot:sync" : null;
  state.revision += 1;
  state.negativeCache.clear();
  state.positiveCache.clear();
}

function getPricingRevision() {
  const period = currentPricePeriod();
  if (period !== state.pricePeriod) {
    state.pricePeriod = period;
    state.revision += 1;
  }
  return state.revision;
}

function resolveLookupSource(opts) {
  if (typeof opts === "string") return opts.toLowerCase();
  if (opts && typeof opts.source === "string") return opts.source.toLowerCase();
  return null;
}

// Pricing-only identity: generic matcher fallbacks for other tiers and custom
// models must not inherit Sol's December schedule or long-context premium.
function decemberModelName(model) {
  const segments = String(model || "").toLowerCase().trim().split("/");
  return segments[segments.length - 1].trim()
    .replace(/\(\s*(thinking|minimal|low|medium|high|xhigh|max)\s*\)/g, " $1")
    .replace(/[\s_()]+/g, "-");
}
const STANDARD_SOL_ALIAS = /^(?:cursor-|gemini-)?gpt-5[.-]6(?:-?sol(?:thinking|minimal|low|medium|high|xhigh|max)?)?(?:-\d{4}-\d{2}-\d{2}|-\d{8})?(?:-(?:thinking|minimal|low|medium|high|xhigh|max))*$/;
function isDecemberDeliveryTier(model) {
  return /(?:^|[^a-z0-9])(?:batch|flex|priority)(?:$|[^a-z0-9])/i.test(String(model || ""));
}
function isDecemberExemptRoute(model) {
  const raw = String(model || "").toLowerCase().trim();
  const segments = raw.split("/");
  const name = segments.pop();
  return isDecemberDeliveryTier(raw) ||
    /(?:^|[^a-z0-9])(?:local|unpriced|custom|reseller|free|ollama|mlx|lmstudio)(?:$|[^a-z0-9])/.test(segments.join("/")) ||
    /(?:^|[^a-z0-9])free(?:$|[^a-z0-9])/.test(name) ||
    /(?:^|[^a-z0-9])cline-(?:free|pass)(?:$|[^a-z0-9])/.test(raw);
}
// Reuse the same source normalizers as lookupPricing (Antigravity, Cursor,
// Zed, etc.), checking the raw ID first because normalizers remove decorations.
function decemberModelNames(model, source) {
  const names = [decemberModelName(model)];
  const normalize = typeof source === "string" && Object.hasOwn(SOURCE_MODEL_NORMALIZERS, source.toLowerCase())
    ? SOURCE_MODEL_NORMALIZERS[source.toLowerCase()] : null;
  if (normalize && typeof model === "string" && !isDecemberExemptRoute(model)) {
    const normalized = decemberModelName(normalize(model));
    if (!names.includes(normalized)) names.push(normalized);
  }
  return names;
}
function pricingCacheIdentity(cacheKey) {
  const key = String(cacheKey);
  const separator = key.indexOf("\0");
  return {
    source: separator >= 0 ? key.slice(0, separator) : null,
    model: key.slice(separator + 1),
  };
}
function isStandardSolAlias(model, source = null) {
  if (isDecemberDeliveryTier(model)) return false;
  return decemberModelNames(model, source).some((name) => STANDARD_SOL_ALIAS.test(name));
}

// LiteLLM provider matches can precede curated scheduled aliases.
// Apply the published schedule to catalog entries mirroring official rates.
function withCatalogPriceSchedule(cacheKey, result) {
  if (!result.hit || !String(result.source || "").startsWith("litellm:") || !result.value) return result;
  const key = String(cacheKey);
  const model = key.slice(key.indexOf("\0") + 1).toLowerCase().trim();
  // December 2026 promotion boundary: only standard catalog entries that
  // mirror either published rate set inherit the usage-time schedule.
  const identity = pricingCacheIdentity(cacheKey);
  const decemberNames = decemberModelNames(model, identity.source);
  const solCatalog = isStandardSolAlias(model, identity.source);
  let geminiFamily = null;
  for (const decemberName of decemberNames) {
    const geminiCatalog = decemberName.match(/^gemini-4[.-](carbon|argon)(?:-(?:control|tiered)(?:-(?:minimal|low|medium|high|xhigh))?|-(?:minimal|low|medium|high|xhigh)(?:-(?:control|tiered))?)?$/);
    if (geminiCatalog) geminiFamily = geminiCatalog[1];
    else if (decemberName.includes("gemini-4-argon") || decemberName.includes("gemini-4.argon")) geminiFamily = "argon";
    if (geminiFamily) break;
  }
  const decemberKey = solCatalog ? "gpt-5.6-sol" : geminiFamily ? "gemini-4-" + geminiFamily : null;
  if (decemberKey) {
    if (isDecemberExemptRoute(model)) return result;
    const base = curatedOverrides.exact[decemberKey];
    const value = result.value;
    const tokenRates = ["input", "output", "cache_read", "cache_write"];
    const mirrors = (rate) => value.input === rate.input && value.output === rate.output &&
      ["cache_read", "cache_write"].every((field) => value[field] == null || value[field] === rate[field]);
    if (!base?.price_change || ![base, base.price_change].some(mirrors)) return result;
    return { ...result, value: {
      ...value,
      ...Object.fromEntries(tokenRates.map((field) => [field, base[field]])),
      price_change: base.price_change,
    } };
  }
  // Only catalog entries mirroring Hy4's published rates inherit its schedule.
  // Exact reseller/custom prices (including zero) remain authoritative.
  if (/(?:^|\/)hy4(?:-agent)?$/.test(model) &&
      !/(?:^|\/)(?:local|unpriced|custom|cline-free|cline-pass|free)\//.test(model) &&
      !model.includes("cline-free/") && !model.includes("cline-pass/") &&
      !/(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/.test(model)) {
    const base = curatedOverrides.exact.hy4;
    const value = result.value;
    const mirrors = (rate) => ["input", "output", "cache_read", "cache_write"]
      .every((key) => value[key] == null || value[key] === rate[key]);
    const preciseList = { input: 6 / 7.2, output: 18 / 7.2, cache_read: 0.3 / 7.2, cache_write: 6 / 7.2 };
    const preciseDiscount = { input: 3 / 7.2, output: 9 / 7.2, cache_read: 0.15 / 7.2, cache_write: 3 / 7.2 };
    // LiteLLM catalog conversion rounds each rate to ten decimal places.
    const roundCatalog = (rate) => Object.fromEntries(
      ["input", "output", "cache_read", "cache_write"].map((key) => [key, Math.round(rate[key] * 1e10) / 1e10]));
    // Upstream LiteLLM publishes rounded USD conversions of the official rates.
    const upstreamList = { input: 0.834, output: 2.501, cache_read: 0.042, cache_write: 0.834 };
    const upstreamDiscount = { input: 0.417, output: 1.2505, cache_read: 0.021, cache_write: 0.417 };
    if (!value.input || !value.output ||
        ![base, base.price_change, preciseList, preciseDiscount, roundCatalog(preciseList), roundCatalog(preciseDiscount), upstreamList, upstreamDiscount].some(mirrors)) return result;
    return { ...result, value: { ...value, input: base.input, output: base.output,
      cache_read: base.cache_read, cache_write: base.cache_write, price_change: base.price_change } };
  }
  const match = model.match(/(?:^|[^a-z0-9])(gemini-3[.-]([678])-flash)(.*)$/);
  if (!match) return result;
  const suffix = match[3].replace(/[\s()]+/g, "-").replace(/-+/g, "-").replace(/-$/, "");
  if (!/^(?:-(?:control|tiered)(?:-(?:thinking|minimal|low|medium|high|xhigh|fast))*|(?:-(?:thinking|minimal|low|medium|high|xhigh|fast))+(?:-(?:control|tiered))?)?$/.test(suffix)) return result;
  if (/(?:^|[\/:-])(?:free|batch|flex)(?:[\/:-]|$)/.test(model) || /^(?:local|unpriced)\//.test(model)) return result;
  const base = curatedOverrides.exact["gemini-3." + match[2] + "-flash"];
  if (!base?.price_change) return result;
  const value = result.value;
  const mirrors = (rate) => value.input === rate.input && value.output === rate.output
    && (value.cache_read == null || value.cache_read === rate.cache_read);
  const prefix = model.slice(0, model.lastIndexOf(match[1]));
  const google = /^(?:(?:openrouter|litellm)[\/-])?(?:google|gemini|vertex_ai|vertex-ai)[\/-]$/.test(prefix);
  // Preserve free routes and distinct reseller prices. Some resellers already
  // publish a higher rate; once Google's catalog also moves to the new rate,
  // mirrored reseller entries follow the same usage-time schedule.
  const catalog = state.litellmPerMillionMap;
  const modelKey = "gemini-3." + match[2] + "-flash";
  const googleCatalog = catalog["gemini/" + modelKey] || catalog[modelKey];
  const catalogRolledOver = googleCatalog && googleCatalog.input === base.price_change.input
    && googleCatalog.output === base.price_change.output;
  if (!mirrors(base) && !((google || catalogRolledOver) && mirrors(base.price_change))) return result;
  const valueWithSchedule = {
    ...value,
    input: base.input,
    output: base.output,
    price_change: base.price_change,
  };
  if (value.cache_read != null) valueWithSchedule.cache_read = base.cache_read;
  return { ...result, value: valueWithSchedule };
}

function withoutUnrelatedDecemberSchedule(cacheKey, result) {
  if (!result.value?.price_change) return result;
  for (const name of ["gpt-5.6-sol", "gemini-4-carbon", "gemini-4-argon"]) {
    const base = curatedOverrides.exact[name];
    if (!base?.price_change || result.value.price_change !== base.price_change) continue;
    const { source, model } = pricingCacheIdentity(cacheKey);
    if (!isDecemberExemptRoute(model) && (name !== "gpt-5.6-sol" || isStandardSolAlias(model, source))) return result;
    const { price_change, ...value } = result.value;
    return { ...result, value };
  }
  return result;
}

function cachePositiveLookup(cacheKey, lookupResult) {
  const result = withoutUnrelatedDecemberSchedule(cacheKey, withCatalogPriceSchedule(cacheKey, lookupResult));
  const priceChangeAtMs = Date.parse(result.value?.price_change?.at);
  const promotionEndsAtMs = result.value?.ultrafast_promotion_ends_at
    ? Date.parse(result.value.ultrafast_promotion_ends_at)
    : NaN;
  const entry = {
    hit: true,
    source: result.source,
    value: result.value,
    promotionEndsAtMs,
    priceChangeAtMs,
  };
  if (state.positiveCache.has(cacheKey)) {
    state.positiveCache.delete(cacheKey);
  } else if (state.positiveCache.size >= MAX_POSITIVE_CACHE_ENTRIES) {
    state.positiveCache.delete(state.positiveCache.keys().next().value);
  }
  state.positiveCache.set(cacheKey, entry);
  return entry;
}

function getModelPricing(model, opts = {}) {
  if (!model) return ZERO_PRICING;
  const lookupSource = resolveLookupSource(opts);
  const cacheKey = lookupSource ? `${lookupSource}\0${model}` : model;
  if (state.negativeCache.has(cacheKey)) {
    if (state.refreshOptions) void refreshPricing();
    return ZERO_PRICING;
  }

  let cached = state.positiveCache.get(cacheKey);
  if (!cached) {
    const result = lookupPricing(model, {
      curated: curatedOverrides,
      litellm: state.litellmPerMillionMap,
      source: lookupSource,
    });
    if (!result.hit) {
      state.negativeCache.add(cacheKey);
      if (state.refreshOptions) void refreshPricing();
      return ZERO_PRICING;
    }
    cached = cachePositiveLookup(cacheKey, result);
  }

  // Cache the matched schedule, never the rate selected for one usage date.
  const { price_change, ...value } = cached.value;
  if (price_change || Number.isFinite(cached.promotionEndsAtMs)) {
    const at = typeof opts === "object" && opts !== null ? opts.at : undefined;
    const parsed = at == null ? NaN : Date.parse(at);
    const timestamp = Number.isFinite(parsed) ? parsed : Date.now();
    if (price_change && timestamp >= cached.priceChangeAtMs) {
      value.input = price_change.input;
      value.output = price_change.output;
      value.cache_read = price_change.cache_read;
      if (price_change.cache_write != null) value.cache_write = price_change.cache_write;
    }
    // Price the recorded bucket across the GPT-6.2 launch promotion too.
    if (timestamp >= cached.promotionEndsAtMs) {
      value.ultrafast_multiplier = value.ultrafast_regular_multiplier;
    }
  }
  return value;
}

// Callers hit this once per queue row, and a miss walks the whole LiteLLM map,
// so results are memoized per pricing revision. Copies go out so a caller that
// mutates its object cannot poison the cache.
const pricingInfoCache = { revision: -1, entries: new Map() };

// Preserve matcher provenance: a known zero rate is free, a missing model is
// unpriced. Both return zero dollars, but they mean different things in the UI.
function getModelPricingInfo(model, opts = {}) {
  if (hasUnknownBackendCost(typeof opts === "object" && opts ? { ...opts, model } : opts)) return { status: "unpriced", source: null, ...ZERO_PRICING };
  const source = typeof opts === "string" ? opts : opts.source;
  const sourceKey = typeof source === "string" ? source.toLowerCase() : null;
  const revision = getPricingRevision();
  if (pricingInfoCache.revision !== revision) {
    pricingInfoCache.revision = revision;
    pricingInfoCache.entries.clear();
  }
  const cacheKey = `${sourceKey || ""}\0${model || ""}`;
  let cachedInfo = pricingInfoCache.entries.get(cacheKey);
  if (!cachedInfo) {
    const info = computeModelPricingInfo(model, opts, sourceKey);
    const positiveKey = sourceKey ? `${sourceKey}\0${model}` : model;
    cachedInfo = { info, timePriced: !!state.positiveCache.get(positiveKey)?.value.price_change };
    pricingInfoCache.entries.set(cacheKey, cachedInfo);
  }
  const { info, timePriced } = cachedInfo;
  if (info.status === "unpriced" && state.refreshOptions) void refreshPricing();
  // Re-select scheduled token rates on every dated lookup, including a return
  // to older usage after a newer row. Preserve free/unpriced source overrides.
  if (info.status === "priced" && timePriced) {
    const rates = getModelPricing(model, opts);
    return { ...info, input: Number(rates.input) || 0, output: Number(rates.output) || 0, cache_read: Number(rates.cache_read) || 0, cache_write: Number(rates.cache_write) || 0 };
  }
  // The info cache must not freeze a time-limited speed promotion.
  const rates = info.ultrafast_multiplier == null ? null : getModelPricing(model, opts);
  return { ...info, ...(rates ? { ultrafast_multiplier: rates.ultrafast_multiplier } : null) };
}

function computeModelPricingInfo(model, opts, sourceKey) {
  if (sourceKey === "cursor" && /^grok-bot-(default|automation|cua)$/i.test(String(model).trim())) {
    return { status: "unpriced", source: "cursor_subscription", ...ZERO_PRICING };
  }
  if (LOCAL_INFERENCE_SOURCES.has(sourceKey) || PI_SUBSCRIPTION_SOURCES.has(sourceKey)) {
    return { status: "free", source: LOCAL_INFERENCE_SOURCES.has(sourceKey) ? "local_inference" : "subscription", ...ZERO_PRICING };
  }
  const positiveKey = model ? (sourceKey ? `${sourceKey}\0${model}` : model) : "";
  let result = positiveKey ? state.positiveCache.get(positiveKey) : null;
  if (!result) {
    result = lookupPricing(model, {
      curated: curatedOverrides,
      litellm: state.litellmPerMillionMap,
      source: sourceKey,
    });
    if (result.hit && positiveKey) {
      cachePositiveLookup(positiveKey, result);
    }
  }
  const rates = getModelPricing(model, opts);
  return {
    status: !result.hit ? "unpriced" : [rates.input, rates.output, rates.cache_read, rates.cache_write]
      .some((value) => Number(value) > 0) ? "priced" : "free",
    source: result.hit || result.source === "ambiguous" ? result.source : null,
    input: Number(rates.input) || 0,
    output: Number(rates.output) || 0,
    cache_read: Number(rates.cache_read) || 0,
    cache_write: Number(rates.cache_write) || 0,
    // Speed-tier multipliers so the dashboard can label Fast/Ultrafast
    // sub-rows with the actual premium instead of hardcoding 2x/6x (issue 886).
    // Mirrored from the raw entry only when it publishes them — the info
    // object must keep matching getModelPricing key-for-key
    // (session-performance.test.js pins that contract).
    ...(Number.isFinite(Number(rates.priority_multiplier))
      ? { priority_multiplier: Number(rates.priority_multiplier) }
      : null),
    ...(Number.isFinite(Number(rates.ultrafast_multiplier))
      ? { ultrafast_multiplier: Number(rates.ultrafast_multiplier) }
      : null),
  };
}

function isDeepSeekTimePricedModel(model) {
  const lower = String(model || "").toLowerCase();
  return DEEPSEEK_TIME_PRICED_MODELS.some((name) => lower.includes(name));
}

// From 00:00 Beijing time on 2026-08-23 — this instant — DeepSeek bills whole
// Beijing weekends off-peak, peak hours included.
// https://api-docs.deepseek.com/quick_start/pricing/
const DEEPSEEK_WEEKEND_OFF_PEAK_FROM_MS = Date.UTC(2026, 7, 22, 16, 0, 0);

// The weekend is bounded in Beijing time, so it runs 16:00Z Friday to 16:00Z
// Sunday. Shifting the instant by +08:00 before reading the weekday is what puts
// both of those edges in the right place; getUTCDay() on the raw instant marks a
// different 48 hours. China has had no daylight saving since 1991, so the fixed
// offset is exact.
function isBeijingWeekendOffPeak(timestamp) {
  if (timestamp < DEEPSEEK_WEEKEND_OFF_PEAK_FROM_MS) return false;
  const beijingDay = new Date(timestamp + 8 * 60 * 60 * 1000).getUTCDay();
  return beijingDay === 0 || beijingDay === 6;
}

function isDeepSeekOffPeak(row) {
  if (row?.pricing_tier === "off_peak") return true;
  if (row?.pricing_tier === "peak") return false;
  const timestamp = Date.parse(String(row?.hour_start || ""));
  if (!Number.isFinite(timestamp)) return false;
  if (isBeijingWeekendOffPeak(timestamp)) return true;
  const hour = new Date(timestamp).getUTCHours();
  return !((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

function getRowPricing(row) {
  const pricing = getModelPricing(row?.model, { source: row?.source, at: row?.hour_start || row?.timestamp });
  // AStudio uses iFlytek MaaS fixed prices and does not inherit DeepSeek public API
  // time-based discounts.
  if (String(row?.source || "").toLowerCase() === "acode") return pricing;
  if (!isDeepSeekTimePricedModel(row?.model) || !isDeepSeekOffPeak(row)) return pricing;
  return {
    ...pricing,
    input: (pricing.input || 0) * 0.5,
    output: (pricing.output || 0) * 0.5,
    cache_read: (pricing.cache_read || 0) * 0.5,
    cache_write: (pricing.cache_write || 0) * 0.5,
  };
}

// Codex-family reasoning folding, shared by computeRowCost and the speed-tier
// allocation below. OmO, like Codex, reports reasoning as a subset of `output`
// (its own usage.cost bills no separate reasoning component), so charging it
// again here would double-bill every reasoning token. Cline is the same: its
// `outputTokens` is the AI SDK total (text + reasoning), so
// reasoning_output_tokens is a subset marker, never a second line item.
// free-pi follows the pi usage contract: `usage.reasoning` is a subset of
// `output`, and its parser already excludes it from the fallback total.
function reasoningFoldsIntoOutput(row) {
  return (
    row.source === "codex" ||
    row.source === "acode" ||
    row.source === "every-code" ||
    row.source === "omo" ||
    row.source === "cline" ||
    row.source === "muse" ||
    row.source === "free-pi"
  );
}

function resolvedPricingEntry(row) {
  const source = resolveLookupSource(row);
  const key = source ? source + "\0" + row.model : row.model;
  if (state.negativeCache.has(key)) return null;
  const cached = state.positiveCache.get(key);
  if (cached) return cached;
  const result = lookupPricing(row.model, {
    curated: curatedOverrides,
    litellm: state.litellmPerMillionMap,
    source,
  });
  return result.hit ? withoutUnrelatedDecemberSchedule(key, withCatalogPriceSchedule(key, result)) : null;
}
function hasStandardSolSchedule(entry) {
  const sol = curatedOverrides.exact["gpt-5.6-sol"];
  return !!sol?.price_change && entry?.value?.price_change === sol.price_change;
}
function isResolvedSolLongContext(row, model) {
  if (typeof row?.model !== "string") return false;
  if (!isStandardSolAlias(row.model, resolveLookupSource(row))) return false;
  if (isDecemberExemptRoute(model)) return false;
  if (!["long_context_input_tokens", "long_context_cached_input_tokens",
    "long_context_cache_creation_input_tokens", "long_context_output_tokens",
    "long_context_reasoning_output_tokens"].some((field) => Number(row[field]) > 0)) return false;
  // Only the rate actually resolved for this row can qualify. Retrying without
  // the catalog would replace a distinct provider price with the official one.
  return hasStandardSolSchedule(resolvedPricingEntry(row));
}

// One row's observed-subset context: the bounded long-context columns that the
// speed-tier subsets intersect with, plus whether the row's model prices a
// long-context tier at all. Pure arithmetic on the row; both computeRowCost
// and computeRowTierCosts build it so their per-tier math cannot drift.
function rowSubsetContext(row, reasoningIncludedInOutput) {
  const bounded = (value, total) => Math.min(
    Math.max(0, Number(value) || 0),
    Math.max(0, Number(total) || 0),
  );
  const model = String(row?.model || "").toLowerCase();
  const legacySolLongContext = model === "gpt-5.6" || model.includes("gpt-5.6-sol");
  const usesOpenAILongContextTier =
    legacySolLongContext || model.includes("gpt-6-astra") ||
    model.includes("gpt-6-sol") || model.includes("gpt-6.1-sol") ||
    model.includes("gpt-6.1-terra") || /gpt-6[.-]2-(?:astra|sol)/.test(model) ||
    (/gpt-6[.-]3-(?:astra-law|astra-healthcare|astra)(?:-?(?:low|medium|high|xhigh|max)(?:-fast)?|-fast)?$/.test(model) &&
      // Batch/Flex delivery SKUs are not Standard requests; never add the long premium.
      !/(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/i.test(model)) ||
    // GPT-6.1 Terra Healthcare long-context tier, including the dashed
    // gpt-6-1-terra-healthcare form (base dashed gpt-6-1-terra is pre-existing
    // and unchanged). Same confirmed alias set as the lookup matcher.
    /(?:^|[^a-z0-9])gpt-6[.-]1-terra-healthcare(?:(?:-?(?:low|medium|high|xhigh|max)(?:-fast)?)|-fast)?$/.test(model) ||
    // GPT-6 Luna Healthcare long-context tier. Base gpt-6-luna is pre-existing
    // and unchanged (no long-context premium applied).
    /(?:^|[^a-z0-9])gpt-6-luna-healthcare(?:(?:-?(?:low|medium|high|xhigh|max)(?:-fast)?)|-fast)?$/.test(model) ||
    // OpenAI Cyber long-context tier (>272K input: 2x input/cache, 1.5x output)
    // for gpt-6.2-cyber and gpt-6-cyber, same alias set as the lookup matcher.
    // gpt-5.6-cyber has no published long-context tier (max input 272K).
    (/(?:^|[^a-z0-9])(?:gpt-6[.-]2-cyber|gpt-6-cyber)(?![0-9])(?:-(?:thinking|minimal|low|medium|high|xhigh|max))*$/.test(model) &&
      !/(?:^|[-/:_\s.(])(?:batch|flex)(?:$|[-/:_\s.)])/i.test(model)) ||
    isResolvedSolLongContext(row, model);

  // Both premium families below read "observed subset" columns: how much of the
  // row's own token columns came from requests with a given property. They are
  // annotations, never addends — total_tokens stays the sum of the base columns
  // whether or not they are present, and a legacy row that omits them prices
  // exactly as it did before.
  //
  // The parser records only usage from requests whose cache-inclusive input
  // exceeded 272K. OpenAI prices the whole such request at 2x input and 1.5x
  // output, so add the premium over the standard-rate base exactly once.
  const longInput = bounded(row.long_context_input_tokens, row.input_tokens);
  const longCached = bounded(row.long_context_cached_input_tokens, row.cached_input_tokens);
  const longCacheWrite = bounded(
    row.long_context_cache_creation_input_tokens,
    row.cache_creation_input_tokens,
  );
  const longOutput = bounded(row.long_context_output_tokens, row.output_tokens);
  const longReasoning = reasoningIncludedInOutput
    ? 0
    : bounded(row.long_context_reasoning_output_tokens, row.reasoning_output_tokens);
  return {
    bounded,
    usesOpenAILongContextTier,
    longInput,
    longCached,
    longCacheWrite,
    longOutput,
    longReasoning,
  };
}

// Standard-rate cost of one observed speed-tier subset (priority_/ultrafast_):
// the tier's own token columns priced at the row's base rates, plus the same
// treatment for its long-context intersection. computeRowCost multiplies this
// by (multiplier - 1) for the premium; computeRowTierCosts books it to the
// tier itself.
function speedTierSubsetCost(row, prefix, pricing, ctx) {
  const { bounded, usesOpenAILongContextTier, longInput, longCached, longCacheWrite, longOutput, longReasoning } = ctx;
  const tierInput = bounded(row[`${prefix}input_tokens`], row.input_tokens);
  const tierCached = bounded(row[`${prefix}cached_input_tokens`], row.cached_input_tokens);
  const tierCacheWrite = bounded(
    row[`${prefix}cache_creation_input_tokens`],
    row.cache_creation_input_tokens,
  );
  const tierOutput = bounded(row[`${prefix}output_tokens`], row.output_tokens);
  const tierReasoning = ctx.reasoningIncludedInOutput
    ? 0
    : bounded(row[`${prefix}reasoning_output_tokens`], row.reasoning_output_tokens);
  const tierBase = (
    tierInput * (pricing.input || 0) +
    tierCached * (pricing.cache_read || 0) +
    tierCacheWrite * (pricing.cache_write || 0) +
    tierOutput * (pricing.output || 0) +
    tierReasoning * (pricing.output || 0)
  ) / 1_000_000;
  const tierLong = usesOpenAILongContextTier ? (
    bounded(row[`${prefix}long_context_input_tokens`], Math.min(tierInput, longInput)) *
      (pricing.input || 0) +
    bounded(row[`${prefix}long_context_cached_input_tokens`], Math.min(tierCached, longCached)) *
      (pricing.cache_read || 0) +
    bounded(
      row[`${prefix}long_context_cache_creation_input_tokens`],
      Math.min(tierCacheWrite, longCacheWrite),
    ) * (pricing.cache_write || 0) +
    0.5 * bounded(row[`${prefix}long_context_output_tokens`], Math.min(tierOutput, longOutput)) *
      (pricing.output || 0) +
    0.5 * bounded(
      row[`${prefix}long_context_reasoning_output_tokens`],
      Math.min(tierReasoning, longReasoning),
    ) * (pricing.output || 0)
  ) / 1_000_000 : 0;
  return tierBase + tierLong;
}

// Same formula and Codex/every-code reasoning-folding rule as the previous
// computeRowCost in src/lib/local-api.js. Moved here so vite mock + local
// server share one source of truth.
function computeRowCost(row) {
  if (row?.source === "grok") {
    const grokModel = String(row?.model || "").toLowerCase();
    if (grokModel.includes("build-free") || grokModel.includes("free-tier") || grokModel.endsWith("-free")) return 0;
  }
  const coverage = normalizeCostCoverage(row?.cost_coverage);
  if (coverage && ["cursor", "grok"].includes(row?.source)) {
    // Only uncovered tokens are estimated. Never apply a complete bucket's
    // premiums to a partial subset, or replace an explicit reported zero.
    const unreported = { source: row.source, model: row.model, hour_start: row.hour_start, timestamp: row.timestamp,
      ...Object.fromEntries(Object.entries(coverage.unreported_tokens).map(([key, value]) => [key, Math.min(value, Math.max(0, Number(row[key]) || 0))])) };
    return coverage.reported_usd + (coverage.missing_events > 0 ? computeRowCost(unreported) : 0);
  }
  if (hasUnknownBackendCost(row)) {
    // Existing totals without provenance retain their historical estimate. Only
    // the custom-gateway subset is excluded from model pricing.
    const priced = { ...row, backend_usage: undefined };
    for (const part of row.backend_usage) {
      if (part.backend !== "custom" || isKnownArkaBackend(row.model, part)) continue;
      for (const field of TOKEN_FIELDS) priced[field] = Math.max(0, (priced[field] || 0) - (part[field] || 0));
    }
    return computeRowCost(priced);
  }
  // A router agent (pi) keeps the backend each turn went through on the row,
  // each part carrying the source the hourly queue gives it. Bill every part
  // by its own source — a Copilot-routed turn is not an Anthropic API bill —
  // and whatever has no backend by the row's. The token totals stay the row's.
  const routed = routedBackendParts(row);
  if (routed.length > 0) {
    const rest = { ...row, backend_usage: undefined };
    let routedCost = 0;
    for (const part of routed) {
      routedCost += computeRowCost({ ...rest, source: part.source, ...Object.fromEntries(TOKEN_FIELDS.map((field) => [field, part[field]])) });
      for (const field of TOKEN_FIELDS) rest[field] = Math.max(0, (Number(rest[field]) || 0) - (Number(part[field]) || 0));
    }
    return routedCost + (TOKEN_FIELDS.some((field) => rest[field] > 0) ? computeRowCost(rest) : 0);
  }
  if (LOCAL_INFERENCE_SOURCES.has(String(row?.source || "").toLowerCase())) return 0;
  // Pi can route a turn through a subscription-backed Copilot provider. Pi's
  // usage record reports a zero marginal cost for those turns; do not
  // reinterpret the Claude model name as an Anthropic API bill.
  if (PI_SUBSCRIPTION_SOURCES.has(String(row?.source || "").toLowerCase())) return 0;
  // Some providers (currently Grok) persist an exact server-reported cost on
  // the usage bucket. Prefer it when positive; zero remains the legacy
  // "unreported" sentinel and falls through to model pricing.
  const reportedCost = Number(row?.total_cost_usd);
  if (
    SOURCES_WITH_AUTHORITATIVE_COST.has(row?.source) &&
    Number.isFinite(reportedCost) &&
    reportedCost > 0
  ) return reportedCost;
  const pricing = getRowPricing(row);
  const reasoningIncludedInOutput = reasoningFoldsIntoOutput(row);
  const reasoningCost = reasoningIncludedInOutput
    ? 0
    : (row.reasoning_output_tokens || 0) * (pricing.output || 0);
  const baseCost = (
    ((row.input_tokens || 0) * (pricing.input || 0) +
      (row.output_tokens || 0) * (pricing.output || 0) +
      (row.cached_input_tokens || 0) * (pricing.cache_read || 0) +
      (row.cache_creation_input_tokens || 0) * (pricing.cache_write || 0) +
      reasoningCost) /
    1_000_000
  );

  const ctx = rowSubsetContext(row, reasoningIncludedInOutput);
  const { usesOpenAILongContextTier } = ctx;
  // Only models whose curated entry carries an explicit Fast/priority rate get
  // the tier premium. The other OpenAI tiers have no published priority price,
  // and inventing one is worse than reporting Standard.
  const priorityMultiplier = Number(pricing.priority_multiplier);
  const hasPriorityRates = Number.isFinite(priorityMultiplier) && priorityMultiplier > 1;
  const ultrafastMultiplierEarly = Number(pricing.ultrafast_multiplier);
  const hasUltrafastRatesEarly = Number.isFinite(ultrafastMultiplierEarly) && ultrafastMultiplierEarly > 1;
  if (!usesOpenAILongContextTier && !hasPriorityRates && !hasUltrafastRatesEarly) return baseCost;

  const longContextPremium = usesOpenAILongContextTier ? (
    ctx.longInput * (pricing.input || 0) +
    ctx.longCached * (pricing.cache_read || 0) +
    ctx.longCacheWrite * (pricing.cache_write || 0) +
    0.5 * ctx.longOutput * (pricing.output || 0) +
    0.5 * ctx.longReasoning * (pricing.output || 0)
  ) / 1_000_000 : 0;

  const ultrafastMultiplier = ultrafastMultiplierEarly;
  const hasUltrafastRates = hasUltrafastRatesEarly;
  if (!hasPriorityRates && !hasUltrafastRates) return baseCost + longContextPremium;

  // Shared helper: premium for one observed speed-tier subset. Fast and Ultrafast
  // are mutually exclusive per request; both can appear in one aggregated row.
  function tierPremium(multiplier, prefix) {
    if (!(Number.isFinite(multiplier) && multiplier > 1)) return 0;
    return (multiplier - 1) * speedTierSubsetCost(row, prefix, pricing, { ...ctx, reasoningIncludedInOutput });
  }

  // Astra Fast is a flat multiple of whichever context tier the request was on
  // (short 10/1/12.5/50 -> 20/2/25/100; long 20/2/25/75 -> 40/4/50/150), so the
  // tier multiplier and the long-context premium are orthogonal: a request that
  // is both bills at the LONG rate times the multiplier, not standard times the
  // multiplier. That needs the intersection, which is why the parser records
  // priority_long_context_* alongside priority_*; without it (queue rows, which
  // carry no context-length subset at all) the overlap is 0 and the premium
  // falls back to the short-context multiple, matching the row's own base.
  // Ultrafast mirrors the same shape with ultrafast_* / ultrafast_multiplier (6x).
  const priorityPremium = tierPremium(priorityMultiplier, "priority_");
  const ultrafastPremium = tierPremium(ultrafastMultiplier, "ultrafast_");
  return baseCost + longContextPremium + priorityPremium + ultrafastPremium;
}

// Speed tiers computeRowCost can allocate: prefix of the observed subset
// columns and the pricing multiplier key that prices them.
const SPEED_TIERS = [
  { prefix: "priority_", multiplierKey: "priority_multiplier" },
  { prefix: "ultrafast_", multiplierKey: "ultrafast_multiplier" },
];

// Cost of one speed-tier subset: its standard-rate portion plus, when the
// model's pricing carries the tier multiplier, the same (multiplier - 1)
// premium computeRowCost adds on top. Zero-cost (local inference, Pi
// subscription) and authoritative-cost (Grok) rows have no tier allocation —
// everything stays under standard there.
const SPEED_TIER_COLUMN_SUFFIXES = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
];

function speedTierCost(row, prefix, multiplierKey) {
  // Skip the pricing lookup entirely for rows without observed columns of
  // this tier — the allocation below is 0 for them anyway, and the
  // model-breakdown endpoint calls this for every row of every source.
  if (!SPEED_TIER_COLUMN_SUFFIXES.some((suffix) => Number(row?.[`${prefix}${suffix}`]) > 0)) return 0;
  if (LOCAL_INFERENCE_SOURCES.has(String(row?.source || "").toLowerCase())) return 0;
  if (PI_SUBSCRIPTION_SOURCES.has(String(row?.source || "").toLowerCase())) return 0;
  const reportedCost = Number(row?.total_cost_usd);
  if (
    SOURCES_WITH_AUTHORITATIVE_COST.has(row?.source) &&
    Number.isFinite(reportedCost) &&
    reportedCost > 0
  ) return 0;
  const pricing = getRowPricing(row);
  const reasoningIncludedInOutput = reasoningFoldsIntoOutput(row);
  const ctx = rowSubsetContext(row, reasoningIncludedInOutput);
  const portion = speedTierSubsetCost(row, prefix, pricing, { ...ctx, reasoningIncludedInOutput });
  const multiplier = Number(pricing[multiplierKey]);
  if (!(Number.isFinite(multiplier) && multiplier > 1)) return portion;
  return portion + (multiplier - 1) * portion;
}

// Exact per-tier allocation of computeRowCost for one usage row. Fast and
// Ultrafast book their observed subset tokens at the tier's multiplier;
// everything else — tokens outside the tier subsets, rows without tier
// columns, provider-reported costs, zero-cost sources — stays under standard.
// standard is computed as the residual, so the three values always add up to
// computeRowCost(row) by construction (issue #886: surface the Fast/Ultrafast
// split that the parser already records).
function computeRowTierCosts(row) {
  if (normalizeCostCoverage(row?.cost_coverage)) return { priority: 0, ultrafast: 0 };
  if (!row || typeof row !== "object") return { standard: 0, priority: 0, ultrafast: 0 };
  const priority = speedTierCost(row, SPEED_TIERS[0].prefix, SPEED_TIERS[0].multiplierKey);
  const ultrafast = speedTierCost(row, SPEED_TIERS[1].prefix, SPEED_TIERS[1].multiplierKey);
  const standard = computeRowCost(row) - priority - ultrafast;
  return { standard, priority, ultrafast };
}

// Backwards-compatible MODEL_PRICING export. Test at
// test/model-breakdown.test.js:236 reads `localApi.MODEL_PRICING["kiro-agent"]`
// and expects { input, output, cache_read, cache_write } shape. We expose the
// CURATED.exact map (which contains the kiro entries by design); LiteLLM
// entries are NOT included here because they're keyed dynamically and the old
// table was authoritative for what is now CURATED.
const MODEL_PRICING = curatedOverrides.exact;

module.exports = {
  ensurePricingLoaded,
  refreshPricing,
  getPricingHealth,
  getPricingRevision,
  getModelPricing,
  getModelPricingInfo,
  getRowPricing,
  computeRowCost,
  computeRowTierCosts,
  resetPricingForTests,
  MODEL_PRICING,
  ZERO_PRICING,
  OPENAI_LONG_CONTEXT_INPUT_THRESHOLD,
  // Internal hooks for tests.
  __getStateForTests: () => state,
};
