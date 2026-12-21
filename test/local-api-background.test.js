const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createHash } = require("node:crypto");
const publicAnon = [Buffer.from('{"alg":"HS256"}').toString("base64url"),
  Buffer.from('{"role":"anon"}').toString("base64url"), "custom-test-signature"].join(".");

function bindFixtureInstance(trackerDir, baseUrl, extra = {}) {
  fs.writeFileSync(path.join(trackerDir, "config.json"), JSON.stringify({
    machineId: "machine-abcdef12", baseUrl, anonKey: publicAnon, ...extra,
  }));
  fs.writeFileSync(path.join(trackerDir, "runtime-instance.json"), JSON.stringify({
    fingerprint: createHash("sha256").update(`${baseUrl}\0${publicAnon}`).digest("hex"),
  }));
}

function createRequest({ method = "GET", headers = {}, body } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers;

  process.nextTick(() => {
    if (body != null) req.emit("data", Buffer.from(body));
    req.emit("end");
  });

  return req;
}

function createResponse() {
  return {
    statusCode: null,
    headers: null,
    body: Buffer.alloc(0),
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = headers;
    },
    end(chunk) {
      this.body = chunk ? Buffer.from(chunk) : Buffer.alloc(0);
    },
  };
}

async function getLocalAuthToken(handler) {
  const req = createRequest({ method: "GET" });
  const res = createResponse();
  const handled = await handler(req, res, new URL("http://127.0.0.1/api/local-auth"));
  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  return JSON.parse(res.body.toString("utf8")).token;
}

function loadLocalApiWithSpawn(fakeSpawn) {
  const childProcess = require("node:child_process");
  const cloudAccount = require("../src/lib/cloud-account");
  const originalSpawn = childProcess.spawn;
  cloudAccount.__resetCloudAccountCacheForTests();
  childProcess.spawn = fakeSpawn;
  delete require.cache[require.resolve("../src/lib/local-api")];
  const mod = require("../src/lib/local-api");
  const factory = mod.createLocalApiHandler;
  mod.createLocalApiHandler = options => factory({ ...options, trackerDataDir: options.trackerDataDir || path.dirname(options.queuePath), syncContext: options.syncContext || { scanSources: [] } });
  return {
    mod,
    restore() {
      childProcess.spawn = originalSpawn;
      cloudAccount.__resetCloudAccountCacheForTests();
      delete require.cache[require.resolve("../src/lib/local-api")];
    },
  };
}

function createSuccessfulSpawn(calls, run, stderr = "") {
  return (cmd, args, options) => {
    calls.push({ cmd, args: args[0] === "-e" ? [path.join(process.cwd(), "bin/tracker.js"), "sync", ...args.slice(3)] : args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    process.nextTick(async () => {
      try {
        await run?.(options.env, args);
        if (stderr) child.stderr.emit("data", stderr);
        child.stdout.emit("data", "sync ok");
        child.emit("close", 0);
      } catch (error) {
        child.emit("error", error);
      }
    });
    return child;
  };
}

async function runLocalSync(body, options = {}) {
  const calls = [];
  const tmpHome = options.tmpHome || fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-local-api-background-"));
  const ownsTmpHome = !options.tmpHome;
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  if (ownsTmpHome) {
    const trackerDir = path.join(tmpHome, ".tokentracker", "tracker");
    fs.mkdirSync(trackerDir, { recursive: true });
    fs.writeFileSync(path.join(trackerDir, "cloud-sync-pref.json"), JSON.stringify({ enabled: true }));
  }
  const { mod, restore } = loadLocalApiWithSpawn(options.spawnFactory ? options.spawnFactory(calls) : createSuccessfulSpawn(calls));

  try {
    const handler = mod.createLocalApiHandler({
      queuePath: options.queuePath || path.join(tmpHome, ".tokentracker", "tracker", "queue.jsonl"),
      trackerDataDir: path.join(tmpHome, ".tokentracker", "tracker"),
      syncContext: options.syncContext,
    });
    const localAuthToken = await getLocalAuthToken(handler);
    const req = createRequest({
      method: "POST",
      headers: { "x-tokentracker-local-auth": localAuthToken },
      body: JSON.stringify({
        ...(options.includeDeviceToken === true ? { deviceToken: "device-token" } : {}),
        ...body,
      }),
    });
    const res = createResponse();

    const handled = await handler(
      req,
      res,
      new URL("http://127.0.0.1/functions/tokentracker-local-sync"),
    );

    assert.equal(handled, true);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    return { ...calls[0], response: JSON.parse(res.body) };
  } finally {
    restore();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    if (ownsTmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function createCloudSyncHome(prefix) {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const trackerDir = path.join(tmpHome, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  fs.writeFileSync(path.join(trackerDir, "cloud-sync-pref.json"), JSON.stringify({ enabled: true }));
  bindFixtureInstance(trackerDir, "https://cloud.example");
  fs.writeFileSync(
    path.join(trackerDir, "relay-cookies.json"),
    JSON.stringify({
      insforge_refresh_token: "insforge_refresh_token=refresh-xyz; Path=/; HttpOnly; SameSite=Lax",
    }),
  );
  return { tmpHome, trackerDir };
}

function installDeviceTokenFetch(fetchCalls, accessToken = "access-token") {
  global.fetch = async (urlStr, opts = {}) => {
    fetchCalls.push({ url: String(urlStr), opts });
    if (String(urlStr) === "https://cloud.example/api/auth/refresh?client_type=mobile") {
      return { ok: true, status: 200, json: async () => ({ accessToken }) };
    }
    if (String(urlStr) === "https://cloud.example/functions/tokentracker-device-token-issue") {
      assert.equal(opts.headers.Authorization, "Bearer " + accessToken);
      const body = JSON.parse(String(opts.body || "{}"));
      assert.equal(body.machine_id, "machine-abcdef12");
      return {
        ok: true,
        status: 200,
        json: async () => ({ token: "issued-device-token", device_id: "device-id" }),
      };
    }
    throw new Error(`unexpected fetch ${urlStr}`);
  };
}

test("local-api forwards strict boolean auto background sync", async () => {
  const call = await runLocalSync({ auto: true, background: true, nativeOnlyWsl: true });
  const args = call.args;
  assert.deepEqual(args.slice(-4), [
    path.join(process.cwd(), "bin/tracker.js"),
    "sync",
    "--auto",
    "--background",
  ]);
  assert.equal(call.options.env.TOKENTRACKER_WSL_MODE, "native-only");
});

test("local-api treats lightweight true as background alias", async () => {
  const call = await runLocalSync({ auto: true, lightweight: true });
  const args = call.args;
  assert.deepEqual(args.slice(-4), [
    path.join(process.cwd(), "bin/tracker.js"),
    "sync",
    "--auto",
    "--background",
  ]);
});

test("local sync distinguishes a skipped scan from a clean provider result", async () => {
  for (const reason of ["lock_busy", "lock_debris"]) {
    const call = await runLocalSync({ auto: true, background: true, allLocalSources: true }, {
      spawnFactory: calls => createSuccessfulSpawn(calls, null, "Sync skipped: " + reason + " — fixture lock\n"),
    });
    assert.equal(call.response.ok, true);
    assert.equal(call.response.sync_skipped, true);
  }
  const clean = await runLocalSync({ auto: true, background: true, allLocalSources: true });
  assert.equal(clean.response.sync_skipped, undefined);
});

test("local-api combines background scan with drain upload", async () => {
  const call = await runLocalSync({
    drain: true,
    auto: true,
    background: true,
    allLocalSources: true,
    publishAccount: true,
  });
  const args = call.args;
  assert.deepEqual(args.slice(-7), [
    path.join(process.cwd(), "bin/tracker.js"),
    "sync",
    "--auto",
    "--background",
    "--publish-account",
    "--all-local-sources",
    "--drain",
  ]);
});

test("local-sync reports pending at EOF until the final community repair is accepted", async t => {
  const { cmdSync } = require("../src/commands/sync");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-local-sync-repairs-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const trackerDir = path.join(tmpHome, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  const baseUrl = "https://fixture.test";
  bindFixtureInstance(trackerDir, baseUrl, { deviceToken: "fixture", deviceTokenBaseUrl: baseUrl, user_id: "A" });
  fs.writeFileSync(path.join(trackerDir, "cloud-sync-pref.json"), JSON.stringify({ enabled: true }));
  fs.writeFileSync(path.join(trackerDir, "cloud-upload-owner.json"), JSON.stringify({ ownerId: "A", baseUrl }));
  const queuePath = path.join(trackerDir, "queue.jsonl");
  const queueStatePath = path.join(trackerDir, "queue.state.json");
  const prefix = Array.from({ length: 2001 }, (_, model) => [50, 35].map((total_tokens, i) =>
    JSON.stringify({ source: "claude", model: String(model), hour_start: "2026-11-30T10:00:00" + (i ? "" : "Z"), total_tokens }) + "\n"
  ).join("")).join("");
  fs.writeFileSync(queuePath, prefix);
  const offset = Buffer.byteLength(prefix);
  fs.writeFileSync(queueStatePath, JSON.stringify({ offset, cloudBaselineOffset: offset }));
  const batches = [];
  t.mock.method(global, "fetch", async (url, options) => {
    assert.equal(url, baseUrl + "/functions/tokentracker-ingest");
    batches.push(JSON.parse(options.body).hourly.length);
    return Response.json({ upload_scope: "community" });
  });
  const sync = () => runLocalSync({ auto: true, background: true, publishAccount: true, drain: true }, {
    tmpHome, queuePath,
    spawnFactory: calls => createSuccessfulSpawn(calls, async (env, args) => {
      const name = "TOKENTRACKER_LOCAL_SYNC_ATTEMPT_ID";
      const previous = process.env[name];
      process.env[name] = env[name];
      try {
        await cmdSync(args.slice(3), { home: tmpHome, trackerDataDir: trackerDir, scanSources: [] });
      } finally {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
    }),
  });
  const first = (await sync()).response;
  assert.equal(first.uploaded, true);
  assert.equal(first.pending, true);
  assert.deepEqual(batches, Array(10).fill(200));
  fs.writeFileSync(path.join(trackerDir, "upload.throttle.json"), "{}");
  const last = (await sync()).response;
  assert.equal(last.uploaded, true);
  assert.equal(last.pending, false);
  assert.deepEqual(batches, [...Array(10).fill(200), 1]);
});

test("local-api background and lightweight require boolean true", async () => {
  const cases = [
    { background: false },
    { background: "true" },
    { background: 1 },
    { lightweight: false },
    { lightweight: "true" },
    { lightweight: 1 },
  ];

  for (const body of cases) {
    const call = await runLocalSync({ auto: true, ...body });
    const args = call.args;
    assert.deepEqual(args.slice(-3), [
      path.join(process.cwd(), "bin/tracker.js"),
      "sync",
      "--auto",
    ]);
  }
});

test("local-api only propagates native-only WSL for strict boolean background requests", async () => {
  const previousWslMode = process.env.TOKENTRACKER_WSL_MODE;
  delete process.env.TOKENTRACKER_WSL_MODE;

  try {
    const cases = [
      {
        body: { auto: true, background: true, nativeOnlyWsl: true },
        expected: "native-only",
      },
      { body: { auto: true, background: true, nativeOnlyWsl: false }, expected: undefined },
      { body: { auto: true, background: true, nativeOnlyWsl: "true" }, expected: undefined },
      { body: { auto: true, background: false, nativeOnlyWsl: true }, expected: undefined },
      { body: { auto: true, nativeOnlyWsl: true }, expected: undefined },
      { body: { nativeOnlyWsl: true }, expected: undefined },
    ];

    for (const { body, expected } of cases) {
      const call = await runLocalSync(body);
      assert.equal(call.options.env.TOKENTRACKER_WSL_MODE, expected, JSON.stringify(body));
    }
  } finally {
    if (previousWslMode === undefined) delete process.env.TOKENTRACKER_WSL_MODE;
    else process.env.TOKENTRACKER_WSL_MODE = previousWslMode;
  }
});

test("local-api background sync skips relayed cloud device-token issuance", async () => {
  const fixture = createCloudSyncHome("tokentracker-local-api-background-cloud-");
  const savedBaseUrl = process.env.TOKENTRACKER_INSFORGE_BASE_URL;
  const savedFetch = global.fetch;
  const fetchCalls = [];
  process.env.TOKENTRACKER_INSFORGE_BASE_URL = "https://cloud.example";
  global.fetch = async (urlStr) => {
    fetchCalls.push(String(urlStr));
    throw new Error(`unexpected fetch ${urlStr}`);
  };

  try {
    const call = await runLocalSync(
      { auto: true, background: true },
      {
        tmpHome: fixture.tmpHome,
        queuePath: path.join(fixture.trackerDir, "queue.jsonl"),
        includeDeviceToken: false,
      },
    );

    assert.deepEqual(call.args.slice(-4), [
      path.join(process.cwd(), "bin/tracker.js"),
      "sync",
      "--auto",
      "--background",
    ]);
    assert.equal(call.options.env.TOKENTRACKER_DEVICE_TOKEN, undefined);
    assert.deepEqual(fetchCalls, []);
  } finally {
    if (savedBaseUrl === undefined) delete process.env.TOKENTRACKER_INSFORGE_BASE_URL;
    else process.env.TOKENTRACKER_INSFORGE_BASE_URL = savedBaseUrl;
    global.fetch = savedFetch;
    fs.rmSync(fixture.tmpHome, { recursive: true, force: true });
  }
});

test("explicit account publication mints a cached token for bounded background sync", async () => {
  const fixture = createCloudSyncHome("tokentracker-local-api-background-publish-");
  const savedBaseUrl = process.env.TOKENTRACKER_INSFORGE_BASE_URL;
  const savedFetch = global.fetch;
  const fetchCalls = [];
  process.env.TOKENTRACKER_INSFORGE_BASE_URL = "https://cloud.example";
  installDeviceTokenFetch(fetchCalls);

  try {
    const call = await runLocalSync(
      { auto: true, background: true, publishAccount: true },
      {
        tmpHome: fixture.tmpHome,
        queuePath: path.join(fixture.trackerDir, "queue.jsonl"),
        includeDeviceToken: false,
      },
    );

    assert.deepEqual(call.args.slice(-5), [
      path.join(process.cwd(), "bin/tracker.js"),
      "sync",
      "--auto",
      "--background",
      "--publish-account",
    ]);
    assert.equal(call.options.env.TOKENTRACKER_DEVICE_TOKEN, "issued-device-token");
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/api/auth/refresh?client_type=mobile")).length, 1);
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/functions/tokentracker-device-token-issue")).length, 1);
  } finally {
    if (savedBaseUrl === undefined) delete process.env.TOKENTRACKER_INSFORGE_BASE_URL;
    else process.env.TOKENTRACKER_INSFORGE_BASE_URL = savedBaseUrl;
    global.fetch = savedFetch;
    fs.rmSync(fixture.tmpHome, { recursive: true, force: true });
  }
});

test("disabled cloud sync suppresses background account publication even with a device token", async () => {
  const fixture = createCloudSyncHome("tokentracker-local-api-background-disabled-");
  fs.writeFileSync(
    path.join(fixture.trackerDir, "cloud-sync-pref.json"),
    JSON.stringify({ enabled: false }),
  );

  try {
    const call = await runLocalSync(
      { auto: true, background: true, publishAccount: true },
      {
        tmpHome: fixture.tmpHome,
        queuePath: path.join(fixture.trackerDir, "queue.jsonl"),
      },
    );

    assert.deepEqual(call.args.slice(-4), [
      path.join(process.cwd(), "bin/tracker.js"),
      "sync",
      "--auto",
      "--background",
    ]);
    assert.equal(call.options.env.TOKENTRACKER_DEVICE_TOKEN, undefined);
  } finally {
    fs.rmSync(fixture.tmpHome, { recursive: true, force: true });
  }
});

test("local-api lightweight sync skips relayed cloud device-token issuance", async () => {
  const fixture = createCloudSyncHome("tokentracker-local-api-lightweight-cloud-");
  const savedBaseUrl = process.env.TOKENTRACKER_INSFORGE_BASE_URL;
  const savedFetch = global.fetch;
  const fetchCalls = [];
  process.env.TOKENTRACKER_INSFORGE_BASE_URL = "https://cloud.example";
  global.fetch = async (urlStr) => {
    fetchCalls.push(String(urlStr));
    throw new Error(`unexpected fetch ${urlStr}`);
  };

  try {
    const call = await runLocalSync(
      { auto: true, lightweight: true },
      {
        tmpHome: fixture.tmpHome,
        queuePath: path.join(fixture.trackerDir, "queue.jsonl"),
        includeDeviceToken: false,
      },
    );

    assert.deepEqual(call.args.slice(-4), [
      path.join(process.cwd(), "bin/tracker.js"),
      "sync",
      "--auto",
      "--background",
    ]);
    assert.equal(call.options.env.TOKENTRACKER_DEVICE_TOKEN, undefined);
    assert.deepEqual(fetchCalls, []);
  } finally {
    if (savedBaseUrl === undefined) delete process.env.TOKENTRACKER_INSFORGE_BASE_URL;
    else process.env.TOKENTRACKER_INSFORGE_BASE_URL = savedBaseUrl;
    global.fetch = savedFetch;
    fs.rmSync(fixture.tmpHome, { recursive: true, force: true });
  }
});

test("local-api manual and drain sync still issue relayed cloud device tokens", async () => {
  const savedBaseUrl = process.env.TOKENTRACKER_INSFORGE_BASE_URL;
  const savedFetch = global.fetch;
  const cases = [
    {
      prefix: "tokentracker-local-api-manual-cloud-",
      body: {},
      expectedArgs: ["sync", "--wait-for-lock"],
    },
    { prefix: "tokentracker-local-api-drain-cloud-", body: { drain: true }, expectedArgs: ["sync", "--drain"] },
  ];

  try {
    process.env.TOKENTRACKER_INSFORGE_BASE_URL = "https://cloud.example";
    for (const testCase of cases) {
      const fixture = createCloudSyncHome(testCase.prefix);
      const fetchCalls = [];
      const accessToken = `e30.${Buffer.from(JSON.stringify({ sub: "fixture-owner", exp: Date.now() / 1000 + 3600 })).toString("base64url")}.sig`;
      installDeviceTokenFetch(fetchCalls, accessToken);
      try {
        const call = await runLocalSync(
          testCase.body,
          {
            tmpHome: fixture.tmpHome,
            queuePath: path.join(fixture.trackerDir, "queue.jsonl"),
            includeDeviceToken: false,
          },
        );
        assert.deepEqual(call.args.slice(-testCase.expectedArgs.length), testCase.expectedArgs);
        assert.equal(call.options.env.TOKENTRACKER_DEVICE_TOKEN, "issued-device-token");
        assert.equal(call.options.env.TOKENTRACKER_CLOUD_OWNER_ID, "fixture-owner");
        assert.equal(fs.existsSync(path.join(fixture.trackerDir, "cloud-upload-owner.json")), false,
          "only the lock-holding child can bind the cursor");
        assert.equal(fetchCalls.filter((c) => c.url.endsWith("/api/auth/refresh?client_type=mobile")).length, 1);
        assert.equal(fetchCalls.filter((c) => c.url.endsWith("/functions/tokentracker-device-token-issue")).length, 1);
      } finally {
        fs.rmSync(fixture.tmpHome, { recursive: true, force: true });
      }
    }
  } finally {
    if (savedBaseUrl === undefined) delete process.env.TOKENTRACKER_INSFORGE_BASE_URL;
    else process.env.TOKENTRACKER_INSFORGE_BASE_URL = savedBaseUrl;
    global.fetch = savedFetch;
  }
});

// Exercise the native payload through the real local route and CLI child. The
// child gets only fixture paths, and its backend is a loopback capture server.
test("native background payload reaches ingest with the runtime anon key", async () => {
  const http = require("node:http");
  const realSpawn = require("node:child_process").spawn;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-native-publish-"));
  const trackerDir = path.join(tmpHome, ".tokentracker", "tracker");
  const savedBaseUrl = process.env.TOKENTRACKER_INSFORGE_BASE_URL;
  const requests = [];
  const backend = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body || "{}") });
      const payload = req.url.startsWith("/api/auth/refresh")
        ? { accessToken: `e30.${Buffer.from(JSON.stringify({ sub: "fixture-owner", exp: Date.now()/1000+3600 })).toString("base64url")}.sig` }
        : req.url === "/functions/tokentracker-device-token-issue"
          ? { token: "fixture-device-token", device_id: "fixture-device" }
          : { inserted: 1, skipped: 0, status: "self_hosted", can_upload: true,
            machine_limit: null, history_days: null, sync_interval_seconds: 0, next_allowed_at: new Date().toISOString() };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  process.env.TOKENTRACKER_INSFORGE_BASE_URL = `http://127.0.0.1:${backend.address().port}`;
  try {
    fs.mkdirSync(trackerDir, { recursive: true });
    fs.writeFileSync(path.join(trackerDir, "cloud-sync-pref.json"), JSON.stringify({ enabled: true }));
    bindFixtureInstance(trackerDir, process.env.TOKENTRACKER_INSFORGE_BASE_URL, {
      deviceToken: "fixture-device-token", deviceTokenBaseUrl: process.env.TOKENTRACKER_INSFORGE_BASE_URL,
    });
    fs.writeFileSync(path.join(trackerDir, "relay-cookies.json"), JSON.stringify({ insforge_refresh_token: "insforge_refresh_token=fixture-refresh; Path=/; HttpOnly; SameSite=Lax" }));
    const sessions = path.join(tmpHome, ".codex", "sessions", "2026", "09", "07");
    fs.mkdirSync(sessions, { recursive: true });
    const usage = { input_tokens: 64, cached_input_tokens: 0, output_tokens: 0,
      reasoning_output_tokens: 0, total_tokens: 64 };
    fs.writeFileSync(path.join(sessions, "rollout-2026-09-07T00-00-00-019f16bd-1007-7000-8000-aaaaaaaaaaaa.jsonl"),
      JSON.stringify({ type: "event_msg", timestamp: "2026-09-07T00:00:00.000Z",
        payload: { type: "token_count", info: { last_token_usage: usage, total_token_usage: usage } } }) + "\n");
    const call = await runLocalSync({
      auto: true, background: true, allLocalSources: true, publishAccount: true, nativeOnlyWsl: true,
    }, {
      tmpHome,
      queuePath: path.join(trackerDir, "queue.jsonl"),
      includeDeviceToken: false,
      syncContext: { home: tmpHome, scanSources: ["codex"] },
      spawnFactory: (calls) => (cmd, args, options) => {
        calls.push({ cmd, args: args[0] === "-e" ? [path.join(process.cwd(), "bin/tracker.js"), "sync", ...args.slice(3)] : args, options });
        return realSpawn(cmd, args, {
          ...options,
          env: {
            // Keep Windows process startup variables, but no inherited provider
            // paths, credentials, or cloud endpoint overrides.
            SystemRoot: process.env.SystemRoot || "",
            PATH: path.dirname(process.execPath),
            APPDATA: path.join(tmpHome, "AppData", "Roaming"),
            LOCALAPPDATA: path.join(tmpHome, "AppData", "Local"),
            XDG_DATA_HOME: path.join(tmpHome, ".local", "share"),
            TOKENTRACKER_WSL_MODE: options.env.TOKENTRACKER_WSL_MODE,
            TOKENTRACKER_AUTO_RETRY_NO_SPAWN: "1",
            TOKENTRACKER_LOCAL_SYNC_DEVICE_TOKEN: options.env.TOKENTRACKER_LOCAL_SYNC_DEVICE_TOKEN || "",
            TOKENTRACKER_DEVICE_TOKEN: options.env.TOKENTRACKER_DEVICE_TOKEN || "",
            TOKENTRACKER_INSFORGE_BASE_URL: options.env.TOKENTRACKER_INSFORGE_BASE_URL,
            TOKENTRACKER_INSFORGE_ANON_KEY: options.env.TOKENTRACKER_INSFORGE_ANON_KEY,
          },
        });
      },
    });
    assert.equal(call.options.env.TOKENTRACKER_WSL_MODE, "native-only");
    assert.ok(requests.every((request) => [
      "/functions/tokentracker-ingest", "/functions/tokentracker-telemetry", "/api/auth/refresh?client_type=mobile", "/functions/tokentracker-device-token-issue",
    ].includes(request.url)));
    const ingests = requests.filter((request) => request.url === "/functions/tokentracker-ingest");
    assert.equal(ingests.length, 1);
    assert.equal(ingests[0].headers.apikey, publicAnon);
    assert.equal(ingests[0].headers.authorization, "Bearer fixture-device-token");
    const queueState = JSON.parse(fs.readFileSync(path.join(trackerDir, "queue.state.json"), "utf8"));
    assert.ok(queueState.offset > 0, "successful ingest acknowledges the local queue");
    const throttle = JSON.parse(fs.readFileSync(path.join(trackerDir, "upload.throttle.json"), "utf8"));
    assert.ok(throttle.nextAllowedAtMs <= throttle.lastSuccessMs + 60_000,
      "a self-hosted zero deadline retains only client jitter, not a hosted membership interval");
  } finally {
    if (savedBaseUrl === undefined) delete process.env.TOKENTRACKER_INSFORGE_BASE_URL; else process.env.TOKENTRACKER_INSFORGE_BASE_URL = savedBaseUrl;
    await new Promise((resolve) => backend.close(resolve));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("a sync that outlives the HTTP wait keeps running until it commits; only an account change stops it", async (t) => {
  const fixture = createCloudSyncHome("tokentracker-local-api-background-slow-");
  const savedBaseUrl = process.env.TOKENTRACKER_INSFORGE_BASE_URL;
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  const savedFetch = global.fetch;
  process.env.TOKENTRACKER_INSFORGE_BASE_URL = "https://cloud.example";
  process.env.HOME = fixture.tmpHome;
  process.env.USERPROFILE = fixture.tmpHome;
  installDeviceTokenFetch([]);

  let child = null;
  const kills = [];
  let markSpawned;
  const spawned = new Promise((resolve) => { markSpawned = resolve; });
  const { mod, restore } = loadLocalApiWithSpawn(() => {
    child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    // A real SIGTERM ends the scan before it can commit its cursors.
    child.kill = (signal) => { kills.push(signal); process.nextTick(() => child.emit("close", null)); };
    markSpawned();
    return child;
  });

  try {
    const handler = mod.createLocalApiHandler({
      queuePath: path.join(fixture.trackerDir, "queue.jsonl"),
      trackerDataDir: fixture.trackerDir,
    });
    const localAuthToken = await getLocalAuthToken(handler);
    const post = (pathname, body) => {
      const res = createResponse();
      const done = handler(
        createRequest({ method: "POST", headers: { "x-tokentracker-local-auth": localAuthToken }, body: JSON.stringify(body) }),
        res,
        new URL(`http://127.0.0.1${pathname}`),
      );
      return { res, done };
    };

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sync = post("/functions/tokentracker-local-sync", {
      auto: true, background: true, allLocalSources: true, publishAccount: true,
    });
    await spawned;
    t.mock.timers.tick(120_000);
    assert.equal(await sync.done, true);
    assert.equal(sync.res.statusCode, 503);
    assert.equal(JSON.parse(sync.res.body.toString("utf8")).code, "SYNC_RUNNING");
    assert.deepEqual(kills, [], "the caller's wait window must not kill the scan");

    // The publishing child still carries the old account's device token, so an
    // account change after the response must still terminate it.
    const pref = post("/functions/tokentracker-cloud-sync-pref", { enabled: false });
    assert.equal(await pref.done, true);
    assert.equal(pref.res.statusCode, 200);
    assert.deepEqual(kills, ["SIGTERM"]);
  } finally {
    restore();
    global.fetch = savedFetch;
    if (savedBaseUrl === undefined) delete process.env.TOKENTRACKER_INSFORGE_BASE_URL;
    else process.env.TOKENTRACKER_INSFORGE_BASE_URL = savedBaseUrl;
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    fs.rmSync(fixture.tmpHome, { recursive: true, force: true });
  }
});

test("local-sync reports owner_synced when a prior upload for the same owner succeeded despite new pending rows", async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-owner-synced-"));
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  const savedBaseUrl = process.env.TOKENTRACKER_INSFORGE_BASE_URL;
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  const trackerDir = path.join(tmpHome, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  const baseUrl = "https://fixture.test";
  process.env.TOKENTRACKER_INSFORGE_BASE_URL = baseUrl;
  const ownerId = "00000000-0000-4000-8000-000000000003";
  const deviceId = "00000000-0000-4000-8000-000000000002";
  bindFixtureInstance(trackerDir, baseUrl, { deviceToken: "fixture", deviceTokenBaseUrl: baseUrl, user_id: ownerId });
  fs.writeFileSync(path.join(trackerDir, "cloud-sync-pref.json"), JSON.stringify({ enabled: true }));
  fs.writeFileSync(path.join(trackerDir, "cloud-upload-owner.json"), JSON.stringify({ ownerId, baseUrl }));
  const queuePath = path.join(trackerDir, "queue.jsonl");
  fs.writeFileSync(queuePath, JSON.stringify({ source: "codex", model: "m", hour_start: "2026-12-21T05:00:00Z", total_tokens: 10 }) + "\n");
  fs.writeFileSync(path.join(trackerDir, "queue.state.json"), JSON.stringify({ offset: 0, cloudBaselineOffset: 0 }));
  fs.writeFileSync(path.join(trackerDir, "upload.throttle.json"), JSON.stringify({
    version: 1,
    lastSuccessMs: Date.now() - 60_000,
    lastSuccessAttemptId: "prior-bg-sync",
    nextAllowedAtMs: Date.now() + 600_000,
    lastErrorStatus: 0,
  }));

  t.mock.method(global, "fetch", async (url) => {
    assert.ok(String(url).endsWith("/functions/tokentracker-device-token-issue"));
    return Response.json({
      token: "issued-device-token",
      device_id: deviceId,
      issued_at: new Date().toISOString(),
      user_id: ownerId,
    });
  });

  const calls = [];
  const { mod, restore } = loadLocalApiWithSpawn(createSuccessfulSpawn(calls, async () => {}));
  try {
    const handler = mod.createLocalApiHandler({ queuePath, trackerDataDir: trackerDir });
    const localAuthToken = await getLocalAuthToken(handler);
    const post = async (pathname, body, headers = {}) => {
      const res = createResponse();
      await handler(
        createRequest({
          method: "POST",
          headers: { "x-tokentracker-local-auth": localAuthToken, ...headers },
          body: JSON.stringify(body),
        }),
        res,
        new URL(`http://127.0.0.1${pathname}`),
      );
      return { statusCode: res.statusCode, body: JSON.parse(res.body) };
    };
    const jwt = `e30.${Buffer.from(JSON.stringify({ sub: ownerId })).toString("base64url")}.sig`;
    const session = await post(
      "/functions/tokentracker-cloud-session",
      { expectedOwnerId: ownerId, insforgeBaseUrl: baseUrl },
      { authorization: `Bearer ${jwt}` },
    );
    assert.equal(session.statusCode, 200);
    const syncBody = {
      auto: true,
      drain: true,
      cloudSessionId: session.body.session_id,
      expectedOwnerId: ownerId,
      insforgeBaseUrl: baseUrl,
    };

    const res = await post("/functions/tokentracker-local-sync", syncBody);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.uploaded, false);
    assert.equal(res.body.pending, true);
    assert.equal(res.body.owner_synced, true);

    // Throttled (429) after a prior same-owner success still preserves readiness.
    fs.writeFileSync(path.join(trackerDir, "upload.throttle.json"), JSON.stringify({
      version: 1,
      lastSuccessMs: Date.now() - 60_000,
      lastSuccessAttemptId: "prior-bg-sync",
      lastErrorStatus: 429,
    }));
    assert.equal((await post("/functions/tokentracker-local-sync", syncBody)).body.owner_synced, true);

    // Non-429 auth/membership error suppresses readiness.
    fs.writeFileSync(path.join(trackerDir, "upload.throttle.json"), JSON.stringify({
      version: 1,
      lastSuccessMs: Date.now() - 60_000,
      lastSuccessAttemptId: "prior-bg-sync",
      lastErrorStatus: 403,
    }));
    assert.equal((await post("/functions/tokentracker-local-sync", syncBody)).body.owner_synced, false);

    // A different owner must not inherit readiness from ownerId's prior upload.
    fs.writeFileSync(path.join(trackerDir, "upload.throttle.json"), JSON.stringify({
      version: 1,
      lastSuccessMs: Date.now() - 60_000,
      lastSuccessAttemptId: "prior-bg-sync",
      lastErrorStatus: 0,
    }));
    fs.writeFileSync(path.join(trackerDir, "cloud-upload-owner.json"), JSON.stringify({ ownerId: "other-user", baseUrl }));
    assert.equal((await post("/functions/tokentracker-local-sync", syncBody)).body.owner_synced, false);

    // An in-flight cloud usage reset must suppress owner_synced until replay completes.
    fs.writeFileSync(path.join(trackerDir, "cloud-upload-owner.json"), JSON.stringify({ ownerId, baseUrl }));
    fs.writeFileSync(path.join(trackerDir, "cloud-usage-reset.json"), JSON.stringify({
      version: 1,
      operationId: "00000000-0000-4000-8000-000000000001",
      deviceId,
      ownerId,
      baseUrl,
      phase: "uploading",
    }));
    const resetting = await post("/functions/tokentracker-local-sync", syncBody);
    assert.equal(resetting.statusCode, 200);
    assert.equal(resetting.body.owner_synced, false);
    fs.unlinkSync(path.join(trackerDir, "cloud-usage-reset.json"));
  } finally {
    restore();
    if (savedBaseUrl === undefined) delete process.env.TOKENTRACKER_INSFORGE_BASE_URL;
    else process.env.TOKENTRACKER_INSFORGE_BASE_URL = savedBaseUrl;
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("auto drain hitting SYNC_UPLOAD_BACKOFF still reports owner_synced only for verified healthy same-owner state", async (t) => {
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  const savedBaseUrl = process.env.TOKENTRACKER_INSFORGE_BASE_URL;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "tt-owner-backoff-"));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  const trackerDir = path.join(tmpHome, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  const baseUrl = "https://fixture.test";
  process.env.TOKENTRACKER_INSFORGE_BASE_URL = baseUrl;
  const ownerId = "00000000-0000-4000-8000-000000000003";
  const deviceId = "00000000-0000-4000-8000-000000000002";
  bindFixtureInstance(trackerDir, baseUrl, { deviceToken: "fixture", deviceTokenBaseUrl: baseUrl, user_id: ownerId });
  fs.writeFileSync(path.join(trackerDir, "cloud-sync-pref.json"), JSON.stringify({ enabled: true }));
  fs.writeFileSync(path.join(trackerDir, "cloud-upload-owner.json"), JSON.stringify({ ownerId, baseUrl }));
  const queuePath = path.join(trackerDir, "queue.jsonl");
  fs.writeFileSync(queuePath, JSON.stringify({ source: "codex", model: "m", hour_start: "2026-12-21T05:00:00Z", total_tokens: 10 }) + "\n");
  fs.writeFileSync(path.join(trackerDir, "queue.state.json"), JSON.stringify({ offset: 0, cloudBaselineOffset: 0 }));
  const nextAllowedAtMs = Date.now() + 600_000;
  const healthyThrottle = {
    version: 1,
    lastSuccessMs: Date.now() - 60_000,
    lastSuccessAttemptId: "prior-bg-sync",
    nextAllowedAtMs,
    lastErrorStatus: 0,
  };
  fs.writeFileSync(path.join(trackerDir, "upload.throttle.json"), JSON.stringify(healthyThrottle));

  t.mock.method(global, "fetch", async (url) => {
    assert.ok(String(url).endsWith("/functions/tokentracker-device-token-issue"));
    return Response.json({
      token: "issued-device-token",
      device_id: deviceId,
      issued_at: new Date().toISOString(),
      user_id: ownerId,
    });
  });

  const { EventEmitter } = require("node:events");
  const failingSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    process.nextTick(() => {
      child.stderr.emit("data", "Error: Cloud upload is backed off; retry after the current upload cooldown\n");
      child.emit("close", 1);
    });
    return child;
  };
  const { mod, restore } = loadLocalApiWithSpawn(failingSpawn);
  try {
    const handler = mod.createLocalApiHandler({ queuePath, trackerDataDir: trackerDir });
    const localAuthToken = await getLocalAuthToken(handler);
    const post = async (pathname, body, headers = {}) => {
      const res = createResponse();
      await handler(
        createRequest({
          method: "POST",
          headers: { "x-tokentracker-local-auth": localAuthToken, ...headers },
          body: JSON.stringify(body),
        }),
        res,
        new URL(`http://127.0.0.1${pathname}`),
      );
      return { statusCode: res.statusCode, body: JSON.parse(res.body) };
    };
    const jwt = `e30.${Buffer.from(JSON.stringify({ sub: ownerId })).toString("base64url")}.sig`;
    const session = await post(
      "/functions/tokentracker-cloud-session",
      { expectedOwnerId: ownerId, insforgeBaseUrl: baseUrl },
      { authorization: `Bearer ${jwt}` },
    );
    assert.equal(session.statusCode, 200);
    const syncBody = {
      auto: true,
      drain: true,
      cloudSessionId: session.body.session_id,
      expectedOwnerId: ownerId,
      insforgeBaseUrl: baseUrl,
    };

    const ok = await post("/functions/tokentracker-local-sync", syncBody);
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.uploaded, false);
    assert.equal(ok.body.pending, true);
    assert.equal(ok.body.throttled, true);
    assert.equal(ok.body.owner_synced, true);
    assert.equal(ok.body.next_allowed_at, new Date(nextAllowedAtMs).toISOString());

    // Manual drain must keep surfacing the failure instead of converting it to 200.
    const manual = await post("/functions/tokentracker-local-sync", { ...syncBody, auto: false });
    assert.notEqual(manual.statusCode, 200);

    // Native background publication must keep surfacing 429 during cooldown.
    const nativeBg = await post("/functions/tokentracker-local-sync", {
      auto: true,
      background: true,
      publishAccount: true,
      drain: true,
    });
    assert.equal(nativeBg.statusCode, 429);
    assert.equal(nativeBg.body.code, "SYNC_UPLOAD_BACKOFF");

    // Non-429 error during backoff must fail closed.
    fs.writeFileSync(path.join(trackerDir, "upload.throttle.json"), JSON.stringify({
      ...healthyThrottle,
      lastErrorStatus: 403,
      backoffUntilMs: nextAllowedAtMs,
    }));
    const forbidden = await post("/functions/tokentracker-local-sync", syncBody);
    assert.equal(forbidden.statusCode, 429);
    assert.equal(forbidden.body.code, "SYNC_UPLOAD_BACKOFF");

    // Different owner during backoff must fail closed.
    fs.writeFileSync(path.join(trackerDir, "upload.throttle.json"), JSON.stringify(healthyThrottle));
    fs.writeFileSync(path.join(trackerDir, "cloud-upload-owner.json"), JSON.stringify({ ownerId: "other-user", baseUrl }));
    const wrongOwner = await post("/functions/tokentracker-local-sync", syncBody);
    assert.equal(wrongOwner.statusCode, 429);
    assert.equal(wrongOwner.body.code, "SYNC_UPLOAD_BACKOFF");

    // In-flight reset during backoff must fail closed.
    fs.writeFileSync(path.join(trackerDir, "cloud-upload-owner.json"), JSON.stringify({ ownerId, baseUrl }));
    fs.writeFileSync(path.join(trackerDir, "cloud-usage-reset.json"), JSON.stringify({
      version: 1,
      operationId: "00000000-0000-4000-8000-000000000001",
      deviceId,
      ownerId,
      baseUrl,
      phase: "uploading",
    }));
    const resetting = await post("/functions/tokentracker-local-sync", syncBody);
    assert.equal(resetting.statusCode, 429);
    assert.equal(resetting.body.code, "SYNC_UPLOAD_BACKOFF");
  } finally {
    restore();
    if (savedBaseUrl === undefined) delete process.env.TOKENTRACKER_INSFORGE_BASE_URL;
    else process.env.TOKENTRACKER_INSFORGE_BASE_URL = savedBaseUrl;
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
