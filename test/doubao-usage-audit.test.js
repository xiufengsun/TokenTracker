const assert = require("node:assert/strict");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  dedupEvents,
  summarizeConversations,
  printReport,
  auditStores,
} = require("../scripts/doubao-usage-audit.cjs");
const { resolveDoubaoIdbStoreDiscovery } = require("../src/lib/doubao-idb");

function call(overrides = {}) {
  return {
    sessionId: "sid-1",
    messageId: "mid-1",
    conversationId: "38453224660465154",
    round: 2,
    createTimeMs: 1764578700000,
    agentName: "Agent-GeneralTask",
    modelId: null,
    usage: { systemPrompt: 100, messages: 200, skills: 10, tools: 300 },
    source: "chrome_doubao-launcher",
    total: 610,
    ...overrides,
  };
}

test("dedupEvents collapses one figure replayed on the same message", () => {
  const events = [call(), call(), call({ messageId: "mid-2" })];
  assert.equal(dedupEvents(events).length, 2);
});

test("dedupEvents keeps every distinct figure on the same message", () => {
  const events = [
    call({ usage: { systemPrompt: 100, messages: 200, skills: 10, tools: 300 } }),
    call({ usage: { systemPrompt: 100, messages: 250, skills: 10, tools: 300 } }),
  ];
  assert.equal(dedupEvents(events).length, 2);
});

test("summarizeConversations groups calls and sums input per conversation", () => {
  const conversations = summarizeConversations([
    call(),
    call({ messageId: "mid-2", round: 3, createTimeMs: 1764578800000 }),
    call({ conversationId: null, sessionId: "sid-9", round: null, createTimeMs: null }),
  ]);
  assert.equal(conversations.length, 2);
  const main = conversations.find((c) => c.conversationId === "38453224660465154");
  assert.equal(main.calls, 2);
  assert.equal(main.rounds, 2);
  assert.equal(main.inputTokens, 1220);
  assert.equal(main.firstMs, 1764578700000);
  assert.equal(main.lastMs, 1764578800000);
  const fallback = conversations.find((c) => c.conversationId === "sid:sid-9");
  assert.equal(fallback.calls, 1);
  assert.equal(fallback.rounds, 0);
  assert.equal(fallback.firstMs, null);
});

// ── End-to-end through the real leveldb decode chain ──
// Minimal builders matching src/lib/doubao-idb.js expectations; the fuller
// versions (snappy wrapper, im-sdk journal, SSTables) live in
// test/doubao-parser.test.js.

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

function usageJson(sp, ms, sk, tl) {
  return JSON.stringify({ system_prompt: sp, messages: ms, skills: sk, tools: tl, total_window_size: 256000 });
}

// A redux state value holding one usage message, padded past the 200-byte
// minimum the harvester applies to leveldb values.
function usageStateValue({ sessionId, messageId, conversationId, createTimeMs, round, usage }) {
  const root = v8Obj([
    [
      "state",
      v8Obj([
        [
          "mainTaskDataMap",
          v8Obj([
            [
              sessionId,
              v8Obj([
                [
                  "receivedMessages",
                  v8Obj([
                    [
                      messageId,
                      v8Obj([
                        ["conversationId", v8Str(conversationId)],
                        [
                          "extra",
                          v8Obj([
                            ["create_time", v8Double(createTimeMs)],
                            [
                              "ext",
                              v8Obj([
                                ["context_window_usage", v8Str(usage)],
                                ["user_question_round", v8Str(String(round))],
                              ]),
                            ],
                          ]),
                        ],
                      ]),
                    ],
                  ]),
                ],
              ]),
            ],
          ]),
        ],
      ]),
    ],
    ["pad", v8Str("x".repeat(400))],
  ]);
  return Buffer.concat([varint(1), Buffer.from([0xff]), varint(21), Buffer.from([0xff]), varint(15), root]);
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

// One full WAL record: crc(4, unchecked) + len(2) + type(1).
function walRecord(payload) {
  const header = Buffer.alloc(7);
  header.writeUInt16LE(payload.length, 4);
  header[6] = 1;
  return Buffer.concat([header, payload]);
}

function makeStoreDir(root, storeName) {
  const storeDir = path.join(root, storeName);
  fs.mkdirSync(storeDir, { recursive: true });
  return storeDir;
}

test("auditStores decodes a store write-ahead log end to end", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doubao-audit-"));
  try {
    const storeDir = makeStoreDir(root, "chrome_doubao-launcher_0.indexeddb.leveldb");
    fs.writeFileSync(
      path.join(storeDir, "000003.log"),
      walRecord(
        writeBatch([
          usageStateValue({
            sessionId: "sid-1",
            messageId: "mid-1",
            conversationId: "38453224660465154",
            createTimeMs: 1764578700000,
            round: 2,
            usage: usageJson(100, 200, 10, 300),
          }),
        ]),
      ),
    );
    const report = auditStores([storeDir]);
    assert.equal(report.calls.length, 1);
    assert.equal(report.calls[0].source, "chrome_doubao-launcher");
    assert.equal(report.calls[0].conversationId, "38453224660465154");
    assert.equal(report.calls[0].round, 2);
    assert.equal(report.calls[0].total, 610);
    assert.equal(report.conversations.length, 1);
    assert.equal(report.conversations[0].inputTokens, 610);
    assert.equal(report.conversations[0].rounds, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auditStores dedups the same call journaled by two stores", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doubao-audit-"));
  try {
    const value = usageStateValue({
      sessionId: "sid-1",
      messageId: "mid-1",
      conversationId: "38453224660465154",
      createTimeMs: 1764578700000,
      round: 1,
      usage: usageJson(100, 200, 10, 300),
    });
    const record = walRecord(writeBatch([value]));
    const launcher = makeStoreDir(root, "chrome_doubao-launcher_0.indexeddb.leveldb");
    const cot = makeStoreDir(root, "chrome_doubao-general-agent-cot_0.indexeddb.leveldb");
    fs.writeFileSync(path.join(launcher, "000003.log"), record);
    fs.writeFileSync(path.join(cot, "000003.log"), record);
    const report = auditStores([launcher, cot]);
    assert.equal(report.calls.length, 1);
    assert.equal(report.conversations[0].inputTokens, 610);
    // The dedup bills the call once; the first store that journaled it wins.
    assert.equal(report.calls[0].source, "chrome_doubao-launcher");
    assert.deepEqual(report.conversations[0].sources, ["chrome_doubao-launcher"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auditStores reports an unreadable store instead of an empty audit", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doubao-audit-errors-"));
  try {
    const missing = path.join(root, "chrome_doubao-launcher_0.indexeddb.leveldb");
    const report = auditStores([missing]);
    assert.equal(report.calls.length, 0);
    assert.equal(report.errors.length, 1);
    assert.equal(report.errors[0].scope, "store");
    assert.equal(report.errors[0].code, "ENOENT");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auditStores keeps partial results while reporting other store errors", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doubao-audit-partial-"));
  try {
    const goodDir = makeStoreDir(root, "chrome_doubao-launcher_0.indexeddb.leveldb");
    fs.writeFileSync(
      path.join(goodDir, "000003.log"),
      walRecord(
        writeBatch([
          usageStateValue({
            sessionId: "sid-1",
            messageId: "mid-1",
            conversationId: "conv-partial-audit",
            createTimeMs: 1764578700000,
            round: 1,
            usage: usageJson(100, 200, 10, 300),
          }),
        ]),
      ),
    );
    const brokenDir = path.join(root, "chrome_doubao-launcher_broken.indexeddb.leveldb");
    fs.writeFileSync(brokenDir, "not a directory", "utf8");
    const report = auditStores([goodDir, brokenDir]);
    assert.equal(report.calls.length, 1);
    assert.equal(report.calls[0].conversationId, "conv-partial-audit");
    assert.equal(report.errors.length, 1);
    assert.equal(report.errors[0].scope, "store");
    assert.equal(report.errors[0].storeDir, brokenDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("printReport separates an incomplete audit from a successful empty read", () => {
  const logs = [];
  const errors = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => logs.push(args.join(" "));
  console.error = (...args) => errors.push(args.join(" "));
  try {
    printReport({
      calls: [],
      conversations: [],
      errors: [{ scope: "file", path: "x.log", code: "EACCES", message: "denied" }],
    });
    assert.equal(logs.length, 0);
    assert.ok(errors.some((line) => line.includes("incomplete")));
    logs.length = 0;
    errors.length = 0;
    printReport({ calls: [], conversations: [], errors: [] });
    assert.deepEqual(logs, ["No persisted context_window_usage records found."]);
    assert.equal(errors.length, 0);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

test("resolveDoubaoIdbStoreDiscovery reports non-absence errors and ignores missing stores", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doubao-audit-discovery-"));
  try {
    const broken = path.join(root, "chrome_doubao-launcher_0.indexeddb.leveldb");
    fs.writeFileSync(broken, "not a directory", "utf8");
    const found = resolveDoubaoIdbStoreDiscovery({ TOKENTRACKER_DOUBAO_INDEXEDDB: root });
    assert.deepEqual(found.dirs, []);
    assert.equal(found.errors.length, 1);
    assert.equal(found.errors[0].scope, "discovery");
    assert.equal(found.errors[0].path, broken);
    assert.equal(found.errors[0].code, "ENOTDIR");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the audit CLI reports store discovery errors and honors --store filtering", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "doubao-audit-cli-"));
  const script = path.resolve(__dirname, "../scripts/doubao-usage-audit.cjs");
  try {
    const broken = path.join(root, "chrome_doubao-launcher_0.indexeddb.leveldb");
    fs.writeFileSync(broken, "not a directory", "utf8");
    makeStoreDir(root, "chrome_doubao-chat_0.indexeddb.leveldb");

    const all = spawnSync(process.execPath, [script, "--json", `--dir=${root}`], {
      encoding: "utf8",
    });
    assert.equal(all.status, 1);
    const allReport = JSON.parse(all.stdout);
    assert.equal(allReport.errors.length, 1);
    assert.equal(allReport.errors[0].scope, "discovery");
    assert.equal(allReport.errors[0].code, "ENOTDIR");
    assert.equal(allReport.errors[0].source, "chrome_doubao-launcher");
    assert.equal(allReport.errors[0].storeDir, broken);

    const filtered = spawnSync(
      process.execPath,
      [script, "--json", `--dir=${root}`, "--store=chat"],
      { encoding: "utf8" },
    );
    assert.equal(filtered.status, 0);
    const filteredReport = JSON.parse(filtered.stdout);
    assert.equal(filteredReport.errors.length, 0);
    assert.equal(filteredReport.calls.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
