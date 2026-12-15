"use strict";

const assert = require("node:assert/strict");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { afterEach, it } = require("node:test");

const { listGeminiSessionFiles, parseGeminiIncremental } = require("../src/lib/rollout");

const sandboxes = [];

async function makeSandbox() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "tt-gemini-jsonl-"));
  sandboxes.push(dir);
  return dir;
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    await fsp.rm(sandboxes.pop(), { recursive: true, force: true }).catch(() => {});
  }
});

it("listGeminiSessionFiles discovers both .json and .jsonl session logs", async () => {
  const tmpDir = await makeSandbox();
  const chatsDir = path.join(tmpDir, "proj-a", "chats");
  await fsp.mkdir(chatsDir, { recursive: true });
  const jsonFile = path.join(chatsDir, "session-2026-11-01.json");
  const jsonlFile = path.join(chatsDir, "session-2026-11-28T15-36-b8dc7152.jsonl");
  const ignored = path.join(chatsDir, "notes.jsonl");
  await fsp.writeFile(jsonFile, "{}", "utf8");
  await fsp.writeFile(jsonlFile, "", "utf8");
  await fsp.writeFile(ignored, "", "utf8");

  const files = await listGeminiSessionFiles(tmpDir);
  assert.deepEqual(files, [jsonFile, jsonlFile].sort((a, b) => a.localeCompare(b)));
});

it("parseGeminiIncremental parses Gemini CLI .jsonl logs with $set, delayed tokens, and repeated pushMessage snapshots", async () => {
  const root = await makeSandbox();
  const chatsDir = path.join(root, "tmp", "proj", "chats");
  await fsp.mkdir(chatsDir, { recursive: true });
  const sessionPath = path.join(chatsDir, "session-2026-11-28T15-36-b8dc7152.jsonl");

  const ts1 = "2026-11-28T15:36:44.159Z";
  const ts2 = "2026-11-28T15:37:10.000Z";
  const lines = [
    JSON.stringify({ sessionId: "b8dc7152", projectHash: "abc", startTime: ts1, lastUpdated: ts1, kind: "main" }),
    JSON.stringify({ id: "u1", timestamp: ts1, type: "user", content: [{ text: "hello" }] }),
    JSON.stringify({ id: "g1", timestamp: ts1, type: "gemini", content: "", model: "gemini-3-pro" }),
    JSON.stringify({
      id: "g1",
      timestamp: ts1,
      type: "gemini",
      content: "hi",
      model: "gemini-3-pro",
      tokens: { input: 100, output: 20, cached: 10, thoughts: 5, tool: 0, total: 135 },
    }),
    // Gemini CLI recordToolCalls re-pushes the same message object with identical tokens.
    JSON.stringify({
      id: "g1",
      timestamp: ts1,
      type: "gemini",
      content: "hi",
      model: "gemini-3-pro",
      toolCalls: [{ name: "read_file" }],
      tokens: { input: 100, output: 20, cached: 10, thoughts: 5, tool: 0, total: 135 },
    }),
    JSON.stringify({ $set: { lastUpdated: ts1 } }),
  ];
  await fsp.writeFile(sessionPath, lines.join("\n") + "\n", "utf8");

  const queuePath = path.join(root, "queue.jsonl");
  const cursors = { version: 1, files: {}, updatedAt: null };

  const first = await parseGeminiIncremental({
    sessionFiles: [sessionPath],
    cursors,
    queuePath,
    source: "gemini",
  });
  assert.equal(first.eventsAggregated, 1);

  const readLatestTotal = async () => {
    const rows = (await fsp.readFile(queuePath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    const latest = new Map();
    for (const row of rows) latest.set(`${row.source}|${row.model}|${row.hour_start}`, row);
    return [...latest.values()].reduce((s, r) => s + r.total_tokens, 0);
  };
  assert.equal(await readLatestTotal(), 135);

  // Appending another $set and a duplicate toolCalls push must be a no-op.
  await fsp.appendFile(
    sessionPath,
    [
      JSON.stringify({
        id: "g1",
        timestamp: ts1,
        type: "gemini",
        content: "hi",
        model: "gemini-3-pro",
        toolCalls: [{ name: "read_file" }, { name: "grep" }],
        tokens: { input: 100, output: 20, cached: 10, thoughts: 5, tool: 0, total: 135 },
      }),
      JSON.stringify({ $set: { lastUpdated: ts2 } }),
    ].join("\n") + "\n",
    "utf8",
  );

  const second = await parseGeminiIncremental({
    sessionFiles: [sessionPath],
    cursors,
    queuePath,
    source: "gemini",
  });
  assert.equal(second.eventsAggregated, 0);
  assert.equal(await readLatestTotal(), 135);

  // A genuinely new turn adds only its incremental delta.
  await fsp.appendFile(
    sessionPath,
    JSON.stringify({
      id: "g2",
      timestamp: ts2,
      type: "gemini",
      content: "done",
      model: "gemini-3-pro",
      tokens: { input: 150, output: 40, cached: 20, thoughts: 5, tool: 0, total: 215 },
    }) + "\n",
    "utf8",
  );
  const third = await parseGeminiIncremental({
    sessionFiles: [sessionPath],
    cursors,
    queuePath,
    source: "gemini",
  });
  assert.equal(third.eventsAggregated, 1);
  assert.equal(await readLatestTotal(), 215);
});
