const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs/promises");
const fssync = require("node:fs");
const { test } = require("node:test");

// `cp` must stay the REAL child_process module: the WSL-discovery tests mock
// its methods, and the mock only works on the module instance src/ requires.
const cp = require("node:child_process");
// Fixture sqlite writes go through the in-process node:sqlite helper instead
// of spawning the sqlite3 CLI per statement — the spawns dominated this
// suite's wall time. Call sites keep the execFileSync shape.
const { runSql: runSqliteWrite } = require("./helpers/sqlite-write");
const sqliteCli = {
  execFileSync(bin, args) {
    if (bin === "sqlite3") {
      runSqliteWrite(args[0], args[1]);
      return "";
    }
    throw new Error(`unexpected sqliteCli.execFileSync("${bin}") in rollout-parser test`);
  },
};
const {
  parseRolloutIncremental,
  parseClaudeIncremental,
  parseOmoIncremental,
  parseGeminiIncremental,
  parseOpencodeIncremental,
  parseOpencodeDbIncremental,
  readOpencodeDbMessages,
  readZcodeDbMessages,
  parseKiroIncremental,
  parseHermesIncremental,
  resolveHermesPath,
  resolveHermesDbPath,
  parseWslListVerbose,
  probeWslDistros,
  discoverWslHermesHome,
  resolveCopilotOtelPaths,
  parseCopilotIncremental,
  parseKimiIncremental,
  parseCodebuddyIncremental,
  parseCursorApiIncremental,
  resolveCodebuddyDefaultModel,
  resolveCodebuddyProjectFiles,
  parseWorkbuddyIncremental,
  resolveWorkbuddyDefaultModel,
  resolveWorkbuddyProjectFiles,
  parseOmpIncremental,
  resolveOmpSessionFiles,
  resolveOmpSubagentFiles,
  parsePiIncremental,
  resolvePiSessionFiles,
  resolvePiAgentDir,
  piAgentDirCollidesWithOmp,
  parseFreePiIncremental,
  resolveFreePiInstalls,
  freePiAgentDirCollision,
  resolveFreePiAgentDir,
  resolveFreePiSessionFiles,
  parsePrimeAgentIncremental,
  resolvePrimeAgentSessionFiles,
  resolvePrimeAgentDir,
  parseCraftIncremental,
  resolveCraftSessionFiles,
  resolveCraftWorkspaceRoots,
  parseGrokBuildIncremental,
  resolveGrokBuildSessions,
  ANTIGRAVITY_CURSOR_VERSION,
  ANTIGRAVITY_EXTRACTOR_REVISION,
  parseAntigravityIncremental,
  listAntigravitySessionFiles,
  listAntigravityTranscriptsWithStatus,
  estimateAntigravityTokens,
  resolveAntigravityDbPath,
  extractAntigravityGenInfo,
  readAntigravityConversationDb,
  parseKimiCodeIncremental,
  resolveKimiHome,
  resolveKimiCodeHome,
  resolveKimiCodeWireFiles,
  resolveKimiCodeDefaultModel,
  resolveKilocodeRoots,
  resolveZedDbPath,
  resolveGooseDbPath,
  listRolloutFilesDeep,
  readCodexRolloutSnapshot,
  filterColdCodexRolloutFiles,
  bucketKey,
} = require("../src/lib/rollout");
const { purgeProjectUsage } = require("../src/lib/project-usage-purge");

const { mockPlatform, mockMethod } = require("./helpers/mock");
const { resetWslProbeCache } = require("../src/lib/wsl-probe");

const antigravityTestTokens = (text) => estimateAntigravityTokens(text || "");

function mockWsl(t, { distro = "Ubuntu", user = "dev" } = {}) {
  mockMethod(t, cp, "execFileSync", (_cmd, args) => {
    if (args[0] === "-l" && args[1] === "-v") {
      return Buffer.from(`  NAME    STATE    VERSION\n* ${distro}  Running  2\n`, "utf16le");
    }
    if (args[0] === "-d" && args[1] === distro && args.includes("whoami")) {
      return Buffer.from(`${user}\n`, "utf8");
    }
    throw new Error(`unexpected wsl args: ${args.join(" ")}`);
  });
}

test("parseRolloutIncremental ignores repeated token_count records with unchanged totals", async () => {
  // Codex can repeat the same token_count record in a rollout. The cumulative
  // total_token_usage value is authoritative for a file; if it did not move,
  // the repeated last_token_usage must not be counted again.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage1 = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 2,
      reasoning_output_tokens: 0,
      total_tokens: 3,
    };
    const usage2 = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 2,
    };

    const totals1 = usage1;
    const totals2 = {
      input_tokens: usage1.input_tokens + usage2.input_tokens,
      cached_input_tokens: 0,
      output_tokens: usage1.output_tokens + usage2.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: usage1.total_tokens + usage2.total_tokens,
    };

    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:00:00.000Z", last: usage1, total: totals1 }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:01.000Z", last: usage1, total: totals1 }), // duplicate — counted again
      buildTokenCountLine({ ts: "2025-12-17T00:00:02.000Z", last: usage2, total: totals2 }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:03.000Z", last: usage2, total: totals2 }), // duplicate — counted again
    ];

    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 2);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "unknown");
    assert.equal(
      queued.reduce((sum, ev) => sum + Number(ev.total_tokens || 0), 0),
      usage1.total_tokens + usage2.total_tokens,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental preserves Unicode line separators inside physical JSONL records", async () => {
  for (const separator of ["\u2028", "\u2029"]) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-unicode-line-"));
    try {
      const rolloutPath = path.join(tmp, "rollout-test.jsonl");
      const queuePath = path.join(tmp, "queue.jsonl");
      const cursors = { version: 1, files: {}, updatedAt: null };
      const usage = (totalTokens) => ({
        input_tokens: totalTokens,
        cached_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: totalTokens,
      });
      const records = [
        JSON.stringify({
          type: "event_msg",
          timestamp: "2025-12-17T00:00:00.000Z",
          payload: {
            type: "token_count",
            annotation: `before${separator}after`,
            info: { last_token_usage: usage(100), total_token_usage: usage(100) },
          },
        }),
        buildTokenCountLine({
          ts: "2025-12-17T00:00:01.000Z",
          last: usage(50),
          total: usage(150),
        }),
      ];
      assert.ok(records[0].includes(separator));
      assert.doesNotThrow(() => JSON.parse(records[0]));
      await fs.writeFile(rolloutPath, records.join("\n") + "\n", "utf8");

      const result = await parseRolloutIncremental({
        rolloutFiles: [rolloutPath],
        cursors,
        queuePath,
      });

      assert.equal(result.eventsAggregated, 2);
      const queued = await readJsonLines(queuePath);
      assert.equal(queued.reduce((sum, event) => sum + event.total_tokens, 0), 150);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }
});

test("parseRolloutIncremental skips an invalid UTF-8 record and keeps surrounding usage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-invalid-utf8-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = (totalTokens) => ({
      input_tokens: totalTokens,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: totalTokens,
    });
    const first = buildTokenCountLine({
      ts: "2025-12-17T00:00:00.000Z",
      last: usage(100),
      total: usage(100),
    });
    const second = buildTokenCountLine({
      ts: "2025-12-17T00:00:01.000Z",
      last: usage(50),
      total: usage(150),
    });
    const invalidLine = buildTokenCountLine({
      ts: "2025-12-17T00:00:00.500Z",
      last: usage(9_900),
      total: usage(10_000),
      annotation: "BROKEN",
    });
    const invalid = Buffer.from(invalidLine);
    const invalidMarker = invalid.indexOf(Buffer.from("BROKEN"));
    assert.ok(invalidMarker >= 0);
    invalid[invalidMarker] = 0xff;
    const content = Buffer.concat([
      Buffer.from(`${first}\n`),
      invalid,
      Buffer.from(`\n${second}\n`),
    ]);
    await fs.writeFile(rolloutPath, content);

    const result = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });

    assert.equal(result.eventsAggregated, 2);
    assert.equal(cursors.files[rolloutPath].offset, content.length);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.reduce((sum, row) => sum + Number(row.total_tokens || 0), 0), 150);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental retries incomplete trailing JSONL records", async (t) => {
  const cases = [
    {
      name: "ASCII JSON truncation",
      splitOffset(line) {
        return line.indexOf(Buffer.from('"total_token_usage"')) + 8;
      },
    },
    {
      name: "UTF-8 character truncation",
      splitOffset(line) {
        return line.indexOf(Buffer.from("中")) + 1;
      },
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-partial-jsonl-"));
      try {
        const rolloutPath = path.join(tmp, "rollout-test.jsonl");
        const queuePath = path.join(tmp, "queue.jsonl");
        const cursors = { version: 1, files: {}, updatedAt: null };
        const usage = (totalTokens) => ({
          input_tokens: totalTokens,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: totalTokens,
        });
        const firstLine = Buffer.from(`${buildTokenCountLine({
          ts: "2025-12-17T00:00:00.000Z",
          last: usage(100),
          total: usage(100),
        })}\n`);
        const secondLine = Buffer.from(buildTokenCountLine({
          ts: "2025-12-17T00:00:01.000Z",
          last: usage(50),
          total: usage(150),
          annotation: "中",
        }));
        const splitOffset = testCase.splitOffset(secondLine);
        assert.ok(splitOffset > 0 && splitOffset < secondLine.length);
        await fs.writeFile(
          rolloutPath,
          Buffer.concat([firstLine, secondLine.subarray(0, splitOffset)]),
        );

        const first = await parseRolloutIncremental({
          rolloutFiles: [rolloutPath],
          cursors,
          queuePath,
        });
        assert.equal(first.eventsAggregated, 1);
        assert.equal(cursors.files[rolloutPath].offset, firstLine.length);

        await fs.appendFile(
          rolloutPath,
          Buffer.concat([secondLine.subarray(splitOffset), Buffer.from("\n")]),
        );
        const second = await parseRolloutIncremental({
          rolloutFiles: [rolloutPath],
          cursors,
          queuePath,
        });
        assert.equal(second.eventsAggregated, 1);
        const finalSize = (await fs.stat(rolloutPath)).size;
        assert.equal(cursors.files[rolloutPath].offset, finalSize);
        const queued = await readJsonLines(queuePath);
        assert.equal(queued.length, 2);
        assert.equal(Number(queued.at(-1)?.total_tokens || 0), 150);
      } finally {
        await fs.rm(tmp, { recursive: true, force: true });
      }
    });
  }
});

test("parseRolloutIncremental recovers from a legacy cursor inside a UTF-8 character", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-legacy-utf8-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const usage = (totalTokens) => ({
      input_tokens: totalTokens,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: totalTokens,
    });
    const first = buildTokenCountLine({
      ts: "2025-12-17T00:00:00.000Z",
      last: usage(100),
      total: usage(100),
      annotation: "中",
    });
    const second = buildTokenCountLine({
      ts: "2025-12-17T00:00:01.000Z",
      last: usage(50),
      total: usage(150),
    });
    const content = Buffer.from(`${first}\n${second}\n`);
    await fs.writeFile(rolloutPath, content);
    const stat = await fs.stat(rolloutPath);
    const markerStart = content.indexOf(Buffer.from("中"));
    const legacyOffset = markerStart + 1;
    assert.ok(markerStart > 0);
    assert.equal(content[legacyOffset] & 0xc0, 0x80);
    const cursors = {
      version: 1,
      files: {
        [rolloutPath]: {
          inode: stat.ino,
          offset: legacyOffset,
          lastTotal: usage(100),
          lastModel: "unknown",
        },
      },
      updatedAt: null,
    };

    const result = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });

    assert.equal(result.eventsAggregated, 1);
    assert.equal(cursors.files[rolloutPath].offset, content.length);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.reduce((sum, row) => sum + Number(row.total_tokens || 0), 0), 50);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental separates interleaved cumulative usage lineages", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-interleaved.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = (totalTokens) => ({
      input_tokens: totalTokens,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: totalTokens,
    });

    // A and B are independent Codex SessionState counters emitted into one
    // rollout. They intentionally share a context window to prove that the
    // parser follows cumulative lineage rather than treating that field as an
    // identity. The repeated A snapshot after B must remain a no-op.
    const initialLines = [
      buildTokenCountLine({ ts: "2026-07-24T04:45:39.000Z", last: usage(100), total: usage(100), contextWindow: 258400 }),
      buildTokenCountLine({ ts: "2026-07-24T04:45:45.000Z", last: usage(200), total: usage(200), contextWindow: 258400 }),
    ];
    const appendedLines = [
      buildTokenCountLine({ ts: "2026-07-24T04:46:02.000Z", last: usage(100), total: usage(100), contextWindow: 258400 }),
      buildTokenCountLine({ ts: "2026-07-24T04:46:05.000Z", last: usage(50), total: usage(250), contextWindow: 258400 }),
      buildTokenCountLine({ ts: "2026-07-24T04:46:10.000Z", last: usage(30), total: usage(130), contextWindow: 258400 }),
    ];
    await fs.writeFile(rolloutPath, initialLines.join("\n") + "\n", "utf8");

    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
    });
    assert.equal(first.eventsAggregated, 2);
    assert.equal(cursors.files[rolloutPath].tokenUsageBaselines.length, 2);

    await fs.appendFile(rolloutPath, appendedLines.join("\n") + "\n", "utf8");
    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
    });

    assert.equal(second.eventsAggregated, 2);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.equal(queued.at(-1).total_tokens, 100 + 200 + 50 + 30);
    assert.equal(cursors.files[rolloutPath].tokenUsageBaselines.length, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental does not re-count a session file rewritten with a new inode (issue #187)", async () => {
  // Codex-Manager atomically rewrites session rollout files (new inode, same
  // token data) when switching account/channel. The parser keys incremental
  // reads on inode, so a new inode forces a full from-zero re-scan. Without
  // event-level dedup that re-adds the whole file to the persistent hourly
  // buckets on every switch (issue #187). Event dedup keyed on
  // sessionUUID:eventTimestamp must make the re-scan idempotent.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(
      tmp,
      "rollout-2025-12-17T00-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl",
    );
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage1 = { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0, total_tokens: 15 };
    const usage2 = { input_tokens: 15, cached_input_tokens: 0, output_tokens: 7, reasoning_output_tokens: 0, total_tokens: 22 };
    const totals2 = { input_tokens: 25, cached_input_tokens: 0, output_tokens: 12, reasoning_output_tokens: 0, total_tokens: 37 };
    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:00:00.000Z", last: usage1, total: usage1 }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:01.000Z", last: usage2, total: totals2 }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const sumCodex = () =>
      Object.entries(cursors.hourly?.buckets || {})
        .filter(([k]) => k.startsWith("codex|"))
        .reduce((s, [, v]) => s + Number(v.totals?.total_tokens || 0), 0);

    await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath, source: "codex" });
    const afterFirst = sumCodex();
    assert.equal(afterFirst, totals2.total_tokens);
    assert.equal(cursors.codexHashes.length, 2);

    // Simulate Codex-Manager's atomic rewrite: identical content & path, NEW inode.
    cursors.files[rolloutPath].inode = (cursors.files[rolloutPath].inode || 0) + 1_000_000;
    await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath, source: "codex" });

    assert.equal(sumCodex(), afterFirst, "re-scan after inode change must not double-count");
    assert.equal(cursors.codexHashes.length, 2, "no new event keys on a pure re-scan");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("listRolloutFilesDeep finds flat archived_sessions files the strict scanner misses (issue #187)", async () => {
  // Codex-Manager archives sessions FLAT into ~/.codex/archived_sessions/ (no
  // YYYY/MM/DD nesting), which listRolloutFiles requires and therefore skips.
  // listRolloutFilesDeep must find rollout-*.jsonl at any depth.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-archived-"));
  try {
    const flat = path.join(tmp, "rollout-2026-02-04T11-55-57-019c26ca-e6bb-7e00-b33a-2ac67a11ddb9.jsonl");
    const nestedDir = path.join(tmp, "2025", "12", "24");
    await fs.mkdir(nestedDir, { recursive: true });
    const nested = path.join(nestedDir, "rollout-2025-12-24T09-40-54-019b4e04-2bd1-7661-b050-066f82a96566.jsonl");
    await fs.writeFile(flat, "{}\n", "utf8");
    await fs.writeFile(nested, "{}\n", "utf8");
    // a non-rollout file must be ignored
    await fs.writeFile(path.join(tmp, "notes.txt"), "x", "utf8");

    const found = await listRolloutFilesDeep(tmp);
    assert.deepEqual(found.sort(), [flat, nested].sort());
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("listRolloutFilesDeep caches unchanged directory inventory with 0 readdir calls, invalidates on change, and prunes deleted dirs (issue #1336)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-deep-cache-"));
  const realReaddir = fs.readdir;
  const countReaddirCalls = async (fn, predicate = () => true) => {
    let count = 0;
    fs.readdir = async function countedReaddir(target, ...args) {
      if (predicate(String(target))) count += 1;
      return realReaddir.call(this, target, ...args);
    };
    try {
      const value = await fn();
      return { count, value };
    } finally {
      fs.readdir = realReaddir;
    }
  };
  try {
    const rootA = path.join(tmp, "root-a", "archived_sessions");
    const rootB = path.join(tmp, "root-b", "archived_sessions");
    const nestedA1 = path.join(rootA, "2026", "06");
    const nestedA2 = path.join(rootA, "2026", "07");
    await fs.mkdir(nestedA1, { recursive: true });
    await fs.mkdir(nestedA2, { recursive: true });
    await fs.mkdir(rootB, { recursive: true });

    const flatA = path.join(rootA, "rollout-2026-06-01T10-00-00-019c26ca-e6bb-7e00-b33a-2ac67a11ddb1.jsonl");
    const nestedFile1 = path.join(nestedA1, "rollout-2026-06-15T10-00-00-019c26ca-e6bb-7e00-b33a-2ac67a11ddb2.jsonl");
    const nestedFile2 = path.join(nestedA2, "rollout-2026-07-01T10-00-00-019c26ca-e6bb-7e00-b33a-2ac67a11ddb3.jsonl");
    const flatB = path.join(rootB, "rollout-2026-06-02T10-00-00-019c26ca-e6bb-7e00-b33a-2ac67a11ddb4.jsonl");
    await Promise.all([
      fs.writeFile(flatA, "{}\n", "utf8"),
      fs.writeFile(nestedFile1, "{}\n", "utf8"),
      fs.writeFile(nestedFile2, "{}\n", "utf8"),
      fs.writeFile(flatB, "{}\n", "utf8"),
    ]);

    const cache = { version: 1, dirs: {} };
    const firstStatsA = {};
    const firstA = await countReaddirCalls(() =>
      listRolloutFilesDeep(rootA, { dirInventoryCache: cache, stats: firstStatsA }),
    );
    assert.deepEqual(firstA.value, [nestedFile1, nestedFile2, flatA].sort((a, b) => a.localeCompare(b)));
    assert.equal(firstA.count, 4);
    assert.equal(firstStatsA.dirInventoryCacheDirty, true);

    // Populate a sibling root into the same shared cache.
    const firstB = await listRolloutFilesDeep(rootB, { dirInventoryCache: cache });
    assert.deepEqual(firstB, [flatB]);
    assert.ok(cache.dirs[rootB]);

    // Second call on unchanged tree: 0 readdir calls, not dirty.
    const secondStatsA = {};
    const secondA = await countReaddirCalls(() =>
      listRolloutFilesDeep(rootA, { dirInventoryCache: cache, stats: secondStatsA }),
    );
    assert.deepEqual(secondA.value, firstA.value);
    assert.equal(secondA.count, 0);
    assert.equal(secondStatsA.dirInventoryCacheHits, 4);
    assert.equal(secondStatsA.dirInventoryCacheDirty, undefined);

    // Adding an archived file with an old file mtime into one nested dir only re-reads that dir.
    const addedOldMtime = path.join(nestedA1, "rollout-2025-01-01T00-00-00-019c26ca-e6bb-7e00-b33a-2ac67a11ddb5.jsonl");
    await fs.writeFile(addedOldMtime, "{}\n", "utf8");
    const oldTime = new Date("2025-01-01T00:00:00.000Z");
    await fs.utimes(addedOldMtime, oldTime, oldTime);
    const future = new Date(Date.now() + 2000);
    await fs.utimes(nestedA1, future, future);

    const thirdStatsA = {};
    const thirdA = await countReaddirCalls(() =>
      listRolloutFilesDeep(rootA, { dirInventoryCache: cache, stats: thirdStatsA }),
    );
    assert.ok(thirdA.value.includes(addedOldMtime), "backdated archived file must be discovered");
    assert.equal(thirdA.count, 1, "only the changed nested directory should be readdir'd");
    assert.equal(thirdStatsA.dirInventoryCacheDirty, true);

    // bypassCache forces readdir across all dirs without dirtying when unchanged.
    const bypassStatsA = {};
    const bypassA = await countReaddirCalls(() =>
      listRolloutFilesDeep(rootA, { dirInventoryCache: cache, bypassCache: true, stats: bypassStatsA }),
    );
    assert.equal(bypassA.count, 4);
    assert.deepEqual(bypassA.value, thirdA.value);
    assert.equal(bypassStatsA.dirInventoryCacheDirty, undefined);

    // Deleting a nested subdirectory prunes it cleanly while preserving rootB in the shared cache.
    await fs.rm(nestedA2, { recursive: true, force: true });
    const yearDir = path.join(rootA, "2026");
    const later = new Date(Date.now() + 4000);
    await fs.utimes(yearDir, later, later);
    const pruneStatsA = {};
    const afterPrune = await listRolloutFilesDeep(rootA, { dirInventoryCache: cache, stats: pruneStatsA });
    assert.equal(afterPrune.includes(nestedFile2), false);
    assert.equal(Object.hasOwn(cache.dirs, nestedA2), false, "deleted subdir must be pruned");
    assert.ok(cache.dirs[rootB], "pruning rootA must not evict sibling rootB");
    assert.equal(pruneStatsA.dirInventoryCacheDirty, true);

    // Corrupt cached filenames/subdirs/version fall back safely and repair the cache.
    cache.dirs[rootA].files = ["../escape.jsonl"];
    cache.dirs[rootA].subdirs = ["../escape"];
    const repaired = await listRolloutFilesDeep(rootA, { dirInventoryCache: cache });
    assert.deepEqual(repaired, afterPrune);
    assert.ok(cache.dirs[rootA].files.includes(path.basename(flatA)));
    assert.deepEqual(cache.dirs[rootA].subdirs, ["2026"]);

    cache.version = 99;
    const reset = await listRolloutFilesDeep(rootA, { dirInventoryCache: cache });
    assert.equal(cache.version, 1);
    assert.deepEqual(reset, afterPrune);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

async function compressZstdForTest(buf) {
  // Node >=22.15 has zlib.zstdCompressSync; Node 20 (engines.node) falls back
  // to @mongodb-js/zstd, matching production decodeDshZstd.
  const zlib = require("node:zlib");
  if (typeof zlib.zstdCompressSync === "function") return zlib.zstdCompressSync(buf);
  const { compress } = require("@mongodb-js/zstd");
  return Buffer.from(await compress(buf));
}

test("compressed Codex archives are discovered and counted once (issue #817)", async () => {
  // Newer Codex compresses older sessions to rollout-*.jsonl.zst, both under
  // sessions/** and flat in archived_sessions/. The scanner must discover
  // them, decode via the shared DSH zstd machinery, and dedup by
  // sessionUUID:timestamp so a re-sync is a no-op.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-817-"));
  try {
    const uuid = "019c26ca-e6bb-7e00-b33a-2ac67a11ddb9";
    const usage = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0, total_tokens: 150 };
    const lines = [
      JSON.stringify({ timestamp: "2026-06-09T10:00:00.000Z", type: "session_meta", payload: { id: uuid, cwd: "/tmp/proj" } }),
      buildTokenCountLine({ ts: "2026-06-09T10:01:00.000Z", last: usage, total: usage }),
    ];
    const text = lines.join("\n") + "\n";
    const compressed = await compressZstdForTest(Buffer.from(text, "utf8"));

    const archiveDir = path.join(tmp, "archived_sessions");
    await fs.mkdir(archiveDir, { recursive: true });
    const zstPath = path.join(archiveDir, `rollout-2026-06-09T10-00-00-${uuid}.jsonl.zst`);
    await fs.writeFile(zstPath, compressed);

    const found = await listRolloutFilesDeep(archiveDir);
    assert.ok(found.includes(zstPath), `compressed archive must be discovered, got ${JSON.stringify(found)}`);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const first = await parseRolloutIncremental({ rolloutFiles: [zstPath], cursors, queuePath, source: "codex" });
    assert.equal(first.eventsAggregated, 1, "compressed archive must contribute its token_count event");
    assert.equal(cursors.files[zstPath].offset, (await fs.stat(zstPath)).size, "cursor pins the compressed size");

    const second = await parseRolloutIncremental({ rolloutFiles: [zstPath], cursors, queuePath, source: "codex" });
    assert.equal(second.eventsAggregated, 0, "unchanged archive must not re-count");
    assert.equal(second.filesProcessed, 0, "unchanged archive must be skipped");

    // Multi-frame archives (concatenated zstd frames) must decode fully.
    const multiPath = path.join(archiveDir, `rollout-2026-06-10T10-00-00-${uuid}.jsonl.zst`);
    await fs.writeFile(multiPath, Buffer.concat([
      await compressZstdForTest(Buffer.from(text.slice(0, 40), "utf8")),
      await compressZstdForTest(Buffer.from(text.slice(40), "utf8")),
    ]));
    const foundMulti = await listRolloutFilesDeep(archiveDir);
    assert.ok(foundMulti.includes(multiPath), "multi-frame archive must be discovered");
    const cursors2 = { version: 1, files: {}, updatedAt: null };
    const multi = await parseRolloutIncremental({
      rolloutFiles: [multiPath], cursors: cursors2, queuePath: path.join(tmp, "queue2.jsonl"), source: "codex",
    });
    assert.equal(multi.eventsAggregated, 1, "multi-frame archive must decode all events");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("malformed compressed Codex archive does not abort the sync (issue #817)", async () => {
  // A truncated .zst must return null from the snapshot reader so the sync
  // loop keeps the prior cursor and continues with later rollout files.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-817-bad-"));
  try {
    const uuid = "019c26ca-e6bb-7e00-b33a-2ac67a11ddb9";
    const archiveDir = path.join(tmp, "archived_sessions");
    await fs.mkdir(archiveDir, { recursive: true });
    const badPath = path.join(archiveDir, `rollout-2026-06-09T10-00-00-${uuid}.jsonl.zst`);
    await fs.writeFile(badPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00])); // truncated zstd magic+frame

    const usage = { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0, total_tokens: 15 };
    const goodPath = path.join(archiveDir, `rollout-2026-06-09T11-00-00-${uuid}.jsonl`);
    await fs.writeFile(
      goodPath,
      [
        JSON.stringify({ timestamp: "2026-06-09T11:00:00.000Z", type: "session_meta", payload: { id: uuid, cwd: "/tmp/proj" } }),
        buildTokenCountLine({ ts: "2026-06-09T11:01:00.000Z", last: usage, total: usage }),
      ].join("\n") + "\n",
      "utf8",
    );

    assert.equal(await readCodexRolloutSnapshot(badPath), null, "malformed archive must yield null");

    const priorCursor = {
      inode: 424242,
      offset: 128,
      lastTotal: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      tokenUsageBaselines: null,
      lastModel: "gpt-5",
      lastServiceTier: null,
      modelAttributionState: null,
      updatedAt: "2026-06-09T09:00:00.000Z",
    };
    const cursors = { version: 1, files: { [badPath]: priorCursor }, updatedAt: null };
    const result = await parseRolloutIncremental({
      rolloutFiles: [badPath, goodPath],
      cursors,
      queuePath: path.join(tmp, "queue.jsonl"),
      source: "codex",
    });
    assert.equal(result.eventsAggregated, 1, "sibling jsonl must still be parsed after a bad archive");
    assert.deepEqual(
      cursors.files[badPath],
      priorCursor,
      "soft-fail must leave the prior archive cursor untouched even when inode changed",
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("malformed compressed Codex archive throws under strict rebuild policy (issue #817)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-817-strict-"));
  try {
    const uuid = "019c26ca-e6bb-7e00-b33a-2ac67a11ddb9";
    const archiveDir = path.join(tmp, "archived_sessions");
    await fs.mkdir(archiveDir, { recursive: true });
    const badPath = path.join(archiveDir, `rollout-2026-06-09T10-00-00-${uuid}.jsonl.zst`);
    await fs.writeFile(badPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
    await assert.rejects(
      () => parseRolloutIncremental({
        rolloutFiles: [badPath],
        cursors: { version: 1, files: {}, updatedAt: null },
        queuePath: path.join(tmp, "queue.jsonl"),
        source: "codex",
        invalidRecordPolicy: "throw",
      }),
      /unreadable Codex compressed archive/,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("compressed Codex project-only rescan keeps compressed-size cursor (issue #817)", async () => {
  // After a full sync, an expired project context must re-read cwd via the
  // snapshot decoder — never as raw compressed bytes — and leave the cursor
  // pinned to the compressed size so the next unchanged check still hits.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-817-proj-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const uuid = "019c26ca-e6bb-7e00-b33a-2ac67a11ddb9";
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    const text = [
      JSON.stringify({
        timestamp: "2026-01-26T00:00:00.000Z",
        type: "session_meta",
        payload: { id: uuid, cwd: repoRoot },
      }),
      buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
    ].join("\n") + "\n";
    const compressed = await compressZstdForTest(Buffer.from(text, "utf8"));
    const archiveDir = path.join(tmp, "archived_sessions");
    await fs.mkdir(archiveDir, { recursive: true });
    const rolloutPath = path.join(archiveDir, `rollout-2026-01-26T00-00-00-${uuid}.jsonl.zst`);
    await fs.writeFile(rolloutPath, compressed);

    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      source: "codex",
    });
    assert.equal(first.eventsAggregated, 1);
    const compressedSize = compressed.length;
    assert.equal(cursors.files[rolloutPath].offset, compressedSize);
    assert.equal(cursors.files[rolloutPath].projectOffset, compressedSize);

    await fs.writeFile(path.join(repoRoot, ".git", "config"), "", "utf8");
    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      source: "codex",
    });
    assert.equal(second.eventsAggregated, 0);
    assert.equal(cursors.files[rolloutPath].offset, compressedSize,
      "project-only rescan must not rewrite cursor to a decompressed newline offset");
    assert.equal(cursors.files[rolloutPath].projectOffset, compressedSize);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("compressed Codex archive growth does not inflate totals (issue #817)", async () => {
  // Same inode, larger compressed bytes: must full-rescan without retaining
  // lastTotal, or previously counted events are applied again.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-817-grow-"));
  try {
    const uuid = "019c26ca-e6bb-7e00-b33a-2ac67a11ddb9";
    const archiveDir = path.join(tmp, "archived_sessions");
    await fs.mkdir(archiveDir, { recursive: true });
    const rolloutPath = path.join(archiveDir, `rollout-2026-06-09T10-00-00-${uuid}.jsonl.zst`);

    function linesFor(totals) {
      return totals.map((total, index) => {
        const ts = `2026-06-09T10:0${index}:00.000Z`;
        const last = index === 0
          ? total
          : {
              input_tokens: total.input_tokens - totals[index - 1].input_tokens,
              cached_input_tokens: 0,
              output_tokens: total.output_tokens - totals[index - 1].output_tokens,
              reasoning_output_tokens: 0,
              total_tokens: total.total_tokens - totals[index - 1].total_tokens,
            };
        return [
          index === 0
            ? JSON.stringify({ timestamp: ts, type: "session_meta", payload: { id: uuid, cwd: "/tmp/proj" } })
            : null,
          buildTokenCountLine({ ts, last, total }),
        ].filter(Boolean).join("\n");
      }).join("\n") + "\n";
    }

    const firstTotals = [
      { input_tokens: 100, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 100 },
      { input_tokens: 200, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 200 },
    ];
    await fs.writeFile(rolloutPath, await compressZstdForTest(Buffer.from(linesFor(firstTotals), "utf8")));

    const cursors = { version: 1, files: {}, updatedAt: null };
    const queuePath = path.join(tmp, "queue.jsonl");
    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath], cursors, queuePath, source: "codex",
    });
    assert.equal(first.eventsAggregated, 2);

    const grownTotals = [
      ...firstTotals,
      { input_tokens: 350, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 350 },
    ];
    // Rewrite in place (same path); inode may or may not change on this FS —
    // force same-inode semantics by restoring the cursor inode after write.
    const prevInode = cursors.files[rolloutPath].inode;
    await fs.writeFile(rolloutPath, await compressZstdForTest(Buffer.from(linesFor(grownTotals), "utf8")));
    cursors.files[rolloutPath].inode = prevInode;

    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath], cursors, queuePath, source: "codex",
    });
    assert.equal(second.eventsAggregated, 1, "only the new event should aggregate");

    const queued = (await fs.readFile(queuePath, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
    const latest = queued[queued.length - 1];
    assert.equal(latest.total_tokens, 350, "lifetime total must be 350 not 450");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("unchanged compressed archive with publicRepoResolver does not inflate (issue #817)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-817-resolver-"));
  try {
    const uuid = "019c26ca-e6bb-7e00-b33a-2ac67a11ddb9";
    const archiveDir = path.join(tmp, "archived_sessions");
    await fs.mkdir(archiveDir, { recursive: true });
    const usage = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 100 };
    const usage2 = { input_tokens: 200, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 200 };
    const textBody = [
      JSON.stringify({ timestamp: "2026-06-09T10:00:00.000Z", type: "session_meta", payload: { id: uuid, cwd: "/tmp/proj" } }),
      buildTokenCountLine({ ts: "2026-06-09T10:01:00.000Z", last: usage, total: usage }),
      buildTokenCountLine({
        ts: "2026-06-09T10:02:00.000Z",
        last: {
          input_tokens: 100, cached_input_tokens: 0, output_tokens: 0,
          reasoning_output_tokens: 0, total_tokens: 100,
        },
        total: usage2,
      }),
    ].join("\n") + "\n";
    const rolloutPath = path.join(archiveDir, `rollout-2026-06-09T10-00-00-${uuid}.jsonl.zst`);
    await fs.writeFile(rolloutPath, await compressZstdForTest(Buffer.from(textBody, "utf8")));

    const cursors = { version: 1, files: {}, updatedAt: null };
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const resolver = async () => ({ owner: "acme", name: "proj", host: "github.com" });

    await parseRolloutIncremental({
      rolloutFiles: [rolloutPath], cursors, queuePath, projectQueuePath, source: "codex",
      publicRepoResolver: resolver,
    });
    const before = cursors.files[rolloutPath].lastTotal.total_tokens;
    await parseRolloutIncremental({
      rolloutFiles: [rolloutPath], cursors, queuePath, projectQueuePath, source: "codex",
      publicRepoResolver: resolver,
    });
    assert.equal(cursors.files[rolloutPath].lastTotal.total_tokens, before);
    assert.equal(before, 200);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental does not double-count a session moved sessions/ -> archived_sessions/ (issue #187)", async () => {
  // When Codex-Manager archives a session, the same rollout file (same session
  // UUID + event timestamps) reappears at a different path. Now that sync scans
  // archived_sessions/ too, re-reading the archived copy must be a no-op — the
  // event dedup keys on sessionUUID:eventTimestamp, both stable across the move.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const uuid = "019b4e04-2bd1-7661-b050-066f82a96566";
    const livePath = path.join(tmp, "sessions", "2025", "12", "24");
    await fs.mkdir(livePath, { recursive: true });
    const liveFile = path.join(livePath, `rollout-2025-12-24T09-40-54-${uuid}.jsonl`);
    const archivedDir = path.join(tmp, "archived_sessions");
    await fs.mkdir(archivedDir, { recursive: true });
    const archivedFile = path.join(archivedDir, `rollout-2025-12-24T09-40-54-${uuid}.jsonl`);
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage1 = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0, total_tokens: 150 };
    const totals2 = { input_tokens: 250, cached_input_tokens: 0, output_tokens: 120, reasoning_output_tokens: 0, total_tokens: 370 };
    const usage2 = { input_tokens: 150, cached_input_tokens: 0, output_tokens: 70, reasoning_output_tokens: 0, total_tokens: 220 };
    const lines = [
      buildTokenCountLine({ ts: "2025-12-24T09:40:54.000Z", last: usage1, total: usage1 }),
      buildTokenCountLine({ ts: "2025-12-24T09:40:55.000Z", last: usage2, total: totals2 }),
    ];
    const body = lines.join("\n") + "\n";
    await fs.writeFile(liveFile, body, "utf8");

    const sumCodex = () =>
      Object.entries(cursors.hourly?.buckets || {})
        .filter(([k]) => k.startsWith("codex|"))
        .reduce((s, [, v]) => s + Number(v.totals?.total_tokens || 0), 0);

    // Live: count once.
    await parseRolloutIncremental({ rolloutFiles: [liveFile], cursors, queuePath, source: "codex" });
    const afterLive = sumCodex();
    assert.equal(afterLive, totals2.total_tokens);

    // Archived (different path, same UUID + timestamps): must NOT re-count.
    await fs.writeFile(archivedFile, body, "utf8");
    await parseRolloutIncremental({ rolloutFiles: [archivedFile], cursors, queuePath, source: "codex" });
    assert.equal(sumCodex(), afterLive, "archived copy of a counted session must not double-count");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental deduplicates Acode live and archived session copies independently", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-acode-rollout-"));
  try {
    const uuid = "019b4e04-2bd1-7661-b050-066f82a96567";
    const liveDir = path.join(tmp, ".acode", "sessions", "2026", "08", "31");
    const archiveDir = path.join(tmp, ".acode", "archived_sessions");
    await fs.mkdir(liveDir, { recursive: true });
    await fs.mkdir(archiveDir, { recursive: true });
    const fileName = `rollout-2026-08-31T00-00-00-${uuid}.jsonl`;
    const liveFile = path.join(liveDir, fileName);
    const archiveFile = path.join(archiveDir, fileName);
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = {
      version: 1,
      files: {},
      codexHashes: ["codex-session:2026-08-31T00:00:01.000Z"],
      updatedAt: null,
    };
    const usage = {
      input_tokens: 100,
      cached_input_tokens: 40,
      output_tokens: 20,
      reasoning_output_tokens: 5,
      total_tokens: 120,
    };
    const body = [
      buildTurnContextLine({ model: "xopglm52" }),
      buildTokenCountLine({ ts: "2026-08-31T00:00:01.000Z", last: usage, total: usage }),
    ].join("\n") + "\n";
    await fs.writeFile(liveFile, body, "utf8");
    await fs.writeFile(archiveFile, body, "utf8");

    await parseRolloutIncremental({
      rolloutFiles: [{ path: liveFile, source: "acode" }],
      cursors,
      queuePath,
    });
    const afterLive = Object.entries(cursors.hourly.buckets)
      .filter(([key]) => key.startsWith("acode|"))
      .reduce((sum, [, bucket]) => sum + bucket.totals.total_tokens, 0);
    assert.equal(afterLive, usage.total_tokens);

    await parseRolloutIncremental({
      rolloutFiles: [{ path: archiveFile, source: "acode" }],
      cursors,
      queuePath,
    });
    const afterArchive = Object.entries(cursors.hourly.buckets)
      .filter(([key]) => key.startsWith("acode|"))
      .reduce((sum, [, bucket]) => sum + bucket.totals.total_tokens, 0);
    assert.equal(afterArchive, afterLive);
    assert.equal(cursors.acodeHashes.length, 1);
    assert.deepEqual(cursors.codexHashes, ["codex-session:2026-08-31T00:00:01.000Z"]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental leaves Acode dedup state absent when no Acode files participate", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-acode-cursor-"));
  try {
    const cursors = { version: 1, files: {}, updatedAt: null };
    await parseRolloutIncremental({
      rolloutFiles: [],
      cursors,
      queuePath: path.join(tmp, "queue.jsonl"),
      source: "codex",
    });
    assert.equal(Object.hasOwn(cursors, "acodeHashes"), false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental prefers cumulative total_token_usage delta over larger last_token_usage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage1 = {
      input_tokens: 10,
      cached_input_tokens: 0,
      output_tokens: 5,
      reasoning_output_tokens: 0,
      total_tokens: 15,
    };
    const inflatedLast = {
      input_tokens: 100,
      cached_input_tokens: 0,
      output_tokens: 50,
      reasoning_output_tokens: 0,
      total_tokens: 150,
    };
    const totals2 = {
      input_tokens: 14,
      cached_input_tokens: 0,
      output_tokens: 8,
      reasoning_output_tokens: 0,
      total_tokens: 22,
    };

    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:00:00.000Z", last: usage1, total: usage1 }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:01.000Z", last: inflatedLast, total: totals2 }),
    ];

    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 2);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, 14);
    assert.equal(queued[0].output_tokens, 8);
    assert.equal(queued[0].total_tokens, 22);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental emits project usage buckets with canonicalized project_ref", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = git@github.com:acme/alpha.git\n`,
      "utf8",
    );

    const rolloutPath = path.join(repoRoot, "sessions", "2025", "12", "17", "rollout-test.jsonl");
    await fs.mkdir(path.dirname(rolloutPath), { recursive: true });

    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage = {
      input_tokens: 2,
      cached_input_tokens: 1,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 6,
    };

    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:10:00.000Z", last: usage, total: usage }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const publicRepoResolver = async ({ projectRef }) => {
      if (!projectRef) return { status: "blocked", projectKey: null, projectRef: null };
      return {
        status: "public_verified",
        projectKey: "acme/alpha",
        projectRef: "https://github.com/acme/alpha",
      };
    };

    await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });

    const projectQueued = await readJsonLines(projectQueuePath);
    assert.equal(projectQueued.length, 1);
    assert.equal(projectQueued[0].project_ref, "https://github.com/acme/alpha");
    assert.equal(projectQueued[0].project_key, "acme/alpha");
    assert.equal(projectQueued[0].source, "codex");
    assert.equal(projectQueued[0].hour_start, "2025-12-17T00:00:00.000Z");
    // Codex reports input_tokens inclusive of cached; the parser subtracts
    // cached so the stored value is pure non-cached input.
    assert.equal(
      projectQueued[0].input_tokens,
      usage.input_tokens - usage.cached_input_tokens,
    );
    assert.equal(projectQueued[0].cached_input_tokens, usage.cached_input_tokens);
    assert.equal(projectQueued[0].output_tokens, usage.output_tokens);
    assert.equal(projectQueued[0].reasoning_output_tokens, usage.reasoning_output_tokens);
    assert.equal(projectQueued[0].total_tokens, usage.total_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental uses turn_context cwd to resolve project context", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );

    const sessionsDir = path.join(tmp, "sessions", "2026", "01", "26");
    await fs.mkdir(sessionsDir, { recursive: true });
    const rolloutPath = path.join(sessionsDir, "rollout-test.jsonl");

    const usage = {
      input_tokens: 2,
      cached_input_tokens: 1,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 6,
    };

    const lines = [
      buildTurnContextLine({ model: "gpt-4", cwd: repoRoot }),
      buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const publicRepoResolver = async ({ projectRef }) => ({
      status: "public_verified",
      projectKey: "acme/alpha",
      projectRef,
    });

    await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });

    const projectQueued = await readJsonLines(projectQueuePath);
    assert.equal(projectQueued.length, 1);
    assert.equal(projectQueued[0].project_key, "acme/alpha");
    assert.equal(projectQueued[0].project_ref, "https://github.com/acme/alpha");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental skips unchanged files when project state is disabled", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "2026", "01", "26");
    await fs.mkdir(sessionsDir, { recursive: true });
    const rolloutPath = path.join(sessionsDir, "rollout-test.jsonl");
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    await fs.writeFile(
      rolloutPath,
      [
        buildTurnContextLine({ model: "gpt-4" }),
        buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
      ].join("\n") + "\n",
      "utf8",
    );

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
    });
    assert.equal(first.filesProcessed, 1);

    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
    });
    assert.equal(second.filesProcessed, 0);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental skips unchanged project-enabled files after project EOF is recorded", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const rolloutPath = path.join(repoRoot, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    await fs.writeFile(
      rolloutPath,
      [
        buildTurnContextLine({ model: "gpt-4" }),
        buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
      ].join("\n") + "\n",
      "utf8",
    );

    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(first.filesProcessed, 1);
    assert.equal(first.projectBucketsQueued, 1);
    assert.equal(cursors.files[rolloutPath].projectOffset, cursors.files[rolloutPath].offset);
    assert.equal(cursors.files[rolloutPath].projectFileContext.configPath.endsWith("config"), true);

    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 0);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
    assert.equal(second.projectBucketsQueued, 0);

    await fs.writeFile(path.join(repoRoot, ".git", "config"), "", "utf8");
    const third = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(third.filesProcessed, 1);
    assert.equal(third.eventsAggregated, 0);
    assert.equal(third.bucketsQueued, 0);
    assert.equal(cursors.projectHourly.projects["acme/alpha"].status, "blocked");
    assert.equal(cursors.projectHourly.projects["acme/alpha"].purge_pending, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental skips unchanged codex sessions using turn_context cwd project freshness", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const sessionsDir = path.join(tmp, ".codex", "sessions", "2026", "01", "26");
    await fs.mkdir(sessionsDir, { recursive: true });
    const rolloutPath = path.join(sessionsDir, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    await fs.writeFile(
      rolloutPath,
      [
        buildTurnContextLine({ model: "gpt-4", cwd: repoRoot }),
        buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
      ].join("\n") + "\n",
      "utf8",
    );

    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(first.filesProcessed, 1);
    assert.equal(first.projectBucketsQueued, 1);
    assert.equal(cursors.files[rolloutPath].projectFileContext.configPath.endsWith("config"), true);

    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 0);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.projectBucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental recovers legacy Codex EOF cursor project freshness from turn_context cwd", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const sessionsDir = path.join(tmp, ".codex", "sessions", "2026", "01", "26");
    await fs.mkdir(sessionsDir, { recursive: true });
    const rolloutPath = path.join(
      sessionsDir,
      "rollout-2026-01-26T00-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl",
    );
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    await fs.writeFile(
      rolloutPath,
      [
        buildTurnContextLine({ model: "gpt-4", cwd: repoRoot, annotation: "left\u2028right" }),
        buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
      ].join("\n") + "\n",
      "utf8",
    );

    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
    });
    assert.equal(first.filesProcessed, 1);
    assert.equal(cursors.files[rolloutPath].projectOffset, undefined);

    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 1);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
    assert.equal(second.projectBucketsQueued, 0);
    assert.equal(cursors.files[rolloutPath].projectOffset, cursors.files[rolloutPath].offset);
    assert.equal(cursors.files[rolloutPath].projectFileContext.configPath.endsWith("config"), true);

    const third = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(third.filesProcessed, 0);
    assert.equal(third.eventsAggregated, 0);
    assert.equal(third.projectBucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental retries a partial legacy project-context-only tail", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-project-partial-"));
  let rolloutHandle;
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const sessionsDir = path.join(tmp, ".codex", "sessions", "2026", "01", "26");
    await fs.mkdir(sessionsDir, { recursive: true });
    const rolloutPath = path.join(
      sessionsDir,
      "rollout-2026-01-26T00-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl",
    );
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    const completePrefix = Buffer.from(`${buildTokenCountLine({
      ts: "2026-01-26T00:10:00.000Z",
      last: usage,
      total: usage,
    })}\n`);
    const contextLine = Buffer.from(buildTurnContextLine({
      model: "gpt-4",
      cwd: repoRoot,
      annotation: "left\u2028right",
    }));
    const splitOffset = contextLine.indexOf(Buffer.from(repoRoot)) + 3;
    assert.ok(splitOffset > 0 && splitOffset < contextLine.length);
    const initialContent = Buffer.concat([completePrefix, contextLine.subarray(0, splitOffset)]);
    await fs.writeFile(rolloutPath, initialContent);
    rolloutHandle = await fs.open(rolloutPath, "a+");
    const stat = await rolloutHandle.stat();
    const cursors = {
      version: 1,
      files: {
        [rolloutPath]: {
          inode: stat.ino,
          offset: initialContent.length,
          lastTotal: usage,
          lastModel: "gpt-4",
        },
      },
      updatedAt: null,
    };

    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(first.filesProcessed, 1);
    assert.equal(first.eventsAggregated, 0);
    assert.equal(cursors.files[rolloutPath].offset, completePrefix.length);
    assert.equal(cursors.files[rolloutPath].projectOffset, completePrefix.length);
    assert.equal(Boolean(cursors.files[rolloutPath].projectFileContext?.configPath), false);

    await rolloutHandle.appendFile(
      Buffer.concat([contextLine.subarray(splitOffset), Buffer.from("\n")]),
    );
    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 1);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(cursors.files[rolloutPath].offset, (await rolloutHandle.stat()).size);
    assert.equal(cursors.files[rolloutPath].projectFileContext.configPath.endsWith("config"), true);
  } finally {
    await rolloutHandle?.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental gives legacy project cursors one EOF pass before skipping", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const rolloutPath = path.join(repoRoot, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    await fs.writeFile(
      rolloutPath,
      [
        buildTurnContextLine({ model: "gpt-4" }),
        buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
      ].join("\n") + "\n",
      "utf8",
    );

    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
    });
    assert.equal(first.filesProcessed, 1);
    assert.equal(cursors.files[rolloutPath].projectOffset, undefined);

    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 1);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
    assert.equal(cursors.files[rolloutPath].projectOffset, cursors.files[rolloutPath].offset);

    const third = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(third.filesProcessed, 0);
    assert.equal(third.eventsAggregated, 0);
    assert.equal(third.bucketsQueued, 0);
    assert.equal(third.projectBucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental does not skip unchanged project files with a custom resolver", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const rolloutPath = path.join(repoRoot, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    await fs.writeFile(
      rolloutPath,
      [
        buildTurnContextLine({ model: "gpt-4" }),
        buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
      ].join("\n") + "\n",
      "utf8",
    );

    let resolverCalls = 0;
    const publicRepoResolver = async ({ projectRef }) => {
      resolverCalls += 1;
      return { status: "public_verified", projectKey: "acme/alpha", projectRef };
    };

    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });
    assert.equal(first.filesProcessed, 1);

    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });
    assert.equal(second.filesProcessed, 1);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(resolverCalls, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental throttles unchanged files after missing project context", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(repoRoot, { recursive: true });
    const rolloutPath = path.join(repoRoot, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    await fs.writeFile(
      rolloutPath,
      [
        buildTurnContextLine({ model: "gpt-4" }),
        buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
      ].join("\n") + "\n",
      "utf8",
    );

    const first = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(first.filesProcessed, 1);
    assert.equal(cursors.files[rolloutPath].projectFileContext.absent, true);
    assert.equal(typeof cursors.files[rolloutPath].projectFileContext.checkedAtMs, "number");

    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );

    const second = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 0);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(cursors.files[rolloutPath].projectFileContext.absent, true);

    cursors.files[rolloutPath].projectFileContext.checkedAtMs = 1;
    const third = await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(third.filesProcessed, 1);
    assert.equal(third.eventsAggregated, 0);
    assert.equal(cursors.files[rolloutPath].projectFileContext.configPath.endsWith("config"), true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental memoizes project config freshness during idle scans", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  const realStat = fs.stat;
  try {
    const repoRoot = path.join(tmp, "repo");
    const configPath = path.join(repoRoot, ".git", "config");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const sessionsDir = path.join(tmp, ".codex", "sessions", "2026", "01", "26");
    await fs.mkdir(sessionsDir, { recursive: true });
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    const rolloutFiles = [];
    for (let i = 0; i < 3; i += 1) {
      const rolloutPath = path.join(sessionsDir, `rollout-test-${i}.jsonl`);
      rolloutFiles.push(rolloutPath);
      await fs.writeFile(
        rolloutPath,
        [
          buildTurnContextLine({ model: "gpt-4", cwd: repoRoot }),
          buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
        ].join("\n") + "\n",
        "utf8",
      );
    }

    await parseRolloutIncremental({
      rolloutFiles,
      cursors,
      queuePath,
      projectQueuePath,
    });

    let configStats = 0;
    fs.stat = async function countedStat(target, ...args) {
      if (String(target) === configPath) configStats += 1;
      return realStat.call(this, target, ...args);
    };
    const second = await parseRolloutIncremental({
      rolloutFiles,
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 0);
    assert.equal(configStats, 1);
  } finally {
    fs.stat = realStat;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental keeps project EOF fast path scoped to codex source", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const rolloutPath = path.join(repoRoot, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    await fs.writeFile(
      rolloutPath,
      [
        buildTurnContextLine({ model: "gpt-4" }),
        buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
      ].join("\n") + "\n",
      "utf8",
    );

    const first = await parseRolloutIncremental({
      rolloutFiles: [{ path: rolloutPath, source: "every-code" }],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(first.filesProcessed, 1);
    assert.equal(cursors.files[rolloutPath].projectOffset, undefined);

    const second = await parseRolloutIncremental({
      rolloutFiles: [{ path: rolloutPath, source: "every-code" }],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 1);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(cursors.files[rolloutPath].projectOffset, undefined);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental bounds concurrent metadata reads while preserving parse order", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-stat-"));
  const realStat = fs.stat;
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const rolloutFiles = [];
    const cursors = { version: 1, files: {}, updatedAt: null };
    for (let index = 0; index < 40; index += 1) {
      const rolloutPath = path.join(tmp, `rollout-${String(index).padStart(2, "0")}.jsonl`);
      await fs.writeFile(rolloutPath, "", "utf8");
      const stat = await realStat(rolloutPath);
      rolloutFiles.push(rolloutPath);
      cursors.files[rolloutPath] = { inode: stat.ino || 0, offset: stat.size };
    }

    let inFlight = 0;
    let maxInFlight = 0;
    fs.stat = async function delayedStat(target, ...args) {
      if (!rolloutFiles.includes(String(target))) {
        return realStat.call(this, target, ...args);
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await realStat.call(this, target, ...args);
      } finally {
        inFlight -= 1;
      }
    };

    const result = await parseRolloutIncremental({ rolloutFiles, cursors, queuePath });
    assert.equal(result.filesProcessed, 0);
    assert.ok(maxInFlight > 1, `expected concurrent stat calls, observed ${maxInFlight}`);
    assert.ok(maxInFlight <= 32, `stat concurrency must stay bounded, observed ${maxInFlight}`);
    assert.deepEqual(Object.keys(cursors.files), rolloutFiles);
  } finally {
    fs.stat = realStat;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("filterColdCodexRolloutFiles skips historical EOF Codex files without statting them", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  const realStat = fs.stat;
  try {
    const oldPath = path.join(
      tmp,
      ".codex",
      "sessions",
      "2026",
      "01",
      "01",
      "rollout-2026-01-01T00-00-00-019f16bd-1111-7222-8333-444444444444.jsonl",
    );
    const recentPath = path.join(
      tmp,
      ".codex",
      "sessions",
      "2026",
      "07",
      "02",
      "rollout-2026-07-02T00-00-00-019f16bd-2222-7333-8444-555555555555.jsonl",
    );
    const otherSourcePath = path.join(
      tmp,
      ".code",
      "sessions",
      "rollout-2026-01-01T00-00-00-019f16bd-3333-7444-8555-666666666666.jsonl",
    );
    let rolloutStats = 0;
    fs.stat = async function countedStat(target, ...args) {
      if (String(target).endsWith(".jsonl")) rolloutStats += 1;
      return realStat.call(this, target, ...args);
    };

    const filtered = await filterColdCodexRolloutFiles({
      rolloutFiles: [
        { path: oldPath, source: "codex" },
        { path: recentPath, source: "codex" },
        { path: otherSourcePath, source: "every-code" },
      ],
      cursors: {
        files: {
          [oldPath]: { offset: 123, projectOffset: 123 },
          [recentPath]: { offset: 123, projectOffset: 123 },
          [otherSourcePath]: { offset: 123 },
        },
      },
      projectEnabled: false,
      nowMs: Date.UTC(2026, 6, 2),
    });

    assert.equal(filtered.skipped, 1);
    assert.deepEqual(
      filtered.rolloutFiles.map((entry) => entry.path),
      [recentPath, otherSourcePath],
    );
    assert.equal(rolloutStats, 0);
  } finally {
    fs.stat = realStat;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("filterColdCodexRolloutFiles re-reads a recent cold rollout that grew past its cursor (#592)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  const realStat = fs.stat;
  try {
    // nowMs is 2026-07-05 local; a session created 07-02 is outside the two-day
    // active window but well inside the growth-stat window.
    const now = new Date(2026, 6, 5, 12, 0, 0).getTime();
    const dayDir = path.join(tmp, ".codex", "sessions", "2026", "07", "02");
    await fs.mkdir(dayDir, { recursive: true });
    const grownPath = path.join(dayDir, "rollout-2026-07-02T09-00-00-019f16bd-aaaa-7222-8333-444444444444.jsonl");
    const eofPath = path.join(dayDir, "rollout-2026-07-02T10-00-00-019f16bd-bbbb-7222-8333-444444444444.jsonl");
    const ancientPath = path.join(
      tmp, ".codex", "sessions", "2026", "01", "01",
      "rollout-2026-01-01T00-00-00-019f16bd-cccc-7222-8333-444444444444.jsonl",
    );
    // A rollout from today keeps 07-02 out of the "newest date present" slot,
    // which activeCodexRolloutDates always treats as active.
    const todayPath = path.join(
      tmp, ".codex", "sessions", "2026", "07", "05",
      "rollout-2026-07-05T08-00-00-019f16bd-dddd-7222-8333-444444444444.jsonl",
    );
    await fs.writeFile(grownPath, "x".repeat(200));
    await fs.writeFile(eofPath, "x".repeat(123));
    let rolloutStats = 0;
    fs.stat = async function countedStat(target, ...args) {
      if (String(target).endsWith(".jsonl")) rolloutStats += 1;
      return realStat.call(this, target, ...args);
    };

    const filtered = await filterColdCodexRolloutFiles({
      rolloutFiles: [
        { path: grownPath, source: "codex" },
        { path: eofPath, source: "codex" },
        { path: ancientPath, source: "codex" },
        { path: todayPath, source: "codex" },
      ],
      cursors: {
        files: {
          [grownPath]: { offset: 123, projectOffset: 123 },
          [eofPath]: { offset: 123, projectOffset: 123 },
          [ancientPath]: { offset: 123, projectOffset: 123 },
          [todayPath]: { offset: 5, projectOffset: 5 },
        },
      },
      projectEnabled: false,
      nowMs: now,
    });

    // The grown file is parsed again (from its offset) alongside today's; the
    // file still at EOF and the ancient one are skipped. Only the two recent
    // cold files were stat'ed — the ancient file waits for the daily audit.
    assert.deepEqual(filtered.rolloutFiles.map((entry) => entry.path), [grownPath, todayPath]);
    assert.equal(filtered.skipped, 2);
    assert.equal(rolloutStats, 2);
  } finally {
    fs.stat = realStat;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("filterColdCodexRolloutFiles keeps project-stale historical files parseable", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    const configPath = path.join(repoRoot, ".git", "config");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      `[remote "origin"]\n\turl = https://github.com/acme/changed.git\n`,
      "utf8",
    );
    const configStat = await fs.stat(configPath);
    const rolloutPath = path.join(
      tmp,
      ".codex",
      "sessions",
      "2026",
      "01",
      "01",
      "rollout-2026-01-01T00-00-00-019f16bd-4444-7555-8666-777777777777.jsonl",
    );

    const filtered = await filterColdCodexRolloutFiles({
      rolloutFiles: [{ path: rolloutPath, source: "codex" }],
      cursors: {
        files: {
          [rolloutPath]: {
            offset: 123,
            projectOffset: 123,
            projectFileContext: {
              configPath,
              configMtimeMs: configStat.mtimeMs - 1,
              configSize: configStat.size,
            },
          },
        },
      },
      projectEnabled: true,
      nowMs: Date.UTC(2026, 6, 2),
    });

    assert.equal(filtered.skipped, 0);
    assert.deepEqual(filtered.rolloutFiles, [{ path: rolloutPath, source: "codex" }]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental re-reads same-inode truncation when project state is disabled", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const firstUsage = {
      input_tokens: 20,
      cached_input_tokens: 0,
      output_tokens: 5,
      reasoning_output_tokens: 0,
      total_tokens: 25,
    };
    await fs.writeFile(
      rolloutPath,
      [
        buildTurnContextLine({ model: "gpt-4" }),
        buildTokenCountLine({
          ts: "2026-01-26T00:10:00.000Z",
          last: firstUsage,
          total: firstUsage,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    const beforeOffset = cursors.files[rolloutPath].offset;

    const secondUsage = {
      input_tokens: 3,
      cached_input_tokens: 0,
      output_tokens: 4,
      reasoning_output_tokens: 0,
      total_tokens: 7,
    };
    const truncatedBody =
      buildTokenCountLine({
        ts: "2026-01-26T00:20:00.000Z",
        last: secondUsage,
        total: secondUsage,
      }) + "\n";
    const rewriteHandle = await fs.open(rolloutPath, "r+");
    let beforeStat;
    let afterStat;
    let second;
    try {
      beforeStat = await rewriteHandle.stat();
      await rewriteHandle.truncate(0);
      await rewriteHandle.write(truncatedBody, 0, "utf8");
      afterStat = await rewriteHandle.stat();

      assert.equal(afterStat.ino, beforeStat.ino);
      assert.ok(afterStat.size < beforeOffset);

      second = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
      assert.equal(second.filesProcessed, 1);
      assert.equal(second.eventsAggregated, 1);
      assert.equal(cursors.files[rolloutPath].offset, afterStat.size);

      const thirdUsage = {
        input_tokens: 5,
        cached_input_tokens: 0,
        output_tokens: 5,
        reasoning_output_tokens: 0,
        total_tokens: 10,
      };
      const appendedBody =
        buildTokenCountLine({
          ts: "2026-01-26T00:30:00.000Z",
          last: thirdUsage,
          total: thirdUsage,
        }) + "\n";
      await rewriteHandle.write(appendedBody, afterStat.size, "utf8");
    } finally {
      await rewriteHandle.close();
    }
    const third = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(third.filesProcessed, 1);
    assert.equal(third.eventsAggregated, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental uses session_meta cwd to resolve project context", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );

    const sessionsDir = path.join(tmp, "sessions", "2026", "01", "26");
    await fs.mkdir(sessionsDir, { recursive: true });
    const rolloutPath = path.join(sessionsDir, "rollout-test.jsonl");

    const usage = {
      input_tokens: 2,
      cached_input_tokens: 1,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 6,
    };

    const lines = [
      buildSessionMetaLine({ model: "gpt-4", cwd: repoRoot }),
      buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const publicRepoResolver = async ({ projectRef }) => ({
      status: "public_verified",
      projectKey: "acme/alpha",
      projectRef,
    });

    await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });

    const projectQueued = await readJsonLines(projectQueuePath);
    assert.equal(projectQueued.length, 1);
    assert.equal(projectQueued[0].project_key, "acme/alpha");
    assert.equal(projectQueued[0].project_ref, "https://github.com/acme/alpha");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental marks blocked when remote is missing but repo_root_hash matches", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    const configPath = path.join(repoRoot, ".git", "config");
    await fs.writeFile(
      configPath,
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );

    const rolloutPath = path.join(repoRoot, "rollout-test.jsonl");
    const usage = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 2,
      reasoning_output_tokens: 0,
      total_tokens: 3,
    };
    const lines = [
      buildTokenCountLine({ ts: "2026-01-26T00:10:00.000Z", last: usage, total: usage }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const publicRepoResolver = async ({ projectRef }) => {
      if (!projectRef) return { status: "blocked", projectKey: null, projectRef: null };
      return { status: "public_verified", projectKey: "acme/alpha", projectRef };
    };

    await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });

    assert.equal(cursors.projectHourly.projects["acme/alpha"].status, "public_verified");
    assert.ok(cursors.projectHourly.projects["acme/alpha"].repo_root_hash);

    await fs.writeFile(configPath, "", "utf8");

    await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });

    assert.equal(cursors.projectHourly.projects["acme/alpha"].status, "blocked");
    assert.equal(cursors.projectHourly.projects["acme/alpha"].purge_pending, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental strips credentials from project_ref", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://token@github.com/acme/alpha.git\n`,
      "utf8",
    );

    const rolloutPath = path.join(repoRoot, "sessions", "2025", "12", "17", "rollout-test.jsonl");
    await fs.mkdir(path.dirname(rolloutPath), { recursive: true });

    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage = {
      input_tokens: 2,
      cached_input_tokens: 1,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 6,
    };

    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:10:00.000Z", last: usage, total: usage }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const publicRepoResolver = async ({ projectRef }) => {
      if (!projectRef) return { status: "blocked", projectKey: null, projectRef: null };
      return {
        status: "public_verified",
        projectKey: "acme/alpha",
        projectRef: "https://github.com/acme/alpha",
      };
    };

    await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });

    const projectQueued = await readJsonLines(projectQueuePath);
    assert.equal(projectQueued.length, 1);
    assert.equal(projectQueued[0].project_ref, "https://github.com/acme/alpha");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental ignores local path project_ref", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = /Users/alice/projects/alpha\n`,
      "utf8",
    );

    const rolloutPath = path.join(repoRoot, "sessions", "2025", "12", "17", "rollout-test.jsonl");
    await fs.mkdir(path.dirname(rolloutPath), { recursive: true });

    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage = {
      input_tokens: 2,
      cached_input_tokens: 1,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 6,
    };

    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:10:00.000Z", last: usage, total: usage }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const publicRepoResolver = async ({ projectRef }) => {
      if (!projectRef) return { status: "blocked", projectKey: null, projectRef: null };
      return {
        status: "public_verified",
        projectKey: "acme/alpha",
        projectRef: "https://github.com/acme/alpha",
      };
    };

    await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });

    const projectQueued = await readJsonLines(projectQueuePath);
    assert.equal(projectQueued.length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental skips project usage when repo is blocked", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const repoRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      `[remote "origin"]\n\turl = git@github.com:acme/alpha.git\n`,
      "utf8",
    );

    const rolloutPath = path.join(repoRoot, "sessions", "2025", "12", "17", "rollout-test.jsonl");
    await fs.mkdir(path.dirname(rolloutPath), { recursive: true });

    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage = {
      input_tokens: 2,
      cached_input_tokens: 1,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 6,
    };

    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:10:00.000Z", last: usage, total: usage }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const publicRepoResolver = async () => ({
      status: "blocked",
      projectKey: "acme/alpha",
      projectRef: "https://github.com/acme/alpha",
    });

    await parseRolloutIncremental({
      rolloutFiles: [rolloutPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });

    const projectQueued = await readJsonLines(projectQueuePath);
    assert.equal(projectQueued.length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental splits usage into half-hour buckets", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage1 = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 1,
    };
    const usage2 = {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 2,
      reasoning_output_tokens: 0,
      total_tokens: 2,
    };

    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:10:00.000Z", last: usage1, total: usage1 }),
      buildTokenCountLine({
        ts: "2025-12-17T00:40:00.000Z",
        last: usage2,
        total: {
          input_tokens: usage1.input_tokens + usage2.input_tokens,
          cached_input_tokens: 0,
          output_tokens: usage1.output_tokens + usage2.output_tokens,
          reasoning_output_tokens: 0,
          total_tokens: usage1.total_tokens + usage2.total_tokens,
        },
      }),
    ];

    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 2);
    assert.equal(res.bucketsQueued, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    const byBucket = new Map(queued.map((row) => [row.hour_start, row]));
    assert.equal(byBucket.size, 2);
    assert.equal(byBucket.get("2025-12-17T00:00:00.000Z")?.total_tokens, usage1.total_tokens);
    assert.equal(byBucket.get("2025-12-17T00:00:00.000Z")?.conversation_count, 1);
    assert.equal(byBucket.get("2025-12-17T00:30:00.000Z")?.total_tokens, usage2.total_tokens);
    assert.equal(byBucket.get("2025-12-17T00:30:00.000Z")?.conversation_count, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental skips historical replay tokens in forked Codex rollouts", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(
      tmp,
      "2026",
      "06",
      "09",
      "rollout-2026-06-09T20-46-23-fork.jsonl",
    );
    await fs.mkdir(path.dirname(rolloutPath), { recursive: true });
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const replayUsage = {
      input_tokens: 100,
      cached_input_tokens: 0,
      output_tokens: 10,
      reasoning_output_tokens: 0,
      total_tokens: 110,
    };
    const liveUsage = {
      input_tokens: 7,
      cached_input_tokens: 0,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 10,
    };
    const liveTotals = {
      input_tokens: replayUsage.input_tokens + liveUsage.input_tokens,
      cached_input_tokens: 0,
      output_tokens: replayUsage.output_tokens + liveUsage.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: replayUsage.total_tokens + liveUsage.total_tokens,
    };

    const lines = [
      buildSessionMetaLine({
        model: "gpt-5.5",
        cwd: tmp,
        forkedFromId: "019e095c-c041-7b40-b7cb-43ddb153086c",
      }),
      buildTurnContextLine({ model: "gpt-5.5", cwd: tmp, currentDate: "2026-05-08" }),
      buildTokenCountLine({
        ts: "2026-06-09T20:46:26.530Z",
        last: replayUsage,
        total: replayUsage,
      }),
      buildTurnContextLine({ model: "gpt-5.5", cwd: tmp, currentDate: "2026-06-09" }),
      buildTokenCountLine({
        ts: "2026-06-09T20:47:00.000Z",
        last: liveUsage,
        total: liveTotals,
      }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 1);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, liveUsage.input_tokens);
    assert.equal(queued[0].output_tokens, liveUsage.output_tokens);
    assert.equal(queued[0].total_tokens, liveUsage.total_tokens);
    assert.deepEqual(cursors.files[rolloutPath].lastTotal, liveTotals);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental skips same-day forked replay burst (issue #169 follow-up)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-2026-06-09T20-46-23-fork.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    // Three replay rows written in a single flush (~1ms apart), then one genuine
    // live turn 30s later. current_date matches the rollout date, so the
    // cross-day date guard is inert — only the burst detector can catch this.
    const r0 = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 110 };
    const r1 = { input_tokens: 200, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0, total_tokens: 220 };
    const r2 = { input_tokens: 300, cached_input_tokens: 0, output_tokens: 30, reasoning_output_tokens: 0, total_tokens: 330 };
    const live = { input_tokens: 7, cached_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 0, total_tokens: 10 };
    const cum = (...xs) => xs.reduce((a, x) => ({
      input_tokens: a.input_tokens + x.input_tokens,
      cached_input_tokens: 0,
      output_tokens: a.output_tokens + x.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: a.total_tokens + x.total_tokens,
    }), { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 });

    const lines = [
      buildSessionMetaLine({ model: "gpt-5.5", cwd: tmp, forkedFromId: "019e095c-c041-7b40-b7cb-43ddb153086c" }),
      buildTurnContextLine({ model: "gpt-5.5", cwd: tmp, currentDate: "2026-06-09" }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:23.100Z", last: r0, total: cum(r0) }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:23.101Z", last: r1, total: cum(r0, r1) }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:23.102Z", last: r2, total: cum(r0, r1, r2) }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:53.102Z", last: live, total: cum(r0, r1, r2, live) }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    // r1 + r2 (the replay burst tail) are skipped; the first-of-run row cannot be
    // identified without lookahead so it is still counted, plus the live turn.
    assert.equal(res.eventsAggregated, 2);

    const queued = await readJsonLines(queuePath);
    const total = queued.reduce((n, q) => n + q.total_tokens, 0);
    // Without the fix this would be r0+r1+r2+live = 670; the burst tail (550) is dropped.
    assert.equal(total, r0.total_tokens + live.total_tokens);
    // Cumulative baseline advanced across the skipped rows so the live delta is intact.
    assert.deepEqual(cursors.files[rolloutPath].lastTotal, cum(r0, r1, r2, live));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental skips same-day forked replay burst for Acode", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-acode-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-2026-06-09T20-46-23-fork.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const usage = (input, output) => ({
      input_tokens: input,
      cached_input_tokens: 0,
      output_tokens: output,
      reasoning_output_tokens: 0,
      total_tokens: input + output,
    });
    const add = (left, right) => ({
      input_tokens: left.input_tokens + right.input_tokens,
      cached_input_tokens: 0,
      output_tokens: left.output_tokens + right.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: left.total_tokens + right.total_tokens,
    });
    const replay0 = usage(100, 10);
    const replay1 = usage(200, 20);
    const live = usage(7, 3);
    const replayTotal = add(replay0, replay1);
    const liveTotal = add(replayTotal, live);

    const lines = [
      buildSessionMetaLine({
        model: "xopglm53",
        cwd: tmp,
        forkedFromId: "019e095c-c041-7b40-b7cb-43ddb153086c",
      }),
      buildTurnContextLine({ model: "xopglm53", cwd: tmp, currentDate: "2026-06-09" }),
      buildTokenCountLine({
        ts: "2026-06-09T20:46:23.100Z",
        last: replay0,
        total: replay0,
      }),
      buildTokenCountLine({
        ts: "2026-06-09T20:46:23.101Z",
        last: replay1,
        total: replayTotal,
      }),
      buildTokenCountLine({
        ts: "2026-06-09T20:46:53.102Z",
        last: live,
        total: liveTotal,
      }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({
      rolloutFiles: [{ path: rolloutPath, source: "acode" }],
      cursors,
      queuePath,
    });
    assert.equal(res.eventsAggregated, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "acode");
    assert.equal(queued[0].total_tokens, replay0.total_tokens + live.total_tokens);
    assert.deepEqual(cursors.files[rolloutPath].lastTotal, liveTotal);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental latches off after the replay burst, keeping fast live turns", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-2026-06-09T20-46-23-fork.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const u = (i, o) => ({ input_tokens: i, cached_input_tokens: 0, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o });
    const r0 = u(100, 10);
    const r1 = u(200, 20);
    const l0 = u(5, 5);
    const l1 = u(6, 6); // second live turn only 120ms after l0 — must NOT be dropped
    const add = (a, b) => ({
      input_tokens: a.input_tokens + b.input_tokens,
      cached_input_tokens: 0,
      output_tokens: a.output_tokens + b.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: a.total_tokens + b.total_tokens,
    });
    const t0 = r0, t1 = add(t0, r1), t2 = add(t1, l0), t3 = add(t2, l1);

    const lines = [
      buildSessionMetaLine({ model: "gpt-5.5", cwd: tmp, forkedFromId: "019e095c-c041-7b40-b7cb-43ddb153086c" }),
      buildTurnContextLine({ model: "gpt-5.5", cwd: tmp, currentDate: "2026-06-09" }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:23.100Z", last: r0, total: t0 }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:23.101Z", last: r1, total: t1 }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:53.000Z", last: l0, total: t2 }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:53.120Z", last: l1, total: t3 }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    // r1 skipped (burst tail); r0 (first-of-run), l0, and l1 all counted.
    assert.equal(res.eventsAggregated, 3);
    const queued = await readJsonLines(queuePath);
    const total = queued.reduce((n, q) => n + q.total_tokens, 0);
    assert.equal(total, r0.total_tokens + l0.total_tokens + l1.total_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental counts fast live turns appended after the first sync of a forked rollout", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-2026-06-09T20-46-23-fork.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const u = (i, o) => ({ input_tokens: i, cached_input_tokens: 0, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o });
    const add = (a, b) => ({
      input_tokens: a.input_tokens + b.input_tokens,
      cached_input_tokens: 0,
      output_tokens: a.output_tokens + b.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: a.total_tokens + b.total_tokens,
    });
    const r0 = u(100, 10);
    const r1 = u(200, 20);
    const t1 = add(r0, r1);

    // First sync: replay burst only.
    const firstLines = [
      buildSessionMetaLine({ model: "gpt-5.5", cwd: tmp, forkedFromId: "019e095c-c041-7b40-b7cb-43ddb153086c" }),
      buildTurnContextLine({ model: "gpt-5.5", cwd: tmp, currentDate: "2026-06-09" }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:23.100Z", last: r0, total: r0 }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:23.101Z", last: r1, total: t1 }),
    ];
    await fs.writeFile(rolloutPath, firstLines.join("\n") + "\n", "utf8");
    const first = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(first.eventsAggregated, 1); // first-of-run counted, burst tail skipped

    // Second sync resumes mid-file: two genuine live turns only 200ms apart.
    // The burst detector must be inert on a resumed scan — these are live.
    const l0 = u(5, 5);
    const l1 = u(6, 6);
    const t2 = add(t1, l0);
    const t3 = add(t2, l1);
    const appended = [
      buildTokenCountLine({ ts: "2026-06-09T20:47:10.000Z", last: l0, total: t2 }),
      buildTokenCountLine({ ts: "2026-06-09T20:47:10.200Z", last: l1, total: t3 }),
    ];
    await fs.appendFile(rolloutPath, appended.join("\n") + "\n", "utf8");
    const second = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(second.eventsAggregated, 2, "both fast live turns must be counted on resume");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental fails open when a forked rollout's timestamps step backwards", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-2026-06-09T20-46-23-fork.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const u = (i, o) => ({ input_tokens: i, cached_input_tokens: 0, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o });
    const add = (a, b) => ({
      input_tokens: a.input_tokens + b.input_tokens,
      cached_input_tokens: 0,
      output_tokens: a.output_tokens + b.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: a.total_tokens + b.total_tokens,
    });
    const r0 = u(100, 10);
    const l0 = u(5, 5); // clock stepped BACKWARDS before this row (NTP correction)
    const l1 = u(6, 6); // 100ms after l0 — dense, but the latch must already be off
    const t1 = add(r0, l0);
    const t2 = add(t1, l1);

    const lines = [
      buildSessionMetaLine({ model: "gpt-5.5", cwd: tmp, forkedFromId: "019e095c-c041-7b40-b7cb-43ddb153086c" }),
      buildTurnContextLine({ model: "gpt-5.5", cwd: tmp, currentDate: "2026-06-09" }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:23.100Z", last: r0, total: r0 }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:22.900Z", last: l0, total: t1 }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:23.000Z", last: l1, total: t2 }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    // A backwards step is outside what the burst heuristic was measured
    // against: the prefix ends permanently and every row is counted.
    assert.equal(res.eventsAggregated, 3);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental never drops genuine turns in a replay-free fork", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-2026-06-09T20-46-23-fork.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    // A forked session that carries no replayed history: every token_count row is
    // a genuine turn spaced multi-second apart. Nothing may be skipped.
    const u = (i, o) => ({ input_tokens: i, cached_input_tokens: 0, output_tokens: o, reasoning_output_tokens: 0, total_tokens: i + o });
    const a = u(50, 5);
    const b = u(60, 6);
    const totalA = a;
    const totalB = { input_tokens: 110, cached_input_tokens: 0, output_tokens: 11, reasoning_output_tokens: 0, total_tokens: 121 };

    const lines = [
      buildSessionMetaLine({ model: "gpt-5.5", cwd: tmp, forkedFromId: "019e095c-c041-7b40-b7cb-43ddb153086c" }),
      buildTurnContextLine({ model: "gpt-5.5", cwd: tmp, currentDate: "2026-06-09" }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:28.000Z", last: a, total: totalA }),
      buildTokenCountLine({ ts: "2026-06-09T20:46:33.000Z", last: b, total: totalB }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 2);
    const queued = await readJsonLines(queuePath);
    const total = queued.reduce((n, q) => n + q.total_tokens, 0);
    assert.equal(total, a.total_tokens + b.total_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental migrates v1 hourly buckets without resetting totals", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = {
      version: 1,
      files: {},
      updatedAt: null,
      hourly: {
        version: 1,
        buckets: {
          "codex|2025-12-17T00:00:00.000Z": {
            totals: {
              input_tokens: 4,
              cached_input_tokens: 0,
              output_tokens: 3,
              reasoning_output_tokens: 0,
              total_tokens: 7,
            },
            queuedKey: null,
          },
        },
        updatedAt: null,
      },
    };

    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 3,
    };

    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:10:00.000Z", last: usage, total: usage }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 1);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 10);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental handles total_token_usage reset by counting last_token_usage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usageA = {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 10,
    };
    const usageB = {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    const usageReset = {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 7,
    };

    const totalsA = usageA;
    const totalsB = { ...usageA, total_tokens: usageA.total_tokens + usageB.total_tokens };
    const totalsReset = usageReset; // reset: totals decreased from totalsB.total_tokens

    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:00:00.000Z", last: usageA, total: totalsA }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:01.000Z", last: usageB, total: totalsB }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:02.000Z", last: usageReset, total: totalsReset }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:03.000Z", last: usageReset, total: totalsReset }), // duplicate after reset
    ];

    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 3);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    // A + B + Reset; the repeated reset event has unchanged cumulative totals.
    assert.equal(
      queued.reduce((sum, ev) => sum + Number(ev.total_tokens || 0), 0),
      usageA.total_tokens + usageB.total_tokens + usageReset.total_tokens,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental handles total_token_usage reset when last_token_usage is missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usageA = {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 4,
    };
    const usageB = {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 6,
    };

    const totalsA = usageA;
    const totalsB = { ...usageA, total_tokens: usageA.total_tokens + usageB.total_tokens };
    const totalsReset = { ...usageA, total_tokens: 5 };

    const lines = [
      buildTokenCountLine({ ts: "2025-12-17T00:00:00.000Z", last: usageA, total: totalsA }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:01.000Z", last: usageB, total: totalsB }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:02.000Z", last: null, total: totalsReset }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:03.000Z", last: null, total: totalsReset }), // duplicate after reset
    ];

    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 3);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(
      queued.reduce((sum, ev) => sum + Number(ev.total_tokens || 0), 0),
      usageA.total_tokens + usageB.total_tokens + totalsReset.total_tokens,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental aggregates gemini tokens and model", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-"));
  try {
    const sessionPath = path.join(tmp, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          model: "gemini-3-flash-preview",
          content: { text: "ignore me" },
          tokens: { input: 10, output: 1, cached: 2, thoughts: 0, tool: 1, total: 14 },
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");

    const res = await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 1);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "gemini");
    assert.equal(queued[0].model, "gemini-3-flash-preview");
    assert.equal(queued[0].hour_start, "2025-12-26T08:00:00.000Z");
    assert.equal(queued[0].input_tokens, 10);
    assert.equal(queued[0].cached_input_tokens, 2);
    assert.equal(queued[0].output_tokens, 2);
    assert.equal(queued[0].reasoning_output_tokens, 0);
    assert.equal(queued[0].total_tokens, 14);
    assert.equal(queued[0].conversation_count, 1);
    assert.equal(typeof queued[0].content, "undefined");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental recomputes total when Gemini reported total excludes cache", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-total-"));
  try {
    const sessionPath = path.join(tmp, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: { input: 10, output: 5, cached: 20, thoughts: 3, tool: 2, total: 17 },
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");

    const res = await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, 10);
    assert.equal(queued[0].cached_input_tokens, 20);
    assert.equal(queued[0].output_tokens, 7);
    assert.equal(queued[0].reasoning_output_tokens, 3);
    assert.equal(queued[0].total_tokens, 40);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental keeps cumulative totals across messages without tokens", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-missing-tokens-"));
  try {
    const sessionPath = path.join(tmp, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: { input: 5, output: 1, cached: 0, thoughts: 0, tool: 0, total: 6 },
        },
        {
          id: "m2",
          type: "assistant",
          timestamp: "2025-12-26T08:10:00.000Z",
          model: "gemini-3-flash-preview",
        },
        {
          id: "m3",
          type: "assistant",
          timestamp: "2025-12-26T08:15:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: { input: 8, output: 2, cached: 0, thoughts: 0, tool: 0, total: 10 },
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");

    const res = await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 2);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, 8);
    assert.equal(queued[0].output_tokens, 2);
    assert.equal(queued[0].total_tokens, 10);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental skips duplicate cumulative snapshots in one file", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-duplicate-"));
  try {
    const sessionPath = path.join(tmp, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const snapshot = { input: 5, output: 1, cached: 0, thoughts: 0, tool: 0, total: 6 };
    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: snapshot,
        },
        {
          id: "m2",
          type: "assistant",
          timestamp: "2025-12-26T08:10:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: snapshot,
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");

    const res = await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, 5);
    assert.equal(queued[0].output_tokens, 1);
    assert.equal(queued[0].total_tokens, 6);
    assert.equal(queued[0].conversation_count, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental advances baseline for messages with tokens but no timestamp", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-missing-timestamp-"));
  try {
    const sessionPath = path.join(tmp, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: { input: 5, output: 1, cached: 0, thoughts: 0, tool: 0, total: 6 },
        },
        {
          id: "m2",
          type: "assistant",
          model: "gemini-3-flash-preview",
          tokens: { input: 8, output: 2, cached: 0, thoughts: 0, tool: 0, total: 10 },
        },
        {
          id: "m3",
          type: "assistant",
          timestamp: "2025-12-26T08:15:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: { input: 9, output: 3, cached: 0, thoughts: 0, tool: 0, total: 12 },
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");

    const res = await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 2);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, 6);
    assert.equal(queued[0].output_tokens, 2);
    assert.equal(queued[0].total_tokens, 8);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental is idempotent with unchanged totals", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-"));
  try {
    const sessionPath = path.join(tmp, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: { input: 5, output: 1, cached: 0, thoughts: 0, tool: 0, total: 6 },
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");

    await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    const afterFirst = await readJsonLines(queuePath);

    const res = await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    assert.equal(res.bucketsQueued, 0);

    const afterSecond = await readJsonLines(queuePath);
    assert.equal(afterSecond.length, afterFirst.length);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental skips unchanged files when project state is disabled", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-"));
  try {
    const sessionPath = path.join(tmp, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: { input: 5, output: 1, cached: 0, thoughts: 0, tool: 0, total: 6 },
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");

    const first = await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    assert.equal(first.filesProcessed, 1);
    assert.equal(first.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "gemini");
    assert.equal(queued[0].model, "gemini-3-flash-preview");
    assert.equal(queued[0].hour_start, "2025-12-26T08:00:00.000Z");
    assert.equal(queued[0].input_tokens, 5);
    assert.equal(queued[0].output_tokens, 1);
    assert.equal(queued[0].total_tokens, 6);

    const cursor = structuredClone(cursors.files[sessionPath]);
    assert.equal(typeof cursor.size, "number");
    assert.equal(typeof cursor.mtimeMs, "number");

    const second = await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    assert.equal(second.filesProcessed, 0);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
    assert.deepEqual(cursors.files[sessionPath].lastIndex, cursor.lastIndex);
    assert.deepEqual(cursors.files[sessionPath].lastTotals, cursor.lastTotals);
    assert.deepEqual(cursors.files[sessionPath].lastModel, cursor.lastModel);

    const afterSecond = await readJsonLines(queuePath);
    assert.deepEqual(afterSecond, queued);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental reprocesses old cursors without unchanged metadata", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-"));
  try {
    const sessionPath = path.join(tmp, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: { input: 5, output: 1, cached: 0, thoughts: 0, tool: 0, total: 6 },
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");
    await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    delete cursors.files[sessionPath].size;
    delete cursors.files[sessionPath].mtimeMs;

    const second = await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    assert.equal(second.filesProcessed, 1);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
    assert.equal(typeof cursors.files[sessionPath].size, "number");
    assert.equal(typeof cursors.files[sessionPath].mtimeMs, "number");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental still processes unchanged files when project state is enabled", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-"));
  try {
    const projectRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(projectRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(projectRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const sessionPath = path.join(projectRoot, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: { input: 5, output: 1, cached: 0, thoughts: 0, tool: 0, total: 6 },
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");
    await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    const queueAfterFirst = await readJsonLines(queuePath);
    assert.equal(queueAfterFirst.length, 1);

    const second = await parseGeminiIncremental({
      sessionFiles: [sessionPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: async ({ projectRef }) => ({
        status: "public_verified",
        projectKey: "acme/alpha",
        projectRef,
      }),
    });
    assert.equal(second.filesProcessed, 1);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
    assert.equal(second.projectBucketsQueued, 1);

    const queueAfterSecond = await readJsonLines(queuePath);
    assert.deepEqual(queueAfterSecond, queueAfterFirst);

    const projectQueued = await readJsonLines(projectQueuePath);
    assert.equal(projectQueued.length, 1);
    assert.equal(projectQueued[0].project_key, "acme/alpha");
    assert.equal(projectQueued[0].project_ref, "https://github.com/acme/alpha");
    assert.equal(projectQueued[0].source, "gemini");
    assert.equal(projectQueued[0].hour_start, "2025-12-26T08:00:00.000Z");
    assert.equal(projectQueued[0].input_tokens, 5);
    assert.equal(projectQueued[0].output_tokens, 1);
    assert.equal(projectQueued[0].total_tokens, 6);

    const third = await parseGeminiIncremental({
      sessionFiles: [sessionPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver: async ({ projectRef }) => ({
        status: "public_verified",
        projectKey: "acme/alpha",
        projectRef,
      }),
    });
    assert.equal(third.filesProcessed, 0);
    assert.equal(third.eventsAggregated, 0);
    assert.equal(third.bucketsQueued, 0);
    assert.equal(third.projectBucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental rebuilds project buckets after purge clears file project cursor", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-purge-"));
  try {
    const projectRoot = path.join(tmp, "repo");
    await fs.mkdir(path.join(projectRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(projectRoot, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const sessionPath = path.join(projectRoot, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const projectQueueStatePath = path.join(tmp, "project.queue.state.json");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const publicRepoResolver = async ({ projectRef }) => ({
      status: "public_verified",
      projectKey: "acme/alpha",
      projectRef,
    });

    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          model: "gemini-3-flash-preview",
          tokens: { input: 5, output: 1, cached: 0, thoughts: 0, tool: 0, total: 6 },
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");
    const first = await parseGeminiIncremental({
      sessionFiles: [sessionPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });
    assert.equal(first.projectBucketsQueued, 1);
    assert.equal(cursors.files[sessionPath].project.projectKey, "acme/alpha");

    const purge = await purgeProjectUsage({
      projectKey: "acme/alpha",
      projectQueuePath,
      projectQueueStatePath,
      projectState: cursors.projectHourly,
      cursors,
    });
    assert.equal(purge.removed, 1);
    assert.equal(purge.removedBuckets, 1);
    assert.equal(purge.removedProjectCursors, 1);
    assert.equal(cursors.files[sessionPath].project, undefined);

    const second = await parseGeminiIncremental({
      sessionFiles: [sessionPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });
    assert.equal(second.filesProcessed, 1);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
    assert.equal(second.projectBucketsQueued, 1);

    const mainQueued = await readJsonLines(queuePath);
    assert.equal(mainQueued.length, 1);

    const projectQueued = await readJsonLines(projectQueuePath);
    assert.equal(projectQueued.length, 1);
    assert.equal(projectQueued[0].project_key, "acme/alpha");
    assert.equal(projectQueued[0].source, "gemini");
    assert.equal(projectQueued[0].total_tokens, 6);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGeminiIncremental defaults missing model to unknown", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-gemini-"));
  try {
    const sessionPath = path.join(tmp, "session.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const session = buildGeminiSession({
      messages: [
        {
          id: "m1",
          type: "assistant",
          timestamp: "2025-12-26T08:05:00.000Z",
          tokens: { input: 1, output: 0, cached: 0, thoughts: 0, tool: 0, total: 1 },
        },
      ],
    });

    await fs.writeFile(sessionPath, JSON.stringify(session), "utf8");

    const res = await parseGeminiIncremental({ sessionFiles: [sessionPath], cursors, queuePath });
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "unknown");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCursorApiIncremental treats Cursor CSV as authoritative and replaces prior cursor buckets", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-cursor-reconcile-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const first = await parseCursorApiIncremental({
      records: [
        {
          date: "2026-04-01T10:00:00.000Z",
          model: "auto",
          kind: "Included",
          inputTokens: 100,
          cacheReadTokens: 10,
          cacheWriteTokens: 0,
          outputTokens: 20,
          totalTokens: 130,
        },
      ],
      cursors,
      queuePath,
      source: "cursor",
    });
    assert.equal(first.eventsAggregated, 1);

    const second = await parseCursorApiIncremental({
      records: [
        {
          date: "2026-04-01T10:00:00.000Z",
          model: "auto",
          kind: "Included",
          inputTokens: 40,
          cacheReadTokens: 4,
          cacheWriteTokens: 0,
          outputTokens: 6,
          totalTokens: 50,
        },
      ],
      cursors,
      queuePath,
      source: "cursor",
    });
    assert.equal(second.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.equal(queued.at(-1).total_tokens, 50);
    assert.equal(queued.at(-1).input_tokens, 40);
    assert.equal(queued.at(-1).cached_input_tokens, 4);
    assert.equal(cursors.hourly.buckets["cursor|auto|2026-04-01T10:00:00.000Z"].totals.total_tokens, 50);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCursorApiIncremental keeps request-only rows as 1-request records (issue #998)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-cursor-request-only-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const result = await parseCursorApiIncremental({
      records: [
        {
          date: "2026-10-01T08:00:00.000Z",
          model: "grok-bot-automation",
          kind: "Included",
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
        },
      ],
      cursors,
      queuePath,
      source: "cursor",
    });
    assert.equal(result.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].conversation_count, 1);
    assert.equal(queued[0].total_tokens, 0);
    assert.equal(
      cursors.hourly.buckets["cursor|grok-bot-automation|2026-10-01T08:00:00.000Z"].totals
        .conversation_count,
      1,
    );
    assert.equal(cursors.cursorApi.lastRecordTimestamp, "2026-10-01T08:00:00.000Z");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCursorApiIncremental still skips all-zero rows without a model identity", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-cursor-degenerate-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const result = await parseCursorApiIncremental({
      records: [
        {
          date: "2026-10-01T08:00:00.000Z",
          model: "",
          kind: "Included",
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
        },
      ],
      cursors,
      queuePath,
      source: "cursor",
    });
    assert.equal(result.eventsAggregated, 0);
    assert.equal(result.bucketsQueued, 0);
    assert.equal((await readJsonLines(queuePath)).length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCursorApiIncremental preserves history older than a windowed/truncated export", async () => {
  // Guard (2026-06 audit): the wipe-then-refill design assumes the Cursor
  // export is full-history. If the endpoint ever returns a windowed export
  // (e.g. current billing period only), buckets older than the response
  // must NOT be zeroed — zeroed buckets get re-emitted and uploaded,
  // overwriting the cloud copy with zeros.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-cursor-window-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const mkRecord = (date, inputTokens) => ({
      date,
      model: "auto",
      kind: "Included",
      inputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalTokens: inputTokens,
    });

    // Full export: old + recent rows.
    await parseCursorApiIncremental({
      records: [
        mkRecord("2026-01-05T09:00:00.000Z", 1000),
        mkRecord("2026-04-01T10:00:00.000Z", 100),
      ],
      cursors,
      queuePath,
      source: "cursor",
    });
    const oldKey = "cursor|auto|2026-01-05T09:00:00.000Z";
    assert.equal(cursors.hourly.buckets[oldKey].totals.total_tokens, 1000);

    // Windowed export: only the recent row comes back (correction to 80).
    await parseCursorApiIncremental({
      records: [mkRecord("2026-04-01T10:00:00.000Z", 80)],
      cursors,
      queuePath,
      source: "cursor",
    });
    assert.equal(
      cursors.hourly.buckets[oldKey].totals.total_tokens,
      1000,
      "history older than the export window must survive",
    );
    assert.equal(
      cursors.hourly.buckets["cursor|auto|2026-04-01T10:00:00.000Z"].totals.total_tokens,
      80,
      "rows inside the window are still authoritatively replaced",
    );

    // Malformed export (records without parseable dates): wipe nothing.
    await parseCursorApiIncremental({
      records: [{ model: "auto", kind: "Included", inputTokens: 5 }],
      cursors,
      queuePath,
      source: "cursor",
    });
    assert.equal(cursors.hourly.buckets[oldKey].totals.total_tokens, 1000);
    assert.equal(
      cursors.hourly.buckets["cursor|auto|2026-04-01T10:00:00.000Z"].totals.total_tokens,
      80,
      "a dateless export must not zero anything",
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOpencodeIncremental aggregates message tokens and model", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-opencode-"));
  try {
    const messageDir = path.join(tmp, "message", "ses_test");
    await fs.mkdir(messageDir, { recursive: true });
    const messagePath = path.join(messageDir, "msg_test.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const message = buildOpencodeMessage({
      modelID: "gpt-4o",
      created: "2025-12-29T10:14:00.000Z",
      completed: "2025-12-29T10:15:00.000Z",
      tokens: { input: 10, output: 2, reasoning: 1, cached: 3, cacheWrite: 5 },
    });

    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");

    const res = await parseOpencodeIncremental({ messageFiles: [messagePath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 1);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "opencode");
    assert.equal(queued[0].model, "gpt-4o");
    assert.equal(queued[0].hour_start, "2025-12-29T10:00:00.000Z");
    assert.equal(queued[0].input_tokens, 10);
    assert.equal(queued[0].cached_input_tokens, 3);
    assert.equal(queued[0].cache_creation_input_tokens, 5);
    assert.equal(queued[0].output_tokens, 2);
    assert.equal(queued[0].reasoning_output_tokens, 1);
    assert.equal(queued[0].total_tokens, 21); // 10 + 2 + 1 + 3 + 5
    assert.equal(queued[0].conversation_count, 1);
    assert.equal(typeof queued[0].content, "undefined");

    const resAgain = await parseOpencodeIncremental({
      messageFiles: [messagePath],
      cursors,
      queuePath,
    });
    assert.equal(resAgain.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("readOpencodeDbMessages falls back to node:sqlite when sqlite3 CLI is unavailable", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-opencode-db-"));
  try {
    const dbPath = path.join(tmp, "opencode.db");
    await fs.writeFile(dbPath, "", "utf8");
    const message = buildOpencodeMessage({
      modelID: "deepseek-v4-flash-free",
      created: "2025-12-29T10:14:00.000Z",
      completed: "2025-12-29T10:15:00.000Z",
      tokens: { input: 34, output: 10, reasoning: 2, cached: 0, cacheWrite: 0 },
    });
    const rows = readOpencodeDbMessages(dbPath, {
      execFileSync() {
        throw new Error("spawn sqlite3 ENOENT");
      },
      requireFn(name) {
        assert.equal(name, "node:sqlite");
        return {
          DatabaseSync: class FakeDatabaseSync {
            constructor(actualDbPath, options) {
              assert.equal(actualDbPath, dbPath);
              assert.deepEqual(options, { readOnly: true });
            }

            prepare(sql) {
              assert.match(sql, /FROM message/);
              return {
                all() {
                  return [
                    {
                      id: "msg_db_1",
                      session_id: "ses_db_1",
                      time_updated: Date.parse("2025-12-29T10:15:00.000Z"),
                      data: JSON.stringify(message),
                    },
                  ];
                },
              };
            }

            close() {}
          },
        };
      },
      stderr: { write() {} },
    });

    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, "msg_db_1");
    assert.equal(rows[0].sessionID, "ses_db_1");
    assert.equal(rows[0].data.modelID, "deepseek-v4-flash-free");
    assert.equal(rows[0].data.tokens.input, 34);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// Build a fake node:sqlite injection that returns the given OpenCode-shaped
// message objects as `message` table rows (id/session_id/time_updated/data).
function fakeZcodeSqliteOptions(dbPath, messages) {
  return {
    execFileSync() {
      throw new Error("spawn sqlite3 ENOENT");
    },
    requireFn(name) {
      assert.equal(name, "node:sqlite");
      return {
        DatabaseSync: class FakeDatabaseSync {
          constructor(actualDbPath, options) {
            assert.equal(actualDbPath, dbPath);
            assert.deepEqual(options, { readOnly: true });
          }
          prepare(sql) {
            assert.match(sql, /FROM message/);
            return {
              all() {
                return messages.map((m, i) => ({
                  id: m.id || `msg_${i}`,
                  session_id: m.sessionID || `ses_${i}`,
                  time_updated: m.time?.completed || 0,
                  data: JSON.stringify(m),
                }));
              },
            };
          }
          close() {}
        },
      };
    },
    stderr: { write() {} },
  };
}

function fakeNativeZcodeSqliteOptions(dbPath, usageRows, { completeSchema = true } = {}) {
  const requiredColumns = [
    "id", "logical_request_id", "attempt_index", "session_id", "provider_id", "model_id",
    "status", "started_at", "input_tokens", "output_tokens", "reasoning_tokens",
    "cache_creation_input_tokens", "cache_read_input_tokens",
  ];
  return {
    execFileSync() {
      throw new Error("spawn sqlite3 ENOENT");
    },
    requireFn(name) {
      assert.equal(name, "node:sqlite");
      return {
        DatabaseSync: class FakeDatabaseSync {
          constructor(actualDbPath, options) {
            assert.equal(actualDbPath, dbPath);
            assert.deepEqual(options, { readOnly: true });
          }
          prepare(sql) {
            return {
              all() {
                if (sql.includes("pragma_table_info('model_usage')")) {
                  const columns = completeSchema ? requiredColumns : requiredColumns.filter((c) => c !== "reasoning_tokens");
                  return [
                    ...columns.map((name) => ({ table_name: "model_usage", name })),
                    { table_name: "session", name: "id" },
                    { table_name: "session", name: "directory" },
                  ];
                }
                if (/FROM model_usage/i.test(sql)) return usageRows;
                if (/session_message/i.test(sql)) return [{ hasRows: 0, sessionTable: "session" }];
                if (/FROM message/i.test(sql)) return [];
                throw new Error(`unexpected SQL: ${sql}`);
              },
            };
          }
          close() {}
        },
      };
    },
    stderr: { write() {} },
  };
}

test("readZcodeDbMessages prefers complete native model_usage rows and keeps token columns", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-zcode-native-"));
  try {
    const dbPath = path.join(tmp, "db.sqlite");
    await fs.writeFile(dbPath, "", "utf8");
    const rows = readZcodeDbMessages(dbPath, fakeNativeZcodeSqliteOptions(dbPath, [
      {
        id: "usage-1", logical_request_id: "logical-1", attempt_index: 0,
        session_id: "session-1", provider_id: "builtin:zai-start-plan", model_id: "GLM-5.2",
        started_at: Date.parse("2026-06-15T09:00:00.000Z"), input_tokens: 100,
        output_tokens: 20, reasoning_tokens: 5, cache_creation_input_tokens: 10,
        cache_read_input_tokens: 30, directory: "/work/project",
      },
      {
        id: "usage-subagent", logical_request_id: "logical-2", attempt_index: 0,
        session_id: "session-2", provider_id: "anthropic", model_id: "claude-opus-4-8",
        started_at: Date.parse("2026-06-15T09:01:00.000Z"), input_tokens: 999,
        output_tokens: 99, reasoning_tokens: 0, cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0, directory: "/work/project",
      },
    ]));

    assert.equal(rows.length, 1, "bundled Claude/Codex/Gemini providers remain excluded");
    assert.equal(rows[0].id, "usage-1");
    assert.equal(rows[0].sessionID, "session-1");
    assert.equal(rows[0].data.modelID, "GLM-5.2");
    assert.equal(rows[0].data.providerID, "builtin:zai-start-plan");
    assert.deepEqual(rows[0].data.tokens, {
      input: 60,
      output: 15,
      reasoning: 5,
      cache: { read: 30, write: 10 },
    });
    assert.equal(rows[0].data.path.cwd, "/work/project");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("readZcodeDbMessages falls back when model_usage schema is incomplete", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-zcode-native-fallback-"));
  try {
    const dbPath = path.join(tmp, "db.sqlite");
    await fs.writeFile(dbPath, "", "utf8");
    const rows = readZcodeDbMessages(
      dbPath,
      fakeNativeZcodeSqliteOptions(dbPath, [], { completeSchema: false }),
    );
    assert.deepEqual(rows, []);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("readZcodeDbMessages queries a real native schema and ignores unfinished requests", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-zcode-native-sql-"));
  try {
    const dbPath = path.join(tmp, "db.sqlite");
    runSqliteWrite(dbPath, `
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL);
      CREATE TABLE model_usage (
        id TEXT PRIMARY KEY,
        logical_request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL DEFAULT 0,
        session_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_input_tokens INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO session VALUES ('session-real', '/real/project');
      INSERT INTO model_usage VALUES
        ('done', 'logical-done', 0, 'session-real', 'builtin:zai-start-plan', 'GLM-5.2',
         'completed', 1781514000000, 101, 21, 6, 11, 31),
        ('running', 'logical-running', 0, 'session-real', 'builtin:zai-start-plan', 'GLM-5.2',
         'running', 1781514060000, 999, 99, 0, 0, 0);
    `);

    const rows = readZcodeDbMessages(dbPath);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, "done");
    assert.equal(rows[0].data.path.cwd, "/real/project");
    assert.deepEqual(rows[0].data.tokens, {
      input: 59,
      output: 15,
      reasoning: 6,
      cache: { read: 31, write: 11 },
    });

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const first = await parseOpencodeDbIncremental({
      dbMessages: rows,
      dbPath,
      cursors,
      queuePath,
      source: "zcode",
      cursorKey: "zcode",
    });
    assert.equal(first.bucketsQueued, 1);
    const [queued] = await readJsonLines(queuePath);
    assert.equal(queued.source, "zcode");
    assert.equal(queued.input_tokens, 59);
    assert.equal(queued.output_tokens, 15);
    assert.equal(queued.reasoning_output_tokens, 6);
    assert.equal(queued.cached_input_tokens, 31);
    assert.equal(queued.cache_creation_input_tokens, 11);
    assert.equal(queued.total_tokens, 122);

    const beforeSecondRun = await fs.readFile(queuePath, "utf8");
    const second = await parseOpencodeDbIncremental({
      dbMessages: readZcodeDbMessages(dbPath),
      dbPath,
      cursors,
      queuePath,
      source: "zcode",
      cursorKey: "zcode",
    });
    assert.equal(second.bucketsQueued, 0);
    assert.equal(await fs.readFile(queuePath, "utf8"), beforeSecondRun);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("readZcodeDbMessages preserves legacy history before native model_usage begins", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-zcode-native-history-"));
  try {
    const dbPath = path.join(tmp, "db.sqlite");
    const legacyBeforeNative = {
      id: "legacy-before-native",
      sessionID: "session-real",
      role: "assistant",
      providerID: "builtin:zai-start-plan",
      modelID: "GLM-5.2",
      time: { created: 1781514000000, completed: 1781514060000 },
      tokens: { input: 70, output: 10, reasoning: 0, cache: { read: 20, write: 0 } },
    };
    const legacyCoveredByNative = {
      ...legacyBeforeNative,
      id: "legacy-covered-by-native",
      time: { created: 1787105605912, completed: 1787105665912 },
    };
    // ZCode renamed the assistant-message field providerID -> providerId
    // (lowercase d, ~2026-09, issue #1008). Post-rename rows only carry the new
    // spelling and must still count as native history; the bundled sub-agent
    // blocklist (#216) keeps applying to the new spelling.
    const legacyRenamedField = {
      id: "legacy-renamed-field",
      sessionID: "session-real",
      role: "assistant",
      providerId: "account:bigmodel-coding-plan",
      modelId: "GLM-5.3",
      time: { created: 1784000000000, completed: 1784000060000 },
      tokens: { input: 50, output: 8, reasoning: 0, cache: { read: 12, write: 0 } },
    };
    const legacyRenamedSubagent = {
      ...legacyRenamedField,
      id: "legacy-renamed-subagent",
      providerId: "openai",
      modelId: "gpt-5",
    };
    const beforeJson = JSON.stringify(legacyBeforeNative).replace(/'/g, "''");
    const coveredJson = JSON.stringify(legacyCoveredByNative).replace(/'/g, "''");
    const renamedJson = JSON.stringify(legacyRenamedField).replace(/'/g, "''");
    const renamedSubagentJson = JSON.stringify(legacyRenamedSubagent).replace(/'/g, "''");
    runSqliteWrite(dbPath, `
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL);
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE model_usage (
        id TEXT PRIMARY KEY,
        logical_request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL DEFAULT 0,
        session_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_input_tokens INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO session VALUES ('session-real', '/real/project');
      INSERT INTO message VALUES
        ('legacy-before-native', 'session-real', 1781514000000, 1781514060000, '${beforeJson}'),
        ('legacy-renamed-field', 'session-real', 1784000000000, 1784000060000, '${renamedJson}'),
        ('legacy-renamed-subagent', 'session-real', 1784000060000, 1784000120000, '${renamedSubagentJson}'),
        ('legacy-covered-by-native', 'session-real', 1787105605912, 1787105665912, '${coveredJson}');
      INSERT INTO model_usage VALUES
        ('native', 'logical-native', 0, 'session-real', 'builtin:zai-start-plan', 'GLM-5.3',
         'completed', 1787105605912, 101, 21, 6, 11, 31);
    `);

    const rows = readZcodeDbMessages(dbPath);
    assert.deepEqual(rows.map((row) => row.id), [
      "legacy-before-native",
      "legacy-renamed-field",
      "native",
    ]);
    assert.equal(rows[0].data.modelID, "GLM-5.2");
    assert.equal(rows[1].data.modelId, "GLM-5.3");
    assert.equal(rows[1].data.providerId, "account:bigmodel-coding-plan");
    assert.equal(rows[2].data.modelID, "GLM-5.3");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("readZcodeDbMessages snapshots native model_usage DBs on UNC paths", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-zcode-native-unc-"));
  try {
    const dbPath = path.join(tmp, "db.sqlite");
    runSqliteWrite(dbPath, `
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL);
      CREATE TABLE model_usage (
        id TEXT PRIMARY KEY,
        logical_request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL DEFAULT 0,
        session_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_input_tokens INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO session VALUES ('session-unc', '/unc/project');
      INSERT INTO model_usage VALUES
        ('usage-unc', 'logical-unc', 0, 'session-unc', 'builtin:zai-start-plan', 'GLM-5.2',
         'completed', 1781514000000, 80, 20, 5, 10, 20);
    `);
    const uncStyle = process.platform === "win32" ? `\\\\?\\${dbPath}` : `/${dbPath}`;
    const rows = readZcodeDbMessages(uncStyle);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, "usage-unc");
    assert.deepEqual(rows[0].data.tokens, {
      input: 50,
      output: 15,
      reasoning: 5,
      cache: { read: 20, write: 10 },
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("readZcodeDbMessages preserves normalized legacy history before native model_usage begins", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-zcode-native-history-"));
  try {
    const dbPath = path.join(tmp, "db.sqlite");
    const legacyBeforeNative = {
      id: "legacy-before-native",
      sessionID: "session-real",
      role: "assistant",
      providerID: "builtin:zai-start-plan",
      modelID: "GLM-5.2",
      time: { created: 1781514000000, completed: 1781514060000 },
      tokens: { input: 70, output: 14, reasoning: 4, cache: { read: 20, write: 10 } },
    };
    const legacyCoveredByNative = {
      ...legacyBeforeNative,
      id: "legacy-covered-by-native",
      time: { created: 1787105605912, completed: 1787105665912 },
    };
    const beforeJson = JSON.stringify(legacyBeforeNative).replace(/'/g, "''");
    const coveredJson = JSON.stringify(legacyCoveredByNative).replace(/'/g, "''");
    runSqliteWrite(dbPath, `
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT NOT NULL);
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE model_usage (
        id TEXT PRIMARY KEY,
        logical_request_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL DEFAULT 0,
        session_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_input_tokens INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO session VALUES ('session-real', '/real/project');
      INSERT INTO message VALUES
        ('legacy-before-native', 'session-real', 1781514000000, 1781514060000, '${beforeJson}'),
        ('legacy-covered-by-native', 'session-real', 1787105605912, 1787105665912, '${coveredJson}');
      INSERT INTO model_usage VALUES
        ('native', 'logical-native', 0, 'session-real', 'builtin:zai-start-plan', 'GLM-5.3',
         'completed', 1787105605912, 101, 21, 6, 11, 31);
    `);

    const rows = readZcodeDbMessages(dbPath);
    assert.deepEqual(rows.map((row) => row.id), ["legacy-before-native", "native"]);
    assert.deepEqual(rows[0].data.tokens, {
      input: 40,
      output: 10,
      reasoning: 4,
      cache: { read: 20, write: 10 },
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("readZcodeDbMessages keeps Z.ai/BigModel + third-party rows, drops bundled sub-agent turns", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-zcode-db-"));
  try {
    const dbPath = path.join(tmp, "db.sqlite");
    await fs.writeFile(dbPath, "", "utf8");

    const base = {
      created: "2026-06-15T09:00:00.000Z",
      completed: "2026-06-15T09:00:12.000Z",
      tokens: { input: 100, output: 20, reasoning: 0, cached: 50, cacheWrite: 0 },
    };
    const messages = [
      // ZCode-native (its own GLM agent via Z.ai / BigModel) — KEEP
      { ...buildOpencodeMessage({ ...base, modelID: "GLM-5.2" }), id: "z1", sessionID: "s1", providerID: "builtin:zai-start-plan" },
      { ...buildOpencodeMessage({ ...base, modelID: "GLM-5-Turbo" }), id: "z2", sessionID: "s1", providerID: "builtin:bigmodel-coding-plan" },
      // Custom providers the user adds to ZCode (a built-in feature beyond the
      // Z.ai plan subscription) get a random UUID as providerID — NOT a vendor
      // name. Observed on a real box: mimo-v2.5-pro under UUID "265956bf-…". An
      // allowlist of vendor keywords can never match a UUID, so these turns must
      // be KEEP-by-default or they go uncounted entirely (issue #216).
      { ...buildOpencodeMessage({ ...base, modelID: "mimo-v2.5-pro" }), id: "m1", sessionID: "s5", providerID: "265956bf-e1b9-491d-879a-28a7944ff1b9" },
      { ...buildOpencodeMessage({ ...base, modelID: "fugu-ultra" }), id: "f1", sessionID: "s4", providerID: "a1b2c3d4-0000-4000-8000-000000000000" },
      // Bundled sub-agents ZCode can orchestrate — already counted by the
      // standalone Claude/Codex/Gemini parsers, so DROP
      // (anthropic/openai/google providerID).
      { ...buildOpencodeMessage({ ...base, modelID: "claude-opus-4-8" }), id: "a1", sessionID: "s2", providerID: "anthropic" },
      { ...buildOpencodeMessage({ ...base, modelID: "gpt-5.2-codex" }), id: "o1", sessionID: "s3", providerID: "openai" },
      { ...buildOpencodeMessage({ ...base, modelID: "gemini-3-pro" }), id: "g1", sessionID: "s6", providerID: "google" },
    ];

    const rows = readZcodeDbMessages(dbPath, fakeZcodeSqliteOptions(dbPath, messages));
    assert.equal(rows.length, 4);
    // GLM-native + both UUID-keyed custom-provider third-party models survive.
    const models = rows.map((r) => r.data.modelID).sort();
    assert.deepEqual(models, ["GLM-5-Turbo", "GLM-5.2", "fugu-ultra", "mimo-v2.5-pro"]);
    // No bundled anthropic/openai/google sub-agent turn survives the filter.
    assert.ok(!rows.some((r) => /anthropic|openai|google/.test(r.data.providerID)));
    assert.ok(rows.every((row) => row.data.tokens.input === 50));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOpencodeDbIncremental aggregates ZCode GLM rows into source=zcode buckets (idempotent)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-zcode-parse-"));
  try {
    const dbPath = path.join(tmp, "db.sqlite");
    await fs.writeFile(dbPath, "", "utf8");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const messages = [
      {
        ...buildOpencodeMessage({
          modelID: "GLM-5.2",
          created: "2026-06-15T09:00:00.000Z",
          completed: "2026-06-15T09:00:12.000Z",
          tokens: { input: 10478, output: 203, reasoning: 0, cached: 7040, cacheWrite: 0 },
        }),
        id: "z1",
        sessionID: "s1",
        providerID: "builtin:zai-start-plan",
      },
    ];

    const dbMessages = readZcodeDbMessages(dbPath, fakeZcodeSqliteOptions(dbPath, messages));
    const res = await parseOpencodeDbIncremental({
      dbMessages,
      cursors,
      queuePath,
      source: "zcode",
      cursorKey: "zcode",
    });
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "zcode");
    // Model is stored with the DB's original case ("GLM-5.2"); the pricing
    // matcher is case-insensitive so cost still resolves to the curated key.
    assert.equal(queued[0].model, "GLM-5.2");
    assert.equal(queued[0].input_tokens, 3438);
    assert.equal(queued[0].output_tokens, 203);
    assert.equal(queued[0].cached_input_tokens, 7040);

    // Second run over the same DB must be a no-op (cursor dedup).
    const dbMessages2 = readZcodeDbMessages(dbPath, fakeZcodeSqliteOptions(dbPath, messages));
    const resAgain = await parseOpencodeDbIncremental({
      dbMessages: dbMessages2,
      cursors,
      queuePath,
      source: "zcode",
      cursorKey: "zcode",
    });
    assert.equal(resAgain.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOpencodeIncremental defaults missing model to unknown", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-opencode-"));
  try {
    const messageDir = path.join(tmp, "message", "ses_test");
    await fs.mkdir(messageDir, { recursive: true });
    const messagePath = path.join(messageDir, "msg_test.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const message = buildOpencodeMessage({
      created: "2025-12-29T10:20:00.000Z",
      tokens: { input: 1, output: 0, reasoning: 0, cached: 0 },
    });

    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");

    const res = await parseOpencodeIncremental({ messageFiles: [messagePath], cursors, queuePath });
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "unknown");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOpencodeIncremental falls back to model field when modelID missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-opencode-"));
  try {
    const messageDir = path.join(tmp, "message", "ses_test");
    await fs.mkdir(messageDir, { recursive: true });
    const messagePath = path.join(messageDir, "msg_test.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const message = buildOpencodeMessage({
      model: "glm-4.7-free",
      created: "2025-12-29T10:30:00.000Z",
      tokens: { input: 2, output: 1, reasoning: 0, cached: 0 },
    });

    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");

    const res = await parseOpencodeIncremental({ messageFiles: [messagePath], cursors, queuePath });
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "glm-4.7-free");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOpencodeIncremental does not double count after message rewrite", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-opencode-"));
  try {
    const messageDir = path.join(tmp, "message", "ses_test");
    await fs.mkdir(messageDir, { recursive: true });
    const messagePath = path.join(messageDir, "msg_test.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const message = buildOpencodeMessage({
      modelID: "gpt-4o",
      created: "2025-12-29T10:14:00.000Z",
      completed: "2025-12-29T10:15:00.000Z",
      tokens: { input: 4, output: 1, reasoning: 0, cached: 0 },
    });

    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");

    const res = await parseOpencodeIncremental({ messageFiles: [messagePath], cursors, queuePath });
    assert.equal(res.bucketsQueued, 1);

    await fs.rm(messagePath);
    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");

    const resAgain = await parseOpencodeIncremental({
      messageFiles: [messagePath],
      cursors,
      queuePath,
    });
    assert.equal(resAgain.bucketsQueued, 0);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 5);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOpencodeIncremental falls back to legacy cursors when opencode state missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-opencode-"));
  try {
    const messageDir = path.join(tmp, "message", "ses_test");
    await fs.mkdir(messageDir, { recursive: true });
    const messagePath = path.join(messageDir, "msg_test.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const message = buildOpencodeMessage({
      modelID: "gpt-4o",
      created: "2025-12-29T10:14:00.000Z",
      completed: "2025-12-29T10:15:00.000Z",
      tokens: { input: 4, output: 1, reasoning: 0, cached: 0 },
    });

    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");
    const res = await parseOpencodeIncremental({ messageFiles: [messagePath], cursors, queuePath });
    assert.equal(res.bucketsQueued, 1);

    delete cursors.opencode;

    await fs.rm(messagePath);
    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");

    const resAgain = await parseOpencodeIncremental({
      messageFiles: [messagePath],
      cursors,
      queuePath,
    });
    assert.equal(resAgain.bucketsQueued, 0);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 5);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOpencodeIncremental counts usage once timestamp appears", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-opencode-"));
  try {
    const messageDir = path.join(tmp, "message", "ses_test");
    await fs.mkdir(messageDir, { recursive: true });
    const messagePath = path.join(messageDir, "msg_test.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const messageNoTime = buildOpencodeMessage({
      modelID: "gpt-4o",
      tokens: { input: 4, output: 1, reasoning: 0, cached: 0 },
    });

    await fs.writeFile(messagePath, JSON.stringify(messageNoTime), "utf8");
    const res = await parseOpencodeIncremental({ messageFiles: [messagePath], cursors, queuePath });
    assert.equal(res.bucketsQueued, 0);

    await fs.rm(messagePath);
    const messageWithTime = buildOpencodeMessage({
      modelID: "gpt-4o",
      created: "2025-12-29T10:14:00.000Z",
      completed: "2025-12-29T10:15:00.000Z",
      tokens: { input: 4, output: 1, reasoning: 0, cached: 0 },
    });
    await fs.writeFile(messagePath, JSON.stringify(messageWithTime), "utf8");

    const resAgain = await parseOpencodeIncremental({
      messageFiles: [messagePath],
      cursors,
      queuePath,
    });
    assert.equal(resAgain.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 5);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOpencodeIncremental preserves totals after empty rewrite", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-opencode-"));
  try {
    const messageDir = path.join(tmp, "message", "ses_test");
    await fs.mkdir(messageDir, { recursive: true });
    const messagePath = path.join(messageDir, "msg_test.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const message = buildOpencodeMessage({
      modelID: "gpt-4o",
      created: "2025-12-29T10:14:00.000Z",
      completed: "2025-12-29T10:15:00.000Z",
      tokens: { input: 4, output: 1, reasoning: 0, cached: 0 },
    });

    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");
    const res = await parseOpencodeIncremental({ messageFiles: [messagePath], cursors, queuePath });
    assert.equal(res.bucketsQueued, 1);

    delete cursors.opencode;

    await fs.rm(messagePath);
    await fs.writeFile(messagePath, "", "utf8");
    const resEmpty = await parseOpencodeIncremental({
      messageFiles: [messagePath],
      cursors,
      queuePath,
    });
    assert.equal(resEmpty.bucketsQueued, 0);

    await fs.rm(messagePath);
    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");
    const resAgain = await parseOpencodeIncremental({
      messageFiles: [messagePath],
      cursors,
      queuePath,
    });
    assert.equal(resAgain.bucketsQueued, 0);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 5);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
test("parseOpencodeIncremental updates totals after message rewrite with new tokens", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-opencode-"));
  try {
    const messageDir = path.join(tmp, "message", "ses_test");
    await fs.mkdir(messageDir, { recursive: true });
    const messagePath = path.join(messageDir, "msg_test.json");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const baseMessage = {
      modelID: "gpt-4o",
      created: "2025-12-29T10:14:00.000Z",
      completed: "2025-12-29T10:15:00.000Z",
    };

    const messageV1 = buildOpencodeMessage({
      ...baseMessage,
      tokens: { input: 5, output: 0, reasoning: 0, cached: 0 },
    });

    await fs.writeFile(messagePath, JSON.stringify(messageV1), "utf8");
    const res = await parseOpencodeIncremental({ messageFiles: [messagePath], cursors, queuePath });
    assert.equal(res.bucketsQueued, 1);
    const before = await fs.stat(messagePath);

    await fs.rm(messagePath);
    const messageV2 = buildOpencodeMessage({
      ...baseMessage,
      tokens: { input: 8, output: 0, reasoning: 0, cached: 0 },
    });
    await fs.writeFile(messagePath, JSON.stringify(messageV2), "utf8");
    await fs.utimes(messagePath, before.atime, before.mtime);
    const collision = await fs.stat(messagePath);
    Object.assign(cursors.files[messagePath], {
      inode: collision.ino,
      size: collision.size,
      mtimeMs: collision.mtimeMs,
      ctimeMs: collision.ctimeMs,
      nlink: collision.nlink,
    });

    const resAgain = await parseOpencodeIncremental({
      messageFiles: [messagePath],
      cursors,
      queuePath,
    });
    assert.equal(resAgain.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.equal(queued[1].total_tokens, 8);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOpencodeIncremental preserves legacy file totals when opencode index missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-opencode-"));
  try {
    const messageDir = path.join(tmp, "message", "ses_test");
    await fs.mkdir(messageDir, { recursive: true });
    const messagePath = path.join(messageDir, "msg_test.json");
    const queuePath = path.join(tmp, "queue.jsonl");

    const message = buildOpencodeMessage({
      modelID: "gpt-4o",
      created: "2025-12-29T10:14:00.000Z",
      completed: "2025-12-29T10:15:00.000Z",
      tokens: { input: 4, output: 1, reasoning: 0, cached: 0 },
    });

    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");
    const st = await fs.stat(messagePath);

    const legacyTotals = {
      input_tokens: 4,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };

    const cursors = {
      version: 1,
      files: {
        [messagePath]: {
          inode: st.ino,
          size: st.size,
          mtimeMs: st.mtimeMs,
          lastTotals: legacyTotals,
          updatedAt: "2025-12-29T10:20:00.000Z",
        },
      },
      updatedAt: null,
    };

    await fs.writeFile(messagePath, JSON.stringify(message), "utf8");

    const res = await parseOpencodeIncremental({ messageFiles: [messagePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 0);
    assert.equal(res.bucketsQueued, 0);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental subtracts cached_input_tokens from Codex input_tokens to match our schema", async () => {
  // Regression guard for the ~6-7x leaderboard cost inflation caused by
  // treating Codex's inclusive-of-cached `input_tokens` as pure non-cached
  // input. Anchors the numbers against a realistic cache-heavy session
  // (95% cache hit) like the ones flagged in production.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-codex-cached-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-codex.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    // Shape mirrors a real codex rollout `token_count` event: input_tokens
    // is the TOTAL prompt (1_000_000), of which 950_000 is cache-read. The
    // Codex-native total_tokens invariant is input + output (= 1_010_000),
    // which also happens to equal our schema's non_cached + cached + output.
    const usage = {
      input_tokens: 1_000_000,
      cached_input_tokens: 950_000,
      output_tokens: 10_000,
      reasoning_output_tokens: 4_000,
      total_tokens: 1_010_000,
    };

    await fs.writeFile(
      rolloutPath,
      buildTokenCountLine({ ts: "2026-04-20T00:10:00.000Z", last: usage, total: usage }) + "\n",
      "utf8",
    );

    await parseRolloutIncremental({
      rolloutFiles: [{ path: rolloutPath, source: "codex" }],
      cursors,
      queuePath,
    });

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    // Pure non-cached input = 1_000_000 - 950_000 = 50_000.
    assert.equal(queued[0].input_tokens, 50_000);
    assert.equal(queued[0].cached_input_tokens, 950_000);
    assert.equal(queued[0].output_tokens, 10_000);
    assert.equal(queued[0].reasoning_output_tokens, 4_000);
    // The reported total already equals the normalized, mutually-exclusive parts.
    assert.equal(queued[0].total_tokens, 1_010_000);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental drops Codex total-only sentinel usage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-codex-total-sentinel-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-codex.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const zero = {
      input_tokens: 0,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 0,
    };
    const sentinel = { ...zero, total_tokens: 4_442 };
    const valid = { ...zero, input_tokens: 100, output_tokens: 10, total_tokens: 110 };

    await fs.writeFile(
      rolloutPath,
      [
        buildTokenCountLine({ ts: "2026-08-04T12:58:55.420Z", last: sentinel, total: zero }),
        buildTokenCountLine({ ts: "2026-08-04T12:59:06.736Z", last: valid, total: valid }),
      ].join("\n") + "\n",
      "utf8",
    );

    await parseRolloutIncremental({
      rolloutFiles: [{ path: rolloutPath, source: "codex" }],
      cursors,
      queuePath,
    });

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, 100);
    assert.equal(queued[0].output_tokens, 10);
    assert.equal(queued[0].total_tokens, 110);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental handles Every Code token_count envelope", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage = {
      input_tokens: 2,
      cached_input_tokens: 1,
      output_tokens: 3,
      reasoning_output_tokens: 0,
      total_tokens: 6,
    };

    const lines = [
      buildEveryCodeTokenCountLine({ ts: "2025-12-17T00:05:00.000Z", last: usage, total: usage }),
    ];

    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({
      rolloutFiles: [{ path: rolloutPath, source: "every-code" }],
      cursors,
      queuePath,
    });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 1);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "every-code");
    assert.equal(queued[0].total_tokens, usage.total_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental keeps buckets separate per source", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const codexPath = path.join(tmp, "rollout-codex.jsonl");
    const everyPath = path.join(tmp, "rollout-every.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 2,
    };

    const line = buildTokenCountLine({ ts: "2025-12-17T00:00:00.000Z", last: usage, total: usage });
    await fs.writeFile(codexPath, line + "\n", "utf8");
    await fs.writeFile(
      everyPath,
      buildEveryCodeTokenCountLine({ ts: "2025-12-17T00:00:00.000Z", last: usage, total: usage }) +
        "\n",
      "utf8",
    );

    const res = await parseRolloutIncremental({
      rolloutFiles: [
        { path: codexPath, source: "codex" },
        { path: everyPath, source: "every-code" },
      ],
      cursors,
      queuePath,
    });
    assert.equal(res.filesProcessed, 2);
    assert.equal(res.eventsAggregated, 2);
    assert.equal(res.bucketsQueued, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    const sources = queued.map((row) => row.source).sort();
    assert.deepEqual(sources, ["codex", "every-code"]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental keeps buckets separate per model within the same hour", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage1 = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 2,
    };
    const usage2 = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 3,
    };

    const totals2 = {
      input_tokens: usage1.input_tokens + usage2.input_tokens,
      cached_input_tokens: 0,
      output_tokens: usage1.output_tokens + usage2.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: usage1.total_tokens + usage2.total_tokens,
    };

    const lines = [
      buildTurnContextLine({ model: "gpt-4o" }),
      buildTokenCountLine({ ts: "2025-12-17T00:05:00.000Z", last: usage1, total: usage1 }),
      buildTurnContextLine({ model: "gpt-4o-mini" }),
      buildTokenCountLine({ ts: "2025-12-17T00:10:00.000Z", last: usage2, total: totals2 }),
    ];

    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 2);
    assert.equal(res.bucketsQueued, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    const byModel = new Map(queued.map((row) => [row.model, row]));
    assert.ok(byModel.has("gpt-4o"));
    assert.ok(byModel.has("gpt-4o-mini"));
    assert.equal(byModel.get("gpt-4o").total_tokens, usage1.total_tokens);
    assert.equal(byModel.get("gpt-4o-mini").total_tokens, usage2.total_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental persists selected-model state and bills an observed reroute to the effective model", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-codex-reroute-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-reroute.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    await fs.writeFile(
      rolloutPath,
      `${buildTurnContextLine({ model: "gpt-5.6-sol" })}\n`,
      "utf8",
    );
    await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });

    const usage = {
      input_tokens: 100,
      cached_input_tokens: 0,
      output_tokens: 20,
      reasoning_output_tokens: 0,
      total_tokens: 120,
    };
    const reroute = JSON.stringify({
      timestamp: "2025-12-17T00:04:59.000Z",
      method: "model/rerouted",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        fromModel: "gpt-5.6-sol",
        toModel: "gpt-5.6-terra",
        reason: "capacity",
      },
    });
    await fs.appendFile(
      rolloutPath,
      `${reroute}\n${buildTokenCountLine({ ts: "2025-12-17T00:05:00.000Z", last: usage, total: usage })}\n`,
      "utf8",
    );
    await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath });

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "gpt-5.6-terra");
    assert.equal(queued[0].total_tokens, 120);
    const cursor = cursors.files[rolloutPath];
    assert.equal(cursor.modelAttributionState.selectedModel, "gpt-5.6-sol");
    assert.equal(cursor.modelAttributionState.effectiveModel, "gpt-5.6-terra");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental every-code backfills unknown into dominant known model", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usageUnknown = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 2,
    };
    const usageA = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 3,
    };
    const usageB = {
      input_tokens: 3,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 4,
    };

    const lines = [
      buildTokenCountLine({
        ts: "2025-12-17T00:05:00.000Z",
        last: usageUnknown,
        total: usageUnknown,
      }),
      buildTurnContextLine({ model: "gpt-4o" }),
      buildTokenCountLine({
        ts: "2025-12-17T00:10:00.000Z",
        last: usageA,
        total: {
          input_tokens: usageUnknown.input_tokens + usageA.input_tokens,
          cached_input_tokens: 0,
          output_tokens: usageUnknown.output_tokens + usageA.output_tokens,
          reasoning_output_tokens: 0,
          total_tokens: usageUnknown.total_tokens + usageA.total_tokens,
        },
      }),
      buildTurnContextLine({ model: "gpt-4o-mini" }),
      buildTokenCountLine({
        ts: "2025-12-17T00:15:00.000Z",
        last: usageB,
        total: {
          input_tokens: usageUnknown.input_tokens + usageA.input_tokens + usageB.input_tokens,
          cached_input_tokens: 0,
          output_tokens: usageUnknown.output_tokens + usageA.output_tokens + usageB.output_tokens,
          reasoning_output_tokens: 0,
          total_tokens: usageUnknown.total_tokens + usageA.total_tokens + usageB.total_tokens,
        },
      }),
    ];

    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath, source: "every-code" });
    assert.equal(res.bucketsQueued, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    const byModel = new Map(queued.map((row) => [row.model, row]));
    assert.ok(byModel.has("gpt-4o"));
    assert.ok(byModel.has("gpt-4o-mini"));
    assert.equal(byModel.get("gpt-4o").total_tokens, usageA.total_tokens);
    assert.equal(
      byModel.get("gpt-4o-mini").total_tokens,
      usageB.total_tokens + usageUnknown.total_tokens,
    );
    assert.ok(!byModel.has("unknown"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental every-code chooses dominant model deterministically on tie", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usageUnknown = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 1,
    };
    const usageA = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 3,
    };
    const usageB = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 3,
    };
    const totalsB = {
      input_tokens: usageUnknown.input_tokens + usageB.input_tokens,
      cached_input_tokens: 0,
      output_tokens: usageUnknown.output_tokens + usageB.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: usageUnknown.total_tokens + usageB.total_tokens,
    };
    const totalsA = {
      input_tokens: totalsB.input_tokens + usageA.input_tokens,
      cached_input_tokens: 0,
      output_tokens: totalsB.output_tokens + usageA.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: totalsB.total_tokens + usageA.total_tokens,
    };

    const lines = [
      buildTokenCountLine({
        ts: "2025-12-17T00:05:00.000Z",
        last: usageUnknown,
        total: usageUnknown,
      }),
      buildTurnContextLine({ model: "gpt-4o-mini" }),
      buildTokenCountLine({ ts: "2025-12-17T00:10:00.000Z", last: usageB, total: totalsB }),
      buildTurnContextLine({ model: "gpt-4o" }),
      buildTokenCountLine({ ts: "2025-12-17T00:15:00.000Z", last: usageA, total: totalsA }),
    ];

    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath, source: "every-code" });
    assert.equal(res.bucketsQueued, 2);

    const queued = await readJsonLines(queuePath);
    const byModel = new Map(queued.map((row) => [row.model, row]));
    assert.ok(byModel.has("gpt-4o"));
    assert.ok(byModel.has("gpt-4o-mini"));
    assert.equal(
      byModel.get("gpt-4o").total_tokens,
      usageA.total_tokens + usageUnknown.total_tokens,
    );
    assert.equal(byModel.get("gpt-4o-mini").total_tokens, usageB.total_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental aligns every-code unknown to nearest codex model", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const codexPath = path.join(tmp, "rollout-codex.jsonl");
    const everyPath = path.join(tmp, "rollout-every.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const codexUsage = {
      input_tokens: 4,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 5,
    };
    const everyUsage = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 1,
    };

    const codexLines = [
      buildTurnContextLine({ model: "gpt-4o" }),
      buildTokenCountLine({ ts: "2025-12-17T00:30:00.000Z", last: codexUsage, total: codexUsage }),
    ];
    const everyLines = [
      buildTokenCountLine({ ts: "2025-12-17T00:10:00.000Z", last: everyUsage, total: everyUsage }),
    ];

    await fs.writeFile(codexPath, codexLines.join("\n") + "\n", "utf8");
    await fs.writeFile(everyPath, everyLines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({
      rolloutFiles: [
        { path: codexPath, source: "codex" },
        { path: everyPath, source: "every-code" },
      ],
      cursors,
      queuePath,
    });
    assert.equal(res.bucketsQueued, 2);

    const queued = await readJsonLines(queuePath);
    const bySource = new Map(queued.map((row) => [row.source, row]));
    assert.equal(bySource.get("every-code").model, "gpt-4o");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental breaks ties by earlier codex bucket", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const codexPath = path.join(tmp, "rollout-codex.jsonl");
    const everyPath = path.join(tmp, "rollout-every.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usage = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 2,
    };

    const codexLines = [
      buildTurnContextLine({ model: "gpt-4o" }),
      buildTokenCountLine({ ts: "2025-12-17T00:00:00.000Z", last: usage, total: usage }),
      buildTurnContextLine({ model: "gpt-4o-mini" }),
      buildTokenCountLine({
        ts: "2025-12-17T01:00:00.000Z",
        last: usage,
        total: {
          input_tokens: usage.input_tokens * 2,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: usage.total_tokens * 2,
        },
      }),
    ];
    const everyLines = [
      buildTokenCountLine({ ts: "2025-12-17T00:30:00.000Z", last: usage, total: usage }),
    ];

    await fs.writeFile(codexPath, codexLines.join("\n") + "\n", "utf8");
    await fs.writeFile(everyPath, everyLines.join("\n") + "\n", "utf8");

    const res = await parseRolloutIncremental({
      rolloutFiles: [
        { path: codexPath, source: "codex" },
        { path: everyPath, source: "every-code" },
      ],
      cursors,
      queuePath,
    });
    // Two codex buckets (gpt-4o @00:00, gpt-4o-mini @01:00) + one every-code
    // bucket that aligns to the earlier gpt-4o tie. Under the old sameUsage
    // guard the second codex event was de-duped, yielding 2.
    assert.equal(res.bucketsQueued, 3);

    const queued = await readJsonLines(queuePath);
    const bySource = new Map(queued.map((row) => [row.source, row]));
    assert.equal(bySource.get("every-code").model, "gpt-4o");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental retracts prior every-code alignment when target changes", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const codexPath = path.join(tmp, "rollout-codex.jsonl");
    const everyPath = path.join(tmp, "rollout-every.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const codexUsage1 = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 2,
    };
    const codexUsage2 = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 2,
    };
    const codexTotals2 = {
      input_tokens: codexUsage1.input_tokens + codexUsage2.input_tokens,
      cached_input_tokens: 0,
      output_tokens: codexUsage1.output_tokens + codexUsage2.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: codexUsage1.total_tokens + codexUsage2.total_tokens,
    };

    const everyUsage1 = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 1,
    };
    const everyUsage2 = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 1,
    };
    const everyTotals2 = {
      input_tokens: everyUsage1.input_tokens + everyUsage2.input_tokens,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: everyUsage1.total_tokens + everyUsage2.total_tokens,
    };

    const codexLines = [
      buildTurnContextLine({ model: "gpt-4o-mini" }),
      buildTokenCountLine({
        ts: "2025-12-17T01:00:00.000Z",
        last: codexUsage1,
        total: codexUsage1,
      }),
    ];
    const everyLines = [
      buildTokenCountLine({
        ts: "2025-12-17T00:30:00.000Z",
        last: everyUsage1,
        total: everyUsage1,
      }),
    ];

    await fs.writeFile(codexPath, codexLines.join("\n") + "\n", "utf8");
    await fs.writeFile(everyPath, everyLines.join("\n") + "\n", "utf8");

    let res = await parseRolloutIncremental({
      rolloutFiles: [
        { path: codexPath, source: "codex" },
        { path: everyPath, source: "every-code" },
      ],
      cursors,
      queuePath,
    });
    assert.equal(res.bucketsQueued, 2);

    let queued = await readJsonLines(queuePath);
    let everyRows = queued.filter((row) => row.source === "every-code");
    assert.equal(everyRows.length, 1);
    assert.equal(everyRows[0].model, "gpt-4o-mini");

    const codexAppend = [
      buildTurnContextLine({ model: "gpt-4o" }),
      buildTokenCountLine({
        ts: "2025-12-17T00:00:00.000Z",
        last: codexUsage2,
        total: codexTotals2,
      }),
    ];
    const everyAppend = [
      buildTokenCountLine({
        ts: "2025-12-17T00:30:00.000Z",
        last: everyUsage2,
        total: everyTotals2,
      }),
    ];

    await fs.appendFile(codexPath, codexAppend.join("\n") + "\n", "utf8");
    await fs.appendFile(everyPath, everyAppend.join("\n") + "\n", "utf8");

    res = await parseRolloutIncremental({
      rolloutFiles: [
        { path: codexPath, source: "codex" },
        { path: everyPath, source: "every-code" },
      ],
      cursors,
      queuePath,
    });
    assert.equal(res.bucketsQueued, 3);

    queued = await readJsonLines(queuePath);
    everyRows = queued.filter(
      (row) => row.source === "every-code" && row.hour_start === "2025-12-17T00:30:00.000Z",
    );
    const byModel = new Map();
    for (const row of everyRows) {
      byModel.set(row.model, row);
    }
    assert.equal(byModel.get("gpt-4o-mini")?.total_tokens, 0);
    assert.equal(byModel.get("gpt-4o")?.total_tokens, everyTotals2.total_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental every-code retracts unknown when known model appears later", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const rolloutPath = path.join(tmp, "rollout-test.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const usageUnknown = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 1,
    };
    const usageKnown = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 3,
    };
    const totalsKnown = {
      input_tokens: usageUnknown.input_tokens + usageKnown.input_tokens,
      cached_input_tokens: 0,
      output_tokens: usageUnknown.output_tokens + usageKnown.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: usageUnknown.total_tokens + usageKnown.total_tokens,
    };

    const lines = [
      buildTokenCountLine({
        ts: "2025-12-17T00:05:00.000Z",
        last: usageUnknown,
        total: usageUnknown,
      }),
    ];
    await fs.writeFile(rolloutPath, lines.join("\n") + "\n", "utf8");

    let res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath, source: "every-code" });
    assert.equal(res.bucketsQueued, 1);

    let queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "unknown");
    assert.equal(queued[0].total_tokens, usageUnknown.total_tokens);

    const append = [
      buildTurnContextLine({ model: "gpt-4o" }),
      buildTokenCountLine({ ts: "2025-12-17T00:10:00.000Z", last: usageKnown, total: totalsKnown }),
    ];
    await fs.appendFile(rolloutPath, append.join("\n") + "\n", "utf8");

    res = await parseRolloutIncremental({ rolloutFiles: [rolloutPath], cursors, queuePath, source: "every-code" });
    assert.equal(res.bucketsQueued, 2);

    queued = await readJsonLines(queuePath);
    const sameHour = queued.filter((row) => row.hour_start === "2025-12-17T00:00:00.000Z");
    const unknownRows = sameHour.filter((row) => row.model === "unknown");
    assert.equal(unknownRows.length, 2);
    const unknownTotals = unknownRows.map((row) => row.total_tokens).sort((a, b) => a - b);
    assert.deepEqual(unknownTotals, [0, usageUnknown.total_tokens]);

    const knownRow = sameHour.find((row) => row.model === "gpt-4o");
    assert.equal(knownRow?.total_tokens, usageKnown.total_tokens + usageUnknown.total_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseRolloutIncremental recomputes every-code alignment on codex-only updates", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-rollout-"));
  try {
    const codexPath = path.join(tmp, "rollout-codex.jsonl");
    const everyPath = path.join(tmp, "rollout-every.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const codexUsage1 = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 1,
      reasoning_output_tokens: 0,
      total_tokens: 2,
    };
    const codexUsage2 = {
      input_tokens: 2,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 2,
    };
    const codexTotals2 = {
      input_tokens: codexUsage1.input_tokens + codexUsage2.input_tokens,
      cached_input_tokens: 0,
      output_tokens: codexUsage1.output_tokens + codexUsage2.output_tokens,
      reasoning_output_tokens: 0,
      total_tokens: codexUsage1.total_tokens + codexUsage2.total_tokens,
    };
    const everyUsage = {
      input_tokens: 1,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 1,
    };

    const codexLines = [
      buildTurnContextLine({ model: "gpt-4o" }),
      buildTokenCountLine({
        ts: "2025-12-17T02:00:00.000Z",
        last: codexUsage1,
        total: codexUsage1,
      }),
    ];
    const everyLines = [
      buildTokenCountLine({ ts: "2025-12-17T00:00:00.000Z", last: everyUsage, total: everyUsage }),
    ];

    await fs.writeFile(codexPath, codexLines.join("\n") + "\n", "utf8");
    await fs.writeFile(everyPath, everyLines.join("\n") + "\n", "utf8");

    let res = await parseRolloutIncremental({
      rolloutFiles: [
        { path: codexPath, source: "codex" },
        { path: everyPath, source: "every-code" },
      ],
      cursors,
      queuePath,
    });
    assert.equal(res.bucketsQueued, 2);

    const afterFirst = await readJsonLines(queuePath);
    const firstEvery = afterFirst.find((row) => row.source === "every-code");
    assert.equal(firstEvery?.model, "gpt-4o");

    const codexAppend = [
      buildTurnContextLine({ model: "gpt-4o-mini" }),
      buildTokenCountLine({
        ts: "2025-12-17T00:30:00.000Z",
        last: codexUsage2,
        total: codexTotals2,
      }),
    ];
    await fs.appendFile(codexPath, codexAppend.join("\n") + "\n", "utf8");

    res = await parseRolloutIncremental({
      rolloutFiles: [
        { path: codexPath, source: "codex" },
        { path: everyPath, source: "every-code" },
      ],
      cursors,
      queuePath,
    });
    assert.equal(res.bucketsQueued, 3);

    const afterSecond = await readJsonLines(queuePath);
    const delta = afterSecond.slice(afterFirst.length);
    const everyDelta = delta.filter(
      (row) => row.source === "every-code" && row.hour_start === "2025-12-17T00:00:00.000Z",
    );
    assert.equal(everyDelta.length, 2);
    const byModel = new Map(everyDelta.map((row) => [row.model, row]));
    assert.equal(byModel.get("gpt-4o")?.total_tokens, 0);
    assert.equal(byModel.get("gpt-4o-mini")?.total_tokens, everyUsage.total_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseClaudeIncremental skips an ingested OmO mirror and counts other SDK usage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-omo-"));
  try {
    const claudePath = path.join(tmp, "agent-claude.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const model = "claude-opus-5-5";
    const omoPath = path.join(tmp, "omo.jsonl");
    await fs.writeFile(omoPath, JSON.stringify({
      type: "message",
      id: "omo-entry",
      timestamp: "2026-09-27T06:30:00.001Z",
      message: { role: "assistant", model, responseId: "msg-omo-mirror", usage: { input: 1000, output: 500 } },
    }) + "\n");
    const lines = [
      buildClaudeUsageLine({
        ts: "2026-09-27T06:30:00.000Z",
        input: 1000,
        output: 500,
        model,
        entrypoint: "sdk-ts",
        userType: "external",
        msgId: "msg-omo-mirror",
      }),
      buildClaudeUsageLine({
        ts: "2026-09-27T06:35:00.000Z",
        input: 200,
        output: 50,
        model,
        entrypoint: "sdk-ts",
        userType: "external",
        msgId: "msg-unmatched-sdk",
      }),
    ];
    await fs.writeFile(claudePath, lines.join("\n") + "\n", "utf8");
    assert.equal((await parseOmoIncremental({ sessionFiles: [omoPath], cursors, queuePath })).eventsAggregated, 1);
    // Simulate a cursor written by an older release before its OmO IDs were indexed.
    delete cursors.omo.claudeResponseIds;
    delete cursors.omo.fileOffsets[omoPath].claudeResponseIdsIndexed;
    assert.equal((await parseOmoIncremental({ sessionFiles: [omoPath], cursors, queuePath })).eventsAggregated, 0);
    const res = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
    });
    assert.equal(res.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.equal(queued.find((row) => row.source === "claude").input_tokens, 200);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseClaudeIncremental backfills only provably missing SDK windows and never replays a regular record without an ID", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-sdk-recovery-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const claudePath = path.join(tmp, "claude.jsonl");
  const queuePath = path.join(tmp, "queue.jsonl");
  const cursors = {};
  const model = "claude-opus-5-5";
  const options = { projectFiles: [claudePath], queuePath, cursors };
  await fs.writeFile(claudePath, buildClaudeUsageLine({
    ts: "2026-11-09T07:00:00.000Z", input: 10, output: 5, model,
  }) + "\n");
  await parseClaudeIncremental(options);

  const sdkLine = (ts, msgId) => buildClaudeUsageLine({
    ts, input: 40, output: 20, model, msgId, entrypoint: "sdk-ts", userType: "external",
  });
  await fs.appendFile(claudePath, [
    sdkLine("2026-11-09T07:05:00.000Z", "msg_ambiguous"),
    sdkLine("2026-11-09T07:35:00.000Z", "msg_lost"),
    sdkLine("2026-10-12T07:35:00.000Z", "msg_before_release"),
  ].join("\n") + "\n");
  // The old parser advanced the byte offset past all three SDK records.
  cursors.files[claudePath].offset = (await fs.stat(claudePath)).size;
  delete cursors.files[claudePath].claudeSdkRecoveryDone;
  assert.equal((await parseClaudeIncremental(options)).eventsAggregated, 0);

  const recovered = await parseClaudeIncremental({ ...options, recoverSkippedSdkUsage: true });
  assert.equal(recovered.eventsAggregated, 1);
  assert.equal(recovered.sdkRecoveryDeferred, 2);
  assert.equal((await parseClaudeIncremental({ ...options, recoverSkippedSdkUsage: true })).eventsAggregated, 0);
  assert.deepEqual((await readJsonLines(queuePath)).map((row) => row.total_tokens), [15, 60]);
});

test("parseOmoIncremental leaves a later OmO mirror with the Claude response already recorded", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-late-omo-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const claudePath = path.join(tmp, "claude.jsonl");
  const omoPath = path.join(tmp, "omo.jsonl");
  const queuePath = path.join(tmp, "queue.jsonl");
  const cursors = {};
  const model = "claude-opus-5-5";
  const timestamp = "2026-11-09T07:05:00.000Z";
  await fs.writeFile(claudePath, buildClaudeUsageLine({
    ts: timestamp, input: 30, output: 15, model,
    entrypoint: "sdk-ts", userType: "external", msgId: "msg_late", requestId: "req_original",
  }) + "\n");
  const claude = await parseClaudeIncremental({ projectFiles: [claudePath], queuePath, cursors });
  assert.equal(claude.eventsAggregated, 1);

  await fs.writeFile(omoPath, JSON.stringify({
    type: "message", id: "omo-late", timestamp,
    message: { role: "assistant", model, responseId: "msg_late", usage: { input: 30, output: 15 } },
  }) + "\n");
  const options = { sessionFiles: [omoPath], queuePath, cursors };
  assert.equal((await parseOmoIncremental(options)).eventsAggregated, 0);
  assert.equal((await parseOmoIncremental(options)).eventsAggregated, 0);
  assert.deepEqual((await readJsonLines(queuePath)).map((row) => [row.source, row.total_tokens]), [["claude", 45]]);
});

test("parseClaudeIncremental aggregates usage into half-hour buckets", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    const claudePath = path.join(tmp, "agent-claude.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const model = "moonshotai/Kimi-K2-Thinking";
    const lines = [
      buildClaudeUsageLine({ ts: "2025-12-25T01:05:00.000Z", input: 100, output: 50, model }),
      buildClaudeUsageLine({ ts: "2025-12-25T01:40:00.000Z", input: 200, model }),
      JSON.stringify({
        timestamp: "2025-12-25T01:41:00.000Z",
        message: { content: [{ type: "text", text: "skip" }] },
      }),
    ];

    await fs.writeFile(claudePath, lines.join("\n") + "\n", "utf8");

    const res = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
    });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.eventsAggregated, 2);
    assert.equal(res.bucketsQueued, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.ok(queued.every((row) => row.source === "claude"));
    assert.ok(queued.every((row) => row.model === model));
    const byBucket = new Map(queued.map((row) => [row.hour_start, row]));
    assert.equal(byBucket.get("2025-12-25T01:00:00.000Z")?.input_tokens, 100);
    assert.equal(byBucket.get("2025-12-25T01:00:00.000Z")?.output_tokens, 50);
    assert.equal(byBucket.get("2025-12-25T01:00:00.000Z")?.total_tokens, 150);
    assert.equal(byBucket.get("2025-12-25T01:00:00.000Z")?.conversation_count, 0);
    assert.equal(byBucket.get("2025-12-25T01:30:00.000Z")?.input_tokens, 200);
    assert.equal(byBucket.get("2025-12-25T01:30:00.000Z")?.output_tokens, 0);
    assert.equal(byBucket.get("2025-12-25T01:30:00.000Z")?.total_tokens, 200);
    assert.equal(byBucket.get("2025-12-25T01:30:00.000Z")?.conversation_count, 0);

    const resAgain = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
    });
    assert.equal(resAgain.filesProcessed, 0);
    assert.equal(resAgain.eventsAggregated, 0);
    assert.equal(resAgain.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseClaudeIncremental skips unchanged files once project context is settled", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    const claudePath = path.join(tmp, "agent-claude.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const model = "claude-sonnet-4";
    await fs.writeFile(
      claudePath,
      buildClaudeUsageLine({
        ts: "2025-12-25T01:10:00.000Z",
        input: 100,
        output: 50,
        model,
      }) + "\n",
      "utf8",
    );

    const first = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(first.filesProcessed, 1);

    // No cwd on the fixture line, so project context is confirmed absent —
    // an idle re-run should now skip the file entirely instead of re-doing
    // a doomed-to-fail project resolution on every sync.
    const second = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 0);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseClaudeIncremental resolves project from content-embedded cwd, not the ~/.claude/projects storage path", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    // Simulate the real ~/.claude/projects/<dash-encoded-cwd>/ storage layout:
    // the file's own directory is NOT inside the real git checkout, so a
    // directory-walk from the file path can never find a project. Only the
    // "cwd" field logged inside the file's content points at the real repo.
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-repo-"));
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      '[remote "origin"]\n\turl = https://github.com/acme/widgets.git\n',
      "utf8",
    );

    const storageDir = path.join(tmp, "-some-unrelated-claude-storage-dir");
    await fs.mkdir(storageDir, { recursive: true });
    const claudePath = path.join(storageDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const model = "claude-sonnet-4";

    const lines = [
      JSON.stringify({ type: "attachment", cwd: repoRoot, timestamp: "2025-12-25T01:00:00.000Z" }),
      buildClaudeUsageLine({ ts: "2025-12-25T01:10:00.000Z", input: 100, output: 50, model }),
    ];
    await fs.writeFile(claudePath, lines.join("\n") + "\n", "utf8");

    const res = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(res.filesProcessed, 1);

    const projectRows = await readJsonLines(projectQueuePath);
    assert.equal(projectRows.length, 1);
    assert.equal(projectRows[0].project_key, "acme/widgets");

    assert.equal(cursors.files[claudePath].claudeCwd, repoRoot);
    assert.equal(cursors.files[claudePath].projectKey, "acme/widgets");

    // A second, idle run must not re-walk the filesystem for project
    // context — the cached git-config fingerprint is still fresh.
    const again = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(again.filesProcessed, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseClaudeIncremental retries cwd resolution when a growing file's cwd line lands after an earlier sync", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-repo-"));
    await fs.mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(repoRoot, ".git", "config"),
      '[remote "origin"]\n\turl = https://github.com/acme/late-cwd.git\n',
      "utf8",
    );

    const storageDir = path.join(tmp, "-some-unrelated-claude-storage-dir");
    await fs.mkdir(storageDir, { recursive: true });
    const claudePath = path.join(storageDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const model = "claude-sonnet-4";

    // First sync catches the file before its cwd-bearing line lands — only a
    // bare summary line exists so far, so cwd resolution comes up empty.
    await fs.writeFile(
      claudePath,
      JSON.stringify({ type: "summary", sessionId: "s1" }) + "\n",
      "utf8",
    );
    await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(cursors.files[claudePath].claudeCwd, null);

    // File grows: the cwd line lands, along with a usage line.
    const lines = [
      JSON.stringify({ type: "attachment", cwd: repoRoot, timestamp: "2025-12-25T01:00:00.000Z" }),
      buildClaudeUsageLine({ ts: "2025-12-25T01:10:00.000Z", input: 100, output: 50, model }),
    ];
    await fs.appendFile(claudePath, lines.join("\n") + "\n", "utf8");

    const second = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 1);

    const projectRows = await readJsonLines(projectQueuePath);
    assert.equal(projectRows.length, 1);
    assert.equal(projectRows[0].project_key, "acme/late-cwd");
    assert.equal(cursors.files[claudePath].claudeCwd, repoRoot);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseClaudeIncremental skips re-walking git for an idle file whose cwd has no git checkout", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    const nonRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-norepo-"));
    const storageDir = path.join(tmp, "-some-unrelated-claude-storage-dir");
    await fs.mkdir(storageDir, { recursive: true });
    const claudePath = path.join(storageDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const model = "claude-sonnet-4";

    const lines = [
      JSON.stringify({ type: "attachment", cwd: nonRepoDir, timestamp: "2025-12-25T01:00:00.000Z" }),
      buildClaudeUsageLine({ ts: "2025-12-25T01:10:00.000Z", input: 100, output: 50, model }),
    ];
    await fs.writeFile(claudePath, lines.join("\n") + "\n", "utf8");

    const first = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(first.filesProcessed, 1);
    assert.equal(cursors.files[claudePath].claudeCwd, nonRepoDir);
    assert.equal(cursors.files[claudePath].projectFileContext.absent, true);

    // Idle + already-confirmed-no-git-checkout must fully skip, not re-walk.
    const second = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.filesProcessed, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseClaudeIncremental counts cache creation as input and cache read separately", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    const claudePath = path.join(tmp, "agent-claude.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const lines = [
      buildClaudeUsageLine({
        ts: "2025-12-25T03:10:00.000Z",
        input: 5,
        output: 2,
        cacheCreation: 3,
        cacheRead: 4,
      }),
    ];

    await fs.writeFile(claudePath, lines.join("\n") + "\n", "utf8");

    const res = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
    });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, 5);
    assert.equal(queued[0].cached_input_tokens, 4);
    assert.equal(queued[0].cache_creation_input_tokens, 3);
    assert.equal(queued[0].output_tokens, 2);
    assert.equal(queued[0].total_tokens, 14); // 5 + 2 + 3 + 4
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseClaudeIncremental computes total from all components ignoring JSONL total", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    const claudePath = path.join(tmp, "agent-claude.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const lines = [
      buildClaudeUsageLine({ ts: "2025-12-25T01:10:00.000Z", input: 5, output: 1, cacheCreation: 2, cacheRead: 3, total: 20 }),
    ];
    await fs.writeFile(claudePath, lines.join("\n") + "\n", "utf8");

    const res = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
    });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    // total = input(5) + output(1) + cacheCreation(2) + cacheRead(3) = 11, not JSONL's 20
    assert.equal(queued[0].total_tokens, 11);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// Regression: issue #64 — DeepSeek / Kimi / Mimo / Claude thinking sub-agent
// jsonl entries omit the top-level `requestId` field. Prior dedup used
// `if (msgId && reqId)` which short-circuited dedup entirely, multiplying
// every (msgId-repeated) entry into the bucket. msgId alone is globally
// unique per the Anthropic message protocol and must be sufficient as a
// dedup key.
test("parseClaudeIncremental dedups by msgId alone when requestId is missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    const claudePath = path.join(tmp, "agent-deepseek.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    // DeepSeek-style: same msgId written 4 times within seconds (no requestId).
    // Current bug summed all 4; fix should dedup to 1.
    const model = "deepseek-v4-flash";
    const msgId = "4cc7ba29-8399-4791-b928-c334122ceaff";
    const lines = [
      buildClaudeUsageLine({
        ts: "2026-05-12T01:00:00.000Z",
        msgId,
        model,
        input: 465,
        cacheRead: 78592,
        output: 371,
      }),
      buildClaudeUsageLine({
        ts: "2026-05-12T01:00:00.300Z",
        msgId,
        model,
        input: 465,
        cacheRead: 78592,
        output: 371,
      }),
      buildClaudeUsageLine({
        ts: "2026-05-12T01:00:00.700Z",
        msgId,
        model,
        input: 465,
        cacheRead: 78592,
        output: 371,
      }),
      buildClaudeUsageLine({
        ts: "2026-05-12T01:00:01.500Z",
        msgId,
        model,
        input: 465,
        cacheRead: 78592,
        output: 371,
      }),
    ];
    await fs.writeFile(claudePath, lines.join("\n") + "\n", "utf8");

    const res = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
    });
    assert.equal(res.eventsAggregated, 1, "should aggregate only 1 of the 4 duplicates");

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, 465);
    assert.equal(queued[0].cached_input_tokens, 78592);
    assert.equal(queued[0].output_tokens, 371);
    assert.equal(queued[0].total_tokens, 465 + 78592 + 371);
    assert.equal(queued[0].model, model);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// Claude-native invariant: with requestId present, the prior
// `<msgId>:<requestId>` dedup key behavior must remain unchanged so
// already-persisted cursors.claudeHashes entries continue to match.
test("parseClaudeIncremental keeps msgId:requestId dedup when requestId is present", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    const claudePath = path.join(tmp, "agent-claude.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const model = "claude-opus-4-7";
    const msgId = "msg_01Fzdy6WXwLZKsymfH1w5dJd";
    const requestId = "req_011Ca92vRUJe";
    const lines = [
      buildClaudeUsageLine({
        ts: "2026-04-17T08:33:05.681Z",
        msgId,
        requestId,
        model,
        input: 6,
        cacheCreation: 18771,
        output: 126,
      }),
      buildClaudeUsageLine({
        ts: "2026-04-17T08:33:05.682Z",
        msgId,
        requestId,
        model,
        input: 6,
        cacheCreation: 18771,
        output: 126,
      }),
    ];
    await fs.writeFile(claudePath, lines.join("\n") + "\n", "utf8");

    const res = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
    });
    assert.equal(res.eventsAggregated, 1, "duplicate (msgId, requestId) collapses to 1");

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, 6);
    assert.equal(queued[0].cache_creation_input_tokens, 18771);
    assert.equal(queued[0].output_tokens, 126);
    // Hash list persists in legacy <msgId>:<requestId> form for back-compat.
    assert.ok(Array.isArray(cursors.claudeHashes));
    assert.ok(cursors.claudeHashes.includes(`${msgId}:${requestId}`));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// Cross-file dedup invariant: two jsonl files referencing the same msgId
// (one with reqId, one without) must each contribute only once. This
// covers the case where Claude Code restarts mid-stream and emits the
// final chunk into a different session file under a third-party endpoint.
test("parseClaudeIncremental dedups same msgId across files in mixed reqId scenarios", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    const fileA = path.join(tmp, "session-a.jsonl");
    const fileB = path.join(tmp, "session-b.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const model = "kimi-for-coding";
    // A: msgId-only entry from third-party endpoint.
    await fs.writeFile(
      fileA,
      buildClaudeUsageLine({
        ts: "2026-05-12T02:00:00.000Z",
        msgId: "msg_kimi_abc",
        model,
        input: 100,
        cacheRead: 200,
        output: 10,
      }) + "\n",
      "utf8",
    );
    // B: same msgId again, simulating duplicate write into a different file.
    await fs.writeFile(
      fileB,
      buildClaudeUsageLine({
        ts: "2026-05-12T02:00:01.000Z",
        msgId: "msg_kimi_abc",
        model,
        input: 100,
        cacheRead: 200,
        output: 10,
      }) + "\n",
      "utf8",
    );

    const res = await parseClaudeIncremental({
      projectFiles: [
        { path: fileA, source: "claude" },
        { path: fileB, source: "claude" },
      ],
      cursors,
      queuePath,
    });
    assert.equal(res.eventsAggregated, 1, "cross-file duplicate by msgId must dedup");

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 100 + 200 + 10);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseClaudeIncremental defaults missing model to unknown", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-claude-"));
  try {
    const claudePath = path.join(tmp, "agent-claude.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const lines = [buildClaudeUsageLine({ ts: "2025-12-25T02:05:00.000Z", input: 10, output: 5 })];
    await fs.writeFile(claudePath, lines.join("\n") + "\n", "utf8");

    const res = await parseClaudeIncremental({
      projectFiles: [{ path: claudePath, source: "claude" }],
      cursors,
      queuePath,
    });
    assert.equal(res.filesProcessed, 1);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "unknown");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

function buildTurnContextLine({ model, cwd, currentDate, annotation }) {
  const payload = { model };
  if (typeof cwd === "string" && cwd.length > 0) {
    payload.cwd = cwd;
  }
  if (typeof currentDate === "string" && currentDate.length > 0) {
    payload.current_date = currentDate;
  }
  if (typeof annotation === "string") {
    payload.annotation = annotation;
  }
  return JSON.stringify({
    type: "turn_context",
    payload,
  });
}

function buildSessionMetaLine({ model, cwd, forkedFromId }) {
  const payload = { model };
  if (typeof cwd === "string" && cwd.length > 0) {
    payload.cwd = cwd;
  }
  if (typeof forkedFromId === "string" && forkedFromId.length > 0) {
    payload.forked_from_id = forkedFromId;
  }
  return JSON.stringify({
    type: "session_meta",
    payload,
  });
}

function buildTokenCountLine({ ts, last, total, contextWindow, annotation }) {
  const info = {
    last_token_usage: last,
    total_token_usage: total,
  };
  if (Number.isFinite(contextWindow)) info.model_context_window = contextWindow;
  return JSON.stringify({
    type: "event_msg",
    timestamp: ts,
    payload: {
      type: "token_count",
      info,
      ...(typeof annotation === "string" ? { annotation } : {}),
    },
  });
}

function buildEveryCodeTokenCountLine({ ts, last, total }) {
  return JSON.stringify({
    type: "event_msg",
    timestamp: ts,
    payload: {
      id: "msg-id",
      event_seq: 1,
      msg: {
        type: "token_count",
        info: {
          last_token_usage: last,
          total_token_usage: total,
        },
      },
    },
  });
}

function buildClaudeUsageLine({
  ts,
  input,
  output,
  model,
  total,
  cacheCreation,
  cacheRead,
  msgId,
  requestId,
  entrypoint,
  userType,
}) {
  const obj = {
    timestamp: ts,
    message: {
      model,
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_creation_input_tokens: typeof cacheCreation === "number" ? cacheCreation : undefined,
        cache_read_input_tokens: typeof cacheRead === "number" ? cacheRead : undefined,
        total_tokens: typeof total === "number" ? total : undefined,
      },
    },
  };
  if (typeof msgId === "string") obj.message.id = msgId;
  if (typeof requestId === "string") obj.requestId = requestId;
  if (typeof entrypoint === "string") obj.entrypoint = entrypoint;
  if (typeof userType === "string") obj.userType = userType;
  return JSON.stringify(obj);
}

function buildGeminiSession({ messages }) {
  return {
    sessionId: "session-id",
    projectHash: "project-hash",
    startTime: "2025-12-26T08:00:00.000Z",
    lastUpdated: "2025-12-26T08:10:00.000Z",
    messages,
  };
}

function buildOpencodeMessage({ modelID, model, modelId, created, completed, tokens }) {
  const createdMs = created ? Date.parse(created) : null;
  const completedMs = completed ? Date.parse(completed) : null;
  return {
    id: "msg_test",
    sessionID: "ses_test",
    modelID,
    model,
    modelId,
    time: {
      created: Number.isFinite(createdMs) ? createdMs : undefined,
      completed: Number.isFinite(completedMs) ? completedMs : undefined,
    },
    tokens: tokens
      ? {
          input: tokens.input,
          output: tokens.output,
          reasoning: tokens.reasoning,
          cache: {
            read: tokens.cached,
            write: tokens.cacheWrite,
          },
        }
      : undefined,
  };
}

test("parseKiroIncremental tracks JSONL fallback with a separate cursor", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-kiro-"));
  try {
    const jsonlPath = path.join(tmp, "tokens_generated.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    await fs.writeFile(
      jsonlPath,
      [
        JSON.stringify({ model: "agent", provider: "kiro", promptTokens: 10, generatedTokens: 5 }),
        JSON.stringify({ model: "agent", provider: "kiro", promptTokens: 4, generatedTokens: 1 }),
      ].join("\n") + "\n",
      "utf8",
    );

    const noDbPath = path.join(tmp, "nonexistent.sqlite");
    const first = await parseKiroIncremental({ dbPath: noDbPath, jsonlPath, cursors, queuePath });
    assert.equal(first.recordsProcessed, 2);
    assert.equal(first.eventsAggregated, 2);
    assert.equal(first.bucketsQueued, 1);
    assert.equal(cursors.kiro.lastDbId, 0);
    assert.equal(cursors.kiro.jsonl.lastLine, 2);

    const afterFirst = await readJsonLines(queuePath);
    assert.equal(afterFirst.length, 1);
    assert.equal(afterFirst[0].source, "kiro");
    assert.equal(afterFirst[0].total_tokens, 20);

    await fs.appendFile(
      jsonlPath,
      JSON.stringify({ model: "agent", provider: "kiro", promptTokens: 3, generatedTokens: 2 }) + "\n",
      "utf8",
    );

    const second = await parseKiroIncremental({ dbPath: noDbPath, jsonlPath, cursors, queuePath });
    assert.equal(second.recordsProcessed, 1);
    assert.equal(second.eventsAggregated, 1);
    assert.equal(cursors.kiro.jsonl.lastLine, 3);

    const afterSecond = await readJsonLines(queuePath);
    assert.equal(afterSecond.length, 2);
    assert.equal(afterSecond[1].total_tokens, 25);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKiroIncremental ignores JSONL fallback after file truncation until new baseline is established", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tokentracker-kiro-"));
  try {
    const jsonlPath = path.join(tmp, "tokens_generated.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const noDbPath = path.join(tmp, "nonexistent.sqlite");
    const cursors = { version: 1, files: {}, updatedAt: null };

    await fs.writeFile(
      jsonlPath,
      [
        JSON.stringify({ model: "agent", provider: "kiro", promptTokens: 8, generatedTokens: 2 }),
        JSON.stringify({ model: "agent", provider: "kiro", promptTokens: 1, generatedTokens: 1 }),
      ].join("\n") + "\n",
      "utf8",
    );

    await parseKiroIncremental({ dbPath: noDbPath, jsonlPath, cursors, queuePath });

    await fs.writeFile(
      jsonlPath,
      JSON.stringify({ model: "agent", provider: "kiro", promptTokens: 99, generatedTokens: 99 }) + "\n",
      "utf8",
    );

    const truncated = await parseKiroIncremental({ dbPath: noDbPath, jsonlPath, cursors, queuePath });
    assert.equal(truncated.recordsProcessed, 0);
    assert.equal(truncated.eventsAggregated, 0);
    assert.equal(cursors.kiro.jsonl.lastLine, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 12);

    await fs.appendFile(
      jsonlPath,
      JSON.stringify({ model: "agent", provider: "kiro", promptTokens: 5, generatedTokens: 5 }) + "\n",
      "utf8",
    );

    const resumed = await parseKiroIncremental({ dbPath: noDbPath, jsonlPath, cursors, queuePath });
    assert.equal(resumed.recordsProcessed, 1);
    assert.equal(resumed.eventsAggregated, 1);

    const afterResume = await readJsonLines(queuePath);
    assert.equal(afterResume.length, 2);
    assert.equal(afterResume[1].total_tokens, 22);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

async function readJsonLines(filePath) {
  const text = await fs.readFile(filePath, "utf8").catch(() => "");
  if (!text.trim()) return [];
  const lines = text.split("\n").filter(Boolean);
  return lines.map((l) => JSON.parse(l));
}

// ── Hermes Agent integration tests ──

function createHermesDb(dbPath, sessions) {
  require("node:fs").mkdirSync(path.dirname(dbPath), { recursive: true });
  sqliteCli.execFileSync("sqlite3", [
    dbPath,
    `CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      user_id TEXT,
      model TEXT,
      model_config TEXT,
      system_prompt TEXT,
      parent_session_id TEXT,
      started_at REAL NOT NULL,
      ended_at REAL,
      end_reason TEXT,
      message_count INTEGER DEFAULT 0,
      tool_call_count INTEGER DEFAULT 0,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_write_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0,
      billing_provider TEXT,
      billing_base_url TEXT,
      billing_mode TEXT,
      estimated_cost_usd REAL,
      actual_cost_usd REAL,
      cost_status TEXT,
      cost_source TEXT,
      pricing_version TEXT,
      title TEXT
    );`,
  ]);
  for (const s of sessions) {
    const vals = [
      `'${s.id}'`, `'${s.source || "cli"}'`, s.model ? `'${s.model}'` : "NULL",
      s.started_at, s.ended_at || "NULL",
      s.input_tokens || 0, s.output_tokens || 0,
      s.cache_read_tokens || 0, s.cache_write_tokens || 0,
      s.reasoning_tokens || 0, s.message_count || 0,
    ].join(",");
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO sessions (id, source, model, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, message_count) VALUES (${vals});`,
    ]);
  }
}

test("parseHermesIncremental reads default and named profile databases with isolated cursors", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-profiles-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const defaultDbPath = path.join(tmp, "state.db");
    const workDbPath = path.join(tmp, "profiles", "work", "state.db");
    const personalDbPath = path.join(tmp, "profiles", "personal", "state.db");
    const defaultEpoch = 1775993779.0;
    const workEpoch = 1775997400.0;
    const personalEpoch = 1776001000.0;

    createHermesDb(defaultDbPath, [
      { id: "shared_session", model: "gpt-5.4-mini", started_at: defaultEpoch, ended_at: defaultEpoch + 120, input_tokens: 1000, output_tokens: 500, message_count: 4 },
    ]);
    createHermesDb(workDbPath, [
      { id: "shared_session", model: "claude-sonnet-4-6", started_at: workEpoch, ended_at: workEpoch + 120, input_tokens: 2000, output_tokens: 700, cache_read_tokens: 300, message_count: 5 },
    ]);
    createHermesDb(personalDbPath, [
      { id: "personal_session", model: "gpt-5.4", started_at: personalEpoch, ended_at: personalEpoch + 120, input_tokens: 3000, output_tokens: 900, cache_write_tokens: 400, reasoning_tokens: 100, message_count: 6 },
    ]);

    const first = await parseHermesIncremental({ hermesPath: tmp, cursors, queuePath });
    assert.equal(first.recordsProcessed, 3);
    assert.equal(first.eventsAggregated, 3);
    assert.ok(first.bucketsQueued >= 3);

    assert.equal(cursors.hermes.lastStartedAt, defaultEpoch);
    assert.equal(cursors.hermes.lastCompletedStartedAt, defaultEpoch);
    assert.equal(cursors.hermes.snapshots["shared_session"].in, 1000);
    assert.equal(cursors.hermes.profiles.work.lastCompletedStartedAt, workEpoch);
    assert.equal(cursors.hermes.profiles.work.snapshots["shared_session"].in, 2000);
    assert.equal(cursors.hermes.profiles.personal.lastCompletedStartedAt, personalEpoch);
    assert.equal(cursors.hermes.profiles.personal.snapshots["personal_session"].cacheWrite, 400);

    const queued = await readJsonLines(queuePath);
    assert.ok(queued.some((b) => b.source === "hermes" && b.model === "gpt-5.4-mini" && b.input_tokens === 1000));
    assert.ok(queued.some((b) => b.source === "hermes" && b.model === "claude-sonnet-4-6" && b.cached_input_tokens === 300));
    assert.ok(queued.some((b) => b.source === "hermes" && b.model === "gpt-5.4" && b.cache_creation_input_tokens === 400 && b.reasoning_output_tokens === 100));

    const second = await parseHermesIncremental({ hermesPath: tmp, cursors, queuePath });
    assert.equal(second.recordsProcessed, 3);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseHermesIncremental processes profiles when default database is absent", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-profile-only-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const workDbPath = path.join(tmp, "profiles", "work", "state.db");
    const epoch = 1775993779.0;

    createHermesDb(workDbPath, [
      { id: "work_session", model: "claude-sonnet-4-6", started_at: epoch, ended_at: epoch + 120, input_tokens: 1234, output_tokens: 567, message_count: 3 },
    ]);

    const result = await parseHermesIncremental({ hermesPath: tmp, cursors, queuePath });
    assert.equal(result.recordsProcessed, 1);
    assert.equal(result.eventsAggregated, 1);
    assert.equal(cursors.hermes.profiles.work.lastCompletedStartedAt, epoch);
    assert.equal(cursors.hermes.profiles.work.snapshots["work_session"].out, 567);
    assert.equal(cursors.hermes.lastCompletedStartedAt, undefined);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "hermes");
    assert.equal(queued[0].model, "claude-sonnet-4-6");
    assert.equal(queued[0].input_tokens, 1234);
    assert.equal(queued[0].output_tokens, 567);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseHermesIncremental processes sessions incrementally", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-"));
  try {
    const dbPath = path.join(tmp, "state.db");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    // Two sessions at different times
    const epoch1 = 1775993779.0; // 2026-04-12T11:36:19Z
    const epoch2 = 1775997400.0; // 2026-04-12T12:36:40Z
    createHermesDb(dbPath, [
      { id: "sess_001", model: "gpt-5.4-mini", started_at: epoch1, ended_at: epoch1 + 120, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 200, message_count: 4 },
      { id: "sess_002", model: "claude-sonnet-4-6", started_at: epoch2, ended_at: epoch2 + 300, input_tokens: 2000, output_tokens: 1000, cache_read_tokens: 500, reasoning_tokens: 100, message_count: 8 },
    ]);

    // First parse — should process both sessions
    const first = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(first.recordsProcessed, 2);
    assert.equal(first.eventsAggregated, 2);
    assert.ok(first.bucketsQueued >= 1);
    assert.equal(cursors.hermes.lastStartedAt, epoch2);

    const queued = await readJsonLines(queuePath);
    assert.ok(queued.length >= 1);
    const hermesBuckets = queued.filter((b) => b.source === "hermes");
    assert.ok(hermesBuckets.length >= 1);
    // Verify token fields on first bucket
    const b1 = hermesBuckets.find((b) => b.model === "gpt-5.4-mini");
    assert.ok(b1);
    assert.equal(b1.input_tokens, 1000);
    assert.equal(b1.output_tokens, 500);
    assert.equal(b1.cached_input_tokens, 200);

    // Second parse — cursor-boundary row is re-read, but duplicate suppression makes it a no-op
    const second = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(second.recordsProcessed, 1);
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);

    // Add a third session and parse again — incremental
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO sessions (id, source, model, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, message_count) VALUES ('sess_003', 'cli', 'gpt-5.4-mini', ${epoch2 + 3600}, ${epoch2 + 3700}, 500, 250, 0, 0, 0, 2);`,
    ]);
    const third = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(third.recordsProcessed, 2);
    assert.equal(third.eventsAggregated, 1);
    assert.ok(third.bucketsQueued >= 1);
    assert.equal(cursors.hermes.lastStartedAt, epoch2 + 3600);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseHermesIncremental re-reads cursor timestamp sessions so same-second inserts are not dropped", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-same-second-"));
  try {
    const dbPath = path.join(tmp, "state.db");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const epoch = 1775993779.0;

    createHermesDb(dbPath, [
      { id: "sess_original", model: "gpt-5.4-mini", started_at: epoch, ended_at: epoch + 120, input_tokens: 1000, output_tokens: 500, message_count: 4 },
    ]);

    const first = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(first.recordsProcessed, 1);
    assert.equal(first.eventsAggregated, 1);
    assert.equal(cursors.hermes.lastCompletedStartedAt, epoch);

    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO sessions (id, source, model, started_at, ended_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, message_count) VALUES ('sess_same_second', 'cli', 'gpt-5.4-mini', ${epoch}, ${epoch + 240}, 300, 150, 0, 0, 0, 2);`,
    ]);

    const second = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(second.recordsProcessed, 2);
    assert.equal(second.eventsAggregated, 1);
    assert.ok(second.bucketsQueued >= 1);

    const queued = await readJsonLines(queuePath);
    assert.ok(queued.some((b) => b.source === "hermes" && b.model === "gpt-5.4-mini" && b.input_tokens === 1300 && b.output_tokens === 650));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveHermesPath honors TOKENTRACKER_HERMES_HOME override", () => {
  const override = "/tmp/tokentracker-hermes-override";
  assert.equal(resolveHermesPath({ TOKENTRACKER_HERMES_HOME: override }), override);
  assert.equal(
    resolveHermesDbPath({ TOKENTRACKER_HERMES_HOME: override }),
    path.join(override, "state.db"),
  );
  // Falls back to ~/.hermes when override is empty or absent.
  // Suppress the WSL probe so this assertion is deterministic on Windows (#87).
  const noWsl = { runWsl: () => { throw new Error("no WSL"); } };
  const fallback = resolveHermesPath({ TOKENTRACKER_HERMES_HOME: "  " }, noWsl);
  assert.equal(fallback, path.join(os.homedir(), ".hermes"));
  assert.equal(resolveHermesPath({}, noWsl), path.join(os.homedir(), ".hermes"));
});

test("resolveHermesPath prefers %LOCALAPPDATA%\\hermes on Windows when present", async (t) => {
  // The auto-detect branch only triggers on win32. Stub process.platform so
  // the same assertion runs on mac/Linux CI.
  const originalPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-localappdata-"));
  t.after(async () => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    await fs.rm(tmp, { recursive: true, force: true });
  });

  // LOCALAPPDATA points at a dir that does NOT contain `hermes` → fall back.
  // Suppress WSL probe so fallback is deterministic on Windows (#87).
  const noWsl = { runWsl: () => { throw new Error("no WSL"); } };
  assert.equal(
    resolveHermesPath({ LOCALAPPDATA: tmp }, noWsl),
    path.join(os.homedir(), ".hermes"),
  );

  // After we create LOCALAPPDATA\hermes the resolver should prefer it over ~/.hermes.
  const winNative = path.join(tmp, "hermes");
  await fs.mkdir(winNative, { recursive: true });
  assert.equal(resolveHermesPath({ LOCALAPPDATA: tmp }, noWsl), winNative);

  // Explicit TOKENTRACKER_HERMES_HOME still wins over LOCALAPPDATA auto-detect.
  assert.equal(
    resolveHermesPath({ LOCALAPPDATA: tmp, TOKENTRACKER_HERMES_HOME: "/custom/hermes" }),
    "/custom/hermes",
  );
});

test("Zed wsl-only does not return or stat native Windows DB", (t) => {
  mockPlatform(t, "win32");
  mockMethod(t, cp, "execFileSync", () => { throw new Error("wsl unavailable"); });
  mockMethod(t, fssync, "existsSync", (candidate) => {
    assert.ok(!String(candidate).includes("AppData"), `native path was probed: ${candidate}`);
    return false;
  });

  const dbPath = resolveZedDbPath({
    HOME: "C:\\Users\\me",
    LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
    TOKENTRACKER_WSL_MODE: "wsl-only",
  });

  assert.equal(dbPath, null);
});

test("Goose wsl-only does not return or stat native Windows candidates", (t) => {
  resetWslProbeCache();
  mockPlatform(t, "win32");
  mockMethod(t, cp, "execFileSync", () => { throw new Error("wsl unavailable"); });
  mockMethod(t, fssync, "existsSync", (candidate) => {
    assert.ok(!String(candidate).includes("AppData"), `native path was probed: ${candidate}`);
    return false;
  });

  const dbPath = resolveGooseDbPath({
    HOME: "C:\\Users\\me",
    APPDATA: "C:\\Users\\me\\AppData\\Roaming",
    XDG_DATA_HOME: "C:\\Users\\me\\AppData\\Roaming",
    TOKENTRACKER_WSL_MODE: "wsl-only",
  });

  assert.equal(dbPath, null);
});

test("Kimi Code native-first prefers native home when WSL also exists", (t) => {
  resetWslProbeCache();
  mockPlatform(t, "win32");
  mockWsl(t);
  mockMethod(t, fssync, "existsSync", (candidate) => (
    candidate === "\\\\wsl$\\Ubuntu\\home\\dev\\.kimi-code" ||
    candidate === path.join(os.homedir(), ".kimi-code")
  ));

  const home = resolveKimiCodeHome({
    HOME: "C:\\Users\\me",
    TOKENTRACKER_WSL_MODE: "native-first",
  });

  assert.equal(home, path.join(os.homedir(), ".kimi-code"));
});

test("Kimi Code wsl-first prefers WSL home when both sides exist", (t) => {
  resetWslProbeCache();
  mockPlatform(t, "win32");
  mockWsl(t);
  mockMethod(t, fssync, "existsSync", (candidate) => (
    candidate === "\\\\wsl$\\Ubuntu\\home\\dev\\.kimi-code" ||
    candidate === path.join("C:\\Users\\me", ".kimi-code")
  ));

  const home = resolveKimiCodeHome({
    HOME: "C:\\Users\\me",
    TOKENTRACKER_WSL_MODE: "wsl-first",
  });

  assert.equal(home, "\\\\wsl$\\Ubuntu\\home\\dev\\.kimi-code");
});

test("Kimi (legacy) native-first prefers native home when WSL also exists", (t) => {
  resetWslProbeCache();
  mockPlatform(t, "win32");
  mockWsl(t);
  mockMethod(t, fssync, "existsSync", (candidate) => (
    candidate === "\\\\wsl$\\Ubuntu\\home\\dev\\.kimi" ||
    candidate === path.join(os.homedir(), ".kimi")
  ));

  const home = resolveKimiHome({
    HOME: "C:\\Users\\me",
    TOKENTRACKER_WSL_MODE: "native-first",
  });

  assert.equal(home, path.join(os.homedir(), ".kimi"));
});

test("Kimi (legacy) wsl-first prefers WSL home when both sides exist", (t) => {
  resetWslProbeCache();
  mockPlatform(t, "win32");
  mockWsl(t);
  mockMethod(t, fssync, "existsSync", (candidate) => (
    candidate === "\\\\wsl$\\Ubuntu\\home\\dev\\.kimi" ||
    candidate === path.join(os.homedir(), ".kimi")
  ));

  const home = resolveKimiHome({
    HOME: "C:\\Users\\me",
    TOKENTRACKER_WSL_MODE: "wsl-first",
  });

  assert.equal(home, "\\\\wsl$\\Ubuntu\\home\\dev\\.kimi");
});

test("Kilocode roots pass resolver env to WSL discovery", (t) => {
  mockPlatform(t, "win32");
  mockMethod(t, cp, "execFileSync", () => { throw new Error("WSL discovery should not be called"); });

  const roots = resolveKilocodeRoots({
    HOME: "C:\\Users\\me",
    APPDATA: "C:\\Users\\me\\AppData\\Roaming",
    TOKENTRACKER_WSL_MODE: "native-only",
  });

  assert.ok(roots.some((root) => root.includes("AppData")));
});

test("parseWslListVerbose parses distros, default marker and version column", () => {
  const raw = "  NAME            STATE           VERSION\n" +
    "* Ubuntu          Running         2\n" +
    "  Debian-22.04    Stopped         1\n";
  assert.deepEqual(parseWslListVerbose(raw), [
    { name: "Ubuntu", version: 2, isDefault: true },
    { name: "Debian-22.04", version: 1, isDefault: false },
  ]);
});

test("parseWslListVerbose tolerates UTF-16 NUL/BOM noise and skips the header", () => {
  // wsl.exe -l -v emits UTF-16LE; a mis-decode leaves a leading BOM and NUL
  // bytes between characters. The parser strips both defensively.
  const raw = "\uFEFF  NAME   STATE   VERSION\n* Ub\u0000untu Running 2\n";
  assert.deepEqual(parseWslListVerbose(raw), [
    { name: "Ubuntu", version: 2, isDefault: true },
  ]);
  assert.deepEqual(parseWslListVerbose(""), []);
  assert.deepEqual(parseWslListVerbose(undefined), []);
});

test("probeWslDistros sorts the default distro first and is fail-safe", () => {
  const raw = "  NAME    STATE    VERSION\n  Debian  Stopped  1\n* Ubuntu  Running  2\n";
  assert.deepEqual(probeWslDistros({ runWsl: () => raw }), [
    { name: "Ubuntu", version: 2, isDefault: true },
    { name: "Debian", version: 1, isDefault: false },
  ]);
  // A throwing wsl.exe (not installed / no distros) yields an empty list.
  assert.deepEqual(
    probeWslDistros({ runWsl: () => { throw new Error("wsl not found"); } }),
    [],
  );
});

test("discoverWslHermesHome resolves ~/.hermes via the right UNC alias per distro", () => {
  const list = "  NAME    STATE    VERSION\n* Ubuntu  Running  2\n  Legacy  Running  1\n";
  // Linux usernames differ from %USERNAME% — whoami is asked per distro (#87).
  const users = { Ubuntu: "alice\n", Legacy: "bob\n" };
  const runWsl = (args) => (args[0] === "-l" ? list : users[args[1]]);

  // WSL2 distro found via the legacy \\wsl$\ alias (tried first for v2).
  const tried = [];
  const hit = discoverWslHermesHome({
    runWsl,
    existsSync: (p) => {
      tried.push(p);
      return p === "\\\\wsl$\\Ubuntu\\home\\alice\\.hermes";
    },
  });
  assert.equal(hit, "\\\\wsl$\\Ubuntu\\home\\alice\\.hermes");
  assert.equal(tried[0], "\\\\wsl$\\Ubuntu\\home\\alice\\.hermes");

  // WSL1 distro: \\wsl.localhost\ is tried before \\wsl$\.
  const tried1 = [];
  const hit1 = discoverWslHermesHome({
    runWsl,
    existsSync: (p) => {
      tried1.push(p);
      return p === "\\\\wsl.localhost\\Legacy\\home\\bob\\.hermes";
    },
  });
  assert.equal(hit1, "\\\\wsl.localhost\\Legacy\\home\\bob\\.hermes");
  // Ubuntu (default) probed first, both its roots miss, then Legacy via localhost.
  assert.equal(tried1[tried1.length - 1], "\\\\wsl.localhost\\Legacy\\home\\bob\\.hermes");
  assert.ok(tried1.indexOf("\\\\wsl.localhost\\Legacy\\home\\bob\\.hermes") <
    tried1.indexOf("\\\\wsl$\\Legacy\\home\\bob\\.hermes") || !tried1.includes("\\\\wsl$\\Legacy\\home\\bob\\.hermes"));

  // No .hermes anywhere → null (caller falls back to ~/.hermes).
  assert.equal(discoverWslHermesHome({ runWsl, existsSync: () => false }), null);
  // A distro whose whoami fails is skipped, not crashed on.
  assert.equal(
    discoverWslHermesHome({
      runWsl: (args) => { if (args[0] === "-l") return list; throw new Error("whoami failed"); },
      existsSync: () => true,
    }),
    null,
  );
});

test("parseHermesIncremental snapshots the DB locally for UNC paths", async () => {
  // Simulate the \\wsl$\Ubuntu\... case: we can't actually create a UNC path
  // in CI, but the codepath is gated on isUncPath() and the rest of the
  // pipeline is identical. We point a junction-style "\\?\..." path at a real
  // file so the snapshot helper copies it, then read the snapshot.
  if (process.platform !== "win32") {
    // On non-Windows the // prefix is treated as POSIX-absolute by node, so we
    // can use it to exercise the snapshot branch without a UNC mount.
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-unc-"));
  try {
    const realDbPath = path.join(tmp, "state.db");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const epoch = 1775993779.0;
    createHermesDb(realDbPath, [
      { id: "unc_session", model: "gpt-5.4-mini", started_at: epoch, ended_at: epoch + 60, input_tokens: 700, output_tokens: 100, message_count: 2 },
    ]);
    // Prefix so isUncPath() returns true while node's path layer still
    // resolves it to the same inode.
    const uncStyle = process.platform === "win32"
      ? "\\\\?\\" + realDbPath
      : "/" + realDbPath;
    const result = await parseHermesIncremental({ dbPath: uncStyle, cursors, queuePath });
    assert.equal(result.recordsProcessed, 1);
    assert.equal(result.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.ok(queued.some((b) => b.source === "hermes" && b.input_tokens === 700 && b.output_tokens === 100));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseHermesIncremental reads a database under TOKENTRACKER_HERMES_HOME override", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-env-override-"));
  const prev = process.env.TOKENTRACKER_HERMES_HOME;
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const dbPath = path.join(tmp, "state.db");
    const epoch = 1775993779.0;
    createHermesDb(dbPath, [
      { id: "envoverride_session", model: "gpt-5.4-mini", started_at: epoch, ended_at: epoch + 120, input_tokens: 800, output_tokens: 200, message_count: 2 },
    ]);

    process.env.TOKENTRACKER_HERMES_HOME = tmp;
    const hermesPath = resolveHermesPath();
    assert.equal(hermesPath, tmp);

    const result = await parseHermesIncremental({ hermesPath, cursors, queuePath });
    assert.equal(result.recordsProcessed, 1);
    assert.equal(result.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.ok(queued.some((b) => b.source === "hermes" && b.input_tokens === 800 && b.output_tokens === 200));
  } finally {
    if (prev === undefined) delete process.env.TOKENTRACKER_HERMES_HOME;
    else process.env.TOKENTRACKER_HERMES_HOME = prev;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseHermesIncremental returns zero for nonexistent database", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-"));
  try {
    const dbPath = path.join(tmp, "nonexistent.db");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    const result = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(result.recordsProcessed, 0);
    assert.equal(result.eventsAggregated, 0);
    assert.equal(result.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseHermesIncremental skips sessions with zero tokens", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-"));
  try {
    const dbPath = path.join(tmp, "state.db");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    createHermesDb(dbPath, [
      { id: "sess_empty", model: "gpt-5.4-mini", started_at: 1775993779.0, input_tokens: 0, output_tokens: 0, message_count: 1 },
    ]);

    const result = await parseHermesIncremental({ dbPath, cursors, queuePath });
    // The SQL WHERE clause already filters zero-token sessions, so 0 records returned
    assert.equal(result.recordsProcessed, 0);
    assert.equal(result.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseHermesIncremental tracks real-time token growth for active sessions (ended_at IS NULL)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-"));
  try {
    const dbPath = path.join(tmp, "state.db");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    const epoch1 = 1775993779.0; // 2026-04-12T11:36:19Z

    // Start with one completed session and one active (no ended_at)
    createHermesDb(dbPath, [
      { id: "sess_done", model: "gpt-5.4-mini", started_at: epoch1, ended_at: epoch1 + 120, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 200, message_count: 4 },
      { id: "sess_active", model: "claude-sonnet-4-6", started_at: epoch1 + 200, ended_at: null, input_tokens: 5000, output_tokens: 200, cache_read_tokens: 1000, message_count: 5 },
    ]);

    // First parse — both sessions processed
    const first = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(first.recordsProcessed, 2);
    assert.equal(first.eventsAggregated, 2);

    // Cursor should have snapshots for both sessions
    assert.ok(cursors.hermes.snapshots);
    assert.equal(cursors.hermes.snapshots["sess_active"].in, 5000);
    assert.equal(cursors.hermes.snapshots["sess_done"].in, 1000);

    // Cursor only advances past completed sessions
    assert.equal(cursors.hermes.lastCompletedStartedAt, epoch1);

    // Simulate Hermes updating the active session in real-time
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `UPDATE sessions SET input_tokens = 8000, output_tokens = 400, cache_read_tokens = 2000, message_count = 10 WHERE id = 'sess_active';`,
    ]);

    // Second parse — should pick up the delta for the active session
    const second = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(second.recordsProcessed, 2); // cursor-boundary completed session plus active session are re-read
    assert.equal(second.eventsAggregated, 1);

    // Verify the delta was computed correctly
    // queue.jsonl accumulates lines per sync; the last line for this model
    // holds the running total (first full + subsequent deltas).
    const queued2 = await readJsonLines(queuePath);
    const activeBuckets = queued2.filter((b) => b.source === "hermes" && b.model === "claude-sonnet-4-6");
    const activeBucket = activeBuckets[activeBuckets.length - 1];
    assert.ok(activeBucket);
    assert.equal(activeBucket.input_tokens, 8000);
    assert.equal(activeBucket.output_tokens, 400);
    assert.equal(activeBucket.cached_input_tokens, 2000);
    assert.equal(activeBucket.conversation_count, 10);

    // Snapshot should be updated
    assert.equal(cursors.hermes.snapshots["sess_active"].in, 8000);
    assert.equal(cursors.hermes.snapshots["sess_active"].out, 400);
    assert.equal(cursors.hermes.snapshots["sess_active"].message_count, 10);

    // Cursor still hasn't advanced past the active session
    assert.equal(cursors.hermes.lastCompletedStartedAt, epoch1);

    // Now end the active session
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `UPDATE sessions SET ended_at = ${epoch1 + 600}, input_tokens = 10000, output_tokens = 600, cache_read_tokens = 3000 WHERE id = 'sess_active';`,
    ]);

    const third = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(third.recordsProcessed, 2);
    assert.equal(third.eventsAggregated, 1);

    // Now cursor should advance past the ended session
    assert.equal(cursors.hermes.lastCompletedStartedAt, epoch1 + 200);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseHermesIncremental ingests final deltas for active sessions older than newer completed sessions", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-old-active-"));
  try {
    const dbPath = path.join(tmp, "state.db");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    const activeEpoch = 1775990000.0;
    const completedEpoch = activeEpoch + 7200;

    createHermesDb(dbPath, [
      { id: "sess_active_old", model: "gpt-5.4-mini", started_at: activeEpoch, ended_at: null, input_tokens: 100, output_tokens: 10, message_count: 2 },
      { id: "sess_done_newer", model: "claude-sonnet-4-6", started_at: completedEpoch, ended_at: completedEpoch + 120, input_tokens: 1000, output_tokens: 50, message_count: 4 },
    ]);

    const first = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(first.recordsProcessed, 2);
    assert.equal(first.eventsAggregated, 2);
    assert.equal(cursors.hermes.lastCompletedStartedAt, activeEpoch);
    assert.equal(cursors.hermes.snapshots["sess_active_old"].in, 100);

    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `UPDATE sessions SET ended_at = ${activeEpoch + 3600}, input_tokens = 150, output_tokens = 25, message_count = 3 WHERE id = 'sess_active_old';`,
    ]);

    const second = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(second.eventsAggregated, 1);
    assert.equal(cursors.hermes.lastCompletedStartedAt, completedEpoch);

    const queued = await readJsonLines(queuePath);
    assert.ok(queued.some((b) => b.source === "hermes" && b.model === "gpt-5.4-mini" && b.input_tokens === 50 && b.output_tokens === 15));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseHermesIncremental skips active session when delta is zero (unchanged)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-"));
  try {
    const dbPath = path.join(tmp, "state.db");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    const epoch1 = 1775993779.0;
    createHermesDb(dbPath, [
      { id: "sess_active", model: "gpt-5.4-mini", started_at: epoch1, ended_at: null, input_tokens: 5000, output_tokens: 200, message_count: 5 },
    ]);

    // First parse
    const first = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(first.eventsAggregated, 1);

    // Second parse without any changes — should be no-op
    const second = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseHermesIncremental backward compat: old cursor without snapshots", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-hermes-"));
  try {
    const dbPath = path.join(tmp, "state.db");
    const queuePath = path.join(tmp, "queue.jsonl");
    // Old-style cursor with lastStartedAt but no snapshots
    const cursors = { version: 1, hermes: { lastStartedAt: 0, updatedAt: "2026-04-12T00:00:00Z" } };

    const epoch1 = 1775993779.0;
    createHermesDb(dbPath, [
      { id: "sess_001", model: "gpt-5.4-mini", started_at: epoch1, ended_at: epoch1 + 120, input_tokens: 1000, output_tokens: 500, message_count: 4 },
    ]);

    const result = await parseHermesIncremental({ dbPath, cursors, queuePath });
    assert.equal(result.eventsAggregated, 1);
    // Should have created snapshots
    assert.ok(cursors.hermes.snapshots);
    assert.equal(cursors.hermes.snapshots["sess_001"].in, 1000);
    // New cursor field
    assert.equal(cursors.hermes.lastCompletedStartedAt, epoch1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ── GitHub Copilot OTEL parser tests ──

function writeCopilotOtelFile(filePath, spans) {
  const lines = spans.map((s) => JSON.stringify(s));
  require("node:fs").writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
}

// Shared chat usage attributes. CLI Span and Chat-extension LogRecord differ on
// envelope shape and on two key spellings (cache_write vs cache_creation,
// reasoning.output_tokens vs reasoning_tokens) — `useShortKeys` toggles those.
function makeCopilotChatAttrs({
  inputTokens,
  outputTokens,
  cacheRead,
  cacheCreation,
  reasoning,
  model,
  responseId,
  useShortKeys,
}) {
  const attrs = {
    "gen_ai.operation.name": "chat",
    "gen_ai.request.model": model,
    "gen_ai.response.model": model,
    "gen_ai.usage.input_tokens": inputTokens,
    "gen_ai.usage.output_tokens": outputTokens,
    "gen_ai.usage.cache_read.input_tokens": cacheRead,
  };
  if (responseId) attrs["gen_ai.response.id"] = responseId;
  if (useShortKeys) {
    attrs["gen_ai.usage.cache_creation.input_tokens"] = cacheCreation;
    attrs["gen_ai.usage.reasoning_tokens"] = reasoning;
  } else {
    attrs["gen_ai.usage.cache_write.input_tokens"] = cacheCreation;
    attrs["gen_ai.usage.reasoning.output_tokens"] = reasoning;
  }
  return attrs;
}

test("resolveCopilotOtelPaths discovers both Copilot default locations", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-paths-"));
  try {
    const cliDir = path.join(tmp, ".copilot", "otel");
    const chatDir = path.join(tmp, ".copilot-otel");
    const explicitPath = path.join(tmp, "custom", "copilot.jsonl");
    await fs.mkdir(cliDir, { recursive: true });
    await fs.mkdir(chatDir, { recursive: true });
    await fs.mkdir(path.dirname(explicitPath), { recursive: true });
    await fs.writeFile(path.join(cliDir, "cli.jsonl"), "", "utf8");
    await fs.writeFile(path.join(chatDir, "copilot.jsonl"), "", "utf8");
    await fs.writeFile(path.join(cliDir, "ignored.txt"), "", "utf8");
    await fs.writeFile(explicitPath, "", "utf8");

    assert.deepEqual(
      resolveCopilotOtelPaths({
        HOME: tmp,
        COPILOT_OTEL_FILE_EXPORTER_PATH: explicitPath,
      }),
      [
        path.join(tmp, ".copilot", "otel", "cli.jsonl"),
        path.join(tmp, ".copilot-otel", "copilot.jsonl"),
        explicitPath,
      ].sort(),
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

function makeCopilotChatSpan({
  traceId = "trace-a",
  spanId = "span-1",
  endSeconds = 1775934260,
  inputTokens = 1000,
  outputTokens = 200,
  cacheRead = 100,
  cacheWrite = 0,
  reasoning = 0,
  model = "claude-sonnet-4",
} = {}) {
  return {
    type: "span",
    traceId,
    spanId,
    name: `chat ${model}`,
    startTime: [endSeconds - 4, 0],
    endTime: [endSeconds, 0],
    attributes: makeCopilotChatAttrs({
      inputTokens,
      outputTokens,
      cacheRead,
      cacheCreation: cacheWrite,
      reasoning,
      model,
      useShortKeys: false,
    }),
  };
}

test("parseCopilotIncremental aggregates chat spans and subtracts cache from input", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel-1.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    writeCopilotOtelFile(otelPath, [
      makeCopilotChatSpan({ traceId: "t1", spanId: "s1", inputTokens: 1000, outputTokens: 200, cacheRead: 100 }),
      // Non-chat span — should be ignored
      { type: "span", traceId: "t2", spanId: "s2", name: "tool execute", attributes: { "gen_ai.operation.name": "tool" } },
    ]);

    const result = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(result.eventsAggregated, 1);
    assert.ok(result.bucketsQueued >= 1);

    const queued = await readJsonLines(queuePath);
    const copilotBuckets = queued.filter((b) => b.source === "copilot");
    assert.equal(copilotBuckets.length, 1);
    const b = copilotBuckets[0];
    // OTEL input = 1000 includes cache_read 100 → input 900 + cached 100
    assert.equal(b.input_tokens, 900);
    assert.equal(b.output_tokens, 200);
    assert.equal(b.cached_input_tokens, 100);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental normalizes CLI cache writes, reasoning, and dotted models", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel-cli.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    writeCopilotOtelFile(otelPath, [
      makeCopilotChatSpan({
        traceId: "t-cli-semantics",
        spanId: "s-cli-semantics",
        inputTokens: 125,
        outputTokens: 7,
        cacheRead: 20,
        cacheWrite: 100,
        reasoning: 3,
        model: "claude-opus-4.8",
      }),
    ]);

    const result = await parseCopilotIncremental({
      otelPaths: [otelPath],
      cursors: {},
      queuePath,
    });
    assert.equal(result.eventsAggregated, 1);
    const [row] = (await readJsonLines(queuePath)).filter(
      (entry) => entry.source === "copilot",
    );
    assert.equal(row.model, "claude-opus-4-8");
    assert.equal(row.input_tokens, 5);
    assert.equal(row.cached_input_tokens, 20);
    assert.equal(row.cache_creation_input_tokens, 100);
    assert.equal(row.output_tokens, 4);
    assert.equal(row.reasoning_output_tokens, 3);
    assert.equal(row.total_tokens, 132);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental clamps reasoning to inclusive output tokens", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel-reasoning-clamp.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    writeCopilotOtelFile(otelPath, [
      makeCopilotChatSpan({
        traceId: "t-reasoning-clamp",
        spanId: "s-reasoning-clamp",
        inputTokens: 100,
        outputTokens: 5,
        cacheRead: 10,
        cacheWrite: 20,
        reasoning: 8,
      }),
    ]);

    await parseCopilotIncremental({ otelPaths: [otelPath], cursors: {}, queuePath });
    const [row] = (await readJsonLines(queuePath)).filter(
      (entry) => entry.source === "copilot",
    );
    assert.equal(row.input_tokens, 70);
    assert.equal(row.cached_input_tokens, 10);
    assert.equal(row.cache_creation_input_tokens, 20);
    assert.equal(row.output_tokens, 0);
    assert.equal(row.reasoning_output_tokens, 5);
    assert.equal(row.total_tokens, 105);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental dedups by traceId:spanId across runs", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    writeCopilotOtelFile(otelPath, [
      makeCopilotChatSpan({ traceId: "t1", spanId: "s1" }),
    ]);

    await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    // Re-parse same file — offset should skip already-seen content
    const second = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(second.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental re-reads from start when file is rotated (inode change)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    writeCopilotOtelFile(otelPath, [makeCopilotChatSpan({ traceId: "t1", spanId: "s1" })]);
    const first = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(first.eventsAggregated, 1);

    // Rotate by writing a fresh file and renaming it over the original. A plain
    // unlink+recreate can reuse the freed inode on Linux tmpfs, which wouldn't
    // exercise rotation at all; rename guarantees a new inode on every filesystem.
    const rotatedPath = otelPath + ".rotated";
    writeCopilotOtelFile(rotatedPath, [
      makeCopilotChatSpan({ traceId: "t2", spanId: "s2", inputTokens: 5000 }),
      makeCopilotChatSpan({ traceId: "t3", spanId: "s3", inputTokens: 5000 }),
    ]);
    require("node:fs").renameSync(rotatedPath, otelPath);

    const second = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    // Both new spans should be picked up despite the file being the "same" path
    assert.equal(second.eventsAggregated, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental counts a record that was half-written at the last sync", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-partial-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const record = (id) => JSON.stringify(makeCopilotChatSpan({ traceId: id, spanId: id }));
    const sync = async () =>
      (await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath })).eventsAggregated;

    await fs.writeFile(otelPath, record("a") + "\n" + record("b").slice(0, 60));
    assert.equal(await sync(), 1);
    await fs.appendFile(otelPath, record("b").slice(60) + "\n");
    assert.equal(await sync(), 1);
    assert.equal(cursors.copilot.fileOffsets[otelPath].size, (await fs.stat(otelPath)).size);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCodebuddyIncremental counts a record that was half-written at the last sync", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-partial-"));
  try {
    const sessionPath = path.join(tmp, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = {};
    const record = (id) => JSON.stringify({
      id,
      sessionId: "session",
      timestamp: 1778641563000,
      providerData: { messageId: id, model: "hy3", rawUsage: { prompt_tokens: 1000, completion_tokens: id.length } },
    });
    const sync = async () =>
      (await parseCodebuddyIncremental({ projectFiles: [sessionPath], cursors, queuePath, defaultModel: "hy3" }))
        .eventsAggregated;

    await fs.writeFile(sessionPath, record("a") + "\n" + record("bb").slice(0, 60));
    assert.equal(await sync(), 1);
    await fs.appendFile(sessionPath, record("bb").slice(60) + "\n");
    assert.equal(await sync(), 1);
    assert.equal(cursors.codebuddy.fileOffsets[sessionPath].size, (await fs.stat(sessionPath)).size);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// Chat extension `file` exporter writes OTEL JS SDK LogRecord-shaped entries
// (no top-level `type:"span"`, no traceId/spanId, uses `hrTime`).
function makeCopilotChatLogRecord({
  responseId = "resp-1",
  hrSeconds = 1778641563,
  inputTokens = 1000,
  outputTokens = 200,
  cacheRead = 100,
  cacheCreation = 0,
  reasoning = 0,
  model = "gpt-4o-mini-2024-07-18",
} = {}) {
  return {
    hrTime: [hrSeconds, 0],
    hrTimeObserved: [hrSeconds, 0],
    resource: { _rawAttributes: [["service.name", "copilot-chat"]] },
    instrumentationScope: { name: "copilot-chat", version: "0.47.1" },
    attributes: {
      "event.name": "gen_ai.client.inference.operation.details",
      ...makeCopilotChatAttrs({
        inputTokens,
        outputTokens,
        cacheRead,
        cacheCreation,
        reasoning,
        model,
        responseId,
        useShortKeys: true,
      }),
    },
    _body: `GenAI inference: ${model}`,
  };
}

test("parseCopilotIncremental handles Chat extension LogRecord shape (hrTime + response.id dedup)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-"));
  try {
    const otelPath = path.join(tmp, "vscode-chat.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    writeCopilotOtelFile(otelPath, [
      makeCopilotChatLogRecord({
        responseId: "r1",
        inputTokens: 1617,
        outputTokens: 6,
        cacheRead: 0,
      }),
      // Tool-call span (has spanContext, no gen_ai.operation.name=chat) — must be skipped
      {
        hrTime: [1778641572, 0],
        spanContext: { traceId: "t-tool", spanId: "s-tool" },
        attributes: { "event.name": "copilot_chat.tool.call", "gen_ai.tool.name": "manage_todo_list" },
      },
      // Metric record — must be skipped
      { resource: {}, scopeMetrics: [] },
    ]);

    const result = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(result.eventsAggregated, 1, "only the chat log record should aggregate");

    const queued = await readJsonLines(queuePath);
    const buckets = queued.filter((b) => b.source === "copilot");
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].input_tokens, 1617);
    assert.equal(buckets[0].output_tokens, 6);
    assert.equal(buckets[0].total_tokens, 1623);
    assert.equal(buckets[0].model, "gpt-4o-mini-2024-07-18");

    // Idempotent re-read: same file → 0 new events
    const second = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(second.eventsAggregated, 0, "re-parse should not re-count");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental does not merge Chat records that share spanContext", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-shared-context-"));
  try {
    const otelPath = path.join(tmp, "vscode-chat.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const first = makeCopilotChatLogRecord({
      responseId: "shared-context-r1",
      inputTokens: 500,
      outputTokens: 50,
      cacheRead: 0,
    });
    const second = makeCopilotChatLogRecord({
      responseId: "shared-context-r2",
      inputTokens: 800,
      outputTokens: 90,
      cacheRead: 0,
    });
    first.spanContext = { traceId: "shared-trace", spanId: "shared-span" };
    second.spanContext = { traceId: "shared-trace", spanId: "shared-span" };
    writeCopilotOtelFile(otelPath, [first, second]);

    const result = await parseCopilotIncremental({
      otelPaths: [otelPath],
      cursors: {},
      queuePath,
    });
    assert.equal(result.eventsAggregated, 2);

    const buckets = (await readJsonLines(queuePath)).filter(
      (entry) => entry.source === "copilot",
    );
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].input_tokens, 1300);
    assert.equal(buckets[0].output_tokens, 140);
    assert.equal(buckets[0].conversation_count, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental repairs v2 Chat deduplication before upgrading the cursor", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-v2-migration-"));
  try {
    const otelPath = path.join(tmp, "vscode-chat.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const first = makeCopilotChatLogRecord({
      responseId: "v2-shared-r1",
      inputTokens: 500,
      outputTokens: 50,
      cacheRead: 0,
    });
    const second = makeCopilotChatLogRecord({
      responseId: "v2-shared-r2",
      inputTokens: 800,
      outputTokens: 90,
      cacheRead: 0,
    });
    first.spanContext = { traceId: "v2-shared-trace", spanId: "v2-shared-span" };
    second.spanContext = { traceId: "v2-shared-trace", spanId: "v2-shared-span" };
    writeCopilotOtelFile(otelPath, [first, second]);
    const stat = fssync.statSync(otelPath);
    const model = "gpt-4o-mini-2024-07-18";
    const hourStart = "2026-05-13T03:00:00.000Z";
    const oldTotals = {
      input_tokens: 500,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 50,
      reasoning_output_tokens: 0,
      total_tokens: 550,
      billable_total_tokens: 550,
      conversation_count: 1,
    };
    const cursors = {
      copilot: {
        version: 2,
        seenIds: ["v2-shared-trace:v2-shared-span"],
        fileOffsets: {
          [otelPath]: { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino },
        },
      },
      hourly: {
        version: 3,
        buckets: {
          [bucketKey("copilot", model, hourStart)]: {
            totals: oldTotals,
            queuedKey: null,
          },
        },
        groupQueued: {},
      },
    };

    const result = await parseCopilotIncremental({
      otelPaths: [otelPath],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 0, "the historical prefix is repaired during migration");
    assert.equal(cursors.copilot.version, 3);

    const [bucket] = (await readJsonLines(queuePath)).filter(
      (entry) => entry.source === "copilot",
    );
    assert.equal(bucket.input_tokens, 1300);
    assert.equal(bucket.output_tokens, 140);
    assert.equal(bucket.total_tokens, 1440);
    assert.equal(bucket.conversation_count, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental migrates v2 when a recovered request creates a new bucket", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-v2-new-bucket-"));
  try {
    const otelPath = path.join(tmp, "vscode-chat.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const first = makeCopilotChatLogRecord({
      responseId: "v2-new-bucket-r1",
      model: "gpt-4o-mini-2024-07-18",
      inputTokens: 500,
      outputTokens: 50,
      cacheRead: 0,
    });
    const recovered = makeCopilotChatLogRecord({
      responseId: "v2-new-bucket-r2",
      model: "gpt-5.6-luna",
      inputTokens: 800,
      outputTokens: 90,
      cacheRead: 0,
    });
    // v2 collapsed these two Chat LogRecords into the first request because
    // they share a spanContext. v3 must recover the second model's bucket.
    first.spanContext = { traceId: "v2-new-bucket-trace", spanId: "v2-new-bucket-span" };
    recovered.spanContext = { traceId: "v2-new-bucket-trace", spanId: "v2-new-bucket-span" };
    writeCopilotOtelFile(otelPath, [first, recovered]);
    const stat = fssync.statSync(otelPath);
    const firstModel = "gpt-4o-mini-2024-07-18";
    const recoveredModel = "gpt-5.6-luna";
    const hourStart = "2026-05-13T03:00:00.000Z";
    const cursors = {
      copilot: {
        version: 2,
        seenIds: ["v2-new-bucket-trace:v2-new-bucket-span"],
        fileOffsets: {
          [otelPath]: { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino },
        },
      },
      hourly: {
        version: 3,
        buckets: {
          [bucketKey("copilot", firstModel, hourStart)]: {
            totals: {
              input_tokens: 500,
              cached_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 50,
              reasoning_output_tokens: 0,
              total_tokens: 550,
              billable_total_tokens: 550,
              conversation_count: 1,
            },
            queuedKey: null,
          },
        },
        groupQueued: {},
      },
    };

    const result = await parseCopilotIncremental({
      otelPaths: [otelPath],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 0, "migration should process the historical prefix");
    assert.equal(cursors.copilot.version, 3, "migration should advance the cursor");

    const recoveredBucket = cursors.hourly.buckets[
      bucketKey("copilot", recoveredModel, hourStart)
    ];
    assert.equal(recoveredBucket.totals.input_tokens, 800);
    assert.equal(recoveredBucket.totals.output_tokens, 90);
    assert.equal(recoveredBucket.totals.total_tokens, 890);
    assert.equal(recoveredBucket.totals.conversation_count, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental prunes deleted v2 files before processing new files", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-v2-deleted-file-"));
  try {
    const oldPath = path.join(tmp, "copilot-otel-old.jsonl");
    const newPath = path.join(tmp, "copilot-otel-new.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const oldRecord = makeCopilotChatLogRecord({
      responseId: "v2-deleted-old",
      inputTokens: 400,
      outputTokens: 40,
      cacheRead: 0,
    });
    oldRecord.spanContext = { traceId: "v2-deleted-trace", spanId: "v2-deleted-span" };
    writeCopilotOtelFile(oldPath, [oldRecord]);
    const oldStat = fssync.statSync(oldPath);

    writeCopilotOtelFile(newPath, [
      makeCopilotChatLogRecord({
        responseId: "v2-new-file",
        model: "gpt-5.6-luna",
        inputTokens: 700,
        outputTokens: 80,
        cacheRead: 0,
      }),
    ]);
    await fs.rm(oldPath);

    const cursors = {
      copilot: {
        version: 2,
        seenIds: ["v2-deleted-trace:v2-deleted-span"],
        fileOffsets: {
          [oldPath]: { size: oldStat.size, mtimeMs: oldStat.mtimeMs, ino: oldStat.ino },
        },
      },
    };
    const result = await parseCopilotIncremental({
      otelPaths: [newPath],
      cursors,
      queuePath,
    });

    assert.equal(result.eventsAggregated, 1, "the newly discovered file should be processed");
    assert.equal(cursors.copilot.version, 3, "migration should advance past the deleted file");
    assert.equal(cursors.copilot.fileOffsets[oldPath], undefined);
    assert.equal(cursors.copilot.fileOffsets[newPath].size, fssync.statSync(newPath).size);

    const [bucket] = (await readJsonLines(queuePath)).filter(
      (entry) => entry.source === "copilot",
    );
    assert.equal(bucket.model, "gpt-5.6-luna");
    assert.equal(bucket.input_tokens, 700);
    assert.equal(bucket.output_tokens, 80);
    assert.equal(bucket.total_tokens, 780);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental reads short cache_creation + reasoning_tokens keys (Chat extension)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-"));
  try {
    const otelPath = path.join(tmp, "vscode-chat.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    writeCopilotOtelFile(otelPath, [
      makeCopilotChatLogRecord({
        responseId: "r-cache",
        inputTokens: 5000,
        outputTokens: 300,
        cacheRead: 1500,
        cacheCreation: 800,
        reasoning: 250,
        model: "claude-sonnet-4-6",
      }),
    ]);

    await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    const queued = await readJsonLines(queuePath);
    const b = queued.find((r) => r.source === "copilot");
    assert.ok(b, "copilot bucket present");
    // input(5000) - cache_read(1500) = 3500
    assert.equal(b.input_tokens, 3500);
    assert.equal(b.cached_input_tokens, 1500);
    assert.equal(b.cache_creation_input_tokens, 800);
    assert.equal(b.output_tokens, 50);
    assert.equal(b.reasoning_output_tokens, 250);
    assert.equal(b.total_tokens, 3500 + 1500 + 800 + 50 + 250);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental reads flat cached/reasoning usage keys from Copilot OTEL", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-"));
  try {
    const otelPath = path.join(tmp, "vscode-chat.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    const record = makeCopilotChatLogRecord({
      responseId: "r-flat-usage",
      inputTokens: 1_588_603,
      outputTokens: 15_768,
      cacheRead: 0,
      reasoning: 0,
      model: "claude-sonnet-4-6",
    });
    delete record.attributes["gen_ai.usage.cache_read.input_tokens"];
    delete record.attributes["gen_ai.usage.cache_creation.input_tokens"];
    delete record.attributes["gen_ai.usage.reasoning_tokens"];
    record.attributes["gen_ai.usage.cache_read_input_tokens"] = 1_517_440;
    record.attributes["gen_ai.usage.reasoning_output_tokens"] = 9_301;

    writeCopilotOtelFile(otelPath, [record]);

    await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    const queued = await readJsonLines(queuePath);
    const b = queued.find((r) => r.source === "copilot");
    assert.ok(b, "copilot bucket present");
    assert.equal(b.input_tokens, 71_163);
    assert.equal(b.cached_input_tokens, 1_517_440);
    assert.equal(b.output_tokens, 6_467);
    assert.equal(b.reasoning_output_tokens, 9_301);
    assert.equal(b.total_tokens, 1_604_371);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental migration: v1 cursor with empty seenIds + non-empty fileOffsets re-reads file", async () => {
  // Repro of the real bug: a user on v0.13.0 enabled Chat-extension OTEL output,
  // pre-v2 parser silently rejected the LogRecord shape and pushed the cursor
  // offset to EOF without recording any seenIds. Without migration, the
  // post-upgrade parser would skip the file forever.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-mig-"));
  try {
    const otelPath = path.join(tmp, "vscode-chat.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    writeCopilotOtelFile(otelPath, [
      makeCopilotChatLogRecord({ responseId: "r-1", inputTokens: 500, outputTokens: 50, cacheRead: 0 }),
      makeCopilotChatLogRecord({ responseId: "r-2", inputTokens: 800, outputTokens: 90, cacheRead: 0 }),
    ]);
    const fileSize = require("node:fs").statSync(otelPath).size;
    const fileIno = require("node:fs").statSync(otelPath).ino;
    // Simulated v1 cursor state — offset already at EOF, seenIds empty
    const cursors = {
      copilot: {
        // no `version` field → treated as v1
        seenIds: [],
        fileOffsets: { [otelPath]: { size: fileSize, mtimeMs: Date.now(), ino: fileIno } },
        updatedAt: new Date().toISOString(),
      },
    };

    const result = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(result.eventsAggregated, 2, "migration should re-read both records");
    assert.equal(cursors.copilot.version, 3, "version should be bumped");

    const queued = await readJsonLines(queuePath);
    const b = queued.find((r) => r.source === "copilot");
    assert.equal(b.input_tokens, 1300);
    assert.equal(b.output_tokens, 140);
    assert.equal(b.conversation_count, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental migration: preserves CLI fileOffsets (no re-read of CLI files)", async () => {
  // Type-B upgrade path: existing CLI OTEL user. v1 already counted their spans
  // and pushed offset to EOF. v2 migration must NOT re-read this file — even
  // with non-empty seenIds the parser would correctly dedupe, but a heavy user
  // with >10k spans had earlier dedup keys evicted by the seenIds cap, so a
  // re-read would re-count those evicted spans. Skip re-reading entirely.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-mig-b-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    writeCopilotOtelFile(otelPath, [
      makeCopilotChatSpan({ traceId: "t-cli", spanId: "s-cli", inputTokens: 2000, outputTokens: 100 }),
    ]);
    const fileSize = require("node:fs").statSync(otelPath).size;
    const fileIno = require("node:fs").statSync(otelPath).ino;
    const cursors = {
      copilot: {
        seenIds: ["t-cli:s-cli"],
        fileOffsets: { [otelPath]: { size: fileSize, mtimeMs: Date.now(), ino: fileIno } },
        updatedAt: new Date().toISOString(),
      },
    };

    const result = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(result.eventsAggregated, 0, "must not re-read CLI file with intact offset");
    assert.equal(
      result.recordsProcessed,
      0,
      "CLI file should be skipped entirely (offset === size after migration)",
    );
    assert.equal(cursors.copilot.version, 3);
    // Offset preserved (within tolerance for fresh stat) — confirms no full re-read happened
    assert.equal(
      cursors.copilot.fileOffsets[otelPath].size,
      fileSize,
      "CLI fileOffset size must remain at EOF",
    );
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.filter((r) => r.source === "copilot").length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental migration: CLI file with metric record at head is NOT mistaken for v1-skipped", async () => {
  // Codex review reproduced: real OTEL files can lead with a metric blob (no
  // `type:"span"`) followed by CLI spans. The migration must scan past the
  // metric header to find the spans, otherwise it resets the offset and
  // re-counts every span beyond the seenIds cap.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-mix-head-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const fsNode = require("node:fs");
    const lines = [
      // OTEL metric record — v1 rejects but doesn't stop reading
      JSON.stringify({ resource: {}, scopeMetrics: [] }),
    ];
    for (let i = 0; i < 50; i++) {
      lines.push(
        JSON.stringify(
          makeCopilotChatSpan({
            traceId: `t-${i}`,
            spanId: `s-${i}`,
            inputTokens: 100,
            outputTokens: 10,
          }),
        ),
      );
    }
    fsNode.writeFileSync(otelPath, lines.join("\n") + "\n", "utf8");
    const stat = fsNode.statSync(otelPath);
    // Heavy user: only the last two dedup keys survive the seenIds cap
    const cursors = {
      copilot: {
        seenIds: ["t-48:s-48", "t-49:s-49"],
        fileOffsets: {
          [otelPath]: { size: stat.size, mtimeMs: Date.now(), ino: stat.ino },
        },
        updatedAt: new Date().toISOString(),
      },
    };

    const result = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(
      result.eventsAggregated,
      0,
      "metric-headed CLI file must keep its offset; otherwise 48 evicted spans double-count",
    );
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.filter((r) => r.source === "copilot").length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental migration: CLI file with name-only chat spans (no gen_ai.operation.name) preserves offset", async () => {
  // Codex review: v1's isCopilotChatSpan recognized CLI spans via EITHER
  // attributes["gen_ai.operation.name"] === "chat" OR name.startsWith("chat ").
  // The migration helper must mirror both; otherwise older CLI traces that
  // only carry the legacy name-prefix shape look like "v1 skipped" -> reset ->
  // re-read → double-count for users beyond the seenIds cap.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-name-only-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const fsNode = require("node:fs");
    const lines = [];
    for (let i = 0; i < 50; i++) {
      // Span shape with `name:"chat ..."` but NO gen_ai.operation.name attribute
      lines.push(
        JSON.stringify({
          type: "span",
          traceId: `t-${i}`,
          spanId: `s-${i}`,
          name: "chat gpt-4o",
          startTime: [1700000000 + i, 0],
          endTime: [1700000000 + i, 100000000],
          attributes: {
            "gen_ai.response.model": "gpt-4o",
            "gen_ai.usage.input_tokens": 100,
            "gen_ai.usage.output_tokens": 10,
          },
        }),
      );
    }
    fsNode.writeFileSync(otelPath, lines.join("\n") + "\n", "utf8");
    const stat = fsNode.statSync(otelPath);
    const cursors = {
      copilot: {
        seenIds: ["t-48:s-48", "t-49:s-49"],
        fileOffsets: {
          [otelPath]: { size: stat.size, mtimeMs: Date.now(), ino: stat.ino },
        },
        updatedAt: new Date().toISOString(),
      },
    };

    const result = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(
      result.eventsAggregated,
      0,
      "v1 recognized name-prefix chat spans — migration must too, otherwise 48 spans double-count",
    );
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.filter((r) => r.source === "copilot").length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental migration: heavy CLI user (>10k spans, seenIds capped) is NOT re-read", async () => {
  // Regression for the data-accuracy risk flagged in review: when a CLI user has
  // historical spans beyond the 10k seenIds cap, naive offset reset would
  // re-read records whose dedup keys were already evicted, double-counting them.
  // The peek-based migration must keep the CLI file offset intact.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-heavy-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const records = [];
    for (let i = 0; i < 50; i++) {
      records.push(
        makeCopilotChatSpan({ traceId: `t-${i}`, spanId: `s-${i}`, inputTokens: 100, outputTokens: 10 }),
      );
    }
    writeCopilotOtelFile(otelPath, records);
    const fileSize = require("node:fs").statSync(otelPath).size;
    const fileIno = require("node:fs").statSync(otelPath).ino;
    // Simulate the capped state: seenIds only retains the LAST few (evicted earlier ones)
    const cursors = {
      copilot: {
        seenIds: ["t-48:s-48", "t-49:s-49"],
        fileOffsets: { [otelPath]: { size: fileSize, mtimeMs: Date.now(), ino: fileIno } },
        updatedAt: new Date().toISOString(),
      },
    };

    const result = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(result.eventsAggregated, 0, "evicted-but-uncounted spans must not resurrect on migration");
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.filter((r) => r.source === "copilot").length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental migration: mixed CLI + Chat-extension files resets only the Chat-extension one", async () => {
  // The migration must distinguish per-file: CLI keeps offset, Chat-extension resets.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-mig-mix-"));
  try {
    const cliPath = path.join(tmp, "copilot-otel.jsonl");
    const idePath = path.join(tmp, "vscode-chat.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    writeCopilotOtelFile(cliPath, [
      makeCopilotChatSpan({ traceId: "t-old", spanId: "s-old", inputTokens: 1000, outputTokens: 50 }),
    ]);
    writeCopilotOtelFile(idePath, [
      makeCopilotChatLogRecord({
        responseId: "r-skipped",
        inputTokens: 700,
        outputTokens: 30,
        cacheRead: 0,
      }),
    ]);
    const cliSize = require("node:fs").statSync(cliPath).size;
    const cliIno = require("node:fs").statSync(cliPath).ino;
    const ideSize = require("node:fs").statSync(idePath).size;
    const ideIno = require("node:fs").statSync(idePath).ino;
    // v1 state: CLI was counted (seenIds non-empty), Chat-extension was rejected
    // but offset still advanced to EOF
    const cursors = {
      copilot: {
        seenIds: ["t-old:s-old"],
        fileOffsets: {
          [cliPath]: { size: cliSize, mtimeMs: Date.now(), ino: cliIno },
          [idePath]: { size: ideSize, mtimeMs: Date.now(), ino: ideIno },
        },
        updatedAt: new Date().toISOString(),
      },
    };

    const result = await parseCopilotIncremental({
      otelPaths: [cliPath, idePath],
      cursors,
      queuePath,
    });
    // Only the Chat-extension record should surface; the CLI offset is preserved.
    assert.equal(result.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    const buckets = queued.filter((b) => b.source === "copilot");
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].input_tokens, 700);
    assert.equal(buckets[0].output_tokens, 30);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental migration: same file mixed CLI + Chat-extension replays only skipped Chat records", async () => {
  // Some OTEL exporters can append different record envelopes to one file. If a
  // file contains both v1-counted CLI spans and v1-skipped Chat LogRecords, the
  // migration must re-read the file but skip the old CLI lines, even if those
  // CLI spans have no usable dedup key.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-mig-same-file-"));
  try {
    const otelPath = path.join(tmp, "copilot-otel.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    writeCopilotOtelFile(otelPath, [
      makeCopilotChatSpan({
        traceId: undefined,
        spanId: undefined,
        inputTokens: 1000,
        outputTokens: 50,
      }),
      makeCopilotChatLogRecord({
        responseId: "r-same-file-skipped",
        inputTokens: 700,
        outputTokens: 30,
        cacheRead: 0,
      }),
    ]);
    const stat = require("node:fs").statSync(otelPath);
    const cursors = {
      copilot: {
        seenIds: [],
        fileOffsets: {
          [otelPath]: { size: stat.size, mtimeMs: Date.now(), ino: stat.ino },
        },
        updatedAt: new Date().toISOString(),
      },
    };

    const result = await parseCopilotIncremental({ otelPaths: [otelPath], cursors, queuePath });
    assert.equal(result.eventsAggregated, 1, "only the v1-skipped Chat LogRecord should be replayed");

    const queued = await readJsonLines(queuePath);
    const buckets = queued.filter((b) => b.source === "copilot");
    assert.equal(buckets.length, 1);
    assert.equal(buckets[0].input_tokens, 700);
    assert.equal(buckets[0].output_tokens, 30);
    assert.equal(buckets[0].conversation_count, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental aggregates mixed CLI Span + Chat extension LogRecord", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-"));
  try {
    const cliPath = path.join(tmp, "copilot-otel.jsonl");
    const idePath = path.join(tmp, "vscode-chat.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    writeCopilotOtelFile(cliPath, [
      makeCopilotChatSpan({
        traceId: "t-cli",
        spanId: "s-cli",
        endSeconds: 1778641000,
        inputTokens: 2000,
        outputTokens: 100,
        cacheRead: 200,
        model: "gpt-4o-mini-2024-07-18",
      }),
    ]);
    writeCopilotOtelFile(idePath, [
      makeCopilotChatLogRecord({
        responseId: "r-ide",
        hrSeconds: 1778641100,
        inputTokens: 3000,
        outputTokens: 150,
        cacheRead: 0,
        model: "gpt-4o-mini-2024-07-18",
      }),
    ]);

    const result = await parseCopilotIncremental({
      otelPaths: [cliPath, idePath],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 2);

    const queued = await readJsonLines(queuePath);
    const buckets = queued.filter((b) => b.source === "copilot");
    // Both records fall in the same 30-min UTC bucket and share the same model
    const merged = buckets.reduce(
      (acc, b) => ({
        input: acc.input + b.input_tokens,
        output: acc.output + b.output_tokens,
        cached: acc.cached + b.cached_input_tokens,
        total: acc.total + b.total_tokens,
      }),
      { input: 0, output: 0, cached: 0, total: 0 },
    );
    // CLI: 2000-200=1800 input, 100 output, 200 cached. IDE: 3000 input, 150 output, 0 cached.
    assert.equal(merged.input, 1800 + 3000);
    assert.equal(merged.output, 100 + 150);
    assert.equal(merged.cached, 200);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCopilotIncremental returns zero when no OTEL files exist", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-copilot-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    // env.HOME → tmp so resolver doesn't pick up the real user's ~/.copilot/otel
    const result = await parseCopilotIncremental({
      otelPaths: [],
      cursors,
      queuePath,
      env: { HOME: tmp },
    });
    assert.equal(result.recordsProcessed, 0);
    assert.equal(result.eventsAggregated, 0);
    assert.equal(result.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKimiIncremental reads StatusUpdate events from wire.jsonl", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-"));
  try {
    const sessionDir = path.join(tmp, "sessions", "ws1", "sess1");
    await fs.mkdir(sessionDir, { recursive: true });

    const lines = [
      JSON.stringify({ type: "metadata", protocol_version: "1.5" }),
      JSON.stringify({
        timestamp: 1775833108.22,
        message: {
          type: "StatusUpdate",
          payload: {
            message_id: "chatcmpl-TEST1",
            token_usage: { input_other: 14218, output: 123, input_cache_read: 6144, input_cache_creation: 0 },
          },
        },
      }),
      // duplicate message_id — must be ignored
      JSON.stringify({
        timestamp: 1775833109.0,
        message: {
          type: "StatusUpdate",
          payload: {
            message_id: "chatcmpl-TEST1",
            token_usage: { input_other: 14218, output: 123, input_cache_read: 6144, input_cache_creation: 0 },
          },
        },
      }),
      JSON.stringify({
        timestamp: 1775833119.41,
        message: {
          type: "StatusUpdate",
          payload: {
            message_id: "chatcmpl-TEST2",
            token_usage: { input_other: 553, output: 357, input_cache_read: 20224, input_cache_creation: 0 },
          },
        },
      }),
    ].join("\n");

    const wireFile = path.join(sessionDir, "wire.jsonl");
    await fs.writeFile(wireFile, lines);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseKimiIncremental({ wireFiles: [wireFile], cursors, queuePath });

    assert.equal(result.eventsAggregated, 2);        // dedup removed the duplicate TEST1
    assert.equal(result.recordsProcessed, 2);        // duplicate is skipped before counting
    assert.ok(result.bucketsQueued > 0);

    // Cursor state persisted
    assert.ok(Array.isArray(cursors.kimi?.seenIds));
    assert.equal(cursors.kimi.seenIds.length, 2);
    assert.ok(cursors.kimi.seenIds.includes("chatcmpl-TEST1"));
    assert.ok(cursors.kimi.seenIds.includes("chatcmpl-TEST2"));

    // Second run — no new data
    const result2 = await parseKimiIncremental({ wireFiles: [wireFile], cursors, queuePath });
    assert.equal(result2.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKimiIncremental counts a record that was half-written at the last sync", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-partial-"));
  try {
    const wireFile = path.join(tmp, "wire.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = {};
    const record = (id) => JSON.stringify({
      timestamp: 1775833108.22,
      message: { type: "StatusUpdate", payload: { message_id: id, token_usage: { input_other: 1000, output: 100 } } },
    });
    const sync = async () =>
      (await parseKimiIncremental({ wireFiles: [wireFile], cursors, queuePath })).eventsAggregated;

    await fs.writeFile(wireFile, record("a") + "\n" + record("b").slice(0, 60));
    assert.equal(await sync(), 1);
    // The rest arrives, still without its newline: a complete record counts.
    await fs.appendFile(wireFile, record("b").slice(60));
    assert.equal(await sync(), 1);
    await fs.appendFile(wireFile, "\n" + record("c").slice(0, 60));
    assert.equal(await sync(), 0);
    // A shorter rewrite is read again from the start without double counting.
    await fs.writeFile(wireFile, record("d") + "\n");
    assert.equal(await sync(), 1);
    assert.equal(cursors.kimi.fileOffsets[wireFile].size, (await fs.stat(wireFile)).size);
    assert.equal((await readJsonLines(queuePath)).at(-1).total_tokens, 3300);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKimiCodeIncremental counts a record that was half-written at the last sync", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-code-partial-"));
  try {
    const wireFile = path.join(tmp, "wire.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = {};
    const record = (uuid) => JSON.stringify({
      type: "context.append_loop_event",
      event: { type: "step.end", uuid, usage: { inputOther: 1000, output: 100 } },
      time: 1775833108220,
    });
    const sync = async () =>
      (await parseKimiCodeIncremental({ wireFiles: [wireFile], cursors, queuePath, env: { KIMI_CODE_HOME: tmp } }))
        .eventsAggregated;

    await fs.writeFile(wireFile, record("a") + "\n" + record("b").slice(0, 60));
    assert.equal(await sync(), 1);
    await fs.appendFile(wireFile, record("b").slice(60) + "\n");
    assert.equal(await sync(), 1);
    assert.equal(await sync(), 0);
    assert.equal((await readJsonLines(queuePath)).at(-1).total_tokens, 2200);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKimiIncremental returns zero when no wire files exist", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseKimiIncremental({ wireFiles: [], cursors, queuePath });
    assert.equal(result.recordsProcessed, 0);
    assert.equal(result.eventsAggregated, 0);
    assert.equal(result.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// CodeBuddy — passive ~/.codebuddy/projects/<cwd>/<sessionId>.jsonl reader.
// Tencent's CodeBuddy CLI is structurally cloned from Claude Code; assistant
// messages carry token usage in providerData.rawUsage.
// ─────────────────────────────────────────────────────────────────────────────

function buildCodebuddyAssistantLine({
  uuid,
  timestamp,
  model = "hy3-preview-agent",
  prompt_tokens,
  completion_tokens,
  cached_tokens = 0,
  cache_creation_input_tokens = 0,
  reasoning_tokens = 0,
}) {
  return JSON.stringify({
    type: "message",
    role: "assistant",
    uuid,
    timestamp,
    sessionId: "sess-test",
    providerData: {
      model,
      rawUsage: {
        prompt_tokens,
        completion_tokens,
        total_tokens: prompt_tokens + completion_tokens,
        prompt_tokens_details: { cached_tokens, reasoning_tokens },
        cache_read_input_tokens: 0,
        cache_creation_input_tokens,
        credit: 0.42,
      },
      usage: {
        requests: 1,
        inputTokens: prompt_tokens,
        outputTokens: completion_tokens,
        totalTokens: prompt_tokens + completion_tokens,
      },
    },
    message: {
      usage: {
        input_tokens: prompt_tokens,
        output_tokens: completion_tokens,
        total_tokens: prompt_tokens + completion_tokens,
      },
    },
  });
}

test("parseCodebuddyIncremental subtracts cached_tokens from prompt_tokens (avoid double-count)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-"));
  try {
    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });

    // The user-provided sample: prompt_tokens=22223, cached=512, completion=250
    // Expected split: input=22223-512=21711, cached=512, output=250.
    const lines = [
      JSON.stringify({ type: "topic", topic: "Hello" }),
      buildCodebuddyAssistantLine({
        uuid: "msg-1",
        timestamp: 1777427166667,
        prompt_tokens: 22223,
        completion_tokens: 250,
        cached_tokens: 512,
      }),
      // file-history-snapshot must be ignored
      JSON.stringify({ type: "file-history-snapshot", path: "x.txt" }),
      // reasoning event (no token usage) must be ignored
      JSON.stringify({ type: "reasoning", text: "thinking..." }),
    ].join("\n");

    const sessionFile = path.join(projectDir, "abc.jsonl");
    await fs.writeFile(sessionFile, lines);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseCodebuddyIncremental({
      projectFiles: [sessionFile],
      cursors,
      queuePath,
    });

    assert.equal(result.recordsProcessed, 1);
    assert.equal(result.eventsAggregated, 1);
    assert.ok(result.bucketsQueued > 0);

    const queueRaw = await fs.readFile(queuePath, "utf8");
    const queueLines = queueRaw.trim().split("\n").filter(Boolean);
    assert.equal(queueLines.length, 1);
    const entry = JSON.parse(queueLines[0]);

    assert.equal(entry.source, "codebuddy");
    assert.equal(entry.model, "hy3-preview-agent");
    // CRITICAL split: prompt_tokens INCLUDES cached, so input must subtract.
    assert.equal(entry.input_tokens, 21711);
    assert.equal(entry.cached_input_tokens, 512);
    assert.equal(entry.cache_creation_input_tokens, 0);
    assert.equal(entry.output_tokens, 250);
    assert.equal(entry.reasoning_output_tokens, 0);
    // total = 21711 + 250 + 512 + 0 + 0 = 22473
    assert.equal(entry.total_tokens, 22473);
    assert.equal(entry.conversation_count, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCodebuddyIncremental dedupes by uuid across runs and aggregates 30-min buckets", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-"));
  try {
    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });

    // Two messages 35 minutes apart at 14:00 and 14:35 UTC must land in
    // distinct half-hour buckets (14:00 + 14:30).
    const ts1 = Date.UTC(2026, 3, 5, 14, 0, 0);
    const ts2 = Date.UTC(2026, 3, 5, 14, 35, 0);
    const lines = [
      buildCodebuddyAssistantLine({
        uuid: "msg-A",
        timestamp: ts1,
        prompt_tokens: 1000,
        completion_tokens: 100,
        cached_tokens: 0,
      }),
      buildCodebuddyAssistantLine({
        uuid: "msg-B",
        timestamp: ts2,
        prompt_tokens: 2000,
        completion_tokens: 200,
        cached_tokens: 100,
      }),
      // Duplicate of msg-A (same uuid) — must be ignored.
      buildCodebuddyAssistantLine({
        uuid: "msg-A",
        timestamp: ts1,
        prompt_tokens: 1000,
        completion_tokens: 100,
        cached_tokens: 0,
      }),
    ].join("\n");

    const sessionFile = path.join(projectDir, "session.jsonl");
    await fs.writeFile(sessionFile, lines);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseCodebuddyIncremental({
      projectFiles: [sessionFile],
      cursors,
      queuePath,
    });

    assert.equal(result.eventsAggregated, 2);
    assert.equal(result.recordsProcessed, 2); // duplicate dropped before counting

    const queueRaw = await fs.readFile(queuePath, "utf8");
    const queueLines = queueRaw.trim().split("\n").filter(Boolean);
    assert.equal(queueLines.length, 2, "two distinct half-hour buckets expected");
    const buckets = queueLines.map((l) => JSON.parse(l));
    const hours = buckets.map((b) => b.hour_start).sort();
    assert.deepEqual(hours, [
      "2026-04-05T14:00:00.000Z",
      "2026-04-05T14:30:00.000Z",
    ]);

    // Cursor state persisted with both message uuids.
    assert.ok(Array.isArray(cursors.codebuddy?.seenIds));
    assert.equal(cursors.codebuddy.seenIds.length, 2);
    assert.ok(cursors.codebuddy.seenIds.includes("msg-A"));
    assert.ok(cursors.codebuddy.seenIds.includes("msg-B"));

    // Second run on the same file — no new events.
    const result2 = await parseCodebuddyIncremental({
      projectFiles: [sessionFile],
      cursors,
      queuePath,
    });
    assert.equal(result2.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCodebuddyIncremental falls back to settings.json model when providerData.model missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-"));
  try {
    // Lay out the canonical ~/.codebuddy/{settings.json,projects/...} so the
    // resolver picks up the settings.json fallback.
    await fs.writeFile(
      path.join(tmp, "settings.json"),
      JSON.stringify({ model: "hy3-preview" }),
    );
    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });

    // Assistant entry with NO providerData.model and NO entry.model — must
    // fall back to the resolved settings model.
    const entryWithoutModel = JSON.stringify({
      type: "message",
      role: "assistant",
      uuid: "msg-no-model",
      timestamp: Date.UTC(2026, 3, 5, 12, 0, 0),
      providerData: {
        rawUsage: {
          prompt_tokens: 500,
          completion_tokens: 50,
          prompt_tokens_details: { cached_tokens: 0 },
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
    await fs.writeFile(path.join(projectDir, "s.jsonl"), entryWithoutModel);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseCodebuddyIncremental({
      projectFiles: [path.join(projectDir, "s.jsonl")],
      cursors,
      queuePath,
      env: { CODEBUDDY_HOME: tmp },
    });

    assert.equal(result.eventsAggregated, 1);
    const entry = JSON.parse((await fs.readFile(queuePath, "utf8")).trim());
    assert.equal(entry.model, "hy3-preview");
    assert.equal(entry.source, "codebuddy");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCodebuddyIncremental uses 'codebuddy-unknown' fallback when settings.json is absent", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-"));
  try {
    const fallback = resolveCodebuddyDefaultModel({ CODEBUDDY_HOME: tmp });
    assert.equal(fallback, "codebuddy-unknown");

    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });
    const entryWithoutModel = JSON.stringify({
      type: "message",
      role: "assistant",
      uuid: "msg-bare",
      timestamp: Date.UTC(2026, 3, 5, 12, 0, 0),
      providerData: {
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 0 },
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
    await fs.writeFile(path.join(projectDir, "x.jsonl"), entryWithoutModel);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseCodebuddyIncremental({
      projectFiles: [path.join(projectDir, "x.jsonl")],
      cursors,
      queuePath,
      env: { CODEBUDDY_HOME: tmp },
    });

    assert.equal(result.eventsAggregated, 1);
    const entry = JSON.parse((await fs.readFile(queuePath, "utf8")).trim());
    assert.equal(entry.model, "codebuddy-unknown");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCodebuddyIncremental returns zero when no project files exist", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseCodebuddyIncremental({
      projectFiles: [],
      cursors,
      queuePath,
    });
    assert.equal(result.recordsProcessed, 0);
    assert.equal(result.eventsAggregated, 0);
    assert.equal(result.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCodebuddyIncremental parses extension log cache split like TokScale", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-log-"));
  try {
    const logPath = path.join(tmp, "extension.log");
    await fs.writeFile(
      logPath,
      [
        "[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: Kimi-K2.7-Code (kimi-k2.7)",
        '[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":140732,"outputTokens":635,"totalTokens":141367,"cacheTokens":76032,"cachedWriteTokens":0,"cachedMissTokens":64700,"lastTokens":71051,"credit":10.38}',
      ].join("\n") + "\n",
      "utf8",
    );

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseCodebuddyIncremental({
      projectFiles: [logPath],
      cursors,
      queuePath,
      defaultModel: "codebuddy-unknown",
    });

    assert.equal(result.eventsAggregated, 1);
    const entry = JSON.parse((await fs.readFile(queuePath, "utf8")).trim());
    assert.equal(entry.source, "codebuddy");
    assert.equal(entry.model, "kimi-k2.7");
    assert.equal(entry.input_tokens, 64700);
    assert.equal(entry.cached_input_tokens, 76032);
    assert.equal(entry.cache_creation_input_tokens, 0);
    assert.equal(entry.output_tokens, 635);
    assert.equal(entry.total_tokens, 141367);
    // Test case 2: No cachedMissTokens/cacheMissTokens, falling back to inputTokens.
    // In this case, prompt_tokens/inputTokens contains cacheTokens, so it must be subtracted.
    const logPath2 = path.join(tmp, "extension2.log");
    await fs.writeFile(
      logPath2,
      [
        "[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-2] Model prepared: Kimi-K2.7-Code (kimi-k2.7)",
        '[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-2] Agent execution successful with usage: {"inputTokens":140732,"outputTokens":635,"totalTokens":141367,"cacheTokens":76032,"cachedWriteTokens":0}',
      ].join("\n") + "\n",
      "utf8",
    );
    const queuePath2 = path.join(tmp, "queue2.jsonl");
    const cursors2 = { version: 1 };
    await parseCodebuddyIncremental({
      projectFiles: [logPath2],
      cursors: cursors2,
      queuePath: queuePath2,
      defaultModel: "codebuddy-unknown",
    });
    const entry2 = JSON.parse((await fs.readFile(queuePath2, "utf8")).trim());
    assert.equal(entry2.input_tokens, 64700); // 140732 - 76032 = 64700
    assert.equal(entry2.cached_input_tokens, 76032);
    assert.equal(entry2.total_tokens, 141367);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCodebuddyIncremental keeps extension log model across incremental tail reads", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-log-tail-"));
  try {
    const logPath = path.join(tmp, "extension.log");
    await fs.writeFile(
      logPath,
      "[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: GLM-5.2 (glm-5.2)\n",
      "utf8",
    );

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    await parseCodebuddyIncremental({
      projectFiles: [logPath],
      cursors,
      queuePath,
      defaultModel: "codebuddy-unknown",
    });

    await fs.appendFile(
      logPath,
      '[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":10,"outputTokens":2,"totalTokens":12}\n',
      "utf8",
    );
    const result = await parseCodebuddyIncremental({
      projectFiles: [logPath],
      cursors,
      queuePath,
      defaultModel: "codebuddy-unknown",
    });

    assert.equal(result.eventsAggregated, 1);
    const entry = JSON.parse((await fs.readFile(queuePath, "utf8")).trim());
    assert.equal(entry.model, "glm-5.2");
    assert.equal(entry.input_tokens, 10);
    assert.equal(entry.total_tokens, 12);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCodebuddyIncremental keeps legacy-only log rounds while deduping mirrored JSONL rounds", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-mixed-sources-"));
  try {
    const jsonlPath = path.join(tmp, "session.jsonl");
    const logPath = path.join(tmp, "extension.log");
    // Extension log timestamps are local wall-clock time; use the same local
    // instant for JSONL so the cross-source fingerprint is comparable.
    const mirroredTs = Date.parse("2026-07-01T16:56:02.200");
    await fs.writeFile(jsonlPath, JSON.stringify({
      id: "jsonl-row",
      timestamp: mirroredTs,
      sessionId: "session-1",
      providerData: {
        messageId: "response-1",
        model: "kimi-k2.7",
        rawUsage: {
          prompt_tokens: 1000,
          completion_tokens: 100,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 },
        },
      },
    }) + "\n", "utf8");
    await fs.writeFile(logPath, [
      "[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: Kimi-K2.7-Code (kimi-k2.7)",
      '[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":1000,"outputTokens":100,"totalTokens":1100}',
      '[2026/7/1 16:56:05.200] [info] [AgentReporter] [agent-2] Agent execution successful with usage: {"inputTokens":500,"outputTokens":50,"totalTokens":550}',
    ].join("\n") + "\n", "utf8");

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const first = await parseCodebuddyIncremental({
      projectFiles: [logPath, jsonlPath],
      cursors,
      queuePath,
      defaultModel: "kimi-k2.7",
    });
    assert.equal(first.eventsAggregated, 2, "one mirrored round plus one legacy-only round");
    let queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 1650);

    const second = await parseCodebuddyIncremental({
      projectFiles: [logPath, jsonlPath],
      cursors,
      queuePath,
      defaultModel: "kimi-k2.7",
    });
    assert.equal(second.eventsAggregated, 0);
    queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 1650);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCodebuddyIncremental dedupes when the legacy log arrives before JSONL", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-reverse-sources-"));
  try {
    const jsonlPath = path.join(tmp, "session.jsonl");
    const logPath = path.join(tmp, "extension.log");
    const timestamp = Date.parse("2026-07-01T16:56:02.200");
    await fs.writeFile(logPath, [
      "[2026/7/1 16:56:01.100] [info] [CraftInvokableAgent] [agent-1] Model prepared: Kimi-K2.7-Code (kimi-k2.7)",
      '[2026/7/1 16:56:02.200] [info] [AgentReporter] [agent-1] Agent execution successful with usage: {"inputTokens":1000,"outputTokens":100,"totalTokens":1100}',
    ].join("\n") + "\n", "utf8");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const first = await parseCodebuddyIncremental({
      projectFiles: [logPath],
      cursors,
      queuePath,
      defaultModel: "kimi-k2.7",
    });
    assert.equal(first.eventsAggregated, 1);
    assert.equal((await readJsonLines(queuePath))[0].total_tokens, 1100);

    await fs.writeFile(jsonlPath, JSON.stringify({
      id: "jsonl-row",
      timestamp,
      sessionId: "session-1",
      providerData: {
        messageId: "response-1",
        model: "kimi-k2.7",
        rawUsage: {
          prompt_tokens: 1000,
          completion_tokens: 100,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 },
        },
      },
    }) + "\n", "utf8");
    const second = await parseCodebuddyIncremental({
      projectFiles: [logPath, jsonlPath],
      cursors,
      queuePath,
      defaultModel: "kimi-k2.7",
    });
    assert.equal(second.eventsAggregated, 0);
    assert.equal((await readJsonLines(queuePath))[0].total_tokens, 1100);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveCodebuddyProjectFiles walks ~/.codebuddy/projects/<cwd>/*.jsonl and skips others", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-codebuddy-"));
  try {
    const projectsDir = path.join(tmp, "projects");
    const cwdA = path.join(projectsDir, "cwd-a");
    const cwdB = path.join(projectsDir, "cwd-b");
    await fs.mkdir(cwdA, { recursive: true });
    await fs.mkdir(cwdB, { recursive: true });
    await fs.writeFile(path.join(cwdA, "s1.jsonl"), "");
    await fs.writeFile(path.join(cwdA, "ignored.txt"), "");
    await fs.writeFile(path.join(cwdB, "s2.jsonl"), "");

    const files = resolveCodebuddyProjectFiles({ CODEBUDDY_HOME: tmp });
    assert.equal(files.length, 2);
    assert.ok(files.every((f) => f.endsWith(".jsonl")));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// WorkBuddy — passive ~/.workbuddy/projects/<cwd>/**/*.jsonl reader.
// Tencent's WorkBuddy is a Claude-Code fork in the same family as CodeBuddy,
// but usage rides on function_call records too (not just assistant messages),
// sub-agent logs nest one level deeper, and prompt_tokens is the FULL prompt so
// BOTH cache reads AND cache writes must be subtracted to get pure input. Each
// rawUsage below is shaped from real ~/.workbuddy logs.
// ─────────────────────────────────────────────────────────────────────────────

function buildWorkbuddyLine({
  id,
  type = "message",
  role,
  timestamp,
  model = "auto",
  rawUsage,
  isSubAgent = false,
}) {
  const providerData = { model, requestModelId: model, requestModelName: model, messageId: `m-${id}` };
  if (rawUsage) providerData.rawUsage = rawUsage;
  if (isSubAgent) providerData.isSubAgent = true;
  const record = { id, type, timestamp, sessionId: "wb-sess", providerData };
  if (role) record.role = role;
  return JSON.stringify(record);
}

test("parseWorkbuddyIncremental subtracts BOTH cache reads and writes from prompt_tokens (no ~2x inflation)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-"));
  try {
    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });

    // Anthropic-style mirror (real record): cache_read + cache_creation set.
    //   prompt=34869, read=33554, creation=1312 → input = 34869-33554-1312 = 3
    const lines = [
      buildWorkbuddyLine({
        id: "wb-1",
        type: "function_call", // usage rides on function_call, NOT an assistant message
        timestamp: Date.UTC(2026, 3, 5, 14, 0, 0),
        rawUsage: {
          prompt_tokens: 34869,
          completion_tokens: 63,
          total_tokens: 34932,
          prompt_tokens_details: { cached_tokens: 33554, reasoning_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 },
          cache_read_input_tokens: 33554,
          cache_creation_input_tokens: 1312,
        },
      }),
    ].join("\n");

    const sessionFile = path.join(projectDir, "abc.jsonl");
    await fs.writeFile(sessionFile, lines);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseWorkbuddyIncremental({
      projectFiles: [sessionFile],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: path.join(tmp, "missing-workbuddy-home"), HOME: tmp },
    });

    assert.equal(result.eventsAggregated, 1, "function_call usage must be aggregated");
    const entry = JSON.parse((await fs.readFile(queuePath, "utf8")).trim());
    assert.equal(entry.source, "workbuddy");
    assert.equal(entry.model, "auto");
    // CRITICAL: input subtracts cache_read AND cache_creation. The naive
    // CodeBuddy formula (prompt - cache_read = 1315) would double-count the
    // 1312 cache-creation tokens that already sit in their own column.
    assert.equal(entry.input_tokens, 3);
    assert.equal(entry.cached_input_tokens, 33554);
    assert.equal(entry.cache_creation_input_tokens, 1312);
    assert.equal(entry.output_tokens, 63);
    assert.equal(entry.reasoning_output_tokens, 0);
    // total == prompt_tokens + completion_tokens (the provider's own total)
    assert.equal(entry.total_tokens, 34932);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental reads DeepSeek-style cache mirror and subtracts reasoning from completion", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-"));
  try {
    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });

    // DeepSeek/OpenAI mirror (real record): cache read lives in
    // prompt_tokens_details.cached_tokens / prompt_cache_hit_tokens, NOT in
    // cache_read_input_tokens (which is 0). Reasoning sits inside completion.
    //   prompt=31013, read=704, creation=0 → input = 30309
    //   completion=206, reasoning=130 → output = 76
    const line = buildWorkbuddyLine({
      id: "wb-ds",
      type: "function_call",
      timestamp: Date.UTC(2026, 3, 5, 14, 0, 0),
      rawUsage: {
        prompt_tokens: 31013,
        completion_tokens: 206,
        total_tokens: 31219,
        completion_tokens_details: { reasoning_tokens: 130 },
        prompt_tokens_details: { cached_tokens: 704, reasoning_tokens: 0 },
        prompt_cache_hit_tokens: 704,
        prompt_cache_miss_tokens: 30309,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    });
    const sessionFile = path.join(projectDir, "ds.jsonl");
    await fs.writeFile(sessionFile, line);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    await parseWorkbuddyIncremental({
      projectFiles: [sessionFile],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: path.join(tmp, "missing-workbuddy-home"), HOME: tmp },
    });

    const entry = JSON.parse((await fs.readFile(queuePath, "utf8")).trim());
    assert.equal(entry.input_tokens, 30309);
    assert.equal(entry.cached_input_tokens, 704);
    assert.equal(entry.cache_creation_input_tokens, 0);
    assert.equal(entry.output_tokens, 76);
    assert.equal(entry.reasoning_output_tokens, 130);
    assert.equal(entry.total_tokens, 31219);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveWorkbuddyProjectFiles recurses into nested subagent logs and skips non-jsonl", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-"));
  try {
    const cwd = path.join(tmp, "projects", "encoded-cwd");
    const subagents = path.join(cwd, "sess-1", "subagents");
    const toolResults = path.join(cwd, "sess-1", "tool-results");
    await fs.mkdir(subagents, { recursive: true });
    await fs.mkdir(toolResults, { recursive: true });
    await fs.writeFile(path.join(cwd, "sess-1.jsonl"), ""); // main session log
    await fs.writeFile(path.join(subagents, "agent-aaa.jsonl"), ""); // nested sub-agent
    await fs.writeFile(path.join(subagents, "agent-bbb.jsonl"), "");
    await fs.writeFile(path.join(toolResults, "chatcmpl-tool-x.txt"), ""); // must be ignored

    const files = resolveWorkbuddyProjectFiles({ WORKBUDDY_HOME: tmp });
    assert.equal(files.length, 3, "main log + 2 nested subagent logs");
    assert.ok(files.every((f) => f.endsWith(".jsonl")));
    assert.ok(files.some((f) => f.includes(path.join("subagents", "agent-aaa.jsonl"))));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveWorkbuddyProjectFiles includes completed trace summaries after JSONL", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-traces-"));
  try {
    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    const traceDir = path.join(tmp, "traces", "1234");
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(traceDir, { recursive: true });
    const jsonl = path.join(projectDir, "session.jsonl");
    const trace = path.join(traceDir, "trace_abc.json");
    await fs.writeFile(jsonl, "");
    await fs.writeFile(trace, JSON.stringify({ trace: { traceId: "trace_abc" } }));

    const files = resolveWorkbuddyProjectFiles({ WORKBUDDY_HOME: tmp });
    assert.deepEqual(files, [jsonl, { path: trace, kind: "trace" }]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental uses trace modelInfo only when detailed JSONL is absent", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-trace-"));
  try {
    const traceDir = path.join(tmp, "traces", "1234");
    await fs.mkdir(traceDir, { recursive: true });
    const tracePath = path.join(traceDir, "trace_trace-only.json");
    await fs.writeFile(tracePath, JSON.stringify({
      trace: {
        traceId: "trace-only-id",
        startedAt: "2026-04-05T14:00:00.000Z",
        metadata: {
          sessionId: "trace-only-session",
          modelInfo: {
            models: ["hy3-preview-agent"],
            totalInputTokens: 1000,
            totalOutputTokens: 200,
            totalCachedTokens: 600,
          },
        },
      },
    }));

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const first = await parseWorkbuddyIncremental({
      projectFiles: [{ path: tracePath, kind: "trace" }],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });
    assert.equal(first.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "hy3-preview-agent");
    assert.equal(queued[0].input_tokens, 400);
    assert.equal(queued[0].cached_input_tokens, 600);
    assert.equal(queued[0].output_tokens, 200);
    assert.equal(queued[0].total_tokens, 1200);
    assert.deepEqual(cursors.workbuddy.tracedSessionIds, ["trace-only-session"]);

    const second = await parseWorkbuddyIncremental({
      projectFiles: [{ path: tracePath, kind: "trace" }],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });
    assert.equal(second.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental prefers detailed JSONL over a partial trace summary", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-trace-jsonl-"));
  try {
    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    const traceDir = path.join(tmp, "traces", "1234");
    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(traceDir, { recursive: true });
    const sessionFile = path.join(projectDir, "same-session.jsonl");
    const tracePath = path.join(traceDir, "trace_same.json");
    await fs.writeFile(sessionFile, buildWorkbuddyLine({
      id: "jsonl-usage",
      type: "function_call",
      timestamp: Date.UTC(2026, 3, 5, 14, 0, 0),
      rawUsage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 0 },
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    }));
    await fs.writeFile(tracePath, JSON.stringify({
      trace: {
        traceId: "trace-same-id",
        startedAt: "2026-04-05T14:00:00.000Z",
        metadata: {
          sessionId: "wb-sess",
          modelInfo: {
            models: ["hy3"],
            totalInputTokens: 1000,
            totalOutputTokens: 200,
            totalCachedTokens: 600,
          },
        },
      },
    }));

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseWorkbuddyIncremental({
      projectFiles: [sessionFile, { path: tracePath, kind: "trace" }],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });
    assert.equal(result.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 120);
    assert.equal(queued[0].output_tokens, 20);
    assert.equal(cursors.workbuddy.tracedSessionIds?.length || 0, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental dedupes by response id across runs and buckets by half-hour", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-"));
  try {
    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });

    const ts1 = Date.UTC(2026, 3, 5, 14, 0, 0);
    const ts2 = Date.UTC(2026, 3, 5, 14, 35, 0);
    const mk = (id, ts) =>
      buildWorkbuddyLine({
        id,
        type: "function_call",
        timestamp: ts,
        rawUsage: {
          prompt_tokens: 1000,
          completion_tokens: 100,
          total_tokens: 1100,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 },
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      });
    const lines = [mk("r-A", ts1), mk("r-B", ts2), mk("r-A", ts1)].join("\n"); // r-A dup
    const sessionFile = path.join(projectDir, "session.jsonl");
    await fs.writeFile(sessionFile, lines);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseWorkbuddyIncremental({
      projectFiles: [sessionFile],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: path.join(tmp, "missing-workbuddy-home"), HOME: tmp },
    });
    assert.equal(result.eventsAggregated, 2, "duplicate response id dropped");

    const buckets = (await fs.readFile(queuePath, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(buckets.length, 2);
    assert.deepEqual(
      buckets.map((b) => b.hour_start).sort(),
      ["2026-04-05T14:00:00.000Z", "2026-04-05T14:30:00.000Z"],
    );
    assert.ok(cursors.workbuddy?.seenIds?.includes("r-A"));

    // Second run on the same file — no new events.
    const result2 = await parseWorkbuddyIncremental({
      projectFiles: [sessionFile],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: path.join(tmp, "missing-workbuddy-home"), HOME: tmp },
    });
    assert.equal(result2.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental dedupes function_call/message records by provider response id", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-response-id-"));
  try {
    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });
    const timestamp = Date.UTC(2026, 3, 5, 14, 0, 0);
    const usage = {
      prompt_tokens: 1000,
      completion_tokens: 100,
      total_tokens: 1100,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
    };
    const make = (id, type) => JSON.stringify({
      id,
      type,
      timestamp,
      sessionId: "same-session",
      providerData: { model: "hy3", messageId: "response-1", rawUsage: usage },
    });
    const sessionFile = path.join(projectDir, "same-session.jsonl");
    await fs.writeFile(sessionFile, `${make("function-call-row", "function_call")}\n${make("message-row", "message")}\n`);
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseWorkbuddyIncremental({
      projectFiles: [sessionFile],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: path.join(tmp, "missing-workbuddy-home"), HOME: tmp },
    });
    assert.equal(result.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 1100);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental emits provider.model verbatim (auto vs hy3) and falls back to 'auto'", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-"));
  try {
    assert.equal(resolveWorkbuddyDefaultModel({ WORKBUDDY_HOME: tmp }), "auto");

    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });
    const usage = {
      prompt_tokens: 500,
      completion_tokens: 50,
      total_tokens: 550,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
    const lines = [
      buildWorkbuddyLine({ id: "m-auto", type: "function_call", timestamp: Date.UTC(2026, 3, 5, 9, 0, 0), model: "auto", rawUsage: usage }),
      buildWorkbuddyLine({ id: "m-hy3", type: "function_call", timestamp: Date.UTC(2026, 3, 5, 9, 5, 0), model: "hy3-preview-agent", rawUsage: usage }),
    ].join("\n");
    await fs.writeFile(path.join(projectDir, "s.jsonl"), lines);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    await parseWorkbuddyIncremental({
      projectFiles: [path.join(projectDir, "s.jsonl")],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp },
    });

    const models = (await fs.readFile(queuePath, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).model)
      .sort();
    assert.deepEqual(models, ["auto", "hy3-preview-agent"]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental ignores SQLite context snapshots without token columns", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-sqlite-"));
  try {
    const dbPath = path.join(tmp, "workbuddy.db");
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      [
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, model TEXT);",
        "CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER, updated_at INTEGER, credit_json TEXT);",
        "INSERT INTO sessions VALUES ('s1','/tmp/project','auto');",
        "INSERT INTO session_usage VALUES ('s1',100,0,1780000000000,'{}');",
      ].join(" "),
    ]);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const first = await parseWorkbuddyIncremental({
      projectFiles: [],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });
    assert.equal(first.eventsAggregated, 0);

    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      "UPDATE session_usage SET used=150, updated_at=1780000010000 WHERE session_id='s1';",
    ]);
    const second = await parseWorkbuddyIncremental({
      projectFiles: [],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });
    assert.equal(second.eventsAggregated, 0);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 0);
    assert.equal(cursors.workbuddy.sqliteSessions.s1.used, 150);

    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      "UPDATE session_usage SET updated_at=1780000020000 WHERE session_id='s1';",
    ]);
    const third = await parseWorkbuddyIncremental({
      projectFiles: [],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });
    assert.equal(third.eventsAggregated, 0);
    assert.equal((await readJsonLines(queuePath)).length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental does not treat an empty JSONL plus context SQLite row as usage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-sqlite-empty-jsonl-"));
  try {
    const dbPath = path.join(tmp, "workbuddy.db");
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      [
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, model TEXT);",
        "CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER, updated_at INTEGER, credit_json TEXT);",
        "INSERT INTO sessions VALUES ('s-empty','/tmp/project','auto');",
        "INSERT INTO session_usage VALUES ('s-empty',100,0,1780000000000,'{}');",
      ].join(" "),
    ]);

    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });
    const emptySessionFile = path.join(projectDir, "s-empty.jsonl");
    await fs.writeFile(emptySessionFile, "");

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseWorkbuddyIncremental({
      projectFiles: [emptySessionFile],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });

    assert.equal(result.eventsAggregated, 0);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental uses explicit cumulative SQLite token columns when available", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-sqlite-detailed-columns-"));
  try {
    const dbPath = path.join(tmp, "workbuddy.db");
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      [
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, model TEXT);",
        "CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER, updated_at INTEGER, input_tokens INTEGER, output_tokens INTEGER, cached_input_tokens INTEGER, cache_creation_input_tokens INTEGER, reasoning_output_tokens INTEGER);",
        "INSERT INTO sessions VALUES ('s1','/tmp/project','hy3');",
        "INSERT INTO session_usage VALUES ('s1',100,192000,1780000000000,80,20,10,5,5);",
      ].join(" "),
    ]);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const first = await parseWorkbuddyIncremental({
      projectFiles: [],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });
    assert.equal(first.eventsAggregated, 1);
    let queued = await readJsonLines(queuePath);
    assert.equal(queued[0].input_tokens, 80);
    assert.equal(queued[0].cached_input_tokens, 10);
    assert.equal(queued[0].cache_creation_input_tokens, 5);
    assert.equal(queued[0].output_tokens, 20);
    assert.equal(queued[0].reasoning_output_tokens, 5);
    assert.equal(queued[0].total_tokens, 120);

    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      "UPDATE session_usage SET input_tokens=100, output_tokens=25, cached_input_tokens=12, cache_creation_input_tokens=6, reasoning_output_tokens=7, updated_at=1780000010000 WHERE session_id='s1';",
    ]);
    const second = await parseWorkbuddyIncremental({
      projectFiles: [],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });
    assert.equal(second.eventsAggregated, 1);
    queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    // Queue rows are cumulative bucket snapshots; the second row reflects the
    // bucket after applying the 20/2/1/5/2 delta.
    assert.equal(queued[1].input_tokens, 100);
    assert.equal(queued[1].cached_input_tokens, 12);
    assert.equal(queued[1].cache_creation_input_tokens, 6);
    assert.equal(queued[1].output_tokens, 25);
    assert.equal(queued[1].reasoning_output_tokens, 7);
    assert.equal(queued[1].total_tokens, 150);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental keeps detailed JSONL authoritative over SQLite fallback", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-sqlite-detailed-"));
  try {
    const dbPath = path.join(tmp, "workbuddy.db");
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      [
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, model TEXT);",
        "CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER, updated_at INTEGER, credit_json TEXT);",
        "INSERT INTO sessions VALUES ('wb-sess','/tmp/project','auto');",
        "INSERT INTO session_usage VALUES ('wb-sess',500,0,1780000000000,'{}');",
      ].join(" "),
    ]);

    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });
    const sessionFile = path.join(projectDir, "wb-sess.jsonl");
    await fs.writeFile(
      sessionFile,
      buildWorkbuddyLine({
        id: "wb-detailed",
        type: "function_call",
        timestamp: 1780000000000,
        rawUsage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          total_tokens: 120,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 },
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      }),
    );

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const result = await parseWorkbuddyIncremental({
      projectFiles: [sessionFile],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });

    assert.equal(result.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, 100);
    assert.equal(queued[0].output_tokens, 20);
    assert.equal(queued[0].total_tokens, 120);
    assert.equal(cursors.workbuddy.detailedSessions["wb-sess"], true);
    assert.equal(cursors.workbuddy.sqliteSessions?.["wb-sess"], undefined);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseWorkbuddyIncremental lets detailed JSONL replace a prior context-only SQLite cursor", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-workbuddy-sqlite-cursor-upgrade-"));
  try {
    const dbPath = path.join(tmp, "workbuddy.db");
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      [
        "CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, model TEXT);",
        "CREATE TABLE session_usage (session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER, updated_at INTEGER, credit_json TEXT);",
        "INSERT INTO sessions VALUES ('wb-sess','/tmp/project','auto');",
        "INSERT INTO session_usage VALUES ('wb-sess',100,192000,1780000000000,'{}');",
      ].join(" "),
    ]);
    const projectDir = path.join(tmp, "projects", "encoded-cwd");
    await fs.mkdir(projectDir, { recursive: true });
    const sessionFile = path.join(projectDir, "wb-sess.jsonl");
    await fs.writeFile(sessionFile, JSON.stringify({
      id: "response-1",
      type: "function_call",
      timestamp: Date.UTC(2026, 3, 5, 14, 0, 0),
      sessionId: "wb-sess",
      providerData: {
        messageId: "response-1",
        model: "hy3",
        rawUsage: {
          prompt_tokens: 1000,
          completion_tokens: 100,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 },
        },
      },
    }) + "\n");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = {
      version: 1,
      workbuddy: {
        sqliteSessions: {
          "wb-sess": { used: 100, updatedAt: 1780000000000, model: "auto", detailed: false },
        },
      },
    };
    const result = await parseWorkbuddyIncremental({
      projectFiles: [sessionFile],
      cursors,
      queuePath,
      env: { WORKBUDDY_HOME: tmp, HOME: tmp },
    });
    assert.equal(result.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "hy3");
    assert.equal(queued[0].total_tokens, 1100);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Kiro CLI — ~/.kiro/sessions/cli/{uuid}.json session-state files (TASK-001)
// Fixture provenance is PENDING LIVE VALIDATION — see
// test/fixtures/kiro-cli/active-source.json header for the spec-derivation note.
// ─────────────────────────────────────────────────────────────────────────────

const rolloutModule = require("../src/lib/rollout");

test("parseKiroCliIncremental aggregates user_turn_metadatas into half-hour kiro buckets (currently fails until TASK-003)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kirocli-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "cli");
    await fs.mkdir(sessionsDir, { recursive: true });
    // TASK-003: resolver filters to canonical UUID-shaped filenames.
    const sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1";
    const activeFixture = await fs.readFile(
      path.join(__dirname, "fixtures", "kiro-cli", "active-source.json"),
      "utf8",
    );
    await fs.writeFile(path.join(sessionsDir, `${sessionId}.json`), activeFixture);
    await fs.writeFile(path.join(sessionsDir, `${sessionId}.jsonl`), "");

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    // Fail LOUDLY if the parser hasn't been implemented yet. This is the
    // red state the plan's TASK-001 requires; it flips to green in TASK-003.
    assert.ok(
      typeof rolloutModule.parseKiroCliIncremental === "function",
      "parseKiroCliIncremental must be exported from src/lib/rollout (TASK-003)",
    );
    assert.ok(
      typeof rolloutModule.resolveKiroCliSessionFiles === "function",
      "resolveKiroCliSessionFiles must be exported from src/lib/rollout (TASK-002)",
    );

    const files = rolloutModule.resolveKiroCliSessionFiles({ KIRO_HOME: tmp });
    assert.equal(files.length, 1, "resolver should discover exactly one session file");

    const result = await rolloutModule.parseKiroCliIncremental({
      sessionFiles: files,
      cursors,
      queuePath,
      env: { KIRO_HOME: tmp },
    });

    assert.equal(result.recordsProcessed, 2);
    assert.ok(result.bucketsQueued >= 2, "two turns span two half-hour buckets");

    const queueContent = await fs.readFile(queuePath, "utf8");
    const rows = queueContent
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    assert.ok(rows.length >= 2, "queue must have at least two bucket rows");
    for (const row of rows) {
      assert.equal(row.source, "kiro", "CLI MUST emit source='kiro' for merge with IDE");
    }
    const totalInput = rows.reduce((s, r) => s + (r.input_tokens || 0), 0);
    assert.equal(totalInput, 1500, "1200 + 300 from fixture turns");

    // Cursor state isolated in kiroCli slot
    assert.ok(cursors.kiroCli, "cursors.kiroCli must be set after parse");
    assert.equal(
      cursors.kiro,
      undefined,
      "CLI parser must NOT touch cursors.kiro (IDE cursor)",
    );

    // Idempotent re-run
    const result2 = await rolloutModule.parseKiroCliIncremental({
      sessionFiles: files,
      cursors,
      queuePath,
      env: { KIRO_HOME: tmp },
    });
    assert.equal(result2.eventsAggregated, 0, "second run must not double-count");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKiroCliIncremental produces zero buckets for empty user_turn_metadatas", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kirocli-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "cli");
    await fs.mkdir(sessionsDir, { recursive: true });
    const sessionId = "fixture-empty-0000-0000-0000-000000000002";
    const emptyFixture = await fs.readFile(
      path.join(__dirname, "fixtures", "kiro-cli", "empty-source.json"),
      "utf8",
    );
    await fs.writeFile(path.join(sessionsDir, `${sessionId}.json`), emptyFixture);

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };

    assert.ok(
      typeof rolloutModule.parseKiroCliIncremental === "function",
      "parseKiroCliIncremental must be exported from src/lib/rollout (TASK-003)",
    );

    const files = rolloutModule.resolveKiroCliSessionFiles({ KIRO_HOME: tmp });
    const queueSizeBefore = await safeFileSize(queuePath);

    const result = await rolloutModule.parseKiroCliIncremental({
      sessionFiles: files,
      cursors,
      queuePath,
      env: { KIRO_HOME: tmp },
    });

    assert.equal(result.recordsProcessed, 0);
    assert.equal(result.eventsAggregated, 0);
    assert.equal(result.bucketsQueued, 0);
    const queueSizeAfter = await safeFileSize(queuePath);
    assert.equal(queueSizeAfter, queueSizeBefore, "empty session must not grow the queue");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveKiroCliSessionFiles includes both completed and live (.lock) sessions", async () => {
  // Live tracking is the design intent: we want the user's current
  // session to appear in sync output without waiting for kiro-cli to
  // exit. Kiro CLI rewrites .json atomically per turn flush, and
  // parseKiroCliIncremental's fingerprint-based subtract-old/add-new
  // logic handles subsequent mutations safely.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kirocli-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "cli");
    await fs.mkdir(sessionsDir, { recursive: true });
    // TASK-003: filenames must be canonical UUIDs to be picked up.
    const doneUuid = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const liveUuid = "dddddddd-dddd-dddd-dddd-dddddddddddd";
    // Completed session: .json only, no .lock
    await fs.writeFile(path.join(sessionsDir, `${doneUuid}.json`), "{}");
    // Live session: .json + .lock
    await fs.writeFile(path.join(sessionsDir, `${liveUuid}.json`), "{}");
    await fs.writeFile(path.join(sessionsDir, `${liveUuid}.lock`), '{"pid":1}');
    // Non-UUID files that must be skipped by the resolver
    await fs.writeFile(path.join(sessionsDir, "notes.json"), "{}");
    await fs.writeFile(path.join(sessionsDir, "foo.bak.json"), "{}");

    assert.ok(
      typeof rolloutModule.resolveKiroCliSessionFiles === "function",
      "resolveKiroCliSessionFiles must be exported from src/lib/rollout (TASK-002)",
    );

    const files = rolloutModule.resolveKiroCliSessionFiles({
      HOME: tmp,
      KIRO_HOME: tmp,
    });
    assert.equal(files.length, 2, "both completed and live sessions must be returned");
    const names = files.map((f) => path.basename(f)).sort();
    assert.deepEqual(
      names,
      [`${doneUuid}.json`, `${liveUuid}.json`],
      "non-UUID files (notes.json, foo.bak.json) must be skipped",
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveKiroCliSessionFiles discovers Kiro CLI 2.13 messages.jsonl sessions only at the canonical depth", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kirocli-v2-"));
  try {
    const legacyDir = path.join(tmp, "sessions", "cli");
    const sessionDir = path.join(
      tmp,
      "sessions",
      "d741dbc631f1a77a",
      "sess_54d63bb9-e719-461e-a3b0-52ba957d6fb9",
    );
    const opaqueSessionDir = path.join(
      tmp,
      "sessions",
      "d741dbc631f1a77a",
      "sess_future-format",
    );
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.mkdir(path.join(sessionDir, "sub-executions"), {
      recursive: true,
    });
    await fs.mkdir(opaqueSessionDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, "session.history"), "");
    await fs.writeFile(path.join(sessionDir, "messages.jsonl"), "");
    await fs.writeFile(path.join(opaqueSessionDir, "messages.jsonl"), "");
    await fs.writeFile(
      path.join(sessionDir, "sub-executions", "nested.jsonl"),
      "",
    );
    await fs.mkdir(
      path.join(tmp, "sessions", "d741dbc631f1a77a", "not-a-session"),
    );
    await fs.writeFile(
      path.join(
        tmp,
        "sessions",
        "d741dbc631f1a77a",
        "not-a-session",
        "messages.jsonl",
      ),
      "",
    );

    const files = rolloutModule.resolveKiroCliSessionFiles({
      HOME: tmp,
      KIRO_HOME: tmp,
    });

    assert.deepEqual(files, [
      path.join(sessionDir, "messages.jsonl"),
      path.join(opaqueSessionDir, "messages.jsonl"),
    ]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKiroCliIncremental parses Kiro CLI 2.13 event sessions with per-turn model and reasoning attribution", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kirocli-v2-"));
  try {
    const sessionDir = path.join(
      tmp,
      "sessions",
      "d741dbc631f1a77a",
      "sess_54d63bb9-e719-461e-a3b0-52ba957d6fb9",
    );
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(
      path.join(sessionDir, "session.json"),
      JSON.stringify({
        id: "sess_54d63bb9-e719-461e-a3b0-52ba957d6fb9",
        modelId: "auto",
        createdAt: "2026-10-15T03:24:00.000Z",
      }),
    );
    const messagesPath = path.join(sessionDir, "messages.jsonl");
    const writeMessages = async ({ firstAnswerChars = 40 } = {}) => {
      const events = [
        {
          id: "user-1",
          timestamp: "2026-10-15T03:24:03.717Z",
          payload: { type: "user", content: "u".repeat(400) },
        },
        {
          id: "exec-1-turn-start",
          timestamp: "2026-10-15T03:24:04.000Z",
          payload: { type: "turn_start", executionId: "exec-1" },
        },
        {
          id: "exec-1-reasoning",
          timestamp: "2026-10-15T03:24:05.000Z",
          payload: {
            type: "assistant",
            operationType: "Reasoning",
            executionId: "exec-1",
            reasoningModelId: "qdev::claude-sonnet-4.6",
            content: "r".repeat(80),
          },
        },
        {
          id: "exec-1-tool-call",
          timestamp: "2026-10-15T03:24:05.200Z",
          payload: {
            type: "tool_call",
            executionId: "exec-1",
            toolName: "execute_bash",
          },
        },
        // #366: tool_result output is real input context for the next
        // model request — must be counted as input chars, not skipped.
        {
          id: "exec-1-tool-result",
          timestamp: "2026-10-15T03:24:05.500Z",
          payload: {
            type: "tool_result",
            executionId: "exec-1",
            content: "t".repeat(240),
          },
        },
        {
          id: "exec-1-say",
          timestamp: "2026-10-15T03:24:06.000Z",
          payload: {
            type: "assistant",
            operationType: "Say",
            executionId: "exec-1",
            content: "a".repeat(firstAnswerChars),
          },
        },
        {
          id: "exec-1-turn-end",
          timestamp: "2026-10-15T03:24:07.000Z",
          payload: { type: "turn_end", executionId: "exec-1" },
        },
        // Credits are billing metadata and may arrive after turn_end. Keep
        // their attribution independent from the token turn state machine.
        {
          id: "exec-1-usage",
          timestamp: "2026-10-15T03:24:07.500Z",
          payload: {
            type: "usage_summary",
            executionId: "exec-1",
            promptTurnSummaries: [
              { unit: "credits", usage: 0.25, usedTools: ["execute_bash"] },
            ],
            status: "success",
          },
        },
        {
          id: "user-2",
          timestamp: "2026-10-15T03:25:00.000Z",
          payload: { type: "user", content: "v".repeat(200) },
        },
        {
          id: "exec-2-turn-start",
          timestamp: "2026-10-15T03:25:01.000Z",
          payload: { type: "turn_start", executionId: "exec-2" },
        },
        {
          id: "exec-2-say",
          timestamp: "2026-10-15T03:25:02.000Z",
          payload: {
            type: "assistant",
            operationType: "Say",
            executionId: "exec-2",
            reasoningModelId: "qdev::minimax-m2.1",
            content: "b".repeat(20),
          },
        },
        // usage_summary carries billing credits, not content — it must not
        // perturb the char approximation (#366 Problem 2 is tracked apart).
        {
          id: "exec-2-usage",
          timestamp: "2026-10-15T03:25:03.000Z",
          payload: {
            type: "usage_summary",
            executionId: "exec-2",
            promptTurnSummaries: [
              { unit: "credit", usage: 0.132, usedTools: ["execute_bash"] },
              { unit: "tokens", usage: 999 },
              { unit: "credit", usage: -1 },
            ],
            elapsedTime: 7911,
            status: "success",
          },
        },
        // A malformed concurrent tail must not discard prior complete data.
        "{\"id\":",
      ];
      await fs.writeFile(
        messagesPath,
        events
          .map((event) =>
            typeof event === "string" ? event : JSON.stringify(event),
          )
          .join("\n") + "\n",
      );
    };
    await writeMessages();

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const env = {
      HOME: tmp,
      KIRO_HOME: tmp,
      KIRO_CLI_DB_PATH: path.join(tmp, "missing.sqlite3"),
    };

    const first = await rolloutModule.parseKiroCliIncremental({
      cursors,
      queuePath,
      env,
    });
    assert.equal(first.recordsProcessed, 2);
    assert.equal(first.eventsAggregated, 2);

    const firstRows = (await fs.readFile(queuePath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    const claude = firstRows.find(
      (row) => row.model === "claude-sonnet-4.6",
    );
    const minimax = firstRows.find((row) => row.model === "minimax-m2.1");
    assert.ok(claude);
    assert.equal(claude.input_tokens, 160, "input = user 400/4 + tool_result 240/4");
    assert.equal(claude.output_tokens, 10);
    assert.equal(claude.reasoning_output_tokens, 20);
    assert.equal(claude.total_tokens, 190);
    assert.ok(minimax);
    assert.equal(minimax.input_tokens, 50);
    assert.equal(minimax.output_tokens, 5);
    assert.equal(minimax.reasoning_output_tokens, 0);

    const creditsPath = path.join(tmp, "kiro-credits.json");
    const firstCredits = JSON.parse(await fs.readFile(creditsPath, "utf8"));
    assert.equal(firstCredits.version, 1);
    assert.ok(Math.abs(firstCredits.total_credits - 0.382) < 1e-12);
    assert.equal(firstCredits.record_count, 2);
    assert.equal(firstCredits.session_count, 1);
    assert.equal(firstCredits.file_count, 1);
    assert.equal(firstCredits.latest_at, "2026-10-15T03:25:03.000Z");
    // POSIX mode bits do not describe Windows NTFS access permissions.
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(creditsPath)).mode & 0o777, 0o600);
    }

    const second = await rolloutModule.parseKiroCliIncremental({
      cursors,
      queuePath,
      env,
    });
    assert.equal(second.eventsAggregated, 0, "unchanged rerun is idempotent");
    const secondCredits = JSON.parse(await fs.readFile(creditsPath, "utf8"));
    assert.ok(
      Math.abs(secondCredits.total_credits - 0.382) < 1e-12,
      "credit summaries are absolute and do not inflate on rerun",
    );
    assert.equal(secondCredits.record_count, 2);

    await writeMessages({ firstAnswerChars: 80 });
    const third = await rolloutModule.parseKiroCliIncremental({
      cursors,
      queuePath,
      env,
    });
    assert.equal(third.eventsAggregated, 1, "rewritten turn is re-bucketed");

    const allRows = (await fs.readFile(queuePath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    const latestClaude = allRows
      .filter((row) => row.model === "claude-sonnet-4.6")
      .pop();
    assert.equal(latestClaude.output_tokens, 20);
    assert.equal(latestClaude.total_tokens, 200);
    const thirdCredits = JSON.parse(await fs.readFile(creditsPath, "utf8"));
    assert.ok(Math.abs(thirdCredits.total_credits - 0.382) < 1e-12);
    assert.equal(thirdCredits.record_count, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

async function safeFileSize(p) {
  try {
    const st = await fs.stat(p);
    return st.size;
  } catch {
    return 0;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Kiro CLI — mutable-request delta + Bedrock-ID canonicalization.
// Exercises the SQLite-backed path via a synthetic DB written in-process.
// ─────────────────────────────────────────────────────────────────────────────

test("parseKiroCliIncremental canonicalizes Bedrock model IDs and re-buckets on fingerprint change", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kirocli-mutable-"));
  try {
    const dbPath = path.join(tmp, "data.sqlite3");
    const queuePath = path.join(tmp, "queue.jsonl");
    // KIRO_HOME must point at an empty tmp root so resolveKiroCliSessionFiles
    // does not pick up the developer's real ~/.kiro/sessions/cli/ contents
    // and contaminate this test.
    const env = { KIRO_CLI_DB_PATH: dbPath, KIRO_HOME: tmp };

    // One conversation with one request: Bedrock ARN-style model id, small
    // prompt/response. Timestamps are dynamic (a couple hours ago) — a fixed
    // calendar date would age past the 90-day cursor window and trip the
    // prune watermark, silently breaking the multi-run assertions below.
    const bucketMs = 30 * 60 * 1000;
    const bucketStartMs = Math.floor((Date.now() - 2 * 3600 * 1000) / bucketMs) * bucketMs;
    const reqTsMs = bucketStartMs + 5 * 60 * 1000;
    const expectedHourStart = new Date(bucketStartMs).toISOString();
    function convValue(promptLen, responseLen) {
      return {
        model_info: { model_id: "auto" },
        user_turn_metadata: {
          continuation_id: "conv-1",
          requests: [
            {
              request_id: "req-1",
              message_id: "msg-1",
              request_start_timestamp_ms: reqTsMs,
              user_prompt_length: promptLen,
              response_size: responseLen,
              model_id: "anthropic.claude-sonnet-4-20250514-v1:0",
            },
          ],
        },
      };
    }

    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      "CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT, value TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY (key, conversation_id));",
    ]);
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO conversations_v2 VALUES ('project-a', 'conv-1', '${JSON.stringify(convValue(400, 80)).replace(/'/g, "''")}', 1771667600000, 1771667700000);`,
    ]);

    const cursors = { version: 1 };

    // First run: 400 chars prompt -> 100 input tokens; 80 chars response -> 20 output tokens
    const r1 = await rolloutModule.parseKiroCliIncremental({ cursors, queuePath, env });
    assert.equal(r1.recordsProcessed, 1);
    assert.equal(r1.eventsAggregated, 1);

    const rowsA = (await fs.readFile(queuePath, "utf8"))
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    assert.equal(rowsA.length, 1);
    assert.equal(rowsA[0].source, "kiro", "source must merge under 'kiro'");
    assert.equal(
      rowsA[0].model,
      "claude-sonnet-4",
      "Bedrock ARN 'anthropic.claude-sonnet-4-20250514-v1:0' must canonicalize to 'claude-sonnet-4'",
    );
    assert.equal(rowsA[0].input_tokens, 100);
    assert.equal(rowsA[0].output_tokens, 20);

    // Second run with the SAME request data: idempotent — no new queue row.
    const r2 = await rolloutModule.parseKiroCliIncremental({ cursors, queuePath, env });
    assert.equal(r2.eventsAggregated, 0, "idempotent re-run must not re-add");
    const rowsB = (await fs.readFile(queuePath, "utf8"))
      .split("\n")
      .filter((l) => l.trim());
    assert.equal(rowsB.length, 1, "queue must not grow on idempotent re-run");

    // Mutate the request: Kiro rewrites the same request_id with larger
    // prompt/response. The parser must subtract the prior contribution and
    // add the new one — not skip forever.
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `UPDATE conversations_v2 SET value = '${JSON.stringify(convValue(800, 160)).replace(/'/g, "''")}' WHERE conversation_id = 'conv-1';`,
    ]);
    const r3 = await rolloutModule.parseKiroCliIncremental({ cursors, queuePath, env });
    assert.equal(r3.eventsAggregated, 1, "fingerprint-changed request must be re-bucketed");

    const rowsC = (await fs.readFile(queuePath, "utf8"))
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    // The queue appends cumulative snapshots; consumers (readQueueData in
    // src/lib/local-api.js) dedupe by (source, model, hour_start) and keep
    // the LATEST row. So the mutation is correctly reflected iff the last
    // row for this bucket shows the new 200 / 40 approx counts.
    const lastForBucket = rowsC
      .filter(
        (row) =>
          row.source === "kiro" &&
          row.model === "claude-sonnet-4" &&
          row.hour_start === expectedHourStart,
      )
      .pop();
    assert.ok(lastForBucket, "mutated bucket must have at least one queue row");
    assert.equal(
      lastForBucket.input_tokens,
      200,
      "latest row for the bucket must reflect the post-mutation prompt tokens (800 chars / 4)",
    );
    assert.equal(
      lastForBucket.output_tokens,
      40,
      "latest row for the bucket must reflect the post-mutation response tokens (160 chars / 4)",
    );

    // Cursor state records the per-request fingerprint + contribution so a
    // third identical run is again idempotent.
    const r4 = await rolloutModule.parseKiroCliIncremental({ cursors, queuePath, env });
    assert.equal(r4.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKiroCliIncremental retracts orphan session-file contribution when a conversation migrates into SQLite (TASK-007 + D-1)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kiro-migrate-"));
  try {
    const dbPath = path.join(tmp, "data.sqlite3");
    const queuePath = path.join(tmp, "queue.jsonl");
    const sessionsDir = path.join(tmp, ".kiro", "sessions", "cli");
    await fs.mkdir(sessionsDir, { recursive: true });
    const convId = "ffffffff-ffff-ffff-ffff-ffffffffffff";
    const env = { KIRO_CLI_DB_PATH: dbPath, HOME: tmp };

    // Run 1: session-file only, stores cursor under `${convId}:42`.
    await fs.writeFile(
      path.join(sessionsDir, `${convId}.json`),
      JSON.stringify({
        session_id: convId,
        session_state: {
          rts_model_state: { model_info: { model_id: "claude-sonnet-4.5" } },
          conversation_metadata: {
            user_turn_metadatas: [
              {
                loop_id: { rand: 42 },
                message_ids: ["m1"],
                // Dynamic ts: a fixed date would age past the 90-day cursor
                // window and the prune watermark would skip run 2.
                request_start_timestamp_ms: Date.now() - 2 * 3600 * 1000,
                input_token_count: 100,
                output_token_count: 200,
              },
            ],
          },
        },
      }),
    );
    await fs.writeFile(path.join(sessionsDir, `${convId}.jsonl`), "");
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      "CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT, value TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY (key, conversation_id));",
    ]);

    const cursors = { version: 1 };
    const r1 = await rolloutModule.parseKiroCliIncremental({
      cursors,
      queuePath,
      env,
    });
    assert.equal(r1.eventsAggregated, 1);

    // Run 2: SQLite now contains the conversation under conv_id=convId AND
    // continuation_id=convId. The retraction pass must subtract the old
    // session-file contribution before the SQLite row adds 100/200.
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO conversations_v2 VALUES ('proj', '${convId}', '${JSON.stringify(
        {
          model_info: { model_id: "claude-sonnet-4.5" },
          user_turn_metadata: {
            continuation_id: convId,
            requests: [
              {
                request_id: "sqlite-req-0001",
                message_id: "m1",
                request_start_timestamp_ms: Date.now() - 2 * 3600 * 1000,
                user_prompt_length: 400,
                response_size: 800,
                model_id: "claude-sonnet-4.5",
              },
            ],
          },
        },
      ).replace(/'/g, "''")}', 1, 2);`,
    ]);

    await rolloutModule.parseKiroCliIncremental({
      cursors,
      queuePath,
      env,
    });
    const keys = Object.keys(cursors.kiroCli.requests);
    assert.ok(!keys.includes(`${convId}:42`), "session-file cursor retracted");
    assert.ok(keys.includes("sqlite-req-0001"), "SQLite cursor present");

    const rows = (await fs.readFile(queuePath, "utf8"))
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    const latest = new Map();
    for (const row of rows)
      latest.set(`${row.source}|${row.model}|${row.hour_start}`, row);
    let totIn = 0;
    let totOut = 0;
    for (const row of latest.values()) {
      if (row.source !== "kiro") continue;
      totIn += row.input_tokens || 0;
      totOut += row.output_tokens || 0;
    }
    assert.equal(totIn, 100, "one contribution survives, not two");
    assert.equal(totOut, 200);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKiroCliIncremental retracts no-loop_id session-file entries via session_id tag (Bug-2)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kiro-noloop-"));
  try {
    const dbPath = path.join(tmp, "data.sqlite3");
    const queuePath = path.join(tmp, "queue.jsonl");
    const sessionsDir = path.join(tmp, ".kiro", "sessions", "cli");
    await fs.mkdir(sessionsDir, { recursive: true });
    const convId = "11111111-1111-1111-1111-111111111111";
    const msgId = "22222222-2222-2222-2222-222222222222";
    const env = { KIRO_CLI_DB_PATH: dbPath, HOME: tmp };

    // No loop_id → cursor key falls back to the bare message_id UUID.
    await fs.writeFile(
      path.join(sessionsDir, `${convId}.json`),
      JSON.stringify({
        session_id: convId,
        session_state: {
          rts_model_state: { model_info: { model_id: "claude-sonnet-4.5" } },
          conversation_metadata: {
            user_turn_metadatas: [
              {
                message_ids: [msgId],
                // Dynamic ts — see the migrate test above for why.
                request_start_timestamp_ms: Date.now() - 2 * 3600 * 1000,
                input_token_count: 100,
                output_token_count: 200,
              },
            ],
          },
        },
      }),
    );
    await fs.writeFile(path.join(sessionsDir, `${convId}.jsonl`), "");
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      "CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT, value TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY (key, conversation_id));",
    ]);

    const cursors = { version: 1 };
    await rolloutModule.parseKiroCliIncremental({ cursors, queuePath, env });
    const firstCursor = cursors.kiroCli.requests;
    assert.equal(Object.keys(firstCursor).length, 1);
    const reqKey = Object.keys(firstCursor)[0];
    assert.equal(reqKey.indexOf(":"), -1, "bare UUID has no colon");
    assert.equal(firstCursor[reqKey].session_id, convId);

    // Migration into SQLite
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO conversations_v2 VALUES ('proj', '${convId}', '${JSON.stringify(
        {
          model_info: { model_id: "claude-sonnet-4.5" },
          user_turn_metadata: {
            continuation_id: convId,
            requests: [
              {
                request_id: "new-sqlite-req",
                message_id: msgId,
                request_start_timestamp_ms: Date.now() - 2 * 3600 * 1000,
                user_prompt_length: 400,
                response_size: 800,
                model_id: "claude-sonnet-4.5",
              },
            ],
          },
        },
      ).replace(/'/g, "''")}', 1, 2);`,
    ]);
    await rolloutModule.parseKiroCliIncremental({ cursors, queuePath, env });
    const ks = Object.keys(cursors.kiroCli.requests);
    assert.ok(!ks.includes(msgId), "no-colon cursor entry retracted via session_id tag");
    assert.ok(ks.includes("new-sqlite-req"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKiroCliIncremental keeps newer session-file turns when older ones have migrated to SQLite (mixed-state, turn-granular)", async () => {
  // Regression: previously, cross-source retraction filtered flatSessions
  // at session_id granularity — so an active session with turn A in SQLite
  // AND turns A + B in the session file would drop B entirely, producing
  // Kiro CLI under-count for the currently-active conversation.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kiro-mixed-"));
  try {
    const dbPath = path.join(tmp, "data.sqlite3");
    const queuePath = path.join(tmp, "queue.jsonl");
    const sessionsDir = path.join(tmp, ".kiro", "sessions", "cli");
    await fs.mkdir(sessionsDir, { recursive: true });
    const convId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const msgA = "msg-A-migrated";
    const msgB = "msg-B-session-only";
    // Dynamic timestamps in two adjacent half-hour buckets — fixed dates
    // would age past the 90-day cursor window (prune watermark skip).
    const mixedBucketMs = 30 * 60 * 1000;
    const mixedBase = Math.floor((Date.now() - 2 * 3600 * 1000) / mixedBucketMs) * mixedBucketMs;
    const tsA = mixedBase + 5 * 60 * 1000;
    const tsB = mixedBase + 35 * 60 * 1000;
    const env = { KIRO_CLI_DB_PATH: dbPath, HOME: tmp };

    // Session file: turn A (older, also in SQLite) + turn B (newer, not
    // yet flushed). kiro-cli keeps flushed turns in the session file
    // until the whole session ends, so the overlap is normal.
    await fs.writeFile(
      path.join(sessionsDir, `${convId}.json`),
      JSON.stringify({
        session_id: convId,
        session_state: {
          rts_model_state: { model_info: { model_id: "claude-sonnet-4.5" } },
          conversation_metadata: {
            user_turn_metadatas: [
              {
                loop_id: { rand: 10 },
                message_ids: [msgA],
                request_start_timestamp_ms: tsA,
                input_token_count: 100,
                output_token_count: 200,
              },
              {
                loop_id: { rand: 11 },
                message_ids: [msgB],
                request_start_timestamp_ms: tsB,
                input_token_count: 60,
                output_token_count: 30,
              },
            ],
          },
        },
      }),
    );
    await fs.writeFile(path.join(sessionsDir, `${convId}.jsonl`), "");
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      "CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT, value TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY (key, conversation_id));",
    ]);

    // Run 1: only the session file has data (B doesn't exist yet — simulate
    // by only inserting turn A into the session file for the first pass).
    // For simplicity we run once with the full file but empty SQLite; both
    // turns land via session-file parse.
    const cursors = { version: 1 };
    const r1 = await rolloutModule.parseKiroCliIncremental({
      cursors,
      queuePath,
      env,
    });
    assert.equal(r1.eventsAggregated, 2, "run 1 parses both turns from session file");

    // Run 2: turn A has flushed to SQLite (conv_id=convId, message_id=msgA).
    // Turn B is still session-only.
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO conversations_v2 VALUES ('proj', '${convId}', '${JSON.stringify(
        {
          model_info: { model_id: "claude-sonnet-4.5" },
          user_turn_metadata: {
            continuation_id: convId,
            requests: [
              {
                request_id: "sqlite-req-A",
                message_id: msgA,
                request_start_timestamp_ms: tsA,
                user_prompt_length: 400,
                response_size: 800,
                model_id: "claude-sonnet-4.5",
              },
            ],
          },
        },
      ).replace(/'/g, "''")}', 1, 2);`,
    ]);

    await rolloutModule.parseKiroCliIncremental({
      cursors,
      queuePath,
      env,
    });

    // Cursor: A's session-file key retracted, SQLite key added. B's
    // session-file key remains (it has NOT migrated).
    const keys = Object.keys(cursors.kiroCli.requests);
    assert.ok(!keys.includes(`${convId}:10`), "turn A session-file cursor retracted");
    assert.ok(keys.includes("sqlite-req-A"), "turn A SQLite cursor added");
    assert.ok(
      keys.includes(`${convId}:11`),
      "turn B session-file cursor preserved (un-migrated, must survive)",
    );

    // Bucket totals: A (from SQLite) + B (from session file) = 100+60 in, 200+30 out.
    const rows = (await fs.readFile(queuePath, "utf8"))
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    const latest = new Map();
    for (const row of rows)
      latest.set(`${row.source}|${row.model}|${row.hour_start}`, row);
    let totIn = 0;
    let totOut = 0;
    for (const row of latest.values()) {
      if (row.source !== "kiro") continue;
      totIn += row.input_tokens || 0;
      totOut += row.output_tokens || 0;
    }
    assert.equal(totIn, 160, "A (SQLite) + B (session-only) survive");
    assert.equal(totOut, 230);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKiroCliIncremental early-return path still runs cap + clamp (Bug-1)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kiro-early-"));
  try {
    const dbPath = path.join(tmp, "data.sqlite3");
    const queuePath = path.join(tmp, "queue.jsonl");
    const env = { KIRO_CLI_DB_PATH: dbPath, HOME: tmp };
    const staleIso = new Date(Date.now() - 200 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 19) + ".000Z";
    const freshIso = new Date(Date.now() - 5 * 24 * 3600 * 1000)
      .toISOString()
      .slice(0, 19) + ".000Z";
    const cursors = {
      version: 1,
      kiroCli: {
        requests: {
          fresh: { fingerprint: "f", bucketStart: freshIso, model: "m", input_tokens: 1, output_tokens: 1 },
          stale1: { fingerprint: "f", bucketStart: staleIso, model: "m", input_tokens: 1, output_tokens: 1 },
          stale2: { fingerprint: "f", bucketStart: staleIso, model: "m", input_tokens: 1, output_tokens: 1 },
        },
      },
    };
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      "CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT, value TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY (key, conversation_id));",
    ]);
    const r = await rolloutModule.parseKiroCliIncremental({
      cursors,
      queuePath,
      env,
    });
    assert.equal(r.recordsProcessed, 0);
    assert.deepEqual(
      Object.keys(cursors.kiroCli.requests).sort(),
      ["fresh"],
      "cap must drop stale entries on the zero-flat early-return path",
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKiroCliIncremental never re-adds requests whose cursor entry was age-pruned (inflation loop)", async () => {
  // Regression (2026-06 audit): clampAndCapKiroCliState dropped cursor
  // entries older than 90 days, but readKiroCliRequests re-reads the FULL
  // conversations_v2 table every sync. A pruned request came back with
  // `prev === undefined` and was re-ADDED to its old bucket on every sync —
  // the bucket's absolute totals grew without bound. The persisted prune
  // watermark must freeze anything older than the prune horizon after the
  // first ingest.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kiro-inflate-"));
  try {
    const dbPath = path.join(tmp, "data.sqlite3");
    const queuePath = path.join(tmp, "queue.jsonl");
    const env = { KIRO_CLI_DB_PATH: dbPath, HOME: tmp };
    const oldTs = Date.now() - 200 * 24 * 3600 * 1000; // far past the 90d window
    const freshTs = Date.now() - 2 * 3600 * 1000;
    const conv = {
      model_info: { model_id: "claude-sonnet-4.5" },
      user_turn_metadata: {
        continuation_id: "conv-old",
        requests: [
          {
            request_id: "req-ancient",
            message_id: "msg-ancient",
            request_start_timestamp_ms: oldTs,
            user_prompt_length: 4000,
            response_size: 4000,
            model_id: "claude-sonnet-4.5",
          },
          {
            request_id: "req-fresh",
            message_id: "msg-fresh",
            request_start_timestamp_ms: freshTs,
            user_prompt_length: 400,
            response_size: 400,
            model_id: "claude-sonnet-4.5",
          },
        ],
      },
    };
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      "CREATE TABLE conversations_v2 (key TEXT, conversation_id TEXT, value TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY (key, conversation_id));",
    ]);
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO conversations_v2 VALUES ('proj', 'conv-old', '${JSON.stringify(conv).replace(/'/g, "''")}', 1, 2);`,
    ]);

    const cursors = { version: 1 };
    // First-ever parse: watermark starts at 0, so the full history (incl. the
    // 200-day-old request) is ingested exactly once.
    const r1 = await rolloutModule.parseKiroCliIncremental({ cursors, queuePath, env });
    assert.equal(r1.eventsAggregated, 2, "first parse ingests full history");
    assert.ok(
      !cursors.kiroCli.requests["req-ancient"],
      "ancient entry is age-pruned from cursor state",
    );
    assert.ok(cursors.kiroCli.requests["req-fresh"], "fresh entry retained");
    assert.ok(
      Number(cursors.kiroCli.watermarkMs) > oldTs,
      "prune watermark must clear the pruned request's ts",
    );

    const tokensInOldBucket = async () => {
      const rows = (await fs.readFile(queuePath, "utf8"))
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
      const latest = new Map();
      for (const row of rows) latest.set(`${row.source}|${row.model}|${row.hour_start}`, row);
      let total = 0;
      for (const row of latest.values()) {
        if (row.source === "kiro" && Date.parse(row.hour_start) < Date.now() - 100 * 24 * 3600 * 1000) {
          total += row.total_tokens || 0;
        }
      }
      return total;
    };
    const afterFirst = await tokensInOldBucket();
    assert.equal(afterFirst, 2000, "old bucket counted once (4000+4000 chars / 4)");

    // Re-run twice against the unchanged DB: the pruned ancient request must
    // NOT be re-added (pre-fix it re-added 2000 tokens per run, forever).
    const r2 = await rolloutModule.parseKiroCliIncremental({ cursors, queuePath, env });
    assert.equal(r2.eventsAggregated, 0, "second run must not re-add the pruned request");
    const r3 = await rolloutModule.parseKiroCliIncremental({ cursors, queuePath, env });
    assert.equal(r3.eventsAggregated, 0, "third run must not re-add either");
    assert.equal(await tokensInOldBucket(), 2000, "old bucket total is stable across syncs");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});


// ─── oh-my-pi (omp) helpers ───

function buildOmpSessionHeader({ cwd } = {}) {
  return JSON.stringify({
    type: "session",
    id: "session-1",
    timestamp: new Date().toISOString(),
    ...(cwd ? { cwd } : {}),
  });
}

function buildOmpAssistantLine({ id, model, input, output, cacheRead = 0, cacheWrite = 0, timestamp, reasoningTokens = 0, totalTokens, provider = "anthropic" }) {
  const usage = {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoningTokens,
  };
  if (typeof totalTokens === "number") {
    usage.totalTokens = totalTokens;
  }
  return JSON.stringify({
    type: "message",
    id,
    parentId: "parent-1",
    timestamp: new Date(timestamp).toISOString(),
    message: {
      role: "assistant",
      provider,
      model,
      usage,
      timestamp: Date.parse(new Date(timestamp).toISOString()),
    },
  });
}

// ─── oh-my-pi (omp) tests ───

test("parseOmpIncremental parses a single session and queues correct 30-min bucket", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "msg-1", model: "claude-sonnet-4-5", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, timestamp: ts, totalTokens: 120 }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res = await parseOmpIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "omp");
    assert.equal(queued[0].model, "claude-sonnet-4-5");
    assert.equal(queued[0].input_tokens, 100);
    assert.equal(queued[0].output_tokens, 20);
    assert.equal(queued[0].total_tokens, 120);
    assert.equal(queued[0].hour_start, "2026-04-05T14:00:00.000Z");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental skips an oversized record and still counts usage after it", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const maxRecordBytes = 1024;
    const ts = Date.UTC(2026, 9, 1, 8, 10);
    const toolResult = JSON.stringify({
      type: "message",
      id: "big00001",
      message: {
        role: "toolResult",
        toolName: "eval",
        content: [{ type: "text", text: "x".repeat(4096) }],
      },
    });
    const assistant = buildOmpAssistantLine({
      id: "use00001",
      model: "claude-sonnet-4-5",
      input: 100,
      output: 20,
      timestamp: ts,
      totalTokens: 120,
    });
    assert.ok(Buffer.byteLength(toolResult, "utf8") > maxRecordBytes);
    assert.ok(Buffer.byteLength(assistant, "utf8") <= maxRecordBytes);
    await fs.writeFile(
      filePath,
      [buildOmpSessionHeader(), toolResult, assistant].join("\n") + "\n",
      "utf8",
    );

    const first = await parseOmpIncremental({
      sessionFiles: [filePath],
      cursors,
      queuePath,
      maxRecordBytes,
    });
    assert.equal(first.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "omp");
    assert.equal(queued[0].model, "claude-sonnet-4-5");
    assert.equal(queued[0].input_tokens, 100);
    assert.equal(queued[0].output_tokens, 20);
    assert.equal(queued[0].total_tokens, 120);
    assert.equal(queued[0].hour_start, "2026-10-01T08:00:00.000Z");
    const fileSize = (await fs.stat(filePath)).size;
    assert.equal(cursors.omp.fileOffsets[filePath].size, fileSize);

    const second = await parseOmpIncremental({
      sessionFiles: [filePath],
      cursors,
      queuePath,
      maxRecordBytes,
    });
    assert.equal(second.eventsAggregated, 0);
    assert.equal((await readJsonLines(queuePath)).length, 1);
    assert.equal(cursors.omp.fileOffsets[filePath].size, fileSize);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental retries a half-written final record", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const ts = Date.UTC(2026, 9, 1, 8, 10);
    const assistantA = buildOmpAssistantLine({
      id: "use0000a",
      model: "claude-sonnet-4-5",
      input: 100,
      output: 20,
      timestamp: ts,
      totalTokens: 120,
    });
    const assistantB = buildOmpAssistantLine({
      id: "use0000b",
      model: "claude-sonnet-4-5",
      input: 50,
      output: 10,
      timestamp: ts + 60_000,
      totalTokens: 60,
    });
    const completePrefix = [buildOmpSessionHeader(), assistantA].join("\n") + "\n";
    const splitAt = Math.floor(assistantB.length / 2);
    const partialB = assistantB.slice(0, splitAt);
    assert.throws(() => JSON.parse(partialB), SyntaxError);
    await fs.writeFile(filePath, completePrefix + partialB, "utf8");

    const first = await parseOmpIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(first.eventsAggregated, 1);
    assert.equal(cursors.omp.fileOffsets[filePath].size, Buffer.byteLength(completePrefix, "utf8"));
    const queuedFirst = await readJsonLines(queuePath);
    assert.equal(queuedFirst.length, 1);
    assert.equal(queuedFirst[0].input_tokens, 100);
    assert.equal(queuedFirst[0].output_tokens, 20);
    assert.equal(queuedFirst[0].total_tokens, 120);
    assert.equal(queuedFirst[0].hour_start, "2026-10-01T08:00:00.000Z");

    await fs.appendFile(filePath, assistantB.slice(splitAt) + "\n", "utf8");
    const second = await parseOmpIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(second.eventsAggregated, 1);
    assert.equal(cursors.omp.fileOffsets[filePath].size, (await fs.stat(filePath)).size);
    const queuedSecond = await readJsonLines(queuePath);
    const latest = queuedSecond.at(-1);
    assert.equal(latest.source, "omp");
    assert.equal(latest.model, "claude-sonnet-4-5");
    assert.equal(latest.hour_start, "2026-10-01T08:00:00.000Z");
    assert.equal(latest.input_tokens, 150);
    assert.equal(latest.output_tokens, 30);
    assert.equal(latest.total_tokens, 180);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental dedupes by entry id across two runs", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts1 = Date.UTC(2026, 3, 5, 14, 0, 0);
    const ts2 = Date.UTC(2026, 3, 5, 14, 35, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "aaaaaaaa", model: "claude-sonnet-4-5", input: 10, output: 10, timestamp: ts1, totalTokens: 20 }),
      buildOmpAssistantLine({ id: "bbbbbbbb", model: "claude-sonnet-4-5", input: 20, output: 20, timestamp: ts2, totalTokens: 40 }),
      buildOmpAssistantLine({ id: "aaaaaaaa", model: "claude-sonnet-4-5", input: 10, output: 10, timestamp: ts1, totalTokens: 20 }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res1 = await parseOmpIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res1.eventsAggregated, 2);
    assert.ok(cursors.omp.seenIds.includes("aaaaaaaa"));
    assert.ok(cursors.omp.seenIds.includes("bbbbbbbb"));

    const queued1 = await readJsonLines(queuePath);
    assert.equal(queued1.length, 2);

    const res2 = await parseOmpIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res2.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental skips entries without usage field", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const lines = [
      buildOmpSessionHeader(),
      JSON.stringify({
        type: "message",
        id: "msg-1",
        timestamp: new Date().toISOString(),
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5" },
      }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res = await parseOmpIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 0);
    assert.equal(res.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental skips entries where message.role !== 'assistant'", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const lines = [
      buildOmpSessionHeader(),
      JSON.stringify({
        type: "message",
        id: "msg-1",
        timestamp: new Date().toISOString(),
        message: { role: "user", provider: "anthropic", model: "claude-sonnet-4-5", usage: { input: 10, output: 5, totalTokens: 15 } },
      }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res = await parseOmpIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental handles file with no assistant messages (zero queued)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    await fs.writeFile(filePath, buildOmpSessionHeader() + "\n", "utf8");

    const res = await parseOmpIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.recordsProcessed, 0);
    assert.equal(res.eventsAggregated, 0);
    assert.equal(res.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveOmpSessionFiles returns empty when ~/.omp/agent/sessions missing", async () => {
  const result = resolveOmpSessionFiles({ OMP_HOME: path.join(os.tmpdir(), "no-such-omp-dir") });
  assert.deepEqual(result, []);
});

test("OMP_HOME env override redirects discovery", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "agent", "sessions", "--myproject--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    await fs.writeFile(filePath, buildOmpSessionHeader() + "\n", "utf8");

    const result = resolveOmpSessionFiles({ OMP_HOME: tmp });
    assert.equal(result.length, 1);
    assert.ok(result[0].endsWith(".jsonl"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental computes totalTokens fallback when usage.totalTokens missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "msg-1", model: "claude-sonnet-4-5", input: 50, output: 30, cacheRead: 10, cacheWrite: 5, reasoningTokens: 3, timestamp: ts }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res = await parseOmpIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 98);
    assert.equal(queued[0].cached_input_tokens, 10);
    assert.equal(queued[0].cache_creation_input_tokens, 5);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental counts pure-reasoning rows (only reasoningTokens > 0)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "msg-1", model: "claude-sonnet-4-5", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 42, timestamp: ts }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res = await parseOmpIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "omp");
    assert.equal(queued[0].reasoning_output_tokens, 42);
    assert.equal(queued[0].total_tokens, 42);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveOmpSubagentFiles discovers nested subagent jsonl and skips main files and non-jsonl artefacts", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const cwdDir = path.join(tmp, "agent", "sessions", "--myproject--");
    const sessionDir = path.join(cwdDir, "2026-04-05T14-00-00-000Z_session-1");
    const deepDir = path.join(sessionDir, "smol-review");
    await fs.mkdir(deepDir, { recursive: true });

    // Main session file — must NOT be returned by the subagent resolver.
    await fs.writeFile(path.join(cwdDir, "2026-04-05T14-00-00-000Z_session-1.jsonl"), buildOmpSessionHeader() + "\n", "utf8");
    // Subagent transcript + non-JSONL session artefacts.
    await fs.writeFile(path.join(sessionDir, "AgentA.jsonl"), buildOmpSessionHeader() + "\n", "utf8");
    await fs.writeFile(path.join(sessionDir, "12.bash-original.log"), "log\n", "utf8");
    await fs.writeFile(path.join(sessionDir, "notes.md"), "notes\n", "utf8");
    // Advisor transcript nested one level deeper inside the session dir.
    await fs.writeFile(path.join(deepDir, "smol-review.AdvisorReview.jsonl"), buildOmpSessionHeader() + "\n", "utf8");

    const result = resolveOmpSubagentFiles({ OMP_HOME: tmp });
    assert.deepEqual(result, [
      path.join(sessionDir, "AgentA.jsonl"),
      path.join(deepDir, "smol-review.AdvisorReview.jsonl"),
    ]);

    // Main resolver stays main-only: exactly the one top-level session file.
    const mainResult = resolveOmpSessionFiles({ OMP_HOME: tmp });
    assert.equal(mainResult.length, 1);
    assert.ok(mainResult[0].endsWith("session-1.jsonl"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental counts subagent files toward the same omp bucket", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const cwdDir = path.join(tmp, "sessions", "--test--");
    const sessionDir = path.join(cwdDir, "session-1");
    await fs.mkdir(sessionDir, { recursive: true });
    const mainPath = path.join(cwdDir, "session-1.jsonl");
    const subPath = path.join(sessionDir, "AgentA.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    await fs.writeFile(mainPath, [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "msg-1", model: "claude-sonnet-4-5", input: 100, output: 20, timestamp: ts, totalTokens: 120 }),
    ].join("\n") + "\n", "utf8");
    await fs.writeFile(subPath, [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "msg-2", model: "claude-sonnet-4-5", input: 200, output: 40, timestamp: ts, totalTokens: 240 }),
    ].join("\n") + "\n", "utf8");

    const res = await parseOmpIncremental({ sessionFiles: [mainPath], subagentFiles: [subPath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 2);

    // Same source + model + half-hour → one merged bucket (main + subagent).
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "omp");
    assert.equal(queued[0].model, "claude-sonnet-4-5");
    assert.equal(queued[0].input_tokens, 300);
    assert.equal(queued[0].output_tokens, 60);
    assert.equal(queued[0].total_tokens, 360);
    assert.equal(queued[0].hour_start, "2026-04-05T14:00:00.000Z");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental dedupes subagent entries across two runs", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const cwdDir = path.join(tmp, "sessions", "--test--");
    const sessionDir = path.join(cwdDir, "session-1");
    await fs.mkdir(sessionDir, { recursive: true });
    const subPath = path.join(sessionDir, "AgentA.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    await fs.writeFile(subPath, [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "msg-1", model: "claude-sonnet-4-5", input: 10, output: 5, timestamp: ts, totalTokens: 15 }),
    ].join("\n") + "\n", "utf8");

    const res1 = await parseOmpIncremental({ sessionFiles: [], subagentFiles: [subPath], cursors, queuePath });
    assert.equal(res1.eventsAggregated, 1);

    const res2 = await parseOmpIncremental({ sessionFiles: [], subagentFiles: [subPath], cursors, queuePath });
    assert.equal(res2.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseOmpIncremental backfills project usage from the session header cwd", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-project-"));
  try {
    const projectDir = path.join(tmp, "workspace", "project");
    const sessionsDir = path.join(tmp, "sessions", "--project--");
    await fs.mkdir(path.join(projectDir, ".git"), { recursive: true });
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(
      path.join(projectDir, ".git", "config"),
      '[remote "origin"]\n\turl = https://github.com/example/omp-project.git\n',
      "utf8",
    );

    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const projectQueuePath = path.join(tmp, "project.queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    await fs.writeFile(filePath, [
      buildOmpSessionHeader({ cwd: projectDir }),
      buildOmpAssistantLine({
        id: "msg-project-1",
        model: "claude-sonnet-4-5",
        input: 100,
        output: 20,
        timestamp: ts,
        totalTokens: 120,
      }),
    ].join("\n") + "\n", "utf8");

    // Simulate upgrading from a version that already consumed the OMP file
    // for total usage but did not yet support project attribution.
    const first = await parseOmpIncremental({
      sessionFiles: [filePath],
      cursors,
      queuePath,
    });
    assert.equal(first.eventsAggregated, 1);

    const second = await parseOmpIncremental({
      sessionFiles: [filePath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.eventsAggregated, 0, "project backfill must not re-add total usage");
    assert.equal(second.projectBucketsQueued, 1);

    const projectRows = await readJsonLines(projectQueuePath);
    assert.equal(projectRows.length, 1);
    assert.equal(projectRows[0].project_ref, "https://github.com/example/omp-project");
    assert.equal(projectRows[0].project_key, "example/omp-project");
    assert.equal(projectRows[0].source, "omp");
    assert.equal(projectRows[0].total_tokens, 120);
    assert.equal(projectRows[0].conversation_count, 1);

    await fs.appendFile(
      filePath,
      buildOmpAssistantLine({
        id: "msg-project-2",
        model: "claude-sonnet-4-5",
        input: 50,
        output: 10,
        timestamp: ts + 60_000,
        totalTokens: 60,
      }) + "\n",
      "utf8",
    );
    const third = await parseOmpIncremental({
      sessionFiles: [filePath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(third.eventsAggregated, 1);
    assert.equal(third.projectBucketsQueued, 1);

    const totalRowsAfterAppend = await readJsonLines(queuePath);
    const projectRowsAfterAppend = await readJsonLines(projectQueuePath);
    assert.equal(totalRowsAfterAppend.at(-1).total_tokens, 180);
    assert.equal(projectRowsAfterAppend.at(-1).total_tokens, 180);
    assert.equal(projectRowsAfterAppend.at(-1).conversation_count, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ─── pi (@mariozechner/pi-coding-agent) tests — same on-disk format as omp ───

test("parsePiIncremental preserves the legacy 'pi' source when provider is missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "msg-1", model: "mimo-v2.5-pro", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, timestamp: ts, totalTokens: 120, provider: null }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res = await parsePiIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "pi");
    assert.equal(queued[0].model, "mimo-v2.5-pro");
    assert.equal(queued[0].input_tokens, 100);
    assert.equal(queued[0].output_tokens, 20);
    assert.equal(queued[0].total_tokens, 120);
    assert.equal(queued[0].hour_start, "2026-04-05T14:00:00.000Z");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parsePiIncremental splits Anthropic and GitHub Copilot providers into independent sources", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "anthropic-1", provider: "anthropic", model: "claude-sonnet-4-6", input: 100, output: 20, timestamp: ts, totalTokens: 120 }),
      buildOmpAssistantLine({ id: "copilot-1", provider: "github-copilot", model: "claude-sonnet-4-6", input: 300, output: 40, timestamp: ts, totalTokens: 340 }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res = await parsePiIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    const bySource = new Map(queued.map((row) => [row.source, row]));
    assert.equal(bySource.get("pi-anthropic").total_tokens, 120);
    assert.equal(bySource.get("pi-github-copilot").total_tokens, 340);
    assert.equal(bySource.get("pi-anthropic").input_tokens, 100);
    assert.equal(bySource.get("pi-github-copilot").input_tokens, 300);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parsePiIncremental dedupes by entry id across two runs (state under cursors.pi)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts1 = Date.UTC(2026, 3, 5, 14, 0, 0);
    const ts2 = Date.UTC(2026, 3, 5, 14, 35, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "aaaaaaaa", model: "mimo-v2.5-pro", input: 10, output: 10, timestamp: ts1, totalTokens: 20 }),
      buildOmpAssistantLine({ id: "bbbbbbbb", model: "mimo-v2.5-pro", input: 20, output: 20, timestamp: ts2, totalTokens: 40 }),
      buildOmpAssistantLine({ id: "aaaaaaaa", model: "mimo-v2.5-pro", input: 10, output: 10, timestamp: ts1, totalTokens: 20 }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res1 = await parsePiIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res1.eventsAggregated, 2);
    assert.ok(cursors.pi.seenIds.includes("aaaaaaaa"));
    assert.ok(cursors.pi.seenIds.includes("bbbbbbbb"));

    const res2 = await parsePiIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res2.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parsePiIncremental counts pure-reasoning rows (only reasoningTokens > 0)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "msg-1", model: "mimo-v2.5-pro", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoningTokens: 7, timestamp: ts }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res = await parsePiIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "pi-anthropic");
    assert.equal(queued[0].reasoning_output_tokens, 7);
    assert.equal(queued[0].total_tokens, 7);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// Dots is used as a pi backend, not a standalone session-log source — there is
// no independent parseDotsIncremental. piSourceForProvider() slugifies any
// provider string generically, so provider: "dots" already queues under
// "pi-dots" with zero rollout.js changes; these tests only pin that behavior.
test("parsePiIncremental routes provider 'dots' to the pi-dots source", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "dots-1", provider: "dots", model: "dots-default", input: 100, output: 20, timestamp: ts, totalTokens: 120 }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res = await parsePiIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "pi-dots");
    assert.equal(queued[0].model, "dots-default");
    assert.equal(queued[0].input_tokens, 100);
    assert.equal(queued[0].output_tokens, 20);
    assert.equal(queued[0].total_tokens, 120);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parsePiIncremental does not double-count 'dots' provider rows on a second parse", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--test--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "dots-1", provider: "dots", model: "dots-default", input: 100, output: 20, timestamp: ts, totalTokens: 120 }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res1 = await parsePiIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res1.eventsAggregated, 1);

    const res2 = await parsePiIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res2.eventsAggregated, 0);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "pi-dots");
    assert.equal(queued[0].total_tokens, 120);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseFreePiIncremental queues free-pi-cli sessions under the free-pi source", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-free-pi-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--myproject--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "2026-11-17T09-00-00-000Z_abcd.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const env = { HOME: tmp, TOKENTRACKER_WSL_MODE: "native-only", TOKENTRACKER_FREE_PI_AGENT_DIR: tmp };
    const ts = Date.UTC(2026, 10, 17, 9, 10, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id: "fp-1", provider: "free-pi", model: "deepseek/deepseek-v4-flash", input: 400, output: 60, timestamp: ts, totalTokens: 460 }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const res = await parseFreePiIncremental({ env, sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "free-pi");
    assert.equal(queued[0].model, "deepseek/deepseek-v4-flash");
    assert.equal(queued[0].input_tokens, 400);
    assert.equal(queued[0].output_tokens, 60);
    assert.equal(queued[0].total_tokens, 460);
    assert.ok(cursors.freePi.seenIds.includes("fp-1"));
    assert.equal(cursors.pi, undefined, "free-pi keeps its own cursor namespace");

    const res2 = await parseFreePiIncremental({ env, sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res2.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveFreePiSessionFiles reads ~/.free-pi/agent/sessions and honors TOKENTRACKER_FREE_PI_AGENT_DIR", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-free-pi-home-"));
  const env = { HOME: home, TOKENTRACKER_WSL_MODE: "native-only" };
  try {
    const cwdDir = path.join(home, ".free-pi", "agent", "sessions", "--myproject--");
    await fs.mkdir(cwdDir, { recursive: true });
    const sessionFile = path.join(cwdDir, "2026-11-17T09-00-00-000Z_abcd.jsonl");
    await fs.writeFile(sessionFile, buildOmpSessionHeader() + "\n", "utf8");

    assert.equal(resolveFreePiAgentDir(env), path.join(home, ".free-pi", "agent"));
    assert.deepEqual(resolveFreePiSessionFiles(env), [sessionFile]);

    const overrideDir = path.join(home, "custom-agent");
    const overrideSession = path.join(overrideDir, "sessions", "--other--", "s.jsonl");
    await fs.mkdir(path.dirname(overrideSession), { recursive: true });
    await fs.writeFile(overrideSession, buildOmpSessionHeader() + "\n", "utf8");
    assert.deepEqual(
      resolveFreePiSessionFiles({ ...env, TOKENTRACKER_FREE_PI_AGENT_DIR: overrideDir }),
      [overrideSession],
    );

    assert.deepEqual(resolveFreePiSessionFiles({ ...env, HOME: path.join(home, "no-free-pi") }), []);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("free-pi accounts for direct project sessions but not nested pi-style subagent files", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-free-pi-layout-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const agent = path.join(home, ".free-pi", "agent");
  const projectDir = path.join(agent, "sessions", "--example--");
  const main = path.join(projectDir, "session.jsonl");
  const nested = path.join(projectDir, "session", "agent", "run-1", "session.jsonl");
  await fs.mkdir(path.dirname(nested), { recursive: true });
  for (const [file, id, input] of [[main, "parent-turn", 50], [nested, "child-turn", 20]]) {
    await fs.writeFile(file, [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({ id, model: "example", input, output: 0, timestamp: Date.UTC(2026, 10, 17, 9) }),
      "",
    ].join("\n"));
  }

  const env = { HOME: home, TOKENTRACKER_WSL_MODE: "native-only" };
  assert.deepEqual(resolveFreePiSessionFiles(env), [main]);
  // A Pi reader pointed at the same fixture recognizes the nested transcript.
  assert.deepEqual(new Set(resolvePiSessionFiles({ ...env, TOKENTRACKER_PI_AGENT_DIR: agent })), new Set([main, nested]));
  const queuePath = path.join(home, "queue.jsonl");
  await parseFreePiIncremental({ env, cursors: {}, queuePath });
  assert.deepEqual((await readJsonLines(queuePath)).map(row => [row.source, row.total_tokens]), [["free-pi", 50]]);
});

test("freePiAgentDirCollision stands free-pi down when pi/oh-my-pi/OmO resolve to its agent dir", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-free-pi-collide-"));
  const env = { HOME: home, TOKENTRACKER_WSL_MODE: "native-only" };
  try {
    const freePiAgentDir = path.join(home, ".free-pi", "agent");
    await fs.mkdir(path.join(freePiAgentDir, "sessions", "--myproject--"), { recursive: true });

    // Default roots never overlap.
    assert.equal(freePiAgentDirCollision(env), null);

    // pi installed (~/.pi signal) + PI_CODING_AGENT_DIR pointed at free-pi's dir:
    // pi would scan these transcripts, so free-pi must yield.
    await fs.mkdir(path.join(home, ".pi", "agent", "sessions"), { recursive: true });
    assert.equal(
      freePiAgentDirCollision({ ...env, PI_CODING_AGENT_DIR: freePiAgentDir }),
      "pi",
      "pi reading free-pi's agent dir must make free-pi stand down",
    );

    // Without the ~/.pi install signal the same variable belongs to oh-my-pi.
    const noPiSignalHome = path.join(home, "no-pi-signal");
    assert.equal(
      freePiAgentDirCollision({
        ...env,
        HOME: noPiSignalHome,
        TOKENTRACKER_FREE_PI_AGENT_DIR: freePiAgentDir,
        PI_CODING_AGENT_DIR: freePiAgentDir,
      }),
      "oh-my-pi",
      "with no ~/.pi signal, PI_CODING_AGENT_DIR is oh-my-pi's and free-pi must yield",
    );

    // Explicit overrides on either side of the pair.
    assert.equal(
      freePiAgentDirCollision({ ...env, TOKENTRACKER_PI_AGENT_DIR: freePiAgentDir }),
      "pi",
    );
    assert.equal(
      freePiAgentDirCollision({
        ...env,
        TOKENTRACKER_FREE_PI_AGENT_DIR: path.join(home, ".pi", "agent"),
      }),
      "pi",
      "free-pi pointed at pi's agent dir must stand down too",
    );
    assert.equal(
      freePiAgentDirCollision({ ...env, TOKENTRACKER_OMO_AGENT_DIR: freePiAgentDir }),
      "OmO",
    );

    // A relocated free-pi root that nothing else claims is fine.
    assert.equal(
      freePiAgentDirCollision({
        ...env,
        TOKENTRACKER_FREE_PI_AGENT_DIR: path.join(home, "relocated-free-pi", "agent"),
      }),
      null,
    );
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("resolvePiSessionFiles returns empty when ~/.pi/agent/sessions missing", async () => {
  const result = resolvePiSessionFiles({ HOME: path.join(os.tmpdir(), "no-such-pi-home") });
  assert.deepEqual(result, []);
});

test("resolvePiSessionFiles includes nested pi-subagents transcripts", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-subagents-home-"));
  try {
    const cwdDir = path.join(home, ".pi", "agent", "sessions", "--myproject--");
    const mainFile = path.join(cwdDir, "session.jsonl");
    const nestedFile = path.join(
      cwdDir,
      "2026-08-07_session-uuid",
      "subagent-hash",
      "run-1",
      "session.jsonl",
    );
    await fs.mkdir(path.dirname(nestedFile), { recursive: true });
    await fs.writeFile(mainFile, buildOmpSessionHeader() + "\n", "utf8");
    await fs.writeFile(nestedFile, buildOmpSessionHeader() + "\n", "utf8");
    await fs.writeFile(path.join(path.dirname(nestedFile), "notes.txt"), "ignored", "utf8");

    const result = resolvePiSessionFiles({ HOME: home });
    assert.deepEqual(result, [mainFile, nestedFile].sort((a, b) => a.localeCompare(b)));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

// ─── Prime Agent tests — flat ~/.prime/agent/sessions/*.jsonl format ───

test("resolvePrimeAgentSessionFiles discovers flat sessions and nested child sessions", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-prime-agent-home-"));
  try {
    const sessionsDir = path.join(home, ".prime", "agent", "sessions");
    const mainFile = path.join(sessionsDir, "session-main.jsonl");
    const childFile = path.join(sessionsDir, "children", "session-child.jsonl");
    await fs.mkdir(path.dirname(childFile), { recursive: true });
    await fs.writeFile(mainFile, buildOmpSessionHeader() + "\n", "utf8");
    await fs.writeFile(childFile, buildOmpSessionHeader() + "\n", "utf8");
    await fs.writeFile(path.join(sessionsDir, "ignored.txt"), "ignored", "utf8");

    assert.deepEqual(
      resolvePrimeAgentSessionFiles({ HOME: home }),
      [mainFile, childFile].sort((a, b) => a.localeCompare(b)),
    );
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("parsePrimeAgentIncremental reads usage metadata with an independent cursor and ignores attribution bookkeeping", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-prime-agent-"));
  try {
    const filePath = path.join(tmp, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, pi: { seenIds: ["prime-msg-1"] } };
    const ts = Date.UTC(2026, 7, 18, 8, 10, 0);
    const lines = [
      buildOmpSessionHeader(),
      buildOmpAssistantLine({
        id: "prime-msg-1",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        input: 120,
        output: 30,
        cacheRead: 50,
        cacheWrite: 10,
        timestamp: ts,
        totalTokens: 210,
      }),
      JSON.stringify({
        type: "child_usage_attributed",
        targetId: "prime-msg-1",
        childUsage: { input: 999, output: 999, totalTokens: 1998 },
      }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");

    const first = await parsePrimeAgentIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(first.eventsAggregated, 1, "pi cursor must not suppress Prime Agent messages");
    assert.ok(cursors.primeAgent.seenIds.includes("prime-msg-1"));

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1, "child attribution bookkeeping must not be counted again");
    assert.equal(queued[0].source, "prime-agent-anthropic");
    assert.equal(queued[0].model, "claude-sonnet-4-6");
    assert.equal(queued[0].input_tokens, 120);
    assert.equal(queued[0].cached_input_tokens, 50);
    assert.equal(queued[0].cache_creation_input_tokens, 10);
    assert.equal(queued[0].output_tokens, 30);
    assert.equal(queued[0].total_tokens, 210);

    const second = await parsePrimeAgentIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(second.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parsePrimeAgentIncremental retries a trailing JSON fragment after the writer completes it", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-prime-agent-tail-"));
  try {
    const filePath = path.join(tmp, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1 };
    const completeLine = buildOmpAssistantLine({
      id: "prime-tail-1",
      provider: "openai",
      model: "gpt-5.2-codex",
      input: 40,
      output: 12,
      timestamp: Date.UTC(2026, 7, 18, 9, 0, 0),
      totalTokens: 52,
    });
    const splitAt = Math.floor(completeLine.length / 2);
    await fs.writeFile(
      filePath,
      buildOmpSessionHeader() + "\n" + completeLine.slice(0, splitAt),
      "utf8",
    );

    const first = await parsePrimeAgentIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(first.eventsAggregated, 0);
    assert.equal(cursors.primeAgent.fileOffsets[filePath].size, Buffer.byteLength(buildOmpSessionHeader() + "\n"));

    await fs.appendFile(filePath, completeLine.slice(splitAt) + "\n", "utf8");
    const second = await parsePrimeAgentIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(second.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.at(-1).source, "prime-agent-openai");
    assert.equal(queued.at(-1).total_tokens, 52);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("TOKENTRACKER_PRIME_AGENT_DIR expands HOME and overrides default discovery", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-prime-home-"));
  const relocated = await fs.mkdtemp(path.join(os.tmpdir(), "tt-prime-relocated-"));
  try {
    const sessionsDir = path.join(relocated, "sessions");
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(path.join(sessionsDir, "session.jsonl"), buildOmpSessionHeader() + "\n", "utf8");
    assert.equal(
      resolvePrimeAgentDir({ HOME: home, TOKENTRACKER_PRIME_AGENT_DIR: "~/custom-prime-agent" }),
      path.join(home, "custom-prime-agent"),
    );
    assert.equal(
      resolvePrimeAgentSessionFiles({ HOME: home, TOKENTRACKER_PRIME_AGENT_DIR: relocated }).length,
      1,
    );
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(relocated, { recursive: true, force: true });
  }
});

// PI_CODING_AGENT_DIR is documented by both pi-coding-agent and oh-my-pi.
// Routing is decided by the install-signal disambiguator: ~/.pi present → pi,
// otherwise omp (back-compat).

test("PI_CODING_AGENT_DIR redirects pi discovery when ~/.pi install signal exists", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-home-"));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-"));
  try {
    await fs.mkdir(path.join(home, ".pi"), { recursive: true });
    const sessionsDir = path.join(tmp, "sessions", "--myproject--");
    await fs.mkdir(sessionsDir, { recursive: true });
    const filePath = path.join(sessionsDir, "session.jsonl");
    await fs.writeFile(filePath, buildOmpSessionHeader() + "\n", "utf8");

    const result = resolvePiSessionFiles({ HOME: home, PI_CODING_AGENT_DIR: tmp });
    assert.equal(result.length, 1);
    assert.ok(result[0].endsWith(".jsonl"));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("PI_CODING_AGENT_DIR redirects omp discovery when no ~/.pi install signal exists", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-home-"));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-"));
  try {
    const sessionsDir = path.join(tmp, "sessions", "--myproject--");
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(path.join(sessionsDir, "session.jsonl"), buildOmpSessionHeader() + "\n", "utf8");

    const ompResult = resolveOmpSessionFiles({ HOME: home, PI_CODING_AGENT_DIR: tmp });
    assert.equal(ompResult.length, 1);
    assert.ok(ompResult[0].endsWith(".jsonl"));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("PI_CODING_AGENT_DIR is owned by pi when ~/.pi exists; omp falls back to default", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-both-home-"));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-shared-"));
  try {
    await fs.mkdir(path.join(home, ".pi"), { recursive: true });
    const sessionsDir = path.join(tmp, "sessions", "--proj--");
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(path.join(sessionsDir, "session.jsonl"), buildOmpSessionHeader() + "\n", "utf8");

    const piResult = resolvePiSessionFiles({ HOME: home, PI_CODING_AGENT_DIR: tmp });
    const ompResult = resolveOmpSessionFiles({ HOME: home, PI_CODING_AGENT_DIR: tmp });
    assert.equal(piResult.length, 1);
    assert.deepEqual(ompResult, []);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("TOKENTRACKER_PI_AGENT_DIR overrides PI_CODING_AGENT_DIR and the default for pi", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-tt-home-"));
  const ttPiTmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-explicit-"));
  const sharedTmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-pi-shared-"));
  try {
    const sessionsDir = path.join(ttPiTmp, "sessions", "--proj--");
    await fs.mkdir(sessionsDir, { recursive: true });
    await fs.writeFile(path.join(sessionsDir, "session.jsonl"), buildOmpSessionHeader() + "\n", "utf8");

    const result = resolvePiSessionFiles({
      HOME: home,
      PI_CODING_AGENT_DIR: sharedTmp,
      TOKENTRACKER_PI_AGENT_DIR: ttPiTmp,
    });
    assert.equal(result.length, 1);
    assert.ok(result[0].startsWith(ttPiTmp));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(ttPiTmp, { recursive: true, force: true });
    await fs.rm(sharedTmp, { recursive: true, force: true });
  }
});

test("TOKENTRACKER_PI_AGENT_DIR expands a bare '~' to HOME", () => {
  const home = "/tmp/tt-tilde-home";
  const dir = resolvePiAgentDir({ HOME: home, TOKENTRACKER_PI_AGENT_DIR: "~" });
  assert.equal(dir, home);
  const sub = resolvePiAgentDir({ HOME: home, TOKENTRACKER_PI_AGENT_DIR: "~/relocated" });
  assert.equal(sub, path.join(home, "relocated"));
});

test("decidePiCodingAgentDirOwner ignores a stray FILE at ~/.pi", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-stray-home-"));
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-stray-omp-"));
  try {
    await fs.writeFile(path.join(home, ".pi"), "not a dir", "utf8");
    const ompSessions = path.join(tmp, "sessions", "--proj--");
    await fs.mkdir(ompSessions, { recursive: true });
    await fs.writeFile(path.join(ompSessions, "session.jsonl"), buildOmpSessionHeader() + "\n", "utf8");

    const ompResult = resolveOmpSessionFiles({ HOME: home, PI_CODING_AGENT_DIR: tmp });
    assert.equal(ompResult.length, 1, "stray file at ~/.pi must not steal PI_CODING_AGENT_DIR from omp");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("piAgentDirCollidesWithOmp detects shared explicit overrides", () => {
  const home = "/tmp/tt-collision-home";
  const shared = "/tmp/tt-shared";
  assert.equal(
    piAgentDirCollidesWithOmp({
      HOME: home,
      TOKENTRACKER_OMP_AGENT_DIR: shared,
      TOKENTRACKER_PI_AGENT_DIR: shared,
    }),
    true,
  );
  assert.equal(
    piAgentDirCollidesWithOmp({ HOME: home }),
    false,
  );
});

test("TOKENTRACKER_OMP_AGENT_DIR forces omp ownership even when ~/.pi exists", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-force-home-"));
  const ompTmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-omp-explicit-"));
  const sharedTmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-shared-explicit-"));
  try {
    await fs.mkdir(path.join(home, ".pi"), { recursive: true });
    const ompSessions = path.join(ompTmp, "sessions", "--proj--");
    await fs.mkdir(ompSessions, { recursive: true });
    await fs.writeFile(path.join(ompSessions, "session.jsonl"), buildOmpSessionHeader() + "\n", "utf8");
    const sharedSessions = path.join(sharedTmp, "sessions", "--proj--");
    await fs.mkdir(sharedSessions, { recursive: true });
    await fs.writeFile(path.join(sharedSessions, "session.jsonl"), buildOmpSessionHeader() + "\n", "utf8");

    const ompResult = resolveOmpSessionFiles({
      HOME: home,
      PI_CODING_AGENT_DIR: sharedTmp,
      TOKENTRACKER_OMP_AGENT_DIR: ompTmp,
    });
    const piResult = resolvePiSessionFiles({
      HOME: home,
      PI_CODING_AGENT_DIR: sharedTmp,
      TOKENTRACKER_OMP_AGENT_DIR: ompTmp,
    });
    assert.equal(ompResult.length, 1);
    assert.ok(ompResult[0].startsWith(ompTmp));
    assert.equal(piResult.length, 1);
    assert.ok(piResult[0].startsWith(sharedTmp));
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(ompTmp, { recursive: true, force: true });
    await fs.rm(sharedTmp, { recursive: true, force: true });
  }
});

// ─── Craft Agents helpers ───

function buildCraftSessionHeader({
  id = "260430-swift-river",
  model = "claude-sonnet-4-6",
  llmConnection = "anthropic-default",
  inputTokens,
  outputTokens,
  cacheReadTokens = 0,
  cacheCreationTokens = 0,
  totalTokens,
  lastMessageAt,
} = {}) {
  return JSON.stringify({
    id,
    sdkSessionId: `sdk-${id}`,
    workspaceRootPath: "/tmp/ws",
    createdAt: lastMessageAt - 60_000,
    lastUsedAt: lastMessageAt,
    lastMessageAt,
    model,
    llmConnection,
    messageCount: 4,
    tokenUsage: {
      inputTokens,
      outputTokens,
      totalTokens:
        typeof totalTokens === "number"
          ? totalTokens
          : inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens,
      contextTokens: 8400,
      costUsd: 0.04,
      cacheReadTokens,
      cacheCreationTokens,
      contextWindow: 200000,
    },
  });
}

async function writeCraftSession({ rootPath, sessionId, headerOpts, extraLines = [] }) {
  const dir = path.join(rootPath, "sessions", sessionId);
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, "session.jsonl");
  const lines = [buildCraftSessionHeader({ id: sessionId, ...headerOpts }), ...extraLines];
  await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

// ─── Craft Agents tests ───

test("parseCraftIncremental parses a single session header into a 30-min bucket", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-craft-"));
  try {
    const rootPath = path.join(tmp, "ws");
    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const filePath = await writeCraftSession({
      rootPath,
      sessionId: "260405-swift-river",
      headerOpts: {
        model: "claude-sonnet-4-6",
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 5500,
        cacheCreationTokens: 1100,
        lastMessageAt: ts,
      },
    });
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const res = await parseCraftIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);
    assert.equal(res.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "craft");
    assert.equal(queued[0].model, "claude-sonnet-4-6");
    assert.equal(queued[0].input_tokens, 1000);
    assert.equal(queued[0].output_tokens, 200);
    assert.equal(queued[0].cached_input_tokens, 5500);
    assert.equal(queued[0].cache_creation_input_tokens, 1100);
    assert.equal(queued[0].total_tokens, 7800);
    assert.equal(queued[0].hour_start, "2026-04-05T14:00:00.000Z");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCraftIncremental aggregates growing snapshots into the same bucket without double-counting", async () => {
  // Validates the delta path: each sync only contributes the *new* tokens
  // since the prior snapshot, but the bucket retains a cumulative running
  // total via enqueueTouchedBuckets' replace semantics.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-craft-"));
  try {
    const rootPath = path.join(tmp, "ws");
    const sessionId = "260405-grow-delta";
    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const dir = path.join(rootPath, "sessions", sessionId);
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, "session.jsonl");

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    // First snapshot: 100/20 input/output
    await fs.writeFile(
      filePath,
      buildCraftSessionHeader({
        id: sessionId,
        inputTokens: 100,
        outputTokens: 20,
        lastMessageAt: ts,
      }) + "\n",
      "utf8",
    );
    let res = await parseCraftIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);
    // After first sync: cursor remembers 100/20 as previous totals.
    assert.equal(cursors.craft.sessionTotals[sessionId].input, 100);
    assert.equal(cursors.craft.sessionTotals[sessionId].output, 20);

    // Second snapshot — header rewritten with growing totals (300/60)
    await fs.writeFile(
      filePath,
      buildCraftSessionHeader({
        id: sessionId,
        inputTokens: 300,
        outputTokens: 60,
        lastMessageAt: ts,
      }) + "\n",
      "utf8",
    );
    res = await parseCraftIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);
    // After second sync: cursor advanced to the new cumulative total.
    assert.equal(cursors.craft.sessionTotals[sessionId].input, 300);
    assert.equal(cursors.craft.sessionTotals[sessionId].output, 60);

    const queued = await readJsonLines(queuePath);
    // Bucket cumulative total reflects the running sum (300/60), proving the
    // delta-of-200/40 added to the prior 100/20 in-memory bucket — not a
    // re-emission of the full cumulative (which would have double-counted to 400/80).
    const bucket = queued[queued.length - 1];
    assert.equal(bucket.input_tokens, 300);
    assert.equal(bucket.output_tokens, 60);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCraftIncremental routes growth into a new hour bucket when lastMessageAt advances", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-craft-"));
  try {
    const rootPath = path.join(tmp, "ws");
    const sessionId = "260405-cross-hour";
    const tsBucket1 = Date.UTC(2026, 3, 5, 14, 10, 0);
    const tsBucket2 = Date.UTC(2026, 3, 5, 15, 5, 0); // next 30-min slot
    const dir = path.join(rootPath, "sessions", sessionId);
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, "session.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    // Bucket 1 sync: 100/20
    await fs.writeFile(
      filePath,
      buildCraftSessionHeader({
        id: sessionId,
        inputTokens: 100,
        outputTokens: 20,
        lastMessageAt: tsBucket1,
      }) + "\n",
      "utf8",
    );
    await parseCraftIncremental({ sessionFiles: [filePath], cursors, queuePath });

    // Bucket 2 sync: header now reports cumulative 250/45 (delta 150/25 in new hour)
    await fs.writeFile(
      filePath,
      buildCraftSessionHeader({
        id: sessionId,
        inputTokens: 250,
        outputTokens: 45,
        lastMessageAt: tsBucket2,
      }) + "\n",
      "utf8",
    );
    await parseCraftIncremental({ sessionFiles: [filePath], cursors, queuePath });

    const queued = await readJsonLines(queuePath);
    const byHour = new Map();
    for (const row of queued) byHour.set(row.hour_start, row);
    const h1 = "2026-04-05T14:00:00.000Z";
    const h2 = "2026-04-05T15:00:00.000Z";
    assert.ok(byHour.has(h1), "first hour bucket queued");
    assert.ok(byHour.has(h2), "second hour bucket queued");
    // Bucket 1 keeps its original 100/20, bucket 2 carries only the delta 150/25.
    assert.equal(byHour.get(h1).input_tokens, 100);
    assert.equal(byHour.get(h1).output_tokens, 20);
    assert.equal(byHour.get(h2).input_tokens, 150);
    assert.equal(byHour.get(h2).output_tokens, 25);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCraftIncremental cap evicts least-recently-seen sessions, not insertion order", async () => {
  // Pre-populate cursors with 5001 entries: one ancient long-lived session
  // (#0) with a high lastSeenAt set BELOW the rest, and 5000 newer one-shots
  // with later lastSeenAt. When we re-sync the ancient session, eviction
  // must drop the oldest of the newer one-shots, not the ancient session.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-craft-"));
  try {
    const rootPath = path.join(tmp, "ws");
    const ancientId = "session-ancient";
    const dir = path.join(rootPath, "sessions", ancientId);
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, "session.jsonl");
    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    await fs.writeFile(
      filePath,
      buildCraftSessionHeader({
        id: ancientId,
        inputTokens: 1000,
        outputTokens: 200,
        lastMessageAt: ts,
      }) + "\n",
      "utf8",
    );
    const queuePath = path.join(tmp, "queue.jsonl");

    // Seed cursor: ancient at lastSeenAt=1000, plus 5000 newer entries
    // each with lastSeenAt 2000 + i. Ancient must NOT be evicted because
    // the new sync will refresh its lastSeenAt to a much larger value.
    const sessionTotals = {
      [ancientId]: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600, lastSeenAt: 1000 },
    };
    for (let i = 0; i < 5000; i++) {
      sessionTotals[`other-${i}`] = {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2,
        lastSeenAt: 2000 + i,
      };
    }
    const cursors = {
      version: 1, files: {}, updatedAt: null,
      craft: { sessionTotals, updatedAt: null },
    };

    await parseCraftIncremental({ sessionFiles: [filePath], cursors, queuePath });

    // After sync: ancient must still be in sessionTotals with the new total.
    const surviving = cursors.craft.sessionTotals;
    assert.ok(
      surviving[ancientId],
      "ancient long-lived session should not be evicted",
    );
    assert.equal(surviving[ancientId].input, 1000);
    assert.equal(Object.keys(surviving).length, 5000);
    // Concretely: the OLDEST of the 5000 one-shots (lastSeenAt=2000) is gone.
    assert.ok(!surviving["other-0"], "least-recently-seen one-shot should have been evicted");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCraftIncremental dedups when the header has not changed across runs", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-craft-"));
  try {
    const rootPath = path.join(tmp, "ws");
    const ts = Date.UTC(2026, 3, 5, 14, 10, 0);
    const filePath = await writeCraftSession({
      rootPath,
      sessionId: "260405-stable",
      headerOpts: { inputTokens: 50, outputTokens: 10, lastMessageAt: ts },
    });
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const res1 = await parseCraftIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res1.eventsAggregated, 1);

    const res2 = await parseCraftIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res2.eventsAggregated, 0);
    assert.equal(res2.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCraftIncremental skips entries with zero usage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-craft-"));
  try {
    const rootPath = path.join(tmp, "ws");
    const filePath = await writeCraftSession({
      rootPath,
      sessionId: "260405-empty",
      headerOpts: { inputTokens: 0, outputTokens: 0, lastMessageAt: Date.now() },
    });
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const res = await parseCraftIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 0);
    assert.equal(res.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveCraftSessionFiles returns empty when ~/.craft-agent missing", async () => {
  const result = resolveCraftSessionFiles({
    HOME: path.join(os.tmpdir(), "no-such-craft-home"),
    CRAFT_CONFIG_DIR: path.join(os.tmpdir(), "no-such-craft-dir"),
  });
  assert.deepEqual(result, []);
});

test("CRAFT_CONFIG_DIR redirects discovery to default workspaces folder", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-craft-"));
  try {
    const wsDir = path.join(tmp, "workspaces", "ws-1");
    await fs.mkdir(path.join(wsDir, "sessions", "260405-foo"), { recursive: true });
    await fs.writeFile(
      path.join(wsDir, "sessions", "260405-foo", "session.jsonl"),
      buildCraftSessionHeader({ id: "260405-foo", inputTokens: 1, outputTokens: 1, lastMessageAt: Date.now() }) + "\n",
      "utf8",
    );

    const files = resolveCraftSessionFiles({ CRAFT_CONFIG_DIR: tmp });
    assert.equal(files.length, 1);
    assert.ok(files[0].endsWith("session.jsonl"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveCraftWorkspaceRoots layers user-relocated workspaces from config.json", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-craft-"));
  try {
    const externalRoot = path.join(tmp, "external", "ws");
    await fs.mkdir(externalRoot, { recursive: true });
    const configPath = path.join(tmp, "config.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({ workspaces: [{ rootPath: externalRoot }] }),
      "utf8",
    );
    const roots = resolveCraftWorkspaceRoots({ CRAFT_CONFIG_DIR: tmp });
    assert.ok(roots.includes(externalRoot));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseCraftIncremental falls back to craft-unknown model when header.model missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-craft-"));
  try {
    const rootPath = path.join(tmp, "ws");
    const dir = path.join(rootPath, "sessions", "260405-nomodel");
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, "session.jsonl");
    await fs.writeFile(
      filePath,
      JSON.stringify({
        id: "260405-nomodel",
        lastMessageAt: Date.UTC(2026, 3, 5, 14, 10, 0),
        tokenUsage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      }) + "\n",
      "utf8",
    );
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const res = await parseCraftIncremental({ sessionFiles: [filePath], cursors, queuePath });
    assert.equal(res.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued[0].model, "craft-unknown");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental appends cumulative buckets across sessions", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const writeSession = async ({ sessionId, totalTokens, assistantMessageCount }) => {
      const sessionDir = path.join(tmp, "sessions", "encoded-cwd", sessionId);
      await fs.mkdir(sessionDir, { recursive: true });
      const signalsPath = path.join(sessionDir, "signals.json");
      await fs.writeFile(
        signalsPath,
        JSON.stringify({
          contextTokensUsed: totalTokens,
          assistantMessageCount,
          primaryModelId: "grok-build",
          lastActiveAt: "2026-04-05T14:10:00.000Z",
        }),
        "utf8",
      );
      return {
        sessionDir,
        signalsPath,
        summaryPath: path.join(sessionDir, "summary.json"),
        sessionId,
      };
    };

    const first = await writeSession({
      sessionId: "grok-session-a",
      totalTokens: 10,
      assistantMessageCount: 2,
    });
    const second = await writeSession({
      sessionId: "grok-session-b",
      totalTokens: 20,
      assistantMessageCount: 3,
    });

    const firstRun = await parseGrokBuildIncremental({
      sessions: [first],
      cursors,
      queuePath,
    });
    assert.equal(firstRun.eventsAggregated, 1);
    assert.equal(firstRun.bucketsQueued, 1);

    const secondRun = await parseGrokBuildIncremental({
      sessions: [first, second],
      cursors,
      queuePath,
    });
    assert.equal(secondRun.eventsAggregated, 1);
    assert.equal(secondRun.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.equal(queued[1].source, "grok");
    assert.equal(queued[1].model, "grok-build");
    assert.equal(queued[1].hour_start, "2026-04-05T14:00:00.000Z");
    assert.equal(queued[1].total_tokens, 30);
    assert.equal(queued[1].input_tokens, 24);
    assert.equal(queued[1].output_tokens, 6);
    assert.equal(queued[1].conversation_count, 5);

    const thirdRun = await parseGrokBuildIncremental({
      sessions: [first, second],
      cursors,
      queuePath,
    });
    assert.equal(thirdRun.eventsAggregated, 0);
    assert.equal(thirdRun.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental queues deltas for later snapshots of the same session", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-delta-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-long");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    const session = {
      sessionDir,
      signalsPath,
      summaryPath: path.join(sessionDir, "summary.json"),
      sessionId: "grok-session-long",
    };

    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 10_000,
        assistantMessageCount: 3,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:10:00.000Z",
      }),
      "utf8",
    );
    const firstRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(firstRun.eventsAggregated, 1);

    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 50_000,
        assistantMessageCount: 8,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:20:00.000Z",
      }),
      "utf8",
    );
    const secondRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(secondRun.eventsAggregated, 1);
    assert.equal(secondRun.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.equal(queued[0].total_tokens, 10_000);
    assert.equal(queued[1].total_tokens, 50_000);
    assert.equal(queued[1].input_tokens, 40_000);
    assert.equal(queued[1].output_tokens, 10_000);
    assert.equal(queued[1].conversation_count, 8);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-long"].totalTokens, 50_000);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental buckets Grok sessions by UTC half hour", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-halfhour-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const writeSession = async ({ sessionId, totalTokens, lastActiveAt }) => {
      const sessionDir = path.join(tmp, "sessions", "encoded-cwd", sessionId);
      await fs.mkdir(sessionDir, { recursive: true });
      const signalsPath = path.join(sessionDir, "signals.json");
      await fs.writeFile(
        signalsPath,
        JSON.stringify({
          contextTokensUsed: totalTokens,
          assistantMessageCount: 1,
          primaryModelId: "grok-build",
          lastActiveAt,
        }),
        "utf8",
      );
      return {
        sessionDir,
        signalsPath,
        summaryPath: path.join(sessionDir, "summary.json"),
        sessionId,
      };
    };

    const early = await writeSession({
      sessionId: "grok-session-early",
      totalTokens: 10,
      lastActiveAt: "2026-04-05T14:10:00.000Z",
    });
    const late = await writeSession({
      sessionId: "grok-session-late",
      totalTokens: 20,
      lastActiveAt: "2026-04-05T14:45:00.000Z",
    });

    const result = await parseGrokBuildIncremental({
      sessions: [early, late],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 2);
    assert.equal(result.bucketsQueued, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.equal(queued[0].hour_start, "2026-04-05T14:00:00.000Z");
    assert.equal(queued[1].hour_start, "2026-04-05T14:30:00.000Z");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental reads Grok updates metadata by event timestamp", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-updates-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-updates");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    const updatesPath = path.join(sessionDir, "updates.jsonl");
    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 90,
        assistantMessageCount: 2,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:50:00.000Z",
      }),
      "utf8",
    );
    await fs.writeFile(
      updatesPath,
      [
        JSON.stringify({
          method: "session/update",
          timestamp: 1775397900,
          params: { _meta: { totalTokens: 100, agentTimestampMs: Date.parse("2026-04-05T14:05:00.000Z"), eventId: "evt-1" } },
        }),
        JSON.stringify({
          method: "session/update",
          params: { _meta: { totalTokens: 100, agentTimestampMs: Date.parse("2026-04-05T14:06:00.000Z"), eventId: "evt-repeat" } },
        }),
        JSON.stringify({
          method: "session/update",
          params: { _meta: { totalTokens: 80, agentTimestampMs: Date.parse("2026-04-05T14:07:00.000Z"), eventId: "evt-drop" } },
        }),
        JSON.stringify({
          method: "session/update",
          params: { _meta: { totalTokens: 250, agentTimestampMs: Date.parse("2026-04-05T14:35:00.000Z"), eventId: "evt-2" } },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const result = await parseGrokBuildIncremental({
      sessions: [{ sessionDir, updatesPath, signalsPath, summaryPath: path.join(sessionDir, "summary.json"), sessionId: "grok-session-updates" }],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 2);
    assert.equal(result.bucketsQueued, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.equal(queued[0].hour_start, "2026-04-05T14:00:00.000Z");
    assert.equal(queued[0].total_tokens, 100);
    assert.equal(queued[0].conversation_count, 0);
    assert.equal(queued[1].hour_start, "2026-04-05T14:30:00.000Z");
    assert.equal(queued[1].total_tokens, 150);
    assert.equal(queued[1].input_tokens, 120);
    assert.equal(queued[1].output_tokens, 30);
    assert.equal(queued[1].conversation_count, 2);
    assert.equal(cursors.grok.version, 6);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-updates"].totalTokens, 250);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-updates"].source, "updates");
    assert.equal(cursors.grok.sessionSnapshots["grok-session-updates"].lastEventId, "evt-2");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental resumes Grok updates from the stored byte offset", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-offset-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-offset");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    const updatesPath = path.join(sessionDir, "updates.jsonl");
    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:50:00.000Z",
      }),
      "utf8",
    );
    const firstLine = JSON.stringify({
      method: "session/update",
      params: { _meta: { totalTokens: 100, agentTimestampMs: Date.parse("2026-04-05T14:05:00.000Z"), eventId: "evt-1" } },
    });
    await fs.writeFile(updatesPath, firstLine + "\n", "utf8");

    const session = { sessionDir, updatesPath, signalsPath, summaryPath: path.join(sessionDir, "summary.json"), sessionId: "grok-session-offset" };
    const firstRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(firstRun.eventsAggregated, 1);
    assert.equal(cursors.grok.updateOffsets[updatesPath].size, Buffer.byteLength(firstLine + "\n"));

    // Replace the consumed head with a same-length decoy event (totalTokens
    // 999). If the parser re-read from byte 0 it would aggregate the decoy;
    // resuming from the stored offset must only see the appended event.
    const decoy = JSON.stringify({
      method: "session/update",
      params: { _meta: { totalTokens: 999, agentTimestampMs: Date.parse("2026-04-05T14:06:00.000Z"), eventId: "evt-x" } },
    });
    assert.equal(decoy.length, firstLine.length);
    const appended = JSON.stringify({
      method: "session/update",
      params: { _meta: { totalTokens: 250, agentTimestampMs: Date.parse("2026-04-05T14:35:00.000Z"), eventId: "evt-2" } },
    });
    await fs.writeFile(updatesPath, decoy + "\n" + appended + "\n", "utf8");

    const secondRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(secondRun.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.equal(queued[1].hour_start, "2026-04-05T14:30:00.000Z");
    assert.equal(queued[1].total_tokens, 150);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-offset"].totalTokens, 250);
    assert.equal(
      cursors.grok.updateOffsets[updatesPath].size,
      Buffer.byteLength(decoy + "\n" + appended + "\n"),
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental re-reads a partial Grok updates line once it completes", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-partial-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-partial");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    const updatesPath = path.join(sessionDir, "updates.jsonl");
    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:50:00.000Z",
      }),
      "utf8",
    );

    const fullLine = JSON.stringify({
      method: "session/update",
      params: { _meta: { totalTokens: 100, agentTimestampMs: Date.parse("2026-04-05T14:05:00.000Z"), eventId: "evt-1" } },
    });
    // Simulate Grok still writing: only the first half of the JSON line, no "\n".
    const splitAt = Math.floor(fullLine.length / 2);
    await fs.writeFile(updatesPath, fullLine.slice(0, splitAt), "utf8");

    const session = { sessionDir, updatesPath, signalsPath, summaryPath: path.join(sessionDir, "summary.json"), sessionId: "grok-session-partial" };

    // First scan: partial line is unparseable, so nothing is aggregated AND the
    // stored offset must NOT advance past the partial tail (regression guard).
    const firstRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(firstRun.eventsAggregated, 0);
    assert.equal(cursors.grok.updateOffsets[updatesPath].size, 0);

    // Grok finishes writing the same line.
    await fs.writeFile(updatesPath, fullLine + "\n", "utf8");

    // Second scan: the now-complete line is parsed and queued (not skipped).
    const secondRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(secondRun.eventsAggregated, 1);
    assert.equal(cursors.grok.updateOffsets[updatesPath].size, Buffer.byteLength(fullLine + "\n"));
    assert.equal(cursors.grok.sessionSnapshots["grok-session-partial"].totalTokens, 100);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 100);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental re-reads truncated Grok updates without double counting", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-truncate-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-truncate");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    const updatesPath = path.join(sessionDir, "updates.jsonl");
    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T15:20:00.000Z",
      }),
      "utf8",
    );
    await fs.writeFile(
      updatesPath,
      [
        JSON.stringify({
          method: "session/update",
          params: { _meta: { totalTokens: 100, agentTimestampMs: Date.parse("2026-04-05T14:05:00.000Z"), eventId: "evt-1" } },
        }),
        JSON.stringify({
          method: "session/update",
          params: { _meta: { totalTokens: 250, agentTimestampMs: Date.parse("2026-04-05T14:35:00.000Z"), eventId: "evt-2" } },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const session = { sessionDir, updatesPath, signalsPath, summaryPath: path.join(sessionDir, "summary.json"), sessionId: "grok-session-truncate" };
    const firstRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(firstRun.eventsAggregated, 2);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-truncate"].totalTokens, 250);

    // Shrink the file (rotation/truncate): the parser must fall back to a
    // full re-read, and the session high-watermark must keep the replayed
    // cumulative totals from double counting.
    await fs.writeFile(
      updatesPath,
      JSON.stringify({
        method: "session/update",
        params: { _meta: { totalTokens: 300, agentTimestampMs: Date.parse("2026-04-05T15:05:00.000Z"), eventId: "evt-3" } },
      }) + "\n",
      "utf8",
    );

    const secondRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(secondRun.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    const last = queued[queued.length - 1];
    assert.equal(last.hour_start, "2026-04-05T15:00:00.000Z");
    assert.equal(last.total_tokens, 50);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-truncate"].totalTokens, 300);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental applies Grok compaction residual once", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-compaction-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-compact");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    const updatesPath = path.join(sessionDir, "updates.jsonl");
    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 50,
        totalTokensBeforeCompaction: 500,
        assistantMessageCount: 4,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T15:20:00.000Z",
      }),
      "utf8",
    );
    await fs.writeFile(
      updatesPath,
      JSON.stringify({
        method: "session/update",
        params: { _meta: { totalTokens: 100, agentTimestampMs: Date.parse("2026-04-05T14:05:00.000Z"), eventId: "evt-before-compact" } },
      }) + "\n",
      "utf8",
    );

    const session = { sessionDir, updatesPath, signalsPath, summaryPath: path.join(sessionDir, "summary.json"), sessionId: "grok-session-compact" };
    const firstRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(firstRun.eventsAggregated, 2);
    assert.equal(firstRun.bucketsQueued, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 2);
    assert.equal(queued[0].hour_start, "2026-04-05T14:00:00.000Z");
    assert.equal(queued[0].total_tokens, 100);
    assert.equal(queued[1].hour_start, "2026-04-05T15:00:00.000Z");
    assert.equal(queued[1].total_tokens, 450);
    assert.equal(queued[1].conversation_count, 4);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-compact"].totalTokens, 550);

    const secondRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(secondRun.eventsAggregated, 0);
    assert.equal(secondRun.bucketsQueued, 0);
    assert.equal((await readJsonLines(queuePath)).length, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental preserves zero current context after compaction", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-zero-context-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-zero-context");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 0,
        totalTokensBeforeCompaction: 500,
        totalTokens: 500,
        assistantMessageCount: 3,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T15:20:00.000Z",
      }),
      "utf8",
    );

    const result = await parseGrokBuildIncremental({
      sessions: [
        {
          sessionDir,
          signalsPath,
          summaryPath: path.join(sessionDir, "summary.json"),
          sessionId: "grok-session-zero-context",
        },
      ],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 1);
    assert.equal(result.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].hour_start, "2026-04-05T15:00:00.000Z");
    assert.equal(queued[0].total_tokens, 500);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-zero-context"].totalTokens, 500);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental upgrades legacy Grok cursor by rebuilding from updates", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-v2-cursor-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = {
      version: 1,
      files: {},
      updatedAt: null,
      grok: {
        // Legacy cursors used context-window watermarks. Migrating must
        // rebuild from disk (turn_completed when present; otherwise context
        // fallback) rather than keep the old undercount forever.
        version: 2,
        sessionSnapshots: {
          "grok-session-v2": {
            totalTokens: 250,
            messageCount: 2,
            model: "grok-build",
          },
        },
      },
    };
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-v2");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    const updatesPath = path.join(sessionDir, "updates.jsonl");
    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 200,
        assistantMessageCount: 2,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:50:00.000Z",
      }),
      "utf8",
    );
    await fs.writeFile(
      updatesPath,
      [
        JSON.stringify({ params: { _meta: { totalTokens: 100, agentTimestampMs: Date.parse("2026-04-05T14:05:00.000Z") } } }),
        JSON.stringify({ params: { _meta: { totalTokens: 250, agentTimestampMs: Date.parse("2026-04-05T14:35:00.000Z") } } }),
      ].join("\n") + "\n",
      "utf8",
    );

    const session = {
      sessionDir,
      updatesPath,
      signalsPath,
      summaryPath: path.join(sessionDir, "summary.json"),
      sessionId: "grok-session-v2",
    };
    const firstRun = await parseGrokBuildIncremental({
      sessions: [session],
      cursors,
      queuePath,
    });
    assert.ok(firstRun.eventsAggregated >= 1);
    assert.equal(cursors.grok.version, 6);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-v2"].totalTokens, 250);

    // Second sync must not double-count the rebuilt totals.
    const secondRun = await parseGrokBuildIncremental({
      sessions: [session],
      cursors,
      queuePath,
    });
    assert.equal(secondRun.eventsAggregated, 0);
    assert.equal(secondRun.bucketsQueued, 0);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-v2"].totalTokens, 250);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental baselines legacy Grok seenSessions before counting new growth", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-legacy-seen-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = {
      version: 1,
      files: {},
      updatedAt: null,
      grok: {
        seenSessions: ["grok-session-legacy"],
        updatedAt: "2026-04-05T14:00:00.000Z",
      },
    };
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-legacy");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 500,
        assistantMessageCount: 5,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:10:00.000Z",
      }),
      "utf8",
    );

    const firstRun = await parseGrokBuildIncremental({
      sessions: [{ sessionDir, signalsPath, summaryPath: path.join(sessionDir, "summary.json"), sessionId: "grok-session-legacy" }],
      cursors,
      queuePath,
    });

    assert.equal(firstRun.eventsAggregated, 0);
    assert.equal(firstRun.bucketsQueued, 0);
    assert.deepEqual(await readJsonLines(queuePath), []);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-legacy"].totalTokens, 500);

    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 750,
        assistantMessageCount: 7,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:40:00.000Z",
      }),
      "utf8",
    );

    const secondRun = await parseGrokBuildIncremental({
      sessions: [{ sessionDir, signalsPath, summaryPath: path.join(sessionDir, "summary.json"), sessionId: "grok-session-legacy" }],
      cursors,
      queuePath,
    });

    assert.equal(secondRun.eventsAggregated, 1);
    assert.equal(secondRun.bucketsQueued, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].hour_start, "2026-04-05T14:30:00.000Z");
    assert.equal(queued[0].total_tokens, 250);
    assert.equal(queued[0].input_tokens, 200);
    assert.equal(queued[0].output_tokens, 50);
    assert.equal(queued[0].conversation_count, 2);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-legacy"].totalTokens, 750);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental preserves legacy baseline marker across zero-token sync", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-legacy-zero-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = {
      version: 1,
      files: {},
      updatedAt: null,
      grok: {
        seenSessions: ["grok-session-delayed"],
        updatedAt: "2026-04-05T14:00:00.000Z",
      },
    };
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-delayed");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    const session = {
      sessionDir,
      signalsPath,
      summaryPath: path.join(sessionDir, "summary.json"),
      sessionId: "grok-session-delayed",
    };

    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 0,
        assistantMessageCount: 0,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:10:00.000Z",
      }),
      "utf8",
    );

    const zeroRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(zeroRun.eventsAggregated, 0);
    assert.equal(zeroRun.bucketsQueued, 0);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-delayed"].legacySeen, true);

    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 420,
        assistantMessageCount: 4,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:20:00.000Z",
      }),
      "utf8",
    );

    const baselineRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.equal(baselineRun.eventsAggregated, 0);
    assert.equal(baselineRun.bucketsQueued, 0);
    assert.deepEqual(await readJsonLines(queuePath), []);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-delayed"].totalTokens, 420);

    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 750,
        assistantMessageCount: 7,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:40:00.000Z",
      }),
      "utf8",
    );

    const growthRun = await parseGrokBuildIncremental({ sessions: [session], cursors, queuePath });
    assert.ok(growthRun.eventsAggregated > 0);
    assert.equal(growthRun.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].hour_start, "2026-04-05T14:30:00.000Z");
    assert.equal(queued[0].total_tokens, 330);
    assert.equal(queued[0].input_tokens, 264);
    assert.equal(queued[0].output_tokens, 66);
    assert.equal(cursors.grok.sessionSnapshots["grok-session-delayed"].totalTokens, 750);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveGrokBuildSessions includes sessions with updates only", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-resolve-"));
  try {
    const grokHome = path.join(tmp, ".grok");
    const sessionDir = path.join(grokHome, "sessions", "encoded-cwd", "grok-session-updates-only");
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(path.join(sessionDir, "updates.jsonl"), "\n", "utf8");

    const sessions = resolveGrokBuildSessions({ GROK_HOME: grokHome });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].sessionId, "grok-session-updates-only");
    assert.equal(sessions[0].updatesPath, path.join(sessionDir, "updates.jsonl"));
    assert.equal(sessions[0].signalsPath, path.join(sessionDir, "signals.json"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseGrokBuildIncremental does not mark zero-token sessions as seen", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-grok-zero-"));
  try {
    const sessionDir = path.join(tmp, "sessions", "encoded-cwd", "grok-session-zero");
    await fs.mkdir(sessionDir, { recursive: true });
    const signalsPath = path.join(sessionDir, "signals.json");
    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 0,
        assistantMessageCount: 0,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:10:00.000Z",
      }),
      "utf8",
    );

    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const session = { sessionDir, signalsPath, summaryPath: path.join(sessionDir, "summary.json"), sessionId: "grok-session-zero" };

    const firstRun = await parseGrokBuildIncremental({
      sessions: [session],
      cursors,
      queuePath,
    });
    assert.equal(firstRun.eventsAggregated, 0);
    assert.deepEqual(cursors.grok.seenSessions, []);

    await fs.writeFile(
      signalsPath,
      JSON.stringify({
        contextTokensUsed: 42,
        assistantMessageCount: 2,
        primaryModelId: "grok-build",
        lastActiveAt: "2026-04-05T14:20:00.000Z",
      }),
      "utf8",
    );

    const secondRun = await parseGrokBuildIncremental({
      sessions: [session],
      cursors,
      queuePath,
    });
    assert.equal(secondRun.eventsAggregated, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].total_tokens, 42);
    assert.deepEqual(cursors.grok.seenSessions, ["grok-session-zero"]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental bills only newly added context per planner call", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-"));
  try {
    const transcriptPath = path.join(tmp, "transcript.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const modelSelection = "changed setting `Model Selection` from Auto to Gemini 3.5 Flash.\n";
    const userA = "u".repeat(40);
    const modelContentA = modelSelection + userA;
    const toolResult = "r".repeat(80);
    const answerA = "a".repeat(20);
    const thinkingA = "t".repeat(12);
    const userB = "b".repeat(40);
    const answerB = "c".repeat(20);
    const thinkingB = "d".repeat(12);

    const lines = [
      { type: "USER_INPUT", created_at: "2026-04-05T14:00:00.000Z", content: modelContentA },
      { type: "TOOL_RESULT", created_at: "2026-04-05T14:01:00.000Z", content: toolResult },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-04-05T14:02:00.000Z",
        content: answerA,
        thinking: thinkingA,
      },
      { type: "USER_INPUT", created_at: "2026-04-05T14:03:00.000Z", content: userB },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-04-05T14:04:00.000Z",
        content: answerB,
        thinking: thinkingB,
      },
    ];
    await fs.writeFile(transcriptPath, lines.map((line) => JSON.stringify(line)).join("\n"));

    const result = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 2);
    assert.equal(result.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "antigravity");
    assert.equal(queued[0].model, "gemini-3.5-flash");
    // Planner 1 input = USER_INPUT + TOOL_RESULT (all context up to it).
    // Planner 2 input = previous assistant content (answerA) + new USER_INPUT (userB),
    // NOT the full history again — this is the O(N) vs prior O(N^2) fix.
    const firstInput = antigravityTestTokens(modelContentA) + antigravityTestTokens(toolResult);
    const secondInput = antigravityTestTokens(answerA) + antigravityTestTokens(userB);
    assert.equal(queued[0].input_tokens, firstInput + secondInput);
    assert.equal(queued[0].output_tokens, 10);
    assert.equal(queued[0].reasoning_output_tokens, 6);
    assert.equal(queued[0].conversation_count, 2);
    // total_tokens = sum of every column (matches Codebuddy / Kilocode / OMP / Hermes).
    assert.equal(
      queued[0].total_tokens,
      queued[0].input_tokens + queued[0].output_tokens + queued[0].reasoning_output_tokens,
    );
    assert.equal(queued[0].billable_total_tokens, queued[0].total_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental delta billing is O(N), not O(N^2)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-on2-"));
  try {
    const transcriptPath = path.join(tmp, "transcript.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    // 10 turns of (USER_INPUT, PLANNER_RESPONSE) with identical token cost per event.
    // Old behavior: input_tokens ≈ sum(1..N) * unit  (quadratic)
    // New behavior: input_tokens ≈ N * unit          (linear)
    const turns = 10;
    const userUnit = "u".repeat(40); // 10 tokens
    const plannerUnit = "a".repeat(40); // 10 tokens (output AND becomes next-turn input)
    const userUnitTokens = antigravityTestTokens(userUnit);
    const plannerUnitTokens = antigravityTestTokens(plannerUnit);
    assert.equal(userUnitTokens, 10);
    assert.equal(plannerUnitTokens, 10);

    const lines = [];
    let t = Date.parse("2026-04-05T14:00:00.000Z");
    const modelLead =
      "changed setting `Model Selection` from Auto to Gemini 3.5 Flash.\n" + userUnit;
    for (let i = 0; i < turns; i++) {
      lines.push({
        type: "USER_INPUT",
        created_at: new Date(t).toISOString(),
        content: i === 0 ? modelLead : userUnit,
      });
      t += 60_000;
      lines.push({
        type: "PLANNER_RESPONSE",
        created_at: new Date(t).toISOString(),
        content: plannerUnit,
      });
      t += 60_000;
    }
    await fs.writeFile(transcriptPath, lines.map((l) => JSON.stringify(l)).join("\n"));

    await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    const queued = await readJsonLines(queuePath);
    const totalInput = queued.reduce((sum, row) => sum + (row.input_tokens || 0), 0);

    // Linear upper bound: first-turn input (modelLead tokens) + (N-1) turns of
    // (planner_unit + user_unit). Far below the quadratic ~N^2/2 * unit blow-up.
    const firstTurnInput = antigravityTestTokens(modelLead);
    const expected = firstTurnInput + (turns - 1) * (plannerUnitTokens + userUnitTokens);
    assert.equal(totalInput, expected);
    // Sanity: assert it really is linear, not quadratic.
    const quadraticLowerBound = userUnitTokens * (turns * (turns + 1)) / 2;
    assert.ok(
      totalInput < quadraticLowerBound,
      `expected linear billing (${totalInput}) < quadratic floor (${quadraticLowerBound})`,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental counts old context for newly appended planner response", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-incremental-"));
  try {
    const transcriptPath = path.join(tmp, "transcript.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const firstLines = [
      {
        type: "USER_INPUT",
        created_at: "2026-04-05T14:00:00.000Z",
        content:
          "changed setting `Model Selection` from Auto to Gemini 3.5 Flash.\n" +
          "u".repeat(40),
      },
    ];
    await fs.writeFile(
      transcriptPath,
      firstLines.map((line) => JSON.stringify(line)).join("\n"),
    );

    const first = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(first.eventsAggregated, 0);

    const nextLines = [
      ...firstLines,
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-04-05T14:02:00.000Z",
        content: "a".repeat(20),
      },
    ];
    await fs.writeFile(
      transcriptPath,
      nextLines.map((line) => JSON.stringify(line)).join("\n"),
    );

    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(second.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "gemini-3.5-flash");
    assert.equal(queued[0].input_tokens, antigravityTestTokens(firstLines[0].content));
    assert.equal(queued[0].output_tokens, 5);
    assert.equal(queued[0].total_tokens, queued[0].input_tokens + queued[0].output_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("listAntigravitySessionFiles discovers transcripts across sibling 2.0 brain dirs", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-brain-dirs-"));
  try {
    const legacyTranscript = path.join(
      tmp,
      "antigravity",
      "brain",
      "session-legacy",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const ideTranscript = path.join(
      tmp,
      "antigravity-ide",
      "brain",
      "session-ide",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const insidersTranscript = path.join(
      tmp,
      "antigravity-insiders",
      "brain",
      "session-insiders",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const cliTranscript = path.join(
      tmp,
      "antigravity-cli",
      "brain",
      "session-cli",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    for (const p of [legacyTranscript, ideTranscript, insidersTranscript, cliTranscript]) {
      await fs.mkdir(path.dirname(p), { recursive: true });
      await fs.writeFile(p, "");
    }

    const dirs = [
      path.join(tmp, "antigravity", "brain"),
      path.join(tmp, "antigravity-ide", "brain"),
      path.join(tmp, "antigravity-insiders", "brain"),
      path.join(tmp, "antigravity-cli", "brain"),
      path.join(tmp, "antigravity-missing", "brain"),
    ];
    const results = await Promise.all(dirs.map((d) => listAntigravitySessionFiles(d)));
    const all = results.flat();

    assert.deepEqual(
      all.sort(),
      [cliTranscript, ideTranscript, insidersTranscript, legacyTranscript].sort(),
    );
    assert.deepEqual(results[4], []);

    const inventory = await listAntigravityTranscriptsWithStatus(tmp);
    assert.deepEqual(inventory.files.sort(), all.sort());
    assert.equal(inventory.complete, true);

    await fs.rm(path.join(tmp, "antigravity-cli"), { recursive: true, force: true });
    const partialInventory = await listAntigravityTranscriptsWithStatus(
      tmp,
      new Set([cliTranscript]),
    );
    assert.deepEqual(
      partialInventory.files.sort(),
      [legacyTranscript, ideTranscript, insidersTranscript].sort(),
    );
    assert.equal(partialInventory.complete, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental does not skip append after trailing newline", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-trailing-newline-"));
  try {
    const transcriptPath = path.join(tmp, "transcript.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const firstLine = {
      type: "USER_INPUT",
      created_at: "2026-04-05T14:00:00.000Z",
      content:
        "changed setting `Model Selection` from Auto to Gemini 3.5 Flash.\n" +
        "u".repeat(40),
    };
    await fs.writeFile(transcriptPath, `${JSON.stringify(firstLine)}\n`);

    const first = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(first.eventsAggregated, 0);
    assert.equal(cursors.files[transcriptPath].lastLine, 1);

    const plannerLine = {
      type: "PLANNER_RESPONSE",
      created_at: "2026-04-05T14:02:00.000Z",
      content: "a".repeat(20),
    };
    await fs.writeFile(
      transcriptPath,
      `${JSON.stringify(firstLine)}\n${JSON.stringify(plannerLine)}\n`,
    );

    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(second.eventsAggregated, 1);
    assert.equal(cursors.files[transcriptPath].lastLine, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "gemini-3.5-flash");
    assert.equal(queued[0].input_tokens, antigravityTestTokens(firstLine.content));
    assert.equal(queued[0].output_tokens, 5);
    assert.equal(queued[0].total_tokens, queued[0].input_tokens + queued[0].output_tokens);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental does not advance cursor over partial JSON line", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-partial-json-"));
  try {
    const transcriptPath = path.join(tmp, "transcript.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const firstLine = {
      type: "USER_INPUT",
      created_at: "2026-04-05T14:00:00.000Z",
      content: "changed setting `Model Selection` from Auto to Gemini 3.5 Flash.",
    };
    const plannerLine = {
      type: "PLANNER_RESPONSE",
      created_at: "2026-04-05T14:02:00.000Z",
      content: "a".repeat(20),
    };

    await fs.writeFile(
      transcriptPath,
      `${JSON.stringify(firstLine)}\n${JSON.stringify(plannerLine).slice(0, -4)}`,
    );
    const first = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(first.eventsAggregated, 0);
    assert.equal(cursors.files[transcriptPath].lastLine, 1);

    await fs.writeFile(
      transcriptPath,
      `${JSON.stringify(firstLine)}\n${JSON.stringify(plannerLine)}\n`,
    );
    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(second.eventsAggregated, 1);
    assert.equal(cursors.files[transcriptPath].lastLine, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "gemini-3.5-flash");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental uses CJK-aware token estimates", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-cjk-"));
  try {
    const transcriptPath = path.join(tmp, "transcript.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    const prompt =
      "changed setting `Model Selection` from Auto to Gemini 3.5 Flash.\n检查本项目对 antigravity 的用量";
    const answer = "完成检查";
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-04-05T14:00:00.000Z",
          content: prompt,
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-04-05T14:02:00.000Z",
          content: answer,
        }),
      ].join("\n"),
    );

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].input_tokens, antigravityTestTokens(prompt));
    assert.equal(queued[0].output_tokens, antigravityTestTokens(answer));
    assert.ok(queued[0].input_tokens > Math.ceil(prompt.length / 4));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental preserves unknown model as visible usage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-unknown-model-"));
  try {
    const transcriptPath = path.join(tmp, "transcript.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-04-05T14:00:00.000Z",
          content: "regular prompt without model settings",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-04-05T14:02:00.000Z",
          content: "answer",
        }),
      ].join("\n"),
    );

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "antigravity-unknown");
    assert.ok(queued[0].total_tokens > 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental normalizes non-Flash model settings without defaulting", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-model-settings-"));
  try {
    const transcriptPath = path.join(tmp, "transcript.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-04-05T14:00:00.000Z",
          content: "changed setting `Model Selection` from Auto to Claude Haiku 4.6 (Thinking).",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-04-05T14:02:00.000Z",
          content: "answer",
        }),
      ].join("\n"),
    );

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "claude-haiku-4.6");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental falls back to settings.json model", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-settings-"));
  try {
    // Path: …/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl
    // readAntigravityDefaultModel walks 5 levels up to antigravity-cli/ for settings.json
    const traceDir = path.join(tmp, "antigravity-cli", "brain", "session-id", ".system_generated", "logs");
    await fs.mkdir(traceDir, { recursive: true });
    const transcriptPath = path.join(traceDir, "transcript.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");

    // Write settings.json at the variant root (5 levels up from transcript)
    await fs.writeFile(
      path.join(tmp, "antigravity-cli", "settings.json"),
      JSON.stringify({ model: "Claude Sonnet 4" }),
    );

    // Transcript with no model-selection event — must fall back to settings.json
    const cursors = { version: 1, files: {}, updatedAt: null };
    await fs.writeFile(
      transcriptPath,
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-04-05T14:00:00.000Z",
          content: "a regular prompt",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-04-05T14:02:00.000Z",
          content: "the answer",
        }),
      ].join("\n"),
    );

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].model, "claude-sonnet-4");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

for (const eventType of ["USER_INPUT", "USER_SETTINGS_CHANGE"]) {
  test(`parseAntigravityIncremental transcript model change overrides settings.json fallback (${eventType})`, async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-settings-ovr-"));
    try {
      const traceDir = path.join(tmp, "antigravity-cli", "brain", "session-id", ".system_generated", "logs");
      await fs.mkdir(traceDir, { recursive: true });
      const transcriptPath = path.join(traceDir, "transcript.jsonl");
      const queuePath = path.join(tmp, "queue.jsonl");

      await fs.writeFile(
        path.join(tmp, "antigravity-cli", "settings.json"),
        JSON.stringify({ model: "Claude Sonnet 4" }),
      );

      const cursors = { version: 1, files: {}, updatedAt: null };
      await fs.writeFile(
        transcriptPath,
        [
          JSON.stringify({
            type: eventType,
            created_at: "2026-04-05T14:00:00.000Z",
            content: "changed setting `Model Selection` from Auto to Claude Haiku 4.6 (Thinking).",
          }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            created_at: "2026-04-05T14:02:00.000Z",
            content: "answer",
          }),
        ].join("\n"),
      );

      await parseAntigravityIncremental({
        sessionFiles: [transcriptPath],
        cursors,
        queuePath,
      });

      const queued = await readJsonLines(queuePath);
      assert.equal(queued.length, 1);
      assert.equal(queued[0].model, "claude-haiku-4.6");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
}

function encodeAntigravityTestVarint(val) {
  const bytes = [];
  let n = val;
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  bytes.push(n & 0x7f);
  return Buffer.from(bytes);
}
function encodeAntigravityTestTag(f, wire) {
  return encodeAntigravityTestVarint((f << 3) | wire);
}
function encodeAntigravityTestLd(f, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([encodeAntigravityTestTag(f, 2), encodeAntigravityTestVarint(b.length), b]);
}
function encodeAntigravityTestVi(f, val) {
  return Buffer.concat([encodeAntigravityTestTag(f, 0), encodeAntigravityTestVarint(val)]);
}

function buildAntigravityTestProto({
  model,
  contextTokens,
  lastStepIndex,
  modelEnum,
  uncachedInput,
  cachedInput,
  outputTokens,
  textOutput,
  reasoningOutput,
}) {
  const parts = [];
  if (model) parts.push(encodeAntigravityTestLd(19, model));
  if (Number.isFinite(contextTokens)) {
    const f1 = encodeAntigravityTestVi(1, contextTokens);
    const f10 = encodeAntigravityTestLd(10, f1);
    const f9 = encodeAntigravityTestLd(9, f10);
    parts.push(f9);
  }
  if (
    Number.isFinite(modelEnum) ||
    Number.isFinite(uncachedInput) ||
    Number.isFinite(cachedInput) ||
    Number.isFinite(outputTokens) ||
    Number.isFinite(textOutput) ||
    Number.isFinite(reasoningOutput)
  ) {
    const f4Parts = [];
    if (Number.isFinite(modelEnum)) f4Parts.push(encodeAntigravityTestVi(1, modelEnum));
    if (Number.isFinite(uncachedInput)) f4Parts.push(encodeAntigravityTestVi(2, uncachedInput));
    if (Number.isFinite(outputTokens)) f4Parts.push(encodeAntigravityTestVi(3, outputTokens));
    if (Number.isFinite(cachedInput)) f4Parts.push(encodeAntigravityTestVi(5, cachedInput));
    if (Number.isFinite(textOutput)) f4Parts.push(encodeAntigravityTestVi(10, textOutput));
    if (Number.isFinite(reasoningOutput)) f4Parts.push(encodeAntigravityTestVi(9, reasoningOutput));
    parts.push(encodeAntigravityTestLd(4, Buffer.concat(f4Parts)));
  }
  if (lastStepIndex != null) {
    const k = encodeAntigravityTestLd(1, "last_step_index");
    const v = encodeAntigravityTestLd(2, String(lastStepIndex));
    parts.push(encodeAntigravityTestLd(20, Buffer.concat([k, v])));
  }
  return encodeAntigravityTestLd(1, Buffer.concat(parts));
}

async function setupAntigravitySqliteSession(tmp, { convId = "conv-123", protos, lines } = {}) {
  const brainDir = path.join(
    tmp,
    "antigravity",
    "brain",
    convId,
    ".system_generated",
    "logs",
  );
  const convDir = path.join(tmp, "antigravity", "conversations");
  await fs.mkdir(brainDir, { recursive: true });
  await fs.mkdir(convDir, { recursive: true });
  const transcriptPath = path.join(brainDir, "transcript.jsonl");
  const dbPath = path.join(convDir, `${convId}.db`);
  sqliteCli.execFileSync("sqlite3", [
    dbPath,
    "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);",
  ]);
  if (Array.isArray(protos) && protos.length > 0) {
    const values = protos
      .map((proto, idx) => `(${idx}, X'${proto.toString("hex")}')`)
      .join(", ");
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO gen_metadata (idx, data) VALUES ${values};`,
    ]);
  }
  if (Array.isArray(lines)) {
    await fs.writeFile(transcriptPath, lines.map((line) => JSON.stringify(line)).join("\n"));
  }
  return {
    transcriptPath,
    dbPath,
    queuePath: path.join(tmp, "queue.jsonl"),
  };
}

function antigravityPlannerLines(turns) {
  const lines = [];
  for (const turn of turns) {
    lines.push({
      type: "USER_INPUT",
      step_index: turn.userStep,
      created_at: turn.userAt,
      content: turn.userContent,
    });
    lines.push({
      type: "PLANNER_RESPONSE",
      step_index: turn.plannerStep,
      created_at: turn.plannerAt,
      content: turn.plannerContent,
      thinking: turn.thinking,
    });
  }
  return lines;
}

test("resolveAntigravityDbPath maps brain transcript logs to conversations database", () => {
  const transcriptPath =
    "/Users/test/.gemini/antigravity/brain/session-abc-123/.system_generated/logs/transcript.jsonl";
  const expectedDb = path.join(
    "/Users/test/.gemini/antigravity",
    "conversations",
    "session-abc-123.db",
  );
  assert.equal(resolveAntigravityDbPath(transcriptPath), expectedDb);
  assert.equal(resolveAntigravityDbPath("/var/tmp/other.jsonl"), null);
});

test("Antigravity backfills native-only steps once and keeps their history when the transcript catches up", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-native-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
    protos: [buildAntigravityTestProto({
      model: "gemini-3.8-flash", lastStepIndex: 0, uncachedInput: 20, outputTokens: 5,
    })],
  });
  const created = encodeAntigravityTestLd(1, encodeAntigravityTestVi(1, Date.parse("2026-04-05T13:00:00Z") / 1000));
  const usage = encodeAntigravityTestLd(9, Buffer.concat([
    encodeAntigravityTestVi(2, 20),
    encodeAntigravityTestVi(3, 5),
    encodeAntigravityTestVi(4, 7),
    encodeAntigravityTestVi(5, 13),
    encodeAntigravityTestVi(9, 2),
    encodeAntigravityTestVi(10, 3),
  ]));
  const generation = encodeAntigravityTestLd(20, Buffer.alloc(0));
  const metadata = Buffer.concat([created, usage, generation]).toString("hex");
  const fork = encodeAntigravityTestLd(20, encodeAntigravityTestLd(4, "12345678-1234-4321-b234-123456789abc"));
  const borrowed = Buffer.concat([created, usage, fork]).toString("hex");
  sqliteCli.execFileSync("sqlite3", [dbPath,
    `CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    INSERT INTO steps VALUES (1, 15, 3, X'${metadata}'),
      (2, 15, 1, X'${metadata}'), (3, 15, 3, X'${borrowed}');`,
  ]);
  const cursors = { files: {} };
  const sync = async () => parseAntigravityIncremental({
    sessionFiles: (await listAntigravityTranscriptsWithStatus(tmp)).files, cursors, queuePath,
  });
  await sync();
  const key = bucketKey("antigravity", "gemini-3.8-flash", "2026-04-05T13:00:00.000Z");
  const first = cursors.hourly.buckets[key].totals;
  assert.equal(first.total_tokens, 45);
  assert.equal(first.cache_creation_input_tokens, 7);
  assert.equal(first.reasoning_output_tokens, 2);
  const queue = await fs.readFile(queuePath, "utf8");
  assert.equal((await sync()).bucketsQueued, 0);
  assert.equal(await fs.readFile(queuePath, "utf8"), queue);

  const exported = JSON.stringify({
    type: "PLANNER_RESPONSE", status: "DONE", step_index: 1,
    created_at: "2026-04-05T13:00:00Z", model: "gemini-3.8-flash",
    input_tokens: 20, output_tokens: 5, cache_read_tokens: 13, cache_write_tokens: 7,
  }) + "\n";
  await fs.writeFile(path.join(path.dirname(transcriptPath), "transcript_full.jsonl"), exported);
  await sync();
  assert.deepEqual(cursors.hourly.buckets[key].totals, first);

  await fs.writeFile(transcriptPath, exported + exported);
  await sync();
  assert.deepEqual(cursors.hourly.buckets[key].totals, first);
  assert.equal(Object.keys(cursors.files).length, 1);
  assert.equal((await sync()).bucketsQueued, 0);
});

// A fork or /btw side question starts as a copy of its parent: every parent
// step (mostly cleared, status 5) plus the parent's generation metadata. Only
// the origin cascade may bill those generations.
test("Antigravity never bills a fork for the generations it inherited from its parent", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-fork-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const child = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  const parent = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
  const model = "gemini-3.8-flash";
  const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
    convId: child,
    protos: [
      buildAntigravityTestProto({ model, lastStepIndex: 0, uncachedInput: 1000, cachedInput: 9000, outputTokens: 50 }),
      buildAntigravityTestProto({ model, lastStepIndex: 2, uncachedInput: 2000, cachedInput: 18000, outputTokens: 60 }),
      buildAntigravityTestProto({ model, lastStepIndex: 4, uncachedInput: 30, cachedInput: 70, outputTokens: 5 }),
      buildAntigravityTestProto({ model, lastStepIndex: 6, uncachedInput: 40, cachedInput: 60, outputTokens: 7 }),
    ],
  });
  const step = ({ input, cached, output, generationIndex, origin }) => Buffer.concat([
    encodeAntigravityTestLd(1, encodeAntigravityTestVi(1, Date.parse("2026-04-05T13:00:00Z") / 1000)),
    encodeAntigravityTestLd(9, Buffer.concat([
      encodeAntigravityTestVi(2, input), encodeAntigravityTestVi(3, output), encodeAntigravityTestVi(5, cached),
    ])),
    encodeAntigravityTestLd(20, Buffer.concat([
      // proto3 omits a zero generation index, as the first copied step does.
      ...(generationIndex ? [encodeAntigravityTestVi(3, generationIndex)] : []),
      encodeAntigravityTestLd(4, origin),
    ])),
  ]).toString("hex");
  sqliteCli.execFileSync("sqlite3", [dbPath,
    `CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    INSERT INTO steps VALUES
      (1, 15, 5, X'${step({ input: 1000, cached: 9000, output: 50, generationIndex: 0, origin: parent })}'),
      (3, 15, 3, X'${step({ input: 2000, cached: 18000, output: 60, generationIndex: 1, origin: parent })}'),
      (5, 15, 3, X'${step({ input: 30, cached: 70, output: 5, generationIndex: 2, origin: child })}'),
      (7, 15, 5, X'${step({ input: 40, cached: 60, output: 7, generationIndex: 3, origin: child })}');`,
  ]);
  const cursors = { files: {} };
  const sync = async () => parseAntigravityIncremental({
    sessionFiles: (await listAntigravityTranscriptsWithStatus(tmp)).files, cursors, queuePath,
  });
  const key = bucketKey("antigravity", model, "2026-04-05T13:00:00.000Z");
  const own = 30 + 70 + 5 + 40 + 60 + 7;

  await sync();
  assert.equal(cursors.hourly.buckets[key].totals.total_tokens, own);
  assert.equal(cursors.hourly.buckets[key].totals.conversation_count, 2);
  assert.equal((await sync()).bucketsQueued, 0);

  // A transcript that also exports the copied turns must not revive them.
  const line = (stepIndex) => JSON.stringify({
    type: "PLANNER_RESPONSE", step_index: stepIndex, created_at: "2026-04-05T13:00:00Z", model, content: "reply",
  });
  await fs.writeFile(transcriptPath, [1, 3, 5].map(line).join("\n") + "\n");
  await sync();
  assert.equal(cursors.hourly.buckets[key].totals.total_tokens, own);
  assert.equal(cursors.hourly.buckets[key].totals.conversation_count, 2);

  // A cursor written before the fix carries the parent's history in its ledger.
  const [file] = Object.keys(cursors.files);
  const inherited = { input_tokens: 3000, cached_input_tokens: 27000, output_tokens: 110, total_tokens: 30110,
    billable_total_tokens: 30110, conversation_count: 2 };
  const [ledger] = Object.values(cursors.files[file].contributions);
  for (const [field, value] of Object.entries(inherited)) {
    ledger.totals[field] += value;
    cursors.hourly.buckets[key].totals[field] += value;
  }
  // The inflated totals are what that sync last queued.
  cursors.hourly.buckets[key].queuedKey = "pre-fix";
  cursors.files[file].extractorRevision = 3;
  assert.equal((await sync()).bucketsQueued, 1);
  assert.equal(cursors.files[file].extractorRevision, ANTIGRAVITY_EXTRACTOR_REVISION);
  assert.equal(cursors.hourly.buckets[key].totals.total_tokens, own);
  assert.equal(cursors.hourly.buckets[key].totals.cached_input_tokens, 130);
  const queued = (await fs.readFile(queuePath, "utf8")).trim().split("\n").map((row) => JSON.parse(row)).at(-1);
  assert.equal(queued.total_tokens, own);
  assert.equal((await sync()).bucketsQueued, 0);
});

test("Antigravity keeps an unlinked generation that one of the session's own steps references", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-unlinked-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const child = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  const parent = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
  const model = "gemini-3.8-flash";
  const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
    convId: child,
    // Neither generation carries a step link, so only step references place them.
    protos: [
      buildAntigravityTestProto({ model, uncachedInput: 30, cachedInput: 70, outputTokens: 5 }),
      buildAntigravityTestProto({ model, uncachedInput: 1000, cachedInput: 9000, outputTokens: 50 }),
    ],
  });
  await fs.writeFile(transcriptPath, "");
  const step = (origin, generationIndex) => Buffer.concat([
    encodeAntigravityTestLd(1, encodeAntigravityTestVi(1, Date.parse("2026-04-05T13:00:00Z") / 1000)),
    encodeAntigravityTestLd(20, Buffer.concat([
      ...(generationIndex ? [encodeAntigravityTestVi(3, generationIndex)] : []),
      encodeAntigravityTestLd(4, origin),
    ])),
  ]).toString("hex");
  sqliteCli.execFileSync("sqlite3", [dbPath,
    `CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    INSERT INTO steps VALUES
      (1, 15, 5, X'${step(parent, 0)}'), (3, 15, 5, X'${step(parent, 1)}'), (5, 15, 5, X'${step(child, 0)}');`,
  ]);
  const database = readAntigravityConversationDb(dbPath);
  // A copied step that omits its index defaults to 0, the index the session's
  // own step names; generation 1 is referenced by a copied step alone.
  assert.equal(database.generations.size, 1);
  assert.equal([...database.generations.values()][0].uncachedInput, 30);
});

test("Antigravity completed borrowed step omitting generation index does not drop owned unlinked generation 0", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-borrowed-completed-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const child = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  const parent = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
  const model = "gemini-3.8-flash";
  const ts = "2026-04-05T13:00:00Z";
  const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
    convId: child,
    // Neither generation carries a step link, so generation 0 is placed only by step references.
    protos: [
      buildAntigravityTestProto({ model, uncachedInput: 30, cachedInput: 70, outputTokens: 5 }),
      buildAntigravityTestProto({ model, uncachedInput: 1000, cachedInput: 9000, outputTokens: 50 }),
    ],
  });
  await fs.writeFile(transcriptPath, "");
  const step = ({ origin, generationIndex, input, cached, output }) => Buffer.concat([
    encodeAntigravityTestLd(1, encodeAntigravityTestVi(1, Date.parse(ts) / 1000)),
    ...(input != null ? [encodeAntigravityTestLd(9, Buffer.concat([
      encodeAntigravityTestVi(2, input), encodeAntigravityTestVi(3, output), encodeAntigravityTestVi(5, cached),
    ]))] : []),
    encodeAntigravityTestLd(20, Buffer.concat([
      ...(generationIndex ? [encodeAntigravityTestVi(3, generationIndex)] : []),
      encodeAntigravityTestLd(4, origin),
    ])),
  ]).toString("hex");
  sqliteCli.execFileSync("sqlite3", [dbPath,
    `CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    INSERT INTO steps VALUES
      (1, 15, 3, X'${step({ origin: parent, generationIndex: 0, input: 1000, cached: 9000, output: 50 })}'),
      (3, 15, 3, X'${step({ origin: parent, generationIndex: 1, input: 1000, cached: 9000, output: 50 })}'),
      (5, 15, 3, X'${step({ origin: child, generationIndex: 0, input: 30, cached: 70, output: 5 })}');`,
  ]);
  const database = readAntigravityConversationDb(dbPath);
  assert.equal(database.nativeSteps.has(1), false);
  assert.equal(database.nativeSteps.has(3), false);
  assert.equal(database.nativeSteps.has(5), true);
  assert.equal(database.inheritedSteps.has(1), true);
  assert.equal(database.inheritedSteps.has(3), true);

  const cursors = { files: {} };
  const sync = async () => parseAntigravityIncremental({
    sessionFiles: (await listAntigravityTranscriptsWithStatus(tmp)).files, cursors, queuePath,
  });
  const key = bucketKey("antigravity", model, "2026-04-05T13:00:00.000Z");
  await sync();
  assert.equal(cursors.hourly.buckets[key].totals.total_tokens, 105);
  assert.equal(cursors.hourly.buckets[key].totals.conversation_count, 1);

  // Even when the owned step has no step-level usage counters (billed via the
  // supplemental pass), a completed borrowed step must not poison seenGenerations.
  const tmp2 = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-borrowed-supp-"));
  t.after(() => fs.rm(tmp2, { recursive: true, force: true }));
  const s2 = await setupAntigravitySqliteSession(tmp2, {
    convId: child,
    protos: [
      buildAntigravityTestProto({ model, uncachedInput: 30, cachedInput: 70, outputTokens: 5 }),
      buildAntigravityTestProto({ model, uncachedInput: 1000, cachedInput: 9000, outputTokens: 50 }),
    ],
  });
  await fs.writeFile(s2.transcriptPath, "");
  const sessionMeta = encodeAntigravityTestLd(2, encodeAntigravityTestVi(1, Date.parse(ts) / 1000)).toString("hex");
  sqliteCli.execFileSync("sqlite3", [s2.dbPath,
    `CREATE TABLE trajectory_metadata_blob (key TEXT PRIMARY KEY, data BLOB);
    INSERT INTO trajectory_metadata_blob VALUES ('metadata', X'${sessionMeta}');
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    INSERT INTO steps VALUES
      (1, 15, 3, X'${step({ origin: parent, generationIndex: 0 })}'),
      (3, 15, 3, X'${step({ origin: parent, generationIndex: 1 })}'),
      (5, 15, 3, X'${step({ origin: child, generationIndex: 0 })}');`,
  ]);
  const cursors2 = { files: {} };
  await parseAntigravityIncremental({
    sessionFiles: (await listAntigravityTranscriptsWithStatus(tmp2)).files,
    cursors: cursors2,
    queuePath: s2.queuePath,
  });
  assert.equal(cursors2.hourly.buckets[key].totals.total_tokens, 105);
  assert.equal(cursors2.hourly.buckets[key].totals.conversation_count, 1);
});

test("extractAntigravityGenInfo extracts model, context tokens, and step index from protobuf payload", () => {
  const proto = buildAntigravityTestProto({
    model: "gemini-3.8-flash",
    contextTokens: 25000,
    lastStepIndex: 0,
  });
  const info = extractAntigravityGenInfo(proto);
  assert.equal(info.model, "gemini-3.8-flash");
  assert.equal(info.contextTokens, 25000);
  assert.equal(info.lastStepIndex, 0);
});

test("extractAntigravityGenInfo extracts usage metadata from protobuf payload", () => {
  const proto = buildAntigravityTestProto({
    model: "gemini-3.8-flash",
    lastStepIndex: 0,
    uncachedInput: 4583,
    cachedInput: 16319,
    outputTokens: 151,
    textOutput: 82,
    reasoningOutput: 69,
  });
  const info = extractAntigravityGenInfo(proto);
  assert.equal(info.model, "gemini-3.8-flash");
  assert.equal(info.lastStepIndex, 0);
  assert.equal(info.uncachedInput, 4583);
  assert.equal(info.cachedInput, 16319);
  assert.equal(info.outputTokens, 151);
  assert.equal(info.textOutput, 82);
  assert.equal(info.reasoningOutput, 69);
});

test("extractAntigravityGenInfo handles absent textOutput and defaults to zero", () => {
  const proto = buildAntigravityTestProto({
    model: "gemini-3.8-flash",
    lastStepIndex: 0,
    uncachedInput: 1000,
    cachedInput: 2000,
    outputTokens: 300,
    reasoningOutput: 100,
  });
  const info = extractAntigravityGenInfo(proto);
  assert.equal(info.outputTokens, 300);
  assert.equal(info.reasoningOutput, 100);
  assert.equal(info.textOutput, 0);
});

test("extractAntigravityGenInfo rejects malformed protobuf varints", () => {
  // A length-delimited root whose length varint never terminates must be
  // ignored rather than allowing an unbounded read or unsafe numeric offset.
  assert.equal(extractAntigravityGenInfo(Buffer.from([0x0a, 0x80, 0x80, 0x80])), null);
});

// 2^64 - 1 as Antigravity writes it at .1.9.2. encodeAntigravityTestVarint uses
// 32-bit bitwise operators, so it cannot produce these bytes.
const ANTIGRAVITY_UINT64_MAX_VARINT = Buffer.from([
  0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
]);

function antigravityStepIndexField(stepIndex) {
  return encodeAntigravityTestLd(
    20,
    Buffer.concat([
      encodeAntigravityTestLd(1, "last_step_index"),
      encodeAntigravityTestLd(2, String(stepIndex)),
    ]),
  );
}

function buildAntigravityUint64MaxProto() {
  return encodeAntigravityTestLd(
    1,
    Buffer.concat([
      encodeAntigravityTestLd(19, "gemini-3.8-flash"),
      encodeAntigravityTestLd(
        9,
        Buffer.concat([
          encodeAntigravityTestTag(2, 0),
          ANTIGRAVITY_UINT64_MAX_VARINT,
          encodeAntigravityTestLd(10, encodeAntigravityTestVi(1, 3200)),
        ]),
      ),
      encodeAntigravityTestLd(
        4,
        Buffer.concat([
          encodeAntigravityTestVi(2, 1000),
          encodeAntigravityTestVi(3, 200),
          encodeAntigravityTestVi(5, 2000),
          encodeAntigravityTestVi(9, 150),
          encodeAntigravityTestVi(10, 50),
        ]),
      ),
      antigravityStepIndexField(0),
    ]),
  );
}

test("extractAntigravityGenInfo keeps a record whose ignored field holds a 64-bit value", () => {
  // As on disk, the oversized value precedes the context tokens in field 9.
  const f9 = encodeAntigravityTestLd(
    9,
    Buffer.concat([
      encodeAntigravityTestTag(2, 0),
      ANTIGRAVITY_UINT64_MAX_VARINT,
      encodeAntigravityTestLd(10, encodeAntigravityTestVi(1, 25000)),
    ]),
  );
  const f4 = encodeAntigravityTestLd(
    4,
    Buffer.concat([encodeAntigravityTestVi(2, 4583), encodeAntigravityTestVi(5, 16319)]),
  );
  const proto = encodeAntigravityTestLd(
    1,
    Buffer.concat([
      encodeAntigravityTestLd(19, "gemini-3.8-flash"),
      f9,
      f4,
      antigravityStepIndexField(7),
    ]),
  );

  const info = extractAntigravityGenInfo(proto);

  assert.ok(info, "a valid 64-bit value in an unread field must not discard the record");
  assert.equal(info.model, "gemini-3.8-flash");
  assert.equal(info.contextTokens, 25000);
  assert.equal(info.uncachedInput, 4583);
  assert.equal(info.cachedInput, 16319);
  assert.equal(info.lastStepIndex, 7);
});

test("extractAntigravityGenInfo does not bill a 64-bit value that lands in a token field", () => {
  const f4 = encodeAntigravityTestLd(
    4,
    Buffer.concat([
      encodeAntigravityTestVi(1, 100),
      encodeAntigravityTestTag(2, 0),
      ANTIGRAVITY_UINT64_MAX_VARINT,
      encodeAntigravityTestVi(5, 16319),
    ]),
  );
  const proto = encodeAntigravityTestLd(
    1,
    Buffer.concat([
      encodeAntigravityTestLd(19, "gemini-3.8-flash"),
      f4,
      antigravityStepIndexField(0),
    ]),
  );

  const info = extractAntigravityGenInfo(proto);

  assert.ok(info, "the readable sibling fields must survive");
  assert.equal(info.uncachedInput, 0); // field 1 is a model enum; field 2 is unsafe
  assert.equal(info.cachedInput, 16319);
});

test("extractAntigravityGenInfo rejects a varint wider than 64 bits", () => {
  const tooWide = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02]);
  const proto = encodeAntigravityTestLd(
    1,
    Buffer.concat([
      encodeAntigravityTestLd(19, "gemini-3.8-flash"),
      encodeAntigravityTestLd(4, Buffer.concat([encodeAntigravityTestTag(2, 0), tooWide])),
    ]),
  );
  assert.equal(extractAntigravityGenInfo(proto), null);
});

test("extractAntigravityGenInfo never bills f4.1 model enum as input tokens", () => {
  const proto = buildAntigravityTestProto({
    model: "gemini-3.8-flash",
    lastStepIndex: 0,
    modelEnum: 1016,
    uncachedInput: 2000,
    cachedInput: 5000,
    outputTokens: 200,
  });
  const info = extractAntigravityGenInfo(proto);
  assert.equal(info.uncachedInput, 2000);
  assert.equal(info.cachedInput, 5000);
  assert.equal(info.outputTokens, 200);
});

test("parseAntigravityIncremental preserves exact totals while SQLite is unavailable", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-db-unavailable-"));
  try {
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 100,
          textOutput: 100,
        }),
      ],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "hello",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "response",
          thinking: "thinking",
        },
      ]),
    });
    const cursors = { version: 1, files: {}, updatedAt: null };

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    const before = await readJsonLines(queuePath);
    const previousLine = cursors.files[transcriptPath].lastLine;

    await fs.rm(dbPath);
    const unavailable = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });

    assert.equal(unavailable.eventsAggregated, 0);
    assert.equal(unavailable.bucketsQueued, 0);
    assert.deepEqual(await readJsonLines(queuePath), before);
    assert.equal(cursors.files[transcriptPath].lastLine, previousLine);
    assert.equal(cursors.files[transcriptPath].dbReadOk, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental ignores SQLite -shm read-mark changes", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-shm-"));
  try {
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 1000,
          outputTokens: 100,
          textOutput: 100,
        }),
      ],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "hello",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "response",
          thinking: "thinking",
        },
      ]),
    });
    const cursors = { version: 1, files: {}, updatedAt: null };

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });

    // Put the fixture into WAL mode. Opening it read-only creates/updates the
    // shared-memory read marks even though gen_metadata is unchanged.
    runSqliteWrite(dbPath, "PRAGMA journal_mode=WAL;");
    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });

    const shmPath = `${dbPath}-shm`;
    const shm = await fs.stat(shmPath);
    await fs.utimes(shmPath, new Date(shm.atimeMs), new Date(Date.now() + 5000));

    const queueBeforeThird = await readJsonLines(queuePath);
    const third = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(third.eventsAggregated, 0);
    assert.equal(third.bucketsQueued, 0);
    assert.equal((await readJsonLines(queuePath)).length, queueBeforeThird.length);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental records cached input tokens and reasoning tokens from SQLite gen_metadata", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-cache-"));
  try {
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 18239,
          cachedInput: 0,
          outputTokens: 1366,
          textOutput: 1286,
          reasoningOutput: 80,
        }),
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 2,
          uncachedInput: 4583,
          cachedInput: 16319,
          outputTokens: 151,
          textOutput: 82,
          reasoningOutput: 69,
        }),
      ],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "hello",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "hi",
          thinking: "think1",
        },
        {
          userStep: 2,
          userAt: "2026-04-05T14:02:00.000Z",
          userContent: "next prompt",
          plannerStep: 3,
          plannerAt: "2026-04-05T14:03:00.000Z",
          plannerContent: "done",
          thinking: "think2",
        },
      ]),
    });
    const cursors = { version: 1, files: {}, updatedAt: null };

    const result = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "antigravity");
    assert.equal(queued[0].model, "gemini-3.8-flash");
    assert.equal(queued[0].input_tokens, 18239 + 4583);
    assert.equal(queued[0].cached_input_tokens, 16319);
    assert.equal(queued[0].output_tokens, 1286 + 82);
    assert.equal(queued[0].reasoning_output_tokens, 80 + 69);
    assert.equal(queued[0].conversation_count, 2);
    assert.equal(
      queued[0].total_tokens,
      queued[0].input_tokens +
        queued[0].cached_input_tokens +
        queued[0].output_tokens +
        queued[0].reasoning_output_tokens,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental falls back to outputTokens minus reasoning when textOutput is absent and clamps to zero", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-no-text-"));
  try {
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 300,
          reasoningOutput: 100,
        }),
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 2,
          uncachedInput: 500,
          cachedInput: 2500,
          outputTokens: 50,
          reasoningOutput: 80,
        }),
      ],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "turn 1",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "resp 1",
          thinking: "think 1",
        },
        {
          userStep: 2,
          userAt: "2026-04-05T14:02:00.000Z",
          userContent: "turn 2",
          plannerStep: 3,
          plannerAt: "2026-04-05T14:03:00.000Z",
          plannerContent: "resp 2",
          thinking: "think 2",
        },
      ]),
    });
    const cursors = { version: 1, files: {}, updatedAt: null };

    const result = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    // Turn 1: output = 300 - 100 = 200, reasoning = 100
    // Turn 2: output = max(0, 50 - 80) = 0, reasoning = 80
    assert.equal(queued[0].output_tokens, 200);
    assert.equal(queued[0].reasoning_output_tokens, 180);
    assert.equal(queued[0].input_tokens, 1500);
    assert.equal(queued[0].cached_input_tokens, 4500);
    assert.equal(queued[0].total_tokens, 1500 + 4500 + 200 + 180);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental uses SQLite context size without inferring cache hits", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-sqlite-"));
  try {
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 25000,
          lastStepIndex: 0,
        }),
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 30000,
          lastStepIndex: 2,
        }),
      ],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "hello",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "hi",
          thinking: "think1",
        },
        {
          userStep: 2,
          userAt: "2026-04-05T14:02:00.000Z",
          userContent: "next prompt",
          plannerStep: 3,
          plannerAt: "2026-04-05T14:03:00.000Z",
          plannerContent: "done",
          thinking: "think2",
        },
      ]),
    });
    const cursors = { version: 1, files: {}, updatedAt: null };

    const result = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(result.eventsAggregated, 2);

    const queued = await readJsonLines(queuePath);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "antigravity");
    assert.equal(queued[0].model, "gemini-3.8-flash");
    assert.equal(queued[0].input_tokens, 30000);
    assert.equal(queued[0].cached_input_tokens, 0);
    assert.equal(queued[0].conversation_count, 2);
    assert.equal(
      queued[0].total_tokens,
      queued[0].input_tokens + queued[0].output_tokens + queued[0].reasoning_output_tokens,
    );
    assert.equal(cursors.files[transcriptPath].usageSource, "sqlite");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental does not invent cache hits on a repeated context", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-cold-cache-"));
  try {
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 25000,
          lastStepIndex: 0,
        }),
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 25000,
          lastStepIndex: 2,
        }),
      ],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "hello",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "hi",
          thinking: "think1",
        },
        {
          userStep: 2,
          userAt: "2026-04-05T14:02:00.000Z",
          userContent: "again",
          plannerStep: 3,
          plannerAt: "2026-04-05T14:03:00.000Z",
          plannerContent: "still hi",
          thinking: "think2",
        },
      ]),
    });

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors: { version: 1, files: {}, updatedAt: null },
      queuePath,
    });
    const queued = await readJsonLines(queuePath);
    assert.equal(queued[0].input_tokens, 25000);
    assert.equal(queued[0].cached_input_tokens, 0);
    assert.equal(queued[0].conversation_count, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental bills full context after a model switch", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-model-switch-"));
  try {
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 25000,
          lastStepIndex: 0,
        }),
        buildAntigravityTestProto({
          model: "claude-sonnet-4-6",
          contextTokens: 40000,
          lastStepIndex: 2,
        }),
      ],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "hello",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "hi",
          thinking: "think1",
        },
        {
          userStep: 2,
          userAt: "2026-04-05T14:02:00.000Z",
          userContent: "switch",
          plannerStep: 3,
          plannerAt: "2026-04-05T14:03:00.000Z",
          plannerContent: "ok",
          thinking: "think2",
        },
      ]),
    });

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors: { version: 1, files: {}, updatedAt: null },
      queuePath,
    });
    const queued = await readJsonLines(queuePath);
    const byModel = Object.fromEntries(queued.map((row) => [row.model, row]));
    assert.equal(byModel["gemini-3.8-flash"].input_tokens, 25000);
    assert.equal(byModel["gemini-3.8-flash"].cached_input_tokens, 0);
    assert.equal(byModel["claude-sonnet-4-6"].input_tokens, 40000);
    assert.equal(byModel["claude-sonnet-4-6"].cached_input_tokens, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental SQLite full scan matches incremental append", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-full-vs-inc-"));
  try {
    const firstLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "hi",
        thinking: "think1",
      },
    ]);
    const allLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "hi",
        thinking: "think1",
      },
      {
        userStep: 2,
        userAt: "2026-04-05T14:02:00.000Z",
        userContent: "next prompt",
        plannerStep: 3,
        plannerAt: "2026-04-05T14:03:00.000Z",
        plannerContent: "done",
        thinking: "think2",
      },
    ]);
    const protos = [
      buildAntigravityTestProto({
        model: "gemini-3.8-flash",
        contextTokens: 25000,
        lastStepIndex: 0,
      }),
      buildAntigravityTestProto({
        model: "gemini-3.8-flash",
        contextTokens: 30000,
        lastStepIndex: 2,
      }),
    ];

    const fullDir = path.join(tmp, "full");
    const incDir = path.join(tmp, "inc");
    await fs.mkdir(fullDir, { recursive: true });
    await fs.mkdir(incDir, { recursive: true });

    const full = await setupAntigravitySqliteSession(fullDir, { protos, lines: allLines });
    await parseAntigravityIncremental({
      sessionFiles: [full.transcriptPath],
      cursors: { version: 1, files: {}, updatedAt: null },
      queuePath: full.queuePath,
    });
    const fullQueued = await readJsonLines(full.queuePath);

    const inc = await setupAntigravitySqliteSession(incDir, { protos, lines: firstLines });
    const incCursors = { version: 1, files: {}, updatedAt: null };
    await parseAntigravityIncremental({
      sessionFiles: [inc.transcriptPath],
      cursors: incCursors,
      queuePath: inc.queuePath,
    });
    await fs.writeFile(inc.transcriptPath, allLines.map((line) => JSON.stringify(line)).join("\n"));
    await parseAntigravityIncremental({
      sessionFiles: [inc.transcriptPath],
      cursors: incCursors,
      queuePath: inc.queuePath,
    });
    const incQueued = await readJsonLines(inc.queuePath);
    const incLatest = incQueued.at(-1);
    const fullLatest = fullQueued.at(-1);

    assert.equal(incLatest.input_tokens, fullLatest.input_tokens);
    assert.equal(incLatest.cached_input_tokens, 0);
    assert.equal(fullLatest.cached_input_tokens, 0);
    assert.equal(incLatest.output_tokens, fullLatest.output_tokens);
    assert.equal(incLatest.conversation_count, fullLatest.conversation_count);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental reconciles a legacy cursor with SQLite context after append", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-legacy-cursor-"));
  try {
    const firstLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "hi",
        thinking: "think1",
      },
    ]);
    const allLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "hi",
        thinking: "think1",
      },
      {
        userStep: 2,
        userAt: "2026-04-05T14:02:00.000Z",
        userContent: "next prompt",
        plannerStep: 3,
        plannerAt: "2026-04-05T14:03:00.000Z",
        plannerContent: "done",
        thinking: "think2",
      },
    ]);
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [],
      lines: firstLines,
    });
    const cursors = { version: 1, files: {}, updatedAt: null };
    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    const afterEstimate = await readJsonLines(queuePath);
    const estimatedInput = afterEstimate[0].input_tokens;
    assert.ok(estimatedInput > 0);
    assert.ok(estimatedInput < 1000);
    assert.equal(afterEstimate[0].cached_input_tokens, 0);
    assert.equal(cursors.files[transcriptPath].usageSource, "estimated");

    const turn1Proto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      contextTokens: 25000,
      lastStepIndex: 0,
    });
    const turn2Proto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      contextTokens: 30000,
      lastStepIndex: 2,
    });
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO gen_metadata (idx, data) VALUES (0, X'${turn1Proto.toString("hex")}'), (1, X'${turn2Proto.toString("hex")}');`,
    ]);
    await fs.writeFile(transcriptPath, allLines.map((line) => JSON.stringify(line)).join("\n"));
    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(second.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    const estimatedRow = queued.find((row) => row.model === afterEstimate[0].model);
    const sqliteRow = queued.filter((row) => row.model === "gemini-3.8-flash").at(-1);
    assert.equal(estimatedRow.input_tokens, estimatedInput);
    assert.equal(estimatedRow.cached_input_tokens, 0);
    // SQLite changed while the transcript grew, so reconciliation rebuilds both
    // historical planners rather than applying only the appended planner.
    assert.equal(sqliteRow.input_tokens, 30000);
    assert.equal(sqliteRow.cached_input_tokens, 0);
    assert.equal(sqliteRow.conversation_count, 2);
    assert.equal(cursors.files[transcriptPath].usageSource, "sqlite");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental resumes a sqlite cursor without re-walking estimated history", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-sqlite-resume-"));
  try {
    const firstLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "hi",
        thinking: "think1",
      },
    ]);
    const allLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "hi",
        thinking: "think1",
      },
      {
        userStep: 2,
        userAt: "2026-04-05T14:02:00.000Z",
        userContent: "next prompt",
        plannerStep: 3,
        plannerAt: "2026-04-05T14:03:00.000Z",
        plannerContent: "done",
        thinking: "think2",
      },
    ]);
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 25000,
          lastStepIndex: 0,
        }),
      ],
      lines: firstLines,
    });
    const cursors = { version: 1, files: {}, updatedAt: null };
    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(cursors.files[transcriptPath].usageSource, "sqlite");
    assert.equal(cursors.files[transcriptPath].previousContextTokens, 25000);

    sqliteCli.execFileSync("sqlite3", [dbPath, "DELETE FROM gen_metadata;"]);
    const turn2Proto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      contextTokens: 30000,
      lastStepIndex: 2,
    });
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO gen_metadata (idx, data) VALUES (0, X'${turn2Proto.toString("hex")}');`,
    ]);
    await fs.writeFile(transcriptPath, allLines.map((line) => JSON.stringify(line)).join("\n"));
    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(second.eventsAggregated, 1);

    const queued = await readJsonLines(queuePath);
    const latest = queued.filter((row) => row.model === "gemini-3.8-flash").at(-1);
    assert.equal(latest.input_tokens, 30000);
    assert.equal(latest.cached_input_tokens, 0);
    assert.equal(cursors.files[transcriptPath].usageSource, "sqlite");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental sparse sqlite full scan matches incremental append", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-sparse-full-inc-"));
  try {
    const planner1 = "hi";
    const user2 = "next prompt";
    const firstLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: planner1,
        thinking: "think1",
      },
    ]);
    const allLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: planner1,
        thinking: "think1",
      },
      {
        userStep: 2,
        userAt: "2026-04-05T14:02:00.000Z",
        userContent: user2,
        plannerStep: 3,
        plannerAt: "2026-04-05T14:03:00.000Z",
        plannerContent: "done",
        thinking: "think2",
      },
    ]);
    const protos = [
      buildAntigravityTestProto({
        model: "gemini-3.8-flash",
        contextTokens: 25000,
        lastStepIndex: 0,
      }),
    ];

    const fullDir = path.join(tmp, "full");
    const incDir = path.join(tmp, "inc");
    await fs.mkdir(fullDir, { recursive: true });
    await fs.mkdir(incDir, { recursive: true });

    const full = await setupAntigravitySqliteSession(fullDir, { protos, lines: allLines });
    await parseAntigravityIncremental({
      sessionFiles: [full.transcriptPath],
      cursors: { version: 1, files: {}, updatedAt: null },
      queuePath: full.queuePath,
    });
    const fullQueued = await readJsonLines(full.queuePath);

    const inc = await setupAntigravitySqliteSession(incDir, { protos, lines: firstLines });
    const incCursors = { version: 1, files: {}, updatedAt: null };
    await parseAntigravityIncremental({
      sessionFiles: [inc.transcriptPath],
      cursors: incCursors,
      queuePath: inc.queuePath,
    });
    await fs.writeFile(inc.transcriptPath, allLines.map((line) => JSON.stringify(line)).join("\n"));
    await parseAntigravityIncremental({
      sessionFiles: [inc.transcriptPath],
      cursors: incCursors,
      queuePath: inc.queuePath,
    });
    const incLatest = (await readJsonLines(inc.queuePath)).at(-1);
    const fullLatest = fullQueued.at(-1);
    const expectedSecondInput = antigravityTestTokens(planner1) + antigravityTestTokens(user2);

    assert.equal(fullLatest.input_tokens, 25000 + expectedSecondInput);
    assert.equal(incLatest.input_tokens, fullLatest.input_tokens);
    assert.equal(incLatest.cached_input_tokens, 0);
    assert.equal(fullLatest.cached_input_tokens, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental re-walk with sparse sqlite rebuilds historical context", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-sparse-rewalk-"));
  try {
    const planner1 = "hi";
    const user2 = "next prompt";
    const firstLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: planner1,
        thinking: "think1",
      },
    ]);
    const allLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: planner1,
        thinking: "think1",
      },
      {
        userStep: 2,
        userAt: "2026-04-05T14:02:00.000Z",
        userContent: user2,
        plannerStep: 3,
        plannerAt: "2026-04-05T14:03:00.000Z",
        plannerContent: "done",
        thinking: "think2",
      },
    ]);
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [],
      lines: firstLines,
    });
    const cursors = { version: 1, files: {}, updatedAt: null };
    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });

    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO gen_metadata (idx, data) VALUES (0, X'${buildAntigravityTestProto({
        model: "gemini-3.8-flash",
        contextTokens: 25000,
        lastStepIndex: 0,
      }).toString("hex")}');`,
    ]);
    await fs.writeFile(transcriptPath, allLines.map((line) => JSON.stringify(line)).join("\n"));
    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(second.eventsAggregated, 1);

    const sqliteRow = (await readJsonLines(queuePath))
      .filter((row) => row.model === "gemini-3.8-flash")
      .at(-1);
    assert.equal(
      sqliteRow.input_tokens,
      25000 + antigravityTestTokens(planner1) + antigravityTestTokens(user2),
    );
    assert.equal(sqliteRow.cached_input_tokens, 0);
    assert.equal(sqliteRow.conversation_count, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental migrates legacy v0.96.2 cursor on unchanged files and is idempotent on consecutive sync", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-legacy-mig-"));
  try {
    const lines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "response",
        thinking: "reasoning",
      },
    ]);
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 1000,
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines,
    });

    const st = await fs.stat(transcriptPath);
    const aggregateKey = bucketKey("antigravity", "gemini-3.8-flash", "2026-04-05T14:00:00.000Z");
    const cursors = {
      version: 1,
      files: {
        [transcriptPath]: {
          inode: st.ino || 0,
          size: st.size,
          mtimeMs: st.mtimeMs,
          lastLine: lines.length,
          contextTokens: 1000,
          previousContextTokens: 0,
          currentModel: "gemini-3.8-flash",
          lastPlannerModel: "gemini-3.8-flash",
          usageSource: "sqlite",
        },
      },
      hourly: {
        version: 3,
        buckets: {
          [aggregateKey]: {
            totals: {
              input_tokens: 1000,
              cached_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 2,
              reasoning_output_tokens: 3,
              total_tokens: 1005,
              billable_total_tokens: 1005,
              total_cost_usd: 0,
              conversation_count: 1,
            },
          },
        },
        updatedAt: new Date().toISOString(),
      },
      updatedAt: null,
    };

    // First sync on this head: "no retroactive claim" stamps v2 cursor while
    // leaving historical aggregates untouched.
    const first = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(first.eventsAggregated, 0);
    assert.equal(first.bucketsQueued, 0);
    assert.equal(fssync.existsSync(queuePath), false);

    assert.equal(
      cursors.hourly.buckets[aggregateKey].totals.total_tokens,
      1005,
      "historical aggregate is left untouched",
    );
    assert.equal(cursors.files[transcriptPath].cursorVersion, ANTIGRAVITY_CURSOR_VERSION);
    assert.equal(cursors.files[transcriptPath].extractorRevision, ANTIGRAVITY_EXTRACTOR_REVISION);
    assert.deepEqual(cursors.files[transcriptPath].contributions, {});
    assert.equal(cursors.files[transcriptPath].contributionsComplete, true);

    // Second sync immediately: file and db are unchanged, cursor is now v2.
    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
    assert.equal(fssync.existsSync(queuePath), false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental migrates a legacy cursor with an appended transcript", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-legacy-append-mig-"));
  try {
    const initialLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "response",
        thinking: "reasoning",
      },
    ]);
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 1000,
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines: initialLines,
    });

    const transcriptFile = await fs.open(transcriptPath, "r+");
    const st = await transcriptFile.stat();
    const aggregateKey = bucketKey("antigravity", "gemini-3.8-flash", "2026-04-05T14:00:00.000Z");
    const cursors = {
      version: 1,
      files: {
        [transcriptPath]: {
          inode: st.ino || 0,
          size: st.size,
          mtimeMs: st.mtimeMs,
          lastLine: initialLines.length,
          contextTokens: 1000,
          previousContextTokens: 0,
          currentModel: "gemini-3.8-flash",
          lastPlannerModel: "gemini-3.8-flash",
          usageSource: "sqlite",
        },
      },
      hourly: {
        version: 3,
        buckets: {
          [aggregateKey]: {
            totals: {
              input_tokens: 1000,
              cached_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 2,
              reasoning_output_tokens: 3,
              total_tokens: 1005,
              billable_total_tokens: 1005,
              total_cost_usd: 0,
              conversation_count: 1,
            },
          },
        },
        updatedAt: new Date().toISOString(),
      },
      updatedAt: null,
    };

    // Add a second turn to the SQLite database
    const secondTurnProto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      contextTokens: 3000,
      lastStepIndex: 2,
      uncachedInput: 500,
      cachedInput: 1000,
      outputTokens: 80,
      textOutput: 60,
      reasoningOutput: 20,
    });
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO gen_metadata (idx, data) VALUES (1, X'${secondTurnProto.toString("hex")}');`,
    ]);

    const appendedLines = [
      ...initialLines,
      {
        type: "USER_INPUT",
        step_index: 2,
        created_at: "2026-04-05T14:02:00.000Z",
        content: "next prompt",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 3,
        created_at: "2026-04-05T14:03:00.000Z",
        content: "response 2",
        thinking: "reasoning 2",
      },
    ];
    try {
      await transcriptFile.truncate(0);
      await transcriptFile.writeFile(appendedLines.map((line) => JSON.stringify(line)).join("\n"), "utf8");
    } finally {
      await transcriptFile.close();
    }

    const first = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    // Only the appended turn (step 3) is aggregated!
    assert.equal(first.eventsAggregated, 1);
    assert.equal(first.bucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    const latest = queued.at(-1);
    assert.equal(latest.model, "gemini-3.8-flash");
    // 1000 (old aggregate) + 500 (new turn) = 1500
    assert.equal(latest.input_tokens, 1500);
    // 0 (old aggregate) + 1000 (new turn) = 1000
    assert.equal(latest.cached_input_tokens, 1000);
    // 2 (old aggregate) + 60 (new turn) = 62
    assert.equal(latest.output_tokens, 62);
    // 3 (old aggregate) + 20 (new turn) = 23
    assert.equal(latest.reasoning_output_tokens, 23);
    // 1005 + (500 + 1000 + 60 + 20 = 1580) = 2585
    assert.equal(latest.total_tokens, 2585);
    assert.equal(cursors.files[transcriptPath].cursorVersion, ANTIGRAVITY_CURSOR_VERSION);
    assert.equal(cursors.files[transcriptPath].extractorRevision, ANTIGRAVITY_EXTRACTOR_REVISION);
    assert.equal(cursors.files[transcriptPath].lastLine, appendedLines.length);

    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 0);
    assert.equal((await readJsonLines(queuePath)).length, queued.length);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental preserves legacy baseline without double-counting when SQLite changes after cutover", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-baseline-recon-"));
  try {
    const initialLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "response",
        thinking: "reasoning",
      },
    ]);
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 1000,
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines: initialLines,
    });

    const st = await fs.stat(transcriptPath);
    const aggregateKey = bucketKey("antigravity", "gemini-3.8-flash", "2026-04-05T14:00:00.000Z");
    const baselineTotals = {
      input_tokens: 1000,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 2,
      reasoning_output_tokens: 3,
      total_tokens: 1005,
      billable_total_tokens: 1005,
      total_cost_usd: 0,
      conversation_count: 1,
    };
    const cursors = {
      version: 1,
      files: {
        [transcriptPath]: {
          inode: st.ino || 0,
          size: st.size,
          mtimeMs: st.mtimeMs,
          lastLine: initialLines.length,
          contextTokens: 1000,
          previousContextTokens: 0,
          currentModel: "gemini-3.8-flash",
          lastPlannerModel: "gemini-3.8-flash",
          usageSource: "sqlite",
        },
      },
      hourly: {
        version: 3,
        buckets: {
          [aggregateKey]: {
            totals: structuredClone(baselineTotals),
          },
        },
        updatedAt: new Date().toISOString(),
      },
      updatedAt: null,
    };

    // First sync: cut over from legacy
    const cutover = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(cutover.eventsAggregated, 0);
    assert.equal(cutover.bucketsQueued, 0);
    assert.equal(cursors.files[transcriptPath].cursorVersion, ANTIGRAVITY_CURSOR_VERSION);
    assert.equal(cursors.files[transcriptPath].baselineLine, initialLines.length);

    // Now update SQLite metadata, forcing needsReconcile on the cutover cursor
    const updatedProto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      contextTokens: 1200,
      lastStepIndex: 0,
      uncachedInput: 1000,
      cachedInput: 2500,
      outputTokens: 200,
      textOutput: 150,
      reasoningOutput: 50,
    });
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `UPDATE gen_metadata SET data = X'${updatedProto.toString("hex")}' WHERE idx = 0;`,
    ]);
    const futureDate = new Date(Date.now() + 5000);
    await fs.utimes(dbPath, futureDate, futureDate);

    // Second sync: reconciliation must NOT double count Turn 1
    const reconcileSync = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(reconcileSync.eventsAggregated, 0);
    assert.equal(reconcileSync.bucketsQueued, 0);
    assert.deepEqual(
      cursors.hourly.buckets[aggregateKey].totals,
      baselineTotals,
      "baseline aggregate must not double-count historical turns when SQLite reconciles",
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental does not commit state when queue append fails", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-queue-failure-"));
  try {
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "hello",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "response",
          thinking: "reasoning",
        },
      ]),
    });
    const cursors = {
      version: 1,
      files: {},
      hourly: { version: 3, buckets: {}, groupQueued: {} },
      updatedAt: null,
    };
    const before = structuredClone(cursors);
    mockMethod(t, fs, "appendFile", async () => {
      throw new Error("simulated queue disk failure");
    });

    await assert.rejects(
      parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath }),
      /simulated queue disk failure/,
    );
    assert.deepEqual(cursors, before);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental processes appended legacy session when another legacy session is deleted", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-legacy-missing-"));
  try {
    const firstLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "first",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "response",
        thinking: "reasoning",
      },
    ]);
    const secondLines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:02:00.000Z",
        userContent: "second",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:03:00.000Z",
        plannerContent: "reply",
        thinking: "think",
      },
    ]);
    const first = await setupAntigravitySqliteSession(tmp, {
      convId: "conv-a",
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 1000,
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines: firstLines,
    });
    const second = await setupAntigravitySqliteSession(tmp, {
      convId: "conv-b",
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          contextTokens: 500,
          lastStepIndex: 0,
          uncachedInput: 500,
          cachedInput: 1000,
          outputTokens: 40,
          textOutput: 30,
          reasoningOutput: 10,
        }),
      ],
      lines: secondLines,
    });

    const oldInput = 1000 + 500;
    const oldOutput =
      antigravityTestTokens("response") + antigravityTestTokens("reply");
    const oldReasoning =
      antigravityTestTokens("reasoning") + antigravityTestTokens("think");
    const oldTotal = oldInput + oldOutput + oldReasoning;
    const aggregateKey = bucketKey(
      "antigravity",
      "gemini-3.8-flash",
      "2026-04-05T14:00:00.000Z",
    );
    const firstFile = await fs.open(first.transcriptPath, "r+");
    const firstStat = await firstFile.stat();
    const secondStat = await fs.stat(second.transcriptPath);
    const legacyFile = (st, lines, contextTokens) => ({
      inode: st.ino || 0,
      size: st.size,
      mtimeMs: st.mtimeMs,
      lastLine: lines.length,
      contextTokens,
      previousContextTokens: 0,
      currentModel: "gemini-3.8-flash",
      lastPlannerModel: "gemini-3.8-flash",
      usageSource: "sqlite",
    });
    const cursors = {
      version: 1,
      files: {
        [first.transcriptPath]: legacyFile(firstStat, firstLines, 1000),
        [second.transcriptPath]: legacyFile(secondStat, secondLines, 500),
      },
      hourly: {
        version: 3,
        buckets: {
          [aggregateKey]: {
            totals: {
              input_tokens: oldInput,
              cached_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: oldOutput,
              reasoning_output_tokens: oldReasoning,
              total_tokens: oldTotal,
              billable_total_tokens: oldTotal,
              total_cost_usd: 0,
              conversation_count: 2,
            },
          },
        },
        updatedAt: new Date().toISOString(),
      },
      updatedAt: null,
    };

    // A historical transcript is deleted from disk.
    await fs.rm(second.transcriptPath);

    // Live session has a new turn appended with second turn metadata
    const secondTurnProto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      contextTokens: 1500,
      lastStepIndex: 2,
      uncachedInput: 200,
      cachedInput: 300,
      outputTokens: 40,
      textOutput: 30,
      reasoningOutput: 10,
    });
    sqliteCli.execFileSync("sqlite3", [
      first.dbPath,
      `INSERT INTO gen_metadata (idx, data) VALUES (1, X'${secondTurnProto.toString("hex")}');`,
    ]);

    const appendedFirstLines = [
      ...firstLines,
      ...antigravityPlannerLines([
        {
          userStep: 2,
          userAt: "2026-04-05T14:04:00.000Z",
          userContent: "later",
          plannerStep: 3,
          plannerAt: "2026-04-05T14:05:00.000Z",
          plannerContent: "later reply",
          thinking: "later thought",
        },
      ]),
    ];
    try {
      await firstFile.truncate(0);
      await firstFile.writeFile(
        appendedFirstLines.map((line) => JSON.stringify(line)).join("\n"),
        "utf8",
      );
    } finally {
      await firstFile.close();
    }

    // Deleting the second file must NOT freeze or defer the first file!
    const result = await parseAntigravityIncremental({
      sessionFiles: [first.transcriptPath],
      cursors,
      queuePath: first.queuePath,
    });
    assert.equal(result.eventsAggregated, 1, "new turn on live session must be aggregated");
    assert.equal(result.bucketsQueued, 1);
    assert.ok(fssync.existsSync(first.queuePath));

    const queued = await readJsonLines(first.queuePath);
    const latest = queued.at(-1);
    // 1500 (old aggregate) + 200 (new turn) = 1700
    assert.equal(latest.input_tokens, oldInput + 200);
    // 0 (old aggregate) + 300 (new turn) = 300
    assert.equal(latest.cached_input_tokens, 300);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental does not drift legacy aggregate on partial discovery", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-legacy-partial-"));
  try {
    const lines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "first",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "response",
        thinking: "reasoning",
      },
    ]);
    const first = await setupAntigravitySqliteSession(tmp, {
      convId: "conv-a",
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines,
    });
    const st = await fs.stat(first.transcriptPath);
    const aggregateKey = bucketKey("antigravity", "gemini-3.8-flash", "2026-04-05T14:00:00.000Z");
    const baselineTotals = {
      input_tokens: 1500,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 4,
      reasoning_output_tokens: 5,
      total_tokens: 1509,
      billable_total_tokens: 1509,
      total_cost_usd: 0,
      conversation_count: 1,
    };
    const cursors = {
      version: 1,
      files: {
        [first.transcriptPath]: {
          inode: st.ino || 0,
          size: st.size,
          mtimeMs: st.mtimeMs,
          lastLine: lines.length,
          contextTokens: 1000,
          previousContextTokens: 0,
          currentModel: "gemini-3.8-flash",
          lastPlannerModel: "gemini-3.8-flash",
          usageSource: "sqlite",
        },
      },
      hourly: {
        version: 3,
        buckets: {
          [aggregateKey]: {
            totals: structuredClone(baselineTotals),
          },
        },
        updatedAt: new Date().toISOString(),
      },
      updatedAt: null,
    };

    // When inventory is incomplete (e.g. one brain directory is unreadable),
    // legacy files must NOT run character-estimate reconstruction or drift totals.
    const result = await parseAntigravityIncremental({
      sessionFiles: [first.transcriptPath],
      cursors,
      queuePath: first.queuePath,
      inventoryComplete: false,
    });
    assert.equal(result.eventsAggregated, 0);
    assert.equal(result.bucketsQueued, 0);
    assert.deepEqual(
      cursors.hourly.buckets[aggregateKey].totals,
      baselineTotals,
      "baseline aggregate must have 0% drift under partial discovery",
    );
    assert.equal(cursors.files[first.transcriptPath].cursorVersion, ANTIGRAVITY_CURSOR_VERSION);

    // Second sync with complete inventory is an idempotent no-op
    const secondSync = await parseAntigravityIncremental({
      sessionFiles: [first.transcriptPath],
      cursors,
      queuePath: first.queuePath,
      inventoryComplete: true,
    });
    assert.equal(secondSync.eventsAggregated, 0);
    assert.equal(secondSync.bucketsQueued, 0);
    assert.deepEqual(cursors.hourly.buckets[aggregateKey].totals, baselineTotals);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental keeps contextTokens on the same scale when turn lacks usage metadata", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-scale-mismatch-"));
  try {
    const lines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "turn 1",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "reply 1",
        thinking: "think 1",
      },
      {
        userStep: 2,
        userAt: "2026-04-05T14:02:00.000Z",
        userContent: "turn 2",
        plannerStep: 3,
        plannerAt: "2026-04-05T14:03:00.000Z",
        plannerContent: "reply 2",
        thinking: "think 2",
      },
    ]);
    const protoTurn1 = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      contextTokens: 25000,
      lastStepIndex: 0,
      uncachedInput: 1000,
      cachedInput: 2000,
      outputTokens: 200,
      textOutput: 150,
      reasoningOutput: 50,
    });
    const protoTurn2 = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      contextTokens: 26000,
      lastStepIndex: 2,
    });
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [protoTurn1, protoTurn2],
      lines,
    });
    const cursors = { version: 1, files: {}, updatedAt: null };
    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });

    const queued = await readJsonLines(queuePath);
    const row = queued.at(-1);
    // Turn 1 uncachedInput = 1000.
    // Turn 2 fallback inputDelta = 26000 - 25000 = 1000 (NOT 26000 - 3000 = 23000!).
    // Total input should be 2000, NOT 24000!
    assert.equal(row.input_tokens, 2000, "Turn 2 input delta must use the dbContextTokens scale");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental rebuilds when an incomplete ledger meets a SQLite update", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-incomplete-ledger-"));
  try {
    const lines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "response",
        thinking: "reasoning",
      },
    ]);
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines,
    });
    const cursors = { version: 1, files: {}, updatedAt: null };

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    cursors.files[transcriptPath].contributionsComplete = false;

    const updatedProto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      lastStepIndex: 0,
      uncachedInput: 1000,
      cachedInput: 4000,
      outputTokens: 200,
      textOutput: 150,
      reasoningOutput: 50,
    });
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `UPDATE gen_metadata SET data = X'${updatedProto.toString("hex")}' WHERE idx = 0;`,
    ]);
    const futureDate = new Date(Date.now() + 2000);
    await fs.utimes(dbPath, futureDate, futureDate);

    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 1);
    const queued = await readJsonLines(queuePath);
    assert.equal(queued.at(-1).cached_input_tokens, 4000);
    assert.equal(queued.at(-1).total_tokens, 5200);

    const third = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(third.eventsAggregated, 0);
    assert.equal(third.bucketsQueued, 0);
    assert.equal((await readJsonLines(queuePath)).length, queued.length);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental defers incomplete-ledger rebuilds for partial discovery", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-partial-discovery-"));
  try {
    const lines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "response",
        thinking: "reasoning",
      },
    ]);
    const first = await setupAntigravitySqliteSession(tmp, {
      convId: "conv-partial-a",
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines,
    });
    const second = await setupAntigravitySqliteSession(tmp, {
      convId: "conv-partial-b",
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 500,
          cachedInput: 300,
          outputTokens: 40,
          textOutput: 30,
          reasoningOutput: 10,
        }),
      ],
      lines,
    });
    const cursors = { version: 1, files: {}, updatedAt: null };

    await parseAntigravityIncremental({
      sessionFiles: [first.transcriptPath, second.transcriptPath],
      cursors,
      queuePath: first.queuePath,
    });
    const queueBefore = await readJsonLines(first.queuePath);
    assert.equal(queueBefore.at(-1).cached_input_tokens, 2300);
    cursors.files[first.transcriptPath].contributionsComplete = false;

    const updatedProto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      lastStepIndex: 0,
      uncachedInput: 1000,
      cachedInput: 4000,
      outputTokens: 200,
      textOutput: 150,
      reasoningOutput: 50,
    });
    sqliteCli.execFileSync("sqlite3", [
      first.dbPath,
      `UPDATE gen_metadata SET data = X'${updatedProto.toString("hex")}' WHERE idx = 0;`,
    ]);
    const futureDate = new Date(Date.now() + 2000);
    await fs.utimes(first.dbPath, futureDate, futureDate);

    // An incomplete inventory must not trigger a source-wide reset: the second
    // session is omitted from this scan and its exact usage must remain intact.
    const deferred = await parseAntigravityIncremental({
      sessionFiles: [first.transcriptPath],
      cursors,
      queuePath: first.queuePath,
      inventoryComplete: false,
    });
    assert.equal(deferred.eventsAggregated, 0);
    assert.equal(deferred.bucketsQueued, 0);
    assert.ok(cursors.files[second.transcriptPath]);
    assert.equal((await readJsonLines(first.queuePath)).length, queueBefore.length);
    assert.equal(
      cursors.hourly.buckets[Object.keys(cursors.hourly.buckets)[0]].totals.cached_input_tokens,
      2300,
    );

    // Once the caller supplies a complete inventory, the deferred correction
    // can safely rebuild and reconcile both sessions.
    const repaired = await parseAntigravityIncremental({
      sessionFiles: [first.transcriptPath, second.transcriptPath],
      cursors,
      queuePath: first.queuePath,
      inventoryComplete: true,
    });
    assert.equal(repaired.eventsAggregated, 0);
    assert.equal(repaired.bucketsQueued, 1);
    const latest = (await readJsonLines(first.queuePath)).at(-1);
    assert.equal(latest.cached_input_tokens, 4300);
    assert.ok(cursors.files[second.transcriptPath]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental reconciles delayed SQLite metadata updates and is idempotent on consecutive sync", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-delayed-sqlite-"));
  try {
    const lines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "response",
        thinking: "reasoning",
      },
    ]);
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines,
    });

    const cursors = { version: 1, files: {}, updatedAt: null };

    // Fresh sync on this head with 2,000 cached tokens
    const first = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(first.eventsAggregated, 1);
    assert.equal(first.bucketsQueued, 1);

    const firstQueued = await readJsonLines(queuePath);
    assert.equal(firstQueued.length, 1);
    assert.equal(firstQueued[0].cached_input_tokens, 2000);
    assert.equal(firstQueued[0].total_tokens, 3200);

    // Now simulate delayed SQLite update:
    // Update ONLY gen_metadata (cached input increases from 2,000 to 4,000).
    // The transcript.jsonl file is completely UNTOUCHED!
    const updatedProto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      lastStepIndex: 0,
      uncachedInput: 1000,
      cachedInput: 4000,
      outputTokens: 200,
      textOutput: 150,
      reasoningOutput: 50,
    });
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `UPDATE gen_metadata SET data = X'${updatedProto.toString("hex")}' WHERE idx = 0;`,
    ]);
    // Ensure db mtime is distinctly newer
    const futureDate = new Date(Date.now() + 2000);
    await fs.utimes(dbPath, futureDate, futureDate);

    // Next sync: should detect SQLite update even though transcript.jsonl didn't change,
    // retract previous contribution, and apply 4,000 cached tokens (not 6,000!).
    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 1);

    const secondQueued = await readJsonLines(queuePath);
    assert.equal(secondQueued.length, 2);
    const updatedRow = secondQueued.at(-1);
    assert.equal(updatedRow.model, "gemini-3.8-flash");
    assert.equal(updatedRow.input_tokens, 1000);
    assert.equal(updatedRow.cached_input_tokens, 4000);
    assert.equal(updatedRow.total_tokens, 5200);

    // Third sync immediately: should be idempotent no-op!
    const third = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(third.eventsAggregated, 0);
    assert.equal(third.bucketsQueued, 0);
    assert.equal((await readJsonLines(queuePath)).length, 2);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental corrects a session synced before the extractor fix, exactly once", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-extractor-revision-"));
  try {
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "hello",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "response",
          thinking: "reasoning",
        },
      ]),
    });
    const totals = (row) => ({
      input: row.input_tokens,
      cached: row.cached_input_tokens,
      output: row.output_tokens,
      total: row.total_tokens,
    });

    // The old decoder dropped every row, which reads the same as an empty table,
    // so a pre-fix sync billed the text estimate.
    const cursors = { version: 1, files: {}, updatedAt: null };
    await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    const estimated = (await readJsonLines(queuePath)).at(-1);
    assert.equal(estimated.cached_input_tokens, 0);

    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO gen_metadata (idx, data) VALUES (0, X'${buildAntigravityUint64MaxProto().toString("hex")}');`,
    ]);

    const referenceCursors = { version: 1, files: {}, updatedAt: null };
    const referenceQueuePath = path.join(tmp, "queue-reference.jsonl");
    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors: referenceCursors,
      queuePath: referenceQueuePath,
    });
    const correct = (await readJsonLines(referenceQueuePath)).at(-1);
    assert.equal(correct.cached_input_tokens, 2000);

    // Adopt the current database identity so the missing extractor revision is
    // the only reason left to reparse.
    const stale = cursors.files[transcriptPath];
    for (const [key, value] of Object.entries(referenceCursors.files[transcriptPath])) {
      if (key.startsWith("db") && key !== "dbReadOk") stale[key] = value;
    }
    delete stale.extractorRevision;

    const upgraded = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    // Two buckets: antigravity-unknown is zeroed and gemini-3.8-flash is applied.
    assert.equal(upgraded.bucketsQueued, 2);
    const latest = new Map();
    for (const row of await readJsonLines(queuePath)) latest.set(row.model, row);
    assert.equal(latest.get("antigravity-unknown").total_tokens, 0, "the estimate is retracted");
    assert.deepEqual(
      totals(latest.get("gemini-3.8-flash")),
      totals(correct),
      "the real usage is applied once, not on top of the estimate",
    );

    const rows = (await readJsonLines(queuePath)).length;
    const again = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(again.bucketsQueued, 0, "the correction runs once");
    assert.equal((await readJsonLines(queuePath)).length, rows);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental rebuilds a capped ledger synced before the extractor fix", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-extractor-capped-"));
  try {
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [buildAntigravityUint64MaxProto()],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "hello",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "response",
          thinking: "reasoning",
        },
      ]),
    });
    const cursors = { version: 1, files: {}, updatedAt: null };
    await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });

    // A pre-fix cursor whose ledger hit ANTIGRAVITY_MAX_CONTRIBUTIONS: 13:00 is
    // still aggregated but no longer tracked for this file.
    cursors.files[transcriptPath].contributionsComplete = false;
    delete cursors.files[transcriptPath].extractorRevision;
    const stale = bucketKey("antigravity", "gemini-3.8-flash", "2026-04-05T13:00:00.000Z");
    cursors.hourly.buckets[stale] = {
      totals: {
        input_tokens: 90,
        cached_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 10,
        reasoning_output_tokens: 0,
        total_tokens: 100,
        billable_total_tokens: 100,
        total_cost_usd: 0,
        conversation_count: 1,
      },
      queuedKey: null,
    };

    await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });

    assert.equal(cursors.hourly.buckets[stale]?.totals?.total_tokens ?? 0, 0, "the untracked bucket is cleared");
    const latest = new Map();
    for (const row of await readJsonLines(queuePath)) latest.set(`${row.model}|${row.hour_start}`, row);
    assert.equal(latest.get("gemini-3.8-flash|2026-04-05T14:00:00.000Z").total_tokens, 3200);

    const rows = (await readJsonLines(queuePath)).length;
    const again = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
    });
    assert.equal(again.bucketsQueued, 0, "the rebuild runs once");
    assert.equal((await readJsonLines(queuePath)).length, rows);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental rebuilds a capped ledger when an append covers a supplemented step", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-capped-coverage-"));
  try {
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash", lastStepIndex: 0, uncachedInput: 1000,
          cachedInput: 2000, outputTokens: 200, textOutput: 150, reasoningOutput: 50,
        }),
        buildAntigravityTestProto({
          model: "gemini-3.8-flash", lastStepIndex: 4, uncachedInput: 10,
          outputTokens: 5, textOutput: 5,
        }),
      ],
      lines: antigravityPlannerLines([
        {
          userStep: 0, userAt: "2026-04-05T14:00:00.000Z", userContent: "hello",
          plannerStep: 1, plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "response", thinking: "reasoning",
        },
      ]),
    });
    const cursors = { version: 1, files: {}, updatedAt: null };
    await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    const cursor = cursors.files[transcriptPath];
    cursor.contributionsComplete = false;
    const discarded = bucketKey("antigravity", "gemini-3.8-flash", "2026-04-05T13:00:00.000Z");
    cursors.hourly.buckets[discarded] = {
      totals: {
        input_tokens: 90, cached_input_tokens: 0, cache_creation_input_tokens: 0,
        output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 100,
        billable_total_tokens: 100, total_cost_usd: 0, conversation_count: 1,
      },
      queuedKey: null,
    };
    await fs.appendFile(transcriptPath, "\n" + JSON.stringify({
      type: "USER_INPUT", step_index: 2, created_at: "2026-04-05T14:01:30.000Z", content: "continue",
    }) + "\n");
    await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    assert.equal(cursors.files[transcriptPath].contributionsComplete, false,
      "an ordinary append cannot restore discarded ledger entries");
    await fs.appendFile(transcriptPath, "\n" + JSON.stringify({
      type: "PLANNER_RESPONSE", step_index: 5, created_at: "2026-04-05T14:02:00.000Z", content: "later",
    }) + "\n");

    const beforeDeferred = JSON.stringify(cursors.files[transcriptPath]);
    const queueBeforeDeferred = await fs.readFile(queuePath, "utf8");
    const deferred = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath], cursors, queuePath, inventoryComplete: false,
    });
    assert.equal(deferred.bucketsQueued, 0);
    assert.equal(JSON.stringify(cursors.files[transcriptPath]), beforeDeferred);
    assert.equal(await fs.readFile(queuePath, "utf8"), queueBeforeDeferred);

    await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });

    assert.equal(cursors.hourly.buckets[discarded]?.totals?.total_tokens ?? 0, 0);
    const latest = new Map();
    for (const row of await readJsonLines(queuePath)) latest.set(row.hour_start, row);
    assert.equal(latest.get("2026-04-05T14:00:00.000Z").total_tokens, 3200 + 15);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental keeps an ordinary append incremental when nothing was supplemented", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-ordinary-append-"));
  try {
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash", lastStepIndex: 0, uncachedInput: 1000,
          cachedInput: 2000, outputTokens: 200, textOutput: 150, reasoningOutput: 50,
        }),
      ],
      lines: antigravityPlannerLines([
        {
          userStep: 0, userAt: "2026-04-05T14:00:00.000Z", userContent: "hello",
          plannerStep: 1, plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "response", thinking: "reasoning",
        },
      ]),
    });
    const cursors = { version: 1, files: {}, updatedAt: null };
    await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    const cursor = cursors.files[transcriptPath];
    assert.equal(cursor.supplementedSteps, undefined);
    cursor.contributionsComplete = false;
    const discarded = bucketKey("antigravity", "gemini-3.8-flash", "2026-04-05T13:00:00.000Z");
    cursors.hourly.buckets[discarded] = {
      totals: {
        input_tokens: 90, cached_input_tokens: 0, cache_creation_input_tokens: 0,
        output_tokens: 10, reasoning_output_tokens: 0, total_tokens: 100,
        billable_total_tokens: 100, total_cost_usd: 0, conversation_count: 1,
      },
      queuedKey: null,
    };
    await fs.appendFile(transcriptPath, "\n" + JSON.stringify({
      type: "PLANNER_RESPONSE", step_index: 2, created_at: "2026-04-05T15:00:00.000Z", content: "later",
    }) + "\n");

    await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });

    assert.equal(cursors.hourly.buckets[discarded].totals.total_tokens, 100);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental rebuilds capped ledgers when project attribution changes", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-project-cap-"));
  try {
    await fs.mkdir(path.join(tmp, ".git"), { recursive: true });
    const gitConfigPath = path.join(tmp, ".git", "config");
    await fs.writeFile(
      gitConfigPath,
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const { transcriptPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines: antigravityPlannerLines([
        {
          userStep: 0,
          userAt: "2026-04-05T14:00:00.000Z",
          userContent: "hello",
          plannerStep: 1,
          plannerAt: "2026-04-05T14:01:00.000Z",
          plannerContent: "response",
          thinking: "reasoning",
        },
      ]),
    });
    const projectQueuePath = path.join(tmp, "project-queue.jsonl");
    const publicRepoResolver = async ({ projectRef }) => ({
      status: "public_verified",
      projectRef,
      projectKey: projectRef?.endsWith("/beta") ? "acme/beta" : "acme/alpha",
    });
    const cursors = { version: 1, files: {}, updatedAt: null };

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });

    // Simulate a ledger capped before this historical bucket was retained.
    // A project reassignment must rebuild the source rather than subtracting
    // only the retained contribution and leaving this stale bucket behind.
    cursors.files[transcriptPath].contributionsComplete = false;
    const staleTotals = {
      input_tokens: 90,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 10,
      reasoning_output_tokens: 0,
      total_tokens: 100,
      billable_total_tokens: 100,
      total_cost_usd: 0,
      conversation_count: 1,
    };
    cursors.hourly.buckets[
      bucketKey("antigravity", "gemini-3.8-flash", "2026-04-05T13:00:00.000Z")
    ] = { totals: { ...staleTotals }, queuedKey: null };
    cursors.projectHourly.buckets[
      "acme/alpha|antigravity|2026-04-05T13:00:00.000Z"
    ] = {
      totals: { ...staleTotals },
      queuedKey: null,
      project_key: "acme/alpha",
      project_ref: "https://github.com/acme/alpha",
      source: "antigravity",
      hour_start: "2026-04-05T13:00:00.000Z",
    };

    await fs.writeFile(
      gitConfigPath,
      `[remote "origin"]\n\turl = https://github.com/acme/beta.git\n`,
      "utf8",
    );
    await fs.utimes(gitConfigPath, new Date(Date.now() + 2000), new Date(Date.now() + 2000));

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      projectQueuePath,
      publicRepoResolver,
    });

    const latest = (rows, keyFields) => {
      const map = new Map();
      for (const row of rows) map.set(keyFields.map((field) => row[field]).join("|"), row);
      return map;
    };
    const globalRows = latest(await readJsonLines(queuePath), ["source", "model", "hour_start"]);
    const projectRows = latest(await readJsonLines(projectQueuePath), [
      "project_key",
      "source",
      "hour_start",
    ]);
    assert.equal(globalRows.get("antigravity|gemini-3.8-flash|2026-04-05T13:00:00.000Z").total_tokens, 0);
    assert.equal(projectRows.get("acme/alpha|antigravity|2026-04-05T13:00:00.000Z").total_tokens, 0);
    assert.equal(projectRows.get("acme/beta|antigravity|2026-04-05T14:00:00.000Z").total_tokens, 3200);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental reconciles project queue totals on SQLite metadata updates", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-project-recon-"));
  try {
    await fs.mkdir(path.join(tmp, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );
    const lines = antigravityPlannerLines([
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "response",
        thinking: "reasoning",
      },
    ]);
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines,
    });

    const projectQueuePath = path.join(tmp, "project-queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      projectQueuePath,
    });

    const projectQueued1 = await readJsonLines(projectQueuePath);
    assert.equal(projectQueued1.length, 1);
    assert.equal(projectQueued1[0].cached_input_tokens, 2000);

    // Update SQLite
    const updatedProto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      lastStepIndex: 0,
      uncachedInput: 1000,
      cachedInput: 4000,
      outputTokens: 200,
      textOutput: 150,
      reasoningOutput: 50,
    });
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `UPDATE gen_metadata SET data = X'${updatedProto.toString("hex")}' WHERE idx = 0;`,
    ]);
    const futureDate = new Date(Date.now() + 2000);
    await fs.utimes(dbPath, futureDate, futureDate);

    await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      projectQueuePath,
    });

    const projectQueued2 = await readJsonLines(projectQueuePath);
    assert.equal(projectQueued2.length, 2);
    assert.equal(projectQueued2.at(-1).cached_input_tokens, 4000);
    assert.equal(projectQueued2.at(-1).total_tokens, 5200);

    // Consecutive sync
    const third = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(third.eventsAggregated, 0);
    assert.equal(third.bucketsQueued, 0);
    assert.equal(third.projectBucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental reconciles SQLite correction with transcript append and project totals", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-sqlite-append-project-"));
  try {
    await fs.mkdir(path.join(tmp, ".git"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n`,
      "utf8",
    );

    const turns = [
      {
        userStep: 0,
        userAt: "2026-04-05T14:00:00.000Z",
        userContent: "hello",
        plannerStep: 1,
        plannerAt: "2026-04-05T14:01:00.000Z",
        plannerContent: "response",
        thinking: "reasoning",
      },
      {
        userStep: 2,
        userAt: "2026-04-05T14:02:00.000Z",
        userContent: "next prompt",
        plannerStep: 3,
        plannerAt: "2026-04-05T14:03:00.000Z",
        plannerContent: "done",
        thinking: "think2",
      },
    ];
    const firstLines = antigravityPlannerLines([turns[0]]);
    const allLines = antigravityPlannerLines(turns);
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({
          model: "gemini-3.8-flash",
          lastStepIndex: 0,
          uncachedInput: 1000,
          cachedInput: 2000,
          outputTokens: 200,
          textOutput: 150,
          reasoningOutput: 50,
        }),
      ],
      lines: firstLines,
    });
    const projectQueuePath = path.join(tmp, "project-queue.jsonl");
    const cursors = { version: 1, files: {}, updatedAt: null };

    const first = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(first.eventsAggregated, 1);
    assert.equal((await readJsonLines(projectQueuePath)).at(-1).cached_input_tokens, 2000);

    // Correct the already-counted planner and append a new planner before the
    // next sync. Both changes must trigger a full reconciliation.
    const updatedProto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      lastStepIndex: 0,
      uncachedInput: 1000,
      cachedInput: 4000,
      outputTokens: 200,
      textOutput: 150,
      reasoningOutput: 50,
    });
    const secondProto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      lastStepIndex: 2,
      uncachedInput: 1200,
      cachedInput: 3000,
      outputTokens: 180,
      textOutput: 130,
      reasoningOutput: 50,
    });
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `UPDATE gen_metadata SET data = X'${updatedProto.toString("hex")}' WHERE idx = 0;`,
    ]);
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO gen_metadata (idx, data) VALUES (1, X'${secondProto.toString("hex")}');`,
    ]);
    const futureDate = new Date(Date.now() + 2000);
    await fs.utimes(dbPath, futureDate, futureDate);
    await fs.writeFile(
      transcriptPath,
      allLines.map((line) => JSON.stringify(line)).join("\n"),
    );

    const second = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(second.eventsAggregated, 1);
    assert.equal(second.bucketsQueued, 1);
    assert.equal(second.projectBucketsQueued, 1);

    const queued = await readJsonLines(queuePath);
    const latest = queued.at(-1);
    assert.equal(latest.input_tokens, 2200);
    assert.equal(latest.cached_input_tokens, 7000);
    assert.equal(latest.output_tokens, 280);
    assert.equal(latest.reasoning_output_tokens, 100);
    assert.equal(latest.total_tokens, 9580);
    assert.equal(latest.conversation_count, 2);

    const projectQueued = await readJsonLines(projectQueuePath);
    const latestProject = projectQueued.at(-1);
    assert.equal(latestProject.project_ref, "https://github.com/acme/alpha");
    assert.equal(latestProject.input_tokens, 2200);
    assert.equal(latestProject.cached_input_tokens, 7000);
    assert.equal(latestProject.total_tokens, 9580);
    assert.equal(latestProject.conversation_count, 2);

    const third = await parseAntigravityIncremental({
      sessionFiles: [transcriptPath],
      cursors,
      queuePath,
      projectQueuePath,
    });
    assert.equal(third.eventsAggregated, 0);
    assert.equal(third.bucketsQueued, 0);
    assert.equal(third.projectBucketsQueued, 0);
    assert.equal((await readJsonLines(queuePath)).length, queued.length);
    assert.equal((await readJsonLines(projectQueuePath)).length, projectQueued.length);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseAntigravityIncremental multi-turn reconciliation does not overcount eventsAggregated", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-antigravity-watermark-"));
  try {
    const turns = [
      { userStep: 0, userAt: "2026-04-05T14:00:00.000Z", userContent: "q1", plannerStep: 1, plannerAt: "2026-04-05T14:01:00.000Z", plannerContent: "a1", thinking: "t1" },
      { userStep: 2, userAt: "2026-04-05T14:02:00.000Z", userContent: "q2", plannerStep: 3, plannerAt: "2026-04-05T14:03:00.000Z", plannerContent: "a2", thinking: "t2" },
      { userStep: 4, userAt: "2026-04-05T14:04:00.000Z", userContent: "q3", plannerStep: 5, plannerAt: "2026-04-05T14:05:00.000Z", plannerContent: "a3", thinking: "t3" },
    ];
    const lines = antigravityPlannerLines(turns);
    const { transcriptPath, dbPath, queuePath } = await setupAntigravitySqliteSession(tmp, {
      protos: [
        buildAntigravityTestProto({ model: "gemini-3.8-flash", lastStepIndex: 0, uncachedInput: 100, cachedInput: 50, outputTokens: 20, textOutput: 15, reasoningOutput: 5 }),
        buildAntigravityTestProto({ model: "gemini-3.8-flash", lastStepIndex: 2, uncachedInput: 120, cachedInput: 60, outputTokens: 25, textOutput: 20, reasoningOutput: 5 }),
        buildAntigravityTestProto({ model: "gemini-3.8-flash", lastStepIndex: 4, uncachedInput: 150, cachedInput: 80, outputTokens: 30, textOutput: 25, reasoningOutput: 5 }),
      ],
      lines,
    });
    const cursors = { version: 1, files: {}, updatedAt: null };

    // Fresh sync: all 3 turns count as events
    const first = await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    assert.equal(first.eventsAggregated, 3);
    assert.equal(first.bucketsQueued, 1);

    // Update SQLite for turn 3 (delayed cached tokens 80 -> 200) without touching transcript.jsonl
    const updatedProto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      lastStepIndex: 4,
      uncachedInput: 150,
      cachedInput: 200,
      outputTokens: 30,
      textOutput: 25,
      reasoningOutput: 5,
    });
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `UPDATE gen_metadata SET data = X'${updatedProto.toString("hex")}' WHERE idx = 2;`,
    ]);
    const futureDate = new Date(Date.now() + 2000);
    await fs.utimes(dbPath, futureDate, futureDate);

    // Reconcile unchanged transcript: eventsAggregated must be 0 (NOT 3 historical turns!)
    const second = await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    assert.equal(second.eventsAggregated, 0);
    assert.equal(second.bucketsQueued, 1);

    // Now append turn 4 to the transcript
    const turn4 = [
      { userStep: 6, userAt: "2026-04-05T14:06:00.000Z", userContent: "q4", plannerStep: 7, plannerAt: "2026-04-05T14:07:00.000Z", plannerContent: "a4", thinking: "t4" },
    ];
    const turn4Proto = buildAntigravityTestProto({
      model: "gemini-3.8-flash",
      lastStepIndex: 6,
      uncachedInput: 180,
      cachedInput: 250,
      outputTokens: 35,
      textOutput: 30,
      reasoningOutput: 5,
    });
    sqliteCli.execFileSync("sqlite3", [
      dbPath,
      `INSERT INTO gen_metadata (idx, data) VALUES (3, X'${turn4Proto.toString("hex")}');`,
    ]);
    const allLines = antigravityPlannerLines([...turns, ...turn4]);
    await fs.writeFile(transcriptPath, allLines.map((l) => JSON.stringify(l)).join("\n"));

    // Sync with append: exactly 1 new event counted
    const third = await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    assert.equal(third.eventsAggregated, 1);
    assert.equal(third.bucketsQueued, 1);

    // Unchanged sync after append: must be idempotent no-op
    const fourth = await parseAntigravityIncremental({ sessionFiles: [transcriptPath], cursors, queuePath });
    assert.equal(fourth.eventsAggregated, 0);
    assert.equal(fourth.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// ── Kimi Code official (@moonshot-ai/kimi-code) ──────────────────────────────

test("parseKimiCodeIncremental reads step.end events with Anthropic-style usage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-code-"));
  try {
    const sessDir = path.join(tmp, "sessions", "wd_proj_abc123", "session_001", "agents", "main");
    await fs.mkdir(sessDir, { recursive: true });
    const wireFile = path.join(sessDir, "wire.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const now = 1780000000000;
    const lines = [
      JSON.stringify({ type: "metadata", protocol_version: "1.0", created_at: now }),
      JSON.stringify({ type: "config.update", modelAlias: "kimi-code/kimi-k2.6", time: now }),
      JSON.stringify({ type: "context.append_loop_event", event: { type: "step.begin", uuid: "sb1", turnId: "0", step: 1 }, time: now }),
      JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end", uuid: "se1", turnId: "0", step: 1, usage: { input_tokens: 9000, output_tokens: 250, cache_read_input_tokens: 8000, cache_creation_input_tokens: 100 } }, time: now + 1000 }),
      JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end", uuid: "se2", turnId: "0", step: 2, usage: { input_tokens: 2000, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }, time: now + 2000 }),
    ];
    await fs.writeFile(wireFile, lines.join("\n") + "\n");

    const cursors = {};
    const result = await parseKimiCodeIncremental({ wireFiles: [wireFile], cursors, queuePath });
    assert.equal(result.recordsProcessed, 2);
    assert.equal(result.eventsAggregated, 2);
    assert.equal(result.bucketsQueued, 1);

    assert.ok(Array.isArray(cursors.kimiCode?.seenIds));
    assert.equal(cursors.kimiCode.seenIds.length, 2);
    assert.ok(cursors.kimiCode.seenIds.includes("se1"));
    assert.ok(cursors.kimiCode.seenIds.includes("se2"));

    const queued = (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "kimi");
    assert.equal(queued[0].model, "kimi-k2.6");
    assert.equal(queued[0].input_tokens, 11000);
    assert.equal(queued[0].output_tokens, 330);
    assert.equal(queued[0].cached_input_tokens, 8000);
    assert.equal(queued[0].cache_creation_input_tokens, 100);
    assert.equal(queued[0].total_tokens, 11000 + 330 + 8000 + 100);

    // idempotent re-parse
    const result2 = await parseKimiCodeIncremental({ wireFiles: [wireFile], cursors, queuePath });
    assert.equal(result2.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKimiCodeIncremental handles OpenAI-compat usage (cached folded into input_tokens)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-code-oai-"));
  try {
    const sessDir = path.join(tmp, "sessions", "wd_proj_abc", "session_002", "agents", "main");
    await fs.mkdir(sessDir, { recursive: true });
    const wireFile = path.join(sessDir, "wire.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const now = 1780000000000;
    const lines = [
      JSON.stringify({ type: "metadata", protocol_version: "1.3", created_at: now }),
      JSON.stringify({ type: "config.update", modelAlias: "kimi-code/kimi-k2.6", time: now }),
      JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end", uuid: "oai1", turnId: "0", step: 1, usage: { input_tokens: 5000, output_tokens: 120, input_tokens_details: { cached_tokens: 4000 } } }, time: now + 1000 }),
    ];
    await fs.writeFile(wireFile, lines.join("\n") + "\n");

    const cursors = {};
    const result = await parseKimiCodeIncremental({ wireFiles: [wireFile], cursors, queuePath });
    assert.equal(result.eventsAggregated, 1);

    const queued = (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(queued[0].input_tokens, 1000); // 5000 - 4000 cached
    assert.equal(queued[0].cached_input_tokens, 4000);
    assert.equal(queued[0].output_tokens, 120);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKimiCodeIncremental reads step.end events with camelCase usage (kimi-code 0.6.0+)", async () => {
  // Real wire shape on @moonshot-ai/kimi-code 0.6.0/0.7.0/0.9.0: response.usage
  // is { inputOther, inputCacheRead, inputCacheCreation, output } where
  // inputOther is fresh (non-cached) input. Issue #135 — the old parser only
  // recognized Anthropic-style keys, so every camelCase step.end read as $0/0t.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-code-camel-"));
  try {
    const sessDir = path.join(tmp, "sessions", "wd_proj_xyz", "session_003", "agents", "main");
    await fs.mkdir(sessDir, { recursive: true });
    const wireFile = path.join(sessDir, "wire.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const now = 1780000000000;
    const lines = [
      JSON.stringify({ type: "metadata", protocol_version: "1.0", created_at: now }),
      JSON.stringify({ type: "config.update", modelAlias: "kimi-code/kimi-k2.6", time: now }),
      JSON.stringify({ type: "context.append_loop_event", event: { type: "step.begin", uuid: "sb1", turnId: "0", step: 1 }, time: now }),
      JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end", uuid: "ce1", turnId: "0", step: 1, usage: { inputOther: 1500, inputCacheRead: 8000, inputCacheCreation: 100, output: 250 } }, time: now + 1000 }),
      // usage.record carries the SAME per-step usage — must NOT be double-counted.
      JSON.stringify({ type: "usage.record", model: "kimi-code/kimi-k2.6", usage: { inputOther: 1500, inputCacheRead: 8000, inputCacheCreation: 100, output: 250 }, usageScope: "session", time: now + 1000 }),
      JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end", uuid: "ce2", turnId: "0", step: 2, usage: { inputOther: 2000, inputCacheRead: 0, inputCacheCreation: 0, output: 80 } }, time: now + 2000 }),
    ];
    await fs.writeFile(wireFile, lines.join("\n") + "\n");

    const cursors = {};
    const result = await parseKimiCodeIncremental({ wireFiles: [wireFile], cursors, queuePath });
    assert.equal(result.recordsProcessed, 2);
    assert.equal(result.eventsAggregated, 2);

    const queued = (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].source, "kimi");
    assert.equal(queued[0].model, "kimi-k2.6");
    assert.equal(queued[0].input_tokens, 3500); // 1500 + 2000, no cache subtraction
    assert.equal(queued[0].output_tokens, 330);
    assert.equal(queued[0].cached_input_tokens, 8000);
    assert.equal(queued[0].cache_creation_input_tokens, 100);
    assert.equal(queued[0].total_tokens, 3500 + 330 + 8000 + 100);

    // idempotent re-parse
    const result2 = await parseKimiCodeIncremental({ wireFiles: [wireFile], cursors, queuePath });
    assert.equal(result2.eventsAggregated, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKimiCodeIncremental returns zero when no wire files exist", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-code-empty-"));
  try {
    const queuePath = path.join(tmp, "queue.jsonl");
    const cursors = {};
    const result = await parseKimiCodeIncremental({ wireFiles: [], cursors, queuePath });
    assert.equal(result.recordsProcessed, 0);
    assert.equal(result.eventsAggregated, 0);
    assert.equal(result.bucketsQueued, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveKimiCodeWireFiles walks agents/<name>/wire.jsonl inside sessions", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-code-resolve-"));
  try {
    const d1 = path.join(tmp, ".kimi-code", "sessions", "wd_a_123", "session_x", "agents", "main");
    const d2 = path.join(tmp, ".kimi-code", "sessions", "wd_b_456", "session_y", "agents", "sub");
    await fs.mkdir(d1, { recursive: true });
    await fs.mkdir(d2, { recursive: true });
    await fs.writeFile(path.join(d1, "wire.jsonl"), "");
    await fs.writeFile(path.join(d2, "wire.jsonl"), "");

    const files = resolveKimiCodeWireFiles({ KIMI_CODE_HOME: path.join(tmp, ".kimi-code") });
    assert.equal(files.length, 2);
    assert.ok(files.every((f) => f.endsWith("wire.jsonl")));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("resolveKimiCodeDefaultModel extracts model from config.toml", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-code-model-"));
  try {
    await fs.writeFile(path.join(tmp, "config.toml"), 'default_model = "kimi-code/kimi-k2.6"\n');
    const model = resolveKimiCodeDefaultModel({ KIMI_CODE_HOME: tmp });
    assert.equal(model, "kimi-k2.6");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("parseKimiCodeIncremental persists model from config.update on cursor for incremental resumes", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "tt-kimi-code-resume-"));
  try {
    const sessDir = path.join(tmp, "sessions", "wd_z_999", "session_r", "agents", "main");
    await fs.mkdir(sessDir, { recursive: true });
    const wireFile = path.join(sessDir, "wire.jsonl");
    const queuePath = path.join(tmp, "queue.jsonl");
    const now = 1780000000000;

    // First write: config.update + one step.end
    await fs.writeFile(wireFile, [
      JSON.stringify({ type: "metadata", protocol_version: "1.0", created_at: now }),
      JSON.stringify({ type: "config.update", modelAlias: "kimi-code/kimi-k2.6", time: now }),
      JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end", uuid: "r1", turnId: "0", step: 1, usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }, time: now + 500 }),
    ].join("\n") + "\n");

    const cursors = {};
    await parseKimiCodeIncremental({ wireFiles: [wireFile], cursors, queuePath });
    assert.equal(cursors.kimiCode.fileOffsets[wireFile].model, "kimi-k2.6");

    // Second write: append step.end without config.update (incremental resume)
    await fs.appendFile(wireFile, JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end", uuid: "r2", turnId: "0", step: 2, usage: { input_tokens: 200, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }, time: now + 2000 }) + "\n");

    const result2 = await parseKimiCodeIncremental({ wireFiles: [wireFile], cursors, queuePath });
    assert.equal(result2.eventsAggregated, 1);

    const queued = (await fs.readFile(queuePath, "utf8")).trim().split("\n").map(JSON.parse);
    const lastEntry = queued[queued.length - 1];
    assert.equal(lastEntry.model, "kimi-k2.6");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("free-pi yields to active readers through symlinks in either direction", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-free-pi-links-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  for (const [real, alias] of [[".free-pi", ".pi"], [".pi", ".free-pi"]]) {
    const env = { HOME: path.join(home, real), TOKENTRACKER_WSL_MODE: "native-only" };
    const target = path.join(env.HOME, real, "agent");
    const link = path.join(env.HOME, alias, "agent");
    await fs.mkdir(path.join(target, "sessions"), { recursive: true });
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(target, link, "junction");
    assert.equal(resolveFreePiInstalls(env).collision, "pi");
    for (const [source, label] of [["pi", "pi"], ["omp", "oh-my-pi"], ["omo", "OmO"]]) {
      const selected = { ...env, [`TOKENTRACKER_${source.toUpperCase()}_AGENT_DIR`]: link };
      assert.equal(resolveFreePiInstalls(selected, key => key === source).collision, label);
      // Only pi shares per-file cursors with free-pi, so only an excluded pi
      // hands the directory over. oh-my-pi and OmO keep ownership even when a
      // scoped sync excludes them; otherwise a full sync would replay the file.
      const excluded = resolveFreePiInstalls(selected, () => false);
      const handoff = source === "pi";
      assert.deepEqual(excluded.agentDirs, handoff ? [path.join(env.HOME, ".free-pi", "agent")] : []);
      assert.equal(excluded.collision, handoff ? null : label);
    }
  }
});

test("free-pi wsl-first prefers a sessions directory without redirecting explicit overrides", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-free-pi-first-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { HOME: home, TOKENTRACKER_WSL_MODE: "wsl-first" };
  const native = path.join(home, ".free-pi");
  const wslHome = path.join(home, "wsl", ".free-pi");
  const relativeFile = path.join("agent", "sessions", "project", "session.jsonl");
  await fs.mkdir(path.dirname(path.join(native, relativeFile)), { recursive: true });
  await fs.writeFile(path.join(native, relativeFile), "");
  await fs.mkdir(path.join(wslHome, "agent"), { recursive: true });

  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  t.mock.method(require("../src/lib/wsl-probe"), "discoverWslHome", (name, { existsSync }) =>
    name === ".free-pi" && (existsSync || fssync.existsSync)(wslHome) ? wslHome : null);

  // Incomplete WSL installs are skipped, but never redirect an explicit path.
  assert.deepEqual(resolveFreePiSessionFiles(env), [path.join(native, relativeFile)]);
  for (const override of [{ TOKENTRACKER_FREE_PI_HOME: wslHome },
    { TOKENTRACKER_FREE_PI_AGENT_DIR: path.join(wslHome, "agent") }]) {
    assert.deepEqual(resolveFreePiSessionFiles({ ...env, ...override }), []);
  }
  await fs.writeFile(path.join(wslHome, "agent", "sessions"), "");
  assert.deepEqual(resolveFreePiSessionFiles(env), [path.join(native, relativeFile)]);
  await fs.unlink(path.join(wslHome, "agent", "sessions"));
  await fs.mkdir(path.dirname(path.join(wslHome, relativeFile)), { recursive: true });
  await fs.writeFile(path.join(wslHome, relativeFile), "");
  assert.deepEqual(resolveFreePiSessionFiles(env), [path.join(wslHome, relativeFile)]);
});

test("free-pi discovers, gates and deduplicates each Windows both-mode install", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "tt-free-pi-both-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { HOME: home, TOKENTRACKER_WSL_MODE: "both" };
  const native = path.join(home, ".free-pi", "agent");
  const linux = path.join(home, "wsl", ".free-pi", "agent");
  const file = path.join("sessions", "project", "session.jsonl");
  await fs.mkdir(path.dirname(path.join(linux, file)), { recursive: true });
  await fs.writeFile(path.join(linux, file), "");
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", platform));
  t.mock.method(require("../src/lib/wsl-probe"), "discoverWslHome", (name, { env }) =>
    name === ".free-pi" && env.TOKENTRACKER_WSL_MODE !== "native-only" ? path.dirname(linux) : null);
  assert.deepEqual(resolveFreePiSessionFiles(env), [path.join(linux, file)]);
  await fs.mkdir(path.dirname(path.join(native, file)), { recursive: true });
  await fs.writeFile(path.join(native, file), "");
  assert.deepEqual(resolveFreePiSessionFiles(env), [path.join(native, file), path.join(linux, file)]);
  for (const [claimed, remaining] of [[native, linux], [linux, native]]) {
    const selected = { ...env, TOKENTRACKER_PI_AGENT_DIR: claimed };
    assert.deepEqual(resolveFreePiSessionFiles(selected), [path.join(remaining, file)]);
  }
  await fs.rm(linux, { recursive: true });
  await fs.symlink(native, linux, "junction");
  assert.deepEqual(resolveFreePiSessionFiles(env), [path.join(native, file)]);
});
