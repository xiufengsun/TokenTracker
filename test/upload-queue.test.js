"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const http = require("node:http");
const { compactPendingQueue, hourlyUploadIdentity, queueFileIdentity } = require("../src/lib/upload-queue");
const crypto = require("node:crypto");
const { readQueueBatch, drainQueueToCloud } = require("../src/commands/sync");
const { upsertAccountSessionStates } = require("../src/lib/account-usage-dedup");

const row = (id, total) => ({ source: "claude", model: `模型-${id}`, hour_start: "2026-10-12T00:00:00Z", input_tokens: total, total_tokens: total });
const session = (total) => ({ kind: "account_session_state", source: "trae-cn", session_id: "会话", model: "model-a", bucket_start: "2026-10-12T00:00:00Z", input_tokens: total, output_tokens: 0, cached_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: total, snapshot_verified_at: new Date(Date.parse("2026-10-12T00:00:00Z") + (100 - total) * 1000).toISOString() });
const encode = (record) => `${JSON.stringify(record)}\n`;

async function fixture(t, raw) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-upload-queue-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const queuePath = path.join(dir, "queue.jsonl");
  const queueStatePath = path.join(dir, "queue.state.json");
  await fs.writeFile(queuePath, raw);
  return { queuePath, queueStatePath };
}

test("pending compaction preserves uploaded UTF8 bytes and LWW downward/zero snapshots", async (t) => {
  const prefix = encode(row("已上传", 100));
  const retained = [row("b", 30), row("a", 0), session(0)];
  const raw = prefix + [row("a", 100), session(80), row("a", 40), session(40), ...retained].map(encode).join("");
  const x = await fixture(t, raw);
  const state = JSON.stringify({ offset: Buffer.byteLength(prefix), note: "keep", updatedAt: "old" });
  await fs.writeFile(x.queueStatePath, state);
  // POSIX readers keep the original inode; Windows requires closing readers
  // before replacing a file. Prefix and offset checks run on both platforms.
  const oldReader = process.platform === "win32" ? null : await fs.open(x.queuePath, "r");
  if (oldReader) t.after(() => oldReader.close());
  const result = await compactPendingQueue({ ...x, offset: Buffer.byteLength(prefix), minPendingBytes: 0 });
  assert.equal(result.removedRecords, 4);
  assert.equal(await fs.readFile(x.queuePath, "utf8"), prefix + retained.map(encode).join(""));
  if (oldReader) {
    assert.equal(await oldReader.readFile("utf8"), raw);
    await oldReader.close();
  }
  assert.equal(await fs.readFile(x.queueStatePath, "utf8"), state);
  assert.equal((await compactPendingQueue({ ...x, offset: Buffer.byteLength(prefix), minPendingBytes: 0 })).compacted, false);
  const batch = await readQueueBatch(x.queuePath, Buffer.byteLength(prefix), 200);
  assert.equal(batch.nextOffset, (await fs.stat(x.queuePath)).size);
  assert.deepEqual(batch.buckets.map((value) => value.total_tokens), [30, 0]);
  assert.equal(batch.sessionStates[0].total_tokens, 0);
  assert.equal(batch.sessionStates[0].snapshot_verified_at, session(0).snapshot_verified_at);
});

test("compaction closes its input handle before replacing the original queue", async (t) => {
  const x = await fixture(t, encode(row("a", 100)) + encode(row("a", 0)));
  const realOpen = fs.open;
  const realRename = fs.rename;
  let inputOpen = false;
  fs.open = async (file, flags, ...args) => {
    const handle = await realOpen(file, flags, ...args);
    if (file === x.queuePath && flags === "r") {
      inputOpen = true;
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); inputOpen = false; };
    }
    return handle;
  };
  fs.rename = async (from, to) => {
    assert.equal(inputOpen, false, "an open input handle blocks Windows replacement");
    return realRename(from, to);
  };
  try {
    assert.equal((await compactPendingQueue({ ...x, minPendingBytes: 0 })).compacted, true);
    assert.equal(await fs.readFile(x.queuePath, "utf8"), encode(row("a", 0)));
  } finally { fs.open = realOpen; fs.rename = realRename; }
});

test("recent-first replay preserves acknowledged bytes, winning session corrections and a torn tail", async (t) => {
  const prefix = encode(row("已上传", 3));
  const old = encode(row("old", 4));
  const recent = encode({ ...row("recent", 5), hour_start: "2026-11-30T12:30:00Z" });
  const corrected = { ...session(0), bucket_start: "2026-11-29T12:30:00Z" };
  const tail = '{"partial":';
  const x = await fixture(t, prefix + old + encode(session(80)) + recent + encode(corrected) + tail);
  const options = { ...x, offset: Buffer.byteLength(prefix), recentFirst: true };
  const reordered = await compactPendingQueue(options);
  assert.equal(reordered.replay.superseded.size, 0);
  assert.equal(await fs.readFile(x.queuePath, "utf8"), prefix + recent + encode(corrected) + old + tail);
  const unchanged = await compactPendingQueue(options);
  assert.equal(unchanged.compacted, false);
  assert.deepEqual(unchanged.replay, reordered.replay);
  // Unknown controls could carry ordering semantics. Retain their context.
  const opaque = old + encode({ kind: "future_control" }) + recent;
  await fs.writeFile(x.queuePath, opaque);
  assert.equal((await compactPendingQueue({ ...options, offset: 0 })).compacted, false);
  assert.equal(await fs.readFile(x.queuePath, "utf8"), opaque);
});

test("upload selects the last correction per UTC microsecond while compaction keeps distinct local rows", async t => {
  const first = { ...row("model", 50), hour_start: "2026-10-12T00:00:00.000001Z" };
  const distinct = { ...first, hour_start: "2026-10-12T00:00:00.000002Z" };
  const last = { ...row("model", 35), hour_start: "2026-10-12T02:00:00.000001+02:00" };
  const x = await fixture(t, [first, distinct, last].map(encode).join(""));
  const batch = await readQueueBatch(x.queuePath, 0, 200);
  assert.deepEqual(batch.buckets, [last, distinct]);
  await compactPendingQueue({ ...x, recentFirst: true });
  assert.equal(await fs.readFile(x.queuePath, "utf8"), [first, distinct, last].map(encode).join(""));
});

test("recent-first replay uploads only the canonical winner even when raw spellings span batches", async t => {
  const first = row("model", 50);
  const winner = { ...row("model", 35), hour_start: "2026-10-12T00:00:00" };
  const raw = [first, row("gap", 1), winner].map(encode).join("");
  const x = await fixture(t, raw);
  const { replay } = await compactPendingQueue({ ...x, recentFirst: true });
  await fs.appendFile(x.queuePath, encode(row("model", 42)));
  const sent = [];
  t.mock.method(global, "fetch", async (_url, options) => {
    sent.push(...JSON.parse(options.body).hourly);
    return Response.json({ upload_scope: "community" });
  });
  await drainQueueToCloud({ ...x, baseUrl: "https://fixture.test", deviceToken: "fixture", replay, batchSize: 1 });
  assert.deepEqual(sent.map(r => r.total_tokens), [35, 1, 42]);
  assert.equal(await fs.readFile(x.queuePath, "utf8"), raw + encode(row("model", 42)));
});

test("recent-first compaction writes the winner at the first discarded upload slot", async t => {
  const prefix = encode(row("uploaded", 1));
  const offset = Buffer.byteLength(prefix);
  const other = total => ({ ...row("other", total), model: "other", hour_start: "2026-11-29T08:00:00Z" });
  const winner = { ...other(32), hour_start: "2026-11-29T08:00:00" };
  const gap = { ...other(1), model: "gap" };
  const x = await fixture(t, prefix + [other(70), gap, other(21), winner].map(encode).join(""));
  const { replay, removedRecords } = await compactPendingQueue({ ...x, offset, recentFirst: true });
  assert.equal(removedRecords, 1);
  const bytes = await fs.readFile(x.queuePath);
  const pending = bytes.subarray(offset).toString().trimEnd().split("\n").map(JSON.parse);
  assert.deepEqual(pending[0], winner);
  assert.equal(pending.filter(r => r.total_tokens === 32).length, 1);
  assert.equal(pending.some(r => r.total_tokens === 70), false);
  const range = replay.winners.get(hourlyUploadIdentity(winner).key);
  assert.deepEqual(range, { start: offset, end: offset + Buffer.byteLength(encode(winner)) });
  assert.equal(bytes.subarray(range.start, range.end).toString(), encode(winner));
  // A new window has no in-memory replay map. A later append with the
  // superseded spelling is still eligible under its own byte position.
  assert.deepEqual((await readQueueBatch(x.queuePath, range.end, 200)).buckets, [gap]);
  await fs.appendFile(x.queuePath, encode(other(45)));
  assert.deepEqual((await readQueueBatch(x.queuePath, range.end, 200)).buckets, [gap, other(45)]);
});

test("session compaction and batching keep the newer microsecond and the first observation on a tie", async t => {
  const first = { ...session(50), snapshot_verified_at: "2026-10-12T01:00:00.000001Z" };
  const correction = { ...session(35), snapshot_verified_at: "2026-10-12T00:00:00.000002-01:00" };
  const tie = { ...session(70), snapshot_verified_at: "2026-10-12T01:00:00.0000029Z" };
  const x = await fixture(t, [first, correction, tie].map(encode).join(""));
  assert.deepEqual((await readQueueBatch(x.queuePath, 0, 200)).sessionStates.map(r => r.total_tokens), [35]);
  await compactPendingQueue({ ...x, recentFirst: true });
  assert.equal(await fs.readFile(x.queuePath, "utf8"), encode(correction));
});

test("offsetless queue timestamps use the worker's UTC clock on a Singapore host", async t => {
  const previousTZ = process.env.TZ;
  t.after(() => {
    if (previousTZ === undefined) delete process.env.TZ;
    else process.env.TZ = previousTZ;
  });
  process.env.TZ = "Asia/Singapore";
  for (const stamp of ["2026-10-12", "2026-10-12 00:00:00", "2026-10-12 08:00:00 +0800",
    "Mon, 12 Oct 2026 00:00:00", "Sun, 11 Oct 2026 17:00:00 PDT"]) {
    assert.equal(hourlyUploadIdentity({ hour_start: stamp }).hourStart, "2026-10-12T00:00:00.000000Z", stamp);
  }
  const first = { ...session(50), snapshot_verified_at: "2026-10-12T01:00:00.000001Z" };
  const newer = { ...session(35), snapshot_verified_at: "2026-10-12T01:00:00.000002",
    bucket_start: "2026-10-13T00:30:00" };
  const hourly = row("model", 50);
  const correction = { ...row("model", 35), hour_start: "2026-10-12T00:00:00" };
  const x = await fixture(t, [hourly, first, correction, newer].map(encode).join(""));
  const batch = await readQueueBatch(x.queuePath, 0, 200);
  assert.deepEqual(batch.sessionStates.map(r => r.total_tokens), [35]);
  assert.deepEqual(batch.buckets, [correction]);
  await compactPendingQueue({ ...x, recentFirst: true });
  assert.equal(await fs.readFile(x.queuePath, "utf8"), [newer, hourly, correction].map(encode).join(""));
});

test("array-valued session timestamps preserve file order and cannot displace a valid observation", async t => {
  const valid = session(50);
  const recent = { ...row("recent", 1), hour_start: "2026-11-30T12:00:00Z" };
  for (const field of ["bucket_start", "snapshot_verified_at"]) {
    const invalid = session(35);
    invalid[field] = [invalid[field]];
    const raw = [valid, invalid, recent].map(encode).join("");
    const x = await fixture(t, raw);
    await compactPendingQueue({ ...x, recentFirst: true });
    assert.equal(await fs.readFile(x.queuePath, "utf8"), raw);
    assert.deepEqual((await readQueueBatch(x.queuePath, 0, 200)).sessionStates.map(r => r.total_tokens), [50]);
  }
});

test("unknown, invalid, watermark, CRLF and incomplete tail records survive byte-for-byte", async (t) => {
  const unknown = encode({ ...row("a", 40), kind: "future_control" });
  const invalid = "{invalid}\r\n";
  const watermark = encode({ kind: "account_sync_watermark", source: "trae-cn" });
  const incomplete = JSON.stringify(row("a", 10));
  const x = await fixture(t, encode(row("a", 100)) + unknown + invalid + watermark + encode(row("a", 0)).replace(/\n$/, "\r\n") + incomplete);
  await compactPendingQueue({ ...x, minPendingBytes: 0 });
  const expected = unknown + invalid + watermark + encode(row("a", 0)).replace(/\n$/, "\r\n") + incomplete;
  assert.equal(await fs.readFile(x.queuePath, "utf8"), expected);
  const batch = await readQueueBatch(x.queuePath, 0, 200);
  assert.equal(batch.buckets[0].total_tokens, 0);
  assert.equal(batch.nextOffset, Buffer.byteLength(expected) - Buffer.byteLength(incomplete));
  await fs.appendFile(x.queuePath, "\n");
  const completed = await readQueueBatch(x.queuePath, batch.nextOffset, 200);
  assert.equal(completed.buckets[0].total_tokens, 10);
  assert.equal(completed.nextOffset, (await fs.stat(x.queuePath)).size);
});

test("default threshold and invalid mid-line offset leave the queue untouched", async (t) => {
  const raw = encode(row("a", 100)) + encode(row("a", 0));
  const x = await fixture(t, raw);
  assert.equal((await compactPendingQueue(x)).compacted, false);
  assert.equal((await compactPendingQueue({ ...x, offset: 5, minPendingBytes: 0 })).compacted, false);
  assert.equal(await fs.readFile(x.queuePath, "utf8"), raw);
});

test("invalid UTF8, invalid dates and invalid session identities cannot be compacted away", async (t) => {
  const invalidUtf8 = Buffer.concat([Buffer.from('{"model":"'), Buffer.from([0xff]), Buffer.from('","hour_start":"2026-10-12T00:00:00Z"}\n')]);
  const invalidDate = encode({ ...row("bad", 1), hour_start: "bad-date" });
  const invalidSession = encode({ ...session(10), source: " " });
  const preserved = Buffer.concat([invalidUtf8, invalidUtf8, Buffer.from(invalidDate.repeat(2) + invalidSession.repeat(2))]);
  const x = await fixture(t, Buffer.concat([Buffer.from(encode(row("a", 100))), preserved, Buffer.from(encode(row("a", 0)))]));
  assert.equal((await compactPendingQueue({ ...x, minPendingBytes: 0 })).removedRecords, 1);
  assert.deepEqual(await fs.readFile(x.queuePath), Buffer.concat([preserved, Buffer.from(encode(row("a", 0)))]));
});

test("failed replacement leaves the original queue and offset available for retry", async (t) => {
  const raw = encode(row("a", 100)) + encode(row("a", 0));
  const x = await fixture(t, raw);
  await fs.writeFile(x.queueStatePath, '{"offset":0,"note":"original"}');
  const realRename = fs.rename;
  fs.rename = async () => { throw new Error("rename unavailable"); };
  try {
    await assert.rejects(compactPendingQueue({ ...x, minPendingBytes: 0 }), /rename unavailable/);
  } finally {
    fs.rename = realRename;
  }
  assert.equal(await fs.readFile(x.queuePath, "utf8"), raw);
  assert.equal(await fs.readFile(x.queueStatePath, "utf8"), '{"offset":0,"note":"original"}');
  assert.deepEqual((await fs.readdir(path.dirname(x.queuePath))).sort(), ["queue.jsonl", "queue.state.json"]);
  assert.equal((await compactPendingQueue({ ...x, minPendingBytes: 0 })).compacted, true);
});

test("replacement ENOENT remains an error after the input handle closes", async (t) => {
  const raw = encode(row("a", 100)) + encode(row("a", 0));
  const x = await fixture(t, raw);
  const realRename = fs.rename;
  fs.rename = async () => { throw Object.assign(new Error("replacement missing"), { code: "ENOENT" }); };
  try {
    await assert.rejects(compactPendingQueue({ ...x, minPendingBytes: 0 }), { code: "ENOENT" });
  } finally {
    fs.rename = realRename;
  }
  assert.equal(await fs.readFile(x.queuePath, "utf8"), raw);
  assert.deepEqual(await fs.readdir(path.dirname(x.queuePath)), ["queue.jsonl"]);
});

test("compaction preserves existing permissions under a restrictive umask", { skip: process.platform === "win32" }, async (t) => {
  const x = await fixture(t, encode(row("a", 100)) + encode(row("a", 0)));
  await fs.chmod(x.queuePath, 0o640);
  const prior = process.umask(0o077);
  try {
    await compactPendingQueue({ ...x, minPendingBytes: 0 });
  } finally { process.umask(prior); }
  assert.equal((await fs.stat(x.queuePath)).mode & 0o777, 0o640);
});

test("local checkpoint failure remains an error when the request deadline has expired", async (t) => {
  const x = await fixture(t, encode(row("a", 100)));
  await fs.writeFile(x.queueStatePath, '{"offset":0}');
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ inserted: 1, next_allowed_at: "2026-10-13T00:00:00Z" }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const realFetch = global.fetch;
  const realRename = fs.rename;
  let signal;
  global.fetch = (input, options) => { signal = options.signal; return realFetch(input, options); };
  fs.rename = async (from, to) => {
    // The in-flight marker is written before the request; fail the checkpoint after it.
    if (to !== x.queueStatePath || !signal) return realRename(from, to);
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    throw Object.assign(new Error("checkpoint denied"), { code: "EACCES" });
  };
  try {
    await assert.rejects(drainQueueToCloud({ ...x, baseUrl: `http://127.0.0.1:${server.address().port}`,
      deviceToken: "fixture", maxDurationMs: 2000 }), error => {
      assert.equal(error.code, "EACCES");
      assert.equal(error.uploadResult.batches, 1);
      return true;
    });
    const state = JSON.parse(await fs.readFile(x.queueStatePath, "utf8"));
    assert.equal(state.offset, 0);
    // The batch reached the cloud but the cursor did not move: the marker stays
    // so the account view treats the cloud baseline as unknown.
    assert.equal(typeof state.uploadingSince, "string");
  } finally { global.fetch = realFetch; fs.rename = realRename; }
});

test("an oversized line crossing read chunks keeps its exact bytes", async (t) => {
  const bigRow = { ...row("a", 10), fixture: "中文".repeat(40_000) };
  const x = await fixture(t, encode(row("a", 100)) + encode(bigRow));
  assert.equal((await compactPendingQueue({ ...x, minPendingBytes: 0 })).removedRecords, 1);
  assert.equal(await fs.readFile(x.queuePath, "utf8"), encode(bigRow));
});

test("drain time budget aborts a stalled request and preserves previous successful offset/cooldown", async (t) => {
  const x = await fixture(t, [row("a", 100), row("b", 50)].map(encode).join(""));
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  let requests = 0;
  global.fetch = async (_url, options) => {
    requests += 1;
    if (requests === 1) return { ok: true, text: async () => JSON.stringify({ inserted: 1, next_allowed_at: "2026-10-12T01:00:00Z" }) };
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
  };
  // AbortSignal.timeout does not keep Node alive by itself.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  const started = Date.now();
  const result = await drainQueueToCloud({ ...x, baseUrl: "https://fixture.test", deviceToken: "fixture", maxBatches: 100, batchSize: 1, maxDurationMs: 2000 });
  assert.equal(result.batches, 1);
  assert.equal(result.cloudAccess.next_allowed_at, "2026-10-12T01:00:00Z");
  assert.equal(JSON.parse(await fs.readFile(x.queueStatePath, "utf8")).offset, Buffer.byteLength(encode(row("a", 100))));
  assert.equal(requests, 2);
  assert.ok(Date.now() - started < 10_000);
});

test("community window stops at ten batches and a partial HTTP failure carries prior cloud access", async (t) => {
  const x = await fixture(t, Array.from({ length: 20 }, (_, i) => encode(row(String(i), 1))).join(""));
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  let calls = 0;
  global.fetch = async () => { calls += 1; return { ok: true, text: async () => JSON.stringify({ inserted: 1, upload_scope: "community" }) }; };
  const result = await drainQueueToCloud({ ...x, baseUrl: "https://fixture.test", deviceToken: "fixture", maxBatches: 100, batchSize: 1 });
  assert.equal(result.batches, 10);
  assert.equal(calls, 10);
  calls = 0;
  global.fetch = async () => {
    calls += 1;
    return calls === 1
      ? { ok: true, text: async () => JSON.stringify({ inserted: 1, next_allowed_at: "2026-10-12T01:00:00Z" }) }
      : { ok: false, status: 503, text: async () => '{"code":"fixture_failure"}' };
  };
  await assert.rejects(drainQueueToCloud({ ...x, baseUrl: "https://fixture.test", deviceToken: "fixture", maxBatches: 100, batchSize: 1 }), (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.uploadResult.batches, 1);
    assert.equal(error.uploadResult.cloudAccess.next_allowed_at, "2026-10-12T01:00:00Z");
    return true;
  });
});

test("real HTTP response-body stall obeys the drain deadline without advancing the stalled batch", async (t) => {
  const x = await fixture(t, [row("a", 100), row("b", 50)].map(encode).join(""));
  let calls = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      calls += 1;
      response.writeHead(200, { "Content-Type": "application/json" });
      if (calls === 1) response.end(JSON.stringify({ inserted: 1, next_allowed_at: "2026-10-12T01:00:00Z" }));
      else response.write('{"inserted":');
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const started = Date.now();
  const result = await drainQueueToCloud({ ...x, baseUrl: `http://127.0.0.1:${server.address().port}`, deviceToken: "fixture", maxBatches: 100, batchSize: 1, maxDurationMs: 3000 });
  assert.equal(calls, 2);
  assert.equal(result.batches, 1);
  assert.equal(result.cloudAccess.next_allowed_at, "2026-10-12T01:00:00Z");
  assert.equal(JSON.parse(await fs.readFile(x.queueStatePath, "utf8")).offset, Buffer.byteLength(encode(row("a", 100))));
  assert.ok(Date.now() - started < 10_000);
});

test("an append to the same queue during ingest commits the batch and leaves the append pending", async t => {
  const first = encode(row("model", 40));
  const x = await fixture(t, first);
  const sent = [];
  t.mock.method(global, "fetch", async (_url, options) => {
    sent.push(JSON.parse(options.body).hourly.map(r => r.total_tokens));
    if (sent.length === 1) await fs.appendFile(x.queuePath, encode(row("model", 45)));
    return Response.json({ upload_scope: "community" });
  });
  const args = { ...x, baseUrl: "https://fixture.test", deviceToken: "fixture", maxBatches: 1 };
  await drainQueueToCloud(args);
  const state = JSON.parse(await fs.readFile(x.queueStatePath));
  assert.equal(state.offset, Buffer.byteLength(first));
  assert.equal(state.cloudBaselineOffset, state.offset);
  await drainQueueToCloud(args);
  assert.deepEqual(sent, [[40], [45]]);
});

test("compaction after a repair acknowledgment keeps the boundary and allows a newer append", async t => {
  const first = row("model", 50);
  const alternate = total => ({ ...row("model", total), hour_start: "2026-10-12T00:00:00" });
  const prefix = encode(first) + encode(alternate(35));
  const offset = Buffer.byteLength(prefix);
  const x = await fixture(t, prefix + [row("model", 60), row("gap", 1), alternate(40)].map(encode).join(""));
  await fs.writeFile(x.queueStatePath, JSON.stringify({ offset, cloudBaselineOffset: offset }));
  const sent = [];
  t.mock.method(global, "fetch", async (_url, options) => {
    sent.push(...JSON.parse(options.body).hourly);
    return Response.json({ upload_scope: "community" });
  });
  const drain = maxBatches => drainQueueToCloud({ ...x, baseUrl: "https://fixture.test", deviceToken: "fixture", maxBatches });
  await drain(1);
  assert.deepEqual(sent.map(r => r.total_tokens), [40]);
  const state = JSON.parse(await fs.readFile(x.queueStatePath));
  await fs.appendFile(x.queuePath, [alternate(41), alternate(42)].map(encode).join(""));
  const compacted = await compactPendingQueue({ ...x, offset, repairs: state.canonicalHourlyRepairs, minPendingBytes: 0 });
  assert.equal(compacted.removedRecords, 1);
  await drain(10);
  assert.deepEqual(sent.map(r => r.total_tokens), [40, 1, 42]);
  const endState = JSON.parse(await fs.readFile(x.queueStatePath));
  assert.equal(endState.canonicalHourlyRepairs[hourlyUploadIdentity(first).key], "done");
  assert.equal(endState.offset, (await fs.stat(x.queuePath)).size);
});

test("recent-first ordering moves an outstanding acknowledgment and selects winners on both sides", async t => {
  const alternate = total => ({ ...row("repair", total), hour_start: "2026-10-12T00:00:00" });
  const ordinary = { ...row("ordinary", 70), hour_start: "2026-11-29T08:00:00Z" };
  const older = { ...row("old", 1), hour_start: "2026-01-01T00:00:00Z" };
  const prefix = encode(row("repair", 50)) + encode(alternate(35));
  const offset = Buffer.byteLength(prefix);
  const x = await fixture(t, prefix + [ordinary, older, alternate(40)].map(encode).join(""));
  await fs.writeFile(x.queueStatePath, JSON.stringify({ offset }));
  const sent = [];
  t.mock.method(global, "fetch", async (_url, init) => {
    sent.push(...JSON.parse(init.body).hourly.map(r => r.total_tokens));
    return Response.json({ upload_scope: "community" });
  });
  const drain = options => drainQueueToCloud({ ...x, baseUrl: "https://fixture.test", deviceToken: "fixture", batchSize: 1, ...options });
  await drain({ maxBatches: 1 });
  const key = hourlyUploadIdentity(alternate(40)).key;
  const state = async () => JSON.parse(await fs.readFile(x.queueStatePath));
  const original = (await state()).canonicalHourlyRepairs[key];
  await fs.appendFile(x.queuePath, encode({ ...row("ordinary", 32), hour_start: "2026-11-29T08:00:00" }) + encode(alternate(42)));
  await drain({ recentFirst: true, maxBatches: 1 });
  assert.deepEqual(sent, [40, 32]);
  const moved = (await state()).canonicalHourlyRepairs[key];
  assert.notEqual(moved.uploadedThrough, original.uploadedThrough);
  assert.equal(moved.fingerprint, original.fingerprint);
  const raw = await fs.readFile(x.queuePath);
  const acknowledged = Buffer.from(encode(alternate(40)));
  assert.deepEqual(raw.subarray(moved.uploadedThrough - acknowledged.length, moved.uploadedThrough), acknowledged);
  await drain({ recentFirst: true });
  assert.equal(sent.includes(70), false);
  assert.deepEqual(sent.filter((token, i) => token !== 32 || sent.indexOf(32) === i), [40, 32, 42, 1]);
  assert.equal((await state()).canonicalHourlyRepairs[key], "done");
});

for (const [count, batchSize] of [[201, 200], [501, 200], [501, 800]]) {
  test(`${count} conflicting keys resume across windows with batchSize ${batchSize}`, async t => {
    const prefix = Array.from({ length: count }, (_, i) =>
      encode(row(i, 50)) + encode({ ...row(i, 35), hour_start: "2026-10-12T00:00:00" })).join("");
    const offset = Buffer.byteLength(prefix);
    const x = await fixture(t, prefix + encode(row("unrelated", 1)));
    await fs.writeFile(x.queueStatePath, JSON.stringify({ offset, cloudBaselineOffset: offset }));
    const bodies = [];
    t.mock.method(global, "fetch", async (_url, options) => {
      const { hourly } = JSON.parse(options.body);
      bodies.push(hourly);
      return hourly.length > 500 ? new Response("Too many usage records", { status: 400 })
        : Response.json({ inserted: hourly.length, upload_scope: "community" });
    });
    const drain = maxBatches => drainQueueToCloud({ ...x, baseUrl: "https://fixture.test",
      deviceToken: "fixture", maxBatches, batchSize });
    const limit = Math.min(batchSize, 500);
    await drain(1);
    assert.deepEqual(bodies.map(rows => rows.length), [limit]);
    assert.equal(JSON.parse(await fs.readFile(x.queueStatePath)).offset, offset);
    await drain(10);
    const repairs = bodies.slice(0, -1);
    assert.deepEqual(repairs.map(rows => rows.length), Array.from({ length: Math.ceil(count / limit) },
      (_, i) => Math.min(limit, count - i * limit)));
    assert.equal(new Set(repairs.flat().map(r => r.model)).size, count);
    assert.ok(repairs.flat().every(r => r.total_tokens === 35));
    assert.deepEqual(bodies.at(-1), [row("unrelated", 1)]);
    assert.equal(JSON.parse(await fs.readFile(x.queueStatePath)).offset, (await fs.stat(x.queuePath)).size);
    assert.equal((await drain(10)).batches, 0);
  });
}

test("conflict-free discovery reads the legacy prefix once and records no ordinary repair keys", async t => {
  const rows = Array.from({ length: 2001 }, (_, i) => encode({ ...row(i, 1), padding: "x".repeat(1100) }));
  const offset = Buffer.byteLength(rows[0]);
  const x = await fixture(t, rows.join(""));
  await fs.writeFile(x.queueStatePath, JSON.stringify({ offset, cloudBaselineOffset: offset }));
  const open = fs.open;
  let bytes = 0;
  t.mock.method(fs, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === x.queuePath) {
      const read = handle.read.bind(handle);
      handle.read = async (...args) => {
        const result = await read(...args);
        bytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  });
  t.mock.method(global, "fetch", async () => Response.json({ upload_scope: "community" }));
  const drain = () => drainQueueToCloud({ ...x, baseUrl: "https://fixture.test", deviceToken: "fixture", maxBatches: 10 });
  assert.equal((await drain()).batches, 10);
  const state = JSON.parse(await fs.readFile(x.queueStatePath));
  assert.equal(state.offset, (await fs.stat(x.queuePath)).size);
  assert.deepEqual(state.canonicalHourlyRepairs, {});
  assert.ok(bytes <= state.offset + 10 * 65536, "at most one read-ahead chunk per batch");
  bytes = 0;
  assert.equal((await drain()).batches, 0);
  assert.equal(bytes, 0, "an idle run does not reopen history for repair discovery");
});

test("a same-owner legacy acknowledgment after discovery never overlays 55 and repairs only its range", async t => {
  const prior = row("prior", 1);
  const first = row("conflict", 50);
  const alternate = { ...row("conflict", 35), hour_start: "2026-10-12T00:00:00" };
  const x = await fixture(t, encode(prior));
  const args = { ...x, baseUrl: "https://fixture.test", deviceToken: "fixture" };
  const state = async () => JSON.parse(await fs.readFile(x.queueStatePath));
  const ack = offset => ({ offset, cloudBaselineOffset: offset });
  await fs.writeFile(x.queueStatePath, JSON.stringify(ack(Buffer.byteLength(encode(prior)))));
  const cloud = new Map();
  const requests = [];
  t.mock.method(global, "fetch", async (_url, options) => {
    assert.equal(options.headers.Authorization, "Bearer fixture");
    const { hourly } = JSON.parse(options.body);
    requests.push(hourly.map(r => r.total_tokens));
    const batch = new Map();
    for (const r of hourly) batch.set(r.model, Math.max(batch.get(r.model) ?? 0, r.total_tokens));
    for (const [model, total] of batch) cloud.set(model, total);
    return Response.json({ upload_scope: "community" });
  });
  await drainQueueToCloud(args);
  // This canonical batch has two raw spellings but a known winner. Scanning
  // it again as legacy history would create a spurious repair.
  await fs.appendFile(x.queuePath, encode(prior) + encode({ ...prior, hour_start: alternate.hour_start }));
  await drainQueueToCloud(args);
  const checkpoint = await state();
  assert.deepEqual(checkpoint.canonicalHourlyRepairs, {});
  assert.equal(checkpoint.canonicalHourlyRepairPrefix, checkpoint.offset);

  // d3212357 batches by raw timestamp and preserves unknown state fields.
  const legacyBatch = [first, alternate];
  await fs.appendFile(x.queuePath, legacyBatch.map(encode).join(""));
  await fetch(args.baseUrl + "/functions/tokentracker-ingest", {
    headers: { Authorization: "Bearer fixture" }, body: JSON.stringify({ hourly: legacyBatch }), method: "POST",
  });
  const legacyOffset = (await fs.stat(x.queuePath)).size;
  await fs.writeFile(x.queueStatePath, JSON.stringify({ ...checkpoint, ...ack(legacyOffset) }));
  await fs.appendFile(x.queuePath, encode({ ...alternate, input_tokens: 40, total_tokens: 40 }));
  const reader = require("../src/lib/account-pending-overlay").createPendingUploadReader();
  const view = async () => {
    const { delta } = await reader.read(x.queuePath);
    const local = rows => rows?.find(r => r.model === first.model)?.total_tokens ?? 0;
    return cloud.get(first.model) + local(delta?.after) - local(delta?.before);
  };
  assert.equal(await view(), 50, "the stale discovery map cannot authorize the +5 delta");
  await drainQueueToCloud({ ...args, maxBatches: 1 });
  assert.equal((await state()).offset, legacyOffset, "the repair precedes ordinary cursor advancement");
  assert.equal(await view(), 40);
  await drainQueueToCloud(args);
  assert.equal(await view(), 40);
  assert.deepEqual(requests, [[1], [50, 35], [40]]);
  assert.equal((await state()).canonicalHourlyRepairPrefix, (await fs.stat(x.queuePath)).size);
});

test("a legacy cursor advance after compaction invalidates out-of-order repair byte positions", async t => {
  const alternate = total => ({ ...row("model", total), hour_start: "2026-10-12T00:00:00" });
  const prefix = encode(row("model", 50)) + encode(alternate(35));
  const offset = Buffer.byteLength(prefix);
  const gap = encode(row("gap", 1));
  const x = await fixture(t, prefix + gap.repeat(10) + encode(alternate(40)));
  await fs.writeFile(x.queueStatePath, JSON.stringify({ offset, cloudBaselineOffset: offset }));
  const sent = [];
  t.mock.method(global, "fetch", async (_url, options) => {
    sent.push(...JSON.parse(options.body).hourly.map(r => r.total_tokens));
    return Response.json({ upload_scope: "community" });
  });
  const args = { ...x, baseUrl: "https://fixture.test", deviceToken: "fixture" };
  await drainQueueToCloud({ ...args, maxBatches: 1 });
  assert.deepEqual(sent, [40]);
  const checkpoint = JSON.parse(await fs.readFile(x.queueStatePath));
  await fs.appendFile(x.queuePath, encode(alternate(42)));
  // A legacy writer compacts without the canonical suppression boundary,
  // then acknowledges just the surviving gap row.
  await compactPendingQueue({ ...x, offset, minPendingBytes: 0 });
  const legacyOffset = offset + Buffer.byteLength(gap);
  await fs.writeFile(x.queueStatePath, JSON.stringify({ ...checkpoint, offset: legacyOffset, cloudBaselineOffset: legacyOffset }));
  await drainQueueToCloud(args);
  assert.deepEqual(sent, [40, 42]);
  const state = JSON.parse(await fs.readFile(x.queueStatePath));
  assert.equal(state.offset, (await fs.stat(x.queuePath)).size);
  assert.equal(state.canonicalHourlyRepairs[hourlyUploadIdentity(alternate(42)).key], "done");
});

test("a rejected upload after legacy compaction still sends the newer correction", async t => {
  const alternate = total => ({ ...row("model", total), hour_start: "2026-10-12T00:00:00" });
  const prefix = encode(row("model", 50)) + encode(alternate(35));
  const offset = Buffer.byteLength(prefix);
  const gap = encode(row("gap", 1));
  const x = await fixture(t, prefix + gap.repeat(10) + encode(alternate(40)));
  await fs.writeFile(x.queueStatePath, JSON.stringify({ offset, cloudBaselineOffset: offset }));
  const sent = [];
  const cloud = new Map();
  t.mock.method(global, "fetch", async (_url, options) => {
    const rows = JSON.parse(options.body).hourly;
    sent.push(rows.map(r => r.total_tokens));
    for (const r of rows) cloud.set(r.model, r.total_tokens);
    return Response.json({ upload_scope: "community" });
  });
  const args = { ...x, baseUrl: "https://fixture.test", deviceToken: "fixture" };
  await drainQueueToCloud({ ...args, maxBatches: 1 });
  assert.deepEqual(sent, [[40]]);
  const checkpoint = JSON.parse(await fs.readFile(x.queueStatePath));
  assert.ok(checkpoint.canonicalHourlyRepairs[hourlyUploadIdentity(alternate(40)).key].uploadedThrough > offset);
  await fs.appendFile(x.queuePath, encode(alternate(42)));
  // d3212357 compact ignores the canonical uploadedThrough boundary and
  // leaves the cursor unchanged when its own request is rejected.
  await compactPendingQueue({ queuePath: x.queuePath, offset, minPendingBytes: 0 });
  await fs.writeFile(x.queueStatePath, JSON.stringify({
    ...checkpoint,
    offset,
    cloudBaselineOffset: offset,
    canonicalHourlyRepairPrefix: offset,
  }));
  await drainQueueToCloud(args);
  assert.deepEqual(sent[0], [40]);
  assert.ok(sent.some(batch => batch.includes(42)), "the compacted 42 must not be skipped from a stale uploadedThrough");
  assert.equal(cloud.get(alternate(42).model), 42);
  await fs.appendFile(x.queuePath, encode(alternate(45)));
  const { createPendingUploadReader } = require("../src/lib/account-pending-overlay");
  const { delta } = await createPendingUploadReader().read(x.queuePath);
  const local = rows => rows?.find(r => r.model === alternate(45).model)?.total_tokens ?? 0;
  const view = (cloud.get(alternate(45).model) ?? 0) + local(delta?.after) - local(delta?.before);
  assert.notEqual(view, 43, "a stale 40 must not combine with a later 45 after skipping 42");
  assert.ok(view === 42 || view === 45);
  await drainQueueToCloud(args);
  assert.ok(sent.some(batch => batch.includes(45)));
  assert.equal(cloud.get(alternate(45).model), 45);
});

async function checkReplacedAcknowledgment(t, legacy) {
  const alternate = total => ({ ...row("model", total), hour_start: "2026-10-12T00:00:00" });
  const prefix = encode(row("model", 50)) + encode(alternate(35));
  const offset = Buffer.byteLength(prefix);
  const gap = encode(row("gap", 1));
  const forty = encode(alternate(40));
  const x = await fixture(t, prefix + gap.repeat(10) + forty);
  await fs.writeFile(x.queueStatePath, JSON.stringify({ offset, cloudBaselineOffset: offset }));
  const sent = [];
  const cloud = new Map();
  let rejectFortyTwo = false;
  t.mock.method(global, "fetch", async (_url, options) => {
    const rows = JSON.parse(options.body).hourly;
    const tokens = rows.map(r => r.total_tokens);
    if (rejectFortyTwo && tokens.includes(42)) {
      return new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
    }
    sent.push(tokens);
    for (const r of rows) cloud.set(r.model, r.total_tokens);
    return Response.json({ upload_scope: "community" });
  });
  const args = { ...x, baseUrl: "https://fixture.test", deviceToken: "fixture" };
  await drainQueueToCloud({ ...args, maxBatches: 1 });
  assert.deepEqual(sent, [[40]]);
  const checkpoint = JSON.parse(await fs.readFile(x.queueStatePath));
  const key = hourlyUploadIdentity(alternate(40)).key;
  const through = checkpoint.canonicalHourlyRepairs[key].uploadedThrough;
  assert.ok(checkpoint.canonicalHourlyRepairs[key].fingerprint);
  if (legacy) {
    checkpoint.canonicalHourlyRepairs[key] = { uploadedThrough: through };
    await fs.writeFile(x.queueStatePath, JSON.stringify(checkpoint));
  }
  assert.equal(checkpoint.offset, offset);
  assert.equal(checkpoint.canonicalHourlyRepairPrefix, offset);
  const fortyTwo = encode(alternate(42));
  assert.equal(Buffer.byteLength(fortyTwo), Buffer.byteLength(forty), "40 and 42 must occupy the same byte range");
  // Replace the file so 42 ends at 40's old boundary, as a legacy compact can.
  const replacement = prefix + gap.repeat(10) + fortyTwo;
  assert.equal(Buffer.byteLength(replacement), through);
  const temporary = x.queuePath + ".legacy-compact";
  await fs.writeFile(temporary, replacement);
  await fs.rename(temporary, x.queuePath);
  rejectFortyTwo = true;
  await assert.rejects(() => drainQueueToCloud({ ...args, maxBatches: 1 }), err => err.status === 429);
  assert.deepEqual(sent, [[40]], "a rejected 42 must not advance or complete the repair");
  const afterReject = JSON.parse(await fs.readFile(x.queueStatePath));
  assert.equal(afterReject.offset, offset);
  assert.equal(afterReject.canonicalHourlyRepairPrefix, offset);
  assert.notEqual(afterReject.canonicalHourlyRepairs[key], "done");
  rejectFortyTwo = false;
  await drainQueueToCloud(args);
  assert.deepEqual(sent[1], [42], "the next drain retries the equal-length correction first");
  assert.equal(cloud.get(alternate(42).model), 42);
  await fs.appendFile(x.queuePath, encode(alternate(45)));
  const { createPendingUploadReader } = require("../src/lib/account-pending-overlay");
  const { delta } = await createPendingUploadReader().read(x.queuePath);
  const local = rows => rows?.find(r => r.model === alternate(45).model)?.total_tokens ?? 0;
  const view = (cloud.get(alternate(45).model) ?? 0) + local(delta?.after) - local(delta?.before);
  assert.equal(view, 45);
  await drainQueueToCloud(args);
  assert.ok(sent.some(batch => batch.includes(45)));
  assert.equal(cloud.get(alternate(45).model), 45);
}

test("an equal-length correction at the acknowledged boundary is not skipped after a rejected compact",
  t => checkReplacedAcknowledgment(t, false));
test("a fingerprint-less 47f44b36 acknowledgment retries the equal-length replacement after a 429",
  t => checkReplacedAcknowledgment(t, true));

async function checkFingerprintedDrain(t, replaced) {
  const prefix = encode(row("start", 1));
  const offset = Buffer.byteLength(prefix);
  const repairs = {};
  const chunks = [prefix];
  let position = offset;
  for (let i = 0; i < 2000; i++) {
    const fifty = encode(row("c" + i, 50));
    const thirtyFive = encode({ ...row("c" + i, 35), hour_start: "2026-10-12T00:00:00" });
    position += Buffer.byteLength(fifty);
    position += Buffer.byteLength(thirtyFive);
    chunks.push(fifty, thirtyFive);
    repairs[hourlyUploadIdentity({ ...row("c" + i, 35), hour_start: "2026-10-12T00:00:00" }).key] = {
      uploadedThrough: position,
      fingerprint: crypto.createHash("sha256").update(thirtyFive).digest("hex"),
    };
  }
  const x = await fixture(t, chunks.join(""));
  await fs.writeFile(x.queueStatePath, JSON.stringify({
    offset, cloudBaselineOffset: offset, canonicalHourlyRepairPrefix: offset,
    canonicalHourlyRepairs: repairs, canonicalHourlyRepairFileId: await queueFileIdentity(x.queuePath),
  }));
  await fs.appendFile(x.queuePath, encode(row("later", 7)));
  if (replaced) {
    const replacement = x.queuePath + ".replacement";
    await fs.copyFile(x.queuePath, replacement);
    await fs.rename(replacement, x.queuePath);
  }
  const args = { ...x, baseUrl: "https://fixture.test", deviceToken: "fixture" };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const open = fs.open;
  t.mock.method(fs, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === x.queuePath) {
      const read = handle.read.bind(handle);
      handle.read = (...args) => { now += 16; return read(...args); };
    }
    return handle;
  });
  const sent = [];
  t.mock.method(global, "fetch", async (_url, options) => {
    sent.push(JSON.parse(options.body).hourly.map(r => r.total_tokens));
    return Response.json({ upload_scope: "community" });
  });
  const drain = () => drainQueueToCloud({ ...args, maxDurationMs: 90_000, maxBatches: 10 });
  await drain();
  if (replaced) {
    assert.deepEqual(sent, [], "verifying the replacement consumes the first window");
    const verified = JSON.parse(await fs.readFile(x.queueStatePath));
    assert.equal(verified.canonicalHourlyRepairFileId, await queueFileIdentity(x.queuePath));
    assert.equal(verified.offset, offset);
    await drain();
  }
  assert.ok(sent.some(batch => batch.includes(7)), "the ordinary row must be sent before the deadline");
  const state = JSON.parse(await fs.readFile(x.queueStatePath));
  assert.equal(state.offset, (await fs.stat(x.queuePath)).size);
}
test("unchanged fingerprinted acknowledgments do not exhaust a later drain window",
  t => checkFingerprintedDrain(t, false));
test("a verified replacement identity survives a deadline before the first ordinary upload",
  t => checkFingerprintedDrain(t, true));

test("short drain windows resume repair planning and send the latest complete snapshot", async t => {
  const alternate = total => ({ ...row("model", total), hour_start: "2026-10-12T00:00:00" });
  const prefix = encode(row("model", 50)) + encode(alternate(35));
  const offset = Buffer.byteLength(prefix);
  const backlog = Array.from({ length: 30_000 }, (_, i) => encode(row(i, 1))).join("");
  const x = await fixture(t, prefix + encode(alternate(60)) + backlog);
  await fs.writeFile(x.queueStatePath, JSON.stringify({ offset, cloudBaselineOffset: offset }));
  // Charge each physical queue read against a deterministic 25 ms window.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const open = fs.open;
  t.mock.method(fs, "open", async (file, ...args) => {
    const handle = await open(file, ...args);
    if (file === x.queuePath) {
      const read = handle.read.bind(handle);
      handle.read = (...args) => { now += 6; return read(...args); };
    }
    return handle;
  });
  const sent = [];
  t.mock.method(global, "fetch", async (_url, options) => {
    sent.push(...JSON.parse(options.body).hourly);
    return Response.json({ upload_scope: "community" });
  });
  const drain = () => drainQueueToCloud({ ...x, baseUrl: "https://fixture.test", deviceToken: "fixture",
    maxDurationMs: 25, maxBatches: 1 });
  let through = offset;
  for (let window = 0; window < 30 && !sent.length; window++) {
    await drain();
    const state = JSON.parse(await fs.readFile(x.queueStatePath));
    assert.equal(state.offset, offset, "planning and out-of-order repair must preserve the upload cursor");
    if (!sent.length) {
      assert.ok(state.canonicalHourlyRepairScan.through > through, "each expired window checkpoints new bytes");
      through = state.canonicalHourlyRepairScan.through;
    }
    if (window === 0) {
      assert.equal(sent.length, 0);
      // The latest candidate also has to survive another window before EOF.
      await fs.appendFile(x.queuePath, encode(alternate(40)) + encode(row("later", 1)).repeat(4000) + '{"partial":');
    }
  }
  assert.deepEqual(sent.map(r => r.total_tokens), [40]);
  assert.equal((JSON.parse(await fs.readFile(x.queueStatePath))).canonicalHourlyRepairScan, undefined);
});

test("the upload window has a hard 100-batch cap even when a caller requests more", async (t) => {
  const x = await fixture(t, Array.from({ length: 101 }, (_, i) => encode(row(String(i), 1))).join(""));
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  let calls = 0;
  global.fetch = async () => { calls += 1; return { ok: true, text: async () => '{"inserted":1,"upload_scope":"cloud"}' }; };
  const result = await drainQueueToCloud({ ...x, baseUrl: "https://fixture.test", deviceToken: "fixture", maxBatches: 1000, batchSize: 1 });
  assert.equal(result.batches, 100);
  assert.equal(calls, 100);
  assert.ok(JSON.parse(await fs.readFile(x.queueStatePath, "utf8")).offset < (await fs.stat(x.queuePath)).size);
});

test("ignored complete tail records advance locally while an incomplete tail remains retryable", async (t) => {
  const ignored = '{bad-json}\n' + encode({ kind: "account_sync_watermark" }) + encode({ kind: "future_control" });
  const incomplete = '{"hour_start":"';
  const raw = encode(row("a", 100)) + ignored + incomplete;
  const x = await fixture(t, raw);
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  let calls = 0;
  global.fetch = async () => { calls += 1; return { ok: true, text: async () => '{"inserted":1}' }; };
  const drain = () => drainQueueToCloud({ ...x, baseUrl: "https://fixture.test", deviceToken: "fixture", batchSize: 1 });
  assert.equal((await drain()).batches, 1);
  assert.equal(JSON.parse(await fs.readFile(x.queueStatePath, "utf8")).offset, Buffer.byteLength(raw) - Buffer.byteLength(incomplete));
  assert.equal((await drain()).batches, 0);
  assert.equal(calls, 1);
  assert.equal(await fs.readFile(x.queuePath, "utf8"), raw, "ignored and incomplete records remain on disk");
});

test("session truth survives compaction and batch boundaries with older/equal/invalid stamps and zero corrections", async (t) => {
  const fresh = { ...session(60), snapshot_verified_at: "2026-10-12T01:00:00Z" };
  const older = { ...session(100), snapshot_verified_at: "2026-10-12T00:59:00Z" };
  const equal = { ...session(100), snapshot_verified_at: fresh.snapshot_verified_at };
  const corrected = { ...session(0), model: "model-b", bucket_start: "2026-10-12T00:30:00Z", snapshot_verified_at: "2026-10-12T01:01:00Z" };
  const invalidStamp = { ...session(100), snapshot_verified_at: "invalid" };
  const missingStamp = { ...session(100) }; delete missingStamp.snapshot_verified_at;
  const invalidModel = { ...session(100), model: "", snapshot_verified_at: "2026-10-12T01:02:00Z" };
  const cases = [
    { states: [fresh, older], expected: fresh },
    { states: [fresh, equal], expected: fresh },
    { states: [fresh, corrected], expected: corrected },
    { states: [fresh, invalidStamp], expected: fresh },
    { states: [missingStamp, fresh], expected: fresh },
    { states: [invalidModel, fresh], expected: fresh },
  ];
  for (const { states, expected } of cases) {
    for (const batchSize of [1, 200]) {
      for (const compact of [false, true]) {
        const records = [states[0], ...Array.from({ length: 199 }, () => row("duplicate-gap", 1)), states[1]];
        const x = await fixture(t, records.map(encode).join(""));
        if (compact) {
          await compactPendingQueue({ ...x, minPendingBytes: 0 });
          const raw = await fs.readFile(x.queuePath, "utf8");
          for (const state of states) {
            if (!Number.isFinite(Date.parse(state.snapshot_verified_at)) || !state.model) assert.ok(raw.includes(encode(state)), "invalid original control record remains on disk");
          }
        }
        const table = new Map();
        let offset = 0;
        const size = (await fs.stat(x.queuePath)).size;
        while (offset < size) {
          const batch = await readQueueBatch(x.queuePath, offset, batchSize);
          upsertAccountSessionStates(table, batch.sessionStates);
          assert.ok(batch.nextOffset > offset);
          offset = batch.nextOffset;
        }
        assert.equal(table.size, 1);
        const state = [...table.values()][0];
        assert.equal(state.total_tokens, expected.total_tokens, `tokens with batchSize=${batchSize} compact=${compact}`);
        assert.equal(state.model, expected.model);
        assert.equal(state.bucket_start, expected.bucket_start);
        assert.equal(state.snapshot_verified_at, expected.snapshot_verified_at);
      }
    }
  }
});

test("cloud upload omits local backend origins without changing logical usage", async (t) => {
  const usage = { ...row("logical-model", 100), backend_usage: [
    { backend: "custom", backend_origin: "https://private-gateway.example", input_tokens: 100, total_tokens: 100 },
  ] };
  const x = await fixture(t, encode(usage));
  const batch = await readQueueBatch(x.queuePath, 0, 200);
  assert.deepEqual(batch.buckets, [row("logical-model", 100)]);
  assert.deepEqual(JSON.parse((await fs.readFile(x.queuePath, "utf8")).trim()), usage);
});
