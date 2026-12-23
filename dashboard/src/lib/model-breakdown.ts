import { toFiniteNumber } from "./format";

type AnyRecord = Record<string, any>;

// Reasoning-effort suffixes decorated onto model IDs by Cursor / Grok Build
// (e.g. `grok-4.7-high`, `gpt-6.3-astra-xhigh`, `claude-opus-5-6-high-fast`).
// Effort depth is a per-request setting, not a distinct model or billing SKU,
// whereas `-fast` IS a separate speed tier SKU and must be preserved.
// Real base models ending in `-medium`, `-max`, or `-thinking` (e.g.
// `mistral-medium`, `qwen3-max`, `gpt-5.1-codex-max`, `kimi-k2-thinking`)
// are explicitly protected.
const UNAMBIGUOUS_EFFORT_SUFFIX_RE = /-(?:minimal|low|high|xhigh|extra-high)(?=(?:-fast)?$)/i;
const MEDIUM_EFFORT_SUFFIX_RE = /-medium(?=(?:-fast)?$)/i;
const KEEP_MEDIUM_BASE_RE = /(?:^|\/)(?:mistral|magistral)-medium(?:-fast)?$/i;
const MAX_EFFORT_FAMILY_RE = /(?:^|\/)(?:claude-|gpt-6|grok-|muse-wonder-|gemini-)/i;
const MAX_EFFORT_SUFFIX_RE = /-max(?=(?:-fast)?$)/i;
const THINKING_EFFORT_FAMILY_RE = /(?:^|\/)(?:claude-|gpt-|grok-|gemini-)/i;
const THINKING_EFFORT_SUFFIX_RE = /-thinking(?=(?:-fast)?$)/i;

export function stripModelEffortSuffix(raw: any): string {
  if (typeof raw !== "string") return "";
  let name = raw.trim();
  if (!name) return "";
  for (let pass = 0; pass < 3; pass += 1) {
    let next = name;
    if (UNAMBIGUOUS_EFFORT_SUFFIX_RE.test(next)) {
      next = next.replace(UNAMBIGUOUS_EFFORT_SUFFIX_RE, "");
    } else if (MEDIUM_EFFORT_SUFFIX_RE.test(next) && !KEEP_MEDIUM_BASE_RE.test(next)) {
      next = next.replace(MEDIUM_EFFORT_SUFFIX_RE, "");
    } else if (MAX_EFFORT_SUFFIX_RE.test(next) && MAX_EFFORT_FAMILY_RE.test(next)) {
      next = next.replace(MAX_EFFORT_SUFFIX_RE, "");
    } else if (THINKING_EFFORT_SUFFIX_RE.test(next) && THINKING_EFFORT_FAMILY_RE.test(next)) {
      next = next.replace(THINKING_EFFORT_SUFFIX_RE, "");
    }
    if (next === name || !next) break;
    name = next;
  }
  return name;
}

function normalizeModelId(value: any) {
  if (typeof value !== "string") return null;
  const trimmed = stripModelEffortSuffix(value);
  if (!trimmed) return null;
  return trimmed.toLowerCase();
}

function resolveModelId(model: any) {
  const id = normalizeModelId(model?.model_id);
  if (id) return id;
  return null;
}

function resolveModelName(model: any, fallback: any) {
  if (model?.model) return stripModelEffortSuffix(String(model.model)) || String(model.model);
  return fallback;
}

function buildBareModelNameIndex(models: any[]) {
  const bareNames = new Map();
  const weights = new Map();
  for (const model of models) {
    const name = typeof model?.name === "string" ? stripModelEffortSuffix(model.name) : "";
    const key = normalizeModelId(name);
    if (!key || key.includes("/")) continue;
    const weight = Math.max(0, toFiniteNumber(model?.weight) ?? 0);
    if (!bareNames.has(key) || weight >= (weights.get(key) || 0)) {
      bareNames.set(key, name);
      weights.set(key, weight);
    }
  }
  return bareNames;
}

function resolveAggregateModelIdentity(name: string, bareNames: Map<string, string>) {
  const cleaned = stripModelEffortSuffix(name);
  const normalized = normalizeModelId(cleaned);
  if (!normalized) return null;
  const slash = normalized.lastIndexOf("/");
  if (slash > 0) {
    const suffix = normalized.slice(slash + 1);
    if (bareNames.has(suffix)) {
      return { key: suffix, name: bareNames.get(suffix) };
    }
  }
  return { key: normalized, name: cleaned };
}

export function resolveDisplayTokens(totals: any, fallback = 0) {
  const billableTokens = toFiniteNumber(totals?.billable_total_tokens);
  const totalTokens = toFiniteNumber(totals?.total_tokens);
  if (billableTokens != null && billableTokens > 0) return billableTokens;
  if (totalTokens != null && totalTokens > 0) return totalTokens;
  return billableTokens ?? totalTokens ?? fallback;
}

// Source names folded into one display provider. "deepseek" was the first
// dsh-integration source name; it was renamed to "dsh", but a cloud upload
// from before the rename still carries the old name. "cursor" is the account
// ledger for the same Grok product as local "grok" sessions, including Grok
// Bot. Folding them keeps one "Grok" provider. This only changes
// presentation; the underlying rows are not rewritten.
const SOURCE_ALIASES: Record<string, string> = {
  deepseek: "dsh",
  cursor: "grok",
};

function canonicalSource(source: any): string {
  const raw = typeof source === "string" ? source : "";
  const key = raw.trim().toLowerCase();
  return SOURCE_ALIASES[key] || raw;
}

const TOKEN_TOTAL_KEYS = [
  "total_tokens",
  "billable_total_tokens",
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "reasoning_output_tokens",
  // Not a token measure, but it rides the same totals plumbing so alias
  // merging keeps request-only providers intact (issue 948).
  "conversation_count",
];

// Token-type split keys as carried on provider/all-model entries (`tokens`
// object). Single source of truth for aggregation and the expandable UI rows.
export const MODEL_TOKEN_SPLIT_KEYS = [
  "input",
  "output",
  "cached",
  "cacheCreate",
  "reasoning",
];

/**
 * Sum of one entry's token-type splits. Pure helper so .jsx consumers never
 * need inline comparisons (keeps the ui-hardcode scanner quiet).
 */
export function modelTokenSplitsTotal(tokens: any) {
  let total = 0;
  for (const key of MODEL_TOKEN_SPLIT_KEYS) {
    total += Math.max(0, Number(tokens?.[key]) || 0);
  }
  return total;
}

/** Whether a model entry carries backend token-type splits worth expanding. */
export function hasModelTokenSplits(model: any) {
  return modelTokenSplitsTotal(model?.tokens) > 0;
}

// ---------------------------------------------------------------------------
// Speed tiers (issue 886): Codex Fast (`priority_*`) and Ultrafast
// (`ultrafast_*`) subsets that /usage-model-breakdown sums onto each model's
// totals, with the per-tier cost the backend allocates. Tier `tokens` reuse
// the MODEL_TOKEN_SPLIT_KEYS shape so the same totals helpers apply.
// ---------------------------------------------------------------------------

export type ModelSpeedTierKey = "priority" | "ultrafast";

export const MODEL_SPEED_TIER_KEYS: ModelSpeedTierKey[] = ["priority", "ultrafast"];

export interface ModelSpeedTierSplit {
  tokens: { input: number; output: number; cached: number; cacheCreate: number; reasoning: number };
  cost: number;
}

export type ModelSpeedTiers = Partial<Record<ModelSpeedTierKey, ModelSpeedTierSplit>>;

// Typed view of MODEL_TOKEN_SPLIT_KEYS so the strictly-shaped tier token
// objects can be indexed without implicit-any string indexing.
const SPEED_TIER_SPLIT_KEYS = MODEL_TOKEN_SPLIT_KEYS as (keyof ModelSpeedTierSplit["tokens"])[];

const SPEED_TIER_API_FIELDS: Record<ModelSpeedTierKey, { tokens: Record<string, string>; cost: string }> = {
  priority: {
    tokens: {
      input: "priority_input_tokens",
      cached: "priority_cached_input_tokens",
      cacheCreate: "priority_cache_creation_input_tokens",
      output: "priority_output_tokens",
      reasoning: "priority_reasoning_output_tokens",
    },
    cost: "priority_cost_usd",
  },
  ultrafast: {
    tokens: {
      input: "ultrafast_input_tokens",
      cached: "ultrafast_cached_input_tokens",
      cacheCreate: "ultrafast_cache_creation_input_tokens",
      output: "ultrafast_output_tokens",
      reasoning: "ultrafast_reasoning_output_tokens",
    },
    cost: "ultrafast_cost_usd",
  },
};

/** Tier subsets observed on one model's API totals; null when the model has none. */
function extractSpeedTiers(rawTotals: any): ModelSpeedTiers | null {
  const tiers: ModelSpeedTiers = {};
  let hasAny = false;
  for (const key of MODEL_SPEED_TIER_KEYS) {
    const spec = SPEED_TIER_API_FIELDS[key];
    const tokens = {
      input: Math.max(0, toFiniteNumber(rawTotals?.[spec.tokens.input]) ?? 0),
      output: Math.max(0, toFiniteNumber(rawTotals?.[spec.tokens.output]) ?? 0),
      cached: Math.max(0, toFiniteNumber(rawTotals?.[spec.tokens.cached]) ?? 0),
      cacheCreate: Math.max(0, toFiniteNumber(rawTotals?.[spec.tokens.cacheCreate]) ?? 0),
      reasoning: Math.max(0, toFiniteNumber(rawTotals?.[spec.tokens.reasoning]) ?? 0),
    };
    const cost = Math.max(0, toFiniteNumber(rawTotals?.[spec.cost]) ?? 0);
    if (modelTokenSplitsTotal(tokens) <= 0 && cost <= 0) continue;
    tiers[key] = { tokens, cost };
    hasAny = true;
  }
  return hasAny ? tiers : null;
}

/** Sum two tier maps (alias/source/model merges); either side may be null. */
function mergeSpeedTiers(target: ModelSpeedTiers | null, add: ModelSpeedTiers | null): ModelSpeedTiers | null {
  if (!add || !Object.keys(add).length) return target;
  const merged: ModelSpeedTiers = { ...(target || {}) };
  for (const key of MODEL_SPEED_TIER_KEYS) {
    const added = add[key];
    if (!added) continue;
    const current = merged[key];
    if (!current) {
      merged[key] = { tokens: { ...added.tokens }, cost: added.cost };
      continue;
    }
    for (const splitKey of SPEED_TIER_SPLIT_KEYS) {
      current.tokens[splitKey] += added.tokens[splitKey] || 0;
    }
    current.cost += added.cost || 0;
  }
  return merged;
}

/** Whether a model entry carries any observed Fast/Ultrafast subsets. */
export function hasModelSpeedTiers(model: any): boolean {
  return Boolean(model?.tiers?.priority || model?.tiers?.ultrafast);
}

/** One tier's multiplier from the backend pricing info; 0 when unavailable or not >1. */
export function modelSpeedTierMultiplier(model: any, tier: ModelSpeedTierKey): number {
  const value = Number(model?.pricing?.[`${tier}_multiplier`]);
  return Number.isFinite(value) && value > 1 ? value : 0;
}

/**
 * The implicit Standard tier of a model with speed tiers: base columns minus
 * both observed subsets (tokens), model cost minus both tier costs. Null when
 * the model has no tiers or nothing is left after both subsets — an empty
 * Standard row is noise, not information.
 */
export function modelSpeedTierStandard(model: any): ModelSpeedTierSplit | null {
  if (!hasModelSpeedTiers(model)) return null;
  const tokens = {
    input: 0,
    output: 0,
    cached: 0,
    cacheCreate: 0,
    reasoning: 0,
  };
  let anyTokens = false;
  for (const splitKey of SPEED_TIER_SPLIT_KEYS) {
    let residual = Math.max(0, Number(model?.tokens?.[splitKey]) || 0);
    for (const tierKey of MODEL_SPEED_TIER_KEYS) {
      residual -= Math.max(0, Number(model?.tiers?.[tierKey]?.tokens?.[splitKey]) || 0);
    }
    tokens[splitKey] = Math.max(0, residual);
    if (tokens[splitKey] > 0) anyTokens = true;
  }
  let cost = Math.max(0, toFiniteNumber(model?.cost) ?? 0);
  for (const tierKey of MODEL_SPEED_TIER_KEYS) {
    cost -= Math.max(0, Number(model?.tiers?.[tierKey]?.cost) || 0);
  }
  cost = Math.max(0, cost);
  if (!anyTokens && cost <= 0) return null;
  return { tokens, cost };
}

/**
 * True when a row's cost is unknown because no published rate prices it and
 * the cost is not provider-reported. Fleet rows carry `pricing`/`costSource`
 * straight from the edge; aggregated ranking rows from buildAllModels carry
 * the precomputed `unpriced` flag instead. Same rule as the cost analysis
 * modal: only an explicit "unpriced" status counts, so rows without pricing
 * metadata (older CLI, undeployed edge) and free models stay unflagged.
 */
export function isUnpricedModel(model: any) {
  if (model?.unpriced === true) return true;
  return !["provider_reported", "allocated"].includes(model?.costSource) && model?.pricing?.status === "unpriced";
}

function addTotalsInto(target: any, add: any) {
  for (const key of TOKEN_TOTAL_KEYS) {
    target[key] = (Number(target[key]) || 0) + (Number(add?.[key]) || 0);
  }
  target.total_cost_usd = String(
    Number(target.total_cost_usd || 0) + Number(add?.total_cost_usd || 0),
  );
}

function emptyTotals() {
  return {
    total_tokens: 0,
    billable_total_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    conversation_count: 0,
    total_cost_usd: "0",
  };
}

// Merge API sources whose canonical name collides after alias resolution
// (e.g. a stale "deepseek" plus the current "dsh"), summing totals and
// combining per-model rows keyed by model id.
function mergeSourcesByAlias(sources: any[]) {
  const bySource = new Map();
  for (const entry of sources || []) {
    const source = canonicalSource(entry?.source);
    if (!source) continue;
    let merged = bySource.get(source);
    if (!merged) {
      merged = { source, source_scope: entry?.source_scope, totals: emptyTotals(), models: new Map() };
      bySource.set(source, merged);
    }
    addTotalsInto(merged.totals, entry?.totals);
    for (const model of Array.isArray(entry?.models) ? entry.models : []) {
      const rawName = model?.model ? String(model.model) : String(model?.model_id || "");
      const displayName = stripModelEffortSuffix(rawName) || rawName;
      const id = normalizeModelId(model?.model_id || rawName);
      if (!id) continue;
      let modelRow = merged.models.get(id);
      // Speed tiers live on the API totals, which addTotalsInto rebuilds from
      // TOKEN_TOTAL_KEYS only — extract them here so they survive the merge
      // (issue 886).
      const modelTiers = extractSpeedTiers(model?.totals);
      const modelTokens = resolveDisplayTokens(model?.totals);
      const modelUnpriced =
        modelTokens > 0 && isUnpricedModel({ pricing: model?.pricing, costSource: model?.cost_source });
      if (!modelRow) {
        modelRow = { ...model, model: displayName || id, model_id: id, totals: emptyTotals() };
        modelRow.tiers = modelTiers;
        if (modelUnpriced) modelRow.unpriced = true;
        merged.models.set(id, modelRow);
      } else {
        modelRow.tiers = mergeSpeedTiers(modelRow.tiers ?? null, modelTiers);
        if (modelRow.cost_source !== model?.cost_source && (modelRow.cost_source || model?.cost_source)) modelRow.cost_source = "mixed";
        if (model?.has_allocated_cost) modelRow.has_allocated_cost = true;
        if (!modelRow.pricing && model?.pricing) modelRow.pricing = model.pricing;
        if (modelUnpriced) modelRow.unpriced = true;
      }
      addTotalsInto(modelRow.totals, model?.totals);
    }
  }
  return Array.from(bySource.values()).map((s) => ({
    ...s,
    models: Array.from(s.models.values()),
  }));
}

/**
 * Normalize the API model breakdown into provider-oriented fleet rows: one
 * entry per source with totals, cache stats and its per-model ranking. Each
 * model row carries the token-type splits (`tokens`) that feed the expandable
 * detail rows in the All-models and per-provider lists.
 */
export function buildFleetData(modelBreakdown: any, { copyFn }: AnyRecord = {}) {
  const safeCopy = typeof copyFn === "function" ? copyFn : (key: string) => key;
  const sources: any[] = mergeSourcesByAlias(
    Array.isArray(modelBreakdown?.sources) ? modelBreakdown.sources : [],
  );
  const normalizedSources = sources
    .map((entry: any) => {
      const totalTokens = resolveDisplayTokens(entry?.totals);
      const totalCost = toFiniteNumber(entry?.totals?.total_cost_usd) ?? 0;
      // Request-only providers (issue 948: credit-billed transcripts that
      // report no tokens) carry their activity as conversation_count.
      const totalRequests = Math.max(0, toFiniteNumber(entry?.totals?.conversation_count) ?? 0);
      return {
        source: entry?.source,
        totalTokens: Number.isFinite(totalTokens) ? totalTokens : 0,
        totalRequests,
        totalCost: Number.isFinite(totalCost) ? totalCost : 0,
        inputTokens: Math.max(0, toFiniteNumber(entry?.totals?.input_tokens) ?? 0),
        cacheRead: Math.max(0, toFiniteNumber(entry?.totals?.cached_input_tokens) ?? 0),
        cacheCreate: Math.max(0, toFiniteNumber(entry?.totals?.cache_creation_input_tokens) ?? 0),
        models: Array.isArray(entry?.models) ? entry.models : [],
      };
    })
    .filter((entry) => entry.totalTokens > 0 || entry.totalRequests > 0);

  if (!normalizedSources.length) return [];

  const grandTotal = normalizedSources.reduce((acc, entry) => acc + entry.totalTokens, 0);
  const pricingMode =
    typeof modelBreakdown?.pricing?.pricing_mode === "string"
      ? modelBreakdown.pricing.pricing_mode.toUpperCase()
      : null;

  return normalizedSources
    .slice()
    // Token-backed providers keep today's order; request-only providers sink
    // to the bottom, ordered among themselves by request count (issue 948).
    .sort((a: any, b: any) => (b.totalTokens - a.totalTokens) || (b.totalRequests - a.totalRequests))
    .map((entry: any) => {
      const label = entry.source
        ? String(entry.source).toUpperCase()
        : safeCopy("shared.placeholder.short");
      const totalPercentRaw = grandTotal > 0 ? (entry.totalTokens / grandTotal) * 100 : 0;
      const totalPercent = Number.isFinite(totalPercentRaw) ? totalPercentRaw.toFixed(2) : "0.00";
      const models = entry.models
        .map((model: any) => {
          const modelTokens = resolveDisplayTokens(model?.totals);
          const modelRequests = Math.max(0, toFiniteNumber(model?.totals?.conversation_count) ?? 0);
          if ((!Number.isFinite(modelTokens) || modelTokens <= 0) && modelRequests <= 0) return null;
          const share =
            entry.totalTokens > 0 ? Math.round((modelTokens / entry.totalTokens) * 1000) / 10 : 0;
          const name = resolveModelName(model, safeCopy("shared.placeholder.short"));
          const id = resolveModelId(model);
          const explicitModelCost = toFiniteNumber(model?.totals?.total_cost_usd);
          // Tokens are not a prerequisite for a recorded request-only charge.
          const hasRecordedCost = ["provider_reported", "allocated", "mixed"].includes(model?.cost_source);
          const modelCost = explicitModelCost != null && (modelTokens > 0 || hasRecordedCost)
            ? explicitModelCost
            : modelTokens > 0 && entry.totalCost > 0 && entry.totalTokens > 0
              ? (modelTokens / entry.totalTokens) * entry.totalCost : null;
          // Per-model token-type splits feed the expandable detail rows in
          // the All-models and per-provider model lists. The API already
          // returns them; previously they were dropped here. Speed tiers were
          // extracted from the API totals during alias merging.
          const rawTotals = model?.totals || {};
          return {
            id,
            name,
            share,
            usage: modelTokens,
            requests: modelRequests,
            cost: modelCost,
            tokens: {
              input: Math.max(0, toFiniteNumber(rawTotals?.input_tokens) ?? 0),
              output: Math.max(0, toFiniteNumber(rawTotals?.output_tokens) ?? 0),
              cached: Math.max(0, toFiniteNumber(rawTotals?.cached_input_tokens) ?? 0),
              cacheCreate: Math.max(0, toFiniteNumber(rawTotals?.cache_creation_input_tokens) ?? 0),
              reasoning: Math.max(0, toFiniteNumber(rawTotals?.reasoning_output_tokens) ?? 0),
            },
            tiers: model?.tiers ?? null,
            pricing: model?.pricing || null,
            costSource: model?.cost_source || null,
            ...(model?.unpriced ? { unpriced: true } : {}),
            ...(model?.has_allocated_cost ? { hasAllocatedCost: true } : {}),
          };
        })
        .filter(Boolean);
      // Input-side cache hit rate = cache reads / all input-side tokens
      // (non-cached input + cache reads + cache writes). cached_input_tokens are
      // reads, cache_creation_input_tokens are writes. null when the source does
      // no caching at all (e.g. Gemini/Antigravity report neither) so the UI omits
      // the line instead of showing a meaningless 0%.
      const cacheInputTokens = entry.inputTokens + entry.cacheRead + entry.cacheCreate;
      const hasCacheActivity = entry.cacheRead + entry.cacheCreate > 0;
      const cacheHitRate =
        hasCacheActivity && cacheInputTokens > 0
          ? Math.round((entry.cacheRead / cacheInputTokens) * 100)
          : null;
      return {
        source: entry.source,
        label,
        totalPercent: String(totalPercent),
        totalPercentValue: totalPercentRaw,
        usd: entry.totalCost,
        usage: entry.totalTokens,
        requests: entry.totalRequests,
        cacheHitRate,
        cacheReusedTokens: entry.cacheRead,
        cacheInputTokens,
        models,
      };
    });
}

/**
 * Flatten the provider-oriented fleet data into one personal model ranking.
 * The same model name can be emitted by several tools, so names are matched
 * case-insensitively and their token/cost totals are combined before ranking.
 */
export function buildAllModels(fleetData: any) {
  const providers: any[] = Array.isArray(fleetData) ? fleetData : [];
  const byModel = new Map();
  const modelRows = [];

  for (const provider of providers) {
    const models: any[] = Array.isArray(provider?.models) ? provider.models : [];
    for (const model of models) {
      const usage = toFiniteNumber(model?.usage);
      // Request-only rows (issue 948) carry no usage but do carry a request count.
      const requests = Math.max(0, toFiniteNumber(model?.requests) ?? 0);
      if ((usage == null || usage <= 0) && requests <= 0) continue;
      // usage stays null for request-only rows; normalize once so the
      // aggregation loop below never sees a possibly-null number.
      const usageValue = usage ?? 0;
      const name = typeof model?.name === "string" && model.name.trim()
        ? model.name.trim()
        : typeof model?.id === "string" && model.id.trim()
          ? model.id.trim()
          : null;
      if (!name) continue;
      modelRows.push({ model, name, usage: usageValue, requests });
    }
  }

  const bareNames = buildBareModelNameIndex(
    modelRows.map((row) => ({ name: row.name, weight: row.usage })),
  );

  for (const { model, name, usage, requests } of modelRows) {
    const identity = resolveAggregateModelIdentity(name, bareNames);
    if (!identity) continue;
    const { key } = identity;
    const current = byModel.get(key) || {
      id: key,
      name: identity.name,
      usage: 0,
      requests: 0,
      cost: 0,
      hasCost: false,
      unpriced: false,
      nameWeight: 0,
      tokens: { input: 0, output: 0, cached: 0, cacheCreate: 0, reasoning: 0 },
      tiers: null as ModelSpeedTiers | null,
      pricing: null as any,
      costSources: new Set<string>(),
      hasAllocatedCost: false,
    };
    if (model?.costSource) current.costSources.add(model.costSource);
    current.hasAllocatedCost ||= Boolean(model?.hasAllocatedCost || model?.costSource === "allocated");
    current.usage += usage;
    current.requests += requests;
    // Combine token-type splits across tools alongside the usage total.
    const splits = model?.tokens || {};
    for (const splitKey of MODEL_TOKEN_SPLIT_KEYS) {
      current.tokens[splitKey] += Math.max(0, Number(splits[splitKey]) || 0);
    }
    // Speed tiers merge the same way, so a model run on Fast/Ultrafast through
    // several tools keeps one combined tier split. Pricing info (tier
    // multipliers) rides along from the first source that carries it.
    current.tiers = mergeSpeedTiers(current.tiers, model?.tiers ?? null);
    if (!current.pricing && model?.pricing) current.pricing = model.pricing;
    // OR-combined so a merged row keeps the flag when any contributing tool
    // lacks a published rate for the model. Request-only contributors never
    // set it: they book no cost regardless of pricing, so their unpriced
    // status says nothing about the merged row's cost.
    if (usage > 0 && isUnpricedModel(model)) {
      current.unpriced = true;
    }
    const cost = toFiniteNumber(model?.cost);
    if (cost != null) {
      current.cost += cost;
      current.hasCost = true;
    }
    // Preserve the spelling from the source that contributes the most.
    if (bareNames.has(key)) {
      current.name = bareNames.get(key);
    } else if (usage >= current.nameWeight) {
      current.name = name;
      current.nameWeight = usage;
    }
    byModel.set(key, current);
  }

  const totalUsage = Array.from(byModel.values())
    .reduce((sum, model) => sum + model.usage, 0);

  return Array.from(byModel.values())
    .map((model) => ({
      id: model.id,
      name: model.name,
      usage: model.usage,
      requests: model.requests,
      cost: model.hasCost ? model.cost : null,
      unpriced: model.unpriced === true,
      tokens: { ...model.tokens },
      tiers: model.tiers,
      pricing: model.pricing,
      ...(model.hasAllocatedCost ? { hasAllocatedCost: true } : {}),
      ...(model.costSources.size ? { costSource: model.costSources.size === 1 ? [...model.costSources][0] : "mixed" } : {}),
      share: totalUsage > 0
        ? Math.round((model.usage / totalUsage) * 1000) / 10
        : 0,
    }))
    .sort((a, b) => {
      if (b.usage !== a.usage) return b.usage - a.usage;
      return String(a.name).localeCompare(String(b.name));
    });
}

// Match the All-models table's prefix rules. Pool the numerators and
// denominators before dividing so a short sample cannot skew a long one.
export function modelSpeeds(models: any[], samples: any[]) {
  const names = buildBareModelNameIndex(models);
  const sums = new Map<string, { tokens: number; ms: number }>();
  for (const sample of samples) {
    const id = resolveAggregateModelIdentity(sample?.model, names)?.key;
    if (!id || !(sample.output_tokens > 0) || !(sample.duration_ms > 0)) continue;
    const sum = sums.get(id) || { tokens: 0, ms: 0 };
    sum.tokens += Number(sample.output_tokens);
    sum.ms += Number(sample.duration_ms);
    sums.set(id, sum);
  }
  return new Map([...sums].map(([id, sum]) => [id, 1000 * sum.tokens / sum.ms]));
}

export function buildTopModels(modelBreakdown: any, { limit = 3, copyFn }: AnyRecord = {}) {
  const safeCopy = typeof copyFn === "function" ? copyFn : (key: string) => key;
  const sources: any[] = Array.isArray(modelBreakdown?.sources) ? modelBreakdown.sources : [];
  if (!sources.length) return [];

  const totalsByKey = new Map();
  const nameByKey = new Map();
  const nameWeight = new Map();
  const modelRows = [];
  let totalTokensAll = 0;

  for (const source of sources) {
    const models: any[] = Array.isArray(source?.models) ? source.models : [];
    for (const model of models) {
      const tokens = resolveDisplayTokens(model?.totals);
      // Request-only models (issue 948) stay out on purpose: this is a token
      // ranking for the hero, and a zero-token model has no share to show.
      if (!Number.isFinite(tokens) || tokens <= 0) continue;
      totalTokensAll += tokens;
      const name = resolveModelName(model, safeCopy("shared.placeholder.short"));
      modelRows.push({ name, tokens });
    }
  }

  const bareNames = buildBareModelNameIndex(
    modelRows.map((row) => ({ name: row.name, weight: row.tokens })),
  );
  for (const { name, tokens } of modelRows) {
      const identity = resolveAggregateModelIdentity(name, bareNames);
      if (!identity) continue;
      const { key } = identity;
      totalsByKey.set(key, (totalsByKey.get(key) || 0) + tokens);
      if (bareNames.has(key)) {
        nameByKey.set(key, bareNames.get(key));
      } else if (tokens >= (nameWeight.get(key) || 0)) {
        nameWeight.set(key, tokens);
        nameByKey.set(key, name);
      }
  }

  if (!totalsByKey.size) return [];

  const knownTotal = Array.from(totalsByKey.values()).reduce((acc, value) => acc + value, 0);
  const totalTokens = totalTokensAll > 0 ? totalTokensAll : knownTotal;

  const normalizedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 3;
  return Array.from(totalsByKey.entries())
    .map(([key, tokens]) => {
      const percent = totalTokens > 0 ? ((tokens / totalTokens) * 100).toFixed(1) : "0.0";
      return {
        id: key,
        name: nameByKey.get(key) || safeCopy("shared.placeholder.short"),
        tokens,
        percent: String(percent),
      };
    })
    .sort((a, b) => {
      if (b.tokens !== a.tokens) return b.tokens - a.tokens;
      return String(a.name).localeCompare(String(b.name));
    })
    .slice(0, normalizedLimit);
}
