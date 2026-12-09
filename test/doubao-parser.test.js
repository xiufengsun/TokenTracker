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
  parseDoubaoIncremental,
  resolveDoubaoSessionFiles,
  resolveDoubaoSystemTokens,
  resolveDoubaoWorkspaceRoot,
} = require("../src/lib/rollout");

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

function doubaoEnv(workspace, extra = {}) {
  return {
    TOKENTRACKER_DOUBAO_HOME: workspace,
    TOKENTRACKER_DOUBAO_SYSTEM_TOKENS: "1000",
    ...extra,
  };
}

test("resolveDoubaoWorkspaceRoot follows LOCALAPPDATA and the env override", () => {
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
  try {
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    await parseDoubaoIncremental({ sessionFiles: [filePath], cursors, queuePath, env });

    appendTrajectory(filePath, [
      { role: "user", content: "again" },
      { role: "assistant", content: "ok" },
    ]);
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
    assert.equal(resolveDoubaoSystemTokens(env), 8000 + entry);
    assert.equal(
      resolveDoubaoSystemTokens({ ...env, TOKENTRACKER_DOUBAO_SKILL_CATALOG: "0" }),
      8000,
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
    assert.equal(row.input_tokens, 8000 + entry + 7);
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
  try {
    const filePath = writeTrajectory(workspace, "conv-1", "agent-a", [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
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