const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  TOKENLAB_LIMITS_CACHE_FILE,
  TOKENLAB_LIVE_REFRESH_MS,
  fetchTokenlabLimits,
  keyFingerprint,
  parseTokenlabRateLimitHeaders,
  readTokenlabLimitsCache,
  resetTokenlabLiveMemoForTests,
  resolveTokenlabLimitsCachePath,
  tokenlabBudgetWindow,
} = require("../src/lib/tokenlab-limits");
const { writeStoredApiKey } = require("../src/lib/provider-api-key-store");

const BUDGET_HEADERS = {
  "x-ratelimit-limit-user-budget-usd": "5.000000",
  "x-ratelimit-remaining-user-budget-usd": "4.991557",
  "x-ratelimit-used-user-budget-usd": "0.008443",
  "x-ratelimit-reset-user-budget-usd": "1799659891",
  "x-ratelimit-limit-user-rpm": "30",
  "x-ratelimit-remaining-user-rpm": "29",
};

const CATALOG = {
  data: [
    { id: "Clef", architecture: { output_modalities: ["decision"] } },
    { id: "MiniCPM5-2B", architecture: { output_modalities: ["text"] } },
    { id: "DeepSeek-V4.1-Flash", architecture: { output_modalities: ["text", "image"] } },
  ],
};

// fetch Headers-alike: only `get` is part of the contract this module needs.
function headersOf(map) {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name) => lower.get(String(name).toLowerCase()) ?? null };
}

function jsonResponse({ status = 200, body = {}, headers = {} }) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headersOf(headers),
    async json() {
      return body;
    },
    body: {
      async cancel() {},
    },
  };
}

/**
 * Routes GET /models to the catalog and POST /chat/completions to the budget
 * header response, recording every request so tests can count billed probes.
 */
function makeFetch({ budgetHeaders = BUDGET_HEADERS, chatStatus = 200, catalog = CATALOG, chatThrows = null } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", body: init.body });
    if (String(url).endsWith("/models")) return jsonResponse({ body: catalog });
    if (chatThrows) throw chatThrows;
    return jsonResponse({ status: chatStatus, headers: budgetHeaders, body: { id: "x" } });
  };
  return { impl, calls, chatCalls: () => calls.filter((call) => call.url.includes("/chat/completions")) };
}

async function makeEnv({ envKey = null, storedKey = null } = {}) {
  resetTokenlabLiveMemoForTests();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-tokenlab-"));
  const home = path.join(tmp, "home");
  fs.mkdirSync(home, { recursive: true });
  const env = {};
  if (envKey) env.TOKENLAB_API_KEY = envKey;
  if (storedKey) {
    // Write through the same home the fetch reads, so the key lands in
    // <home>/.tokentracker/tracker/ where the reader looks.
    await writeStoredApiKey({ provider: "tokenlab", home, apiKey: storedKey });
  }
  return { tmp, home, env };
}

describe("parseTokenlabRateLimitHeaders", () => {
  it("reads the budget header family from a Headers instance", () => {
    const reading = parseTokenlabRateLimitHeaders(headersOf(BUDGET_HEADERS));
    assert.equal(reading.limit_usd, 5);
    assert.equal(reading.used_usd, 0.008443);
    assert.equal(reading.remaining_usd, 4.991557);
    assert.equal(reading.reset_at, new Date(1799659891 * 1000).toISOString());
    assert.equal(reading.limit_rpm, 30);
    assert.equal(reading.remaining_rpm, 29);
  });

  it("matches plain-object headers case-insensitively", () => {
    const reading = parseTokenlabRateLimitHeaders({
      "X-RateLimit-Limit-User-Budget-USD": "10",
      "X-RateLimit-Remaining-User-Budget-USD": "7.5",
    });
    assert.equal(reading.limit_usd, 10);
    assert.equal(reading.remaining_usd, 7.5);
  });

  it("derives the missing half of used/remaining from the other", () => {
    const used = parseTokenlabRateLimitHeaders({
      "x-ratelimit-limit-user-budget-usd": "5",
      "x-ratelimit-used-user-budget-usd": "2",
    });
    assert.equal(used.remaining_usd, 3);
    const remaining = parseTokenlabRateLimitHeaders({
      "x-ratelimit-limit-user-budget-usd": "5",
      "x-ratelimit-remaining-user-budget-usd": "1.25",
    });
    assert.equal(remaining.used_usd, 3.75);
  });

  it("yields null without a usable allowance", () => {
    assert.equal(parseTokenlabRateLimitHeaders(headersOf({})), null);
    assert.equal(
      parseTokenlabRateLimitHeaders(
        headersOf({
          "x-ratelimit-limit-user-budget-usd": "0",
          "x-ratelimit-remaining-user-budget-usd": "0",
        }),
      ),
      null,
    );
    assert.equal(
      parseTokenlabRateLimitHeaders(
        headersOf({
          "x-ratelimit-limit-user-budget-usd": "5",
          "x-ratelimit-remaining-user-budget-usd": "",
        }),
      ),
      null,
    );
  });

  it("drops an out-of-range reset instant instead of inventing a date", () => {
    const reading = parseTokenlabRateLimitHeaders({
      ...BUDGET_HEADERS,
      "x-ratelimit-reset-user-budget-usd": "12",
    });
    assert.equal(reading.reset_at, null);
  });
});

describe("tokenlabBudgetWindow", () => {
  it("maps the dollar reading onto one panel window", () => {
    const window = tokenlabBudgetWindow(parseTokenlabRateLimitHeaders(headersOf(BUDGET_HEADERS)));
    assert.equal(window.used_percent, (0.008443 / 5) * 100);
    assert.equal(window.used_credits, 0.008443);
    assert.equal(window.limit_credits, 5);
    assert.equal(window.remaining_credits, 4.991557);
    assert.equal(window.unit, "usd");
    assert.equal(window.reset_at, new Date(1799659891 * 1000).toISOString());
  });

  it("clamps a spent-out budget at 100 percent", () => {
    const window = tokenlabBudgetWindow({ limit_usd: 5, used_usd: 5, remaining_usd: 0, reset_at: null });
    assert.equal(window.used_percent, 100);
  });
});

describe("fetchTokenlabLimits", () => {
  it("is not configured without an env or stored key", async () => {
    const { home, env } = await makeEnv();
    const { impl, calls } = makeFetch();
    const result = await fetchTokenlabLimits({ home, env, fetchImpl: impl });
    assert.deepEqual(result, { configured: false });
    assert.equal(calls.length, 0);
  });

  it("probes with one token on the cheapest visible model", async () => {
    const { home, env } = await makeEnv({ envKey: "tl-test-key-0123456789" });
    const { impl, calls, chatCalls } = makeFetch();
    const result = await fetchTokenlabLimits({ home, env, fetchImpl: impl });

    assert.equal(result.configured, true);
    assert.equal(result.source, "rate-limit-headers");
    assert.equal(result.probe_model, "MiniCPM5-2B");
    assert.equal(result.primary_window.limit_credits, 5);
    assert.deepEqual(result.request_rate, { limit_per_minute: 30, remaining_per_minute: 29 });

    assert.deepEqual(
      calls.map((call) => call.url),
      [
        "https://api.tokenlab.amd.com/v1/models",
        "https://api.tokenlab.amd.com/v1/chat/completions",
      ],
    );
    const probe = JSON.parse(chatCalls()[0].body);
    assert.equal(probe.model, "MiniCPM5-2B");
    assert.equal(probe.max_tokens, 1);
    assert.equal(probe.stream, false);
    assert.equal(probe.messages.length, 1);
  });

  it("bills at most one probe per refresh window", async () => {
    const { home, env } = await makeEnv({ envKey: "tl-test-key-0123456789" });
    const { impl, chatCalls } = makeFetch();
    const startedAt = Date.parse("2026-12-14T00:00:00Z");

    const first = await fetchTokenlabLimits({ home, env, fetchImpl: impl, nowMs: startedAt });
    const second = await fetchTokenlabLimits({
      home,
      env,
      fetchImpl: impl,
      nowMs: startedAt + TOKENLAB_LIVE_REFRESH_MS - 1,
    });
    assert.equal(chatCalls().length, 1);
    assert.equal(first.source, "rate-limit-headers");
    assert.equal(second.source, "probe-cache");
    assert.equal(second.primary_window.limit_credits, 5);

    const third = await fetchTokenlabLimits({
      home,
      env,
      fetchImpl: impl,
      nowMs: startedAt + TOKENLAB_LIVE_REFRESH_MS,
    });
    assert.equal(chatCalls().length, 2);
    assert.equal(third.source, "rate-limit-headers");
  });

  it("honours the probe-model and base-URL overrides", async () => {
    const { home, env } = await makeEnv({ envKey: "tl-test-key-0123456789" });
    env.TOKENLAB_PROBE_MODEL = "DeepSeek-V4.1-Flash";
    env.TOKENLAB_BASE_URL = "https://tokenlab.internal.example/v1/";
    const { impl, calls, chatCalls } = makeFetch();

    const result = await fetchTokenlabLimits({ home, env, fetchImpl: impl });

    assert.equal(result.probe_model, "DeepSeek-V4.1-Flash");
    assert.equal(chatCalls()[0].url, "https://tokenlab.internal.example/v1/chat/completions");
    // An explicit probe model skips the free catalog read entirely.
    assert.equal(calls.length, 1);
  });

  it("falls back to the first visible chat model when no preferred id exists", async () => {
    const { home, env } = await makeEnv({ envKey: "tl-test-key-0123456789" });
    const catalog = { data: [{ id: "Custom-7B", architecture: { output_modalities: ["text"] } }] };
    const { impl } = makeFetch({ catalog });
    const result = await fetchTokenlabLimits({ home, env, fetchImpl: impl });
    assert.equal(result.probe_model, "Custom-7B");
  });

  it("surfaces a rejected key instead of masking it with the cache", async () => {
    const { home, env } = await makeEnv({ envKey: "tl-test-key-0123456789" });
    const good = makeFetch();
    await fetchTokenlabLimits({ home, env, fetchImpl: good.impl, nowMs: Date.parse("2026-12-14T00:00:00Z") });

    resetTokenlabLiveMemoForTests();
    const rejecting = makeFetch({ chatStatus: 401 });
    const result = await fetchTokenlabLimits({
      home,
      env,
      fetchImpl: rejecting.impl,
      nowMs: Date.parse("2026-12-14T00:10:00Z"),
    });
    assert.equal(result.auth_error, true);
    assert.match(result.error, /rejected/);
    assert.equal(result.primary_window, undefined);
  });

  it("reports a missing budget header set as an error", async () => {
    const { home, env } = await makeEnv({ envKey: "tl-test-key-0123456789" });
    const { impl } = makeFetch({ budgetHeaders: {} });
    const result = await fetchTokenlabLimits({ home, env, fetchImpl: impl });
    assert.equal(result.configured, true);
    assert.match(result.error, /no budget headers/);
  });

  it("serves the last good reading from the disk cache after a failure", async () => {
    const { home, env } = await makeEnv({ storedKey: "tl-test-key-0123456789" });
    const good = makeFetch();
    const startMs = Date.parse("2026-12-14T00:00:00Z");
    const first = await fetchTokenlabLimits({ home, env, fetchImpl: good.impl, nowMs: startMs });
    assert.equal(first.source, "rate-limit-headers");
    assert.equal(fs.existsSync(resolveTokenlabLimitsCachePath({ home })), true);

    // A fresh process (empty in-memory memo) that cannot reach the network
    // still shows the last known budget, flagged stale.
    resetTokenlabLiveMemoForTests();
    const failing = makeFetch({ chatThrows: new Error("ECONNRESET") });
    const second = await fetchTokenlabLimits({
      home,
      env,
      fetchImpl: failing.impl,
      nowMs: startMs + 30 * 60 * 1000,
    });
    assert.equal(second.source, "disk-cache");
    assert.equal(second.stale, true);
    assert.equal(second.primary_window.limit_credits, 5);
  });

  it("never replays a cached reading for a different key", async () => {
    const { home, env } = await makeEnv({ storedKey: "tl-test-key-aaaaaaaaaa" });
    const good = makeFetch();
    const startMs = Date.parse("2026-12-14T00:00:00Z");
    await fetchTokenlabLimits({ home, env, fetchImpl: good.impl, nowMs: startMs });

    resetTokenlabLiveMemoForTests();
    const otherKeyEnv = { TOKENLAB_API_KEY: "tl-test-key-bbbbbbbbbb" };
    const cached = readTokenlabLimitsCache({
      home,
      nowMs: startMs + 60_000,
      keyFingerprint: keyFingerprint("tl-test-key-bbbbbbbbbb"),
    });
    assert.equal(cached, null);

    const failing = makeFetch({ chatThrows: new Error("ECONNRESET") });
    const result = await fetchTokenlabLimits({
      home,
      env: otherKeyEnv,
      fetchImpl: failing.impl,
      nowMs: startMs + 60_000,
    });
    assert.equal(result.primary_window, undefined);
    assert.match(result.error, /probe failed/);
  });

  it("writes no cache when persistCache is false", async () => {
    const { home, env } = await makeEnv({ envKey: "tl-test-key-0123456789" });
    const { impl } = makeFetch();
    await fetchTokenlabLimits({ home, env, fetchImpl: impl, persistCache: false });
    assert.equal(fs.existsSync(path.join(home, ".tokentracker", "tracker", TOKENLAB_LIMITS_CACHE_FILE)), false);
  });
});
