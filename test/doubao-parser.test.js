"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  estimateDoubaoTextTokens,
  estimateDoubaoSkillCatalogTokens,
  isDoubaoEstimateEnabled,
  isDoubaoExactEnabled,
  parseDoubaoIncremental,
  parseDoubaoUsageIncremental,
  resolveDoubaoSessionDiscovery,
  resolveDoubaoSessionFiles,
  resolveDoubaoSystemTokens,
  resolveDoubaoWorkspaceRoot,
} = require("../src/lib/rollout");
const {
  decodeIdbValue,
  doubaoValueUsageEvents,
  harvestDoubaoIdbStore,
  parseLevelDbLogChunk,
  snappyUncompress,
  writeBatchValues,
} = require("../src/lib/doubao-idb");

function readRows(queuePath) {
  if (!fs.existsSync(queuePath)) return [];
  return fs
    .readFileSync(queuePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writeTrajectory(workspace, session, agent, messages) {
  const dir = path.join(workspace, ".sessions", session, "agents", agent, "system");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "trajectory.jsonl");
  fs.writeFileSync(
    filePath,
    messages.map((message) => `${JSON.stringify(message)}\n`).join(""),
    "utf8",
  );
  return filePath;
}

function appendTrajectory(filePath, messages) {
  fs.appendFileSync(
    filePath,
    messages.map((message) => `${JSON.stringify(message)}\n`).join(""),
    "utf8",
  );
}

async function withDoubaoClock(nowMs, fn) {
  const originalNow = Date.now;
  Date.now = () => nowMs;
  try {
    return await fn();
  } finally {
    Date.now = originalNow;
  }
}

function doubaoEnv(workspace, extra = {}) {
  return {
    TOKENTRACKER_DOUBAO_HOME: workspace,
    TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000",
    ...extra,
  };
}

test("resolveDoubaoWorkspaceRoot follows LOCALAPPDATA and the env override", () => {
  const localAppData = path.resolve(os.tmpdir(), "tt-doubao-localappdata");
  const home = path.resolve(os.tmpdir(), "tt-doubao-home");
  assert.equal(
    resolveDoubaoWorkspaceRoot({ LOCALAPPDATA: localAppData, HOME: home, USERPROFILE: home }),
    path.join(localAppData, "Doubao", "User Data", "Default", ".doubao", "agent_mode", "workspace"),
  );
  const override = path.resolve(os.tmpdir(), "tt-doubao-workspace");
  assert.equal(
    resolveDoubaoWorkspaceRoot({
      LOCALAPPDATA: localAppData,
      HOME: home,
      USERPROFILE: home,
      TOKENTRACKER_DOUBAO_HOME: override,
    }),
    override,
  );
  if (process.platform === "win32") {
    assert.equal(
      resolveDoubaoWorkspaceRoot({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }),
      path.join("C:\\Users\\me\\AppData\\Local", "Doubao", "User Data", "Default", ".doubao", "agent_mode", "workspace"),
    );
    assert.equal(
      resolveDoubaoWorkspaceRoot({
        LOCALAPPDATA: "C:\\ignored",
        TOKENTRACKER_DOUBAO_HOME: "D:\\workspace\\doubao",
      }),
      path.resolve("D:\\workspace\\doubao"),
    );
  }
});

test("resolveDoubaoSessionFiles lists every agent transcript", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-files-"));
  try {
    const a = writeTrajectory(workspace, "conv-1", "agent-a", [{ role: "user", content: "hi" }]);
    const b = writeTrajectory(workspace, "conv-2", "agent-b", [{ role: "user", content: "hi" }]);
    fs.mkdirSync(path.join(workspace, ".sessions", "conv-3", "agents", "agent-c"), { recursive: true });
    assert.deepEqual(resolveDoubaoSessionFiles(doubaoEnv(workspace)), [a, b].sort());
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("resolveDoubaoSessionDiscovery reports unreadable sessions directories", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-discovery-"));
  try {
    const sessionsPath = path.join(workspace, ".sessions");
    fs.writeFileSync(sessionsPath, "not a directory", "utf8");
    const discovery = resolveDoubaoSessionDiscovery(doubaoEnv(workspace));
    assert.deepEqual(discovery.files, []);
    assert.equal(discovery.errors.length, 1);
    assert.equal(discovery.errors[0].path, sessionsPath);
    assert.equal(discovery.errors[0].code, "ENOTDIR");
    assert.deepEqual(resolveDoubaoSessionFiles(doubaoEnv(workspace)), []);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("isDoubaoEstimateEnabled is opt-in only", () => {
  assert.equal(isDoubaoEstimateEnabled({}), false);
  assert.equal(isDoubaoEstimateEnabled({ TOKENTRACKER_DOUBAO_ESTIMATE: "0" }), false);
  assert.equal(isDoubaoEstimateEnabled({ TOKENTRACKER_DOUBAO_ESTIMATE: "true" }), true);
  assert.equal(isDoubaoEstimateEnabled({ TOKENTRACKER_DOUBAO_ESTIMATE: " 1 " }), true);
});

test("estimateDoubaoTextTokens bills CJK per character and ASCII per 3.6 chars", () => {
  assert.equal(estimateDoubaoTextTokens(""), 0);
  assert.equal(estimateDoubaoTextTokens("中文abc"), 3);
  assert.equal(estimateDoubaoTextTokens("x".repeat(36)), 10);
});

test("parseDoubaoIncremental rebuilds every round trip from the transcript", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-parse-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace);
  try {
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: "hi",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", content: "x".repeat(36), tool_call_id: "c1" },
      { role: "assistant", content: "done" },
    ]);

    const result = await parseDoubaoIncremental({
      sessionFiles: [filePath],
      cursors,
      queuePath,
      env,
    });
    assert.deepEqual(result, { recordsProcessed: 1, eventsAggregated: 1, bucketsQueued: 1 });

    const [row] = readRows(queuePath);
    assert.equal(row.source, "doubao");
    assert.equal(row.model, "doubao-agent");
    // prompt = 1000 (system floor) then 1007, output = 3 + 1
    assert.equal(row.input_tokens, 2039);
    assert.equal(row.output_tokens, 4);
    assert.equal(row.total_tokens, 2043);
    assert.equal(row.cached_input_tokens, 0);
    assert.equal(row.conversation_count, 1);
    assert.equal(row.usage_precision, "estimated");

    // Re-running with no new bytes is a no-op.
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    const rowsAfterNoop = readRows(queuePath);
    assert.equal(rowsAfterNoop.length, 1);
    assert.equal(rowsAfterNoop[0].total_tokens, 2043);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("parseDoubaoIncremental only bills appended turns and keeps one conversation", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-append-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace);
  const bucketTime = new Date("2026-12-01T10:06:00.000Z");
  try {
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    fs.utimesSync(filePath, bucketTime, bucketTime);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });

    appendTrajectory(filePath, [
      { role: "user", content: "again" },
      { role: "assistant", content: "ok" },
    ]);
    fs.utimesSync(filePath, bucketTime, bucketTime);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });

    const rows = readRows(queuePath);
    const latest = rows.at(-1);
    // turn 1: user "hello" (1) -> prompt 1007, output 1, context 1014
    // turn 2: user "again" (1) -> prompt 1021, output 1
    assert.equal(latest.input_tokens, 1007 + 1021);
    assert.equal(latest.output_tokens, 2);
    assert.equal(latest.conversation_count, 1);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("a failed queue append leaves doubao cursors staged and does not double-bill on retry", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-stage-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const savedQueuePath = path.join(workspace, "queue.saved.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace);
  const doubaoTotals = () =>
    Object.entries(cursors.hourly?.buckets || {})
      .filter(([key]) => key.startsWith("doubao|"))
      .reduce((sum, [, bucket]) => sum + (bucket.totals?.input_tokens || 0), 0);
  try {
    const bucketTime = new Date("2026-12-01T10:05:00.000Z");
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    fs.utimesSync(filePath, bucketTime, bucketTime);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    assert.equal(doubaoTotals(), 1007);

    appendTrajectory(filePath, [
      { role: "user", content: "again" },
      { role: "assistant", content: "ok" },
    ]);
    fs.utimesSync(filePath, bucketTime, bucketTime);
    fs.renameSync(queuePath, savedQueuePath);
    fs.mkdirSync(queuePath);
    await assert.rejects(
      parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env }),
    );
    // Nothing from the failed run may leak into the caller's cursor.
    assert.equal(doubaoTotals(), 1007);
    assert.equal(cursors.doubao.files[filePath].accountedTurns, 1);

    fs.rmdirSync(queuePath);
    fs.renameSync(savedQueuePath, queuePath);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    const rows = readRows(queuePath);
    assert.equal(rows.at(-1).input_tokens, 1007 + 1021);
    assert.equal(doubaoTotals(), 1007 + 1021);
    assert.equal(cursors.doubao.files[filePath].accountedTurns, 2);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("parseDoubaoIncremental counts a conversation even when the transcript was empty at first sight", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-empty-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace);
  try {
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", []);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    assert.equal(readRows(queuePath).length, 0);

    appendTrajectory(filePath, [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });

    const [row] = readRows(queuePath);
    assert.equal(row.conversation_count, 1);
    assert.equal(row.input_tokens, 1007);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("parseDoubaoIncremental skips the already-billed prefix when a transcript shrinks", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-rewrite-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace);
  try {
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    const rowsBefore = readRows(queuePath).length;

    // The runtime rewrote the file shorter than the cursor offset.
    fs.writeFileSync(filePath, `${JSON.stringify({ role: "user", content: "h" })}\n`, "utf8");
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });

    assert.equal(readRows(queuePath).length, rowsBefore);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("parseDoubaoIncremental rebuilds retained context after a transcript shrinks", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-shrink-context-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace);
  try {
    const bucketTime = new Date("2026-12-01T10:05:00.000Z");
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    fs.utimesSync(filePath, bucketTime, bucketTime);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    const rowsBefore = readRows(queuePath).length;

    // Rewrite shorter, keeping only the already-billed user message.
    fs.writeFileSync(
      filePath,
      `${JSON.stringify({ role: "user", content: "hello" })}\n`,
      "utf8",
    );
    fs.utimesSync(filePath, bucketTime, bucketTime);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    assert.equal(readRows(queuePath).length, rowsBefore);
    // Retained "hello" (1 token + 6 framing) is still part of the next prompt.
    assert.equal(cursors.doubao.files[filePath].contextTokens, 1007);

    appendTrajectory(filePath, [
      { role: "user", content: "x".repeat(36) },
      { role: "assistant", content: "ok" },
    ]);
    fs.utimesSync(filePath, bucketTime, bucketTime);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    const latest = readRows(queuePath).at(-1);
    // Same bucket: old 1007 + new prompt (1007 retained + 10 + 6 framing = 1023).
    assert.equal(latest.input_tokens, 1007 + 1023);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("skill catalog is measured from SKILL.md frontmatter and added to the floor", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-catalog-"));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  const localAppData = path.join(root, "local");
  const skillDir = path.join(workspace, ".skills", "alpha");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: alpha\ndescription: 处理中文任务\n---\n\nbody\n",
    "utf8",
  );
  const env = {
    TOKENTRACKER_DOUBAO_HOME: workspace,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
  };
  try {
    const entry =
      estimateDoubaoTextTokens("alpha") +
      estimateDoubaoTextTokens("处理中文任务") +
      estimateDoubaoTextTokens("location: alpha") +
      6;
    assert.equal(estimateDoubaoSkillCatalogTokens(env), entry);
    assert.equal(resolveDoubaoSystemTokens(env), 4000 + entry);
    assert.equal(
      resolveDoubaoSystemTokens({ ...env, TOKENTRACKER_DOUBAO_SKILL_CATALOG: "0" }),
      4000,
    );

    const queuePath = path.join(root, "queue.jsonl");
    const cursors = {};
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    const [row] = readRows(queuePath);
    // prompt = 8000 + catalog, then the first user message (1 token + 6)
    assert.equal(row.input_tokens, 4000 + entry + 7);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sub-agents skip the skill catalog while main agents include it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-role-"));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  const localAppData = path.join(root, "local");
  const manifestDir = path.join(localAppData, "Doubao", "Application", "app", "task-mode-resource", "runtime-bundle");
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(
    path.join(manifestDir, "manifest.json"),
    JSON.stringify({ skill_meta_list: [{ name: "alpha", description: "处理中文任务" }] }),
    "utf8",
  );
  const env = {
    TOKENTRACKER_DOUBAO_HOME: workspace,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
  };
  try {
    const mainFile = writeTrajectory(workspace, "conv-main", "agent-main", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    fs.writeFileSync(path.join(path.dirname(path.dirname(mainFile)), "assignment.md"), "- Role: main\n", "utf8");
    const subFile = writeTrajectory(workspace, "conv-sub", "agent-sub", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    fs.writeFileSync(path.join(path.dirname(path.dirname(subFile)), "assignment.md"), "- Role: subagent\n", "utf8");
    const bucketTime = new Date("2026-12-01T10:06:00.000Z");
    fs.utimesSync(mainFile, bucketTime, bucketTime);
    fs.utimesSync(subFile, bucketTime, bucketTime);

    const entry =
      estimateDoubaoTextTokens("alpha") +
      estimateDoubaoTextTokens("处理中文任务") +
      estimateDoubaoTextTokens("location: alpha") +
      6;
    const queuePath = path.join(root, "queue.jsonl");
    const cursors = {};
    await parseDoubaoIncremental({ sessionFiles: [mainFile, subFile], cursors, queuePath, env });
    const rows = readRows(queuePath);
    // Both rows land in one half-hour bucket, so the bucket holds the sum.
    // main: 4000 + catalog + "hello" (1+6)
    // sub:  4000 + "hello" (1+6)
    assert.equal(rows[0].input_tokens, 4007 + entry + 4007);
    assert.equal(rows[0].conversation_count, 2);
    assert.equal(cursors.doubao.files[mainFile].fixedTokens, 4000 + entry);
    assert.equal(cursors.doubao.files[subFile].fixedTokens, 4000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("attached images are billed as vision input on top of their message", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-image-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_IMAGE_TOKENS: "500" });
  try {
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "hi", image_link_list: ["https://example.com/a.png"] },
      { role: "assistant", content: "ok" },
    ]);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    const [row] = readRows(queuePath);
    // 1000 floor + "hi" (1) + 6 + one image (500)
    assert.equal(row.input_tokens, 1507);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("prompts longer than the context window are capped", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-limit-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_CONTEXT_LIMIT: "1500" });
  try {
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "x".repeat(3600) },
      { role: "assistant", content: "ok" },
    ]);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });
    const [row] = readRows(queuePath);
    // 1000 floor + 1000 tokens of user text + 6 would be 2006; capped at 1500.
    assert.equal(row.input_tokens, 1500);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("a changed system overhead shifts the stored context instead of resetting it", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-delta-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  const bucketTime = new Date("2026-12-01T10:06:00.000Z");
  try {
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    fs.utimesSync(filePath, bucketTime, bucketTime);
    await parseDoubaoIncremental({
      sessionFiles: [filePath],
      cursors,
      queuePath,
      env: doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000" }),
    });
    // context = 1000 + "hello" (1+6) + "hi" (1+6) = 1014
    assert.equal(cursors.doubao.files[filePath].contextTokens, 1014);

    appendTrajectory(filePath, [
      { role: "user", content: "x" },
      { role: "assistant", content: "y" },
    ]);
    fs.utimesSync(filePath, bucketTime, bucketTime);
    await parseDoubaoIncremental({
      sessionFiles: [filePath],
      cursors,
      queuePath,
      env: doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "2000" }),
    });
    const latest = readRows(queuePath).at(-1);
    // Same half-hour bucket, so the row holds both runs. Run 2 starts at
    // 1014 + 1000 (delta) = 2014, then "x" rounds to 0 tokens (+6 framing).
    assert.equal(latest.input_tokens, 1007 + 2020);
    assert.equal(cursors.doubao.systemTokens, 2000);
    // context after run 2 = 2014 + 6 + 6
    assert.equal(cursors.doubao.files[filePath].contextTokens, 2026);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("a transcript absent during an overhead change keeps its own baseline", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-overhead-per-file-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  try {
    const fileA = writeTrajectory(workspace, "conv-a", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    const fileB = writeTrajectory(workspace, "conv-b", "agent-b", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    await parseDoubaoIncremental({
      sessionFiles: [fileA, fileB],
      cursors,
      queuePath,
      env: doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000" }),
    });
    const bBefore = cursors.doubao.files[fileB];
    assert.equal(bBefore.contextTokens, 1014);

    // Only A is visible while the configured overhead changes.
    appendTrajectory(fileA, [
      { role: "user", content: "x" },
      { role: "assistant", content: "y" },
    ]);
    await parseDoubaoIncremental({
      sessionFiles: [fileA],
      cursors,
      queuePath,
      env: doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "2000" }),
    });
    assert.equal(cursors.doubao.files[fileB].fixedTokens, 1000);

    // B returns under the new overhead; its 1000-token baseline rebases to 2000.
    appendTrajectory(fileB, [
      { role: "user", content: "x" },
      { role: "assistant", content: "y" },
    ]);
    await parseDoubaoIncremental({
      sessionFiles: [fileA, fileB],
      cursors,
      queuePath,
      env: doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "2000" }),
    });
    // context = 1014 - 1000 + 2000 = 2014; + "x" (6 framing) + "y" (6) = 2026.
    assert.equal(cursors.doubao.files[fileB].contextTokens, 2026);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("more than 5000 discovered transcripts keep their progress across syncs", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-cap-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace);
  try {
    const files = [];
    for (let i = 0; i < 5001; i++) {
      const filePath = path.join(workspace, `transcript-${String(i).padStart(4, "0")}.jsonl`);
      const lines =
        i === 0
          ? [
              { role: "user", content: "hello" },
              { role: "assistant", content: "hi" },
            ]
          : [];
      fs.writeFileSync(
        filePath,
        lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
        "utf8",
      );
      files.push(filePath);
    }
    await parseDoubaoIncremental({ sessionFiles: files, cursors, queuePath, env });
    assert.equal(Object.keys(cursors.doubao.files).length, 5001);
    assert.equal(readRows(queuePath).length, 1);

    await parseDoubaoIncremental({ sessionFiles: files, cursors, queuePath, env });
    assert.equal(Object.keys(cursors.doubao.files).length, 5001);
    assert.equal(readRows(queuePath).length, 1, "the first transcript must not be re-billed");
    assert.equal(readRows(queuePath)[0].input_tokens, 1007);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

// ── IndexedDB exact-usage fixtures ──────────────────────────────────────────

function varint(n) {
  const bytes = [];
  let v = n;
  for (;;) {
    const b = v & 0x7f;
    v = Math.floor(v / 128);
    bytes.push(v > 0 ? b | 0x80 : b);
    if (v === 0) break;
  }
  return Buffer.from(bytes);
}

// Minimal V8 ValueSerializer writer: exactly what the reader understands.
function v8Str(s) {
  const b = Buffer.from(s, "latin1");
  return Buffer.concat([Buffer.from([0x22]), varint(b.length), b]);
}
function v8Obj(pairs) {
  const parts = [Buffer.from([0x6f])];
  for (const [k, v] of pairs) parts.push(v8Str(k), v);
  parts.push(Buffer.from([0x7b]), varint(pairs.length));
  return Buffer.concat(parts);
}
function v8Double(n) {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(n, 0);
  return Buffer.concat([Buffer.from([0x4e]), b]);
}

// A redux state value holding one usage message, padded past the 200-byte
// minimum the harvester applies to leveldb values.
function usageStateValue({ sessionId = "sid-1", messageId = "mid-1", conversationId, createTimeMs, usageJson }) {
  const root = v8Obj([
    ["state", v8Obj([
      ["mainTaskDataMap", v8Obj([
        [sessionId, v8Obj([
          ["receivedMessages", v8Obj([
            [messageId, v8Obj([
              ["conversationId", v8Str(conversationId)],
              ["extra", v8Obj([
                ["create_time", v8Double(createTimeMs)],
                ["ext", v8Obj([
                  ["context_window_usage", v8Str(usageJson)],
                  ["user_question_round", v8Str("1")],
                  ["agent_name", v8Str("Agent-GeneralTask")],
                ])],
              ])],
            ])],
          ])],
        ])],
      ])],
    ])],
    ["pad", v8Str("x".repeat(400))],
  ]);
  return Buffer.concat([varint(1), Buffer.from([0xff]), varint(21), Buffer.from([0xff]), varint(15), root]);
}

// Wrap SSV bits in the Doubao fork's snappy compression header (ff 11 02)
// using an all-literal snappy stream.
function snappyLiteralStream(data) {
  const l = data.length - 1;
  if (l < 60) return Buffer.concat([Buffer.from([l << 2]), data]);
  const bytesNeeded = l < 256 ? 1 : l < 65536 ? 2 : 3;
  const lenBytes = Buffer.alloc(bytesNeeded);
  lenBytes.writeUIntLE(l, 0, bytesNeeded);
  return Buffer.concat([Buffer.from([(60 + bytesNeeded - 1) << 2]), lenBytes, data]);
}
function compressedUsageStateValue(opts) {
  const plain = usageStateValue(opts);
  // strip the leading version varint, wrap the SSV bits, restore the varint
  let p = 0;
  while (plain[p] & 0x80) p++;
  p++;
  const bits = plain.subarray(p);
  return Buffer.concat([plain.subarray(0, p), Buffer.from([0xff, 0x11, 0x02]), varint(bits.length), snappyLiteralStream(bits)]);
}

// im-sdk journal entry: 0x0a + varint(len) + protobuf { 1: key, 2: idb value }
function imSdkJournalValueWrap(idbValue) {
  const keyField = Buffer.concat([Buffer.from([0x0a]), varint(5), Buffer.from([1, 2, 3, 4, 5])]);
  const valueField = Buffer.concat([Buffer.from([0x12]), varint(idbValue.length), idbValue]);
  const payload = Buffer.concat([keyField, valueField]);
  return Buffer.concat([Buffer.from([0x0a]), varint(payload.length), payload]);
}

// Write batch: seq(8) + count(4) + kTypeValue entries (varint key + value).
function writeBatch(values) {
  const head = Buffer.alloc(12);
  head.writeBigUInt64LE(1n, 0);
  head.writeUInt32LE(values.length, 8);
  const parts = [head];
  for (const v of values) {
    const key = Buffer.from("k", "latin1");
    parts.push(Buffer.from([0x01]), varint(key.length), key, varint(v.length), v);
  }
  return Buffer.concat(parts);
}

// One full WAL record: crc(4, unchecked) + len(2) + type(1=full).
function walRecord(payload) {
  const header = Buffer.alloc(7);
  header.writeUInt16LE(payload.length, 4);
  header[6] = 1;
  return Buffer.concat([header, payload]);
}

// Minimal uncompressed SSTable: one data block, one index entry, footer.
function buildSstable(values) {
  const entries = [];
  values.forEach((value, i) => {
    const key = Buffer.from(`key${i}`, "latin1");
    entries.push(Buffer.concat([varint(0), varint(key.length), varint(value.length), key, value]));
  });
  const restarts = Buffer.alloc(8);
  restarts.writeUInt32LE(0, 0);
  restarts.writeUInt32LE(1, 4);
  const dataBlock = Buffer.concat([...entries, restarts]);
  const indexKey = Buffer.from("zz", "latin1");
  const handle = Buffer.concat([varint(0), varint(dataBlock.length)]);
  const indexEntry = Buffer.concat([varint(0), varint(indexKey.length), varint(handle.length), indexKey, handle]);
  const indexRestarts = Buffer.alloc(8);
  indexRestarts.writeUInt32LE(0, 0);
  indexRestarts.writeUInt32LE(1, 4);
  const indexBlock = Buffer.concat([indexEntry, indexRestarts]);
  const metaHandle = Buffer.concat([varint(0), varint(0)]);
  const indexHandle = Buffer.concat([varint(dataBlock.length), varint(indexBlock.length)]);
  const magic = Buffer.alloc(8);
  magic.writeBigUInt64LE(0xdb4775248b80fb57n, 0);
  const footer = Buffer.concat([metaHandle, indexHandle, Buffer.alloc(48 - metaHandle.length - indexHandle.length - 8), magic]);
  return Buffer.concat([dataBlock, indexBlock, footer]);
}

function usageJson(sp, ms, sk, tl) {
  return JSON.stringify({ system_prompt: sp, messages: ms, skills: sk, tools: tl, total_window_size: 256000 });
}

function writeIdbStore(root, fileName, buffers) {
  const storeDir = path.join(root, "chrome_doubao-launcher_0.indexeddb.leveldb");
  fs.mkdirSync(storeDir, { recursive: true });
  const filePath = path.join(storeDir, fileName);
  fs.writeFileSync(filePath, Buffer.concat(buffers));
  return filePath;
}

const FIXED_T = Date.parse("2026-12-01T10:05:00.000Z");

test("snappyUncompress handles literals and copy elements", () => {
  // stream: varint(9) + literal "abcde" + copy1(offset 5, len 4) -> "abcdeabcd"
  const literal = Buffer.concat([Buffer.from([4 << 2]), Buffer.from("abcde", "latin1")]);
  const copy1 = Buffer.from([0x01, 0x05], "latin1"); // tag: len 4+0, offset hi 0; offset lo 5
  const stream = Buffer.concat([varint(9), literal, copy1]);
  assert.equal(snappyUncompress(stream).toString("latin1"), "abcdeabcd");
  // copy2: 6 bytes from offset 9 over "abcdeabcd" -> "abcde" + "abcdabc" wait:
  // build output "abcdeabcd" then copy2(offset 9, len 6) appends "abcdea" -> 15
  const copy2 = Buffer.concat([Buffer.from([((6 - 1) << 2) | 2]), Buffer.from([9, 0])]);
  const stream2 = Buffer.concat([varint(15), literal, copy1, copy2]);
  assert.equal(snappyUncompress(stream2).toString("latin1"), "abcdeabcd" + "abcdea");
});

test("isDoubaoExactEnabled defaults on and only 0/false disable it", () => {
  assert.equal(isDoubaoExactEnabled({}), true);
  assert.equal(isDoubaoExactEnabled({ TOKENTRACKER_DOUBAO_EXACT: "0" }), false);
  assert.equal(isDoubaoExactEnabled({ TOKENTRACKER_DOUBAO_EXACT: "false" }), false);
  assert.equal(isDoubaoExactEnabled({ TOKENTRACKER_DOUBAO_EXACT: "1" }), true);
});

test("decodeIdbValue reads plain SSV values and the snappy wrapper", () => {
  const opts = { conversationId: "conv-1", createTimeMs: FIXED_T, usageJson: usageJson(100, 200, 30, 50) };
  const plain = usageStateValue(opts);
  const eventsPlain = [];
  doubaoValueUsageEvents(plain, eventsPlain);
  assert.equal(eventsPlain.length, 1);
  assert.equal(eventsPlain[0].conversationId, "conv-1");
  assert.equal(eventsPlain[0].createTimeMs, FIXED_T);
  assert.deepEqual(eventsPlain[0].usage, { systemPrompt: 100, messages: 200, skills: 30, tools: 50 });

  const compressed = compressedUsageStateValue(opts);
  const eventsCompressed = [];
  doubaoValueUsageEvents(compressed, eventsCompressed);
  assert.equal(eventsCompressed.length, 1);
  assert.deepEqual(eventsCompressed[0].usage, { systemPrompt: 100, messages: 200, skills: 30, tools: 50 });

  // and through the im-sdk journal wrapper
  const journaled = imSdkJournalValueWrap(plain);
  const eventsJournal = [];
  doubaoValueUsageEvents(journaled, eventsJournal);
  assert.equal(eventsJournal.length, 1);
  assert.deepEqual(eventsJournal[0].usage, { systemPrompt: 100, messages: 200, skills: 30, tools: 50 });
});

test("harvestDoubaoIdbStore reads WAL batches and SSTables once per size", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-idb-"));
  try {
    const opts = { conversationId: "conv-1", createTimeMs: FIXED_T, usageJson: usageJson(100, 200, 30, 50) };
    const firstRecord = walRecord(writeBatch([usageStateValue(opts)]));
    const logPath = writeIdbStore(root, "000001.log", [firstRecord]);
    const files = {};
    const events = harvestDoubaoIdbStore(path.dirname(logPath), files, Date.now());
    assert.equal(events.length, 1);
    assert.equal(files[logPath].offset, firstRecord.length);

    // nothing new: same bytes harvest nothing more
    const again = harvestDoubaoIdbStore(path.dirname(logPath), files, Date.now());
    assert.equal(again.length, 0);

    // appended batch yields only the new snapshot
    const opts2 = { ...opts, usageJson: usageJson(110, 210, 35, 55) };
    const secondRecord = walRecord(writeBatch([usageStateValue(opts2)]));
    fs.appendFileSync(logPath, secondRecord);
    const third = harvestDoubaoIdbStore(path.dirname(logPath), files, Date.now());
    assert.equal(third.length, 1);
    assert.equal(third[0].usage.messages, 210);

    // SSTable values are harvested once per (file, size)
    const ldbValue = usageStateValue({ ...opts, conversationId: "conv-ldb", usageJson: usageJson(1, 2, 3, 4) });
    const ldbBytes = buildSstable([ldbValue]);
    const ldbPath = writeIdbStore(root, "000002.ldb", [ldbBytes]);
    const fromLdb = harvestDoubaoIdbStore(path.dirname(ldbPath), files, Date.now());
    assert.equal(fromLdb.filter((e) => e.conversationId === "conv-ldb").length, 1);
    assert.equal(files[ldbPath].size, ldbBytes.length);
    const fromLdbAgain = harvestDoubaoIdbStore(path.dirname(ldbPath), files, Date.now());
    assert.equal(fromLdbAgain.filter((e) => e.conversationId === "conv-ldb").length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parseDoubaoUsageIncremental bills exact input once per model call", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-exact-"));
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = { TOKENTRACKER_DOUBAO_INDEXEDDB: root };
  try {
    // same message: two distinct usage figures = two model calls; one figure
    // repeated (snapshot rewrite) collapses to a single call.
    const base = { conversationId: "conv-1", createTimeMs: FIXED_T };
    const v1 = usageStateValue({ ...base, usageJson: usageJson(100, 200, 30, 50) });
    const v1again = usageStateValue({ ...base, usageJson: usageJson(100, 200, 30, 50) });
    const v2 = usageStateValue({ ...base, usageJson: usageJson(110, 210, 35, 55) });
    const journaled = imSdkJournalValueWrap(v2);
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([v1, v1again])), walRecord(writeBatch([journaled]))]);

    const result = await parseDoubaoUsageIncremental({ sessionFiles: [], cursors, queuePath, env });
    assert.equal(result.eventsAggregated, 2);
    assert.equal(result.recordsProcessed, 1);

    const row = readRows(queuePath).find((r) => r.source === "doubao");
    assert.equal(row.input_tokens, 380 + 410);
    assert.equal(row.output_tokens, 0);
    assert.equal(row.conversation_count, 1);
    assert.equal(row.usage_precision, "reported");

    // Re-running harvests nothing new (byte cursor + event dedup).
    const again = await parseDoubaoUsageIncremental({ sessionFiles: [], cursors, queuePath, env });
    assert.equal(again.eventsAggregated, 0);
    const rows = readRows(queuePath).filter((r) => r.source === "doubao");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].input_tokens, 380 + 410);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a recycled WAL replays safely: event dedup absorbs the re-harvest", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-recycle-"));
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = { TOKENTRACKER_DOUBAO_INDEXEDDB: root };
  try {
    const value = usageStateValue({ conversationId: "conv-1", createTimeMs: FIXED_T, usageJson: usageJson(100, 200, 30, 50) });
    const logPath = writeIdbStore(root, "000001.log", [walRecord(writeBatch([value])), walRecord(writeBatch([value]))]);
    await parseDoubaoUsageIncremental({ sessionFiles: [], cursors, queuePath, env });
    assert.equal(readRows(queuePath).filter((r) => r.source === "doubao").length, 1);

    // leveldb recycles the log: the file shrinks under the cursor.
    fs.writeFileSync(logPath, walRecord(writeBatch([value])));
    const again = await parseDoubaoUsageIncremental({ sessionFiles: [], cursors, queuePath, env });
    assert.equal(again.eventsAggregated, 0);
    const rows = readRows(queuePath).filter((r) => r.source === "doubao");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("exact usage wins for live conversations; the transcript bills output only", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-live-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = { TOKENTRACKER_DOUBAO_INDEXEDDB: root, TOKENTRACKER_DOUBAO_HOME: workspace, TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000" };
  try {
    const trajPath = writeTrajectory(workspace, "conv-9", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    // Keep the transcript's mtime bucket aligned with the exact event.
    const trajTime = new Date(FIXED_T + 60_000);
    fs.utimesSync(trajPath, trajTime, trajTime);

    const value = usageStateValue({ conversationId: "conv-9", createTimeMs: FIXED_T, usageJson: usageJson(100, 200, 30, 50) });
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);

    // 1. exact reader holds the event back (a transcript exists, no verdict yet)
    const held = await parseDoubaoUsageIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
    assert.equal(held.eventsAggregated, 0);
    assert.equal(readRows(queuePath).filter((r) => r.source === "doubao").length, 0);

    // 2. the estimate reader decides: 2 turns vs 1 exact event -> exact wins,
    //    and it bills output only (input_tokens 0 from the transcript).
    await parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
    const afterEstimate = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(afterEstimate.input_tokens, 0);
    assert.equal(afterEstimate.conversation_count, 0);
    assert.equal(afterEstimate.usage_precision, "estimated");

    // 3. the exact reader flushes the held event into the same bucket
    const flushed = await parseDoubaoUsageIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
    assert.equal(flushed.eventsAggregated, 1);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
    assert.equal(row.conversation_count, 1);
    assert.equal(row.usage_precision, "mixed");
    // authority is locked: another estimate pass stays output-only
    await parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
    const rows = readRows(queuePath).filter((r) => r.source === "doubao");
    assert.equal(rows.at(-1).input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("backfilled transcripts stay estimated when they cover far more calls", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-backfill-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = { TOKENTRACKER_DOUBAO_INDEXEDDB: root, TOKENTRACKER_DOUBAO_HOME: workspace, TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000" };
  try {
    const messages = [];
    for (let i = 0; i < 5; i++) {
      messages.push({ role: "user", content: "xxxxx" });
      messages.push({ role: "assistant", content: "" });
    }
    const trajPath = writeTrajectory(workspace, "conv-10", "agent-a", messages);
    const trajTime = new Date(FIXED_T + 60_000);
    fs.utimesSync(trajPath, trajTime, trajTime);

    const value = usageStateValue({ conversationId: "conv-10", createTimeMs: FIXED_T, usageJson: usageJson(100, 200, 30, 50) });
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);

    await parseDoubaoUsageIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
    await parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
    const dropped = await parseDoubaoUsageIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
    assert.equal(dropped.eventsAggregated, 0);

    const row = readRows(queuePath).find((r) => r.source === "doubao");
    // transcript estimate: turn prompts 1007 + 1020 + 1033 + 1046 + 1059
    assert.equal(row.input_tokens, 1007 + 1020 + 1033 + 1046 + 1059);
    assert.equal(row.conversation_count, 1);
    assert.equal(row.usage_precision, "estimated");
    // the held exact event was dropped, not billed
    const rows = readRows(queuePath).filter((r) => r.source === "doubao");
    assert.equal(rows.at(-1).input_tokens, 1007 + 1020 + 1033 + 1046 + 1059);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("legacy transcript-only cursors fence off rounds the old estimate already billed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-legacy-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = {
    TOKENTRACKER_DOUBAO_INDEXEDDB: root,
    TOKENTRACKER_DOUBAO_HOME: workspace,
    TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000",
  };
  // Pin the parser clock so the legacy fence and later append bucket are
  // deterministic and cannot collide with the fixed fixture buckets.
  const legacyNow = Date.parse("2026-12-01T10:07:00.000Z");
  const nextBucketMs = Date.parse("2026-12-02T12:01:00.000Z");
  const estimateNow = Date.parse("2026-12-02T12:02:00.000Z");
  try {
    await withDoubaoClock(legacyNow, async () => {
      // Pre-upgrade install: the transcript estimate has billed two rounds of
      // conv-legacy and stored its per-file cursor (no doubaoUsage state yet).
      const trajPath = writeTrajectory(workspace, "conv-legacy", "agent-a", [
        { role: "user", content: "xxxxx" },
        { role: "assistant", content: "" },
        { role: "user", content: "xxxxx" },
        { role: "assistant", content: "" },
      ]);
      const legacyTime = new Date(FIXED_T + 60_000);
      fs.utimesSync(trajPath, legacyTime, legacyTime);
      await parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
      const legacyRow = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
      assert.equal(legacyRow.input_tokens, 1007 + 1020);
      assert.equal(legacyRow.usage_precision, "estimated");
      const legacySeenAt = cursors.doubao.files[trajPath].lastSeenAt;
      assert.equal(legacySeenAt, legacyNow);
      delete cursors.doubaoUsage; // cursor as written by the estimate-only version
      const nextBucketTime = new Date(nextBucketMs);
      // A transcript the old estimate billed and the app later deleted.
      const gonePath = path.join(workspace, ".sessions", "conv-gone", "agents", "agent-a", "system", "trajectory.jsonl");
      cursors.doubao.files[gonePath] = { offset: 10, lastSeenAt: FIXED_T, accountedTurns: 1 };

      // Exact events: one legacy round for conv-legacy, one legacy round plus a
      // genuinely new round for conv-gone.
      writeIdbStore(root, "000001.log", [
        walRecord(
          writeBatch([
            usageStateValue({ conversationId: "conv-legacy", messageId: "m1", createTimeMs: FIXED_T, usageJson: usageJson(100, 200, 30, 50) }),
            usageStateValue({ conversationId: "conv-gone", messageId: "m1", createTimeMs: FIXED_T - 1000, usageJson: usageJson(100, 200, 30, 50) }),
            usageStateValue({ conversationId: "conv-gone", messageId: "m2", createTimeMs: FIXED_T + 3_600_000, usageJson: usageJson(100, 200, 30, 50) }),
          ]),
        ),
      ]);

      // First sync under the exact reader: conv-gone's legacy round is fenced
      // off, its new round bills; conv-legacy's covered round is consumed
      // without a hold.
      const first = await parseDoubaoUsageIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
      assert.equal(first.eventsAggregated, 1);
      assert.equal(cursors.doubaoUsage.estimateInputThrough["conv-legacy"], legacySeenAt);
      assert.equal(cursors.doubaoUsage.estimateInputThrough["conv-gone"], FIXED_T);
      assert.equal(cursors.doubaoUsage.pendingOrder.includes("conv-legacy"), false);
      assert.equal(cursors.doubaoUsage.authority["conv-legacy"], undefined);
      const billed = readRows(queuePath).filter((r) => r.source === "doubao");
      const exactRows = billed.filter((r) => r.usage_precision === "reported");
      assert.equal(exactRows.length, 1);
      assert.equal(exactRows[0].input_tokens, 380);
      assert.equal(exactRows[0].hour_start, "2026-12-01T11:00:00.000Z");

      // conv-legacy gets a new turn: the estimate reader keeps input ownership
      // because the only retained exact call was already covered by the legacy
      // fence (it cannot supply uncovered input for the new turn).
      appendTrajectory(trajPath, [
        { role: "user", content: "xxxxx" },
        { role: "assistant", content: "" },
      ]);
      fs.utimesSync(trajPath, nextBucketTime, nextBucketTime);
      await withDoubaoClock(estimateNow, () =>
        parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env }),
      );
      assert.equal(cursors.doubaoUsage.authority["conv-legacy"], "estimate");
      assert.equal(cursors.doubaoUsage.estimateInputThrough["conv-legacy"], estimateNow);

      // The exact reader later sees a new call, but the estimate owns this
      // conversation's input, so the call is dropped instead of double-billing.
      writeIdbStore(root, "000002.log", [
        walRecord(
          writeBatch([
            usageStateValue({ conversationId: "conv-legacy", messageId: "m3", createTimeMs: nextBucketMs, usageJson: usageJson(100, 200, 30, 50) }),
          ]),
        ),
      ]);
      const flushed = await parseDoubaoUsageIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
      assert.equal(flushed.eventsAggregated, 0);
      assert.equal(cursors.doubaoUsage.pendingOrder.length, 0);
      const allRows = readRows(queuePath).filter((r) => r.source === "doubao");
      // Exactly one exact-input bill (conv-gone's new round); the held legacy
      // round was fenced off, and conv-legacy's new turn stayed estimated.
      assert.equal(allRows.filter((r) => r.input_tokens === 380).length, 1);
      // The historic estimate row is untouched.
      assert.equal(allRows.filter((r) => r.input_tokens === 1007 + 1020).length, 1);
      const newEstimateRow = allRows.find(
        (r) => r.hour_start === "2026-12-02T12:00:00.000Z",
      );
      assert.ok(newEstimateRow);
      assert.equal(newEstimateRow.input_tokens, 1033);
      assert.equal(newEstimateRow.usage_precision, "estimated");
      assert.equal(allRows.filter((r) => r.usage_precision === "estimated" && r.input_tokens > 0).length, 2);
      assert.equal(allRows.filter((r) => r.usage_precision === "mixed").length, 0);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a conversation billed exactly before its transcript appears stays exact", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-late-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = { TOKENTRACKER_DOUBAO_INDEXEDDB: root, TOKENTRACKER_DOUBAO_HOME: workspace, TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000" };
  try {
    const value = usageStateValue({ conversationId: "conv-11", createTimeMs: FIXED_T, usageJson: usageJson(100, 200, 30, 50) });
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);

    // no transcript yet: the event bills immediately
    await parseDoubaoUsageIncremental({ sessionFiles: [], cursors, queuePath, env });
    const row = readRows(queuePath).find((r) => r.source === "doubao");
    assert.equal(row.input_tokens, 380);

    // the transcript shows up later: the estimate contributes output only
    const trajPath = writeTrajectory(workspace, "conv-11", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    const trajTime = new Date(FIXED_T + 60_000);
    fs.utimesSync(trajPath, trajTime, trajTime);
    await parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
    const rows = readRows(queuePath).filter((r) => r.source === "doubao");
    assert.equal(rows.at(-1).input_tokens, 380);
    assert.equal(rows.at(-1).usage_precision, "mixed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("writeBatchValues consumes a deletion key before the next value", () => {
  const head = Buffer.alloc(12);
  head.writeUInt32LE(2, 8);
  const deletedKey = Buffer.from("gone", "latin1");
  const keptKey = Buffer.from("k", "latin1");
  const value = Buffer.from("kept", "latin1");
  const record = Buffer.concat([
    head,
    Buffer.from([0x00]),
    varint(deletedKey.length),
    deletedKey,
    Buffer.from([0x01]),
    varint(keptKey.length),
    keptKey,
    varint(value.length),
    value,
  ]);
  const values = [...writeBatchValues(record)].map((buf) => buf.toString("latin1"));
  assert.deepEqual(values, ["kept"]);
});

test("parseLevelDbLogChunk honors a non-zero start offset at a block boundary", () => {
  const record = walRecord(Buffer.from("record-data", "latin1"));
  const trailer = Buffer.alloc(6);
  const chunk = Buffer.concat([trailer, record]);
  const seen = [];
  const end = parseLevelDbLogChunk(
    chunk,
    (payload) => seen.push(payload.toString("latin1")),
    32762,
  );
  assert.deepEqual(seen, ["record-data"]);
  assert.equal(end, chunk.length);

  const inside = [];
  const inner = walRecord(Buffer.from("inside-block", "latin1"));
  const insideEnd = parseLevelDbLogChunk(
    inner,
    (payload) => inside.push(payload.toString("latin1")),
    123,
  );
  assert.deepEqual(inside, ["inside-block"]);
  assert.equal(insideEnd, inner.length);
});

test("harvestDoubaoIdbStore resumes a WAL across a block trailer", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-wal-resume-"));
  try {
    const opts = {
      conversationId: "conv-resume",
      createTimeMs: FIXED_T,
      usageJson: usageJson(100, 200, 30, 50),
    };
    const firstBatch = writeBatch([usageStateValue(opts)]);
    const firstPayload = Buffer.concat([firstBatch, Buffer.alloc(32700 - 7 - firstBatch.length)]);
    const firstRecord = walRecord(firstPayload);
    assert.equal(firstRecord.length, 32700);
    const logPath = writeIdbStore(root, "000003.log", [firstRecord]);
    const files = {};
    const first = harvestDoubaoIdbStore(path.dirname(logPath), files, Date.now());
    assert.equal(first.length, 1);
    assert.equal(files[logPath].offset, 32700);

    const fillerRecord = walRecord(Buffer.alloc(59)); // 7 + 59 = 66 -> ends at 32766
    assert.equal(fillerRecord.length, 66);
    const trailer = Buffer.alloc(2); // 32766..32768
    const secondOpts = {
      ...opts,
      messageId: "mid-2",
      usageJson: usageJson(110, 210, 35, 55),
    };
    const nextRecord = walRecord(writeBatch([usageStateValue(secondOpts)]));
    fs.appendFileSync(logPath, Buffer.concat([fillerRecord, trailer, nextRecord]));

    const second = harvestDoubaoIdbStore(path.dirname(logPath), files, Date.now());
    assert.equal(second.length, 1);
    assert.equal(second[0].messageId, "mid-2");
    assert.equal(second[0].usage.messages, 210);
    assert.equal(
      files[logPath].offset,
      32700 + fillerRecord.length + trailer.length + nextRecord.length,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("out-of-range create times are treated as untimed", () => {
  const events = [];
  doubaoValueUsageEvents(
    usageStateValue({
      conversationId: "conv-bad-time",
      createTimeMs: 9e15,
      usageJson: usageJson(1, 2, 3, 4),
    }),
    events,
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].createTimeMs, null);
});

test("version-10 direct IndexedDB values fall back past the journal decoder", () => {
  const plain = usageStateValue({
    conversationId: "conv-v10",
    createTimeMs: FIXED_T,
    usageJson: usageJson(100, 200, 30, 50),
  });
  const v10 = Buffer.concat([Buffer.from([0x0a]), plain.subarray(1)]);
  assert.equal(v10[0], 0x0a);
  const events = [];
  doubaoValueUsageEvents(v10, events);
  assert.equal(events.length, 1);
  assert.equal(events[0].conversationId, "conv-v10");
  assert.deepEqual(events[0].usage, { systemPrompt: 100, messages: 200, skills: 30, tools: 50 });
});

test("a per-transcript read failure keeps readable transcripts progressing", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-read-fail-"));
  const queuePath = path.join(workspace, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace);
  const bucketTime = new Date(FIXED_T + 60_000);
  try {
    const good = writeTrajectory(workspace, "conv-good", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    const bad = writeTrajectory(workspace, "conv-bad", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    fs.utimesSync(good, bucketTime, bucketTime);
    fs.utimesSync(bad, bucketTime, bucketTime);
    await parseDoubaoIncremental({ sessionFiles: [good, bad], cursors, queuePath, env });
    const badCursorBefore = { ...cursors.doubao.files[bad] };

    appendTrajectory(good, [
      { role: "user", content: "again" },
      { role: "assistant", content: "ok" },
    ]);
    appendTrajectory(bad, [
      { role: "user", content: "again" },
      { role: "assistant", content: "ok" },
    ]);
    fs.utimesSync(good, bucketTime, bucketTime);
    fs.utimesSync(bad, bucketTime, bucketTime);

    const originalOpen = fs.openSync;
    const originalRead = fs.readSync;
    const badFds = new Set();
    fs.openSync = function patchedOpen(file, mode, ...rest) {
      const fd = originalOpen.call(this, file, mode, ...rest);
      if (String(file) === bad) badFds.add(fd);
      return fd;
    };
    fs.readSync = function patchedRead(fd, ...args) {
      if (badFds.has(fd)) {
        const err = new Error("simulated transcript read failure");
        err.code = "EIO";
        throw err;
      }
      return originalRead.call(this, fd, ...args);
    };
    const errors = [];
    let result;
    try {
      result = await parseDoubaoIncremental({
        sessionFiles: [good, bad],
        cursors,
        queuePath,
        env,
        onError: (entry) => errors.push(entry),
      });
    } finally {
      fs.openSync = originalOpen;
      fs.readSync = originalRead;
    }

    assert.equal(result.recordsProcessed, 1);
    assert.equal(result.eventsAggregated, 1);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].scope, "transcript");
    assert.equal(errors[0].path, bad);
    assert.equal(errors[0].code, "EIO");
    assert.deepEqual(cursors.doubao.files[bad], badCursorBefore);
    assert.equal(cursors.doubao.files[good].accountedTurns, 2);
    // Both turn-1 prompts (1007 + 1007) and only the good turn-2 prompt (1021).
    const latest = readRows(queuePath).at(-1);
    assert.equal(latest.input_tokens, 1007 + 1007 + 1021);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("disabling exact tracking restores transcript input without re-billing on re-enable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-exact-off-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const baseEnv = {
    TOKENTRACKER_DOUBAO_INDEXEDDB: root,
    TOKENTRACKER_DOUBAO_HOME: workspace,
    TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000",
  };
  const exactEnv = { ...baseEnv };
  const disabledEnv = { ...baseEnv, TOKENTRACKER_DOUBAO_EXACT: "0" };
  const bucketTime = new Date(FIXED_T + 60_000);
  // Pin the parser clock so the fence (nowMs) and later exact events land in
  // their own deterministic half-hour bucket, away from the fixed fixture.
  const toggleNow = Date.parse("2026-12-02T10:07:00.000Z");
  try {
    await withDoubaoClock(toggleNow, async () => {
      const trajPath = writeTrajectory(workspace, "conv-off", "agent-a", [
        { role: "user", content: "xxxxx" },
        { role: "assistant", content: "" },
      ]);
      fs.utimesSync(trajPath, bucketTime, bucketTime);
      const value = usageStateValue({
        conversationId: "conv-off",
        messageId: "m1",
        createTimeMs: FIXED_T,
        usageJson: usageJson(100, 200, 30, 50),
      });
      writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);

      await parseDoubaoUsageIncremental({ sessionFiles: [trajPath], cursors, queuePath, env: exactEnv });
      await parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env: exactEnv });
      const flushed = await parseDoubaoUsageIncremental({
        sessionFiles: [trajPath],
        cursors,
        queuePath,
        env: exactEnv,
      });
      assert.equal(flushed.eventsAggregated, 1);
      assert.equal(cursors.doubaoUsage.authority["conv-off"], "exact");

      appendTrajectory(trajPath, [
        { role: "user", content: "xxxxx" },
        { role: "assistant", content: "" },
      ]);
      fs.utimesSync(trajPath, bucketTime, bucketTime);
      const estimate = await parseDoubaoIncremental({
        sessionFiles: [trajPath],
        cursors,
        queuePath,
        env: disabledEnv,
      });
      assert.equal(estimate.eventsAggregated, 1);
      assert.equal(cursors.doubaoUsage.authority["conv-off"], "exact");
      const fenceNow = cursors.doubaoUsage.estimateInputThrough["conv-off"];
      assert.equal(fenceNow, toggleNow);
      const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
      assert.equal(row.input_tokens, 380 + 1020);
      assert.equal(row.conversation_count, 1);

      // Re-enable exact: the event at the fence is covered by that estimate,
      // while a newer call bills exactly and the conversation is not counted again.
      writeIdbStore(root, "000002.log", [
        walRecord(
          writeBatch([
            usageStateValue({
              conversationId: "conv-off",
              messageId: "m2",
              createTimeMs: fenceNow,
              usageJson: usageJson(100, 200, 30, 50),
            }),
            usageStateValue({
              conversationId: "conv-off",
              messageId: "m3",
              createTimeMs: fenceNow + 1,
              usageJson: usageJson(100, 200, 30, 50),
            }),
          ]),
        ),
      ]);
      const reenabled = await parseDoubaoUsageIncremental({
        sessionFiles: [trajPath],
        cursors,
        queuePath,
        env: exactEnv,
      });
      assert.equal(reenabled.eventsAggregated, 1);
      const exactRow = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
      assert.equal(exactRow.input_tokens, 380);
      assert.equal(exactRow.conversation_count, 0);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a conversation counted by the estimate is not counted again when exact takes over", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-count-shared-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = {
    TOKENTRACKER_DOUBAO_INDEXEDDB: root,
    TOKENTRACKER_DOUBAO_HOME: workspace,
    TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000",
  };
  const bucketTime = new Date(FIXED_T + 60_000);
  try {
    const trajPath = writeTrajectory(workspace, "conv-shared", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(trajPath, bucketTime, bucketTime);
    await parseDoubaoIncremental({
      sessionFiles: [trajPath],
      cursors,
      queuePath,
      env: { ...env, TOKENTRACKER_DOUBAO_EXACT: "0" },
    });
    let row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 1007);
    assert.equal(row.conversation_count, 1);

    cursors.doubaoUsage.estimateInputThrough["conv-shared"] = FIXED_T;
    const value = usageStateValue({
      conversationId: "conv-shared",
      messageId: "m1",
      createTimeMs: FIXED_T + 5000,
      usageJson: usageJson(100, 200, 30, 50),
    });
    writeIdbStore(root, "000002.log", [walRecord(writeBatch([value]))]);
    const exact = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      cursors,
      queuePath,
      env,
    });
    assert.equal(exact.eventsAggregated, 1);
    row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 1007 + 380);
    assert.equal(row.conversation_count, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("authority aggregates turns across every agent transcript of a conversation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-multi-agent-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = {
    TOKENTRACKER_DOUBAO_INDEXEDDB: root,
    TOKENTRACKER_DOUBAO_HOME: workspace,
    TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000",
  };
  const bucketTime = new Date(FIXED_T + 60_000);
  try {
    const fileA = writeTrajectory(workspace, "conv-multi", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    const fileB = writeTrajectory(workspace, "conv-multi", "agent-b", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(fileA, bucketTime, bucketTime);
    fs.utimesSync(fileB, bucketTime, bucketTime);
    const value = usageStateValue({
      conversationId: "conv-multi",
      messageId: "m1",
      createTimeMs: FIXED_T,
      usageJson: usageJson(100, 200, 30, 50),
    });
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);

    const held = await parseDoubaoUsageIncremental({
      sessionFiles: [fileA, fileB],
      cursors,
      queuePath,
      env,
    });
    assert.equal(held.eventsAggregated, 0);
    await parseDoubaoIncremental({ sessionFiles: [fileA, fileB], cursors, queuePath, env });
    assert.equal(cursors.doubaoUsage.authority["conv-multi"], "estimate");
    const dropped = await parseDoubaoUsageIncremental({
      sessionFiles: [fileA, fileB],
      cursors,
      queuePath,
      env,
    });
    assert.equal(dropped.eventsAggregated, 0);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    // fileA: 1007; fileB: 1007 + 1020 + 1033.
    assert.equal(row.input_tokens, 4067);
    assert.equal(row.conversation_count, 1);
    assert.equal(row.usage_precision, "estimated");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a partial next turn keeps estimation authoritative so its input is counted once", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-partial-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = {
    TOKENTRACKER_DOUBAO_INDEXEDDB: root,
    TOKENTRACKER_DOUBAO_HOME: workspace,
    TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000",
  };
  const bucketTime = new Date(FIXED_T + 60_000);
  try {
    const dir = path.join(workspace, ".sessions", "conv-partial", "agents", "agent-a", "system");
    fs.mkdirSync(dir, { recursive: true });
    const trajPath = path.join(dir, "trajectory.jsonl");
    const firstTurn = `${JSON.stringify({ role: "user", content: "xxxxx" })}\n${JSON.stringify({ role: "assistant", content: "" })}\n`;
    const partial = JSON.stringify({ role: "user", content: "xxxxx" });
    fs.writeFileSync(trajPath, firstTurn + partial, "utf8");
    fs.utimesSync(trajPath, bucketTime, bucketTime);

    const first = await parseDoubaoIncremental({
      sessionFiles: [trajPath],
      cursors,
      queuePath,
      env,
    });
    assert.equal(first.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-partial"], "estimate");
    let row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 1007);

    fs.appendFileSync(trajPath, `\n${JSON.stringify({ role: "assistant", content: "" })}\n`, "utf8");
    fs.utimesSync(trajPath, bucketTime, bucketTime);
    const value = usageStateValue({
      conversationId: "conv-partial",
      messageId: "m1",
      createTimeMs: FIXED_T,
      usageJson: usageJson(100, 200, 30, 50),
    });
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);

    const exact = await parseDoubaoUsageIncremental({
      sessionFiles: [trajPath],
      cursors,
      queuePath,
      env,
    });
    assert.equal(exact.eventsAggregated, 0);
    const estimate = await parseDoubaoIncremental({
      sessionFiles: [trajPath],
      cursors,
      queuePath,
      env,
    });
    assert.equal(estimate.eventsAggregated, 1);
    row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 1007 + 1020);
    assert.equal(row.usage_precision, "estimated");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pending overflow falls back to estimation so transcript input is preserved", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-pending-overflow-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = {
    TOKENTRACKER_DOUBAO_INDEXEDDB: root,
    TOKENTRACKER_DOUBAO_HOME: workspace,
    TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000",
  };
  const bucketTime = new Date(FIXED_T + 60_000);
  try {
    const trajPath = writeTrajectory(workspace, "conv-overflow", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(trajPath, bucketTime, bucketTime);
    const pendingList = [];
    for (let i = 0; i < 5001; i++) {
      pendingList.push({
        conversationId: "conv-overflow",
        sessionId: "sid-overflow",
        messageId: `m${i}`,
        createTimeMs: FIXED_T,
        usage: { systemPrompt: 1, messages: 1, skills: 1, tools: 1 },
      });
    }
    cursors.doubaoUsage = {
      files: {},
      events: {},
      eventOrder: [],
      conversations: { "conv-overflow": { counted: false } },
      conversationOrder: ["conv-overflow"],
      convEvents: { "conv-overflow": 5001 },
      authority: {},
      pending: { "conv-overflow": pendingList },
      pendingOrder: ["conv-overflow"],
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    };
    const exact = await parseDoubaoUsageIncremental({
      sessionFiles: [trajPath],
      cursors,
      queuePath,
      env,
    });
    assert.equal(exact.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.authority["conv-overflow"], "estimate");
    assert.equal(cursors.doubaoUsage.pending["conv-overflow"], undefined);
    assert.equal(cursors.doubaoUsage.pendingOrder.length, 0);
    await parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env });
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 1007);
    assert.equal(row.usage_precision, "estimated");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("held exact events bill once when a complete discovery confirms the transcript is gone", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-pending-gone-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = {
    TOKENTRACKER_DOUBAO_INDEXEDDB: root,
    TOKENTRACKER_DOUBAO_HOME: workspace,
    TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000",
  };
  try {
    const trajPath = writeTrajectory(workspace, "conv-gone-pending", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    const value = usageStateValue({
      conversationId: "conv-gone-pending",
      messageId: "m1",
      createTimeMs: FIXED_T,
      usageJson: usageJson(100, 200, 30, 50),
    });
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);
    const held = await parseDoubaoUsageIncremental({
      sessionFiles: [trajPath],
      cursors,
      queuePath,
      env,
    });
    assert.equal(held.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-gone-pending"].length, 1);

    const incomplete = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: false,
      cursors,
      queuePath,
      env,
    });
    assert.equal(incomplete.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-gone-pending"].length, 1);

    const released = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(released.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-gone-pending"], "exact");
    assert.equal(cursors.doubaoUsage.pending["conv-gone-pending"], undefined);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
    assert.equal(row.conversation_count, 1);
    assert.equal(row.usage_precision, "reported");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an untimed exact event is billed once at the fallback time and ignores the fence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-untimed-"));
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {
    doubaoUsage: {
      legacyFenceSeeded: true,
      estimateInputThrough: { "conv-untimed": Date.now() },
    },
  };
  const env = { TOKENTRACKER_DOUBAO_INDEXEDDB: root };
  try {
    const value = usageStateValue({
      conversationId: "conv-untimed",
      messageId: "m1",
      createTimeMs: 0,
      usageJson: usageJson(100, 200, 30, 50),
    });
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);
    const result = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-untimed"], "exact");
    const row = readRows(queuePath).find((r) => r.source === "doubao");
    assert.equal(row.input_tokens, 380);
    assert.ok(row.hour_start);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failed sibling transcript read keeps estimation authoritative until retry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-sibling-fail-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const bucketTime = new Date(FIXED_T + 60_000);
  try {
    const fileA = writeTrajectory(workspace, "conv-read-fail", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    const fileB = writeTrajectory(workspace, "conv-read-fail", "agent-b", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(fileA, bucketTime, bucketTime);
    fs.utimesSync(fileB, bucketTime, bucketTime);
    const value = usageStateValue({
      conversationId: "conv-read-fail",
      messageId: "m1",
      createTimeMs: FIXED_T,
      usageJson: usageJson(100, 200, 30, 50),
    });
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);

    const held = await parseDoubaoUsageIncremental({
      sessionFiles: [fileA, fileB],
      cursors,
      queuePath,
      env,
    });
    assert.equal(held.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-read-fail"].length, 1);

    const originalOpen = fs.openSync;
    const originalRead = fs.readSync;
    const badFds = new Set();
    const errors = [];
    fs.openSync = function patchedOpen(file, mode, ...rest) {
      const fd = originalOpen.call(this, file, mode, ...rest);
      if (String(file) === fileB) badFds.add(fd);
      return fd;
    };
    fs.readSync = function patchedRead(fd, ...args) {
      if (badFds.has(fd)) {
        const err = new Error("simulated sibling transcript read failure");
        err.code = "EIO";
        throw err;
      }
      return originalRead.call(this, fd, ...args);
    };
    let firstEstimate;
    try {
      firstEstimate = await parseDoubaoIncremental({
        sessionFiles: [fileA, fileB],
        cursors,
        queuePath,
        env,
        onError: (entry) => errors.push(entry),
      });
    } finally {
      fs.openSync = originalOpen;
      fs.readSync = originalRead;
    }
    assert.equal(firstEstimate.recordsProcessed, 1);
    assert.equal(firstEstimate.eventsAggregated, 1);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].scope, "transcript");
    assert.equal(errors[0].path, fileB);
    assert.equal(errors[0].code, "EIO");
    assert.equal(cursors.doubaoUsage.authority["conv-read-fail"], "estimate");
    assert.equal(cursors.doubao.files[fileB], undefined);
    assert.equal(cursors.doubao.files[fileA].accountedTurns, 1);
    let row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 1007);
    assert.equal(row.conversation_count, 1);
    assert.equal(row.usage_precision, "estimated");

    // The exact reader honors the estimate verdict and drops its held event.
    const dropped = await parseDoubaoUsageIncremental({
      sessionFiles: [fileA, fileB],
      cursors,
      queuePath,
      env,
    });
    assert.equal(dropped.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-read-fail"], undefined);

    // Retrying the failed sibling bills its turns once; the readable sibling
    // is not billed again.
    const retry = await parseDoubaoIncremental({
      sessionFiles: [fileA, fileB],
      cursors,
      queuePath,
      env,
    });
    assert.equal(retry.eventsAggregated, 1);
    assert.equal(cursors.doubao.files[fileA].accountedTurns, 1);
    assert.equal(cursors.doubao.files[fileB].accountedTurns, 1);
    row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 2014);
    assert.equal(row.conversation_count, 1);
    assert.equal(row.usage_precision, "estimated");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("incomplete discovery holds fresh exact events while exact conversations still bill", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-discovery-hold-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {
    doubaoUsage: {
      legacyFenceSeeded: true,
      authority: { "conv-already-exact": "exact" },
    },
  };
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  try {
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            sessionId: "sid-known",
            messageId: "m1",
            conversationId: "conv-already-exact",
            createTimeMs: FIXED_T + 1000,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            sessionId: "sid-fresh",
            messageId: "m1",
            conversationId: "conv-fresh-discovery",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);

    const incomplete = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: false,
      cursors,
      queuePath,
      env,
    });
    assert.equal(incomplete.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-already-exact"], "exact");
    assert.equal(cursors.doubaoUsage.authority["conv-fresh-discovery"], undefined);
    assert.equal(cursors.doubaoUsage.pending["conv-fresh-discovery"].length, 1);
    assert.equal(cursors.doubaoUsage.pending["conv-already-exact"], undefined);
    const partialRow = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(partialRow.input_tokens, 380);
    assert.equal(partialRow.conversation_count, 1);

    const released = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(released.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-fresh-discovery"], "exact");
    assert.equal(cursors.doubaoUsage.pending["conv-fresh-discovery"], undefined);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 760);
    assert.equal(row.conversation_count, 2);
    assert.equal(row.usage_precision, "reported");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("held exact events survive an estimate-only fence across exact disable and re-enable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-exact-owned-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const baseEnv = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const exactEnv = { ...baseEnv };
  const disabledEnv = { ...baseEnv, TOKENTRACKER_DOUBAO_EXACT: "0" };
  const bucketTime = new Date(FIXED_T + 60_000);
  const estimateNow = Date.parse("2026-12-01T10:07:00.000Z");
  const bMtime = new Date(Date.parse("2026-12-01T11:10:00.000Z"));
  const disabledNow = Date.parse("2026-12-01T11:11:00.000Z");
  const reenableNow = Date.parse("2026-12-01T11:12:00.000Z");
  try {
    const trajPath = writeTrajectory(workspace, "conv-owned", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(trajPath, bucketTime, bucketTime);
    const value = usageStateValue({
      conversationId: "conv-owned",
      messageId: "m1",
      createTimeMs: FIXED_T,
      usageJson: usageJson(100, 200, 30, 50),
    });
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);

    const held = await withDoubaoClock(estimateNow, () =>
      parseDoubaoUsageIncremental({ sessionFiles: [trajPath], cursors, queuePath, env: exactEnv }),
    );
    assert.equal(held.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-owned"].length, 1);
    assert.equal(cursors.doubaoUsage.pending["conv-owned"][0].exactOwned, undefined);

    await withDoubaoClock(estimateNow, () =>
      parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env: exactEnv }),
    );
    assert.equal(cursors.doubaoUsage.authority["conv-owned"], "exact");
    assert.equal(cursors.doubaoUsage.pending["conv-owned"][0].exactOwned, true);
    assert.equal(cursors.doubaoUsage.estimateInputThrough["conv-owned"] || 0, 0);

    appendTrajectory(trajPath, [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(trajPath, bMtime, bMtime);
    const estimate = await withDoubaoClock(disabledNow, () =>
      parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env: disabledEnv }),
    );
    assert.equal(estimate.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-owned"], "exact");
    assert.equal(cursors.doubaoUsage.estimateInputThrough["conv-owned"], disabledNow);
    const estimateRow = readRows(queuePath)
      .filter((r) => r.source === "doubao" && r.hour_start === "2026-12-01T11:00:00.000Z")
      .at(-1);
    assert.ok(estimateRow);
    assert.ok(estimateRow.input_tokens > 0);
    const estimateInput = estimateRow.input_tokens;

    const reenabled = await withDoubaoClock(reenableNow, () =>
      parseDoubaoUsageIncremental({ sessionFiles: [trajPath], cursors, queuePath, env: exactEnv }),
    );
    assert.equal(reenabled.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.pending["conv-owned"], undefined);
    const exactRow = readRows(queuePath)
      .filter((r) => r.source === "doubao" && r.hour_start === "2026-12-01T10:00:00.000Z")
      .at(-1);
    assert.ok(exactRow);
    assert.equal(exactRow.input_tokens, 380);
    const disabledRow = readRows(queuePath)
      .filter((r) => r.source === "doubao" && r.hour_start === "2026-12-01T11:00:00.000Z")
      .at(-1);
    assert.equal(disabledRow.input_tokens, estimateInput);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a fully fenced pending release does not lock exact authority", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-fenced-release-"));
  const queuePath = path.join(root, "queue.jsonl");
  const pendingEvent = {
    conversationId: "conv-fenced-pending",
    sessionId: "sid-fenced",
    messageId: "m1",
    createTimeMs: FIXED_T,
    usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
  };
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations: {},
      conversationOrder: [],
      convEvents: {},
      authority: {},
      pending: { "conv-fenced-pending": [pendingEvent] },
      pendingOrder: ["conv-fenced-pending"],
      estimateInputThrough: { "conv-fenced-pending": FIXED_T + 1000 },
      legacyFenceSeeded: true,
    },
  };
  const env = { TOKENTRACKER_DOUBAO_INDEXEDDB: root };
  try {
    const released = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(released.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.authority["conv-fenced-pending"], undefined);
    assert.equal(cursors.doubaoUsage.pending["conv-fenced-pending"], undefined);
    assert.equal(cursors.doubaoUsage.pendingOrder.length, 0);
    assert.equal(readRows(queuePath).filter((r) => r.source === "doubao").length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("legacy transcript cursors seed the shared conversation count marker", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-legacy-count-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const gonePath = path.join(
    workspace,
    ".sessions",
    "conv-legacy-count",
    "agents",
    "agent-a",
    "system",
    "trajectory.jsonl",
  );
  const cursors = {
    doubao: {
      files: {
        [gonePath]: { offset: 10, lastSeenAt: FIXED_T, accountedTurns: 1 },
      },
    },
  };
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  try {
    const value = usageStateValue({
      conversationId: "conv-legacy-count",
      messageId: "m2",
      createTimeMs: FIXED_T + 3_600_000,
      usageJson: usageJson(100, 200, 30, 50),
    });
    writeIdbStore(root, "000001.log", [walRecord(writeBatch([value]))]);

    const result = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-legacy-count"], "exact");
    assert.equal(cursors.doubaoUsage.conversations["conv-legacy-count"].counted, true);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
    assert.equal(row.conversation_count, 0);
    assert.equal(row.hour_start, "2026-12-01T11:00:00.000Z");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("invalid SSTable files report a diagnostic without advancing their checkpoint", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-bad-sstable-"));
  try {
    const badDir = path.join(root, "bad.indexeddb.leveldb");
    fs.mkdirSync(badDir, { recursive: true });
    const badPath = path.join(badDir, "000002.ldb");
    fs.writeFileSync(badPath, Buffer.alloc(64, 0));
    const filesBad = { [badPath]: { size: 1, lastSeenAt: 123 } };
    const diagnostics = [];
    const events = harvestDoubaoIdbStore(badDir, filesBad, Date.now(), { diagnostics });
    assert.equal(events.length, 0);
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].scope, "file");
    assert.equal(diagnostics[0].path, badPath);
    assert.equal(diagnostics[0].code, "INVALID_SSTABLE");
    assert.deepEqual(filesBad[badPath], { size: 1, lastSeenAt: 123 });

    const emptyDir = path.join(root, "empty.indexeddb.leveldb");
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyPath = path.join(emptyDir, "000001.ldb");
    const emptyBytes = buildSstable([]);
    fs.writeFileSync(emptyPath, emptyBytes);
    const filesEmpty = {};
    const emptyDiagnostics = [];
    const emptyEvents = harvestDoubaoIdbStore(emptyDir, filesEmpty, Date.now(), {
      diagnostics: emptyDiagnostics,
    });
    assert.equal(emptyEvents.length, 0);
    assert.equal(emptyDiagnostics.length, 0);
    assert.equal(filesEmpty[emptyPath].size, emptyBytes.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("transcript discovery failures keep estimation authoritative only for that conversation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-discovery-fail-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const bucketTime = new Date(FIXED_T + 60_000);
  try {
    const fileA = writeTrajectory(workspace, "conv-discovery-fail", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    const fileOther = writeTrajectory(workspace, "conv-discovery-ok", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(fileA, bucketTime, bucketTime);
    fs.utimesSync(fileOther, bucketTime, bucketTime);
    const failedPath = path.join(
      workspace,
      ".sessions",
      "conv-discovery-fail",
      "agents",
      "agent-b",
      "system",
      "trajectory.jsonl",
    );
    const discoveryErrors = [{ path: failedPath, code: "EIO", message: "simulated discovery failure" }];
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            sessionId: "sid-discovery-fail",
            messageId: "m1",
            conversationId: "conv-discovery-fail",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            sessionId: "sid-discovery-ok",
            messageId: "m1",
            conversationId: "conv-discovery-ok",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);

    const held = await parseDoubaoUsageIncremental({
      sessionFiles: [fileA, fileOther],
      discoveryErrors,
      discoveryComplete: false,
      cursors,
      queuePath,
      env,
    });
    assert.equal(held.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-discovery-fail"].length, 1);
    assert.equal(cursors.doubaoUsage.pending["conv-discovery-ok"].length, 1);

    await parseDoubaoIncremental({
      sessionFiles: [fileA, fileOther],
      discoveryErrors,
      discoveryComplete: false,
      cursors,
      queuePath,
      env,
    });
    assert.equal(cursors.doubaoUsage.authority["conv-discovery-fail"], "estimate");
    assert.equal(cursors.doubaoUsage.authority["conv-discovery-ok"], "exact");
    const row = readRows(queuePath).find(
      (r) =>
        r.source === "doubao" &&
        r.hour_start === "2026-12-01T10:00:00.000Z" &&
        r.usage_precision === "estimated",
    );
    assert.ok(row);
    assert.equal(row.input_tokens, 1007);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a failed read with no readable turn leaves the exact verdict undecided", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-gone-no-estimate-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const bucketTime = new Date(FIXED_T + 60_000);
  try {
    const trajPath = writeTrajectory(workspace, "conv-gone-undecided", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(trajPath, bucketTime, bucketTime);
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-gone-undecided",
            messageId: "m1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);

    const held = await parseDoubaoUsageIncremental({
      sessionFiles: [trajPath],
      cursors,
      queuePath,
      env,
    });
    assert.equal(held.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-gone-undecided"].length, 1);

    fs.rmSync(trajPath);
    const errors = [];
    await parseDoubaoIncremental({
      sessionFiles: [trajPath],
      cursors,
      queuePath,
      env,
      onError: (entry) => errors.push(entry),
    });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].scope, "transcript");
    assert.equal(cursors.doubaoUsage.authority["conv-gone-undecided"], undefined);

    const released = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(released.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-gone-undecided"], "exact");
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
    assert.equal(row.usage_precision, "reported");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fenced exact calls do not count as exact coverage for a later transcript turn", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-fenced-coverage-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const cursors = {};
  const baseEnv = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const exactEnv = { ...baseEnv };
  const disabledEnv = { ...baseEnv, TOKENTRACKER_DOUBAO_EXACT: "0" };
  const bucketTime = new Date(FIXED_T + 60_000);
  const offNow = Date.parse("2026-12-01T10:07:00.000Z");
  const afterNow = Date.parse("2026-12-01T10:08:00.000Z");
  const bMtime = new Date(Date.parse("2026-12-01T11:10:00.000Z"));
  try {
    const trajPath = writeTrajectory(workspace, "conv-fenced-coverage", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(trajPath, bucketTime, bucketTime);
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-fenced-coverage",
            messageId: "m1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);

    await withDoubaoClock(offNow, () =>
      parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env: disabledEnv }),
    );
    assert.equal(cursors.doubaoUsage.estimateInputThrough["conv-fenced-coverage"], offNow);

    const held = await parseDoubaoUsageIncremental({
      sessionFiles: [trajPath],
      cursors,
      queuePath,
      env: exactEnv,
    });
    assert.equal(held.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-fenced-coverage"], undefined);
    assert.equal(cursors.doubaoUsage.authority["conv-fenced-coverage"], undefined);

    const released = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env: exactEnv,
    });
    assert.equal(released.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.authority["conv-fenced-coverage"], undefined);

    writeTrajectory(workspace, "conv-fenced-coverage", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(trajPath, bMtime, bMtime);
    const estimate = await withDoubaoClock(afterNow, () =>
      parseDoubaoIncremental({ sessionFiles: [trajPath], cursors, queuePath, env: exactEnv }),
    );
    assert.equal(estimate.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-fenced-coverage"], "estimate");
    const row = readRows(queuePath)
      .filter(
        (r) =>
          r.source === "doubao" && r.hour_start === "2026-12-01T11:00:00.000Z",
      )
      .at(-1);
    assert.ok(row);
    assert.equal(row.input_tokens, 1020);
    assert.equal(row.usage_precision, "estimated");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("empty legacy transcript scans do not seed an estimated fence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-empty-legacy-fence-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const gonePath = path.join(
    workspace,
    ".sessions",
    "conv-empty-scan",
    "agents",
    "agent-a",
    "system",
    "trajectory.jsonl",
  );
  const cursors = {
    doubao: {
      files: {
        [gonePath]: { offset: 0, lastSeenAt: FIXED_T + 1000, accountedTurns: 0 },
      },
    },
  };
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  try {
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-empty-scan",
            messageId: "m1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const result = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-empty-scan"], "exact");
    assert.equal(cursors.doubaoUsage.estimateInputThrough["conv-empty-scan"] || 0, 0);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
    assert.equal(row.usage_precision, "reported");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("malformed SSTable block restart metadata is rejected without saving a checkpoint", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-bad-restarts-"));
  const corruptSstable = (kind) => {
    const value = Buffer.from("payload", "latin1");
    const dataEntry = Buffer.concat([
      varint(0),
      varint(3),
      varint(value.length),
      Buffer.from("key", "latin1"),
      value,
    ]);
    const dataRestarts = Buffer.alloc(8);
    dataRestarts.writeUInt32LE(0, 0);
    dataRestarts.writeUInt32LE(1, 4);
    let dataBlock = Buffer.concat([dataEntry, dataRestarts]);
    if (kind === "data") {
      dataBlock = Buffer.from(dataBlock);
      dataBlock.writeUInt32LE(0x7fffffff, dataBlock.length - 4);
    }
    const indexKey = Buffer.from("zz", "latin1");
    const handle = Buffer.concat([varint(0), varint(dataBlock.length)]);
    const indexEntry = Buffer.concat([
      varint(0),
      varint(indexKey.length),
      varint(handle.length),
      indexKey,
      handle,
    ]);
    const indexRestarts = Buffer.alloc(8);
    indexRestarts.writeUInt32LE(0, 0);
    indexRestarts.writeUInt32LE(1, 4);
    let indexBlock = Buffer.concat([indexEntry, indexRestarts]);
    if (kind === "index") {
      indexBlock = Buffer.from(indexBlock);
      indexBlock.writeUInt32LE(0x7fffffff, indexBlock.length - 4);
    }
    const metaHandle = Buffer.concat([varint(0), varint(0)]);
    const indexHandle = Buffer.concat([varint(dataBlock.length), varint(indexBlock.length)]);
    const magic = Buffer.alloc(8);
    magic.writeBigUInt64LE(0xdb4775248b80fb57n, 0);
    const footer = Buffer.concat([
      metaHandle,
      indexHandle,
      Buffer.alloc(48 - metaHandle.length - indexHandle.length - 8),
      magic,
    ]);
    return Buffer.concat([dataBlock, indexBlock, footer]);
  };
  try {
    for (const kind of ["data", "index"]) {
      const dir = path.join(root, `${kind}.indexeddb.leveldb`);
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, "000001.ldb");
      fs.writeFileSync(filePath, corruptSstable(kind));
      const files = {};
      const diagnostics = [];
      const events = harvestDoubaoIdbStore(dir, files, Date.now(), { diagnostics });
      assert.equal(events.length, 0, kind);
      assert.equal(diagnostics.length, 1, kind);
      assert.equal(diagnostics[0].scope, "file", kind);
      assert.equal(diagnostics[0].path, filePath, kind);
      assert.equal(diagnostics[0].code, "INVALID_SSTABLE", kind);
      assert.equal(files[filePath], undefined, kind);
    }

    const okDir = path.join(root, "ok.indexeddb.leveldb");
    fs.mkdirSync(okDir, { recursive: true });
    const okPath = path.join(okDir, "000001.ldb");
    fs.writeFileSync(okPath, buildSstable([]));
    const okFiles = {};
    const okDiagnostics = [];
    harvestDoubaoIdbStore(okDir, okFiles, Date.now(), { diagnostics: okDiagnostics });
    assert.equal(okDiagnostics.length, 0);
    assert.ok(okFiles[okPath]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("incomplete discovery near the pending cap keeps exact-only harvest retryable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-retry-pending-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const pendingList = [];
  for (let i = 0; i < 4999; i += 1) {
    pendingList.push({
      conversationId: "conv-delta",
      sessionId: "sid-delta",
      messageId: `p${i}`,
      createTimeMs: FIXED_T,
      usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
    });
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations: {},
      conversationOrder: [],
      convEvents: {},
      authority: {},
      pending: { "conv-delta": pendingList },
      pendingOrder: ["conv-delta"],
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    const storeDir = path.join(root, "chrome_doubao-launcher_0.indexeddb.leveldb");
    fs.mkdirSync(storeDir, { recursive: true });
    const tablePath = path.join(storeDir, "000001.ldb");
    fs.writeFileSync(
      tablePath,
      buildSstable([
        usageStateValue({
          sessionId: "sid-alpha",
          messageId: "a1",
          conversationId: "conv-alpha",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
        usageStateValue({
          sessionId: "sid-delta",
          messageId: "d1",
          conversationId: "conv-delta",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
        usageStateValue({
          sessionId: "sid-delta",
          messageId: "d2",
          conversationId: "conv-delta",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
        usageStateValue({
          sessionId: "sid-delta",
          messageId: "d3",
          conversationId: "conv-delta",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
      ]),
    );
    const failedPath = path.join(
      workspace,
      ".sessions",
      "conv-delta",
      "agents",
      "agent-x",
      "system",
      "trajectory.jsonl",
    );
    const discoveryErrors = [{ path: failedPath, code: "EIO", message: "simulated discovery failure" }];
    const incomplete = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryErrors,
      discoveryComplete: false,
      cursors,
      queuePath,
      env,
    });
    assert.equal(incomplete.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-alpha"], "exact");
    assert.equal(cursors.doubaoUsage.pending["conv-delta"].length, 5000);
    assert.equal(Object.keys(cursors.doubaoUsage.files).length, 1);
    const tableCheckpoint = cursors.doubaoUsage.files[tablePath];
    assert.equal(tableCheckpoint.size, fs.statSync(tablePath).size);
    // The accepted alpha + d1 values advanced the cursor; it stops before the
    // first deferred value (d2).
    assert.equal(tableCheckpoint.valueIndex, 2);
    assert.equal(tableCheckpoint.eventIndex, undefined);
    assert.equal(Object.keys(cursors.doubaoUsage.events).length, 2);
    const firstRow = readRows(queuePath)
      .filter((r) => r.source === "doubao")
      .at(-1);
    assert.equal(firstRow.input_tokens, 380);

    const complete = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(cursors.doubaoUsage.authority["conv-delta"], "exact");
    assert.equal(cursors.doubaoUsage.pending["conv-delta"], undefined);
    assert.equal(Object.keys(cursors.doubaoUsage.events).length, 4);
    assert.ok(cursors.doubaoUsage.files[tablePath]);
    assert.equal(cursors.doubaoUsage.files[tablePath].valueIndex, undefined);
    assert.equal(complete.eventsAggregated, 5002);
    const totalRow = readRows(queuePath)
      .filter((r) => r.source === "doubao")
      .at(-1);
    assert.equal(totalRow.input_tokens, 5003 * 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conversation-cap eviction preserves conversations with unresolved pending calls", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-conv-cap-pending-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const pendingEvent = {
    conversationId: "conv-protected",
    sessionId: "sid-protected",
    messageId: "p1",
    createTimeMs: FIXED_T,
    usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
  };
  const conversations = {};
  const conversationOrder = [];
  for (let i = 0; i < 5000; i += 1) {
    const convKey = i === 0 ? "conv-protected" : `conv-old-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending: { "conv-protected": [pendingEvent] },
      pendingOrder: ["conv-protected"],
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new-cap",
            messageId: "m1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const failedPath = path.join(
      workspace,
      ".sessions",
      "conv-protected",
      "agents",
      "agent-x",
      "system",
      "trajectory.jsonl",
    );
    const result = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryErrors: [{ path: failedPath, code: "EIO", message: "simulated failure" }],
      discoveryComplete: false,
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.pending["conv-protected"].length, 1);
    assert.ok(cursors.doubaoUsage.conversations["conv-protected"]);
    assert.equal(cursors.doubaoUsage.conversations["conv-old-1"], undefined);
    assert.ok(cursors.doubaoUsage.conversations["conv-new-cap"]);
    assert.equal(cursors.doubaoUsage.conversationOrder.length, 5000);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("no safe conversation slot leaves a new exact-only record retryable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-conv-cap-full-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const pending = {};
  const pendingOrder = [];
  const conversations = {};
  const conversationOrder = [];
  const sessionFiles = [];
  for (let i = 0; i < 5000; i += 1) {
    const convKey = `conv-hold-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    pending[convKey] = [
      {
        conversationId: convKey,
        sessionId: `sid-${i}`,
        messageId: `p${i}`,
        createTimeMs: FIXED_T,
        usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
      },
    ];
    pendingOrder.push(convKey);
    sessionFiles.push(
      path.join(
        workspace,
        ".sessions",
        convKey,
        "agents",
        "agent-a",
        "system",
        "trajectory.jsonl",
      ),
    );
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending,
      pendingOrder,
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new-cap",
            messageId: "m1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const first = await parseDoubaoUsageIncremental({
      sessionFiles,
      discoveryErrors: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(first.eventsAggregated, 0);
    assert.equal(Object.keys(cursors.doubaoUsage.events).length, 0);
    assert.equal(cursors.doubaoUsage.conversations["conv-new-cap"], undefined);
    assert.equal(cursors.doubaoUsage.conversationOrder.length, 5000);
    assert.equal(cursors.doubaoUsage.pendingOrder.length, 5000);
    assert.deepEqual(cursors.doubaoUsage.files, {});

    // Resolve one hold: its slot is freed before this pass accepts new work,
    // and the deferred event is still retryable from the untouched checkpoint.
    cursors.doubaoUsage.authority["conv-hold-0"] = "estimate";
    const retry = await parseDoubaoUsageIncremental({
      sessionFiles,
      discoveryErrors: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(retry.eventsAggregated, 1);
    assert.ok(cursors.doubaoUsage.conversations["conv-new-cap"]);
    assert.equal(cursors.doubaoUsage.pending["conv-hold-0"], undefined);
    assert.equal(cursors.doubaoUsage.pendingOrder.length, 4999);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a deferred event checkpoints only its file and resumes after dedup eviction", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-file-checkpoint-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const pendingList = [];
  for (let i = 0; i < 4999; i += 1) {
    pendingList.push({
      conversationId: "conv-hold",
      sessionId: "sid-hold",
      messageId: `p${i}`,
      createTimeMs: FIXED_T,
      usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
    });
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations: {},
      conversationOrder: [],
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending: { "conv-hold": pendingList },
      pendingOrder: ["conv-hold"],
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    const logStore = path.join(
      root,
      "chrome_doubao-general-agent-cot_0.indexeddb.leveldb",
    );
    const ldbStore = path.join(root, "chrome_doubao-launcher_0.indexeddb.leveldb");
    fs.mkdirSync(logStore, { recursive: true });
    fs.mkdirSync(ldbStore, { recursive: true });
    const logRecord = walRecord(
      writeBatch([
        usageStateValue({
          conversationId: "conv-hold",
          messageId: "d1",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
        usageStateValue({
          conversationId: "conv-hold",
          messageId: "d2",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
      ]),
    );
    const logPath = path.join(logStore, "000001.log");
    fs.writeFileSync(logPath, logRecord);
    const ldbBytes = buildSstable([
      usageStateValue({
        conversationId: "conv-other",
        messageId: "m1",
        createTimeMs: FIXED_T,
        usageJson: usageJson(100, 200, 30, 50),
      }),
    ]);
    const ldbPath = path.join(ldbStore, "000002.ldb");
    fs.writeFileSync(ldbPath, ldbBytes);
    const failedPath = path.join(
      workspace,
      ".sessions",
      "conv-hold",
      "agents",
      "agent-x",
      "system",
      "trajectory.jsonl",
    );

    const first = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryErrors: [{ path: failedPath, code: "EIO", message: "simulated failure" }],
      discoveryComplete: false,
      cursors,
      queuePath,
      env,
    });
    assert.equal(first.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.pending["conv-hold"].length, 5000);
    assert.equal(cursors.doubaoUsage.files[logPath].offset, 0);
    assert.equal(cursors.doubaoUsage.files[logPath].skipEvents, 1);
    assert.match(cursors.doubaoUsage.files[logPath].skipRecordHash, /^[0-9a-f]{64}$/);
    assert.match(cursors.doubaoUsage.files[logPath].skipPrefixHash, /^[0-9a-f]{64}$/);
    assert.equal(cursors.doubaoUsage.files[ldbPath].size, ldbBytes.length);
    assert.equal(cursors.doubaoUsage.files[ldbPath].valueIndex, undefined);

    // Simulate event-cap eviction removing both just-billed dedup keys. The
    // advanced SSTable checkpoint still prevents conv-other from re-billing,
    // and the WAL cursor skips the accepted d1 while retrying deferred d2.
    cursors.doubaoUsage.events = {};
    cursors.doubaoUsage.eventOrder = [];
    const second = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryErrors: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(second.eventsAggregated, 5001);
    assert.equal(cursors.doubaoUsage.authority["conv-hold"], "exact");
    assert.equal(cursors.doubaoUsage.pending["conv-hold"], undefined);
    assert.equal(cursors.doubaoUsage.files[logPath].offset, logRecord.length);
    assert.equal(cursors.doubaoUsage.files[logPath].skipEvents, undefined);
    assert.equal(cursors.doubaoUsage.files[logPath].skipRecordHash, undefined);
    assert.equal(cursors.doubaoUsage.files[logPath].skipPrefixHash, undefined);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 5002 * 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resolved pending holds release before new holds test buffer capacity", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-pending-release-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const pendingList = [];
  for (let i = 0; i < 5000; i += 1) {
    pendingList.push({
      conversationId: "conv-old",
      sessionId: "sid-old",
      messageId: `p${i}`,
      createTimeMs: FIXED_T,
      usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
      exactOwned: true,
    });
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations: {},
      conversationOrder: [],
      convEvents: {},
      convEventTimes: {},
      authority: { "conv-old": "exact" },
      pending: { "conv-old": pendingList },
      pendingOrder: ["conv-old"],
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    const trajPath = path.join(
      workspace,
      ".sessions",
      "conv-new-cap",
      "agents",
      "agent-a",
      "system",
      "trajectory.jsonl",
    );
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new-cap",
            messageId: "m1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const result = await parseDoubaoUsageIncremental({
      sessionFiles: [trajPath],
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 5000);
    assert.equal(cursors.doubaoUsage.pending["conv-old"], undefined);
    assert.equal(cursors.doubaoUsage.pending["conv-new-cap"].length, 1);
    assert.equal(cursors.doubaoUsage.pendingOrder.length, 1);
    assert.equal(cursors.doubaoUsage.pendingOrder[0], "conv-new-cap");
    const logPath = path.join(
      root,
      "chrome_doubao-launcher_0.indexeddb.leveldb",
      "000001.log",
    );
    assert.equal(cursors.doubaoUsage.files[logPath].offset, fs.statSync(logPath).size);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 5000 * 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conversation-cap admission preserves estimate fences for the rest of the scan", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-conv-cap-fence-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const conversations = {};
  const conversationOrder = [];
  const authority = {};
  const estimateInputThrough = {};
  for (let i = 0; i < 5000; i += 1) {
    const convKey = i === 0 ? "conv-fenced" : `conv-old-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    if (i === 0) {
      // Fence-only fixture: with no estimate authority, losing the fence must
      // make the later exact copy bill again.
      estimateInputThrough[convKey] = FIXED_T + 1000;
    }
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority,
      pending: {},
      pendingOrder: [],
      estimateInputThrough,
      legacyFenceSeeded: true,
    },
  };
  try {
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          // B is routed first at the conversation cap, before A's old exact
          // copy appears later in the same record.
          usageStateValue({
            conversationId: "conv-new-cap",
            messageId: "b1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            conversationId: "conv-fenced",
            messageId: "a1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const result = await parseDoubaoUsageIncremental({
      sessionFiles: [],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 1);
    assert.ok(cursors.doubaoUsage.conversations["conv-new-cap"]);
    assert.equal(cursors.doubaoUsage.conversationOrder.length, 5000);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a rewritten WAL does not reuse a stale partial-record skip", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-wal-partial-rewrite-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const pendingList = [];
  for (let i = 0; i < 4999; i += 1) {
    pendingList.push({
      conversationId: "conv-hold",
      sessionId: "sid-hold",
      messageId: `p${i}`,
      createTimeMs: FIXED_T,
      usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
    });
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations: {},
      conversationOrder: [],
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending: { "conv-hold": pendingList },
      pendingOrder: ["conv-hold"],
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    const logStore = path.join(
      root,
      "chrome_doubao-general-agent-cot_0.indexeddb.leveldb",
    );
    fs.mkdirSync(logStore, { recursive: true });
    const logPath = path.join(logStore, "000001.log");
    const oldRecord = walRecord(
      writeBatch([
        usageStateValue({
          conversationId: "conv-hold",
          messageId: "d1",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
        usageStateValue({
          conversationId: "conv-hold",
          messageId: "d2",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
      ]),
    );
    fs.writeFileSync(logPath, oldRecord);
    const trajHold = path.join(
      workspace,
      ".sessions",
      "conv-hold",
      "agents",
      "agent-a",
      "system",
      "trajectory.jsonl",
    );
    const first = await parseDoubaoUsageIncremental({
      sessionFiles: [trajHold],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(first.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-hold"].length, 5000);
    assert.equal(cursors.doubaoUsage.files[logPath].offset, 0);
    assert.equal(cursors.doubaoUsage.files[logPath].skipEvents, 1);
    assert.match(cursors.doubaoUsage.files[logPath].skipRecordHash, /^[0-9a-f]{64}$/);
    assert.match(cursors.doubaoUsage.files[logPath].skipPrefixHash, /^[0-9a-f]{64}$/);

    // The recycled WAL is still longer than offset 0, but its first record is
    // different: the stale skip must not swallow the new exact-only call.
    const newRecord = walRecord(
      writeBatch([
        usageStateValue({
          conversationId: "conv-new",
          messageId: "n1",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
      ]),
    );
    assert.ok(newRecord.length < oldRecord.length);
    fs.writeFileSync(logPath, newRecord);
    const second = await parseDoubaoUsageIncremental({
      sessionFiles: [trajHold],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(second.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-new"], "exact");
    assert.equal(cursors.doubaoUsage.files[logPath].offset, newRecord.length);
    assert.equal(cursors.doubaoUsage.files[logPath].skipEvents, undefined);
    assert.equal(cursors.doubaoUsage.files[logPath].skipRecordHash, undefined);
    assert.equal(cursors.doubaoUsage.files[logPath].skipPrefixHash, undefined);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function setupPartialWalCheckpoint(root, workspace, queuePath, env) {
  const pendingList = [];
  for (let i = 0; i < 4997; i += 1) {
    pendingList.push({
      conversationId: "conv-hold",
      sessionId: "sid-hold",
      messageId: `p${i}`,
      createTimeMs: FIXED_T,
      usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
    });
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations: {},
      conversationOrder: [],
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending: { "conv-hold": pendingList },
      pendingOrder: ["conv-hold"],
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  const logStore = path.join(root, "chrome_doubao-general-agent-cot_0.indexeddb.leveldb");
  fs.mkdirSync(logStore, { recursive: true });
  const logPath = path.join(logStore, "000001.log");
  const makeRecord = (m1, m2) =>
    walRecord(
      writeBatch([
        usageStateValue({
          conversationId: "conv-hold",
          messageId: m1,
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
        usageStateValue({
          conversationId: "conv-hold",
          messageId: m2,
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
      ]),
    );
  const record1 = makeRecord("d1", "d2");
  const record2 = makeRecord("d3", "d4");
  fs.writeFileSync(logPath, Buffer.concat([record1, record2]));
  const trajHold = path.join(
    workspace,
    ".sessions",
    "conv-hold",
    "agents",
    "agent-a",
    "system",
    "trajectory.jsonl",
  );
  const first = await parseDoubaoUsageIncremental({
    sessionFiles: [trajHold],
    discoveryComplete: true,
    cursors,
    queuePath,
    env,
  });
  assert.equal(first.eventsAggregated, 0);
  assert.equal(cursors.doubaoUsage.pending["conv-hold"].length, 5000);
  const saved = cursors.doubaoUsage.files[logPath];
  assert.equal(saved.offset, record1.length);
  assert.equal(saved.skipEvents, 1);
  assert.match(saved.skipRecordHash, /^[0-9a-f]{64}$/);
  assert.match(saved.skipPrefixHash, /^[0-9a-f]{64}$/);
  return { cursors, logPath, record1, record2, trajHold, saved };
}

test("a short WAL read preserves a partial-record checkpoint", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-wal-short-read-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  try {
    const { cursors, logPath, record1, record2, trajHold, saved } =
      await setupPartialWalCheckpoint(root, workspace, queuePath, env);

    // Truncate inside the checkpointed record while leaving its prefix bytes
    // intact: this is a genuine torn tail and must preserve the checkpoint.
    const partialSecond = record2.subarray(0, record2.length - 10);
    assert.ok(partialSecond.length > 0 && partialSecond.length < record2.length);
    fs.writeFileSync(logPath, Buffer.concat([record1, partialSecond]));
    const second = await parseDoubaoUsageIncremental({
      sessionFiles: [trajHold],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(second.eventsAggregated, 0);
    const after = cursors.doubaoUsage.files[logPath];
    assert.equal(after.offset, saved.offset);
    assert.equal(after.skipEvents, 1);
    assert.equal(after.skipRecordHash, saved.skipRecordHash);
    assert.equal(after.skipPrefixHash, saved.skipPrefixHash);
    assert.equal(cursors.doubaoUsage.pending["conv-hold"].length, 5000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a replaced WAL before a partial checkpoint replays new calls from zero", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-wal-prefix-mismatch-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  try {
    const { cursors, logPath, trajHold, saved } =
      await setupPartialWalCheckpoint(root, workspace, queuePath, env);
    const newRecord = walRecord(
      writeBatch([
        usageStateValue({
          conversationId: "conv-new",
          messageId: "n1",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
      ]),
    );
    assert.ok(newRecord.length <= saved.offset);
    const replaced = Buffer.alloc(saved.offset + 16);
    newRecord.copy(replaced, 0);
    fs.writeFileSync(logPath, replaced);

    const second = await parseDoubaoUsageIncremental({
      sessionFiles: [trajHold],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(second.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-new"], "exact");
    const after = cursors.doubaoUsage.files[logPath];
    assert.equal(after.offset, newRecord.length);
    assert.equal(after.skipEvents, undefined);
    assert.equal(after.skipRecordHash, undefined);
    assert.equal(after.skipPrefixHash, undefined);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("release-billed conversations stay protected from same-sync eviction", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-pre-release-slot-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const conversations = {};
  const conversationOrder = [];
  const pending = {};
  const pendingOrder = [];
  const sessionFiles = [];
  for (let i = 0; i < 5000; i += 1) {
    const convKey = i === 0 ? "conv-absent" : `conv-present-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    pending[convKey] = [
      {
        conversationId: convKey,
        sessionId: `sid-${i}`,
        messageId: `p-${i}`,
        createTimeMs: FIXED_T,
        usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
      },
    ];
    pendingOrder.push(convKey);
    if (i !== 0) {
      sessionFiles.push(
        path.join(
          workspace,
          ".sessions",
          convKey,
          "agents",
          "agent-a",
          "system",
          "trajectory.jsonl",
        ),
      );
    }
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending,
      pendingOrder,
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    const logPath = writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new",
            messageId: "n1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const result = await parseDoubaoUsageIncremental({
      sessionFiles,
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.pending["conv-absent"], undefined);
    assert.equal(cursors.doubaoUsage.pending["conv-present-1"].length, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-absent"], "exact");
    assert.ok(cursors.doubaoUsage.conversations["conv-absent"]);
    assert.equal(cursors.doubaoUsage.conversations["conv-new"], undefined);
    assert.equal(cursors.doubaoUsage.conversationOrder.length, 5000);
    assert.equal(cursors.doubaoUsage.files[logPath], undefined);
    assert.equal(Object.keys(cursors.doubaoUsage.events).length, 0);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("release-protected conversations outrank older unprotected entries when trimming", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-release-protect-trim-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const conversations = {};
  const conversationOrder = [];
  const pending = {};
  const pendingOrder = [];
  const sessionFiles = [];
  for (let i = 0; i < 5000; i += 1) {
    const convKey =
      i === 0 ? "conv-absent" : i === 1 ? "conv-evictable" : `conv-present-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    if (i !== 1) {
      pending[convKey] = [
        {
          conversationId: convKey,
          sessionId: `sid-${i}`,
          messageId: `p-${i}`,
          createTimeMs: FIXED_T,
          usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
        },
      ];
      pendingOrder.push(convKey);
    }
    if (i >= 2) {
      sessionFiles.push(
        path.join(
          workspace,
          ".sessions",
          convKey,
          "agents",
          "agent-a",
          "system",
          "trajectory.jsonl",
        ),
      );
    }
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending,
      pendingOrder,
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new",
            messageId: "n1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const result = await parseDoubaoUsageIncremental({
      sessionFiles,
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 2);
    assert.equal(cursors.doubaoUsage.pending["conv-absent"], undefined);
    assert.equal(cursors.doubaoUsage.authority["conv-absent"], "exact");
    assert.ok(cursors.doubaoUsage.conversations["conv-absent"]);
    assert.equal(cursors.doubaoUsage.conversations["conv-evictable"], undefined);
    assert.ok(cursors.doubaoUsage.conversations["conv-new"]);
    assert.equal(cursors.doubaoUsage.conversationOrder.length, 5000);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 2 * 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conversation-cap admission reserves one pre-pass slot per new conversation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-conv-cap-reserve-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const conversations = {};
  const conversationOrder = [];
  const pending = {};
  const pendingOrder = [];
  const sessionFiles = [];
  for (let i = 0; i < 5000; i += 1) {
    const convKey = i === 0 ? "conv-evictable-old" : `conv-hold-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    if (i > 0) {
      pending[convKey] = [
        {
          conversationId: convKey,
          sessionId: `sid-${i}`,
          messageId: `p-${i}`,
          createTimeMs: FIXED_T,
          usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
        },
      ];
      pendingOrder.push(convKey);
      sessionFiles.push(
        path.join(
          workspace,
          ".sessions",
          convKey,
          "agents",
          "agent-a",
          "system",
          "trajectory.jsonl",
        ),
      );
    }
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending,
      pendingOrder,
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    const logPath = writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new-1",
            messageId: "n1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            conversationId: "conv-new-2",
            messageId: "n2",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const result = await parseDoubaoUsageIncremental({
      sessionFiles,
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-new-1"], "exact");
    assert.ok(cursors.doubaoUsage.conversations["conv-new-1"]);
    assert.equal(cursors.doubaoUsage.conversations["conv-new-2"], undefined);
    assert.equal(cursors.doubaoUsage.conversations["conv-evictable-old"], undefined);
    assert.equal(cursors.doubaoUsage.conversationOrder.length, 5000);
    assert.equal(cursors.doubaoUsage.files[logPath].offset, 0);
    assert.equal(cursors.doubaoUsage.files[logPath].skipEvents, 1);
    assert.match(cursors.doubaoUsage.files[logPath].skipRecordHash, /^[0-9a-f]{64}$/);
    assert.match(cursors.doubaoUsage.files[logPath].skipPrefixHash, /^[0-9a-f]{64}$/);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an unreserved pre-pass evictable conversation releases its slot when it takes a hold", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-witness-yield-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const conversations = {};
  const conversationOrder = [];
  const pending = {};
  const pendingOrder = [];
  const sessionFiles = [];
  for (let i = 0; i < 5000; i += 1) {
    const convKey = i === 0 ? "conv-witness" : `conv-hold-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    sessionFiles.push(
      path.join(
        workspace,
        ".sessions",
        convKey,
        "agents",
        "agent-a",
        "system",
        "trajectory.jsonl",
      ),
    );
    if (i > 0) {
      pending[convKey] = [
        {
          conversationId: convKey,
          sessionId: `sid-${i}`,
          messageId: `p-${i}`,
          createTimeMs: FIXED_T,
          usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
        },
      ];
      pendingOrder.push(convKey);
    }
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending,
      pendingOrder,
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    const logPath = writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-witness",
            messageId: "w1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            conversationId: "conv-new",
            messageId: "n1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const result = await parseDoubaoUsageIncremental({
      sessionFiles,
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-witness"].length, 1);
    assert.equal(cursors.doubaoUsage.conversations["conv-new"], undefined);
    assert.equal(cursors.doubaoUsage.conversationOrder.length, 5000);
    assert.equal(cursors.doubaoUsage.files[logPath].offset, 0);
    assert.equal(cursors.doubaoUsage.files[logPath].skipEvents, 1);
    assert.match(cursors.doubaoUsage.files[logPath].skipPrefixHash, /^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a reserved pre-pass evictable slot defers its first hold and preserves new exact state", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-witness-reserved-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const conversations = {};
  const conversationOrder = [];
  const pending = {};
  const pendingOrder = [];
  const sessionFiles = [];
  for (let i = 0; i < 5000; i += 1) {
    const convKey = i === 0 ? "conv-witness" : `conv-hold-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    sessionFiles.push(
      path.join(
        workspace,
        ".sessions",
        convKey,
        "agents",
        "agent-a",
        "system",
        "trajectory.jsonl",
      ),
    );
    if (i > 0) {
      pending[convKey] = [
        {
          conversationId: convKey,
          sessionId: `sid-${i}`,
          messageId: `p-${i}`,
          createTimeMs: FIXED_T,
          usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
        },
      ];
      pendingOrder.push(convKey);
    }
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending,
      pendingOrder,
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  try {
    const logPath = writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new",
            messageId: "n1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            conversationId: "conv-witness",
            messageId: "w1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const result = await parseDoubaoUsageIncremental({
      sessionFiles,
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(result.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-new"], "exact");
    assert.ok(cursors.doubaoUsage.conversations["conv-new"]);
    assert.ok(cursors.doubaoUsage.conversations["conv-witness"]);
    assert.equal(cursors.doubaoUsage.pending["conv-witness"], undefined);
    assert.equal(cursors.doubaoUsage.authority["conv-witness"], undefined);
    assert.equal(cursors.doubaoUsage.conversationOrder.length, 5001);
    assert.equal(cursors.doubaoUsage.files[logPath].offset, 0);
    assert.equal(cursors.doubaoUsage.files[logPath].skipEvents, 1);
    assert.match(cursors.doubaoUsage.files[logPath].skipPrefixHash, /^[0-9a-f]{64}$/);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a replaced WAL at the partial checkpoint size replays new calls from zero", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-wal-prefix-size-match-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  try {
    const { cursors, logPath, trajHold, saved } =
      await setupPartialWalCheckpoint(root, workspace, queuePath, env);
    const newRecord = walRecord(
      writeBatch([
        usageStateValue({
          conversationId: "conv-new",
          messageId: "n1",
          createTimeMs: FIXED_T,
          usageJson: usageJson(100, 200, 30, 50),
        }),
      ]),
    );
    assert.ok(newRecord.length <= saved.offset);
    const replaced = Buffer.alloc(saved.offset);
    newRecord.copy(replaced, 0);
    fs.writeFileSync(logPath, replaced);

    const second = await parseDoubaoUsageIncremental({
      sessionFiles: [trajHold],
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(second.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-new"], "exact");
    const after = cursors.doubaoUsage.files[logPath];
    assert.equal(after.offset, newRecord.length);
    assert.equal(after.skipEvents, undefined);
    assert.equal(after.skipRecordHash, undefined);
    assert.equal(after.skipPrefixHash, undefined);
    const row = readRows(queuePath).filter((r) => r.source === "doubao").at(-1);
    assert.equal(row.input_tokens, 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("estimate-covered exact copies are consumed without holding or deferring them", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-covered-copy-cap-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const conversations = {};
  const conversationOrder = [];
  const pending = {};
  const pendingOrder = [];
  const sessionFiles = [];
  const estimateInputThrough = {};
  for (let i = 0; i < 5000; i += 1) {
    const convKey = i === 0 ? "conv-witness" : `conv-hold-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    sessionFiles.push(
      path.join(
        workspace,
        ".sessions",
        convKey,
        "agents",
        "agent-a",
        "system",
        "trajectory.jsonl",
      ),
    );
    if (i === 0) {
      estimateInputThrough[convKey] = FIXED_T;
    } else {
      pending[convKey] = [
        {
          conversationId: convKey,
          sessionId: `sid-${i}`,
          messageId: `p-${i}`,
          createTimeMs: FIXED_T,
          usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
        },
      ];
      pendingOrder.push(convKey);
    }
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending,
      pendingOrder,
      estimateInputThrough,
      legacyFenceSeeded: true,
    },
  };
  const pendingFiles = sessionFiles.slice(1);
  try {
    const logPath = writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new-cap",
            messageId: "n1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            conversationId: "conv-witness",
            messageId: "w-old",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    const first = await parseDoubaoUsageIncremental({
      sessionFiles,
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(first.eventsAggregated, 1);
    assert.equal(cursors.doubaoUsage.authority["conv-new-cap"], "exact");
    assert.equal(cursors.doubaoUsage.pending["conv-witness"], undefined);
    assert.equal(cursors.doubaoUsage.authority["conv-witness"], undefined);
    const cursor = cursors.doubaoUsage.files[logPath];
    assert.equal(cursor.offset, fs.statSync(logPath).size);
    assert.equal(cursor.skipEvents, undefined);

    const second = await parseDoubaoUsageIncremental({
      sessionFiles: pendingFiles,
      discoveryComplete: true,
      cursors,
      queuePath,
      env,
    });
    assert.equal(second.eventsAggregated, 0);
    const rows = readRows(queuePath).filter((r) => r.source === "doubao");
    assert.equal(rows.reduce((sum, row) => sum + row.input_tokens, 0), 380);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("slot-capacity hold deferral leaves exact coverage undecided until retry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-deferred-exact-live-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const conversations = {};
  const conversationOrder = [];
  const pending = {};
  const pendingOrder = [];
  const sessionFiles = [];
  let trajWitness = null;
  for (let i = 0; i < 5000; i += 1) {
    const convKey = i === 0 ? "conv-witness" : `conv-hold-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    const trajPath = path.join(
      workspace,
      ".sessions",
      convKey,
      "agents",
      "agent-a",
      "system",
      "trajectory.jsonl",
    );
    sessionFiles.push(trajPath);
    if (i === 0) {
      trajWitness = trajPath;
    } else {
      pending[convKey] = [
        {
          conversationId: convKey,
          sessionId: `sid-${i}`,
          messageId: `p-${i}`,
          createTimeMs: FIXED_T,
          usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
        },
      ];
      pendingOrder.push(convKey);
    }
  }
  writeTrajectory(workspace, "conv-witness", "agent-a", [
    { role: "user", content: "xxxxx" },
    { role: "assistant", content: "" },
  ]);
  const oldSize = fs.statSync(trajWitness).size;
  appendTrajectory(trajWitness, [
    { role: "user", content: "xxxxx" },
    { role: "assistant", content: "" },
  ]);
  const trajTime = new Date(FIXED_T + 60_000);
  fs.utimesSync(trajWitness, trajTime, trajTime);
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending,
      pendingOrder,
      estimateInputThrough: { "conv-witness": FIXED_T },
      legacyFenceSeeded: true,
    },
    doubao: {
      files: {
        [trajWitness]: {
          offset: oldSize,
          contextTokens: 1007,
          fixedTokens: 1000,
          role: "main",
          accountedTurns: 1,
          lastSeenAt: FIXED_T,
        },
      },
    },
  };
  const now1 = FIXED_T + 60_000;
  const now2 = FIXED_T + 120_000;
  try {
    const logPath = writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new-cap",
            messageId: "n1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            conversationId: "conv-witness",
            messageId: "w-new",
            createTimeMs: FIXED_T + 10_000,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);

    let exact;
    let estimate;
    await withDoubaoClock(now1, async () => {
      exact = await parseDoubaoUsageIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      estimate = await parseDoubaoIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(exact.eventsAggregated, 1);
    assert.equal(estimate.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.authority["conv-new-cap"], "exact");
    assert.ok(cursors.doubaoUsage.conversations["conv-new-cap"]);
    assert.ok(cursors.doubaoUsage.conversations["conv-witness"]);
    assert.equal(cursors.doubaoUsage.authority["conv-witness"], undefined);
    assert.equal(cursors.doubaoUsage.pending["conv-witness"], undefined);
    assert.equal(cursors.doubaoUsage.estimateInputThrough["conv-witness"], FIXED_T);
    assert.equal(cursors.doubao.files[trajWitness].offset, oldSize);
    assert.equal(cursors.doubao.files[trajWitness].accountedTurns, 1);
    assert.equal(cursors.doubaoUsage.files[logPath].skipEvents, 1);
    assert.equal(
      readRows(queuePath)
        .filter((row) => row.source === "doubao")
        .reduce((sum, row) => sum + row.input_tokens, 0),
      380,
    );

    await withDoubaoClock(now2, async () => {
      await parseDoubaoUsageIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      await parseDoubaoIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(cursors.doubaoUsage.authority["conv-witness"], "exact");
    assert.equal(cursors.doubaoUsage.pending["conv-witness"].length, 1);
    assert.equal(cursors.doubao.files[trajWitness].accountedTurns, 2);

    const flushed = await withDoubaoClock(now2, () =>
      parseDoubaoUsageIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      }),
    );
    assert.equal(flushed.eventsAggregated, 1);
    const hourRows = readRows(queuePath).filter(
      (row) =>
        row.source === "doubao" && row.hour_start === "2026-12-01T10:00:00.000Z",
    );
    assert.equal(hourRows.at(-1).input_tokens, 760);
    assert.equal(hourRows.filter((row) => row.input_tokens === 760).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a covered exact copy stays fenced after conversation-cap admission and eviction", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-covered-copy-repro-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const conversations = {};
  const conversationOrder = [];
  const pending = {};
  const pendingOrder = [];
  const sessionFiles = [];
  const estimateInputThrough = {};
  let trajWitness = null;
  for (let i = 0; i < 5000; i += 1) {
    const convKey = i === 0 ? "conv-witness" : `conv-hold-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    const trajPath = path.join(
      workspace,
      ".sessions",
      convKey,
      "agents",
      "agent-a",
      "system",
      "trajectory.jsonl",
    );
    sessionFiles.push(trajPath);
    if (i === 0) {
      estimateInputThrough[convKey] = FIXED_T + 1000;
      trajWitness = trajPath;
    } else {
      pending[convKey] = [
        {
          conversationId: convKey,
          sessionId: `sid-${i}`,
          messageId: `p-${i}`,
          createTimeMs: FIXED_T,
          usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
        },
      ];
      pendingOrder.push(convKey);
    }
  }
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending,
      pendingOrder,
      estimateInputThrough,
      legacyFenceSeeded: true,
    },
  };
  const now1 = FIXED_T + 60_000;
  const now2 = FIXED_T + 120_000;
  try {
    writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new-cap",
            messageId: "n1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            conversationId: "conv-witness",
            messageId: "w-old",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    await withDoubaoClock(now1, async () => {
      await parseDoubaoUsageIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      await parseDoubaoIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(cursors.doubaoUsage.pending["conv-witness"], undefined);

    const trajTime = new Date(FIXED_T + 60_000);
    writeTrajectory(workspace, "conv-witness", "agent-a", [
      { role: "user", content: "xxxxx" },
      { role: "assistant", content: "" },
    ]);
    fs.utimesSync(trajWitness, trajTime, trajTime);
    await withDoubaoClock(now2, async () => {
      await parseDoubaoUsageIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      await parseDoubaoIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    await withDoubaoClock(now2, async () => {
      await parseDoubaoUsageIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      await parseDoubaoIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    const inputRows = readRows(queuePath).filter(
      (row) => row.source === "doubao" && row.input_tokens > 0,
    );
    assert.equal(inputRows.filter((row) => row.input_tokens === 380).length, 1);
    assert.equal(inputRows.length, 2);
    const hourRows = readRows(queuePath).filter(
      (row) =>
        row.source === "doubao" && row.hour_start === "2026-12-01T10:00:00.000Z",
    );
    assert.equal(hourRows.at(-1).input_tokens, 1387);
    assert.equal(hourRows.at(-1).usage_precision, "mixed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("deferred exact payloads count toward authority and replay after WAL compaction", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-pending-cap-reconcile-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const cursors = {};
  const totalEvents = 10001;
  const now1 = FIXED_T + 60_000;
  const now2 = FIXED_T + 120_000;
  try {
    const messages = [];
    for (let i = 0; i < totalEvents; i += 1) {
      messages.push({ role: "user", content: "x" });
      messages.push({ role: "assistant", content: "" });
    }
    const trajPath = writeTrajectory(workspace, "conv-many", "agent-a", messages);
    const trajTime = new Date(FIXED_T + 60_000);
    fs.utimesSync(trajPath, trajTime, trajTime);
    const records = [];
    for (let start = 0; start < totalEvents; start += 50) {
      const values = [];
      for (let i = start; i < Math.min(start + 50, totalEvents); i += 1) {
        values.push(
          usageStateValue({
            conversationId: "conv-many",
            messageId: `m-${i}`,
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        );
      }
      records.push(walRecord(writeBatch(values)));
    }
    const logPath = writeIdbStore(root, "000001.log", records);
    const heldPrefixLength = Buffer.concat(records.slice(0, 100)).length;

    let held;
    await withDoubaoClock(now1, async () => {
      held = await parseDoubaoUsageIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      await parseDoubaoIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(held.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.pending["conv-many"].length, 5000);
    assert.equal(cursors.doubaoUsage.authority["conv-many"], "exact");
    assert.equal(cursors.doubaoUsage.files[logPath].offset, heldPrefixLength);
    assert.equal(cursors.doubaoUsage.files[logPath].skipEvents, undefined);
    assert.equal(cursors.doubaoUsage.deferredExactEventTimes, undefined);
    assert.equal(
      cursors.doubaoUsage.deferredExactEventOrder.length,
      totalEvents - 5000,
    );
    assert.equal(
      Object.keys(cursors.doubaoUsage.deferredExactEvents).length,
      totalEvents - 5000,
    );
    assert.equal(cursors.doubao.files[trajPath].accountedTurns, totalEvents);

    // LevelDB may reclaim the WAL before the next sync. The persisted
    // deferred payloads must still settle all calls instead of losing input.
    fs.rmSync(logPath);

    let flushed;
    await withDoubaoClock(now2, async () => {
      flushed = await parseDoubaoUsageIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      await parseDoubaoIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(flushed.eventsAggregated, totalEvents);
    assert.equal(cursors.doubaoUsage.pending["conv-many"], undefined);
    assert.equal(cursors.doubaoUsage.authority["conv-many"], "exact");
    assert.equal(cursors.doubaoUsage.deferredExactEventOrder.length, 0);
    assert.equal(Object.keys(cursors.doubaoUsage.deferredExactEvents).length, 0);
    const row = readRows(queuePath)
      .filter(
        (entry) =>
          entry.source === "doubao" && entry.hour_start === "2026-12-01T10:00:00.000Z",
      )
      .at(-1);
    assert.equal(row.input_tokens, 380 * totalEvents);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("replayed deferred calls stay acknowledged until the source WAL checkpoint consumes them", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-replay-ack-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const cursors = {};
  const totalPrimary = 5001;
  const totalBulk = 20000;
  const now1 = FIXED_T + 60_000;
  const now2 = FIXED_T + 120_000;
  const now3 = FIXED_T + 180_000;
  try {
    const messages = [];
    for (let i = 0; i < totalPrimary; i += 1) {
      messages.push({ role: "user", content: "x" });
      messages.push({ role: "assistant", content: "" });
    }
    const trajPath = writeTrajectory(workspace, "conv-many", "agent-a", messages);
    const trajTime = new Date(FIXED_T + 60_000);
    fs.utimesSync(trajPath, trajTime, trajTime);
    const primaryRecords = [];
    for (let start = 0; start < totalPrimary; start += 50) {
      const values = [];
      for (let i = start; i < Math.min(start + 50, totalPrimary); i += 1) {
        values.push(
          usageStateValue({
            conversationId: "conv-many",
            messageId: `m-${i}`,
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        );
      }
      primaryRecords.push(walRecord(writeBatch(values)));
    }
    const primaryBytes = Buffer.concat(primaryRecords);
    const primaryPath = writeIdbStore(root, "000001.log", primaryRecords);
    const bulkRecords = [];
    for (let start = 0; start < totalBulk; start += 50) {
      const values = [];
      for (let i = start; i < Math.min(start + 50, totalBulk); i += 1) {
        values.push(
          usageStateValue({
            sessionId: "sid-bulk",
            conversationId: "conv-bulk",
            messageId: `b-${i}`,
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        );
      }
      bulkRecords.push(walRecord(writeBatch(values)));
    }
    let held;
    await withDoubaoClock(now1, async () => {
      held = await parseDoubaoUsageIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      await parseDoubaoIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(held.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.authority["conv-many"], "exact");
    assert.equal(cursors.doubaoUsage.deferredExactEventOrder.length, 1);

    writeIdbStore(root, "000002.log", bulkRecords);

    // Make the source WAL unreadable while the other WAL bills enough calls to
    // trim the replayed call's dedup key from the 20,000-event history.
    fs.rmSync(primaryPath);
    fs.mkdirSync(primaryPath);
    let replayed;
    await withDoubaoClock(now2, async () => {
      replayed = await parseDoubaoUsageIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      await parseDoubaoIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(replayed.eventsAggregated, totalPrimary + totalBulk);
    assert.equal(cursors.doubaoUsage.events["sid-1|m-5000|100,200,30,50"], undefined);
    assert.equal(cursors.doubaoUsage.deferredExactEvents["sid-1|m-5000|100,200,30,50"].billed, true);
    const afterReplay = readRows(queuePath)
      .filter(
        (entry) =>
          entry.source === "doubao" && entry.hour_start === "2026-12-01T10:00:00.000Z",
      )
      .at(-1).input_tokens;

    fs.rmSync(primaryPath, { recursive: true, force: true });
    fs.writeFileSync(primaryPath, primaryBytes);
    let recovered;
    await withDoubaoClock(now3, async () => {
      recovered = await parseDoubaoUsageIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      await parseDoubaoIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(recovered.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.deferredExactEventOrder.length, 0);
    assert.equal(Object.keys(cursors.doubaoUsage.deferredExactEvents).length, 0);
    const row = readRows(queuePath)
      .filter(
        (entry) =>
          entry.source === "doubao" && entry.hour_start === "2026-12-01T10:00:00.000Z",
      )
      .at(-1);
    assert.equal(row.input_tokens, afterReplay);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("missing-source billing acknowledgements release deferred capacity before scanning", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-ack-capacity-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const now1 = FIXED_T + 60_000;
  try {
    const trajPath = writeTrajectory(workspace, "conv-many", "agent-a", [
      { role: "user", content: "x" },
      { role: "assistant", content: "" },
    ]);
    const trajTime = new Date(now1);
    fs.utimesSync(trajPath, trajTime, trajTime);
    const pendingList = [];
    for (let i = 0; i < 5000; i += 1) {
      pendingList.push({
        conversationId: "conv-many",
        sessionId: "sid-1",
        messageId: `held-${i}`,
        createTimeMs: FIXED_T,
        usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
      });
    }
    const deferredExactEvents = {};
    const deferredExactEventOrder = [];
    const missingSource = path.join(root, "compacted-away.log");
    for (let i = 0; i < 20000; i += 1) {
      const key = `old-${i}`;
      deferredExactEvents[key] = {
        convKey: "conv-old",
        sourcePath: missingSource,
        billed: true,
      };
      deferredExactEventOrder.push(key);
    }
    const cursors = {
      doubaoUsage: {
        files: {},
        events: {},
        eventOrder: [],
        conversations: { "conv-many": { counted: true } },
        conversationOrder: ["conv-many"],
        convEvents: { "conv-many": 5000 },
        convEventTimes: { "conv-many": Array(5000).fill(FIXED_T) },
        deferredExactEvents,
        deferredExactEventOrder,
        authority: {},
        pending: { "conv-many": pendingList },
        pendingOrder: ["conv-many"],
        estimateInputThrough: {},
        legacyFenceSeeded: true,
      },
    };
    const logPath = writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-many",
            messageId: "m-new",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);

    await withDoubaoClock(now1, async () => {
      const exact = await parseDoubaoUsageIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      assert.equal(exact.eventsAggregated, 0);
      await parseDoubaoIncremental({
        sessionFiles: [trajPath],
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(cursors.doubaoUsage.authority["conv-many"], "exact");
    assert.equal(cursors.doubaoUsage.deferredExactEvents["old-0"], undefined);
    assert.equal(
      Object.keys(cursors.doubaoUsage.deferredExactEvents).filter((key) =>
        key.startsWith("old-")
      ).length,
      0,
    );
    const newKey = "sid-1|m-new|100,200,30,50";
    assert.equal(cursors.doubaoUsage.deferredExactEvents[newKey].convKey, "conv-many");
    assert.equal(cursors.doubaoUsage.deferredExactEventOrder.includes(newKey), true);
    assert.equal(cursors.doubaoUsage.files[logPath], undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("conversations after a deferred event in the same file stay undecided", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-doubao-stopped-file-later-"));
  const workspace = path.join(root, "workspace");
  const queuePath = path.join(root, "queue.jsonl");
  const env = doubaoEnv(workspace, { TOKENTRACKER_DOUBAO_INDEXEDDB: root });
  const conversations = {};
  const conversationOrder = [];
  const pending = {};
  const pendingOrder = [];
  const sessionFiles = [];
  for (let i = 0; i < 5000; i += 1) {
    const convKey = i === 0 ? "conv-witness" : `conv-hold-${i}`;
    conversations[convKey] = { counted: true };
    conversationOrder.push(convKey);
    sessionFiles.push(
      path.join(
        workspace,
        ".sessions",
        convKey,
        "agents",
        "agent-a",
        "system",
        "trajectory.jsonl",
      ),
    );
    if (i > 0) {
      pending[convKey] = [
        {
          conversationId: convKey,
          sessionId: `sid-${i}`,
          messageId: `p-${i}`,
          createTimeMs: FIXED_T,
          usage: { systemPrompt: 100, messages: 200, skills: 30, tools: 50 },
        },
      ];
      pendingOrder.push(convKey);
    }
  }
  const trajLater = writeTrajectory(workspace, "conv-later", "agent-a", [
    { role: "user", content: "xxxxx" },
    { role: "assistant", content: "" },
  ]);
  const trajTime = new Date(FIXED_T + 60_000);
  fs.utimesSync(trajLater, trajTime, trajTime);
  sessionFiles.push(trajLater);
  const cursors = {
    doubaoUsage: {
      files: {},
      events: {},
      eventOrder: [],
      conversations,
      conversationOrder,
      convEvents: {},
      convEventTimes: {},
      authority: {},
      pending,
      pendingOrder,
      estimateInputThrough: {},
      legacyFenceSeeded: true,
    },
  };
  const now1 = FIXED_T + 60_000;
  const now2 = FIXED_T + 120_000;
  try {
    const logPath = writeIdbStore(root, "000001.log", [
      walRecord(
        writeBatch([
          usageStateValue({
            conversationId: "conv-new-cap",
            messageId: "n1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            conversationId: "conv-witness",
            messageId: "w1",
            createTimeMs: FIXED_T,
            usageJson: usageJson(100, 200, 30, 50),
          }),
          usageStateValue({
            conversationId: "conv-later",
            messageId: "l1",
            createTimeMs: FIXED_T + 10_000,
            usageJson: usageJson(100, 200, 30, 50),
          }),
        ]),
      ),
    ]);
    let estimate;
    await withDoubaoClock(now1, async () => {
      const exact = await parseDoubaoUsageIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      assert.equal(exact.eventsAggregated, 1);
      estimate = await parseDoubaoIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(estimate.eventsAggregated, 0);
    assert.equal(cursors.doubaoUsage.authority["conv-later"], undefined);
    assert.equal(cursors.doubao.files[trajLater], undefined);
    assert.equal(cursors.doubaoUsage.files[logPath].skipEvents, 1);
    assert.equal(
      readRows(queuePath)
        .filter((entry) => entry.source === "doubao")
        .at(-1).input_tokens,
      380,
    );

    // Free one existing hold so the retry can admit the later conversation.
    const freedKey = "conv-hold-1";
    delete cursors.doubaoUsage.pending[freedKey];
    cursors.doubaoUsage.pendingOrder = cursors.doubaoUsage.pendingOrder.filter(
      (convKey) => convKey !== freedKey,
    );
    delete cursors.doubaoUsage.conversations[freedKey];
    cursors.doubaoUsage.conversationOrder = cursors.doubaoUsage.conversationOrder.filter(
      (convKey) => convKey !== freedKey,
    );

    await withDoubaoClock(now2, async () => {
      await parseDoubaoUsageIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
      await parseDoubaoIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      });
    });
    assert.equal(cursors.doubaoUsage.authority["conv-later"], "exact");
    assert.equal(cursors.doubaoUsage.pending["conv-later"].length, 1);
    assert.equal(cursors.doubao.files[trajLater].accountedTurns, 1);

    const flushed = await withDoubaoClock(now2, () =>
      parseDoubaoUsageIncremental({
        sessionFiles,
        discoveryComplete: true,
        cursors,
        queuePath,
        env,
      }),
    );
    assert.equal(flushed.eventsAggregated, 1);
    const row = readRows(queuePath)
      .filter(
        (entry) =>
          entry.source === "doubao" && entry.hour_start === "2026-12-01T10:00:00.000Z",
      )
      .at(-1);
    assert.equal(row.input_tokens, 760);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
