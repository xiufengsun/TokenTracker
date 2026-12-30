"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const {
  getRangeForPeriod,
  startMcpServer,
  TOOL_DEFINITIONS,
} = require("../src/lib/mcp-server");
const {
  readManualLimits,
  setManualLimit,
  removeManualLimit,
} = require("../src/lib/manual-limits");
const { buildLimitsPayload } = require("../src/lib/quota-windows");
const { cmdMcp } = require("../src/commands/mcp");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function request(port, { method = "POST", pathname = "/mcp", headers = {}, body, rawBody } = {}) {
  return new Promise((resolve, reject) => {
    const payload = rawBody !== undefined ? rawBody : (body === undefined ? undefined : JSON.stringify(body));
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method,
        headers: {
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
          ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            /* non-JSON body */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function rpc(id, method, params) {
  return { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
}

const SAMPLE_SNAPSHOT = {
  fetched_at: "2026-12-29T09:00:00.000Z",
  openkodo: {
    configured: true,
    plan_label: "Go",
    primary_window: {
      used_percent: 0,
      reset_at: "2026-12-29T10:24:13Z",
      used_credits: 0,
      limit_credits: 18,
      remaining_credits: 18,
      unit: "usd",
    },
    secondary_window: {
      used_percent: 8.8,
      reset_at: "2026-12-31T08:24:13Z",
      used_credits: 3.16,
      limit_credits: 36,
      remaining_credits: 32.84,
      unit: "usd",
    },
    tertiary_window: {
      used_percent: 10.85,
      reset_at: "2027-01-17T08:24:13Z",
      used_credits: 13.02,
      limit_credits: 120,
      remaining_credits: 106.98,
      unit: "usd",
    },
  },
  commandCode: {
    configured: true,
    plan_label: "GOAT",
    primary_window: { used_percent: 1.1, reset_at: "2026-12-29T13:50:02Z", limit_window_seconds: 18000 },
    secondary_window: { used_percent: 4.72, reset_at: "2027-01-05T06:17:42Z", limit_window_seconds: 604800 },
    tertiary_window: {
      used_percent: 87.43,
      reset_at: "2027-01-09T15:50:11Z",
      used_credits: 61.2,
      limit_credits: 70,
      remaining_credits: 8.8,
      unit: "credits",
    },
  },
  codex: {
    configured: true,
    plan_label: "Plus",
    primary_window: { used_percent: 18, limit_window_seconds: 18000, reset_at: 1798541586 },
    secondary_window: { used_percent: 6, limit_window_seconds: 604800, reset_at: 1799106758 },
  },
  muse: {
    configured: true,
    error: "Not logged in to Muse Code. Run `muse login` to authenticate.",
    auth_action_required: "reauth",
  },
};

const SAMPLE_ROWS = [
  {
    hour_start: "2026-12-29T01:00:00Z",
    source: "codex",
    model: "gpt-5",
    input_tokens: 1000,
    output_tokens: 1000,
    total_tokens: 2000,
    billable_total_tokens: 2000,
    conversation_count: 1,
  },
  {
    hour_start: "2026-12-29T02:00:00Z",
    source: "claude",
    model: "claude-sonnet-4-5",
    input_tokens: 500,
    output_tokens: 500,
    total_tokens: 1000,
    billable_total_tokens: 1000,
    conversation_count: 1,
  },
];

async function startTestServer(overrides = {}) {
  const trackerDir = overrides.trackerDir || tempDir("tt-mcp-");
  const started = await startMcpServer({
    host: "127.0.0.1",
    port: 0,
    token: overrides.token || "",
    trackerDir,
    home: trackerDir,
    queuePath: path.join(trackerDir, "queue.jsonl"),
    deps: {
      getUsageLimits: async () => SAMPLE_SNAPSHOT,
      readQueueData: async () => SAMPLE_ROWS,
      readManualLimits: ({ trackerDir: dir }) => readManualLimits({ trackerDir: dir }),
      now: () => new Date("2026-12-29T12:00:00Z"),
      ...(overrides.deps || {}),
    },
    logger: { error: () => {} },
  });
  return { started, trackerDir };
}

test("getRangeForPeriod mirrors dashboard day/week/month/total ranges", () => {
  const now = new Date("2026-12-29T12:00:00Z"); // Tuesday
  assert.deepEqual(getRangeForPeriod("day", { timeZone: "UTC", now }), { from: "2026-12-29", to: "2026-12-29" });
  assert.deepEqual(getRangeForPeriod("week", { timeZone: "UTC", now }), { from: "2026-12-28", to: "2027-01-03" });
  assert.deepEqual(getRangeForPeriod("month", { timeZone: "UTC", now }), { from: "2026-12-01", to: "2026-12-31" });
  assert.deepEqual(getRangeForPeriod("total", { timeZone: "UTC", now }), { from: "2025-01-01", to: "2026-12-29" });
  // Local date in Tokyo is already the 30th at 16:00Z.
  assert.deepEqual(
    getRangeForPeriod("day", { timeZone: "Asia/Tokyo", now: new Date("2026-12-29T16:00:00Z") }),
    { from: "2026-12-30", to: "2026-12-30" },
  );
  assert.throws(() => getRangeForPeriod("year", { timeZone: "UTC", now }), /Unknown period/);
});

test("MCP initialize, notifications, tools/list and tool calls over Streamable HTTP", async (t) => {
  const { started } = await startTestServer();
  t.after(() => started.close());

  const init = await request(started.port, {
    headers: { accept: "application/json, text/event-stream" },
    body: rpc(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    }),
  });
  assert.equal(init.status, 200);
  assert.equal(init.json.jsonrpc, "2.0");
  assert.equal(init.json.id, 1);
  assert.equal(init.json.result.protocolVersion, "2025-06-18");
  assert.equal(init.json.result.serverInfo.name, "tokentracker");
  assert.deepEqual(init.json.result.capabilities, { tools: { listChanged: false } });

  const unknownVersion = await request(started.port, {
    body: rpc(2, "initialize", { protocolVersion: "1999-01-01", capabilities: {} }),
  });
  assert.equal(unknownVersion.json.result.protocolVersion, "2025-06-18");

  const notification = await request(started.port, {
    body: { jsonrpc: "2.0", method: "notifications/initialized" },
  });
  assert.equal(notification.status, 202);
  assert.equal(notification.text, "");

  const list = await request(started.port, { body: rpc(3, "tools/list") });
  assert.equal(list.status, 200);
  const names = list.json.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, ["get_usage_limits", "get_usage_summary"]);
  for (const tool of list.json.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }
  assert.equal(TOOL_DEFINITIONS.length, 2);

  const limits = await request(started.port, {
    body: rpc(4, "tools/call", { name: "get_usage_limits", arguments: {} }),
  });
  assert.equal(limits.status, 200);
  assert.equal(limits.json.result.isError, false);
  const limitsPayload = limits.json.result.structuredContent;
  const byProvider = Object.fromEntries(limitsPayload.providers.map((row) => [row.provider, row]));
  assert.equal(byProvider.openkodo.status, "ok");
  assert.equal(byProvider.openkodo.plan, "Go");
  assert.equal(byProvider.openkodo.pools.length, 3);
  assert.equal(byProvider.openkodo.pools[0].remaining, 18);
  assert.equal(byProvider.openkodo.pools[0].unit, "usd");
  assert.equal(byProvider.commandCode.pools[2].used_percent, 87.43);
  assert.equal(byProvider.commandCode.pools[2].remaining, 8.8);
  assert.equal(byProvider.codex.pools[0].reset_at, "2026-12-29T10:53:06.000Z");
  assert.equal(byProvider.muse.status, "error");
  assert.match(byProvider.muse.error, /Not logged in/);

  const filtered = await request(started.port, {
    body: rpc(5, "tools/call", { name: "get_usage_limits", arguments: { providers: ["openkodo"] } }),
  });
  assert.deepEqual(filtered.json.result.structuredContent.providers.map((row) => row.provider), ["openkodo"]);

  const badProvider = await request(started.port, {
    body: rpc(6, "tools/call", { name: "get_usage_limits", arguments: { providers: ["nope"] } }),
  });
  assert.equal(badProvider.json.result.isError, true);
  assert.match(badProvider.json.result.content[0].text, /Unknown provider/);

  const summary = await request(started.port, {
    body: rpc(7, "tools/call", {
      name: "get_usage_summary",
      arguments: { from: "2026-12-29", to: "2026-12-29", timezone: "UTC" },
    }),
  });
  assert.equal(summary.status, 200);
  assert.equal(summary.json.result.isError, false);
  const summaryPayload = summary.json.result.structuredContent;
  assert.equal(summaryPayload.period, "custom");
  assert.equal(summaryPayload.from, "2026-12-29");
  assert.equal(summaryPayload.to, "2026-12-29");
  assert.equal(summaryPayload.totals.total_tokens, 3000);
  assert.equal(summaryPayload.totals.billable_total_tokens, 3000);
  assert.ok(Number(summaryPayload.totals.total_cost_usd) > 0);
  assert.deepEqual(summaryPayload.sources.map((row) => row.source), ["codex", "claude"]);
  assert.equal(summaryPayload.sources[0].total_tokens, 2000);

  const daySummary = await request(started.port, {
    body: rpc(8, "tools/call", {
      name: "get_usage_summary",
      arguments: { period: "day", timezone: "UTC" },
    }),
  });
  assert.equal(daySummary.json.result.structuredContent.period, "day");
  assert.equal(daySummary.json.result.structuredContent.from, "2026-12-29");

  const badRange = await request(started.port, {
    body: rpc(9, "tools/call", { name: "get_usage_summary", arguments: { from: "2026-12-30" } }),
  });
  assert.equal(badRange.json.result.isError, true);
  assert.match(badRange.json.result.content[0].text, /both from and to/);

  const unknownTool = await request(started.port, {
    body: rpc(10, "tools/call", { name: "cancel_subscription", arguments: {} }),
  });
  assert.equal(unknownTool.json.error.code, -32602);

  const unknownMethod = await request(started.port, { body: rpc(11, "resources/list") });
  assert.equal(unknownMethod.json.error.code, -32601);

  const parseError = await request(started.port, { rawBody: "{not json" });
  assert.equal(parseError.status, 400);
  assert.equal(parseError.json.error.code, -32700);

  const getMcp = await request(started.port, { method: "GET" });
  assert.equal(getMcp.status, 405);

  const health = await request(started.port, { method: "GET", pathname: "/health" });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
});

test("MCP treats id-less JSON-RPC methods as notifications and rejects raw malformed requests", async (t) => {
  const { started } = await startTestServer();
  t.after(() => started.close());

  const idLessList = await request(started.port, {
    body: { jsonrpc: "2.0", method: "tools/list" },
  });
  assert.equal(idLessList.status, 202);
  assert.equal(idLessList.text, "");

  const rawResponse = await new Promise((resolve, reject) => {
    const sock = net.connect(started.port, "127.0.0.1", () => {
      sock.write("POST /mcp HTTP/1.1\r\nHost: [\r\nContent-Length: 0\r\n\r\n");
    });
    let text = "";
    sock.on("data", (chunk) => {
      text += chunk.toString();
    });
    sock.on("end", () => resolve(text));
    sock.on("close", () => resolve(text));
    sock.on("error", reject);
    setTimeout(() => sock.destroy(), 1000).unref();
  });
  assert.match(rawResponse, /^HTTP\/1\.1 (400|401|403)/);
  const after = await request(started.port, { body: rpc(1, "ping") });
  assert.equal(after.status, 200);
});

test("MCP manual readings merge into get_usage_limits", async (t) => {
  const trackerDir = tempDir("tt-mcp-manual-");
  setManualLimit({
    trackerDir,
    provider: "muse",
    remaining: 25,
    limit: 100,
    unit: "usd",
    plan_label: "Pro",
    captured_at: "2026-12-29T08:00:00Z",
  });
  const { started } = await startTestServer({ trackerDir });
  t.after(() => started.close());

  const res = await request(started.port, {
    body: rpc(1, "tools/call", { name: "get_usage_limits", arguments: { providers: ["muse"] } }),
  });
  const muse = res.json.result.structuredContent.providers.find((row) => row.provider === "muse");
  assert.equal(muse.status, "manual");
  assert.equal(muse.plan, "Pro");
  assert.equal(muse.manual_pools.length, 1);
  assert.equal(muse.manual_pools[0].remaining, 25);
  assert.equal(muse.manual_pools[0].limit, 100);
  assert.equal(muse.manual_pools[0].used, 75);
  assert.equal(muse.manual_pools[0].used_percent, 75);
  assert.equal(muse.manual_pools[0].captured_at, "2026-12-29T08:00:00.000Z");
});

test("MCP bearer auth and origin checks", async (t) => {
  const { started } = await startTestServer({ token: "secret-token" });
  t.after(() => started.close());

  const noAuth = await request(started.port, { body: rpc(1, "ping") });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers["www-authenticate"], "Bearer");

  const wrongAuth = await request(started.port, {
    headers: { authorization: "Bearer wrong" },
    body: rpc(1, "ping"),
  });
  assert.equal(wrongAuth.status, 401);

  const ok = await request(started.port, {
    headers: { authorization: "Bearer secret-token" },
    body: rpc(1, "ping"),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json.result, {});

  const badOrigin = await request(started.port, {
    headers: { authorization: "Bearer secret-token", origin: "https://evil.example" },
    body: rpc(1, "ping"),
  });
  assert.equal(badOrigin.status, 403);

  const loopbackOrigin = await request(started.port, {
    headers: { authorization: "Bearer secret-token", origin: `http://127.0.0.1:${started.port}` },
    body: rpc(1, "ping"),
  });
  assert.equal(loopbackOrigin.status, 200);
});

test("MCP without a token rejects non-loopback Host headers", async (t) => {
  const { started } = await startTestServer();
  t.after(() => started.close());

  const badHost = await request(started.port, {
    headers: { host: "evil.example" },
    body: rpc(1, "ping"),
  });
  assert.equal(badHost.status, 403);

  const ok = await request(started.port, { body: rpc(1, "ping") });
  assert.equal(ok.status, 200);
});

test("manual limits CLI set/list/remove round-trips in a temp home", async () => {
  const home = tempDir("tt-mcp-home-");
  const previousUserProfile = process.env.USERPROFILE;
  const previousHome = process.env.HOME;
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  const originalWrite = process.stdout.write;
  let output = "";
  process.stdout.write = (chunk) => {
    output += String(chunk);
    return true;
  };
  try {
    await cmdMcp(["manual", "set", "chatgpt", "--remaining", "40", "--limit", "100", "--unit", "usd", "--note", "Plus plan"]);
    const file = path.join(home, ".tokentracker", "tracker", "manual-limits.json");
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(stored.providers.chatgpt.remaining, 40);
    assert.equal(stored.providers.chatgpt.limit, 100);
    assert.equal(stored.providers.chatgpt.unit, "usd");
    assert.equal(stored.providers.chatgpt.note, "Plus plan");
    assert.ok(stored.providers.chatgpt.captured_at);

    output = "";
    await cmdMcp(["manual", "list"]);
    assert.match(output, /"chatgpt"/);

    output = "";
    await cmdMcp(["manual", "remove", "chatgpt"]);
    assert.equal(readManualLimits({ trackerDir: path.join(home, ".tokentracker", "tracker") }).providers.chatgpt, undefined);

    output = "";
    await cmdMcp(["help"]);
    assert.match(output, /get_usage_limits/);
    assert.match(output, /mcp serve/);
  } finally {
    process.stdout.write = originalWrite;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test("manual limit validation rejects unknown providers and bad numbers", () => {
  const trackerDir = tempDir("tt-mcp-manual-bad-");
  assert.throws(() => setManualLimit({ trackerDir, provider: "claude", remaining: 1 }), /Unknown manual pool/);
  assert.throws(() => setManualLimit({ trackerDir, provider: "muse", remaining: "abc" }), /remaining must be a finite number/);
  assert.throws(() => setManualLimit({ trackerDir, provider: "muse", remaining: 10, limit: 5 }), /remaining cannot exceed limit/);
  assert.throws(() => setManualLimit({ trackerDir, provider: "muse", remaining: 10, reset_at: "not-a-date" }), /reset_at/);
  assert.equal(removeManualLimit({ trackerDir, provider: "muse" }).removed, false);
});

test("manual limits reject corrupt stores and impossible dates without losing providers", () => {
  const trackerDir = tempDir("tt-mcp-manual-corrupt-");
  const file = path.join(trackerDir, "manual-limits.json");
  fs.mkdirSync(trackerDir, { recursive: true });
  fs.writeFileSync(file, "{not json", "utf8");
  assert.throws(() => setManualLimit({ trackerDir, provider: "muse", remaining: 1 }), /Cannot read/);
  assert.throws(() => removeManualLimit({ trackerDir, provider: "muse" }), /Cannot read/);
  assert.equal(fs.readFileSync(file, "utf8"), "{not json");

  const cleanDir = tempDir("tt-mcp-manual-date-");
  for (const value of [
    "2026-02-30T12:00:00Z",
    "2026-02-30T12:00:00.0000000000Z",
    "2026/02/30",
    "Feb 30 2026",
  ]) {
    assert.throws(
      () => setManualLimit({ trackerDir: cleanDir, provider: "muse", remaining: 10, limit: 100, reset_at: value }),
      /reset_at/,
    );
  }
  assert.throws(
    () => setManualLimit({ trackerDir: cleanDir, provider: "muse", remaining: 10, limit: 100, captured_at: "2026-02-30T12:00:00.0000000000Z" }),
    /captured_at/,
  );
  const leapDay = setManualLimit({
    trackerDir: cleanDir,
    provider: "muse",
    remaining: 10,
    limit: 100,
    reset_at: "0000-02-29T12:00:00Z",
  });
  assert.equal(leapDay.reset_at, "0000-02-29T12:00:00.000Z");
});

test("manual limits reconcile omitted counterparts and reject inconsistent supplied values", () => {
  const trackerDir = tempDir("tt-mcp-manual-reconcile-");
  setManualLimit({ trackerDir, provider: "muse", remaining: 30, limit: 100 });
  const second = setManualLimit({ trackerDir, provider: "muse", remaining: 50 });
  assert.equal(second.used, 50);
  assert.equal(second.remaining, 50);
  assert.throws(
    () => setManualLimit({ trackerDir, provider: "muse", remaining: 50, used: 90, limit: 100 }),
    /add up to limit/,
  );
});

test("manual limits serialize concurrent set calls across processes", async () => {
  const trackerDir = tempDir("tt-mcp-manual-concurrent-");
  const { spawn } = require("node:child_process");
  const script = path.join(trackerDir, "set.js");
  fs.writeFileSync(
    script,
    `const { setManualLimit } = require(${JSON.stringify(path.resolve(__dirname, "..", "src", "lib", "manual-limits"))});\n` +
    `const provider = process.argv[2];\n` +
    `setManualLimit({ trackerDir: process.argv[3], provider, remaining: 1, limit: 100 });\n`,
    "utf8",
  );
  const run = (provider) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, provider, trackerDir], { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}`))));
  });
  await Promise.all([run("muse"), run("chatgpt"), run("dots")]);
  const stored = readManualLimits({ trackerDir }).providers;
  assert.ok(stored.muse && stored.chatgpt && stored.dots);
});

test("manual limits recover an abandoned reclamation guard and stale lock", () => {
  const trackerDir = tempDir("tt-mcp-manual-reclaim-");
  const lockPath = path.join(trackerDir, "manual-limits.json.lock");
  const recoveryPath = `${lockPath}.recovery`;
  const staleMs = Date.now() - 60_000;
  fs.writeFileSync(recoveryPath, "2000000000\n");
  fs.utimesSync(recoveryPath, staleMs / 1000, staleMs / 1000);
  fs.writeFileSync(lockPath, "2000000000\n");
  fs.utimesSync(lockPath, staleMs / 1000, staleMs / 1000);

  const stored = setManualLimit({ trackerDir, provider: "muse", remaining: 10, limit: 100 });
  assert.equal(stored.remaining, 10);
  assert.equal(readManualLimits({ trackerDir }).providers.muse.remaining, 10);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(recoveryPath), false);
});

test("manual limits recover a reclamation guard whose owner exited before writing metadata", () => {
  const trackerDir = tempDir("tt-mcp-manual-reclaim-owner-");
  const lockPath = path.join(trackerDir, "manual-limits.json.lock");
  const recoveryPath = `${lockPath}.recovery`;
  const staleMs = Date.now() - 60_000;
  fs.writeFileSync(recoveryPath, "");
  fs.utimesSync(recoveryPath, staleMs / 1000, staleMs / 1000);
  fs.writeFileSync(lockPath, "2000000000\n");
  fs.utimesSync(lockPath, staleMs / 1000, staleMs / 1000);

  const stored = setManualLimit({ trackerDir, provider: "chatgpt", remaining: 20, limit: 100 });
  assert.equal(stored.remaining, 20);
  assert.equal(fs.existsSync(recoveryPath), false);
});

test("manual limits recover a stale lock whose PID was reused by a live process", () => {
  const trackerDir = tempDir("tt-mcp-manual-reused-pid-");
  const lockPath = path.join(trackerDir, "manual-limits.json.lock");
  const staleMs = Date.now() - 60_000;
  fs.writeFileSync(lockPath, `${process.pid} reused-start-identity\n`);
  fs.utimesSync(lockPath, staleMs / 1000, staleMs / 1000);

  const stored = setManualLimit({ trackerDir, provider: "muse", remaining: 15, limit: 100 });
  assert.equal(stored.remaining, 15);
  assert.equal(fs.existsSync(lockPath), false);
});

test("manual limits propagate lock-acquisition errors instead of waiting for contention", (t) => {
  const trackerDir = tempDir("tt-mcp-manual-eacces-");
  t.after(() => fs.rmSync(trackerDir, { recursive: true, force: true }));
  const origOpen = fs.openSync;
  fs.openSync = function patchedOpen(p, ...args) {
    if (String(p).includes(".lock.owner-")) {
      const error = new Error("EACCES: permission denied");
      error.code = "EACCES";
      throw error;
    }
    return origOpen.call(fs, p, ...args);
  };
  t.after(() => { fs.openSync = origOpen; });
  const started = Date.now();
  assert.throws(
    () => setManualLimit({ trackerDir, provider: "muse", remaining: 10, limit: 100 }),
    (error) => error.code === "EACCES",
  );
  assert.ok(Date.now() - started < 1_000);
});

test("get_usage_limits reconciles Qoder percentages, organization expiry and exhaustion state", () => {
  const payload = buildLimitsPayload({
    qoder: {
      configured: true,
      quota_exceeded: true,
      primary_window: {
        used_percent: 100,
        used_credits: 20,
        limit_credits: 100,
        remaining_credits: 80,
        unit: "credits",
        reset_at: "2027-01-01T00:00:00Z",
      },
    },
    qoderCn: {
      configured: true,
      organization_quota: true,
      primary_window: {
        used_percent: 20.832,
        used_credits: 10416,
        limit_credits: 50000,
        remaining_credits: 39584,
        unit: "credits",
        reset_at: "2026-12-22T16:00:00Z",
      },
    },
  }, {}, { nowMs: Date.parse("2026-12-30T00:00:00Z") });
  const qoder = payload.providers.find((row) => row.provider === "qoder");
  assert.equal(qoder.quota_exceeded, true);
  assert.equal(qoder.pools[0].used_percent, 20);
  assert.equal(qoder.pools[0].remaining_percent, 80);
  const qoderCn = payload.providers.find((row) => row.provider === "qoderCn");
  assert.equal(qoderCn.pools[0].reset_at, null);
  assert.equal(qoderCn.pools[0].used_percent, (10416 / 50000) * 100);
  assert.equal(qoderCn.pools[0].remaining_percent, 100 * (39584 / 50000));
});
