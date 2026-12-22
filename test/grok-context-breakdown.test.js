"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  computeGrokContextBreakdown,
  mapGrokToolName,
  readUsageTotals,
} = require("../src/lib/grok-context-breakdown");

test("mapGrokToolName normalizes Grok Build tool ids to Claude-like names", () => {
  assert.equal(mapGrokToolName("read_file"), "Read");
  assert.equal(mapGrokToolName("search_replace"), "Edit");
  assert.equal(mapGrokToolName("run_terminal_command"), "Bash");
  assert.equal(mapGrokToolName("grep"), "Grep");
});

test("readUsageTotals splits cache-inclusive inputTokens", () => {
  const totals = readUsageTotals({
    inputTokens: 1000,
    outputTokens: 50,
    totalTokens: 1050,
    cachedReadTokens: 400,
    cacheCreationTokens: 100,
    reasoningTokens: 20,
  });
  assert.equal(totals.input_tokens, 500);
  assert.equal(totals.cached_input_tokens, 400);
  assert.equal(totals.cache_creation_input_tokens, 100);
  assert.equal(totals.output_tokens, 30);
  assert.equal(totals.reasoning_output_tokens, 20);
  assert.equal(totals.total_tokens, 1050);
});

function writeSession(root, sessionId, lines) {
  const encoded = encodeURIComponent("/tmp/project");
  const dir = path.join(root, "sessions", encoded, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "updates.jsonl"), `${lines.join("\n")}\n`);
  return dir;
}

function writeAgentHost(root, id, createdAt, turns) {
  const dir = path.join(root, "agent-host", "sessions", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({
    createdAtMs: Date.parse(createdAt), title: "PRIVATE-SESSION-TITLE", workspacePaths: ["/private/path"],
  }));
  fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify({
    session: { totalTokens: 9999999 }, turns,
  }));
  return dir;
}

test("2.x context uses owned model deltas and local turn dates without inventing text or tool calls", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-context-host-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const endedAt = "2026-12-21T16:01:00Z";
  const shared = {
    turnId: "usage:shared", turnNumber: 3, endedAt,
    modelUsage: {
      "grok-4.7": { inputTokens: 100, cachedReadTokens: 40, cacheCreationTokens: 5, outputTokens: 20, reasoningTokens: 8 },
      "another-model": { inputTokens: 20, outputTokens: 6, reasoningTokens: 2 },
    },
  };
  writeAgentHost(root, "z-original", "2026-12-21T15:00:00Z", [
    { turnId: "inherited", endedAt: "2026-12-21T14:00:00Z", inputTokens: 9000 },
    { turnId: "prior-day", endedAt: "2026-12-21T15:59:59Z", inputTokens: 33 },
    { turnId: "shared", endedAt, inputTokens: 0 },
    shared,
    { turnId: "different", turnNumber: 3, endedAt, inputTokens: 7 },
  ]);
  writeAgentHost(root, "a-fork", "2026-12-21T15:30:00Z", [
    { ...shared, turnId: "shared" },
  ]);
  const opts = { env: { GROK_HOME: root }, from: "2026-12-22", to: "2026-12-22" };
  const local = await computeGrokContextBreakdown({ ...opts, timeZoneContext: { timeZone: "Asia/Shanghai" } });
  assert.equal(local.session_count, 1);
  assert.equal(local.message_count, 2);
  assert.deepEqual(local.totals, {
    input_tokens: 82, cached_input_tokens: 40, cache_creation_input_tokens: 5,
    output_tokens: 16, reasoning_output_tokens: 10, total_tokens: 153,
  });
  assert.equal(local.message_breakdown.categories.reduce((sum, row) => sum + row.totals.total_tokens, 0), 153);
  assert.deepEqual(local.tool_calls_breakdown.tools, []);
  assert.deepEqual(local.tool_calls_breakdown.categories, []);
  assert.deepEqual(local.exec_command_breakdown.by_type, []);
  assert.equal(local.tool_calls_breakdown.total_calls, null);
  assert.equal(local.tool_calls_breakdown.unattributed_tokens, 143);
  assert.equal(local.skills_breakdown.total_calls, null);
  assert.doesNotMatch(JSON.stringify(local), /PRIVATE-SESSION-TITLE|private\/path|shared|z-original/);
  assert.equal((await computeGrokContextBreakdown(opts)).totals.total_tokens, 0);
  const offset = await computeGrokContextBreakdown({ ...opts, timeZoneContext: { offsetMinutes: 480 } });
  assert.deepEqual(offset.totals, local.totals);
  assert.equal((await computeGrokContextBreakdown({ env: opts.env })).totals.total_tokens, 186);
});

test("Grok context invalidates rewritten 2.x usage and metadata without losing 1.x attribution", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-context-migration-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = "migrated";
  const at = "2026-12-21T23:59:59Z";
  const update = (sessionUpdate, fields) => JSON.stringify({
    params: { sessionId: id, update: { sessionUpdate, ...fields }, _meta: { agentTimestampMs: Date.parse(at), promptId: "p" } },
  });
  writeSession(root, id, [
    update("tool_call", { title: "read_file" }),
    update("turn_completed", { usage: { turnId: "carried", inputTokens: 100 } }),
  ]);
  const turns = [
    { turnId: "carried", endedAt: "2026-12-22T00:00:01Z", inputTokens: 100 },
    { turnId: "new", endedAt: "2026-12-22T00:00:03Z", inputTokens: 20 },
  ];
  const dir = writeAgentHost(root, id, "2026-12-21T23:50:00Z", turns);
  const opts = { env: { TOKENTRACKER_GROK_HOME: root } };
  const original = await computeGrokContextBreakdown(opts);
  assert.equal(original.session_count, 1);
  assert.equal(original.message_count, 2);
  assert.equal(original.totals.total_tokens, 120);
  assert.equal(original.tool_calls_breakdown.tools_total, 100);
  assert.equal(original.tool_calls_breakdown.tools[0].name, "Read");
  assert.equal(original.tool_calls_breakdown.unattributed_tokens, 20);
  assert.equal(await computeGrokContextBreakdown(opts), original);
  assert.equal((await computeGrokContextBreakdown({ ...opts, from: "2026-12-22" })).totals.total_tokens, 20);
  turns[1].inputTokens = 30;
  const usagePath = path.join(dir, "usage.json");
  fs.writeFileSync(usagePath, JSON.stringify({ turns }));
  assert.equal((await computeGrokContextBreakdown(opts)).totals.total_tokens, 130);
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ createdAtMs: Date.parse("2026-12-22T00:00:04Z") }));
  assert.equal((await computeGrokContextBreakdown(opts)).totals.total_tokens, 100);
});

test("computeGrokContextBreakdown attributes turn usage to tools like Codex", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-ctx-"));
  const sid = "019f-grok-ctx-1";
  const ts = Date.parse("2026-07-18T10:05:00.000Z");
  const lines = [
    JSON.stringify({
      timestamp: 1784357100,
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c1",
          title: "read_file",
          rawInput: { target_file: "a.ts" },
          _meta: { "x.ai/tool": { name: "read_file", kind: "read" } },
        },
        _meta: {
          promptId: "p1",
          turnStartMs: ts,
          agentTimestampMs: ts,
          updateType: "ToolCall",
        },
      },
    }),
    JSON.stringify({
      timestamp: 1784357101,
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c2",
          title: "run_terminal_command",
          rawInput: { command: "npm test" },
          _meta: { "x.ai/tool": { name: "run_terminal_command", kind: "execute" } },
        },
        _meta: {
          promptId: "p1",
          turnStartMs: ts,
          agentTimestampMs: ts + 1000,
          updateType: "ToolCall",
        },
      },
    }),
    JSON.stringify({
      timestamp: 1784357110,
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "p1",
          stop_reason: "end_turn",
          usage: {
            inputTokens: 1000,
            outputTokens: 100,
            totalTokens: 1100,
            cachedReadTokens: 200,
            cacheCreationTokens: 50,
            reasoningTokens: 40,
            modelUsage: {
              "grok-4.5-build": {
                inputTokens: 1000,
                outputTokens: 100,
                totalTokens: 1100,
                cachedReadTokens: 200,
                cacheCreationTokens: 50,
                reasoningTokens: 40,
              },
            },
          },
        },
        _meta: {
          promptId: "p1",
          turnStartMs: ts,
          agentTimestampMs: ts + 10_000,
          totalTokens: 12_000,
        },
      },
    }),
  ];
  writeSession(root, sid, lines);

  const result = await computeGrokContextBreakdown({
    from: "2026-07-18",
    to: "2026-07-18",
    env: { GROK_HOME: root, TOKENTRACKER_GROK_HOME: root },
  });

  assert.equal(result.source, "grok");
  assert.equal(result.scope, "supported");
  assert.equal(result.totals.total_tokens, 1100);
  assert.equal(result.totals.input_tokens, 750);
  assert.equal(result.totals.cached_input_tokens, 200);
  assert.equal(result.totals.cache_creation_input_tokens, 50);
  assert.equal(result.totals.output_tokens, 60);
  assert.equal(result.totals.reasoning_output_tokens, 40);
  assert.equal(result.session_count, 1);
  assert.equal(result.message_count, 1);

  const tools = result.tool_calls_breakdown.tools;
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["Bash", "Read"]);
  for (const t of tools) {
    assert.equal(Math.round(t.totals.total_tokens), 550);
  }

  assert.ok(result.tool_calls_breakdown.categories.length > 0);
  assert.ok(Array.isArray(result.exec_command_breakdown.by_type));
  const messages = new Map(result.message_breakdown.categories.map((row) => [row.key, row]));
  assert.equal(messages.get("conversation_history").totals.cache_creation_input_tokens, 50);
  assert.equal(messages.get("assistant_response").totals.output_tokens, 60);
  assert.equal(messages.get("reasoning").totals.reasoning_output_tokens, 40);
  assert.equal(
    result.message_breakdown.categories.reduce((sum, row) => sum + row.totals.total_tokens, 0),
    result.totals.total_tokens,
  );
});

test("computeGrokContextBreakdown returns empty supported payload without sessions", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-ctx-empty-"));
  fs.mkdirSync(path.join(root, "sessions"), { recursive: true });
  const result = await computeGrokContextBreakdown({
    env: { GROK_HOME: root, TOKENTRACKER_GROK_HOME: root },
  });
  assert.equal(result.scope, "supported");
  assert.equal(result.totals.total_tokens, 0);
  assert.equal(result.session_count, 0);
});

test("computeGrokContextBreakdown reads a bare UTC offset as positive east of UTC", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-ctx-offset-"));
  const sid = "019f-grok-ctx-offset";
  const turn = (promptId, at, totalTokens) => JSON.stringify({
    timestamp: Date.parse(at) / 1000,
    method: "session/update",
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: "turn_completed",
        prompt_id: promptId,
        usage: { inputTokens: totalTokens, outputTokens: 0, totalTokens },
      },
      _meta: { promptId, agentTimestampMs: Date.parse(at) },
    },
  });
  writeSession(root, sid, [
    turn("p1", "2026-07-18T02:00:00.000Z", 100),
    turn("p2", "2026-07-18T20:00:00.000Z", 1000),
  ]);
  const totalFor = async (day, offsetMinutes) => (await computeGrokContextBreakdown({
    from: day,
    to: day,
    env: { GROK_HOME: root, TOKENTRACKER_GROK_HOME: root },
    timeZoneContext: { timeZone: null, offsetMinutes },
  })).totals.total_tokens;
  assert.equal(await totalFor("2026-07-18", 480), 100);
  assert.equal(await totalFor("2026-07-19", 480), 1000);
  assert.equal(await totalFor("2026-07-17", -420), 100);
  assert.equal(await totalFor("2026-07-18", -420), 1000);
});

test("computeGrokContextBreakdown reuses result cache on identical range", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-cache-"));
  const sid = "019f-grok-cache-1";
  const ts = Date.parse("2026-07-18T10:05:00.000Z");
  writeSession(root, sid, [
    JSON.stringify({
      timestamp: 1784357110,
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "p1",
          stop_reason: "end_turn",
          usage: {
            inputTokens: 500,
            outputTokens: 50,
            totalTokens: 550,
            cachedReadTokens: 100,
            reasoningTokens: 10,
          },
        },
        _meta: {
          promptId: "p1",
          turnStartMs: ts,
          agentTimestampMs: ts + 1000,
          updateType: "TurnCompleted",
        },
      },
    }),
  ]);

  const env = { GROK_HOME: root, HOME: root };
  const a = await computeGrokContextBreakdown({
    from: "2026-07-18",
    to: "2026-07-18",
    env,
  });
  const b = await computeGrokContextBreakdown({
    from: "2026-07-18",
    to: "2026-07-18",
    env,
  });
  assert.equal(a.totals.total_tokens, 550);
  assert.equal(b.totals.total_tokens, 550);
  assert.equal(a.session_count, b.session_count);
  // Same object from result cache (not a deep clone).
  assert.equal(a, b);
});

test("computeGrokContextBreakdown coalesces concurrent in-flight scans", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-inflight-"));
  const sid = "019f-grok-inflight-1";
  const ts = Date.parse("2026-07-19T10:05:00.000Z");
  writeSession(root, sid, [
    JSON.stringify({
      timestamp: 1784443510,
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "p1",
          stop_reason: "end_turn",
          usage: {
            inputTokens: 200,
            outputTokens: 20,
            totalTokens: 220,
            cachedReadTokens: 0,
            reasoningTokens: 0,
          },
        },
        _meta: {
          promptId: "p1",
          turnStartMs: ts,
          agentTimestampMs: ts + 500,
          updateType: "TurnCompleted",
        },
      },
    }),
  ]);

  const env = { GROK_HOME: root, HOME: root };
  const opts = { from: "2026-07-19", to: "2026-07-19", env };
  const [a, b] = await Promise.all([
    computeGrokContextBreakdown(opts),
    computeGrokContextBreakdown(opts),
  ]);
  assert.equal(a.totals.total_tokens, 220);
  assert.equal(b.totals.total_tokens, 220);
  assert.equal(a, b);
});

test("file parse cache invalidates when updates.jsonl size/mtime change", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-filecache-"));
  const sid = "019f-grok-filecache-1";
  const ts = Date.parse("2026-07-20T10:05:00.000Z");
  const line = (total) =>
    JSON.stringify({
      timestamp: 1784529910,
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "p1",
          stop_reason: "end_turn",
          usage: {
            inputTokens: total,
            outputTokens: 0,
            totalTokens: total,
            cachedReadTokens: 0,
            reasoningTokens: 0,
          },
        },
        _meta: {
          promptId: "p1",
          turnStartMs: ts,
          agentTimestampMs: ts + 500,
          updateType: "TurnCompleted",
        },
      },
    });

  writeSession(root, sid, [line(100)]);
  const env = { GROK_HOME: root, HOME: root };
  const first = await computeGrokContextBreakdown({
    from: "2026-07-20",
    to: "2026-07-20",
    env,
  });
  assert.equal(first.totals.total_tokens, 100);

  // Append a second turn so size+mtime change → file cache miss, new totals.
  const updatesPath = path.join(
    root,
    "sessions",
    encodeURIComponent("/tmp/project"),
    sid,
    "updates.jsonl",
  );
  fs.appendFileSync(updatesPath, `${line(50)}\n`);
  // Ensure mtime advances on coarse FS clocks.
  const st = fs.statSync(updatesPath);
  fs.utimesSync(updatesPath, st.atime, new Date(st.mtimeMs + 2000));

  const second = await computeGrokContextBreakdown({
    from: "2026-07-20",
    to: "2026-07-20",
    env,
  });
  assert.equal(second.totals.total_tokens, 150);
});
