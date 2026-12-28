/**
 * Capy (capy.ai) usage series integration tests.
 *
 * Synthetic rows only. Verifies the config/fetch module's contract and the
 * parser's contract:
 *   - API key resolution precedence + opt-in semantics
 *   - cursor pagination with the pinned official endpoint and a Bearer key
 *   - auth / malformed-response fail-closed behavior
 *   - raw normalization / prevalidation before any cursor/bucket mutation
 *   - per-row reconciliation (subtract old contribution, add new) with a
 *     versioned cursors.capy state and source "capy"
 *   - cache-inclusive input peeling (Capy convention: input ≥ cacheRead)
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  CAPY_API_KEY_ENV,
  CAPY_USAGE_SERIES_URL,
  fetchCapyUsageSeries,
  fetchCapyUsageSeriesPage,
  isCapyUsageEnabled,
  resolveCapyApiKey,
} = require("../src/lib/capy");
const { parseCapySeriesIncremental } = require("../src/lib/rollout");

function tempQueue() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-capy-"));
  return {
    dir,
    queuePath: path.join(dir, "queue.jsonl"),
  };
}

function queueRows(queuePath) {
  if (!fs.existsSync(queuePath)) return [];
  return fs.readFileSync(queuePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function lastCapyRow(queuePath, model, hourStart) {
  return queueRows(queuePath)
    .filter(
      (row) =>
        row.source === "capy" &&
        row.model === model &&
        (hourStart === undefined || row.hour_start === hourStart),
    )
    .at(-1);
}

// Compare only the deterministic, meaningful state (drops updatedAt timestamps).
function stripState(cursors) {
  const buckets = {};
  for (const [key, bucket] of Object.entries(cursors.hourly?.buckets || {})) {
    buckets[key] = bucket?.totals;
  }
  const rows = {};
  for (const [id, entry] of Object.entries(cursors.capy?.rows || {})) {
    rows[id] = { model: entry.model, bucketStart: entry.bucketStart, totals: entry.totals };
  }
  return { hourlyBuckets: buckets, rows };
}

const B1 = "2026-12-28T10:00:00.000Z";
const B2 = "2026-12-28T11:00:00.000Z";

function seriesItem(overrides = {}) {
  return {
    start: B1,
    end: "2026-12-28T11:00:00.000Z",
    dimensions: {
      itemType: "llm",
      itemId: "item_1",
      model: "deepseek/deepseek-v4.1-flash-1214-ads",
      label: "DeepSeek V4.1 Flash 1214",
    },
    ...overrides,
  };
}

function itemWithTokens(input, output, cacheRead, cacheWrite, overrides = {}) {
  return seriesItem({
    tokens: { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite },
    ...overrides,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Config: key resolution + opt-in

test("capy key resolution prefers the TokenTracker env name and trims", () => {
  assert.equal(resolveCapyApiKey({}), null);
  assert.equal(resolveCapyApiKey({ [CAPY_API_KEY_ENV]: "  cap_primary  " }), "cap_primary");
  assert.equal(
    resolveCapyApiKey({ [CAPY_API_KEY_ENV]: "  ", CAPY_API_KEY: "cap_alt" }),
    "cap_alt",
    "blank primary falls through to the secondary name",
  );
  assert.equal(
    resolveCapyApiKey({ [CAPY_API_KEY_ENV]: "cap_primary", CAPY_API_KEY: "cap_alt" }),
    "cap_primary",
  );
});

test("capy usage is enabled exactly when an API key is configured", () => {
  assert.equal(isCapyUsageEnabled({}), false);
  assert.equal(isCapyUsageEnabled({ [CAPY_API_KEY_ENV]: "cap_key" }), true);
});

// ─────────────────────────────────────────────────────────────────────────────
// Fetch: endpoint pinning, pagination, fail-closed errors

test("capy page fetch pins the official endpoint and sends the Bearer key", async () => {
  const seen = [];
  const response = {
    ok: true,
    status: 200,
    json: async () => ({ items: [{ start: B1, dimensions: {}, tokens: { inputTokens: 0, outputTokens: 0 } }], cursor: null }),
  };
  const result = await fetchCapyUsageSeriesPage({
    apiKey: "cap_secret",
    from: "2026-12-01T00:00:00.000Z",
    to: "2026-12-02T00:00:00.000Z",
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return response;
    },
  });
  assert.equal(seen.length, 1);
  assert.ok(seen[0].url.startsWith(CAPY_USAGE_SERIES_URL), "endpoint is the compile-time constant");
  assert.ok(seen[0].url.includes("granularity=hour"), "hourly granularity is requested");
  assert.ok(seen[0].url.includes("groupBy=item"), "grouped by billing item");
  assert.equal(seen[0].init.headers.Authorization, "Bearer cap_secret");
  assert.equal(result.items.length, 1);
});

test("capy pagination walks the cursor until it is null", async () => {
  const pages = [
    { items: [seriesItem()], cursor: "100:" },
    { items: [seriesItem({ start: B2, dimensions: { itemType: "llm", itemId: "item_2", model: "m2" } })], cursor: "200:" },
    { items: [], cursor: null },
  ];
  let call = 0;
  const cursorsSeen = [];
  const result = await fetchCapyUsageSeries({
    apiKey: "cap_secret",
    from: "2026-12-01T00:00:00.000Z",
    to: "2026-12-02T00:00:00.000Z",
    delayMs: 0,
    pageFetcher: async ({ cursor }) => {
      cursorsSeen.push(cursor);
      return pages[call++];
    },
  });
  assert.deepEqual(cursorsSeen, [undefined, "100:", "200:"]);
  assert.equal(result.items.length, 2);
  assert.equal(result.pages_fetched, 3);
});

test("capy pagination fails closed when the page cap still has a next page", async () => {
  await assert.rejects(
    fetchCapyUsageSeries({
      apiKey: "cap_secret",
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-02T00:00:00.000Z",
      maxPages: 2,
      delayMs: 0,
      pageFetcher: async () => ({ items: [seriesItem()], cursor: "5:" }),
    }),
    (error) => error.code === "CAPY_USAGE_CAPACITY_EXCEEDED",
  );
});

test("capy page fetch maps 401 to an auth-expired credential-safe error", async () => {
  await assert.rejects(
    fetchCapyUsageSeriesPage({
      apiKey: "cap_secret",
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-02T00:00:00.000Z",
      fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
    }),
    (error) => {
      assert.equal(error.code, "AUTH_EXPIRED");
      assert.ok(!error.message.includes("cap_secret"), "the API key never leaks into errors");
      return true;
    },
  );
});

test("capy page fetch fails closed on a missing items list", async () => {
  await assert.rejects(
    fetchCapyUsageSeriesPage({
      apiKey: "cap_secret",
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-02T00:00:00.000Z",
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ currency: "USD" }) }),
    }),
    /missing the items list/,
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Parser: reconciliation

test("capy parse queues new rows with the peeled cache columns", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = {};
    const result = await parseCapySeriesIncremental({
      items: [itemWithTokens(1_000, 100, 800, 50)],
      cursors,
      queuePath,
    });
    assert.equal(result.recordsProcessed, 1);
    assert.equal(result.eventsAggregated, 1);
    assert.ok(result.bucketsQueued >= 1);

    const row = lastCapyRow(queuePath, "deepseek/deepseek-v4.1-flash-1214-ads", B1);
    assert.ok(row, "queue row landed");
    assert.equal(row.source, "capy");
    assert.equal(row.input_tokens, 1_000 - 800 - 50);
    assert.equal(row.cached_input_tokens, 800);
    assert.equal(row.cache_creation_input_tokens, 50);
    assert.equal(row.output_tokens, 100);
    assert.equal(row.total_tokens, 1_100);
    assert.equal(row.conversation_count, 1);

    const bucketTotals = cursors.hourly.buckets[`capy|deepseek/deepseek-v4.1-flash-1214-ads|${B1}`].totals;
    assert.equal(bucketTotals.input_tokens, 150);
    assert.equal(bucketTotals.total_tokens, 1_100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capy parse treats absent cache subsets as zero and missing model as unknown", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = {};
    await parseCapySeriesIncremental({
      items: [
        seriesItem({
          dimensions: { itemType: "llm", itemId: "item_9" },
          tokens: { inputTokens: 500, outputTokens: 20 },
        }),
      ],
      cursors,
      queuePath,
    });
    const row = lastCapyRow(queuePath, "capy-unknown", B1);
    assert.ok(row);
    assert.equal(row.cached_input_tokens, 0);
    assert.equal(row.cache_creation_input_tokens, 0);
    assert.equal(row.input_tokens, 500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capy parse is a no-op for unchanged rows on a second sync", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = {};
    const items = [itemWithTokens(1_000, 100, 800, 50)];
    await parseCapySeriesIncremental({ items, cursors, queuePath });
    const rowsAfterFirst = queueRows(queuePath).length;
    const result = await parseCapySeriesIncremental({ items, cursors, queuePath });
    assert.equal(result.recordsProcessed, 1);
    assert.equal(result.eventsAggregated, 0);
    assert.equal(result.bucketsQueued, 0);
    assert.equal(queueRows(queuePath).length, rowsAfterFirst, "no new queue rows");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capy parse reconciles a settled correction instead of stacking", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = {};
    await parseCapySeriesIncremental({
      items: [itemWithTokens(1_000, 100, 800, 50)],
      cursors,
      queuePath,
    });
    // The same billing item re-reports with corrected (lower) totals.
    const result = await parseCapySeriesIncremental({
      items: [itemWithTokens(800, 90, 700, 40)],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 1);

    const row = lastCapyRow(queuePath, "deepseek/deepseek-v4.1-flash-1214-ads", B1);
    assert.equal(row.input_tokens, 800 - 700 - 40);
    assert.equal(row.total_tokens, 890);

    const bucketTotals = cursors.hourly.buckets[`capy|deepseek/deepseek-v4.1-flash-1214-ads|${B1}`].totals;
    assert.equal(bucketTotals.input_tokens, 60, "old contribution retracted, new one added");
    assert.equal(bucketTotals.cached_input_tokens, 700);
    assert.equal(bucketTotals.total_tokens, 890);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capy parse retracts a model change on the same billing item", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = {};
    await parseCapySeriesIncremental({
      items: [itemWithTokens(1_000, 100, 0, 0)],
      cursors,
      queuePath,
    });
    await parseCapySeriesIncremental({
      items: [itemWithTokens(1_000, 100, 0, 0, {
        dimensions: { itemType: "llm", itemId: "item_1", model: "gpt-6.3-astra" },
      })],
      cursors,
      queuePath,
    });
    const oldBucket = cursors.hourly.buckets[`capy|deepseek/deepseek-v4.1-flash-1214-ads|${B1}`];
    const newBucket = cursors.hourly.buckets[`capy|gpt-6.3-astra|${B1}`];
    assert.ok(newBucket, "new model bucket created");
    assert.equal(newBucket.totals.total_tokens, 1_100);
    assert.equal(oldBucket.totals.total_tokens, 0, "old model contribution retracted");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capy parse ignores rows missing from a later snapshot (absence is not deletion)", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = {};
    await parseCapySeriesIncremental({
      items: [itemWithTokens(1_000, 100, 0, 0), itemWithTokens(50, 5, 0, 0, { start: B2, end: "2026-12-28T12:00:00.000Z" })],
      cursors,
      queuePath,
    });
    const totalsBefore = stripState(cursors);
    await parseCapySeriesIncremental({
      items: [itemWithTokens(1_000, 100, 0, 0)],
      cursors,
      queuePath,
    });
    assert.deepEqual(stripState(cursors), totalsBefore, "absent row keeps its contribution");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capy parse fails closed on a malformed row without touching cursors", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = {};
    await parseCapySeriesIncremental({
      items: [itemWithTokens(1_000, 100, 0, 0)],
      cursors,
      queuePath,
    });
    const before = stripState(cursors);
    await assert.rejects(
      parseCapySeriesIncremental({
        items: [
          itemWithTokens(10, 1, 0, 0),
          itemWithTokens(-5, 1, 0, 0), // negative tokens are malformed
        ],
        cursors,
        queuePath,
      }),
      /not authoritative/,
    );
    assert.deepEqual(stripState(cursors), before, "failed snapshot mutated nothing");
    assert.ok(!fs.existsSync(queuePath) || queueRows(queuePath).every((row) => row.total_tokens === 1_100));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capy parse skips zero-token non-LLM billing items without inflating conversations", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = {};
    const result = await parseCapySeriesIncremental({
      items: [
        seriesItem({
          dimensions: { itemType: "image", itemId: "img_1", model: "gpt-image-2" },
          tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
        itemWithTokens(100, 10, 0, 0),
      ],
      cursors,
      queuePath,
    });
    assert.equal(result.recordsProcessed, 1, "only the token-bearing row is processed");
    assert.deepEqual(Object.keys(cursors.capy.rows), [`${B1}|llm|item_1`]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capy parse rejects conflicting duplicate row identities in one payload", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = {};
    await assert.rejects(
      parseCapySeriesIncremental({
        items: [
          itemWithTokens(100, 10, 0, 0),
          itemWithTokens(200, 10, 0, 0), // same identity, different totals
        ],
        cursors,
        queuePath,
      }),
      /conflicting contributions/,
    );
    assert.deepEqual(stripState(cursors), { hourlyBuckets: {}, rows: {} });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capy parse prunes state rows that slid out of the fetch window", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = {};
    await parseCapySeriesIncremental({
      items: [itemWithTokens(1_000, 100, 0, 0)],
      cursors,
      queuePath,
    });
    const windowStartMs = Date.parse(B1) + 60 * 60 * 1000; // one hour after B1
    await parseCapySeriesIncremental({
      items: [itemWithTokens(1_000, 100, 0, 0, { start: B2, end: "2026-12-28T12:00:00.000Z" })],
      cursors,
      queuePath,
      windowStartMs,
    });
    assert.ok(!cursors.capy.rows[`${B1}|llm|item_1`], "out-of-window row pruned");
    assert.ok(cursors.capy.rows[`${B2}|llm|item_1`], "in-window row kept");
    assert.equal(cursors.capy.prunedBeforeMs, windowStartMs);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capy parse rejects malformed cursor state instead of resetting it", async () => {
  const { dir, queuePath } = tempQueue();
  try {
    const cursors = { capy: { version: 99, rows: {} } };
    await assert.rejects(
      parseCapySeriesIncremental({
        items: [itemWithTokens(100, 10, 0, 0)],
        cursors,
        queuePath,
      }),
      /version 99/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
