const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { test } = require("node:test");
const vm = require("node:vm");

const {
  createLocalApiHandler,
  normalizeLocalHostAlias,
  parseLocalHosts,
  isLoopbackHostname,
  hasAllowedLoopbackOrigin,
  isAllowedHostHeader,
} = require("../src/lib/local-api");
const { normalizeInstanceBaseUrl } = require("../src/lib/runtime-config");
const esbuild = require("esbuild");

function loadFrontendHostMode() {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "dashboard", "src", "lib", "host-mode.ts"),
    "utf8",
  );
  const { code } = esbuild.transformSync(source, { loader: "ts", format: "cjs" });
  const mod = { exports: {} };
  const fn = new Function("exports", "module", code);
  fn(mod.exports, mod);
  return mod.exports;
}

function createRequest({ method = "GET", headers = {}, body } = {}) {
  const req = Readable.from(body != null ? [Buffer.from(body)] : []);
  req.method = method;
  req.headers = headers;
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

test("isLoopbackHostname accepts built-in IPv4/IPv6/localhost and RFC 6761 *.localhost", () => {
  for (const host of [
    "127.0.0.1",
    "::1",
    "[::1]",
    "localhost",
    "LOCALHOST",
    "localhost.",
    "tokentracker.localhost",
    "TOKENTRACKER.LOCALHOST",
    "tokentracker.localhost.",
    "a.b.localhost",
    "123.localhost",
    "my-app-1.localhost",
  ]) {
    assert.equal(isLoopbackHostname(host), true, `expected ${host} to be accepted`);
  }
});

test("isLoopbackHostname rejects malformed *.localhost, non-loopback, LAN, tailnet, and production hosts", () => {
  const longLabel = "a".repeat(64);
  const longHost = `${"a.".repeat(123)}localhost`;
  for (const host of [
    "",
    "   ",
    null,
    undefined,
    123,
    ".localhost",
    "..localhost",
    "foo..localhost",
    "tokentracker.localhost..",
    "localhost.evil.com",
    "evil-localhost",
    "notlocalhost",
    "foo@bar.localhost",
    "tokentracker.localhost:7680",
    "-foo.localhost",
    "foo-.localhost",
    "foo_bar.localhost",
    `${longLabel}.localhost`,
    longHost,
    "192.168.1.50",
    "100.64.0.1",
    "127.0.0.2",
    "fe80::1",
    "mybox.ts.net",
    "tokentracker.cc",
    "www.tokentracker.cc",
    "tokentracker.local",
  ]) {
    assert.equal(isLoopbackHostname(host), false, `expected ${String(host)} to be rejected`);
  }
});

test("normalizeLocalHostAlias and parseLocalHosts validate aliases strictly and fail closed", () => {
  assert.equal(normalizeLocalHostAlias("tokentracker.local"), "tokentracker.local");
  assert.equal(normalizeLocalHostAlias(" TOKENTRACKER.LOCAL. "), "tokentracker.local");
  assert.equal(normalizeLocalHostAlias("tracker.home.arpa"), "tracker.home.arpa");
  assert.equal(normalizeLocalHostAlias("my-tracker"), "my-tracker");
  assert.equal(normalizeLocalHostAlias("127.0.0.1"), "127.0.0.1");
  assert.equal(normalizeLocalHostAlias("[::1]"), "::1");

  for (const invalid of [
    "",
    "  ",
    null,
    undefined,
    123,
    "192.168.1.50",
    "192.168.1.50.",
    "100.64.0.1",
    "10.0.0.5",
    "127.0.0.2",
    "*.local",
    "http://tokentracker.local",
    "https://tokentracker.local",
    "tokentracker.local:7680",
    "tokentracker.local/path",
    "tokentracker.local?a=1",
    "tokentracker.local#frag",
    "tokentracker.local\\path",
    "user@tokentracker.local",
    "bad host",
    "tokentracker.local\n",
    "tokentracker.cc",
    "www.tokentracker.cc",
    "tokentracker.cc.",
    "-bad.local",
    "bad-.local",
    "foo..bar",
    ".leadingdot",
    "trailing..dot..",
    "fe80::1",
  ]) {
    assert.equal(normalizeLocalHostAlias(invalid), null, `expected ${String(invalid)} -> null`);
  }

  assert.deepEqual(
    parseLocalHosts("tokentracker.local, 192.168.1.50, TOKENTRACKER.LOCAL., tracker.dev, tokentracker.cc, *.local"),
    ["tokentracker.local", "tracker.dev"],
  );
  assert.deepEqual(
    parseLocalHosts(["tracker.dev", 42, null, "100.64.0.1", "TRACKER.DEV", "my-tracker"]),
    ["tracker.dev", "my-tracker"],
  );
  assert.deepEqual(parseLocalHosts(null), []);
  assert.deepEqual(parseLocalHosts(123), []);

  assert.equal(isLoopbackHostname("tokentracker.local", { localHosts: ["tokentracker.local"] }), true);
  assert.equal(isLoopbackHostname("TOKENTRACKER.LOCAL.", { localHosts: ["tokentracker.local"] }), true);
  assert.equal(isLoopbackHostname("192.168.1.50", { localHosts: ["192.168.1.50"] }), false);
  assert.equal(isLoopbackHostname("tokentracker.cc", { localHosts: ["tokentracker.cc"] }), false);
});

test("hasAllowedLoopbackOrigin validates all casing keys, http-only scheme, userinfo, and aliases", () => {
  // Absent headers remain allowed
  assert.equal(hasAllowedLoopbackOrigin({}), true);
  assert.equal(hasAllowedLoopbackOrigin({ origin: undefined, Origin: null, referer: undefined, Referer: null }), true);

  // Valid loopback and RFC 6761 *.localhost
  assert.equal(hasAllowedLoopbackOrigin({ origin: "http://tokentracker.localhost" }), true);
  assert.equal(hasAllowedLoopbackOrigin({ Origin: "http://TOKENTRACKER.LOCALHOST:7680" }), true);
  assert.equal(hasAllowedLoopbackOrigin({ referer: "http://a.b.localhost:7680/dashboard" }), true);
  assert.equal(hasAllowedLoopbackOrigin({ Referer: "http://[::1]:7680/settings" }), true);
  assert.equal(hasAllowedLoopbackOrigin({ origin: "http://127.0.0.1:7680" }), true);

  // Explicit empty, null, array, non-string, malformed
  for (const headers of [
    { origin: "" },
    { Origin: "" },
    { referer: "" },
    { Referer: "" },
    { origin: "null" },
    { Origin: "null" },
    { origin: ["http://localhost"] },
    { origin: 123 },
    { origin: "https://tokentracker.localhost" },
    { origin: "https://localhost:7680" },
    { origin: "http://localhost.evil.com" },
    { origin: "http://user@tokentracker.localhost" },
    { origin: "http://user:pass@localhost:7680" },
    { origin: "http://192.168.1.50:7680" },
    { origin: "http://mybox.ts.net:7680" },
    { origin: "file:///etc/passwd" },
    { origin: "javascript:alert(1)" },
    { origin: "http://tokentracker.localhost\n" },
    // Mixed-case duplicate headers must all be checked (no ?? short-circuiting)
    { origin: "http://127.0.0.1:7680", Origin: "https://evil.example" },
    { origin: "http://127.0.0.1:7680", Referer: "http://evil.example/" },
    { Origin: "http://tokentracker.localhost", referer: "https://tokentracker.localhost/" },
  ]) {
    assert.equal(hasAllowedLoopbackOrigin(headers), false, `expected reject for ${JSON.stringify(headers)}`);
  }

  // Configured alias
  assert.equal(hasAllowedLoopbackOrigin({ origin: "http://tokentracker.local" }), false);
  assert.equal(
    hasAllowedLoopbackOrigin({ origin: "http://tokentracker.local:7680" }, { localHosts: ["tokentracker.local"] }),
    true,
  );
  assert.equal(
    hasAllowedLoopbackOrigin({ origin: "https://tokentracker.local:7680" }, { localHosts: ["tokentracker.local"] }),
    false,
  );
});

test("isAllowedHostHeader validates Host and X-Forwarded-Host across all casing keys", () => {
  assert.equal(isAllowedHostHeader({}), true);
  assert.equal(isAllowedHostHeader({ host: "localhost:7680" }), true);
  assert.equal(isAllowedHostHeader({ Host: "127.0.0.1:7680" }), true);
  assert.equal(isAllowedHostHeader({ host: "[::1]:7680" }), true);
  assert.equal(isAllowedHostHeader({ host: "tokentracker.localhost" }), true);
  assert.equal(isAllowedHostHeader({ host: "TOKENTRACKER.LOCALHOST.:7680" }), true);
  assert.equal(isAllowedHostHeader({ "x-forwarded-host": "tokentracker.localhost, localhost:7680" }), true);
  assert.equal(
    isAllowedHostHeader(
      { host: "127.0.0.1:7680", "X-Forwarded-Host": "tokentracker.local" },
      { localHosts: ["tokentracker.local"] },
    ),
    true,
  );

  for (const headers of [
    { host: "" },
    { Host: "" },
    { host: ["localhost"] },
    { host: 123 },
    { host: "bad host" },
    { host: "evil:badport" },
    { host: "user@tokentracker.localhost" },
    { host: "tokentracker.localhost/path" },
    { host: "tokentracker.localhost?a=1" },
    { host: "tokentracker.localhost#frag" },
    { host: "tokentracker.localhost\\x" },
    { host: "tokentracker.localhost\r" },
    { host: "localhost.evil.com" },
    { host: "192.168.1.50:7680" },
    { host: "mybox.ts.net:7680" },
    { host: "localhost:7680", Host: "evil.example" },
    { "x-forwarded-host": "" },
    { "x-forwarded-host": "," },
    { "x-forwarded-host": "tokentracker.localhost, " },
    { "x-forwarded-host": ", tokentracker.localhost" },
    { "x-forwarded-host": "tokentracker.localhost, evil.example" },
    { "x-forwarded-host": "tokentracker.localhost", "X-Forwarded-Host": "evil.example" },
    { "x-forwarded-host": ["tokentracker.localhost"] },
  ]) {
    assert.equal(isAllowedHostHeader(headers), false, `expected reject for ${JSON.stringify(headers)}`);
  }
});

test("createLocalApiHandler resolves localHosts precedence, stays read-only on uninitialized dirs, and strips Set-Cookie Domain", async (t) => {
  const prevEnv = process.env.TOKENTRACKER_LOCAL_HOSTS;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.TOKENTRACKER_LOCAL_HOSTS;
    else process.env.TOKENTRACKER_LOCAL_HOSTS = prevEnv;
  });

  // 1. Uninitialized directory must remain completely empty after runtime-config & host check
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-loopback-uninit-"));
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
  delete process.env.TOKENTRACKER_LOCAL_HOSTS;

  const emptyHandler = createLocalApiHandler({ queuePath: path.join(emptyDir, "absent-queue.jsonl") });
  assert.equal(emptyHandler.isAllowedRequestHost({ host: "tokentracker.localhost:7680" }), true);
  assert.equal(emptyHandler.isAllowedRequestHost({ host: "tokentracker.local:7680" }), false);

  const rcRes = createResponse();
  await emptyHandler(createRequest({ method: "GET" }), rcRes, new URL("http://tokentracker.localhost/api/runtime-config.js"));
  assert.equal(rcRes.statusCode, 200);
  const rcCtx = { window: {} };
  vm.runInNewContext(rcRes.body.toString("utf8"), rcCtx);
  assert.equal(rcCtx.window.__TOKENTRACKER_RUNTIME_CONFIG__.localHosts, undefined);
  assert.deepEqual(fs.readdirSync(emptyDir), []);

  // 2. Config fallback -> Env override -> Explicit localHosts override (including [])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-loopback-prec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queuePath = path.join(dir, "queue.jsonl");
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ localHosts: ["cfg.local", "192.168.1.50"] }));

  const cfgHandler = createLocalApiHandler({ queuePath });
  assert.equal(cfgHandler.isAllowedRequestHost({ host: "cfg.local:7680" }), true);
  assert.equal(cfgHandler.isAllowedRequestHost({ host: "192.168.1.50:7680" }), false);

  // Runtime config exposes effective localHosts when non-empty
  const cfgRcRes = createResponse();
  await cfgHandler(createRequest({ method: "GET" }), cfgRcRes, new URL("http://cfg.local/api/runtime-config.js"));
  const cfgRcCtx = { window: {} };
  vm.runInNewContext(cfgRcRes.body.toString("utf8"), cfgRcCtx);
  assert.deepEqual(Array.from(cfgRcCtx.window.__TOKENTRACKER_RUNTIME_CONFIG__.localHosts), ["cfg.local"]);

  // Env overrides config.json
  process.env.TOKENTRACKER_LOCAL_HOSTS = "env.local";
  assert.equal(cfgHandler.isAllowedRequestHost({ host: "env.local:7680" }), true);
  assert.equal(cfgHandler.isAllowedRequestHost({ host: "cfg.local:7680" }), false);

  // Explicit [] overrides env and config.json
  const overrideEmptyHandler = createLocalApiHandler({ queuePath, localHosts: [] });
  assert.equal(overrideEmptyHandler.isAllowedRequestHost({ host: "env.local:7680" }), false);
  assert.equal(overrideEmptyHandler.isAllowedRequestHost({ host: "cfg.local:7680" }), false);
  assert.equal(overrideEmptyHandler.isAllowedRequestHost({ host: "tokentracker.localhost:7680" }), true);

  // Explicit non-empty overrides env and config.json
  const overrideHandler = createLocalApiHandler({ queuePath, localHosts: ["cli.local"] });
  assert.equal(overrideHandler.isAllowedRequestHost({ host: "cli.local:7680" }), true);
  assert.equal(overrideHandler.isAllowedRequestHost({ host: "env.local:7680" }), false);

  // Malformed config.json fails closed to []
  delete process.env.TOKENTRACKER_LOCAL_HOSTS;
  fs.writeFileSync(configPath, "{not-valid-json");
  assert.equal(cfgHandler.isAllowedRequestHost({ host: "cfg.local:7680" }), false);
  assert.equal(cfgHandler.isAllowedRequestHost({ host: "tokentracker.localhost:7680" }), true);
});

test("createLocalApiHandler accepts *.localhost & alias origins on auth/mutation endpoints and strips Set-Cookie Domain", async (t) => {
  const prevEnv = process.env.TOKENTRACKER_LOCAL_HOSTS;
  delete process.env.TOKENTRACKER_LOCAL_HOSTS;
  t.after(() => {
    if (prevEnv !== undefined) process.env.TOKENTRACKER_LOCAL_HOSTS = prevEnv;
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-loopback-auth-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const queuePath = path.join(dir, "queue.jsonl");

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Set-Cookie": "insforge_refresh_token=tok123; Domain=.insforge.app; Path=/; HttpOnly; SameSite=Lax",
    });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { upstream.closeAllConnections(); upstream.close(resolve); }));
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;
  const anonKey = "anon_" + "a".repeat(40);
  fs.writeFileSync(
    path.join(dir, "config.json"),
    JSON.stringify({ baseUrl: upstreamBase, anonKey, dashboardUrl: upstreamBase, localHosts: ["tokentracker.local"] }),
  );

  const handler = createLocalApiHandler({ queuePath });

  // Get local auth token
  const authRes = createResponse();
  await handler(createRequest({ method: "GET" }), authRes, new URL("http://tokentracker.localhost/api/local-auth"));
  const { token } = JSON.parse(authRes.body.toString("utf8"));

  // Local mutation allowed from *.localhost and configured alias, rejected from https / foreign / unconfigured
  for (const origin of ["http://tokentracker.localhost:7680", "http://tokentracker.local:7680"]) {
    const res = createResponse();
    await handler(
      createRequest({ method: "GET", headers: { "x-tokentracker-local-auth": token, origin } }),
      res,
      new URL("http://tokentracker.localhost/api/local-usage"),
    );
    assert.equal(res.statusCode, 200, `expected 200 for origin ${origin}`);
  }
  for (const origin of ["https://tokentracker.localhost", "http://192.168.1.50", "null"]) {
    const res = createResponse();
    await handler(
      createRequest({ method: "GET", headers: { "x-tokentracker-local-auth": token, origin } }),
      res,
      new URL("http://tokentracker.localhost/api/local-usage"),
    );
    assert.equal(res.statusCode, 401, `expected 401 for origin ${origin}`);
  }

  // Auth OPTIONS preflight allowed for *.localhost and configured alias
  for (const origin of ["http://tokentracker.localhost", "http://tokentracker.local:7680"]) {
    const res = createResponse();
    await handler(
      createRequest({ method: "OPTIONS", headers: { origin } }),
      res,
      new URL("http://tokentracker.localhost/api/auth/refresh"),
    );
    assert.equal(res.statusCode, 204);
  }
  const crossSiteRes = createResponse();
  await handler(
    createRequest({ method: "OPTIONS", headers: { origin: "http://tokentracker.localhost", "sec-fetch-site": "cross-site" } }),
    crossSiteRes,
    new URL("http://tokentracker.localhost/api/auth/refresh"),
  );
  assert.equal(crossSiteRes.statusCode, 403);

  // Auth proxy strips ; Domain=... instead of forcing ; Domain=localhost
  const signInRes = createResponse();
  await handler(
    createRequest({
      method: "POST",
      headers: { origin: "http://tokentracker.localhost", "x-tokentracker-instance": upstreamBase },
      body: "{}",
    }),
    signInRes,
    new URL("http://tokentracker.localhost/api/auth/sign-in"),
  );
  assert.equal(signInRes.statusCode, 200);
  const setCookie = signInRes.headers["set-cookie"];
  assert.equal(typeof setCookie, "string");
  assert.doesNotMatch(setCookie, /domain=/i);
  assert.match(setCookie, /^insforge_refresh_token=tok123;\s*Path=\/;\s*HttpOnly;\s*SameSite=Lax$/);
});

test("normalizeInstanceBaseUrl accepts http for RFC 6761 *.localhost while requiring https elsewhere", () => {
  assert.equal(normalizeInstanceBaseUrl("http://tokentracker.localhost:3000/"), "http://tokentracker.localhost:3000");
  assert.equal(normalizeInstanceBaseUrl("http://a.b.localhost:3000"), "http://a.b.localhost:3000");
  assert.equal(normalizeInstanceBaseUrl("http://TOKENTRACKER.LOCALHOST."), "http://tokentracker.localhost.");
  assert.equal(normalizeInstanceBaseUrl("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.equal(normalizeInstanceBaseUrl("http://[::1]:3000"), "http://[::1]:3000");
  assert.equal(normalizeInstanceBaseUrl("http://localhost:3000"), "http://localhost:3000");

  assert.equal(normalizeInstanceBaseUrl("http://localhost.evil.com"), null);
  assert.equal(normalizeInstanceBaseUrl("http://192.168.1.50:3000"), null);
  assert.equal(normalizeInstanceBaseUrl("http://tokentracker.local:3000"), null);
  assert.equal(normalizeInstanceBaseUrl("http://user:pass@tokentracker.localhost"), null);
  assert.equal(normalizeInstanceBaseUrl("https://tokentracker.local:3000"), "https://tokentracker.local:3000");
});

test("frontend host-mode.ts and backend local-api.js agree on adversarial hostnames including leading/trailing control chars", (t) => {
  const hostMode = loadFrontendHostMode();
  const prevWindow = globalThis.window;
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const corpus = [
    "127.0.0.1",
    "::1",
    "[::1]",
    "localhost",
    "LOCALHOST",
    "LocalHost.",
    "tokentracker.localhost",
    "TOKENTRACKER.LOCALHOST",
    "tokentracker.localhost.",
    "a.b.c.localhost",
    "xn--bcher-kva.localhost",
    `${"a".repeat(63)}.localhost`,
    `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.localhost`,
    `${"a".repeat(61)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.localhost`,
    `${"a".repeat(64)}.localhost`,
    ".localhost",
    "..localhost",
    "foo..localhost",
    "tokentracker.localhost..",
    "::ffff:127.0.0.1",
    "0.0.0.0",
    "127.0.0.2",
    "100.64.0.1",
    "192.168.1.1",
    "mybox.ts.net",
    "localhost.evil.com",
    "evil-localhost",
    "user@tokentracker.localhost",
    "tokentracker.localhost\u0000",
    "tokentracker.localhost\n",
    "\ntokentracker.localhost",
    "tokentracker.localhost\r",
    "tokentracker.localhost\t",
    "localhost\n",
    "lоcalhost",
  ];

  delete globalThis.window;
  for (const host of corpus) {
    const be = isLoopbackHostname(host);
    const fe = hostMode.isLoopbackHostname(host);
    assert.equal(fe, be, `frontend/backend mismatch on ${JSON.stringify(host)} (fe=${fe}, be=${be})`);
  }

  const rawAliases = ["tokentracker.local", "tokentracker.local\n", "\ttokentracker.local", "192.168.1.50"];
  globalThis.window = {
    location: { hostname: "localhost" },
    __TOKENTRACKER_RUNTIME_CONFIG__: { localHosts: rawAliases },
  };
  assert.deepEqual(hostMode.getConfiguredLocalHosts(), parseLocalHosts(rawAliases));
});
