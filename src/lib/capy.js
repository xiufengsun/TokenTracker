"use strict";

/**
 * Capy (capy.ai) config + usage series fetch.
 *
 * Capy is a cloud-hosted coding agent: token usage lives in Capy's billing
 * store, not on disk. The official API exposes cursor-paginated hourly/daily
 * UTC usage buckets grouped by billing item with a per-model token split —
 * exactly the (hour, model, tokens) shape TokenTracker queues.
 *
 * Auth is an org-scoped Bearer API key minted in Capy under Settings → API.
 * Configuring the key IS the opt-in: nothing is sent anywhere until the user
 * explicitly puts the key in the environment. The key is never persisted,
 * never logged, and never written to error messages, the queue, or cursor
 * state; queue rows carry token counters only.
 *
 * Endpoint + schema per docs.capy.ai/api-reference/usage/get-usage-series:
 *   GET https://api.capy.ai/api/v1/usage/series
 *     ?from=<inclusive ISO>&to=<exclusive ISO>&granularity=hour
 *     &groupBy=item&limit=1000&cursor=<opaque>
 *   → UsageSeriesPage { currency, from, to, granularity, groupBy, items[],
 *     cursor } where items[] carry { start, end, dimensions{itemType,itemId,
 *     model,label,...}, tokens{inputTokens,outputTokens,cacheReadTokens,
 *     cacheWriteTokens} }.
 *
 * Token semantics: Capy's inputTokens is cache-INCLUSIVE (verified against a
 * real account's per-jam usage summary where cacheRead ≈ 98% of input with
 * input ≥ cacheRead always) — the same convention as Codex / Qoder / TRAE CN.
 * The cache subsets are peeled into their own columns by the parser in
 * rollout.js; this module only transports validated rows.
 */

const CAPY_API_KEY_ENV = "TOKENTRACKER_CAPY_API_KEY";
// Secondary name mirrors Capy's own quickstart convention ($CAPY_API_KEY);
// the TokenTracker-prefixed spelling always wins when both are set.
const CAPY_API_KEY_ALT_ENV = "CAPY_API_KEY";

const CAPY_USAGE_SERIES_URL = "https://api.capy.ai/api/v1/usage/series";
const CAPY_USAGE_MAX_PAGES = 50;
const CAPY_USAGE_PAGE_LIMIT = 1000;
const CAPY_USAGE_DELAY_MS = 100;
const CAPY_USAGE_TIMEOUT_MS = 30 * 1000;

function resolveCapyApiKey(env = process.env) {
  for (const name of [CAPY_API_KEY_ENV, CAPY_API_KEY_ALT_ENV]) {
    const value = env ? env[name] : undefined;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

// Sending usage queries to Capy's official API is strictly opt-in: providing
// the API key is the opt-in, so there is no separate flag to forget.
function isCapyUsageEnabled(env = process.env) {
  return resolveCapyApiKey(env) !== null;
}

function usageError(message, { status } = {}) {
  const error = new Error(message);
  if (status !== undefined) error.status = status;
  if (status === 401 || status === 403) error.code = "AUTH_EXPIRED";
  return error;
}

// Validate one usage series item minimally: the parser in rollout.js owns the
// full row normalization, this only enforces the transport-level schema the
// pagination walk relies on. Returns the item untouched or throws.
function assertCapySeriesItem(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("Capy usage series item is malformed.");
  }
  if (typeof item.start !== "string" || !item.start.trim()) {
    throw new Error("Capy usage series item is missing start.");
  }
  return item;
}

/**
 * Fetch one page of the Capy usage series. Returns the parsed
 * UsageSeriesPage. Errors never contain the API key or the raw body.
 */
async function fetchCapyUsageSeriesPage({
  apiKey,
  from,
  to,
  granularity = "hour",
  cursor,
  limit = CAPY_USAGE_PAGE_LIMIT,
  fetchImpl = fetch,
  timeoutMs = CAPY_USAGE_TIMEOUT_MS,
} = {}) {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    throw new Error("Capy usage request requires an API key.");
  }
  if (typeof from !== "string" || !from.trim() || typeof to !== "string" || !to.trim()) {
    throw new Error("Capy usage request requires from and to ISO timestamps.");
  }
  if (granularity !== "hour" && granularity !== "day") {
    throw new Error("Capy usage granularity must be 'hour' or 'day'.");
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CAPY_USAGE_PAGE_LIMIT) {
    throw new Error(`Capy usage limit must be between 1 and ${CAPY_USAGE_PAGE_LIMIT}.`);
  }
  if (cursor !== undefined && cursor !== null && typeof cursor !== "string") {
    throw new Error("Capy usage cursor must be a string or null.");
  }
  const params = new URLSearchParams({
    from: from.trim(),
    to: to.trim(),
    granularity,
    groupBy: "item",
    limit: String(limit),
  });
  if (cursor) params.set("cursor", cursor);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      // Security note (CodeQL "File data -> outbound network request"): the
      // key read from the environment is sent ONLY to CAPY_USAGE_SERIES_URL,
      // a compile-time constant HTTPS endpoint of the official API — callers
      // cannot redirect the destination. The whole flow is behind the
      // explicit key opt-in, the key is never logged, and never written to
      // the queue or cursor state.
      response = await fetchImpl(`${CAPY_USAGE_SERIES_URL}?${params.toString()}`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${apiKey.trim()}`,
        },
        signal: controller.signal,
      });
    } catch (_error) {
      throw new Error("Capy usage API request failed.");
    }
    if (response.status === 401 || response.status === 403) {
      throw usageError(
        `Capy usage API returned HTTP ${response.status}; the API key was rejected. Create an org key under Capy Settings → API.`,
        { status: response.status },
      );
    }
    if (response.status === 429) {
      throw usageError("Capy usage API returned HTTP 429 (rate limited).", { status: 429 });
    }
    if (!response.ok) {
      throw usageError(`Capy usage API returned HTTP ${response.status}.`, {
        status: response.status,
      });
    }
    let parsed;
    try {
      parsed = await response.json();
    } catch (_error) {
      throw new Error("Capy usage API returned a non-JSON response.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Capy usage API response is malformed.");
    }
    if (!Array.isArray(parsed.items)) {
      throw new Error("Capy usage API response is missing the items list.");
    }
    for (const item of parsed.items) assertCapySeriesItem(item);
    const nextCursor = parsed.cursor;
    if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== "string") {
      throw new Error("Capy usage API returned an invalid cursor.");
    }
    return { items: parsed.items, cursor: nextCursor ?? null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch usage across cursor pages serially. At most maxPages pages with a
 * delay between pages (pass delayMs = 0 to disable in tests). Throws if
 * maxPages is reached while the cursor still names a next page — fail closed
 * rather than return a partial snapshot that looks authoritative.
 */
async function fetchCapyUsageSeries({
  apiKey,
  from,
  to,
  granularity = "hour",
  fetchImpl = fetch,
  maxPages = CAPY_USAGE_MAX_PAGES,
  delayMs = CAPY_USAGE_DELAY_MS,
  pageFetcher = fetchCapyUsageSeriesPage,
} = {}) {
  const items = [];
  let pagesFetched = 0;
  let cursor;
  for (;;) {
    if (pagesFetched >= maxPages) {
      const error = new Error("Capy usage pagination exceeded the maximum page count.");
      error.code = "CAPY_USAGE_CAPACITY_EXCEEDED";
      throw error;
    }
    const result = await pageFetcher({
      apiKey,
      from,
      to,
      granularity,
      cursor,
      fetchImpl,
    });
    pagesFetched += 1;
    items.push(...result.items);
    if (!result.cursor) break;
    cursor = result.cursor;
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return { items, pages_fetched: pagesFetched };
}

module.exports = {
  CAPY_API_KEY_ENV,
  CAPY_API_KEY_ALT_ENV,
  CAPY_USAGE_SERIES_URL,
  CAPY_USAGE_MAX_PAGES,
  CAPY_USAGE_PAGE_LIMIT,
  CAPY_USAGE_DELAY_MS,
  resolveCapyApiKey,
  isCapyUsageEnabled,
  fetchCapyUsageSeriesPage,
  fetchCapyUsageSeries,
};
