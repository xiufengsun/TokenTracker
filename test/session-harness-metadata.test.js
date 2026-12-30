"use strict";

// Observed metadata for CodeBuddy, WorkBuddy/WorkBuddy AI and pi-derived tools
// (free-pi, DeepAI Code, Prime Agent): agent-authored title, user turns and
// observed activity span are added only when the local format records them.
// Request latency / speed stays unavailable (never fabricated), and missing
// metadata stays null/absent instead of being coerced to 0.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { buildSessionAnalytics } = require("../src/lib/session-analytics");

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);
const SECRET = "SECRET_FIXTURE_BODY_NEVER_RETAINED";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-harness-metadata-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`, "utf8");
  return filePath;
}

function cbUser(id, sessionId, at) {
  return {
    type: "message",
    role: "user",
    uuid: id,
    id,
    sessionId,
    cwd: "/repo/cb",
    timestamp: at,
    message: { role: "user", content: SECRET },
  };
}

function cbAssistant({ uuid, sessionId, at, messageId, model = "hy3-preview-agent", prompt, completion, cached = 0, reasoning = 0, cwd = "/repo/cb" }) {
  return {
    type: "message",
    role: "assistant",
    uuid,
    id: uuid,
    timestamp: at,
    sessionId,
    cwd,
    providerData: {
      model,
      messageId,
      rawUsage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: cached },
        completion_tokens_details: { reasoning_tokens: reasoning },
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
    message: { usage: { input_tokens: prompt, output_tokens: completion } },
  };
}

function wbAssistant({ id, sessionId, at, messageId, model = "deepseek-v4.1-flash", prompt, completion, cached = 0, reasoning = 0 }) {
  return {
    type: "function_call",
    id,
    timestamp: at,
    sessionId,
    cwd: "/repo/wb",
    providerData: {
      model,
      messageId,
      rawUsage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        prompt_tokens_details: { cached_tokens: cached },
        completion_tokens_details: { reasoning_tokens: reasoning },
      },
    },
  };
}

const rowFor = (rows, source, id) => rows.find((row) => row.source === source && row.session_id === id);

test("CodeBuddy title, user turns and activity span come from its own transcript", async (t) => {
  const home = fixture(t);
  // Filename differs from sessionId and the first line is a topic without an
  // id: identity must come from the first real sessionId record.
  writeJsonl(path.join(home, ".codebuddy", "projects", "-repo-cb", "random-name.jsonl"), [
    { type: "topic", topic: "Early title", timestamp: T0 },
    cbUser("u1", "cb-sess", T0),
    { type: "topic", topic: "Latest CodeBuddy title", timestamp: T0 + 1000 },
    cbAssistant({ uuid: "a1", sessionId: "cb-sess", at: T0 + 2000, messageId: "resp-1", prompt: 1000, completion: 100, cached: 200, reasoning: 10 }),
    // Replayed user record (same id) must not count as another turn.
    cbUser("u1", "cb-sess", T0),
    cbUser("u2", "cb-sess", T0 + 10 * 60_000),
    // 35 minutes after the previous event: beyond the 30-minute active gap.
    cbAssistant({ uuid: "a2", sessionId: "cb-sess", at: T0 + 45 * 60_000, messageId: "resp-2", prompt: 100, completion: 10 }),
    "not-json",
  ]);
  writeJsonl(path.join(home, ".codebuddy", "projects", "-repo-cb", "no-title.jsonl"), [
    cbUser("n1", "cb-no-title", T0),
    cbAssistant({ uuid: "na1", sessionId: "cb-no-title", at: T0 + 1000, messageId: "resp-n", prompt: 20, completion: 5 }),
  ]);

  const rows = await buildSessionAnalytics({ home, force: true });
  const row = rowFor(rows, "codebuddy", "cb-sess");
  assert.ok(row, "session id should be read from the transcript, not the filename");
  assert.equal(rows.some((item) => item.source === "codebuddy" && item.session_id === "random-name"), false);
  assert.equal(row.title, "Latest CodeBuddy title");
  assert.equal(row.turns, 2);
  assert.equal(row.active_ms, 600_000);
  assert.equal(row.duration_ms, 600_000);
  // resp-1: 800 input + 200 cached + 90 output + 10 reasoning = 1100; resp-2 = 110.
  assert.equal(row.total_tokens, 1210);
  assert.equal(row.performance.estimated_tokens_per_second, null);
  assert.equal(row.performance.first_response_ms, null);
  assert.equal(JSON.stringify(row).includes(SECRET), false);

  const noTitle = rowFor(rows, "codebuddy", "cb-no-title");
  assert.ok(noTitle);
  assert.equal(noTitle.title, null, "a missing topic must stay unknown, not use the prompt");
  assert.equal(noTitle.turns, 1);
  assert.equal(noTitle.active_ms, 1000);
  assert.equal(noTitle.total_tokens, 25);
});

test("WorkBuddy detailed rows expose title/turns/activity while snapshots stay unknown", async (t) => {
  const home = fixture(t);
  writeJsonl(path.join(home, ".workbuddy", "projects", "-repo-wb", "wb-sess.jsonl"), [
    { type: "topic", topic: "Old WorkBuddy title", timestamp: T0 },
    { type: "message", role: "user", id: "wu1", timestamp: T0, sessionId: "wb-sess", cwd: "/repo/wb", message: { role: "user", content: SECRET } },
    { type: "topic", topic: "Latest WorkBuddy title", timestamp: T0 + 500 },
    wbAssistant({ id: "wa1", sessionId: "wb-sess", at: T0 + 2000, messageId: "wresp-1", prompt: 400, completion: 40, cached: 100, reasoning: 5 }),
    { type: "message", role: "user", id: "wu1", timestamp: T0, sessionId: "wb-sess", message: { role: "user", content: SECRET } },
    { type: "message", role: "user", id: "wu2", timestamp: T0 + 60_000, sessionId: "wb-sess", message: { role: "user", content: SECRET } },
  ]);
  // Detailed transcript plus a larger, newer trace snapshot: detailed rows win
  // and keep their metadata; the snapshot only marks detail as incomplete.
  writeJsonl(path.join(home, ".workbuddy", "projects", "-repo-wb", "wb-mix.jsonl"), [
    { type: "topic", topic: "Mixed WorkBuddy title", timestamp: T0 },
    { type: "message", role: "user", id: "mu1", timestamp: T0, sessionId: "wb-mix", cwd: "/repo/wb", message: { role: "user", content: SECRET } },
    wbAssistant({ id: "ma1", sessionId: "wb-mix", at: T0 + 1000, messageId: "mresp-1", prompt: 30, completion: 10 }),
  ]);
  writeJsonl(path.join(home, ".workbuddy", "traces", "1", "trace_wb_mix.json"), [{
    trace: {
      sessionId: "wb-mix", startedAt: T0, updatedAt: T0 + 10_000,
      modelInfo: { model: "gpt-5", totalInputTokens: 100, totalOutputTokens: 20 },
    },
  }]);
  // Snapshot-only session: trace has usage but no title/turn/activity metadata.
  writeJsonl(path.join(home, ".workbuddy", "traces", "1", "trace_wb_snap.json"), [{
    trace: {
      sessionId: "wb-snap", startedAt: T0, updatedAt: T0 + 1000,
      modelInfo: { model: "gpt-5", totalInputTokens: 100, totalOutputTokens: 20 },
    },
  }]);
  // WorkBuddy AI shares the reader and keeps its own source identity.
  writeJsonl(path.join(home, ".workbuddy-ai", "projects", "-repo-wbai", "wbai-sess.jsonl"), [
    { type: "topic", topic: "WorkBuddy AI title", timestamp: T0 },
    { type: "message", role: "user", id: "aiu1", timestamp: T0, sessionId: "wbai-sess", cwd: "/repo/wbai", message: { role: "user", content: SECRET } },
    wbAssistant({ id: "aia1", sessionId: "wbai-sess", at: T0 + 1000, messageId: "airesp-1", prompt: 200, completion: 20 }),
  ]);

  const rows = await buildSessionAnalytics({ home, force: true });
  const row = rowFor(rows, "workbuddy", "wb-sess");
  assert.ok(row);
  assert.equal(row.title, "Latest WorkBuddy title");
  assert.equal(row.turns, 2);
  assert.equal(row.active_ms, 60_000);
  assert.equal(row.total_tokens, 440);
  assert.equal(row.performance.estimated_tokens_per_second, null);
  assert.equal(row.performance.first_response_ms, null);
  assert.equal(JSON.stringify(row).includes(SECRET), false);

  const mixed = rowFor(rows, "workbuddy", "wb-mix");
  assert.ok(mixed);
  assert.equal(mixed.total_tokens, 40, "detailed round-trips stay authoritative over a larger snapshot");
  assert.equal(mixed.usage_is_incomplete, true);
  assert.equal(mixed.title, "Mixed WorkBuddy title");
  assert.equal(mixed.turns, 1);
  assert.equal(mixed.active_ms, 1000);

  const snap = rowFor(rows, "workbuddy", "wb-snap");
  assert.ok(snap);
  assert.equal(snap.total_tokens, 120);
  assert.equal(snap.usage_time_precision, "session_snapshot");
  assert.equal(snap.title == null, true, "a trace snapshot must not invent a title");
  assert.equal(snap.turns == null, true, "a trace snapshot must not invent a turn count");
  assert.equal(snap.performance.estimated_tokens_per_second, null);

  const ai = rowFor(rows, "workbuddy-ai", "wbai-sess");
  assert.ok(ai);
  assert.equal(ai.title, "WorkBuddy AI title");
  assert.equal(ai.turns, 1);
  assert.equal(ai.active_ms, 1000);
  assert.equal(ai.total_tokens, 220);
});

test("pi-derived tools expose session_info titles, main-transcript turns and activity only", async (t) => {
  const home = fixture(t);
  const piLines = (id, title, { model = "claude-sonnet-4-5", provider = "anthropic", input = 100, output = 20, totalTokens = 120, cwd = "/repo/pi-fork", end = 120_000 } = {}) => [
    { type: "session", version: 3, id, timestamp: new Date(T0).toISOString(), cwd },
    { type: "session_info", name: "Old name", timestamp: T0 + 100 },
    { type: "session_info", name: title, timestamp: T0 + 500 },
    { type: "message", id: `${id}-u1`, parentId: null, timestamp: new Date(T0 + 1000).toISOString(), message: { role: "user", content: [{ type: "text", text: SECRET }], timestamp: T0 + 1000 } },
    { type: "message", id: `${id}-a1`, parentId: `${id}-u1`, timestamp: new Date(T0 + 3000).toISOString(), message: { role: "assistant", provider, model, content: [{ type: "text", text: SECRET }], usage: { input, output, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens, cost: 0 }, timestamp: T0 + 3000 } },
    // Replayed entry id must not add a second user turn.
    { type: "message", id: `${id}-u1`, parentId: null, timestamp: new Date(T0 + 1000).toISOString(), message: { role: "user", content: [{ type: "text", text: SECRET }], timestamp: T0 + 1000 } },
    { type: "message", id: `${id}-u2`, parentId: null, timestamp: new Date(T0 + 60_000).toISOString(), message: { role: "user", content: [{ type: "text", text: SECRET }], timestamp: T0 + 60_000 } },
    { type: "message", id: `${id}-a2`, parentId: `${id}-u2`, timestamp: new Date(T0 + end).toISOString(), message: { role: "assistant", provider, model, content: [{ type: "text", text: SECRET }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 15, cost: 0 }, timestamp: T0 + end } },
  ];
  writeJsonl(path.join(home, ".free-pi", "agent", "sessions", "--repo-pi-fork--", `2026-12-01T08-00-00-000Z_free-1.jsonl`), piLines("free-1", "Free pi title"));
  writeJsonl(path.join(home, ".deepai-code", "userdata", "deepai", "pi", "deepai", "sessions", "--repo-pi-fork--", `2026-12-01T08-00-00-000Z_deep-1.jsonl`), piLines("deep-1", "DeepAI Code title", { model: "gpt-5.4", provider: "openai", input: 40, output: 10, totalTokens: 50 }));
  writeJsonl(path.join(home, ".prime", "agent", "sessions", "--repo-pi-fork--", `2026-12-01T08-00-00-000Z_prime-1.jsonl`), piLines("prime-1", "Prime Agent title", { model: "gpt-5", provider: "openai", input: 100, output: 20, totalTokens: 135 }));

  const rows = await buildSessionAnalytics({ home, force: true });
  for (const [source, id, title, expectedTokens, end] of [
    ["free-pi", "free-1", "Free pi title", 135, 120_000],
    ["deepai", "deep-1", "DeepAI Code title", 65, 120_000],
    ["prime-agent", "prime-1", "Prime Agent title", 150, 120_000],
  ]) {
    const row = rowFor(rows, source, id);
    assert.ok(row, `${source} row missing`);
    assert.equal(row.title, title);
    assert.equal(row.turns, 2);
    assert.equal(row.active_ms, end);
    assert.equal(row.total_tokens, expectedTokens);
    assert.equal(row.performance.estimated_tokens_per_second, null);
    assert.equal(row.performance.first_response_ms, null);
    assert.equal(JSON.stringify(row).includes(SECRET), false);
  }
  // Prime Agent's routed backend attribution survives the metadata pass.
  const prime = rowFor(rows, "prime-agent", "prime-1");
  assert.equal(prime.model_usage[0].backend_usage[0].source, "prime-agent-openai");
});

test("copied pi-derived transcripts dedupe turns and tokens once, and an empty name clears the title", async (t) => {
  const home = fixture(t);
  const record = [
    { type: "session", version: 3, id: "free-copy", timestamp: new Date(T0).toISOString(), cwd: "/repo/pi-fork" },
    { type: "session_info", name: "Copied title", timestamp: T0 + 100 },
    { type: "message", id: "c-u1", parentId: null, timestamp: new Date(T0 + 1000).toISOString(), message: { role: "user", content: [{ type: "text", text: SECRET }], timestamp: T0 + 1000 } },
    { type: "message", id: "c-a1", parentId: "c-u1", timestamp: new Date(T0 + 3000).toISOString(), message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", content: [{ type: "text", text: SECRET }], usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 120, cost: 0 }, timestamp: T0 + 3000 } },
  ];
  const dir = path.join(home, ".free-pi", "agent", "sessions", "--repo-pi-fork--");
  writeJsonl(path.join(dir, "2026-12-01T08-00-00-000Z_free-copy.jsonl"), record);
  writeJsonl(path.join(dir, "2026-12-01T08-00-01-000Z_free-copy.jsonl"), record);
  writeJsonl(path.join(home, ".free-pi", "agent", "sessions", "--repo-pi-fork--", "2026-12-01T09-00-00-000Z_free-clear.jsonl"), [
    { type: "session", version: 3, id: "free-clear", timestamp: new Date(T0).toISOString(), cwd: "/repo/pi-fork" },
    { type: "session_info", name: "Temporary name", timestamp: T0 + 100 },
    { type: "session_info", name: "", timestamp: T0 + 200 },
    { type: "message", id: "clear-u1", parentId: null, timestamp: new Date(T0 + 1000).toISOString(), message: { role: "user", content: [{ type: "text", text: SECRET }], timestamp: T0 + 1000 } },
    { type: "message", id: "clear-a1", parentId: "clear-u1", timestamp: new Date(T0 + 2000).toISOString(), message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-5", content: [{ type: "text", text: SECRET }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 15, cost: 0 }, timestamp: T0 + 2000 } },
  ]);

  const rows = await buildSessionAnalytics({ home, force: true });
  const copies = rows.filter((row) => row.source === "free-pi" && row.session_id === "free-copy");
  assert.equal(copies.length, 1, "copies of one session id must collapse to one row");
  assert.equal(copies[0].total_tokens, 120, "replayed entry ids must not double count");
  assert.equal(copies[0].turns, 1);
  assert.equal(copies[0].title, "Copied title");

  const cleared = rowFor(rows, "free-pi", "free-clear");
  assert.ok(cleared);
  assert.equal(cleared.title, null, "an empty session_info clears the display name");
  assert.equal(cleared.turns, 1);
});
test("snapshot-only unknown turns/activity survive the actual browser API while observed zero stays zero", async t=>{
  const home=fixture(t);
  writeJsonl(path.join(home,".workbuddy","traces","p","trace_unknown.json"),[{trace:{sessionId:"unknown",startedAt:T0,updatedAt:T0+1000,modelInfo:{model:"gpt-5",totalInputTokens:100,totalOutputTokens:20}}}]);
  writeJsonl(path.join(home,".workbuddy","projects","p","known-zero.jsonl"),[wbAssistant({id:"a1",sessionId:"known-zero",at:T0,messageId:"r0",prompt:20,completion:10})]);
  const rows=await buildSessionAnalytics({home,force:true});
  const {listSessionsForBrowser}=require("../src/lib/session-analytics");
  const view=listSessionsForBrowser(rows).sessions;
  const unknown=rowFor(view,"workbuddy","unknown"),zero=rowFor(view,"workbuddy","known-zero");
  assert.equal(unknown.turns,null);assert.equal(unknown.duration_ms,null);assert.equal(unknown.metadata_activity_observed,false);
  assert.equal(zero.turns,0);assert.equal(zero.duration_ms,0);assert.equal(zero.metadata_activity_observed,true);
});
test("idless pi user events across mirrors are unknown, repeated idless lines in one file are distinct observed turns", async t=>{
  const home=fixture(t),dir=path.join(home,".free-pi","agent","sessions","p");
  const lines=id=>[
    {type:"session",version:3,id,timestamp:new Date(T0).toISOString(),cwd:"/repo"},
    {type:"message",timestamp:new Date(T0+1000).toISOString(),message:{role:"user",timestamp:T0+1000,content:[{type:"text",text:SECRET}]}},
    {type:"message",timestamp:new Date(T0+1000).toISOString(),message:{role:"user",timestamp:T0+1000,content:[{type:"text",text:SECRET}]}},
    {type:"message",id:id+"-a",timestamp:new Date(T0+3000).toISOString(),message:{role:"assistant",provider:"anthropic",model:"claude-sonnet-4-5",usage:{input:100,output:20,cacheRead:0,cacheWrite:0,reasoning:0,totalTokens:120,cost:0},timestamp:T0+3000}}
  ];
  writeJsonl(path.join(dir,"2026-12-01T08-00-00-000Z_mirrored.jsonl"),lines("mirrored"));
  writeJsonl(path.join(dir,"2026-12-01T08-00-01-000Z_mirrored.jsonl"),lines("mirrored"));
  writeJsonl(path.join(dir,"2026-12-01T08-00-02-000Z_single.jsonl"),lines("single"));
  const rows=await buildSessionAnalytics({home,force:true});
  const {listSessionsForBrowser}=require("../src/lib/session-analytics");const view=listSessionsForBrowser(rows).sessions;
  const mirror=rowFor(view,"free-pi","mirrored"),single=rowFor(view,"free-pi","single");
  assert.equal(mirror.total_tokens,120);assert.equal(mirror.turns,null);assert.equal(single.total_tokens,120);assert.equal(single.turns,2);assert.equal(JSON.stringify(view).includes(SECRET),false);
});
test("topic without id uses only an unambiguous same-file session identity", async t=>{
  const home=fixture(t),dir=path.join(home,".workbuddy","projects","p");
  writeJsonl(path.join(dir,"filename-differs.jsonl"),[{type:"topic",topic:"Title for actual id",timestamp:T0},wbAssistant({id:"a1",sessionId:"actual-id",at:T0+1000,messageId:"r1",prompt:20,completion:10})]);
  writeJsonl(path.join(dir,"multiple-ids.jsonl"),[{type:"topic",topic:"Ambiguous topic",timestamp:T0},wbAssistant({id:"a2",sessionId:"one",at:T0+1000,messageId:"r2",prompt:20,completion:10}),wbAssistant({id:"a3",sessionId:"two",at:T0+1000,messageId:"r3",prompt:20,completion:10})]);
  const rows=await buildSessionAnalytics({home,force:true});
  assert.equal(rowFor(rows,"workbuddy","actual-id").title,"Title for actual id");
  assert.equal(rowFor(rows,"workbuddy","one").title,null);assert.equal(rowFor(rows,"workbuddy","two").title,null);
});
