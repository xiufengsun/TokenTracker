"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const {
  scanPiSession,
  discoverSessionFiles,
  buildSessionAnalytics,
  listSessionsForBrowser,
  summarizeSessions,
  sessionsToCsv,
  resolveSessionSidecarPath,
  resumeCommandFor,
  analyticsEntryStatKey,
} = require("../src/lib/session-analytics");
const { parsePiIncremental } = require("../src/lib/rollout");
const { piSessionDependencies, piSessionProbe, digestIssues, readPiSessions } = require("../src/lib/pi-session");
const { computeRowCost } = require("../src/lib/pricing");

const T0 = Date.UTC(2026, 9, 10, 12, 0, 0);
const SESSION_ID = "01a1bc31-0000-7000-8000-000000000001";
const SECRET = "private prompt, tool arguments and assistant body";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pi-sessions-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

// pi's v3 header carries no title; cwd is the only project signal.
function header({ id = SESSION_ID, cwd = "/repo/pi-app", parentSession } = {}) {
  return {
    type: "session",
    version: 3,
    id,
    timestamp: new Date(T0).toISOString(),
    cwd,
    ...(parentSession ? { parentSession } : {}),
  };
}

function user(id, time = T0, content = SECRET) {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date(time).toISOString(),
    message: { role: "user", content: [{ type: "text", text: content }], timestamp: time },
  };
}

// pi reports usage with `reasoning` (a subset of `output`) and `totalTokens`
// that already folds it in, which is what the hourly reader sums on.
function assistant({
  id,
  model = "claude-sonnet-4-5",
  provider = "anthropic",
  input = 100,
  output = 20,
  cacheRead = 0,
  cacheWrite = 0,
  totalTokens,
  time = T0 + 1000,
  tools = [],
} = {}) {
  const usage = { input, output, cacheRead, cacheWrite, reasoning: 0, cost: 0 };
  if (typeof totalTokens === "number") usage.totalTokens = totalTokens;
  const content = [
    { type: "text", text: SECRET },
    ...tools.map((name) => ({ type: "toolCall", name, arguments: { path: SECRET } })),
  ];
  return {
    type: "message",
    id,
    parentId: "parent",
    timestamp: new Date(time).toISOString(),
    message: {
      role: "assistant",
      provider,
      model,
      content,
      usage,
      timestamp: time,
    },
  };
}

function writeSession(home, fileName, records, { nested = [], cwdDir = "--repo-pi-app--" } = {}) {
  const dir = path.join(home, ".pi", "agent", "sessions", cwdDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, fileName);
  fs.writeFileSync(file, records.map(JSON.stringify).join("\n") + "\n");
  for (const child of nested) {
    // pi-subagents forks transcripts to <stem>/<hash>/run-N/session.jsonl.
    const childPath = path.join(file.replace(/\.jsonl$/i, ""), child.name);
    fs.mkdirSync(path.dirname(childPath), { recursive: true });
    fs.writeFileSync(childPath, child.records.map(JSON.stringify).join("\n") + "\n");
  }
  return file;
}

test("pi sessions count assistant usage once, fold nested subagents, and omit bodies", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({
      id: "aaaaaaaa",
      input: 100,
      output: 20,
      totalTokens: 120,
      tools: ["edit", "task"],
    }),
    // The same entry id replayed (tree re-write) must not count twice.
    assistant({ id: "aaaaaaaa", input: 100, output: 20, totalTokens: 120 }),
  ], {
    nested: [{
      name: "deadbeef/run-1/session.jsonl",
      records: [
        header({ id: "child-session", cwd: "/repo/pi-app" }),
        assistant({ id: "bbbbbbbb", input: 40, output: 10, totalTokens: 50, time: T0 + 5000 }),
      ],
    }],
  });

  const row = await scanPiSession(file);
  assert.ok(row);
  assert.equal(row.source, "pi");
  assert.equal(row.session_id, SESSION_ID);
  assert.equal(row.total_tokens, 170);
  assert.equal(row.turns, 1);
  assert.equal(row.edit_turns, 1);
  // One `task` tool call and one nested transcript: the nested count is the
  // floor, so the session observed exactly one child.
  assert.equal(row.subagent_calls, 1);
  assert.equal(row.model, "claude-sonnet-4-5");
  assert.equal(row.title, null);
  assert.equal(row.project_ref, "/repo/pi-app");
  assert.equal(JSON.stringify(row).includes(SECRET), false);

  const browser = listSessionsForBrowser([row]).sessions[0];
  assert.equal(browser.resume_command, `pi --session ${SESSION_ID}`);
  assert.equal(resumeCommandFor("pi", SESSION_ID), `pi --session ${SESSION_ID}`);

  const exported = JSON.stringify(summarizeSessions([row])) + sessionsToCsv([row]);
  for (const value of [SECRET, SESSION_ID, "/repo/pi-app"]) {
    assert.equal(exported.includes(value), false);
  }
});

test("pi discover + sidecar build finds sessions under an isolated home", async (t) => {
  const home = fixture(t);
  writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "cccccccc", input: 10, output: 5, totalTokens: 15 }),
  ]);

  const discovered = await discoverSessionFiles(home, { HOME: home }, { homedir: () => home });
  assert.equal(discovered.pi.length, 1);

  const sessions = await buildSessionAnalytics({ home, force: true });
  assert.equal(sessions.some((row) => row.source === "pi" && row.session_id === SESSION_ID), true);
  assert.equal(fs.existsSync(resolveSessionSidecarPath(home)), true);
});

test("pi session totals match the hourly sync parser for the same assistant rows", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "dddddddd", input: 80, output: 40, cacheRead: 10, cacheWrite: 5, totalTokens: 135 }),
  ]);
  const row = await scanPiSession(file);
  const queuePath = path.join(home, "queue.jsonl");
  await parsePiIncremental({
    sessionFiles: [file],
    cursors: {},
    queuePath,
    env: { HOME: home, TOKENTRACKER_PI_AGENT_DIR: path.join(home, ".pi", "agent") },
  });
  const queued = fs.readFileSync(queuePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(queued.length, 1);
  assert.equal(queued[0].total_tokens, row.total_tokens);
  assert.equal(queued[0].input_tokens, row.tokens.input_tokens);
  assert.equal(queued[0].output_tokens, row.tokens.output_tokens);
  assert.equal(queued[0].cached_input_tokens, row.tokens.cached_input_tokens);
  assert.equal(queued[0].cache_creation_input_tokens, row.tokens.cache_creation_input_tokens);
});

// The usage pi records outside its assistant messages, in the shape
// SessionManager writes it. `reasoning` is a subset of `output`.
function sideUsage(input, output) {
  return { input, output, cacheRead: 0, cacheWrite: 0, reasoning: output, totalTokens: input + output, cost: { total: 0 } };
}

function entry(type, id, seconds, fields) {
  return { type, id, parentId: "parent", timestamp: new Date(T0 + seconds * 1000).toISOString(), ...fields };
}

async function syncPi(home, file, cursors = {}) {
  const queuePath = path.join(home, "queue.jsonl");
  const result = await parsePiIncremental({
    sessionFiles: [file],
    cursors,
    queuePath,
    env: { HOME: home, TOKENTRACKER_PI_AGENT_DIR: path.join(home, ".pi", "agent") },
  });
  const lines = fs.existsSync(queuePath) ? fs.readFileSync(queuePath, "utf8").trim().split("\n") : [];
  // Append-only queue: the latest line of a bucket is its value.
  const latest = new Map();
  for (const row of lines.filter(Boolean).map((line) => JSON.parse(line))) {
    latest.set(`${row.source}|${row.model}|${row.hour_start}`, row);
  }
  return { result, rows: [...latest.values()] };
}

test("pi counts compaction, branch summary and usage entries the same in Usage and Sessions", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "a1", input: 100, output: 20, totalTokens: 120, tools: ["edit"] }),
    entry("compaction", "c1", 3, { summary: SECRET, usage: sideUsage(40, 10) }),
    // A fork replays the entry under the same id.
    entry("compaction", "c1", 3, { summary: SECRET, usage: sideUsage(40, 10) }),
    entry("branch_summary", "b1", 4, { summary: SECRET, usage: sideUsage(15, 5) }),
    entry("usage", "w1", 5, { kind: "cache_warm", provider: "openai", model: "gpt-5", usage: sideUsage(2, 1) }),
    // Written by older pi versions.
    entry("compaction", "c2", 6, { summary: SECRET }),
  ]);
  const row = await scanPiSession(file);
  const { rows } = await syncPi(home, file);

  assert.deepEqual(
    rows.map((queued) => [queued.source, queued.model, queued.total_tokens, queued.conversation_count]).sort(),
    [["pi-anthropic", "claude-sonnet-4-5", 190, 1], ["pi-openai", "gpt-5", 3, 0]],
  );
  assert.equal(row.total_tokens, 193);
  assert.deepEqual(row.model_usage.map((usage) => [usage.model, shares(usage)]), [
    ["claude-sonnet-4-5", [["anthropic", "pi-anthropic", 190]]],
    ["gpt-5", [["openai", "pi-openai", 3]]],
  ]);
  assert.equal(row.tokens.reasoning_output_tokens, 0);
  assert.equal(rows.reduce((sum, queued) => sum + queued.reasoning_output_tokens, 0), 0);
  assert.equal(row.turns, 1);
  assert.equal(row.model_usage.find((usage) => usage.model === "claude-sonnet-4-5").edit_turns, 1);
  assert.equal(JSON.stringify(row).includes(SECRET), false);
});

test("pi bills a compaction that a later sync reads to the model the session was on", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "a1", input: 100, output: 20, totalTokens: 120 }),
  ]);
  const cursors = {};
  await syncPi(home, file, cursors);
  fs.appendFileSync(file, `${JSON.stringify(entry("compaction", "c1", 3, { usage: sideUsage(40, 10) }))}\n`);
  const second = await syncPi(home, file, cursors);
  assert.deepEqual(second.rows.map((row) => [row.source, row.model, row.total_tokens, row.conversation_count]), [
    ["pi-anthropic", "claude-sonnet-4-5", 170, 1],
  ]);
  const third = await syncPi(home, file, cursors);
  assert.equal(third.result.eventsAggregated, 0);
  assert.equal((await scanPiSession(file)).total_tokens, 170);
});

test("pi does not count a subagent's usage again when the parent session reports it", async (t) => {
  // pi-subagents repeats the child's tokens in the parent as a `usage` entry,
  // and the child transcript is counted already.
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "a1", input: 100, output: 20, totalTokens: 120, tools: ["subagent"] }),
    entry("usage", "s1", 6, { kind: "subagent", provider: "openai", model: "gpt-5", usage: sideUsage(40, 10) }),
  ], {
    nested: [{
      name: "deadbeef/run-1/session.jsonl",
      records: [
        header({ id: "child-session" }),
        assistant({ id: "k1", provider: "openai", model: "gpt-5", input: 40, output: 10, totalTokens: 50, time: T0 + 5000 }),
      ],
    }],
  });
  assert.equal((await scanPiSession(file)).total_tokens, 170);
  const { rows } = await syncPi(home, file);
  assert.deepEqual(rows.map((row) => [row.source, row.total_tokens]), [["pi-anthropic", 120]]);
});

test("pi cache warming while idle does not extend the session", async (t) => {
  const home = fixture(t);
  const turn = [header(), user("u1"), assistant({ id: "a1", totalTokens: 120, time: T0 + 60_000 })];
  const warm = [5, 10, 15].map((minute) => entry("usage", `w${minute}`, minute * 60, {
    kind: "cache_warm", provider: "anthropic", model: "claude-sonnet-4-5", usage: sideUsage(0, 1),
  }));
  const row = await scanPiSession(writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [...turn, ...warm]));
  assert.equal(row.total_tokens, 123);
  assert.equal(row.active_ms, 60_000);
  assert.equal(row.ended_at, new Date(T0 + 60_000).toISOString());
});

test("stale pi session cache rebuilds once when pi_usage_version is missing", async (t) => {
  const home = fixture(t);
  writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "a1", totalTokens: 120 }),
    entry("compaction", "c1", 3, { usage: sideUsage(40, 10) }),
  ]);
  await buildSessionAnalytics({ home, force: true });

  const sidecarPath = resolveSessionSidecarPath(home);
  const cachedRows = fs.readFileSync(sidecarPath, "utf8").trim().split("\n").map(JSON.parse);
  for (const row of cachedRows) row.total_tokens = 120;
  fs.writeFileSync(sidecarPath, `${cachedRows.map(JSON.stringify).join("\n")}\n`);
  const metaPath = `${sidecarPath}.meta.json`;
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  delete meta.pi_usage_version;
  fs.writeFileSync(metaPath, `${JSON.stringify(meta)}\n`);

  const rebuilt = await buildSessionAnalytics({ home });
  assert.equal(rebuilt.find((row) => row.source === "pi").total_tokens, 170);
  assert.equal(JSON.parse(fs.readFileSync(metaPath, "utf8")).pi_usage_version, 1);
});

// What one Anthropic-routed turn of this fixture costs at the API rate, by the
// source the hourly queue gives that backend.
function anthropicCost(input = 10, output = 5, total = 15) {
  return computeRowCost({
    source: "pi-anthropic", model: "claude-sonnet-4-5",
    input_tokens: input, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    output_tokens: output, reasoning_output_tokens: 0, total_tokens: total,
  });
}
const shares = (row) => (row.backend_usage || []).map((part) => [part.backend, part.source, part.total_tokens]);

test("pi keeps every routed backend's tokens when one model is reached two ways", async (t) => {
  // pi is a router: the same model can go through Anthropic and through a
  // Copilot subscription, which do not cost the same. The model row keeps the
  // session's token totals whole and carries the split alongside, and each
  // share is billed by its own backend (#1078).
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "e1", provider: "anthropic", input: 10, output: 5, totalTokens: 15 }),
    assistant({ id: "e2", provider: "github-copilot", input: 20, output: 10, totalTokens: 30, time: T0 + 2000 }),
  ]);
  const row = await scanPiSession(file);
  assert.equal(row.total_tokens, 45);
  assert.equal(row.model_usage.length, 1);
  const [model] = row.model_usage;
  assert.equal(model.model, "claude-sonnet-4-5");
  assert.equal(model.total_tokens, 45);
  assert.deepEqual(shares(model), [
    ["anthropic", "pi-anthropic", 15],
    ["github-copilot", "pi-github-copilot", 30],
  ]);

  // The API turn at the API rate; the Copilot turn, which the Usage tab prices
  // as a subscription, at nothing — where the unsplit row billed all 45.
  assert.ok(anthropicCost() > 0);
  assert.equal(model.cost_usd, anthropicCost());
  assert.equal(row.cost_usd, anthropicCost());
  assert.ok(anthropicCost() < computeRowCost({ source: "pi", ...model, backend_usage: undefined }));

  // Each minute belongs to one backend and is priced by it.
  assert.deepEqual(row.usage_buckets.map((bucket) => [bucket.source, bucket.total_tokens, bucket.cost_usd > 0]), [
    ["pi-anthropic", 15, true],
    ["pi-github-copilot", 30, false],
  ]);
});

test("pi session whose every turn went through Copilot reads as the subscription, at no charge", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "c1", provider: "github-copilot", input: 20, output: 10, totalTokens: 30 }),
  ]);
  const row = await scanPiSession(file);
  assert.equal(row.total_tokens, 30);
  assert.equal(row.cost_usd, 0);
  assert.equal(row.model_usage[0].pricing.status, "free");
  assert.equal(row.model_usage[0].pricing.source, "subscription");
});

test("pi bills a date range by the backend that range went through", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "d1", provider: "anthropic", input: 10, output: 5, totalTokens: 15 }),
    assistant({ id: "d2", provider: "github-copilot", input: 20, output: 10, totalTokens: 30, time: T0 + 86_400_000 }),
  ]);
  const row = await scanPiSession(file);
  assert.ok(anthropicCost() > 0);
  assert.equal(row.total_tokens, 45);
  assert.equal(row.cost_usd, anthropicCost());

  // The range view rebuilds its model rows from the minute buckets, so the
  // backend has to come back out of those.
  const scoped = (from, to) => listSessionsForBrowser([row], { from, to }).sessions[0];
  const firstDay = scoped("2026-10-10", "2026-10-10");
  assert.equal(firstDay.total_tokens, 15);
  assert.equal(firstDay.cost_usd, anthropicCost());
  assert.deepEqual(shares(firstDay.model_usage[0]), [["anthropic", "pi-anthropic", 15]]);

  const secondDay = scoped("2026-10-11", "2026-10-11");
  assert.equal(secondDay.total_tokens, 30);
  assert.equal(secondDay.cost_usd, 0);
  assert.deepEqual(shares(secondDay.model_usage[0]), [["github-copilot", "pi-github-copilot", 30]]);
  assert.equal(secondDay.model_usage[0].pricing.source, "subscription");
});

test("pi keeps a total that carries reasoning tokens whole when a date range rebuilds the shares", async (t) => {
  // pi's totalTokens already contains its reasoning tokens. The minute bucket
  // stores that total; a range view that rebuilt the share from the other
  // columns would come up four tokens short, and bill them a second time as
  // a remainder at the record's source.
  const home = fixture(t);
  const turn = assistant({ id: "r1", provider: "github-copilot", input: 10, output: 5, totalTokens: 19 });
  turn.message.usage.reasoningTokens = 4;
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [header(), turn]);
  const row = await scanPiSession(file);
  assert.equal(row.total_tokens, 19);
  assert.deepEqual(shares(row.model_usage[0]), [["github-copilot", "pi-github-copilot", 19]]);

  const scoped = listSessionsForBrowser([row], { from: "2026-10-10", to: "2026-10-10" }).sessions[0];
  assert.equal(scoped.total_tokens, 19);
  assert.deepEqual(shares(scoped.model_usage[0]), [["github-copilot", "pi-github-copilot", 19]]);
  assert.equal(scoped.model_usage[0].pricing.source, "subscription");
  assert.equal(scoped.cost_usd, 0);
  assert.equal(scoped.cost_is_partial, false);
});

test("pi marks a session's cost as a lower bound when any routed share has no price", async (t) => {
  // Most of an unknown model's tokens through Copilot, which prices anything
  // at nothing, and a few through the API, where an unknown model has no rate.
  // The estimate is incomplete all the same.
  const home = fixture(t);
  const lines = (model) => [
    header(),
    assistant({ id: "u1", model, provider: "anthropic", input: 40, output: 0, totalTokens: 40 }),
    assistant({ id: "u2", model, provider: "github-copilot", input: 60, output: 0, totalTokens: 60, time: T0 + 2000 }),
  ];
  const unknown = await scanPiSession(writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, lines("mystery-model-9")));
  assert.deepEqual(shares(unknown.model_usage[0]), [
    ["anthropic", "pi-anthropic", 40],
    ["github-copilot", "pi-github-copilot", 60],
  ]);
  // One share unpriced and one free: no single card describes the row.
  assert.equal(unknown.model_usage[0].pricing, null);
  assert.equal(unknown.cost_usd, 0);
  assert.equal(unknown.cost_is_partial, true);

  // The same two turns of a model the API does price: complete, and again no
  // single card, since one share is priced and the other free.
  const known = await scanPiSession(writeSession(home, `2026-10-10T13-00-00-000Z_${SESSION_ID}.jsonl`, lines("claude-sonnet-4-5")));
  assert.equal(known.model_usage[0].pricing, null);
  assert.equal(known.cost_is_partial, false);

  // Through the API alone the unknown model has the one card, and it says so.
  const apiOnly = await scanPiSession(writeSession(home, `2026-10-10T14-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "u3", model: "mystery-model-9", provider: "anthropic", input: 40, output: 0, totalTokens: 40 }),
  ]));
  assert.deepEqual([apiOnly.model_usage[0].pricing.status, apiOnly.cost_is_partial], ["unpriced", true]);
});

test("pi backend shares survive the sidecar and price the same on the way back", async (t) => {
  const home = fixture(t);
  writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "s1", provider: "anthropic", input: 10, output: 5, totalTokens: 15 }),
    assistant({ id: "s2", provider: "github-copilot", input: 20, output: 10, totalTokens: 30, time: T0 + 2000 }),
  ]);
  const sessions = await buildSessionAnalytics({ home, force: true });
  const row = sessions.find((candidate) => candidate.source === "pi");
  assert.ok(row);
  assert.equal(row.total_tokens, 45);
  assert.deepEqual(shares(row.model_usage[0]), [
    ["anthropic", "pi-anthropic", 15],
    ["github-copilot", "pi-github-copilot", 30],
  ]);
  assert.equal(row.cost_usd, anthropicCost());
  assert.ok(row.usage_buckets.every((bucket) => typeof bucket.source === "string"));

  // The by-model summary bills the same way as the session.
  const expectedShares = [
    ["anthropic", "pi-anthropic", 15],
    ["github-copilot", "pi-github-copilot", 30],
  ];
  const summary = summarizeSessions([row]);
  assert.equal(summary.summary.cost_usd, anthropicCost());
  assert.deepEqual(summary.by_model.map((model) => [model.model, model.cost_usd, model.total_tokens]), [
    ["claude-sonnet-4-5", anthropicCost(), 45],
  ]);

  // A warm read comes from the sidecar as it was written, and bills the same.
  const warm = await buildSessionAnalytics({ home });
  const warmRow = warm.find((candidate) => candidate.source === "pi");
  assert.deepEqual(shares(warmRow.model_usage[0]), expectedShares);
  const warmSummary = summarizeSessions([warmRow]);
  assert.equal(warmSummary.summary.cost_usd, anthropicCost());
  assert.deepEqual(warmSummary.by_model.map((model) => [model.model, model.cost_usd, model.total_tokens]), [
    ["claude-sonnet-4-5", anthropicCost(), 45],
  ]);
});

test("pi turns without a recorded backend are priced as before", async (t) => {
  // Older pi formats carry no provider: no share, and the record's own source prices it.
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "n1", provider: null, input: 10, output: 5, totalTokens: 15 }),
  ]);
  const row = await scanPiSession(file);
  assert.equal(row.model_usage[0].backend_usage, undefined);
  assert.ok(row.usage_buckets.every((bucket) => bucket.source === undefined));
  assert.equal(row.cost_usd, computeRowCost({
    source: "pi", model: "claude-sonnet-4-5", input_tokens: 10, cached_input_tokens: 0,
    cache_creation_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0, total_tokens: 15,
  }));
});

// What a scan before the version bump left on disk: the rows as this version
// writes them, without what this version added, stamped with the version
// before. Returns the sidecar as written.
function stampRowsAsPreviousVersion(home, rows) {
  const sidecar = resolveSessionSidecarPath(home);
  const older = rows.map((row) => {
    const copy = JSON.parse(JSON.stringify(row));
    copy.version = 32;
    for (const model of copy.model_usage || []) delete model.backend_usage;
    for (const bucket of copy.usage_buckets || []) {
      delete bucket.source;
      delete bucket.backend;
    }
    return copy;
  });
  fs.writeFileSync(sidecar, `${older.map(JSON.stringify).join("\n")}\n`);
  const metaPath = `${sidecar}.meta.json`;
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  fs.writeFileSync(metaPath, `${JSON.stringify({ ...meta, version: 32 })}\n`);
  return fs.readFileSync(sidecar, "utf8");
}

const piRows = (rows) => rows.filter((row) => row.source === "pi");

test("an incomplete first rescan after a version bump serves the previous version's pi rows", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "v1", provider: "anthropic", input: 10, output: 5, totalTokens: 15 }),
  ]);
  assert.equal(piRows(await buildSessionAnalytics({ home, force: true })).length, 1);
  const sidecar = resolveSessionSidecarPath(home);
  const kept = stampRowsAsPreviousVersion(home, await buildSessionAnalytics({ home, force: true }));

  // A nested tree one level past the depth bound: the way to make a pi scan
  // incomplete that holds on every platform. Before, the rows on disk were the
  // previous version's and none were served, so the Sessions page lost every
  // pi session until a scan happened to succeed.
  fs.mkdirSync(path.join(file.replace(/\.jsonl$/i, ""), ...Array(25).fill("l")), { recursive: true });
  const partial = await buildSessionAnalytics({ home });
  assert.equal(partial.skippedFiles > 0, true);
  assert.equal(fs.existsSync(`${sidecar}.meta.json.pi-incomplete`), true);
  assert.equal(fs.readFileSync(sidecar, "utf8"), kept, "an incomplete rescan must not overwrite the last complete scan");
  assert.equal(piRows(partial).length, 1, "the whole inventory is served while the rescan is incomplete");
  assert.equal(piRows(partial)[0].version, 32);
  assert.equal(piRows(partial)[0].cost_usd, anthropicCost());

  // The rescan is retried until it succeeds, and what it finds replaces them.
  fs.rmSync(path.join(file.replace(/\.jsonl$/i, ""), "l"), { recursive: true, force: true });
  const recovered = await buildSessionAnalytics({ home });
  assert.equal(piRows(recovered).length, 1);
  assert.equal(piRows(recovered)[0].version, 33);
  assert.equal(fs.existsSync(`${sidecar}.meta.json.pi-incomplete`), false);
  assert.notEqual(fs.readFileSync(sidecar, "utf8"), kept);
});

test("an unreadable sessions directory after a version bump serves the previous version's rows", async (t) => {
  const home = fixture(t);
  writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "v2", provider: "anthropic", input: 10, output: 5, totalTokens: 15 }),
  ]);
  assert.equal(piRows(await buildSessionAnalytics({ home, force: true })).length, 1);
  const sidecar = resolveSessionSidecarPath(home);
  const kept = stampRowsAsPreviousVersion(home, await buildSessionAnalytics({ home, force: true }));

  const sessionsDir = path.join(home, ".pi", "agent", "sessions");
  let served = null;
  let denied = null;
  fs.chmodSync(sessionsDir, 0o000);
  try {
    served = await buildSessionAnalytics({ home });
  } finally {
    // Restored here rather than in t.after: the fixture's own after hook
    // removes the home, and a 000 directory inside it makes that removal fail.
    try {
      fs.readdirSync(sessionsDir);
    } catch (error) {
      denied = error;
    }
    fs.chmodSync(sessionsDir, 0o755);
  }
  if (denied?.code !== "EACCES") {
    t.skip(`permissions are not enforced for this user (${denied?.code || "readable"})`);
    return;
  }
  assert.equal(piRows(served).length, 1, "the last complete inventory is served for as long as discovery is incomplete");
  assert.equal(piRows(served)[0].cost_usd, anthropicCost());
  assert.equal(fs.readFileSync(sidecar, "utf8"), kept);
});

test("pi bills a time-priced model by the hour of each routed minute", async (t) => {
  // deepseek-v4.1-flash is priced by the hour: off-peak is half the rate. A
  // model row has no hour of its own, so one timestamp for the whole row
  // would charge every minute at that hour's rate.
  const home = fixture(t);
  // A Tuesday: at the weekend every hour is off-peak.
  const peak = Date.UTC(2026, 9, 13, 2, 0, 0);
  const offPeak = Date.UTC(2026, 9, 13, 12, 0, 0);
  const unrecorded = Date.UTC(2026, 9, 14, 12, 0, 0);
  const file = writeSession(home, `2026-10-13T02-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    assistant({ id: "h1", model: "deepseek-v4.1-flash", provider: "deepseek", input: 1_000_000, output: 0, totalTokens: 1_000_000, time: peak }),
    assistant({ id: "h2", model: "deepseek-v4.1-flash", provider: "deepseek", input: 1_000_000, output: 0, totalTokens: 1_000_000, time: offPeak }),
    assistant({ id: "h3", model: "deepseek-v4.1-flash", provider: "github-copilot", input: 1_000_000, output: 0, totalTokens: 1_000_000, time: offPeak + 60_000 }),
    assistant({ id: "h4", model: "deepseek-v4.1-flash", provider: null, input: 1_000_000, output: 0, totalTokens: 1_000_000, time: unrecorded }),
  ]);
  // What the hourly queue charges for each of those minutes.
  const minute = (at, source) => computeRowCost({
    source, model: "deepseek-v4.1-flash", hour_start: new Date(at).toISOString(),
    input_tokens: 1_000_000, cached_input_tokens: 0, cache_creation_input_tokens: 0,
    output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 1_000_000,
  });
  const atPeak = minute(peak, "pi-deepseek");
  const offPeakRate = minute(offPeak, "pi-deepseek");
  const unrecordedRate = minute(unrecorded, "pi");
  assert.ok(atPeak > 0 && offPeakRate < atPeak && unrecordedRate < atPeak);

  const row = await scanPiSession(file);
  assert.equal(row.total_tokens, 4_000_000);
  assert.equal(row.cost_usd, atPeak + offPeakRate + unrecordedRate);
  assert.equal(row.model_usage[0].cost_usd, row.cost_usd);

  // Each minute carries its own hour, and its cost says so.
  assert.deepEqual(row.usage_buckets.map((bucket) => [bucket.source, bucket.cost_usd]), [
    ["pi-deepseek", atPeak],
    ["pi-deepseek", offPeakRate],
    ["pi-github-copilot", 0],
    [undefined, unrecordedRate],
  ]);
  const scoped = listSessionsForBrowser([row], { from: "2026-10-14", to: "2026-10-14" });
  assert.equal(scoped.sessions[0].total_tokens, 1_000_000);
  assert.equal(scoped.sessions[0].cost_usd, unrecordedRate);
  assert.equal(scoped.sessions[0].model_usage[0].cost_usd, unrecordedRate);
});

test("a model reached through backends with different rates shows no single rate card", async (t) => {
  for (const provider of ["anthropic", null]) {
    const home = fixture(t);
    const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
      header(),
      assistant({ id: "r1", provider, input: 1_000_000, output: 0, totalTokens: 1_000_000 }),
      assistant({ id: "r2", provider: "github-copilot", input: 2_000_000, output: 0, totalTokens: 2_000_000, time: T0 + 2000 }),
    ]);
    const row = await scanPiSession(file);
    const [model] = row.model_usage;

    // The API or unrecorded share costs $3 and the Copilot share is free.
    assert.equal(model.cost_usd, 3);
    assert.equal(model.pricing, null);
    assert.equal(summarizeSessions([row]).by_model[0].cost_usd, 3);
  }
});

test("pi shows the one rate card when every routed share has the same one", async (t) => {
  const home = fixture(t);
  const lines = (provider) => [
    header(),
    assistant({ id: "s1", provider, input: 10, output: 5, totalTokens: 15 }),
    assistant({ id: "s2", provider, input: 20, output: 10, totalTokens: 30, time: T0 + 2000 }),
  ];
  // Two API turns: the API card, with its rate.
  const api = await scanPiSession(writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, lines("anthropic")));
  assert.deepEqual([api.model_usage[0].pricing.status, api.model_usage[0].pricing.input], ["priced", 3]);

  // Two Copilot turns: the subscription card, as before.
  const subscription = await scanPiSession(writeSession(home, `2026-10-10T13-00-00-000Z_${SESSION_ID}.jsonl`, lines("github-copilot")));
  assert.deepEqual(
    [subscription.model_usage[0].pricing.status, subscription.model_usage[0].pricing.source],
    ["free", "subscription"],
  );
});

test("resumeCommandFor rejects unsafe pi session ids", () => {
  assert.equal(resumeCommandFor("pi", "abc; rm -rf /"), null);
  assert.equal(resumeCommandFor("pi", "../escape"), null);
  assert.equal(resumeCommandFor("pi", SESSION_ID), `pi --session ${SESSION_ID}`);
});

test("pi fork copies that reuse entry ids count tokens once across Sessions", async (t) => {
  const home = fixture(t);
  const parentRecords = [
    header({ id: SESSION_ID }),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 100, output: 20, totalTokens: 120 }),
  ];
  const forkId = "01a1bc31-0000-7000-8000-000000000002";
  const parentFile = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, parentRecords);
  writeSession(home, `2026-10-10T13-00-00-000Z_${forkId}.jsonl`, [
    // pi --fork replays the parent transcript, then adds new work.
    ...parentRecords.slice(1),
    user("u2", T0 + 3_600_000),
    assistant({ id: "bbbbbbbb", input: 100, output: 20, totalTokens: 120, time: T0 + 3_601_000 }),
  ], { cwdDir: "--repo-pi-app--" });

  const sessions = await buildSessionAnalytics({ home, force: true });
  const piRows = sessions.filter((row) => row.source === "pi");
  assert.equal(piRows.length, 2);
  const sessionTokens = piRows.reduce((sum, row) => sum + row.total_tokens, 0);
  assert.equal(sessionTokens, 240);

  const queuePath = path.join(home, "queue.jsonl");
  await parsePiIncremental({
    sessionFiles: [parentFile, ...fs.readdirSync(path.dirname(parentFile))
      .filter((name) => name.endsWith(".jsonl") && name.includes(forkId))
      .map((name) => path.join(path.dirname(parentFile), name))],
    cursors: {},
    queuePath,
    env: { HOME: home, TOKENTRACKER_PI_AGENT_DIR: path.join(home, ".pi", "agent") },
  });
  const queued = fs.readFileSync(queuePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const hourlyTokens = queued.reduce((sum, row) => sum + row.total_tokens, 0);
  assert.equal(hourlyTokens, 240);
  assert.equal(sessionTokens, hourlyTokens);
});

test("pi session_info renames the session and an empty name clears it", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 10, output: 2, totalTokens: 12 }),
    {
      type: "session_info",
      id: "n1",
      parentId: "aaaaaaaa",
      timestamp: new Date(T0 + 2000).toISOString(),
      name: "  Fix importer retry loop  ",
    },
  ]);
  const row = await scanPiSession(file);
  assert.equal(row.title, "Fix importer retry loop");

  const cleared = writeSession(home, `2026-10-10T12-05-00-000Z_${SESSION_ID}-2.jsonl`, [
    header({ id: `${SESSION_ID}-2` }),
    user("u1"),
    assistant({ id: "bbbbbbbb", input: 10, output: 2, totalTokens: 12 }),
    { type: "session_info", id: "n2", parentId: "bbbbbbbb", timestamp: new Date(T0 + 2000).toISOString(), name: "   " },
  ]);
  const clearedRow = await scanPiSession(cleared);
  assert.equal(clearedRow.title, null);
});

test("pi model_change names the backend for a usage row without its own model", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    {
      type: "model_change",
      id: "m1",
      parentId: "u1",
      timestamp: new Date(T0 + 500).toISOString(),
      provider: "openrouter",
      modelId: "deepseek-v4-pro",
    },
    {
      type: "message",
      id: "aaaaaaaa",
      parentId: "m1",
      timestamp: new Date(T0 + 1000).toISOString(),
      message: {
        role: "assistant",
        provider: "openrouter",
        content: [{ type: "text", text: SECRET }],
        usage: { input: 30, output: 6, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, totalTokens: 36 },
        timestamp: T0 + 1000,
      },
    },
  ]);
  const row = await scanPiSession(file);
  assert.equal(row.model, "deepseek-v4-pro");
  assert.equal(row.total_tokens, 36);
});

test("pi duplicate entry ids do not inflate turns, retries, or subagent calls", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 10, output: 2, totalTokens: 12, tools: ["task"] }),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 10, output: 2, totalTokens: 12, tools: ["task"] }),
  ]);
  const row = await scanPiSession(file);
  assert.equal(row.total_tokens, 12);
  assert.equal(row.turns, 1);
  assert.equal(row.retry_turns, 0);
  // The replayed `task` call must not count a second child.
  assert.equal(row.subagent_calls, 1);
  assert.equal(row.subagent_types.task, 1);
});

test("pi nested child transcripts do not steal parent edit attribution", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({
      id: "aaaaaaaa",
      model: "claude-sonnet-4-5",
      input: 50,
      output: 10,
      totalTokens: 60,
      tools: ["edit"],
    }),
  ], {
    nested: [{
      name: "deadbeef/run-1/session.jsonl",
      records: [
        header({ id: "child-session" }),
        assistant({
          id: "bbbbbbbb",
          model: "gpt-5",
          input: 20,
          output: 5,
          totalTokens: 25,
          time: T0 + 5000,
          tools: [],
        }),
      ],
    }],
  });
  const row = await scanPiSession(file);
  assert.equal(row.edit_turns, 1);
  const claude = row.model_usage.find((m) => m.model === "claude-sonnet-4-5");
  const gpt = row.model_usage.find((m) => m.model === "gpt-5");
  assert.equal(claude.edit_turns, 1);
  assert.equal(gpt.edit_turns, 0);
});

test("pi entry stat key covers nested transcripts, so a child change rescans the batch", async (t) => {
  // The overall sidecar signature already includes piSessionDependencies, but
  // per-entry reuse compares analyticsEntryStatKey alone. Without the nested
  // transcripts in that key a child that gained usage would reuse old rows.
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 10, output: 2, totalTokens: 12 }),
  ], {
    nested: [{
      name: "deadbeef/run-1/session.jsonl",
      records: [header({ id: "child-session" }), assistant({ id: "bbbbbbbb", input: 5, output: 1, totalTokens: 6, time: T0 + 5000 })],
    }],
  });

  const before = analyticsEntryStatKey("pi", [file]);
  assert.equal(typeof before, "string");
  assert.match(before, /\|metadata:/);

  const nestedPath = path.join(file.replace(/\.jsonl$/i, ""), "deadbeef", "run-1", "session.jsonl");
  fs.appendFileSync(nestedPath, JSON.stringify(assistant({ id: "cccccccc", input: 100, output: 20, totalTokens: 120, time: T0 + 9000 })) + "\n");

  const after = analyticsEntryStatKey("pi", [file]);
  assert.notEqual(after, before, "a nested transcript change must move the pi entry stat key");

  const sessions = await buildSessionAnalytics({ home, force: true });
  const row = sessions.find((r) => r.source === "pi" && r.session_id === SESSION_ID);
  assert.equal(row.total_tokens, 138);
});

test("pi discovery yields no files and no incomplete entries when the install is absent", async (t) => {
  const home = fixture(t);
  const incomplete = [];
  const discovered = await discoverSessionFiles(home, { HOME: home }, { homedir: () => home, incomplete });
  assert.deepEqual(discovered.pi, []);
  assert.deepEqual(discovered.incomplete, []);
});

test("pi ignores an out-of-range message timestamp and uses the entry envelope instead", async (t) => {
  // A hand-edited or buggy transcript must not take the whole pi batch down:
  // new Date(1e21).toISOString() throws RangeError, so the value is rejected and
  // the entry's ISO timestamp is used.
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    {
      type: "message",
      id: "aaaaaaaa",
      parentId: "parent",
      timestamp: new Date(T0 + 1000).toISOString(),
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        content: [],
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, totalTokens: 12 },
        timestamp: 1e21,
      },
    },
  ]);
  const row = await scanPiSession(file);
  assert.equal(row.total_tokens, 12);
  assert.equal(row.ended_at, new Date(T0 + 1000).toISOString());
});

test("pi counts an edit made only inside a nested subagent transcript", async (t) => {
  // The session's only edit happened in a child. The parent's own turn stays
  // unmarked, but the session must not read as unproductive.
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 50, output: 10, totalTokens: 60, tools: [] }),
  ], {
    nested: [{
      name: "deadbeef/run-1/session.jsonl",
      records: [
        header({ id: "child-session" }),
        user("cu1", T0 + 4000),
        assistant({ id: "bbbbbbbb", model: "gpt-5", input: 20, output: 5, totalTokens: 25, time: T0 + 5000, tools: ["edit"] }),
      ],
    }],
  });
  const row = await scanPiSession(file);
  assert.equal(row.edit_turns, 1);
  assert.equal(row.turns, 1);
  const gpt = row.model_usage.find((m) => m.model === "gpt-5");
  assert.equal(gpt.edit_turns, 1);
  assert.equal(row.model_usage.find((m) => m.model === "claude-sonnet-4-5").edit_turns, 0);
});

test("pi assigns replayed entries to the originating session across projects", async (t) => {
  // The fork lives in a cwd dir that sorts before the parent's, so a
  // path-ordered batch would let the fork claim the parent's entry ids and leave
  // the parent looking empty. Start-time ordering must win over path order.
  const home = fixture(t);
  const parentRecords = [
    header({ cwd: "/repo/zzz-parent" }),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 100, output: 20, totalTokens: 120 }),
  ];
  writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, parentRecords, { cwdDir: "--repo-zzz-parent--" });
  const forkId = "01a1bc31-0000-7000-8000-000000000003";
  writeSession(home, `2026-10-10T14-00-00-000Z_${forkId}.jsonl`, [
    header({ id: forkId, cwd: "/repo/aaa-fork", parentSession: SESSION_ID }),
    ...parentRecords.slice(1),
  ], { cwdDir: "--repo-aaa-fork--" });

  const sessions = await buildSessionAnalytics({ home, force: true });
  const parent = sessions.find((row) => row.session_id === SESSION_ID);
  assert.ok(parent, "the originating session must still be listed");
  assert.equal(parent.total_tokens, 120);
  assert.equal(parent.turns, 1);
});

test("pi nested discovery survives a symlink cycle back to an ancestor", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 10, output: 2, totalTokens: 12 }),
  ], {
    nested: [{
      name: "deadbeef/run-1/session.jsonl",
      records: [header({ id: "child-session" }), assistant({ id: "bbbbbbbb", input: 5, output: 1, totalTokens: 6 })],
    }],
  });
  // Link the nested transcript's own dir back above the sessions root, so a walk
  // that crosses links would both loop and fold every other session's
  // transcripts into this one.
  const nestedDir = path.join(file.replace(/\.jsonl$/i, ""), "deadbeef");
  const sessionsRoot = path.join(home, ".pi", "agent", "sessions");
  try {
    fs.symlinkSync(sessionsRoot, path.join(nestedDir, "loop"), "dir");
  } catch (error) {
    t.skip(`symlinks unavailable on this platform: ${error?.code}`);
    return;
  }
  const row = await scanPiSession(file);
  assert.ok(row);
  assert.equal(row.total_tokens, 18);
  // The cycle test must not just check tokens: the link also has to stay out of
  // the subagent accounting, or a foreign transcript silently joins this session.
  assert.equal(row.subagent_calls, 1);
  assert.deepEqual(row.subagent_types, { session: 1 });

  // The same containment has to hold for the dependency list that feeds the
  // cache signature. It carries the stem directory itself as well, so a child
  // that appears but cannot be listed still moves the signature.
  const deps = piSessionDependencies([file]);
  assert.deepEqual(
    deps.sort(),
    [file, path.join(file.replace(/\.jsonl$/i, "")), path.join(file.replace(/\.jsonl$/i, ""), "deadbeef", "run-1", "session.jsonl")].sort(),
  );
});

test("pi rejects a symlinked stem directory instead of folding another session into it", async (t) => {
  const home = fixture(t);
  // Another session owns the transcripts under the linked stem.
  const ownerFile = writeSession(home, `2026-10-10T11-00-00-000Z_01a1bc31-0000-7000-8000-000000000004.jsonl`, [
    header({ id: "01a1bc31-0000-7000-8000-000000000004", cwd: "/repo/owner" }),
    assistant({ id: "owner1", input: 900, output: 100, totalTokens: 1000 }),
  ], {
    cwdDir: "--repo-owner--",
    nested: [{
      name: "deadbeef/run-1/session.jsonl",
      records: [header({ id: "owner-child" }), assistant({ id: "owner2", input: 400, output: 100, totalTokens: 500 })],
    }],
  });
  assert.equal((await scanPiSession(ownerFile)).total_tokens, 1500);

  // This session's stem is a bare link to that owner's stem directory.
  const mine = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 10, output: 2, totalTokens: 12 }),
  ]);
  const ownerStem = path.join(path.dirname(ownerFile), path.basename(ownerFile, ".jsonl"));
  const myStem = mine.replace(/\.jsonl$/i, "");
  try {
    fs.symlinkSync(ownerStem, myStem, "dir");
  } catch (error) {
    t.skip(`symlinks unavailable on this platform: ${error?.code}`);
    return;
  }

  const row = await scanPiSession(mine);
  assert.equal(row.total_tokens, 12, "the linked session's 1500 tokens must stay with its owner");
  assert.equal(row.subagent_calls, 0);
  // The link itself stays a dependency, so re-pointing or removing it busts the cache.
  assert.equal(piSessionDependencies([mine]).includes(myStem), true);
});

test("pi keeps a renamed parent ahead of its timestamped fork", async (t) => {
  // The parent was renamed, so its file name carries no start time. Its fork is
  // named normally and would sort first on the filename alone.
  const home = fixture(t);
  const parentRecords = [
    header({ id: SESSION_ID, cwd: "/repo/pi-app" }),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 100, output: 20, totalTokens: 120 }),
  ];
  const renamedParent = writeSession(home, `${SESSION_ID}.jsonl`, parentRecords);
  const forkId = "01a1bc31-0000-7000-8000-000000000005";
  writeSession(home, `2026-10-10T13-00-00-000Z_${forkId}.jsonl`, [
    header({ id: forkId, parentSession: SESSION_ID }),
    ...parentRecords.slice(1),
  ]);

  const sessions = await buildSessionAnalytics({ home, force: true });
  const parent = sessions.find((row) => row.session_id === SESSION_ID);
  assert.ok(parent, "a renamed parent must still claim its own transcript");
  assert.equal(parent.total_tokens, 120);
});

test("pi reports an unreadable nested transcript through the entry stat key", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 10, output: 2, totalTokens: 12 }),
  ], {
    nested: [{
      name: "deadbeef/run-1/session.jsonl",
      records: [header({ id: "child-session" }), assistant({ id: "bbbbbbbb", input: 5, output: 1, totalTokens: 6 })],
    }],
  });
  const runDir = path.join(file.replace(/\.jsonl$/i, ""), "deadbeef", "run-1");
  const clean = analyticsEntryStatKey("pi", [file]);
  assert.equal(clean.includes("|issues:"), false);

  fs.chmodSync(runDir, 0o000);
  let unreadable = null;
  let dirty = null;
  try {
    fs.readdirSync(runDir);
  } catch (error) {
    unreadable = error;
    dirty = analyticsEntryStatKey("pi", [file]);
  } finally {
    // Restored here rather than in t.after: the fixture's own after hook removes
    // the home, and a 000 directory inside it makes that removal fail.
    fs.chmodSync(runDir, 0o755);
  }
  if (unreadable?.code !== "EACCES") {
    t.skip(`permissions are not enforced for this user (${unreadable?.code || "readable"})`);
    return;
  }
  assert.match(dirty, /\|issues:unreadable-EACCES/);
  assert.notEqual(dirty, clean, "an unreadable child must not reuse cached pi rows");
});

test("pi reports a depth-truncated nested tree instead of dropping it silently", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 10, output: 2, totalTokens: 12 }),
  ], {
    // Three levels under the stem, which is pi-subagents' real layout: the
    // shallowest tree that can pass the bound while still having a child below
    // it. Depth is injected, so this asserts the behaviour without building a
    // path long enough to trip Windows' MAX_PATH before the bound engages.
    nested: [{
      name: "a/b/c/session.jsonl",
      records: [header({ id: "deep-child" }), assistant({ id: "cccccccc", input: 5, output: 1, totalTokens: 6 })],
    }],
  });

  const truncated = piSessionProbe([file], { maxDepth: 2 });
  assert.equal(digestIssues(truncated.issues).includes("depth-truncated"), true,
    "hitting the bound must be reported, not returned as a short inventory");
  // A shallower bound that still covers the layout finds the child instead.
  assert.equal(piSessionProbe([file], { maxDepth: 3 }).deps.includes(file), true);
  await assert.rejects(() => readPiSessions([file], { maxDepth: 2 }), /pi inventory incomplete/);
});

test("pi nested discovery ignores a symlink without counting foreign transcripts", async (t) => {
  const home = fixture(t);
  const file = writeSession(home, `2026-10-10T12-00-00-000Z_${SESSION_ID}.jsonl`, [
    header(),
    user("u1"),
    assistant({ id: "aaaaaaaa", input: 10, output: 2, totalTokens: 12 }),
  ], {
    nested: [{
      name: "deadbeef/run-1/session.jsonl",
      records: [header({ id: "child-session" }), assistant({ id: "bbbbbbbb", input: 5, output: 1, totalTokens: 6 })],
    }],
  });
  // A sibling project's session dir linked into this session's nested tree must
  // not be folded in: that would move another session's tokens here.
  const other = writeSession(home, `2026-10-10T11-00-00-000Z_01a1bc31-0000-7000-8000-000000000009.jsonl`, [
    header({ id: "01a1bc31-0000-7000-8000-000000000009", cwd: "/repo/other" }),
    assistant({ id: "cccccccc", input: 500, output: 100, totalTokens: 600 }),
  ], { cwdDir: "--repo-other--" });
  const nestedDir = path.join(file.replace(/\.jsonl$/i, ""), "deadbeef");
  try {
    fs.symlinkSync(path.dirname(other), path.join(nestedDir, "other-project"), "dir");
  } catch (error) {
    t.skip(`symlinks unavailable on this platform: ${error?.code}`);
    return;
  }
  const row = await scanPiSession(file);
  assert.equal(row.total_tokens, 18, "the foreign session's 600 tokens must not land here");
  assert.equal(row.subagent_calls, 1);
  assert.deepEqual(row.subagent_types, { session: 1 });
});
