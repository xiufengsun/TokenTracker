const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const {
  fetchCursorGrokBotBillingItems,
  normalizeCursorBillingItem,
} = require("../src/lib/cursor-config");
const { parseCursorApiIncremental } = require("../src/lib/rollout");

const DAY = 24 * 60 * 60 * 1000;

// Shaped like Cursor's billing items; every identifying value is a placeholder.
function item({ id, eventTime, model = "grok-bot-automation", product = "grok-bot", usage, totalTokens, contracted = "0.0000000000" }) {
  const meters = usage || {
    "prompt-text-tokens": "100",
    "cached-prompt-text-tokens": "1000",
    "cache-write-text-tokens": "50",
    "completion-text-tokens": "20",
  };
  return {
    billingItemId: id,
    eventTime,
    product,
    chargeCategory: "usage",
    usageType: "included",
    principal: { type: "user", id: "user_fixture" },
    usage: meters,
    pricing: { currency: "USD", contracted },
    displayExtras: { model, userEmail: "person@example.invalid", displayLabel: "Fixture Person" },
    hasTokenMeters: true,
    totalTokens: totalTokens ?? String(Object.values(meters).reduce((sum, v) => sum + Number(v), 0)),
  };
}

function page(data, nextCursor) {
  return Response.json({
    data,
    pagination: nextCursor ? { hasMore: true, nextCursor } : { hasMore: false },
    usageTypeVisible: true,
  });
}

test("billing items map token meters and keep nothing that names the account holder", () => {
  const record = normalizeCursorBillingItem(item({ id: "a", eventTime: "2026-11-02T10:05:00.000Z" }));
  assert.deepEqual(record, {
    date: "2026-11-02T10:05:00.000Z",
    model: "grok-bot-automation",
    inputTokens: 100,
    cacheReadTokens: 1000,
    cacheWriteTokens: 50,
    outputTokens: 20,
    tokenUsage: { totalCents: 0 },
  });
  assert.doesNotMatch(JSON.stringify(record), /example\.invalid|Fixture Person|user_fixture/);

  // Some items name their meters in words.
  const worded = normalizeCursorBillingItem(item({
    id: "b",
    eventTime: "2026-11-02T10:06:00.000Z",
    model: "grok-bot-default",
    usage: { "Prompt text tokens": "7", "Cached prompt text tokens": "70", "Completion text tokens": "3" },
  }));
  assert.equal(worded.inputTokens, 7);
  assert.equal(worded.cacheReadTokens, 70);
  assert.equal(worded.outputTokens, 3);

  // A missing or unknown meter must not inflate uncached input.
  for (const totalTokens of ["45", "1"]) {
    assert.throws(() => normalizeCursorBillingItem(item({
      id: "c", eventTime: "2026-11-02T10:07:00.000Z",
      usage: { "prompt-text-tokens": "5", "image-tokens": "40" }, totalTokens,
    })), /meters do not match/);
  }
  const priced = item({ id: "c", eventTime: "2026-11-02T10:07:00.000Z" });
  for (const pricing of [{ contracted: " " }, { contracted: "15", currency: "EUR" }]) {
    assert.equal(normalizeCursorBillingItem({ ...priced, pricing }).tokenUsage.totalCents, undefined);
  }

  assert.equal(normalizeCursorBillingItem(item({ id: "d", eventTime: "2026-11-02T10:08:00.000Z", product: "cursor" })), null);
  // No meter and no total: not evidence of a zero-token request.
  assert.equal(normalizeCursorBillingItem({ ...item({ id: "h", eventTime: "2026-11-02T10:08:00.000Z" }), usage: null, totalTokens: undefined }), null);
  // An explicit zero is.
  const zero = normalizeCursorBillingItem({ ...item({ id: "i", eventTime: "2026-11-02T10:08:00.000Z" }), usage: {}, totalTokens: "0" });
  assert.equal(zero.inputTokens + zero.cacheReadTokens + zero.cacheWriteTokens + zero.outputTokens, 0);
  assert.equal(normalizeCursorBillingItem(item({ id: "e", eventTime: "2026-11-02T10:08:00.000Z", model: "" })).model, "grok-bot-unknown");
  assert.equal(normalizeCursorBillingItem(item({ id: "f", eventTime: "2026-11-02T10:08:00.000Z", contracted: "0.25" })).tokenUsage.totalCents, 25);
  assert.throws(() => normalizeCursorBillingItem(item({ id: "g", eventTime: "2026-11-02T10:08:00.000Z", usage: { "prompt-text-tokens": "-1" } })),
    /Invalid Cursor billing item usage/);
});

test("billing items are read in windows Cursor accepts, page by page, retrying transient failures", async () => {
  const sinceMs = Date.parse("2026-09-01T00:00:00.000Z");
  const untilMs = sinceMs + 70 * DAY;
  const requests = [];
  let failuresLeft = 2;
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Cookie, "WorkosCursorSessionToken=fixture");
    const u = new URL(url);
    assert.equal(u.searchParams.get("product"), "grok-bot");
    assert.equal(u.searchParams.get("scope"), "user");
    const start = Date.parse(u.searchParams.get("startTime"));
    const end = Date.parse(u.searchParams.get("endTime"));
    assert.ok(end - start <= 31 * DAY, "each request stays within Cursor's 31-day limit");
    requests.push({ start, end, cursor: u.searchParams.get("cursor") });
    if (start === sinceMs && !u.searchParams.get("cursor") && failuresLeft > 0) {
      failuresLeft -= 1;
      return new Response("upstream error", { status: 500 });
    }
    if (start === sinceMs && !u.searchParams.get("cursor")) {
      return page([
        item({ id: "1", eventTime: new Date(sinceMs + DAY).toISOString() }),
        item({ id: "2", eventTime: new Date(sinceMs + DAY).toISOString(), product: "cursor", model: "composer-2" }),
      ], "next-1");
    }
    if (start === sinceMs) {
      // The ledger shifted: item 1 is listed again on the next page.
      return page([
        item({ id: "1", eventTime: new Date(sinceMs + DAY).toISOString() }),
        item({ id: "3", eventTime: new Date(sinceMs + 2 * DAY).toISOString(), model: "grok-bot-default" }),
      ]);
    }
    if (end === untilMs) {
      return page([
        item({ id: "4", eventTime: new Date(untilMs - 1000).toISOString() }),
        // Outside the requested range: ignored.
        item({ id: "5", eventTime: new Date(untilMs + 1000).toISOString() }),
      ]);
    }
    return page([]);
  };
  const sleeps = [];
  const records = await fetchCursorGrokBotBillingItems({
    cookie: "WorkosCursorSessionToken=fixture", sinceMs, untilMs, fetchImpl, sleep: async ms => { sleeps.push(ms); },
  });
  assert.deepEqual(sleeps, [1000, 3000]);
  assert.equal(new Set(requests.map(r => r.start)).size, 3, "70 days are read as three windows");
  assert.deepEqual(records.map(r => r.model), ["grok-bot-automation", "grok-bot-default", "grok-bot-automation"]);
  assert.equal(records.reduce((sum, r) => sum + r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens + r.outputTokens, 0), 3 * 1170);
});

test("a billing fetch that cannot be completed is rejected as a whole", async () => {
  const args = {
    cookie: "WorkosCursorSessionToken=fixture",
    sinceMs: Date.parse("2026-11-01T00:00:00.000Z"),
    untilMs: Date.parse("2026-11-02T00:00:00.000Z"),
    sleep: async () => {},
  };
  await assert.rejects(fetchCursorGrokBotBillingItems({ ...args, fetchImpl: async () => new Response("", { status: 401 }) }),
    error => error.code === "AUTH_EXPIRED");
  await assert.rejects(fetchCursorGrokBotBillingItems({ ...args, fetchImpl: async () => new Response("", { status: 503 }) }),
    /Cursor billing items returned 503/);
  await assert.rejects(fetchCursorGrokBotBillingItems({ ...args, fetchImpl: async () => Response.json({ items: [] }) }),
    /Invalid Cursor billing items response/);
  await assert.rejects(fetchCursorGrokBotBillingItems({ ...args, fetchImpl: async () => page([], "same") }),
    /pagination did not advance/);
  await assert.rejects(fetchCursorGrokBotBillingItems({ ...args, fetchImpl: async () => { throw new TypeError("fetch failed"); } }),
    /fetch failed/);
  const valid = item({ id: "1", eventTime: "2026-11-01T11:00:00.000Z" });
  await assert.rejects(fetchCursorGrokBotBillingItems({
    ...args, fetchImpl: async () => page([valid, { ...valid, usage: null, totalTokens: null }]),
  }), /Incomplete Cursor billing item/);
  // A complete but malformed body is not retried.
  let malformedCalls = 0;
  await assert.rejects(fetchCursorGrokBotBillingItems({ ...args, fetchImpl: async () => { malformedCalls += 1; return new Response("{not json"); } }),
    /Invalid Cursor billing items response/);
  assert.equal(malformedCalls, 1);
});

test("a billing page whose body breaks off mid-read is fetched again", async () => {
  let calls = 0;
  const records = await fetchCursorGrokBotBillingItems({
    cookie: "WorkosCursorSessionToken=fixture",
    sinceMs: Date.parse("2026-11-01T00:00:00.000Z"),
    untilMs: Date.parse("2026-11-02T00:00:00.000Z"),
    sleep: async () => {},
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return { ok: true, status: 200, text: async () => { throw new TypeError("terminated"); } };
      }
      return page([item({ id: "1", eventTime: "2026-11-01T10:00:00.000Z" })]);
    },
  });
  assert.equal(calls, 2);
  assert.equal(records.length, 1);
});

test("billing items take over Grok Bot buckets and retract what the older sources left behind", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-grok-bot-billing-"));
  try {
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = {};
    const readQueue = async () => (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse);
    const latest = rows => {
      const out = new Map();
      for (const row of rows) out.set(`${row.model}|${row.hour_start}`, row);
      return out;
    };
    // The usage export as it looks after the account change: Grok Bot rows with
    // tokens up to mid-October, request-only rows afterwards, plus IDE usage.
    const csv = [
      { date: "2026-09-20T08:10:00.000Z", model: "grok-bot-default", inputTokens: 10, outputTokens: 5, cost: 0 },
      { date: "2026-10-02T08:10:00.000Z", model: "grok-bot-default", inputTokens: 12, outputTokens: 5, cost: 0 },
      { date: "2026-10-10T07:05:00.000Z", model: "grok-bot-automation", inputTokens: 500, outputTokens: 50, cost: 0 },
      { date: "2026-10-10T09:40:00.000Z", model: "grok-bot-automation", inputTokens: 300, outputTokens: 30, cost: 0 },
      { date: "2026-11-05T12:00:00.000Z", model: "grok-bot-automation", cost: 0 },
      { date: "2026-10-10T07:15:00.000Z", model: "composer-2", inputTokens: 40, outputTokens: 4 },
    ];
    await parseCursorApiIncremental({ records: csv, cursors, queuePath });

    // A billing fetch with no Grok Bot items changes nothing.
    const emptyRange = { records: [], sinceMs: Date.parse("2026-10-01T00:00:00.000Z"), untilMs: Date.parse("2026-12-01T00:00:00.000Z") };
    assert.equal((await parseCursorApiIncremental({ records: csv, cursors, queuePath, grokBotBilling: emptyRange })).bucketsQueued, 0);
    assert.equal(cursors.cursorApi.grokBotBillingFrom, undefined);

    const billingRecords = [
      { date: "2026-10-10T07:06:00.000Z", model: "grok-bot-automation", inputTokens: 520, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 52, tokenUsage: { totalCents: 25 } },
      { date: "2026-11-05T12:01:00.000Z", model: "grok-bot-automation", inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0, outputTokens: 100, tokenUsage: { totalCents: 0 } },
    ];
    const sinceMs = Date.parse("2026-10-01T00:00:00.000Z");
    const untilMs = Date.parse("2026-12-01T00:00:00.000Z");
    await parseCursorApiIncremental({ records: csv, cursors, queuePath, grokBotBilling: { records: billingRecords, sinceMs, untilMs } });
    assert.equal(cursors.cursorApi.grokBotBillingFrom, "2026-10-01T00:00:00.000Z");

    let rows = latest(await readQueue());
    assert.equal(rows.get("grok-bot-default|2026-10-02T08:00:00.000Z").total_tokens, 17, "preserve an empty billing day");
    assert.equal(rows.get("grok-bot-automation|2026-10-10T07:00:00.000Z").total_tokens, 572);
    // The 09:30 bucket only the export had is retracted, not left next to the billing total.
    assert.equal(rows.get("grok-bot-automation|2026-10-10T09:30:00.000Z").total_tokens, 0);
    assert.equal(rows.get("grok-bot-automation|2026-10-10T09:30:00.000Z").conversation_count, 0);
    assert.equal(rows.get("grok-bot-automation|2026-11-05T12:00:00.000Z").total_tokens, 10100);
    // Before the hand-over, and other models, are left as they were.
    assert.equal(rows.get("grok-bot-default|2026-09-20T08:00:00.000Z").total_tokens, 15);
    assert.equal(rows.get("composer-2|2026-10-10T07:00:00.000Z").total_tokens, 44);

    // The export keeps sending its old Grok Bot rows; they no longer count.
    const incremental = { records: [], sinceMs: Date.parse("2026-11-30T22:00:00.000Z"), untilMs: Date.parse("2026-12-01T01:00:00.000Z") };
    assert.equal((await parseCursorApiIncremental({ records: csv, cursors, queuePath, grokBotBilling: incremental })).bucketsQueued, 0);
    // So does the usage-event RPC.
    assert.equal((await parseCursorApiIncremental({
      records: csv, cursors, queuePath,
      grokBotRecords: [{ date: "2026-10-10T07:05:00.000Z", model: "grok-bot-automation", inputTokens: 1, outputTokens: 1, tokenUsage: {} }],
    })).bucketsQueued, 0);

    // Subsequent empty and sparse reads must not retract established billing
    // history. A missing contracted amount cannot turn known cost into zero.
    for (const entries of [[], [{ ...billingRecords[0], tokenUsage: {} }]]) {
      const result = await parseCursorApiIncremental({
        records: csv, cursors, queuePath, grokBotBilling: { sinceMs, untilMs, records: entries },
      });
      assert.equal(result.bucketsQueued, 0);
    }

    // A billing fetch that failed is not a reason to drop the hand-over.
    assert.equal((await parseCursorApiIncremental({ records: csv, cursors, queuePath })).bucketsQueued, 0);
    rows = latest(await readQueue());
    assert.equal(rows.get("grok-bot-automation|2026-10-10T07:00:00.000Z").total_tokens, 572);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a billing range that starts inside a bucket leaves that bucket alone", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-grok-bot-billing-edge-"));
  try {
    const queuePath = path.join(dir, "queue.jsonl");
    const cursors = { cursorApi: { grokBotBillingFrom: "2026-11-01T00:00:00.000Z" } };
    const bot = (date, inputTokens) => ({ date, model: "grok-bot-default", inputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, tokenUsage: { totalCents: 0 } });
    await parseCursorApiIncremental({
      records: [], cursors, queuePath,
      grokBotBilling: { records: [bot("2026-11-02T10:05:00.000Z", 10), bot("2026-11-02T10:20:00.000Z", 20)], sinceMs: Date.parse("2026-11-02T10:00:00.000Z"), untilMs: Date.parse("2026-11-02T11:00:00.000Z") },
    });
    // The next range begins at 10:15, partway into the 10:00 bucket.
    await parseCursorApiIncremental({
      records: [], cursors, queuePath,
      grokBotBilling: { records: [bot("2026-11-02T10:20:00.000Z", 20)], sinceMs: Date.parse("2026-11-02T10:15:00.000Z"), untilMs: Date.parse("2026-11-02T11:00:00.000Z") },
    });
    const rows = (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(rows.at(-1).total_tokens, 30);
    assert.equal(rows.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("an availability answer without a page means billing items are not offered to the account (#1279)", async () => {
  const args = {
    cookie: "WorkosCursorSessionToken=fixture", sinceMs: Date.now() - DAY, untilMs: Date.now(),
    sleep: async () => {},
  };
  await assert.rejects(
    fetchCursorGrokBotBillingItems({ ...args, fetchImpl: async () => Response.json({ availability: "missing_team_id" }) }),
    (err) => err.code === "CURSOR_BILLING_UNAVAILABLE" && /missing_team_id/.test(err.message),
  );
  // Anything that is not exactly that shape stays an invalid response.
  for (const body of [
    { availability: "missing_team_id", data: [] },
    { availability: "available" },
    { availability: "MISSING_TEAM_ID" },
    { availability: "" },
    { availability: 1 },
    { items: [] },
  ]) {
    await assert.rejects(
      fetchCursorGrokBotBillingItems({ ...args, fetchImpl: async () => Response.json(body) }),
      (err) => err.code !== "CURSOR_BILLING_UNAVAILABLE" && /Invalid Cursor billing items response/.test(err.message),
      JSON.stringify(body),
    );
  }
});

test("missing_team_id after an earlier page is an interrupted read, not an unavailable account (#1279)", async () => {
  const untilMs = Date.now();
  const sinceMs = untilMs - 40 * DAY;
  let calls = 0;
  await assert.rejects(
    fetchCursorGrokBotBillingItems({
      cookie: "WorkosCursorSessionToken=fixture", sinceMs, untilMs, sleep: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? page([], "next") : Response.json({ availability: "missing_team_id" });
      },
    }),
    (err) => err.code !== "CURSOR_BILLING_UNAVAILABLE" && /Invalid Cursor billing items response/.test(err.message),
  );
  assert.equal(calls, 2);
  // A later window of a multi-window backfill is not the first response either.
  calls = 0;
  await assert.rejects(
    fetchCursorGrokBotBillingItems({
      cookie: "WorkosCursorSessionToken=fixture", sinceMs: untilMs - 70 * DAY, untilMs, sleep: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return calls === 1 ? page([]) : Response.json({ availability: "missing_team_id" });
      },
    }),
    (err) => err.code !== "CURSOR_BILLING_UNAVAILABLE" && /Invalid Cursor billing items response/.test(err.message),
  );
  assert.equal(calls, 2);
});
