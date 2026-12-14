"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const http = require("node:http");
const path = require("node:path");
const { createLocalApiHandler } = require("../src/lib/local-api");

async function dashboard(t, hours) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-time-"));
  const queuePath = path.join(root, "queue.jsonl");
  const rows = hours.map((hour_start, i) => ({
    hour_start, source: "codex", model: "gpt-6.2-sol",
    input_tokens: 2 ** i, total_tokens: 2 ** i, conversation_count: 1,
  }));
  fs.writeFileSync(queuePath, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  fs.writeFileSync(path.join(root, "project.queue.jsonl"), rows.map(row =>
    JSON.stringify({ ...row, project_key: "p", project_ref: null })).join("\n") + "\n");
  const api = createLocalApiHandler({ queuePath });
  const server = http.createServer((req, res) => api(req, res, new URL(req.url, "http://localhost")));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const token = (await (await fetch(origin + "/api/local-auth")).json()).token;
  return async (slug, params, expected = 200) => {
    const pathname = slug.startsWith("/") ? slug : "/functions/tokentracker-" + slug;
    const r = await fetch(origin + pathname + "?" + new URLSearchParams(params), { headers: { "x-tokentracker-local-auth": token } });
    assert.equal(r.status, expected, slug);
    return r.json();
  };
}

test("local half-hour bounds are inclusive/exclusive across midnight for every usage view (#1073)", async t => {
  const read = await dashboard(t, ["15:00", "15:30", "16:00", "16:30"].map(h => "2026-12-12T" + h + ":00Z"));
  const range = { from: "2026-12-12", to: "2026-12-13", tz: "Asia/Singapore" };
  const window = { ...range, time_window: "2026-12-12T23:30/2026-12-13T00:30" };
  assert.equal((await read("usage-summary", range)).totals.total_tokens, 15);
  const filtered = await read("usage-summary", window);
  assert.equal(filtered.totals.total_tokens, 6);
  assert.equal(filtered.totals.conversation_count, 2);
  assert.deepEqual(filtered.rolling, (await read("usage-summary", range)).rolling);
  assert.deepEqual((await read("usage-daily", window)).data.map(r => r.total_tokens), [2, 4]);
  assert.equal((await read("usage-model-breakdown", window)).sources[0].models[0].totals.total_tokens, 6);
  assert.equal((await read("usage-hourly", { ...window, day: range.from })).data.reduce((s, x) => s + x.total_tokens, 0), 2);
  assert.equal((await read("usage-monthly", window)).data[0].total_tokens, 6);
  assert.equal(Number((await read("project-usage-summary", window)).entries[0].total_tokens), 6);
  assert.equal(Number((await read("project-usage-detail", { ...window, project_key: "p" })).totals.total_tokens), 6);
  assert.equal((await read("/api/local-usage", window)).devices[0].total_tokens, 6);
  assert.equal((await read("usage-summary", range)).totals.total_tokens, 15, "the day cache is unchanged");
  for (const time_window of ["garbage", "2026-12-12T24:30/2026-12-13T00:00", "2026-12-12T12:00/2026-12-12T12:00",
    "2026-12-12T12:07/2026-12-12T12:30", "2026-02-30T10:00/2026-03-01T10:00"]) {
    await read("usage-summary", { ...range, time_window }, 400);
  }
});

test("fall-back repeats both count, a fixed offset works, and a blank window is not a whole day", async t => {
  const read = await dashboard(t, ["05:00", "05:30", "06:00", "06:30"].map(h => "2026-11-01T" + h + ":00Z"));
  const params = { from: "2026-11-01", to: "2026-11-01", tz: "America/New_York",
    time_window: "2026-11-01T01:00/2026-11-01T01:30" };
  assert.equal((await read("usage-summary", params)).totals.total_tokens, 5);
  assert.equal((await read("usage-summary", { ...params, tz: "", tz_offset_minutes: "-240" })).totals.total_tokens, 1);
  assert.equal((await read("usage-summary", { ...params, time_window: "2026-11-01T08:30/2026-11-01T24:00" })).totals.total_tokens, 0);
});
