"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { readCodexDays, dailyTotals } = require("../src/lib/codex-reconciliation");
const { createLocalApiHandler } = require("../src/lib/local-api");

function fakeServer() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => { child.killed = true; };
  const requests = [];
  child.stdin.on("data", (chunk) => requests.push(JSON.parse(chunk)));
  return { child, requests, options: { command: ["codex"], launch: () => child } };
}

test("requests only usage after initialization, handles fragmented RPC and drops extra fields", async () => {
  const { child, requests, options } = fakeServer();
  const pending = readCodexDays(options);
  assert.deepEqual(requests.map((r) => r.method), ["initialize"]);
  child.stdout.write('{"id":1,"result":{}}\n{"method":"notice"}\n{"id":');
  assert.deepEqual(requests.slice(1), [
    { method: "initialized" },
    { id: 2, method: "account/usage/read", params: null },
  ]);
  child.stdout.write('2,"result":{"dailyUsageBuckets":[{"startDate":"2026-06-18","tokens":50,"extra":"private"}]}}\n');
  assert.deepEqual(await pending, { counts: new Map([["2026-06-18", 50]]) });
  assert.equal(child.killed, true);
});

test("missing CLI, timeout, sign-in errors and malformed buckets fail without exposing diagnostics", async () => {
  assert.deepEqual(await readCodexDays({ command: null }), { error: "missing" });
  const slow = fakeServer();
  assert.deepEqual(await readCodexDays({ ...slow.options, timeout: 5 }), { error: "timeout" });
  assert.equal(slow.child.killed, true);
  for (const response of [
    { error: { message: "private" } },
    { result: { dailyUsageBuckets: null } },
    { result: { dailyUsageBuckets: [{ startDate: "2026-02-31", tokens: 1 }] } },
    { result: { dailyUsageBuckets: [{ startDate: "2026-02-01", tokens: -1 }] } },
  ]) {
    const { child, options } = fakeServer();
    const pending = readCodexDays(options);
    child.stdout.write('{"id":1,"result":{}}\n' + JSON.stringify({ id: 2, ...response }) + "\n");
    assert.deepEqual(await pending, { error: "unavailable" });
  }
});

test("UTC date union preserves absent records, explicit zero and the incomplete day", () => {
  const rows = [
    { source: "codex", hour_start: "2026-06-19T07:30:00+08:00", total_tokens: 12 },
    { source: "codex", hour_start: "2026-06-18T00:00:00Z", total_tokens: 8 },
    { source: "codex", hour_start: "2026-06-19T00:00:00Z", total_tokens: 0 },
    { source: "claude", hour_start: "2026-06-17T00:00:00Z", total_tokens: 10 },
  ];
  const counts = new Map([["2026-06-18", 10], ["2026-06-17", 0]]);
  assert.deepEqual(dailyTotals(rows, counts, new Date("2026-06-19T06:00:00Z")), [
    { day: "2026-06-19", official: null, local: 0, complete: false },
    { day: "2026-06-18", official: 10, local: 20, complete: true },
    { day: "2026-06-17", official: 0, local: null, complete: true },
  ]);
});

test("reconciliation requires a local authenticated POST", async () => {
  const handler = createLocalApiHandler({ queuePath: "unused" });
  const url = new URL("http://localhost/api/codex-reconciliation");
  for (const [method, expected] of [["GET", 405], ["POST", 401]]) {
    let status;
    const res = { setHeader() {}, writeHead(code) { status = code; }, end() {} };
    await handler({ method, url: url.pathname, headers: { host: "localhost" } }, res, url);
    assert.equal(status, expected);
  }
});

test("invalid local counts do not appear as missing records or partial totals", () => {
  const row = { source: "codex", hour_start: "2026-06-18T00:00:00Z" };
  const [day] = dailyTotals([{ ...row, total_tokens: -1 }, { ...row, total_tokens: 10 }],
    new Map([["2026-06-18", 20]]), new Date("2026-06-18T23:59:59Z"));
  assert.equal(day.invalidLocal, true);
  assert.equal(day.local, null);
  assert.equal(day.complete, false);
});
