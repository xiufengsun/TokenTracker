"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const zlib = require("node:zlib");

const { parseRolloutIncremental, readCodexRolloutSnapshot } = require("../src/lib/rollout");
const { scanCodexSession } = require("../src/lib/session-analytics");

// Archives that decode to more than 256 MiB are read as a stream, which needs
// the zstd built into Node 22.15+.
const skip = typeof zlib.createZstdDecompress !== "function" && "needs built-in zstd";

const MiB = 1024 * 1024;
const UUID = "019c26ca-e6bb-7e00-b33a-2ac67a11ddb9";

const usage = (n) => ({
  input_tokens: 100 * n,
  cached_input_tokens: 0,
  output_tokens: 50 * n,
  reasoning_output_tokens: 0,
  total_tokens: 150 * n,
});

const jsonl = (...records) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

const HEAD = jsonl(
  { timestamp: "2026-06-09T10:00:00.000Z", type: "session_meta", payload: { id: UUID, cwd: "/tmp/proj" } },
  tokenCount("2026-06-09T10:01:00.000Z", usage(1), usage(1)),
);
const TAIL = jsonl(tokenCount("2026-06-09T11:01:00.000Z", usage(2), usage(3)));

function tokenCount(timestamp, last, total) {
  return {
    timestamp,
    type: "event_msg",
    payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: total } },
  };
}

// 257 lines of 1 MiB each: past the 256 MiB limit, but tiny once compressed.
function filler() {
  const line = jsonl({ timestamp: "2026-06-09T10:30:00.000Z", type: "response_item", payload: { text: "" } });
  const [start, end] = line.split('""');
  return Buffer.alloc(257 * MiB, `${start}"${"a".repeat(MiB - line.length)}"${end}`);
}

async function withArchive(data, run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-large-zst-"));
  try {
    const archive = path.join(dir, `rollout-2026-06-09T10-00-00-${UUID}.jsonl.zst`);
    await fs.writeFile(archive, data);
    await run({ archive, dir });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function sync({ archive, dir }, cursors, options = {}) {
  return parseRolloutIncremental({
    rolloutFiles: [archive],
    cursors,
    queuePath: path.join(dir, "queue.jsonl"),
    source: "codex",
    ...options,
  });
}

async function queuedTokens(dir) {
  const rows = (await fs.readFile(path.join(dir, "queue.jsonl"), "utf8")).split("\n").filter(Boolean);
  return rows.map(JSON.parse).reduce((sum, row) => sum + row.total_tokens, 0);
}

const newCursors = () => ({ version: 1, files: {}, updatedAt: null });

test("a Codex archive over 256 MiB is counted by sync and by Sessions", { skip }, async () => {
  const data = zlib.zstdCompressSync(Buffer.concat([Buffer.from(HEAD), filler(), Buffer.from(TAIL)]));

  await withArchive(data, async (files) => {
    const cursors = newCursors();

    const first = await sync(files, cursors);
    assert.equal(first.eventsAggregated, 2, "events before and after the 256 MiB mark");
    assert.equal(await queuedTokens(files.dir), 450);
    assert.equal(cursors.files[files.archive].offset, data.length, "cursor pins the compressed size");

    const second = await sync(files, cursors);
    assert.equal(second.eventsAggregated, 0, "unchanged archive must not count again");

    const row = await scanCodexSession([files.archive]);
    assert.equal(row.model_usage?.[0]?.total_tokens, 450);
  });
});

test("a large Codex archive with a second file is skipped, not merged in memory", { skip }, async () => {
  const data = zlib.zstdCompressSync(Buffer.concat([Buffer.from(HEAD), filler(), Buffer.from(TAIL)]));

  await withArchive(data, async ({ archive, dir }) => {
    const live = path.join(dir, `rollout-2026-06-09T12-00-00-${UUID}.jsonl`);
    await fs.writeFile(live, HEAD);

    const row = await scanCodexSession([archive, live]);
    assert.equal(row.skippedFiles, 1);
    assert.equal(row.model_usage?.[0]?.total_tokens, 150, "the readable file still counts");
  });
});

test("a large Codex archive that is damaged at the end counts nothing", { skip }, async () => {
  const start = zlib.zstdCompressSync(Buffer.concat([Buffer.from(HEAD), filler()]));

  const badChecksum = zlib.zstdCompressSync(Buffer.from(TAIL), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
  badChecksum[badChecksum.length - 1] ^= 0xff;

  const badUtf8 = zlib.zstdCompressSync(Buffer.concat([Buffer.from(TAIL), Buffer.from([0xff, 0x0a])]));

  for (const [name, end] of Object.entries({ badChecksum, badUtf8 })) {
    await withArchive(Buffer.concat([start, end]), async (files) => {
      assert.equal(await readCodexRolloutSnapshot(files.archive), null, name);

      const cursors = newCursors();
      const result = await sync(files, cursors);
      assert.equal(result.eventsAggregated, 0, name);
      assert.equal(cursors.files[files.archive], undefined, `${name}: the next sync must try again`);

      await assert.rejects(
        sync(files, newCursors(), { invalidRecordPolicy: "throw" }),
        /unreadable Codex compressed archive/,
      );
      await assert.rejects(scanCodexSession([files.archive]), { code: "EIO" });
    });
  }
});

test("streamed and one-go reads of a Codex archive give the same records", { skip }, async () => {
  const text = Buffer.from('{"a":"é"}\n\n{"b":"\u2028"}\n{"tail":1}');
  // Splits the archive into two frames in the middle of the two-byte "é".
  const cut = text.indexOf(0xc3) + 1;
  const data = Buffer.concat([text.subarray(0, cut), text.subarray(cut)].map((part) => zlib.zstdCompressSync(part)));

  await withArchive(data, async ({ archive }) => {
    const read = async (options) => {
      const snapshot = await readCodexRolloutSnapshot(archive, options);
      const records = [];
      for await (const record of snapshot.records()) records.push(record);
      return records;
    };

    const expected = [
      { line: '{"a":"é"}', terminated: true },
      { line: "", terminated: true },
      { line: '{"b":"\u2028"}', terminated: true },
      { line: '{"tail":1}', terminated: false },
    ];
    assert.deepEqual(await read(), expected);
    assert.deepEqual(await read({ maxOutputBytes: 8 }), expected);
  });
});
