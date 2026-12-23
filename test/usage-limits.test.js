const assert = require("node:assert/strict");
const { describe, it, afterEach } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const binaryProbe = process.platform === "win32" ? "where" : "which";

const {
  cacheExpiresAtMs,
  extractGeminiOauthClientCredentials,
  getUsageLimits,
  normalizePlanLabel,
  loadKimiCredentials,
  normalizeCursorUsageSummary,
  normalizeCursorSandUsageStatus,
  normalizeGeminiQuotaResponse,
  normalizeKimiUsageResponse,
  parseKiroUsageOutput,
  fetchKiroLimits,
  runCommand,
  resetUsageLimitsCache,
  USAGE_LIMITS_PROVIDER_IDS,
  fetchCopilotLimits,
  describeCopilotOtelStatus,
} = require("./helpers/usage-limits");
const { writeArkCodingPlanLimitsCache } = require("../src/lib/ark-coding-plan-limits");

// Match a fetch URL by host (exact or subdomain) rather than substring, so the
// filter can't be fooled by lookalike hosts — and so CodeQL's
// incomplete-url-substring-sanitization rule stays quiet.
function urlHostMatches(value, domain) {
  if (typeof value !== "string") return false;
  let host;
  try {
    host = new URL(value).hostname;
  } catch {
    return false;
  }
  return host === domain || host.endsWith(`.${domain}`);
}

describe("extractGeminiOauthClientCredentials", () => {
  it("finds OAuth constants from bundled Gemini CLI chunk files", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-gemini-bundle-"));
    try {
      const root = path.join(tmp, "lib", "node_modules", "@google", "gemini-cli");
      const bundleDir = path.join(root, "bundle");
      fs.mkdirSync(bundleDir, { recursive: true });
      const geminiPath = path.join(bundleDir, "gemini.js");
      fs.writeFileSync(geminiPath, "#!/usr/bin/env node\n", "utf8");
      fs.writeFileSync(
        path.join(bundleDir, "chunk-test.js"),
        [
          'var OAUTH_CLIENT_ID = "client.apps.googleusercontent.com";',
          'var OAUTH_CLIENT_SECRET = "secret-value";',
        ].join("\n"),
        "utf8",
      );

      const result = await extractGeminiOauthClientCredentials({
        commandRunner(command, args) {
          assert.equal(command, binaryProbe);
          assert.deepEqual(args, ["gemini"]);
          return { status: 0, stdout: `${geminiPath}\n` };
        },
      });

      assert.deepEqual(result, {
        clientId: "client.apps.googleusercontent.com",
        clientSecret: "secret-value",
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to nvm-installed Gemini when launchd PATH cannot find gemini", { skip: process.platform === "win32" && "Unix nvm layout and file symlinks" }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-gemini-nvm-"));
    try {
      const home = path.join(tmp, "home");
      const root = path.join(home, ".nvm", "versions", "node", "v22.21.1");
      const binDir = path.join(root, "bin");
      const bundleDir = path.join(root, "lib", "node_modules", "@google", "gemini-cli", "bundle");
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(bundleDir, { recursive: true });
      const geminiTarget = path.join(bundleDir, "gemini.js");
      const geminiLink = path.join(binDir, "gemini");
      fs.writeFileSync(geminiTarget, "#!/usr/bin/env node\n", "utf8");
      fs.symlinkSync("../lib/node_modules/@google/gemini-cli/bundle/gemini.js", geminiLink);
      fs.writeFileSync(
        path.join(bundleDir, "chunk-test.js"),
        [
          'var OAUTH_CLIENT_ID = "fallback-client.apps.googleusercontent.com";',
          'var OAUTH_CLIENT_SECRET = "fallback-secret";',
        ].join("\n"),
        "utf8",
      );

      const result = await extractGeminiOauthClientCredentials({
        home,
        commandRunner() {
          return { status: 1, stdout: "" };
        },
      });

      assert.deepEqual(result, {
        clientId: "fallback-client.apps.googleusercontent.com",
        clientSecret: "fallback-secret",
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to the public Gemini CLI OAuth client when gemini-cli is not installed (issue #224)", async () => {
    // Reproduces the native-Antigravity ("agy") case: no `gemini` on PATH and
    // no gemini-cli bundle under home. Previously this returned null and the
    // token refresh threw "Could not find Gemini CLI OAuth configuration".
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-gemini-none-"));
    try {
      const home = path.join(tmp, "home");
      fs.mkdirSync(home, { recursive: true });

      const result = await extractGeminiOauthClientCredentials({
        home,
        commandRunner() {
          return { status: 1, stdout: "" };
        },
      });

      assert.ok(result, "expected a fallback credential, not null");
      assert.equal(
        result.clientId,
        "681255809395-oo8ft2oprdrnp9e3aqf6av3hmdib135j.apps.googleusercontent.com",
      );
      assert.ok(
        typeof result.clientSecret === "string" && result.clientSecret.length > 0,
        "expected a non-empty client secret",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("getUsageLimits gemini no-creds", () => {
  it("returns configured:false when no gemini credentials exist", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-gemini-none-"));
    try {
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() { return { status: 1, stdout: "" }; },
        commandRunner() { return { status: 1, stdout: "" }; },
        fetchImpl() { return new Promise(() => {}); },
      });

      assert.equal(result.gemini.configured, false);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("stays configured when credentials exist but the gemini binary is not on PATH (issue #224)", async () => {
    // Regression: a `which gemini` guard must not hide the card for an
    // authenticated user on a minimal launchd PATH where `gemini` isn't found.
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-gemini-nobin-"));
    try {
      const geminiDir = path.join(tmp, ".gemini");
      fs.mkdirSync(geminiDir, { recursive: true });
      fs.writeFileSync(
        path.join(geminiDir, "oauth_creds.json"),
        JSON.stringify({ access_token: "tok", expiry_date: Date.now() + 3_600_000 }),
      );

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() { return { status: 1, stdout: "" }; },
        commandRunner() { return { status: 1, stdout: "" }; }, // no `gemini` on PATH
        fetchImpl() { return Promise.resolve({ ok: false, status: 500, async json() { return {}; }, async text() { return ""; } }); },
      });

      assert.notEqual(result.gemini.configured, false);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it("does not use Antigravity credentials, RPCs, or a previous quota cache", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-antigravity-quota-"));
  t.after(() => {
    resetUsageLimitsCache();
    fs.rmSync(home, { recursive: true, force: true });
  });
  resetUsageLimitsCache();

  const geminiDir = path.join(home, ".gemini");
  fs.mkdirSync(geminiDir);
  const credentialPath = path.join(geminiDir, "jetski-standalone-oauth-token");
  const credential = JSON.stringify({ token: {
    access_token: "fixture-access",
    refresh_token: "fixture-refresh",
    expiry: "2020-01-01T00:00:00Z",
  } });
  fs.writeFileSync(credentialPath, credential);
  const trackerDir = path.join(home, ".tokentracker", "tracker");
  fs.mkdirSync(trackerDir, { recursive: true });
  const now = new Date("2026-12-02T00:00:00Z");
  fs.writeFileSync(path.join(trackerDir, "usage-limits-cache.json"), JSON.stringify({
    cached_at: now.toISOString(),
    antigravity: {
      configured: true,
      primary_window: { used_percent: 30, reset_at: "2026-12-06T00:00:00Z" },
    },
  }));
  const calls = [];
  const result = await getUsageLimits({
    home,
    trackerDir,
    now,
    platform: "linux",
    env: {},
    forceRefresh: true,
    hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "antigravity"),
    fetchImpl(url) { calls.push(String(url)); return { ok: false, status: 404 }; },
    commandRunner(command) { calls.push(command); return { status: 1, stdout: "" }; },
    securityRunner() { calls.push("Keychain"); return { status: 1, stdout: "" }; },
    secretToolRunner() { calls.push("Secret Service"); return { status: 1, stdout: "" }; },
    requestFn() { calls.push("local RPC"); },
  });

  assert.deepEqual(calls, []);
  assert.deepEqual(result.antigravity, { configured: false, limits_status: "not_installed" });
  assert.equal(fs.readFileSync(credentialPath, "utf8"), credential);
});

function makeFakeCodexJwt(planType) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_plan_type: planType },
    }),
  ).toString("base64url");
  return `${header}.${payload}.`;
}

function writeCodexAuth(tmp, planType = "plus", extraTokens = {}) {
  const codexHome = path.join(tmp, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify({
      tokens: {
        access_token: makeFakeCodexJwt(planType),
        id_token: makeFakeCodexJwt(planType),
        ...extraTokens,
      },
    }),
  );
}

function inactiveRunner() {
  return { status: 1, stdout: "" };
}

function makeCopilotTestToken() {
  return ["gho", "1234567890abcdef1234567890abcdef1234"].join("_");
}

function copilotTokenHex(token = makeCopilotTestToken()) {
  return Buffer.from(token, "utf8").toString("hex");
}

describe("fetchCopilotLimits", () => {
  it("detects VS Code Copilot files under .copilot-otel", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-copilot-otel-status-"));
    try {
      const chatDir = path.join(tmp, ".copilot-otel");
      fs.mkdirSync(chatDir, { recursive: true });
      fs.writeFileSync(path.join(chatDir, "copilot.jsonl"), "", "utf8");

      const result = describeCopilotOtelStatus({ home: tmp, env: { HOME: tmp } });
      assert.equal(result.otel_has_files, true);
      assert.deepEqual(result.otel_default_dirs, [
        path.join(tmp, ".copilot", "otel"),
        chatDir,
      ]);
      assert.deepEqual(result.otel_detected_paths, [
        path.join(chatDir, "copilot.jsonl"),
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fetches Copilot limits with a schema-v0 auth.db token", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-copilot-limits-v0-"));
    try {
      const token = makeCopilotTestToken();
      let observedAuthorization = "";
      const result = await fetchCopilotLimits({
        home: tmp,
        platform: "darwin",
        async sqliteReader() {
          await Promise.resolve();
          return [{
            auth_authority: "github.com",
            token_schema_version: 0,
            token_hex: copilotTokenHex(token),
          }];
        },
        securityRunner() {
          assert.fail("schema-v0 Copilot tokens must not require keychain access");
        },
        fetchImpl(url, options) {
          assert.equal(url, "https://api.github.com/copilot_internal/user");
          observedAuthorization = options?.headers?.Authorization || "";
          return Promise.resolve({
            ok: true,
            status: 200,
            async json() {
              return {
                copilot_plan: "individual",
                quota_reset_date: "2026-07-09",
                quota_snapshots: {
                  premium_interactions: {
                    entitlement: 100,
                    remaining: 75,
                    percent_remaining: 75,
                  },
                  chat: {
                    entitlement: 200,
                    remaining: 100,
                    percent_remaining: 50,
                  },
                },
              };
            },
          });
        },
      });

      assert.equal(observedAuthorization, `token ${token}`);
      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.equal(result.plan_name, "Individual");
      assert.equal(result.primary_window.used_percent, 25);
      assert.equal(result.primary_window.reset_at, "2026-07-09T00:00:00.000Z");
      assert.equal(result.secondary_window.used_percent, 50);
      assert.equal(result.secondary_window.reset_at, "2026-07-09T00:00:00.000Z");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not call the Copilot API for non-darwin encrypted auth.db rows", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-copilot-limits-linux-encrypted-"));
    try {
      let readerCalled = false;
      const result = await fetchCopilotLimits({
        home: tmp,
        platform: "linux",
        async sqliteReader() {
          readerCalled = true;
          return [{
            auth_authority: "github.com",
            token_schema_version: 1,
            token_hex: "00",
          }];
        },
        securityRunner() {
          assert.fail("non-darwin encrypted Copilot rows must not read keychain");
        },
        fetchImpl() {
          assert.fail("no token should mean no Copilot API request");
        },
      });

      assert.equal(readerCalled, true);
      assert.equal(result.configured, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

const CODEX_WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RESET_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

function isCodexResetCreditsUrl(url) {
  return url === CODEX_RESET_CREDITS_URL;
}

function codexResetCreditsResponse(body = { available_count: null, total_earned_count: null, credits: [] }) {
  return Promise.resolve({
    ok: true,
    status: 200,
    json: async () => body,
  });
}

function pendingUnlessCodexReset(url) {
  if (isCodexResetCreditsUrl(url)) return codexResetCreditsResponse();
  return new Promise(() => {});
}

describe("getUsageLimits claude data-age fields (stale + cached_at)", () => {
  const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

  function writeClaudeCreds(home, token) {
    const dir = path.join(home, ".claude");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: token } }),
    );
  }

  it("stamps a live Claude read with stale:false and a fresh cached_at", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-live-"));
    try {
      writeClaudeCreds(tmp, "sk-ant-oauth-live");
      const before = Date.now();
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 2000,
        securityRunner() { return { status: 1, stdout: "" }; },
        commandRunner() { return { status: 1, stdout: "" }; },
        fetchImpl(url) {
          if (url === CLAUDE_USAGE_URL) {
            return Promise.resolve({
              ok: true,
              status: 200,
              headers: { get: () => null },
              json: async () => ({
                five_hour: { utilization: 7, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
                seven_day: { utilization: 40, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
              }),
            });
          }
          return Promise.reject(new Error("unmocked"));
        },
      });

      assert.equal(result.claude.configured, true);
      assert.equal(result.claude.error, null);
      assert.equal(result.claude.stale, false, "a live read must be marked fresh");
      assert.ok(result.claude.cached_at, "live read must carry a cached_at stamp");
      const cachedMs = Date.parse(result.claude.cached_at);
      assert.ok(
        cachedMs >= before && cachedMs <= Date.now() + 1000,
        "cached_at must be stamped at fetch time",
      );
      assert.equal(
        result.claude.retry_at,
        undefined,
        "a successful live read clears the cooldown, so no retry_at is exposed",
      );
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves the disk cache with stale:true and its original cached_at when the live read 429s", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-stale-"));
    try {
      writeClaudeCreds(tmp, "sk-ant-oauth-stale");
      // Seed a last-successful snapshot ~1h old (older than the 10-min fresh TTL, so a
      // live call is still attempted) with a still-future reset (so the window stays usable).
      const cacheDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(cacheDir, { recursive: true });
      const seededCachedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      fs.writeFileSync(
        path.join(cacheDir, "claude-usage-limits-cache.json"),
        JSON.stringify({
          claude: {
            five_hour: { utilization: 55, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
            seven_day: null,
            seven_day_opus: null,
            weekly_scoped: null,
            extra_usage: null,
            cached_at: seededCachedAt,
          },
        }),
      );

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 2000,
        securityRunner() { return { status: 1, stdout: "" }; },
        commandRunner() { return { status: 1, stdout: "" }; },
        fetchImpl(url) {
          if (url === CLAUDE_USAGE_URL) {
            return Promise.resolve({
              ok: false,
              status: 429,
              headers: { get: (k) => (k === "retry-after" ? "3600" : null) },
              json: async () => ({}),
            });
          }
          return Promise.reject(new Error("unmocked"));
        },
      });

      assert.equal(result.claude.configured, true);
      assert.equal(result.claude.error, null, "stale cache must be served instead of a red error");
      assert.equal(result.claude.stale, true, "cache fallback must be marked stale");
      assert.equal(result.claude.cached_at, seededCachedAt, "stale read must preserve the original cached_at");
      assert.equal(result.claude.five_hour.utilization, 55);
      assert.ok(result.claude.retry_at, "an active cooldown must expose retry_at for the client");
      const retryMs = Date.parse(result.claude.retry_at);
      assert.ok(retryMs > Date.now(), "retry_at must be a future instant");
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("getUsageLimits reads Claude Code's cached usage", () => {
  const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
  const ACCOUNT = "11111111-2222-4333-8444-555555555555";

  function writeClaudeCreds(home, token) {
    const dir = path.join(home, ".claude");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token } }));
  }

  /** Write Claude Code's global config with a cached /api/oauth/usage body. */
  function writeClaudeCodeConfig(dir, {
    fetchedAtMs,
    fiveHour,
    cachedAccount = ACCOUNT,
    currentAccount = ACCOUNT,
    fiveHourResetMs = Date.now() + 3_600_000,
    sevenDayResetMs = Date.now() + 86_400_000,
  }) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude.json"), JSON.stringify({
      oauthAccount: { accountUuid: currentAccount },
      cachedUsageUtilization: {
        fetchedAtMs,
        accountUuid: cachedAccount,
        utilization: {
          five_hour: { utilization: fiveHour, resets_at: new Date(fiveHourResetMs).toISOString() },
          seven_day: { utilization: 12, resets_at: new Date(sevenDayResetMs).toISOString() },
          limits: [],
        },
      },
    }));
  }

  function writeOwnCache(home, { cachedAt, fiveHour }) {
    const cacheDir = path.join(home, ".tokentracker", "tracker");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "claude-usage-limits-cache.json"), JSON.stringify({
      claude: {
        five_hour: { utilization: fiveHour, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
        seven_day: null, seven_day_opus: null, weekly_scoped: null, extra_usage: null,
        cached_at: cachedAt,
      },
    }));
  }

  /** Run getUsageLimits on Linux with Claude's usage endpoint answering via `claudeResponse`. */
  async function run(home, claudeResponse, extra = {}) {
    return getUsageLimits({
      home,
      platform: "linux",
      providerTimeoutMs: 2000,
      securityRunner() { return { status: 1, stdout: "" }; },
      commandRunner() { return { status: 1, stdout: "" }; },
      fetchImpl(url) {
        if (url === CLAUDE_USAGE_URL) return claudeResponse();
        return Promise.reject(new Error("unmocked"));
      },
      ...extra,
    });
  }

  const rateLimited = () => Promise.resolve({
    ok: false,
    status: 429,
    headers: { get: (k) => (k === "retry-after" ? "3600" : null) },
    json: async () => ({}),
  });

  it("serves Claude Code's newer cached read instead of our older cache when the live read 429s", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-code-cache-"));
    try {
      writeClaudeCreds(tmp, "sk-ant-oauth-cc-cache");
      writeOwnCache(tmp, { cachedAt: new Date(Date.now() - 15 * 3_600_000).toISOString(), fiveHour: 80 });
      const fetchedAtMs = Date.now() - 60 * 60 * 1000;
      writeClaudeCodeConfig(tmp, { fetchedAtMs, fiveHour: 5 });

      const result = await run(tmp, rateLimited);

      assert.equal(result.claude.error, null);
      assert.equal(result.claude.stale, true);
      assert.equal(result.claude.five_hour.utilization, 5);
      assert.equal(result.claude.seven_day.utilization, 12);
      assert.equal(result.claude.cached_at, new Date(fetchedAtMs).toISOString());
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("skips the usage API while Claude Code's cached read is within the fresh TTL", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-code-fresh-"));
    try {
      writeClaudeCreds(tmp, "sk-ant-oauth-cc-fresh");
      writeClaudeCodeConfig(tmp, { fetchedAtMs: Date.now() - 2 * 60 * 1000, fiveHour: 33 });
      let calls = 0;

      const result = await run(tmp, () => { calls += 1; return rateLimited(); });

      assert.equal(calls, 0, "a fresh Claude Code read must not spend another usage request");
      assert.equal(result.claude.error, null);
      assert.equal(result.claude.stale, false);
      assert.equal(result.claude.five_hour.utilization, 33);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores Claude Code's cached read when it belongs to another account", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-code-account-"));
    try {
      writeClaudeCreds(tmp, "sk-ant-oauth-cc-account");
      const ownCachedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
      writeOwnCache(tmp, { cachedAt: ownCachedAt, fiveHour: 70 });
      writeClaudeCodeConfig(tmp, {
        fetchedAtMs: Date.now() - 60 * 1000,
        fiveHour: 1,
        cachedAccount: "99999999-2222-4333-8444-555555555555",
      });

      const result = await run(tmp, rateLimited);

      assert.equal(result.claude.five_hour.utilization, 70);
      assert.equal(result.claude.cached_at, ownCachedAt);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("stays on the token's profile and ignores a $CLAUDE_CONFIG_DIR copy", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-code-configdir-"));
    try {
      writeClaudeCreds(tmp, "sk-ant-oauth-cc-configdir");
      const ownCachedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
      writeOwnCache(tmp, { cachedAt: ownCachedAt, fiveHour: 70 });
      // The token comes from the default profile, so another profile's cache must not be used.
      const configDir = path.join(tmp, "alt-claude");
      writeClaudeCodeConfig(configDir, { fetchedAtMs: Date.now() - 60 * 1000, fiveHour: 21 });

      const result = await run(tmp, rateLimited, { env: { CLAUDE_CONFIG_DIR: configDir } });

      assert.equal(result.claude.five_hour.utilization, 70);
      assert.equal(result.claude.cached_at, ownCachedAt);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps an older usable cache when Claude Code's newer read has only expired windows", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-code-expired-"));
    try {
      writeClaudeCreds(tmp, "sk-ant-oauth-cc-expired");
      const ownCachedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
      writeOwnCache(tmp, { cachedAt: ownCachedAt, fiveHour: 64 });
      writeClaudeCodeConfig(tmp, {
        fetchedAtMs: Date.now() - 60 * 60 * 1000,
        fiveHour: 2,
        fiveHourResetMs: Date.now() - 60 * 1000,
        sevenDayResetMs: Date.now() - 60 * 1000,
      });

      const result = await run(tmp, rateLimited);

      assert.equal(result.claude.error, null);
      assert.equal(result.claude.five_hour.utilization, 64);
      assert.equal(result.claude.cached_at, ownCachedAt);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("getUsageLimits", () => {
  it("classifies a 5h session window into primary regardless of slot position", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-classify-"));
    try {
      const codexHome = path.join(tmp, ".codex");
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(
        path.join(codexHome, "auth.json"),
        JSON.stringify({
          tokens: {
            access_token: makeFakeCodexJwt("plus"),
            id_token: makeFakeCodexJwt("plus"),
            account_id: "acc-classify",
          },
        }),
      );

      let observedHeader = null;
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 2000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url, opts) {
          if (url === CODEX_WHAM_USAGE_URL) {
            observedHeader = opts?.headers?.["ChatGPT-Account-Id"] || null;
            return Promise.resolve({
              ok: true,
              status: 200,
              // API delivers 7d in primary slot and 5h in secondary — sorter must swap them.
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 30, limit_window_seconds: 604800, reset_at: 99999 },
                  secondary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: 11111 },
                },
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(observedHeader, "acc-classify", "ChatGPT-Account-Id header must be sent");
      assert.equal(result.codex.configured, true);
      assert.equal(result.codex.error, null);
      assert.equal(result.codex.plan_type, "plus");
      assert.deepEqual(result.codex.primary_window, {
        used_percent: 12,
        limit_window_seconds: 18000,
        reset_at: 11111,
      });
      assert.deepEqual(result.codex.secondary_window, {
        used_percent: 30,
        limit_window_seconds: 604800,
        reset_at: 99999,
      });
      // A live read carries the data-age fields the UI uses for "Updated Xm ago".
      assert.equal(result.codex.stale, false, "a live Codex read must be marked fresh");
      assert.ok(result.codex.cached_at, "live Codex read must carry a cached_at stamp");
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders free-tier weekly-only response into the secondary (7d) lane", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-free-weekly-"));
    try {
      const codexHome = path.join(tmp, ".codex");
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(
        path.join(codexHome, "auth.json"),
        JSON.stringify({
          tokens: {
            access_token: makeFakeCodexJwt("free"),
            id_token: makeFakeCodexJwt("free"),
          },
        }),
      );

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 2000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (url === CODEX_WHAM_USAGE_URL) {
            // Free plans get a single 7-day window in the primary slot.
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 8, limit_window_seconds: 604800, reset_at: 42 },
                  secondary_window: null,
                },
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.codex.configured, true);
      assert.equal(result.codex.error, null);
      assert.equal(result.codex.plan_type, "free");
      // No 5h session window for free — primary lane stays empty, weekly fills secondary.
      assert.equal(result.codex.primary_window, null);
      assert.deepEqual(result.codex.secondary_window, {
        used_percent: 8,
        limit_window_seconds: 604800,
        reset_at: 42,
      });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses Codex business spend controls into a credit window", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-business-credits-"));
    try {
      writeCodexAuth(tmp, "business", { account_id: "acc-business" });

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 2000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (url === CODEX_WHAM_USAGE_URL) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: null,
                spend_control: {
                  individual_limit: {
                    source: "group_based_spend_controls",
                    limit: "37500",
                    used: "51.03434884548187",
                    remaining: "37448.96565115452",
                    used_percent: 0,
                    remaining_percent: 100,
                    reset_after_seconds: 2670190,
                    reset_at: 1785542400,
                  },
                },
                additional_rate_limits: [
                  {
                    limit_name: "GPT-5.3-Codex-Spark-Preview",
                    metered_feature: "codex_bengalfox",
                    rate_limit: {
                      primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1782890210 },
                      secondary_window: { used_percent: 0, limit_window_seconds: 604800, reset_at: 1783477010 },
                    },
                  },
                ],
                rate_limit_reset_credits: { available_count: 0 },
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.codex.configured, true);
      assert.equal(result.codex.error, null);
      assert.equal(result.codex.plan_type, "business");
      assert.equal(result.codex.primary_window, null);
      assert.equal(result.codex.secondary_window, null);
      assert.equal(result.codex.credit_window.source, "group_based_spend_controls");
      assert.equal(result.codex.credit_window.reset_at, 1785542400);
      assert.equal(result.codex.credit_window.limit_credits, 37500);
      assert.equal(result.codex.credit_window.used_credits, 51.03434884548187);
      assert.equal(result.codex.credit_window.remaining_credits, 37448.96565115452);
      assert.ok(Math.abs(result.codex.credit_window.used_percent - 0.13609159692128498) < 1e-12);
      assert.ok(Math.abs(result.codex.credit_window.remaining_percent - 99.86390840307871) < 1e-12);
      assert.deepEqual(result.codex.spark_primary_window, {
        used_percent: 0,
        limit_window_seconds: 18000,
        reset_at: 1782890210,
      });
      assert.deepEqual(result.codex.spark_secondary_window, {
        used_percent: 0,
        limit_window_seconds: 604800,
        reset_at: 1783477010,
      });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves the last successful Codex read from disk cache when a later fetch fails", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-stale-"));
    try {
      writeCodexAuth(tmp, "business", { account_id: "acc-business" });

      const ok = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 2000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (url === CODEX_WHAM_USAGE_URL) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: 1_900_000_000 },
                  secondary_window: { used_percent: 34, limit_window_seconds: 604800, reset_at: 1_900_600_000 },
                },
                spend_control: {
                  individual_limit: {
                    source: "group_based_spend_controls",
                    limit: "37500",
                    used: "220",
                    remaining: "37280",
                    reset_at: 1_900_000_000,
                  },
                },
                rate_limit_reset_credits: { available_count: 0 },
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });
      assert.equal(ok.codex.error, null);
      assert.equal(ok.codex.primary_window.used_percent, 12);
      assert.equal(ok.codex.credit_window.limit_credits, 37500);
      assert.notEqual(ok.codex.stale, true);

      // Drop the in-memory cache so the next call actually re-fetches and hits the failure branch.
      resetUsageLimitsCache();

      const failed = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 2000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (url === CODEX_WHAM_USAGE_URL) {
            return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
          }
          return pendingUnlessCodexReset(url);
        },
      });
      // Bars stay visible from disk cache instead of flipping to a red "timed out" error.
      assert.equal(failed.codex.configured, true);
      assert.equal(failed.codex.error, null);
      assert.equal(failed.codex.stale, true);
      assert.equal(failed.codex.primary_window.used_percent, 12);
      assert.equal(failed.codex.secondary_window.used_percent, 34);
      assert.equal(failed.codex.credit_window.limit_credits, 37500);
      assert.equal(failed.codex.plan_label, "Business");
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("maps Codex Spark windows by duration when their slots are reversed", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-spark-reversed-"));
    try {
      writeCodexAuth(tmp, "plus", { account_id: "acc-spark-reversed" });

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: 11111 },
                  secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_at: 99999 },
                },
                additional_rate_limits: [
                  {
                    limit_name: "codex spark model",
                    rate_limit: {
                      primary_window: { used_percent: 18, limit_window_seconds: 604800, reset_at: 33333 },
                      secondary_window: { used_percent: 4, limit_window_seconds: 18000, reset_at: 22222 },
                    },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.deepEqual(result.codex.primary_window, {
        used_percent: 12,
        limit_window_seconds: 18000,
        reset_at: 11111,
      });
      assert.deepEqual(result.codex.secondary_window, {
        used_percent: 30,
        limit_window_seconds: 604800,
        reset_at: 99999,
      });
      assert.deepEqual(result.codex.spark_primary_window, {
        used_percent: 4,
        limit_window_seconds: 18000,
        reset_at: 22222,
      });
      assert.deepEqual(result.codex.spark_secondary_window, {
        used_percent: 18,
        limit_window_seconds: 604800,
        reset_at: 33333,
      });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rounds fractional Codex and Spark usage percentages before exposing windows", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-fractional-"));
    try {
      writeCodexAuth(tmp, "plus");

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 12.4, limit_window_seconds: 18000, reset_at: 100 },
                  secondary_window: { used_percent: 30.6, limit_window_seconds: 604800, reset_at: 200 },
                },
                additional_rate_limits: [
                  {
                    limit_name: "codex spark model",
                    rate_limit: {
                      primary_window: { used_percent: 4.4, limit_window_seconds: 18000, reset_at: 300 },
                      secondary_window: { used_percent: 18.6, limit_window_seconds: 604800, reset_at: 400 },
                    },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.codex.primary_window.used_percent, 12);
      assert.equal(result.codex.secondary_window.used_percent, 31);
      assert.equal(result.codex.spark_primary_window.used_percent, 4);
      assert.equal(result.codex.spark_secondary_window.used_percent, 19);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prefers classified Spark windows across all entries before slot fallback", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-spark-fallback-"));
    try {
      writeCodexAuth(tmp, "plus");

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: 100 },
                  secondary_window: { used_percent: 2, limit_window_seconds: 604800, reset_at: 200 },
                },
                additional_rate_limits: [
                  {
                    metered_feature: "  Codex Spark Requests  ",
                    rate_limit: {
                      primary_window: { used_percent: 7, limit_window_seconds: 12345, reset_at: 300 },
                      secondary_window: { used_percent: 19, reset_at: 400 },
                    },
                  },
                  {
                    limit_name: "spark duplicate",
                    rate_limit: {
                      primary_window: { used_percent: 99, limit_window_seconds: 18000, reset_at: 500 },
                      secondary_window: { used_percent: 88, limit_window_seconds: 604800, reset_at: 600 },
                    },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.deepEqual(result.codex.spark_primary_window, {
        used_percent: 99,
        limit_window_seconds: 18000,
        reset_at: 500,
      });
      assert.deepEqual(result.codex.spark_secondary_window, {
        used_percent: 88,
        limit_window_seconds: 604800,
        reset_at: 600,
      });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not let an unknown Spark window override a classified 5h window", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-spark-mixed-"));
    try {
      writeCodexAuth(tmp, "plus");

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: 100 },
                  secondary_window: { used_percent: 2, limit_window_seconds: 604800, reset_at: 200 },
                },
                additional_rate_limits: [
                  {
                    limit_name: "codex spark model",
                    rate_limit: {
                      primary_window: { used_percent: 90, limit_window_seconds: 12345, reset_at: 300 },
                      secondary_window: { used_percent: 15, limit_window_seconds: 18000, reset_at: 400 },
                    },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.deepEqual(result.codex.spark_primary_window, {
        used_percent: 15,
        limit_window_seconds: 18000,
        reset_at: 400,
      });
      assert.equal(result.codex.spark_secondary_window, null);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fills a missing Spark weekly slot from position when the secondary window is classified 5h", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-spark-primary-fallback-"));
    try {
      writeCodexAuth(tmp, "plus");

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: 100 },
                  secondary_window: { used_percent: 2, limit_window_seconds: 604800, reset_at: 200 },
                },
                additional_rate_limits: [
                  {
                    limit_name: "codex spark model",
                    rate_limit: {
                      primary_window: { used_percent: 44, reset_at: 300 },
                      secondary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: 400 },
                    },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.deepEqual(result.codex.spark_primary_window, {
        used_percent: 12,
        limit_window_seconds: 18000,
        reset_at: 400,
      });
      assert.deepEqual(result.codex.spark_secondary_window, {
        used_percent: 44,
        reset_at: 300,
      });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fills an empty Spark slot from position when the other window is classified", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-spark-mixed-fallback-"));
    try {
      writeCodexAuth(tmp, "plus");

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: 100 },
                  secondary_window: { used_percent: 2, limit_window_seconds: 604800, reset_at: 200 },
                },
                additional_rate_limits: [
                  {
                    limit_name: "codex spark model",
                    rate_limit: {
                      primary_window: { used_percent: 11, reset_at: 300 },
                      secondary_window: { used_percent: 25, limit_window_seconds: 604800, reset_at: 400 },
                    },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.deepEqual(result.codex.spark_primary_window, {
        used_percent: 11,
        reset_at: 300,
      });
      assert.deepEqual(result.codex.spark_secondary_window, {
        used_percent: 25,
        limit_window_seconds: 604800,
        reset_at: 400,
      });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps a lone unknown Spark secondary window in the weekly lane", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-spark-secondary-only-"));
    try {
      writeCodexAuth(tmp, "plus");

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: 100 },
                  secondary_window: { used_percent: 2, limit_window_seconds: 604800, reset_at: 200 },
                },
                additional_rate_limits: [
                  {
                    limit_name: "codex spark model",
                    rate_limit: {
                      primary_window: null,
                      secondary_window: { used_percent: 37, reset_at: 300 },
                    },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.codex.spark_primary_window, null);
      assert.deepEqual(result.codex.spark_secondary_window, {
        used_percent: 37,
        reset_at: 300,
      });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps an unknown secondary Spark window as 5h when paired with a classified weekly window", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-spark-weekly-unknown-"));
    try {
      writeCodexAuth(tmp, "plus");

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: 100 },
                  secondary_window: { used_percent: 2, limit_window_seconds: 604800, reset_at: 200 },
                },
                additional_rate_limits: [
                  {
                    limit_name: "codex spark model",
                    rate_limit: {
                      primary_window: { used_percent: 31, limit_window_seconds: 604800, reset_at: 300 },
                      secondary_window: { used_percent: 12, limit_window_seconds: 32400, reset_at: 400 },
                    },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.deepEqual(result.codex.spark_primary_window, {
        used_percent: 12,
        limit_window_seconds: 32400,
        reset_at: 400,
      });
      assert.deepEqual(result.codex.spark_secondary_window, {
        used_percent: 31,
        limit_window_seconds: 604800,
        reset_at: 300,
      });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores malformed Spark windows before exposing Codex usage limits", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-spark-malformed-"));
    try {
      writeCodexAuth(tmp, "plus");

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: 100 },
                  secondary_window: { used_percent: 2, limit_window_seconds: 604800, reset_at: 200 },
                },
                additional_rate_limits: [
                  {
                    limit_name: "codex spark broken",
                    rate_limit: {
                      primary_window: { limit_window_seconds: 18000, reset_at: 300 },
                      secondary_window: {},
                    },
                  },
                  {
                    limit_name: "codex spark valid",
                    rate_limit: {
                      primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 500 },
                      secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: 600 },
                    },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.deepEqual(result.codex.spark_primary_window, {
        used_percent: 25,
        limit_window_seconds: 18000,
        reset_at: 500,
      });
      assert.deepEqual(result.codex.spark_secondary_window, {
        used_percent: 40,
        limit_window_seconds: 604800,
        reset_at: 600,
      });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores non-Spark additional rate limits and keeps Spark windows null", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-non-spark-"));
    try {
      writeCodexAuth(tmp, "plus");

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 11, limit_window_seconds: 18000, reset_at: 700 },
                  secondary_window: { used_percent: 22, limit_window_seconds: 604800, reset_at: 800 },
                },
                additional_rate_limits: [
                  null,
                  "bad-entry",
                  {
                    limit_name: "codex regular model",
                    metered_feature: "codex_model",
                    rate_limit: {
                      primary_window: { used_percent: 77, limit_window_seconds: 18000, reset_at: 900 },
                      secondary_window: { used_percent: 66, limit_window_seconds: 604800, reset_at: 1000 },
                    },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.deepEqual(result.codex.primary_window, {
        used_percent: 11,
        limit_window_seconds: 18000,
        reset_at: 700,
      });
      assert.deepEqual(result.codex.secondary_window, {
        used_percent: 22,
        limit_window_seconds: 604800,
        reset_at: 800,
      });
      assert.equal(result.codex.spark_primary_window, null);
      assert.equal(result.codex.spark_secondary_window, null);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses fresh Codex token for usage and reset list after stale refresh", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-refresh-"));
    try {
      const codexHome = path.join(tmp, ".codex");
      fs.mkdirSync(codexHome, { recursive: true });
      const authPath = path.join(codexHome, "auth.json");
      // Write an auth.json whose last_refresh is >8 days old → must be refreshed.
      fs.writeFileSync(
        authPath,
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            access_token: makeFakeCodexJwt("plus"),
            id_token: makeFakeCodexJwt("plus"),
            refresh_token: "rt-stale",
            account_id: "acc-stale",
          },
          last_refresh: "2026-01-01T00:00:00Z",
        }),
      );

      let refreshCalled = false;
      let whamAuthHeader = null;
      let listAuthHeader = null;
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 2000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url, opts) {
          if (typeof url === "string" && url.includes("auth.openai.com/oauth/token")) {
            refreshCalled = true;
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                access_token: "fresh-access",
                refresh_token: "fresh-refresh",
                id_token: "fresh-id",
              }),
            });
          }
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/usage")) {
            whamAuthHeader = opts?.headers?.Authorization || null;
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_at: 100 },
                  secondary_window: { used_percent: 9, limit_window_seconds: 604800, reset_at: 200 },
                },
              }),
            });
          }
          if (typeof url === "string" && url.includes("chatgpt.com/backend-api/wham/rate-limit-reset-credits")) {
            listAuthHeader = opts?.headers?.Authorization || null;
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                available_count: 1,
                total_earned_count: 1,
                credits: [
                  {
                    status: "available",
                    reset_type: "codex_rate_limits",
                    expires_at: "2099-02-01T00:00:00Z",
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(refreshCalled, true, "refresh endpoint must be called when token is stale");
      assert.equal(whamAuthHeader, "Bearer fresh-access", "wham must use the new token");
      assert.equal(listAuthHeader, "Bearer fresh-access", "reset list must use the new token");
      assert.equal(result.codex.configured, true);
      assert.equal(result.codex.error, null);
      assert.deepEqual(result.codex.primary_window, { used_percent: 1, limit_window_seconds: 18000, reset_at: 100 });

      // Persisted auth.json gets the new tokens + a fresh last_refresh.
      const updated = JSON.parse(fs.readFileSync(authPath, "utf8"));
      assert.equal(updated.tokens.access_token, "fresh-access");
      assert.equal(updated.tokens.refresh_token, "fresh-refresh");
      assert.notEqual(updated.last_refresh, "2026-01-01T00:00:00Z");
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("surfaces a reauth-required error when the refresh token itself is expired", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-reauth-"));
    try {
      const codexHome = path.join(tmp, ".codex");
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(
        path.join(codexHome, "auth.json"),
        JSON.stringify({
          tokens: {
            access_token: makeFakeCodexJwt("plus"),
            refresh_token: "rt-dead",
          },
          last_refresh: "2026-01-01T00:00:00Z",
        }),
      );

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 2000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url.includes("auth.openai.com/oauth/token")) {
            return Promise.resolve({
              ok: false,
              status: 401,
              json: async () => ({ error: { code: "refresh_token_expired" } }),
            });
          }
          if (url === CODEX_WHAM_USAGE_URL) {
            return Promise.resolve({
              ok: false,
              status: 401,
              json: async () => ({}),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.codex.configured, true);
      assert.equal(result.codex.auth_action_required, "reauth");
      assert.match(result.codex.error, /Run `codex login` to re-authenticate/);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses live Codex usage when refresh fails but the access token remains valid", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-codex-valid-access-"));
    try {
      const codexHome = path.join(tmp, ".codex");
      const accessToken = makeFakeCodexJwt("plus");
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(
        path.join(codexHome, "auth.json"),
        JSON.stringify({
          tokens: {
            access_token: accessToken,
            id_token: accessToken,
            refresh_token: "rt-dead-valid-access",
            account_id: "acc-valid-access",
          },
          last_refresh: "2026-01-01T00:00:00Z",
        }),
      );

      let whamAuthHeader = null;
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 2000,
        securityRunner: inactiveRunner,
        commandRunner: inactiveRunner,
        fetchImpl(url, options) {
          if (url === "https://auth.openai.com/oauth/token") {
            return Promise.resolve({
              ok: false,
              status: 401,
              json: async () => ({ error: { code: "refresh_token_expired" } }),
            });
          }
          if (url === CODEX_WHAM_USAGE_URL) {
            whamAuthHeader = options?.headers?.Authorization || null;
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                rate_limit: {
                  primary_window: {
                    used_percent: 12,
                    limit_window_seconds: 604800,
                    reset_at: 1_900_000_000,
                  },
                  secondary_window: null,
                },
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(whamAuthHeader, `Bearer ${accessToken}`);
      assert.equal(result.codex.configured, true);
      assert.equal(result.codex.error, null);
      assert.equal(result.codex.auth_action_required, undefined);
      assert.equal(result.codex.primary_window, null);
      assert.deepEqual(result.codex.secondary_window, {
        used_percent: 12,
        limit_window_seconds: 604800,
        reset_at: 1_900_000_000,
      });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves cached Claude windows with a reauth flag when the OAuth token is expired", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-reauth-cache-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "expired-token" } }),
      );
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(trackerDir, { recursive: true });
      const futureReset = new Date(Date.now() + 3 * 86400 * 1000).toISOString();
      fs.writeFileSync(
        path.join(trackerDir, "claude-usage-limits-cache.json"),
        JSON.stringify({
          claude: {
            five_hour: { utilization: 41, resets_at: futureReset },
            seven_day: { utilization: 63, resets_at: futureReset },
            seven_day_opus: null,
            weekly_scoped: null,
            extra_usage: null,
            cached_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
          },
        }),
      );

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        forceRefresh: true,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            return Promise.resolve({ ok: false, status: 401 });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      // The cached bars stay visible, but the client is told why they stopped updating.
      assert.equal(result.claude.error, null);
      assert.equal(result.claude.stale, true);
      assert.deepEqual(result.claude.five_hour, { utilization: 41, resets_at: futureReset });
      assert.equal(result.claude.auth_action_required, "reauth");
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("surfaces the token-expired error with a reauth flag when no Claude cache exists", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-reauth-nocache-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "expired-token" } }),
      );

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            return Promise.resolve({ ok: false, status: 401 });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.claude.configured, true);
      assert.match(result.claude.error, /token expired/i);
      assert.equal(result.claude.auth_action_required, "reauth");
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("flags reauth when the credential entry exists but its token fields are blank", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-blank-token-"));
    try {
      // What an expired Claude Code login actually leaves behind: the entry survives,
      // the secrets are emptied in place.
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "",
            refreshToken: "",
            expiresAt: 0,
            subscriptionType: "max",
          },
        }),
      );

      // Throwing alone proves nothing here: provider failures are collected with
      // allSettled and this branch never reads claudeResult, so a forbidden call
      // would be swallowed. Track it and assert it never happened.
      let usageApiCalled = false;
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            usageApiCalled = true;
            throw new Error("must not call the usage API without a token");
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.claude.configured, true);
      assert.match(result.claude.error, /token expired/i);
      assert.equal(result.claude.auth_action_required, "reauth");
      assert.equal(usageApiCalled, false);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("skips the Claude usage API when the local token is already expired", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-local-expired-"));
    try {
      const nowMs = Date.now();
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "locally-expired-token",
            expiresAt: nowMs - 60_000,
          },
        }),
      );

      let usageApiCalled = false;
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            usageApiCalled = true;
            throw new Error("must not call the usage API for a locally expired token");
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.claude.configured, true);
      assert.equal(result.claude.auth_action_required, "reauth");
      assert.equal(usageApiCalled, false);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("stays unconfigured when no Claude credential entry exists at all", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-no-creds-"));
    try {
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl: pendingUnlessCodexReset,
      });

      assert.equal(result.claude.configured, false);
      assert.equal(result.claude.auth_action_required, undefined);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  for (const status of [401, 403, 404]) {
    it(`Codex reset headers do not fetch reset list when wham ${status} returns no-data`, async () => {
      resetUsageLimitsCache();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `tokentracker-limits-codex-${status}-`));
      try {
        const codexHome = path.join(tmp, ".codex");
        fs.mkdirSync(codexHome, { recursive: true });
        fs.writeFileSync(
          path.join(codexHome, "auth.json"),
          JSON.stringify({ tokens: { access_token: "opaque-token" } }),
        );

        const calls = [];
        const result = await getUsageLimits({
          home: tmp,
          platform: "linux",
          providerTimeoutMs: 1000,
          securityRunner() {
            return { status: 1, stdout: "" };
          },
          commandRunner() {
            return { status: 1, stdout: "" };
          },
          fetchImpl(url) {
            if (url === CODEX_WHAM_USAGE_URL) {
              calls.push(url);
              return Promise.resolve({ ok: false, status, json: async () => ({}) });
            }
            if (url === CODEX_RESET_CREDITS_URL) {
              calls.push(url);
              throw new Error("reset list must not be called after wham no-data");
            }
            return pendingUnlessCodexReset(url);
          },
        });

        assert.equal(calls.length, 1);
        assert.equal(calls[0], CODEX_WHAM_USAGE_URL);
        assert.equal(result.codex.configured, true);
        assert.equal(result.codex.error, null);
        assert.equal(result.codex.primary_window, null);
        assert.equal(result.codex.secondary_window, null);
        assert.equal(result.codex.spark_primary_window, null);
        assert.equal(result.codex.spark_secondary_window, null);
      } finally {
        resetUsageLimitsCache();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  it("reads the Claude OAuth access token from ~/.claude/.credentials.json on Linux", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-linux-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "linux-claude-token",
            subscriptionType: "max",
            rateLimitTier: "tier-1",
          },
        }),
      );

      let observedAuth = null;
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          // No keychain on Linux; if the macOS path is taken by mistake this would be the wrong token.
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url, opts) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            observedAuth = opts?.headers?.Authorization || null;
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                five_hour: { utilization: 0.4 },
                seven_day: { utilization: 0.12 },
                seven_day_opus: null,
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(observedAuth, "Bearer linux-claude-token");
      assert.equal(result.claude.configured, true);
      assert.equal(result.claude.error, null);
      assert.deepEqual(result.claude.five_hour, { utilization: 0.4 });
      assert.deepEqual(result.claude.seven_day, { utilization: 0.12 });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("extracts Claude model-scoped weekly windows from the generic limits array", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-scoped-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "scoped-claude-token" } }),
      );
      const resetsAt = new Date(Date.now() + 3 * 86400 * 1000).toISOString();

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                five_hour: { utilization: 42, resets_at: resetsAt },
                seven_day: { utilization: 5, resets_at: resetsAt },
                seven_day_opus: null,
                limits: [
                  { kind: "session", group: "session", percent: 42, resets_at: resetsAt, scope: null },
                  { kind: "weekly_all", group: "weekly", percent: 5, resets_at: resetsAt, scope: null },
                  {
                    kind: "weekly_scoped",
                    group: "weekly",
                    percent: 8,
                    resets_at: resetsAt,
                    scope: { model: { id: null, display_name: "Fable" }, surface: null },
                  },
                  // No usable label → dropped.
                  { kind: "weekly_scoped", group: "weekly", percent: 3, resets_at: resetsAt, scope: { model: { id: null, display_name: null } } },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.claude.error, null);
      assert.deepEqual(result.claude.weekly_scoped, [
        { label: "Fable", utilization: 8, resets_at: resetsAt },
      ]);
      // The scoped window must survive the disk-cache round trip.
      const cachePath = path.join(tmp, ".tokentracker", "tracker", "claude-usage-limits-cache.json");
      const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      assert.deepEqual(cached.claude.weekly_scoped, [
        { label: "Fable", utilization: 8, resets_at: resetsAt },
      ]);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("caches and restores a live read that carries only weekly_scoped windows", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-scoped-only-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "scoped-only-cache-token" } }),
      );
      const resetsAt = new Date(Date.now() + 3 * 86400 * 1000).toISOString();
      const scopedOnlyBody = {
        // A managed-access (e.g. Fable) account: no fixed window at all — the
        // only window state lives in the generic limits array.
        five_hour: null,
        seven_day: null,
        seven_day_opus: null,
        limits: [
          {
            kind: "weekly_scoped",
            group: "weekly",
            percent: 8,
            resets_at: resetsAt,
            scope: { model: { id: null, display_name: "Fable" }, surface: null },
          },
        ],
      };

      // 1) A live read with only scoped windows must still reach the disk cache.
      const live = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => scopedOnlyBody,
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(live.claude.error, null);
      assert.deepEqual(live.claude.weekly_scoped, [
        { label: "Fable", utilization: 8, resets_at: resetsAt },
      ]);
      const cachePath = path.join(tmp, ".tokentracker", "tracker", "claude-usage-limits-cache.json");
      // A missing file throws here — the "never reached the disk cache"
      // failure signal; read before asserting so no check-then-use pair
      // (CodeQL's file-system race rule) exists in the test.
      const cachedOnDisk = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      assert.deepEqual(cachedOnDisk.claude.weekly_scoped, [
        { label: "Fable", utilization: 8, resets_at: resetsAt },
      ], "a scoped-only live read must reach the disk cache");

      // 2) Age the snapshot out of the fresh TTL so a failed poll has to fall
      // back to it; the scoped survivor must be restored.
      cachedOnDisk.claude.cached_at = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      fs.writeFileSync(cachePath, JSON.stringify(cachedOnDisk));
      resetUsageLimitsCache();
      const restored = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            return Promise.resolve({ ok: false, status: 500, json: async () => ({}) });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(restored.claude.error, null, "the cached scoped-only read must be served");
      assert.equal(restored.claude.stale, true);
      assert.deepEqual(restored.claude.weekly_scoped, [
        { label: "Fable", utilization: 8, resets_at: resetsAt },
      ]);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("drops a scoped weekly entry that duplicates a populated seven_day_opus window", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-scoped-opus-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "scoped-opus-token" } }),
      );
      const resetsAt = new Date(Date.now() + 3 * 86400 * 1000).toISOString();

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                five_hour: { utilization: 10, resets_at: resetsAt },
                seven_day: { utilization: 20, resets_at: resetsAt },
                seven_day_opus: { utilization: 30, resets_at: resetsAt },
                limits: [
                  {
                    kind: "weekly_scoped",
                    group: "weekly",
                    percent: 30,
                    resets_at: resetsAt,
                    scope: { model: { id: null, display_name: "Opus" }, surface: null },
                  },
                  {
                    kind: "weekly_scoped",
                    group: "weekly",
                    percent: 8,
                    resets_at: resetsAt,
                    scope: { model: { id: null, display_name: "Fable" }, surface: null },
                  },
                ],
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.claude.error, null);
      assert.deepEqual(result.claude.seven_day_opus, { utilization: 30, resets_at: resetsAt });
      assert.deepEqual(result.claude.weekly_scoped, [
        { label: "Fable", utilization: 8, resets_at: resetsAt },
      ]);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves cached scoped weekly windows but drops entries whose reset has passed", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-scoped-cache-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "scoped-cache-token" } }),
      );
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(trackerDir, { recursive: true });
      const futureReset = new Date(Date.now() + 3 * 86400 * 1000).toISOString();
      const pastReset = new Date(Date.now() - 3600 * 1000).toISOString();
      // Fresh cache (within the 10-minute TTL) short-circuits the upstream call.
      fs.writeFileSync(
        path.join(trackerDir, "claude-usage-limits-cache.json"),
        JSON.stringify({
          claude: {
            five_hour: { utilization: 12, resets_at: futureReset },
            seven_day: { utilization: 34, resets_at: futureReset },
            seven_day_opus: null,
            weekly_scoped: [
              { label: "Fable", utilization: 8, resets_at: futureReset },
              { label: "Stale Model", utilization: 90, resets_at: pastReset },
            ],
            extra_usage: null,
            cached_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
          },
        }),
      );

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            throw new Error("fresh cache must short-circuit the Claude usage call");
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.claude.error, null);
      assert.deepEqual(result.claude.weekly_scoped, [
        { label: "Fable", utilization: 8, resets_at: futureReset },
      ]);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("bypasses the fresh cache and fetches live once a cached window crosses its reset boundary", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-reset-cross-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "reset-cross-token" } }),
      );
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(trackerDir, { recursive: true });
      const futureReset = new Date(Date.now() + 3 * 86400 * 1000).toISOString();
      // Snapshot written 5 minutes ago (well inside the 10-minute fresh TTL) whose
      // 5h window was due to reset 1 minute ago — the reset was still ahead at
      // write time, so it has since crossed the boundary.
      const crossedReset = new Date(Date.now() - 60 * 1000).toISOString();
      fs.writeFileSync(
        path.join(trackerDir, "claude-usage-limits-cache.json"),
        JSON.stringify({
          claude: {
            five_hour: { utilization: 97, resets_at: crossedReset },
            seven_day: { utilization: 34, resets_at: futureReset },
            seven_day_opus: null,
            weekly_scoped: null,
            extra_usage: null,
            cached_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
          },
        }),
      );

      const freshFiveHourReset = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
      let upstreamCalled = false;
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            upstreamCalled = true;
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                five_hour: { utilization: 2, resets_at: freshFiveHourReset },
                seven_day: { utilization: 34, resets_at: futureReset },
                seven_day_opus: null,
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(upstreamCalled, true, "crossed reset must force a live Claude call");
      assert.equal(result.claude.error, null);
      // The live post-rollover window is served, not the stale pre-reset snapshot.
      assert.deepEqual(result.claude.five_hour, { utilization: 2, resets_at: freshFiveHourReset });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Anthropic's oauth/usage snapshot for a 5h window that has not started yet
  // (right after a claude.com usage reset, or simply idle): 0% with no reset
  // stamp, while seven_day still has a real one. Cached 5 minutes ago, so it is
  // inside the 10-minute fresh TTL. `historyAgeMs` sets when Claude Code last
  // appended a prompt to ~/.claude/history.jsonl (null = no history file).
  function setupUnstartedClaudeWindow(tmp, { historyAgeMs, cache = {} } = {}) {
    const claudeDir = path.join(tmp, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "unstarted-window-token" } }),
    );
    const trackerDir = path.join(tmp, ".tokentracker", "tracker");
    fs.mkdirSync(trackerDir, { recursive: true });
    const futureReset = new Date(Date.now() + 3 * 86400 * 1000).toISOString();
    fs.writeFileSync(
      path.join(trackerDir, "claude-usage-limits-cache.json"),
      JSON.stringify({
        claude: {
          five_hour: { utilization: 0, resets_at: null },
          seven_day: { utilization: 27, resets_at: futureReset },
          seven_day_opus: null,
          weekly_scoped: null,
          extra_usage: null,
          cached_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
          ...cache,
        },
      }),
    );
    if (historyAgeMs !== null && historyAgeMs !== undefined) {
      const historyPath = path.join(claudeDir, "history.jsonl");
      fs.writeFileSync(historyPath, "{}\n");
      const historyAt = new Date(Date.now() - historyAgeMs);
      fs.utimesSync(historyPath, historyAt, historyAt);
    }
    return { futureReset };
  }

  function runUnstartedWindowLimits(tmp, claudeResponder) {
    return getUsageLimits({
      home: tmp,
      platform: "linux",
      providerTimeoutMs: 1000,
      securityRunner() {
        return { status: 1, stdout: "" };
      },
      commandRunner() {
        return { status: 1, stdout: "" };
      },
      fetchImpl(url) {
        if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
          return claudeResponder();
        }
        if (isCodexResetCreditsUrl(url)) return codexResetCreditsResponse();
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      },
    });
  }

  it("refetches an unstarted 5h window once Claude is used after the snapshot", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-unstarted-used-"));
    try {
      const { futureReset } = setupUnstartedClaudeWindow(tmp, { historyAgeMs: 60 * 1000 });
      const liveFiveHourReset = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
      let upstreamCalls = 0;
      const result = await runUnstartedWindowLimits(tmp, () => {
        upstreamCalls += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            five_hour: { utilization: 13, resets_at: liveFiveHourReset },
            seven_day: { utilization: 29, resets_at: futureReset },
            seven_day_opus: null,
          }),
        });
      });

      assert.equal(upstreamCalls, 1, "a prompt after the snapshot must force a live Claude call");
      assert.equal(result.claude.error, null);
      assert.deepEqual(result.claude.five_hour, { utilization: 13, resets_at: liveFiveHourReset });
      assert.deepEqual(result.claude.seven_day, { utilization: 29, resets_at: futureReset });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps the fresh cache for an unstarted 5h window while Claude sits idle", async () => {
    // 16 minutes: just past the 15-minute retry period after the last prompt.
    for (const historyAgeMs of [16 * 60 * 1000, null]) {
      resetUsageLimitsCache();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-unstarted-idle-"));
      try {
        setupUnstartedClaudeWindow(tmp, { historyAgeMs });
        let upstreamCalls = 0;
        const result = await runUnstartedWindowLimits(tmp, () => {
          upstreamCalls += 1;
          return Promise.resolve({ ok: false, status: 500 });
        });

        assert.equal(upstreamCalls, 0, `idle (history age ${historyAgeMs}) must not spend a Claude request`);
        assert.equal(result.claude.stale, false);
        assert.deepEqual(result.claude.five_hour, { utilization: 0, resets_at: null });
      } finally {
        resetUsageLimitsCache();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("ignores a future-dated history file instead of extending the retry period", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-unstarted-future-"));
    try {
      // A clock correction or a file copied from another machine can leave
      // history.jsonl dated ahead of now; a negative age is not a recent prompt.
      setupUnstartedClaudeWindow(tmp, { historyAgeMs: -24 * 3600 * 1000 });
      let upstreamCalls = 0;
      const result = await runUnstartedWindowLimits(tmp, () => {
        upstreamCalls += 1;
        return Promise.resolve({ ok: false, status: 500 });
      });

      assert.equal(upstreamCalls, 0, "a future-dated history file must not bypass the fresh cache");
      assert.equal(result.claude.stale, false);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps the fresh cache when only a model-scoped window is unstarted", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-unstarted-opus-"));
    try {
      const fiveHourReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
      setupUnstartedClaudeWindow(tmp, {
        historyAgeMs: 60 * 1000,
        cache: {
          five_hour: { utilization: 40, resets_at: fiveHourReset },
          seven_day_opus: { utilization: 0, resets_at: null },
          weekly_scoped: [{ label: "Fable", utilization: 0, resets_at: null }],
        },
      });
      let upstreamCalls = 0;
      const result = await runUnstartedWindowLimits(tmp, () => {
        upstreamCalls += 1;
        return Promise.resolve({ ok: false, status: 500 });
      });

      assert.equal(upstreamCalls, 0, "an unused model's window must not disable the fresh cache");
      assert.equal(result.claude.five_hour.utilization, 40);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps refetching an unstarted window after a live read that is still unstarted", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-unstarted-lag-"));
    try {
      // One prompt a minute ago, then no more: history.jsonl is not touched again,
      // so after poll 1 rewrites the cache, history is older than cached_at.
      const { futureReset } = setupUnstartedClaudeWindow(tmp, { historyAgeMs: 60 * 1000 });
      const liveFiveHourReset = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
      const upstreamReplies = [
        { five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 27, resets_at: futureReset } },
        { five_hour: { utilization: 15, resets_at: liveFiveHourReset }, seven_day: { utilization: 28, resets_at: futureReset } },
      ];
      let upstreamCalls = 0;
      const responder = () => {
        const body = upstreamReplies[Math.min(upstreamCalls, upstreamReplies.length - 1)];
        upstreamCalls += 1;
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ ...body, seven_day_opus: null }) });
      };

      const first = await runUnstartedWindowLimits(tmp, responder);
      assert.equal(upstreamCalls, 1);
      assert.deepEqual(first.claude.five_hour, { utilization: 0, resets_at: null });

      resetUsageLimitsCache();
      const second = await runUnstartedWindowLimits(tmp, responder);
      assert.equal(upstreamCalls, 2, "a still-unstarted live read must not end the retry period");
      assert.deepEqual(second.claude.five_hour, { utilization: 15, resets_at: liveFiveHourReset });

      resetUsageLimitsCache();
      const third = await runUnstartedWindowLimits(tmp, responder);
      assert.equal(upstreamCalls, 2, "once the window has started, the fresh cache applies again");
      assert.equal(third.claude.five_hour.utilization, 15);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("still serves the unstarted-window snapshot when the live Claude call fails", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-unstarted-429-"));
    try {
      setupUnstartedClaudeWindow(tmp, { historyAgeMs: 60 * 1000 });
      let upstreamCalls = 0;
      const responder = () => {
        upstreamCalls += 1;
        return Promise.resolve({
          ok: false,
          status: 429,
          headers: { get: () => "120" },
          json: async () => ({}),
        });
      };
      const result = await runUnstartedWindowLimits(tmp, responder);

      assert.equal(result.claude.error, null);
      assert.equal(result.claude.stale, true);
      assert.equal(result.claude.five_hour.utilization, 0);
      assert.equal(result.claude.seven_day.utilization, 27);

      resetUsageLimitsCache();
      const duringCooldown = await runUnstartedWindowLimits(tmp, responder);
      assert.equal(upstreamCalls, 1, "the retry period must not punch through the 429 cooldown");
      assert.equal(duringCooldown.claude.stale, true);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps serving the fresh cache when a cached reset was already past at write time", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-stale-stamp-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({ claudeAiOauth: { accessToken: "stale-stamp-token" } }),
      );
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(trackerDir, { recursive: true });
      const futureReset = new Date(Date.now() + 3 * 86400 * 1000).toISOString();
      // The reset was already in the past when the snapshot was written — a
      // provider stamping stale reset times must not defeat the fresh TTL and
      // force a live call on every poll.
      fs.writeFileSync(
        path.join(trackerDir, "claude-usage-limits-cache.json"),
        JSON.stringify({
          claude: {
            five_hour: { utilization: 12, resets_at: new Date(Date.now() - 10 * 60 * 1000).toISOString() },
            seven_day: { utilization: 34, resets_at: futureReset },
            seven_day_opus: null,
            weekly_scoped: null,
            extra_usage: null,
            cached_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
          },
        }),
      );

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            throw new Error("already-past reset stamps must not bypass the fresh cache");
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.claude.error, null);
      assert.deepEqual(result.claude.seven_day, { utilization: 34, resets_at: futureReset });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reads the Claude OAuth access token from %USERPROFILE%\\.claude\\.credentials.json on Windows", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-win32-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "win32-claude-token",
            subscriptionType: "max",
            rateLimitTier: "tier-1",
          },
        }),
      );

      let observedAuth = null;
      const result = await getUsageLimits({
        home: tmp,
        platform: "win32",
        providerTimeoutMs: 1000,
        securityRunner() {
          // No keychain on Windows; if the macOS path is taken by mistake this would be the wrong token.
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url, opts) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            observedAuth = opts?.headers?.Authorization || null;
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                five_hour: { utilization: 0.4 },
                seven_day: { utilization: 0.12 },
                seven_day_opus: null,
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(observedAuth, "Bearer win32-claude-token");
      assert.equal(result.claude.configured, true);
      assert.equal(result.claude.error, null);
      assert.deepEqual(result.claude.five_hour, { utilization: 0.4 });
      assert.deepEqual(result.claude.seven_day, { utilization: 0.12 });
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports Claude unconfigured on Linux when the credentials file is missing", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-linux-missing-"));
    try {
      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl() {
          return new Promise(() => {});
        },
      });

      assert.equal(result.claude.configured, false);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not block the whole response when Claude usage hangs", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-timeout-"));
    try {
      const started = Date.now();
      const result = await getUsageLimits({
        home: tmp,
        platform: "darwin",
        providerTimeoutMs: 10,
        securityRunner() {
          return {
            status: 0,
            stdout: JSON.stringify({ claudeAiOauth: { accessToken: "claude-token" } }),
          };
        },
        commandRunner(command) {
          if (command === "/bin/ps") return { status: 1, stdout: "" };
          return { status: 1, stdout: "" };
        },
        fetchImpl() {
          return new Promise(() => {});
        },
      });

      assert.ok(Date.now() - started < 500);
      assert.equal(result.claude.configured, true);
      assert.match(result.claude.error, /Claude usage request timed out/);
      assert.equal(result.codex.configured, false);
      assert.equal(result.gemini.configured, false);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not wait for Claude 429 retry delays on limits page refresh", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-429-"));
    try {
      const urls = [];
      const result = await getUsageLimits({
        home: tmp,
        platform: "darwin",
        providerTimeoutMs: 1000,
        securityRunner() {
          return {
            status: 0,
            stdout: JSON.stringify({ claudeAiOauth: { accessToken: "claude-token" } }),
          };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          urls.push(url);
          return Promise.resolve({
            status: 429,
            ok: false,
            headers: { get: () => "30" },
          });
        },
      });

      // Claude is the only provider this test cares about; the rest of the
      // fetchImpl calls come from other providers that get scheduled in
      // parallel (notably OpenCode Go when OPENCODE_GO_WORKSPACE_ID is set
      // in the test env, e.g. the dev's local .env.local).
      const claudeCalls = urls.filter((u) => urlHostMatches(u, "anthropic.com"));
      assert.equal(claudeCalls.length, 1);
      assert.equal(result.claude.configured, true);
      assert.match(result.claude.error, /rate limited/);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not block the whole response when Kimi usage hangs", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-kimi-timeout-"));
    try {
      const kimiHome = path.join(tmp, ".kimi");
      fs.mkdirSync(path.join(kimiHome, "credentials"), { recursive: true });
      fs.writeFileSync(path.join(kimiHome, "config.toml"), 'default_model = "kimi-code/kimi-for-coding"\n');
      fs.writeFileSync(
        path.join(kimiHome, "credentials", "kimi-code.json"),
        JSON.stringify({ access_token: "kimi-token" }),
      );

      const started = Date.now();
      const result = await getUsageLimits({
        home: tmp,
        platform: "darwin",
        providerTimeoutMs: 10,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl() {
          return new Promise(() => {});
        },
      });

      assert.ok(Date.now() - started < 500);
      assert.equal(result.kimi.configured, true);
      assert.match(result.kimi.error, /Kimi usage request timed out/);
      assert.equal(result.claude.configured, false);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refreshes expired Kimi credentials before fetching usage limits", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-kimi-refresh-"));
    try {
      const kimiHome = path.join(tmp, ".kimi");
      const credsPath = path.join(kimiHome, "credentials", "kimi-code.json");
      fs.mkdirSync(path.dirname(credsPath), { recursive: true });
      fs.writeFileSync(path.join(kimiHome, "config.toml"), 'default_model = "kimi-code/kimi-for-coding"\n');
      fs.writeFileSync(
        credsPath,
        JSON.stringify({
          access_token: "expired-kimi-token",
          refresh_token: "refresh-kimi-token",
          expires_at: 1,
          scope: "kimi-code",
          token_type: "Bearer",
          expires_in: 900,
        }),
      );

      const calls = [];
      const result = await getUsageLimits({
        home: tmp,
        platform: "darwin",
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url, options = {}) {
          calls.push({ url, authorization: options.headers?.Authorization || null, body: String(options.body || "") });
          if (url === "https://auth.kimi.com/api/oauth/token") {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                access_token: "fresh-kimi-token",
                refresh_token: "fresh-refresh-token",
                expires_in: 900,
                scope: "kimi-code",
                token_type: "Bearer",
              }),
            });
          }
          if (url === "https://api.kimi.com/coding/v1/usages") {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                usage: { used: 4, limit: 10, resetTime: "2026-05-04T06:02:56.054Z" },
              }),
            });
          }
          return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
        },
      });

      // Other providers (e.g. OpenCode Go when OPENCODE_GO_WORKSPACE_ID is
      // set in the test process env) may schedule their own fetchImpl calls
      // in parallel; pick the Kimi ones by URL so the assertions don't
      // depend on Promise.all slot order.
      const kimiCalls = calls.filter((c) => urlHostMatches(c.url, "kimi.com"));
      assert.equal(kimiCalls[0].url, "https://auth.kimi.com/api/oauth/token");
      assert.match(kimiCalls[0].body, /grant_type=refresh_token/);
      assert.match(kimiCalls[0].body, /refresh_token=refresh-kimi-token/);
      assert.equal(kimiCalls[1].authorization, "Bearer fresh-kimi-token");
      assert.equal(result.kimi.error, null);
      assert.equal(result.kimi.primary_window.used_percent, 40);

      const saved = JSON.parse(fs.readFileSync(credsPath, "utf8"));
      assert.equal(saved.access_token, "fresh-kimi-token");
      assert.equal(saved.refresh_token, "fresh-refresh-token");
      assert.ok(saved.expires_at > Date.now() / 1000);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("loadKimiCredentials", () => {
  it("returns null when Kimi credentials are absent", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-kimi-missing-"));
    try {
      assert.equal(loadKimiCredentials({ home: tmp }), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("normalizeKimiUsageResponse", () => {
  it("maps weekly, 5h, total, and parallel quota windows", () => {
    const result = normalizeKimiUsageResponse({
      usage: {
        limit: "100",
        used: "64",
        remaining: "36",
        resetTime: "2026-05-04T06:02:56.054721Z",
      },
      limits: [
        {
          window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
          detail: {
            limit: "100",
            used: "4",
            remaining: "96",
            resetTime: "2026-05-02T05:02:56.054721Z",
          },
        },
      ],
      parallel: { limit: "20" },
      totalQuota: { limit: "100", remaining: "99" },
      user: { membership: { level: "LEVEL_INTERMEDIATE" } },
      subType: "TYPE_PURCHASE",
    });

    assert.equal(result.membership_level, "LEVEL_INTERMEDIATE");
    assert.equal(result.subscription_type, "TYPE_PURCHASE");
    assert.equal(result.parallel_limit, 20);
    assert.deepEqual(result.primary_window, {
      used_percent: 64,
      reset_at: "2026-05-04T06:02:56.054Z",
    });
    assert.deepEqual(result.secondary_window, {
      used_percent: 4,
      reset_at: "2026-05-02T05:02:56.054Z",
    });
    assert.deepEqual(result.tertiary_window, {
      used_percent: 1,
      reset_at: null,
    });
  });

  it("returns null windows for invalid or zero limits", () => {
    const result = normalizeKimiUsageResponse({
      usage: { limit: "0", used: "12", remaining: "0" },
      limits: [{ detail: { limit: "bad", used: "1" } }],
      totalQuota: { limit: "0", remaining: "0" },
    });

    assert.equal(result.primary_window, null);
    assert.equal(result.secondary_window, null);
    assert.equal(result.tertiary_window, null);
    assert.equal(result.parallel_limit, null);
  });
});

describe("normalizeCursorUsageSummary", () => {
  it("preserves the exact billing-cycle duration for pace markers (#445)", () => {
    const result = normalizeCursorUsageSummary({
      billingCycleStart: "2026-08-04T03:32:21.000Z",
      billingCycleEnd: "2026-09-04T03:32:21.000Z",
      membershipType: "pro",
      individualUsage: {
        plan: {
          totalPercentUsed: 42.4,
          autoPercentUsed: 31.2,
          apiPercentUsed: 78.9,
        },
      },
    });

    const expectedSeconds = 31 * 24 * 60 * 60;
    assert.equal(result.primary_window.limit_window_seconds, expectedSeconds);
    assert.equal(result.secondary_window.limit_window_seconds, expectedSeconds);
    assert.equal(result.tertiary_window.limit_window_seconds, expectedSeconds);
  });

  it("maps total, auto, and api windows from usage-summary", () => {
    const result = normalizeCursorUsageSummary({
      billingCycleEnd: "2026-04-30T00:00:00.000Z",
      membershipType: "pro",
      individualUsage: {
        plan: {
          totalPercentUsed: 42.4,
          autoPercentUsed: 31.2,
          apiPercentUsed: 78.9,
        },
      },
    });

    assert.equal(result.membership_type, "pro");
    assert.deepEqual(result.primary_window, {
      used_percent: 42.4,
      reset_at: "2026-04-30T00:00:00.000Z",
    });
    assert.deepEqual(result.secondary_window, {
      used_percent: 31.2,
      reset_at: "2026-04-30T00:00:00.000Z",
    });
    assert.deepEqual(result.tertiary_window, {
      used_percent: 78.9,
      reset_at: "2026-04-30T00:00:00.000Z",
    });
  });

  it("falls back to used/limit when total percent is missing", () => {
    const result = normalizeCursorUsageSummary({
      billingCycleEnd: "2026-04-30T00:00:00.000Z",
      individualUsage: {
        plan: {
          used: 250,
          limit: 1000,
        },
      },
    });

    assert.equal(result.primary_window.used_percent, 25);
    assert.equal(result.secondary_window, null);
    assert.equal(result.tertiary_window, null);
  });

  it("prefers auto/api percent lanes over raw plan cents when both exist", () => {
    const result = normalizeCursorUsageSummary({
      billingCycleEnd: "2026-04-30T00:00:00.000Z",
      individualUsage: {
        plan: {
          used: 1,
          limit: 1_000_000,
          autoPercentUsed: 40,
          apiPercentUsed: 60,
        },
      },
    });

    assert.equal(result.primary_window.used_percent, 50);
    assert.equal(result.secondary_window.used_percent, 40);
    assert.equal(result.tertiary_window.used_percent, 60);
  });

  it("maps team onDemand when individual plan has no usable headline", () => {
    const result = normalizeCursorUsageSummary({
      billingCycleEnd: "2026-04-30T00:00:00.000Z",
      membershipType: "team",
      individualUsage: {},
      teamUsage: {
        onDemand: { used: 5000, limit: 10000 },
      },
    });

    assert.equal(result.primary_window.used_percent, 50);
  });

  it("uses team onDemand when enterprise individual lanes are 0% but pool has usage", () => {
    const result = normalizeCursorUsageSummary({
      billingCycleEnd: "2026-05-04T03:32:21.000Z",
      membershipType: "enterprise",
      limitType: "team",
      individualUsage: {
        plan: {
          enabled: true,
          used: 0,
          limit: 2000,
          totalPercentUsed: 0,
          autoPercentUsed: 0,
          apiPercentUsed: 0,
        },
        onDemand: { enabled: true, used: 0, limit: null },
      },
      teamUsage: {
        onDemand: { enabled: true, used: 1655, limit: 630000 },
      },
    });

    assert.ok(result.primary_window.used_percent > 0);
    assert.ok(result.primary_window.used_percent < 1);
  });
});

describe("normalizeCursorSandUsageStatus", () => {
  it("maps the official Grok Bot period to an independent exact-duration window", () => {
    const result = normalizeCursorSandUsageStatus({
      currentPeriodStart: "2026-08-26T17:22:03.913Z",
      nextResetAt: "2026-08-31T10:37:44.547Z",
      usagePercent: 0,
      includedLimitZero: false,
      hasNonZeroIncludedLimit: true,
    });

    assert.deepEqual(result, {
      used_percent: 0,
      reset_at: "2026-08-31T10:37:44.547Z",
      limit_window_seconds: 407741,
    });
  });

  it("hides Grok Bot for ineligible accounts", () => {
    assert.equal(normalizeCursorSandUsageStatus({
      currentPeriodStart: "2026-08-25T00:00:00.000Z",
      nextResetAt: "2026-09-01T00:00:00.000Z",
      usagePercent: 10,
    }, { eligible: false }), null);
  });

  it("hides zero-limit and malformed responses without fabricating a quota", () => {
    assert.equal(normalizeCursorSandUsageStatus({
      nextResetAt: "2026-09-01T00:00:00.000Z",
      usagePercent: 10,
      includedLimitZero: true,
    }), null);
    assert.equal(normalizeCursorSandUsageStatus({ usagePercent: 10 }), null);
    assert.equal(normalizeCursorSandUsageStatus({
      nextResetAt: "2026-09-01T00:00:00.000Z",
      usagePercent: "unknown",
    }), null);
  });
});

const kiro371UsageOutput = `Estimated Usage | resets on 2026-12-01 | KIRO PRO
Bonus credits
Trial credits: 0.00/500 credits used, expires in 347 days
Credits (375.70 of 618 covered in plan), 60.8%`;

describe("parseKiroUsageOutput", () => {
  const now = new Date("2026-04-03T00:00:00.000Z");

  it("parses legacy usage output with bonus credits", () => {
    const output = `
\u001b[32m┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓\u001b[0m
┃                                                          | KIRO FREE      ┃
┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
┃ Monthly credits:                                                          ┃
┃ ████████████████████████████████████████████████████████ 100% (resets on 01/01) ┃
┃                              (0.00 of 50 covered in plan)                 ┃
┃ Bonus credits:                                                            ┃
┃ 0.00/100 credits used, expires in 88 days                                 ┃
┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛`;

    const result = parseKiroUsageOutput(output, { now });

    assert.equal(result.plan_name, "KIRO FREE");
    assert.equal(result.primary_window.used_percent, 100);
    assert.equal(result.primary_window.reset_at, "2027-01-01T00:00:00.000Z");
    assert.equal(result.secondary_window.used_percent, 0);
    assert.ok(result.secondary_window.reset_at.startsWith("2026-06-30T"));
  });

  it("parses managed plan output without usage metrics", () => {
    const output = `
Plan: Q Developer Pro
Usage is managed by organization admin.
`;

    const result = parseKiroUsageOutput(output, { now });

    assert.equal(result.plan_name, "Q Developer Pro");
    assert.equal(result.primary_window.used_percent, 0);
    assert.equal(result.primary_window.reset_at, null);
    assert.equal(result.secondary_window, null);
  });

  it("parses the 3.7.1 V2 panel with wrapped bonus credits and no progress bar", () => {
    const result = parseKiroUsageOutput(kiro371UsageOutput, {
      now: new Date("2026-11-30T00:00:00.000Z"),
    });

    assert.equal(result.plan_name, "KIRO PRO");
    assert.equal(result.primary_window.used_percent.toFixed(1), "60.8");
    assert.equal(result.primary_window.reset_at, "2026-12-01T00:00:00.000Z");
    assert.deepEqual(result.secondary_window, {
      used_percent: 0,
      reset_at: "2027-11-12T00:00:00.000Z",
    });
  });
});

describe("fetchKiroLimits", () => {
  const now = new Date("2026-07-25T00:00:00.000Z");
  const usageOutput = `
Estimated Usage | resets on 2026-08-01 | KIRO PRO
████████████ 25%
(25 of 100 covered in plan)
`;
  const darwinPtyUsage = [
    "/usr/bin/script", "-q", "/dev/null", "/opt/kiro-cli", "chat", "--no-interactive", "/usage",
  ];

  async function fetchKiroVersion(version, ...usageResults) {
    const calls = [];
    const result = await fetchKiroLimits({
      now,
      platform: "darwin",
      commandRunner(command, args) {
        if (command === binaryProbe) return { status: 0, stdout: "/opt/kiro-cli\n" };
        if (command === "/opt/kiro-cli" && args[0] === "--version") {
          return { status: 0, stdout: `kiro-cli ${version}\n` };
        }
        calls.push([command, ...args]);
        return usageResults.shift();
      },
    });
    return { calls, result };
  }

  it("requests the V2 usage panel in a single PTY on kiro-cli 3.7.1", async () => {
    const { calls, result } = await fetchKiroVersion("3.7.1", { status: 0, stdout: kiro371UsageOutput });

    assert.deepEqual(calls, [[...darwinPtyUsage, "--v2"]]);
    assert.equal(result.error, null);
    assert.equal(result.plan_name, "KIRO PRO");
  });

  for (const [status, stream, diagnostic] of [
    [2, "stderr", "error: unexpected argument '--v2' found"],
    [0, "stdout", "error: unknown option: --v2"],
    [1, "stderr", "unrecognized option '--v2'"],
    [1, "stderr", "Found argument '--v2' which wasn't expected"],
  ]) {
    it(`retries once in the same PTY after ${diagnostic}`, async () => {
      const rejection = {
        status,
        [stream]: `kiro-cli\r\n  \x1b[31m${diagnostic}\x1b[0m  \r\nUsage: kiro-cli chat [OPTIONS]`,
      };
      const { calls, result } = await fetchKiroVersion("3.0.0", rejection, { status: 0, stdout: usageOutput });

      assert.deepEqual(calls, [[...darwinPtyUsage, "--v2"], darwinPtyUsage]);
      assert.equal(result.error, null);
      assert.equal(result.primary_window.used_percent, 25);
    });
  }

  it("returns a 3.x parse error without retrying when the CLI did not reject --v2", async () => {
    for (const response of [
      { status: 0, stdout: "What would you like to work on?" },
      { status: 2, stderr: "unknown option '--v2-preview'\nUsage: kiro-cli chat /usage --v2" },
      { status: 0, stdout: "unknown option '--v2' is an example diagnostic" },
    ]) {
      const { calls, result } = await fetchKiroVersion("3.7.1", response);

      assert.deepEqual(calls, [[...darwinPtyUsage, "--v2"]]);
      assert.match(result.error, /usage output format may have changed/);
    }
  });

  it("keeps a single flagged PTY call when 3.7.1 troubleshooting text quotes a rejection", async () => {
    const { calls, result } = await fetchKiroVersion("3.7.1", {
      status: 0,
      stdout: `Troubleshooting: If you see "unknown option '--v2'", check your CLI version.`,
    });

    assert.deepEqual(calls, [[...darwinPtyUsage, "--v2"]]);
    assert.match(result.error, /usage output format may have changed/);
  });

  it("returns an error on kiro-cli 4.0.0 when the flagged PTY call rejects --v2", async () => {
    const { calls, result } = await fetchKiroVersion(
      "4.0.0",
      { status: 2, stderr: "error: unexpected argument '--v2' found" },
      { status: 0, stdout: usageOutput },
    );

    assert.deepEqual(calls, [[...darwinPtyUsage, "--v2"]]);
    assert.match(result.error, /usage output format may have changed/);
  });

  it("uses a PTY first for kiro-cli 2.13 so /usage is not sent as a model prompt", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-kiro-credits-"));
    const calls = [];
    try {
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(trackerDir, { recursive: true });
      fs.writeFileSync(
        path.join(trackerDir, "kiro-credits.json"),
        JSON.stringify({
          version: 1,
          total_credits: 1796.45,
          record_count: 193,
          session_count: 19,
          file_count: 19,
          latest_at: "2026-07-22T15:28:20.659Z",
          updated_at: "2026-07-25T00:00:00.000Z",
        }),
      );
      const commandRunner = (command, args) => {
        calls.push({ command, args });
        if (command === binaryProbe) {
          return { status: 0, stdout: "/opt/kiro-cli\n", stderr: "" };
        }
        if (command === "/opt/kiro-cli" && args[0] === "--version") {
          return {
            status: 0,
            stdout: "kiro-cli 2.13.0\n",
            stderr: "",
          };
        }
        if (command === "/usr/bin/script") {
          assert.deepEqual(args, [
            "-q",
            "/dev/null",
            "/opt/kiro-cli",
            "chat",
            "--no-interactive",
            "/usage",
          ]);
          return { status: 0, stdout: usageOutput, stderr: "" };
        }
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      };

      const result = await fetchKiroLimits({
        commandRunner,
        now,
        platform: "darwin",
        home: tmp,
      });

      assert.equal(result.error, null);
      assert.equal(result.plan_name, "KIRO PRO");
      assert.equal(result.primary_window.used_percent, 25);
      assert.equal(
        result.primary_window.reset_at,
        "2026-08-01T00:00:00.000Z",
      );
      assert.equal(result.tracked_credits, 1796.45);
      assert.equal(result.tracked_credit_records, 193);
      assert.equal(result.tracked_credit_sessions, 19);
      assert.equal(result.tracked_credits_latest_at, "2026-07-22T15:28:20.659Z");
      assert.equal(
        calls.some(
          ({ command, args }) =>
            command === "/opt/kiro-cli" && args[0] === "chat",
        ),
        false,
        "2.13 must not run the unsafe pipe transport",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back from unparseable pipe output to the PTY on older Kiro versions", async () => {
    const calls = [];
    const commandRunner = (command, args) => {
      calls.push({ command, args });
      if (command === binaryProbe) {
        return { status: 0, stdout: "/opt/kiro-cli\n", stderr: "" };
      }
      if (command === "/opt/kiro-cli" && args[0] === "--version") {
        return {
          status: 0,
          stdout: "kiro-cli 2.12.3\n",
          stderr: "",
        };
      }
      if (command === "/opt/kiro-cli" && args[0] === "chat") {
        return {
          status: 0,
          stdout: "What would you like to work on?",
          stderr: "[INFO] MCP subsystem initialized",
        };
      }
      if (command === "/usr/bin/script") {
        return { status: 0, stdout: usageOutput, stderr: "" };
      }
      throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
    };

    const result = await fetchKiroLimits({
      commandRunner,
      now,
      platform: "darwin",
    });

    assert.equal(result.error, null);
    assert.equal(result.plan_name, "KIRO PRO");
    assert.deepEqual(calls.map(({ command, args }) => [command, ...args]), [
      [binaryProbe, "kiro-cli"],
      ["/opt/kiro-cli", "--version"],
      ["/opt/kiro-cli", "chat", "--no-interactive", "/usage"],
      darwinPtyUsage,
    ]);
  });

  it("keeps local usage_summary credits visible when kiro-cli is unavailable", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-kiro-local-credits-"));
    try {
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(trackerDir, { recursive: true });
      fs.writeFileSync(
        path.join(trackerDir, "kiro-credits.json"),
        JSON.stringify({
          version: 1,
          total_credits: 12.75,
          record_count: 4,
          session_count: 2,
          latest_at: "2026-07-22T15:28:20.659Z",
          updated_at: "2026-07-25T00:00:00.000Z",
        }),
      );

      const result = await fetchKiroLimits({
        home: tmp,
        globalBinDirs: [],
        commandRunner(command, args) {
          assert.equal(command, binaryProbe);
          assert.deepEqual(args, ["kiro-cli"]);
          return { status: 1, stdout: "", stderr: "" };
        },
      });

      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.equal(result.tracked_credits, 12.75);
      assert.equal(result.tracked_credit_records, 4);
      assert.equal(result.tracked_credit_sessions, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("finds kiro-cli in ~/.local/bin when a GUI launch has a minimal PATH (#1245)", {
    // Windows keeps the `where`-only lookup, so the directory fallback is POSIX-only.
    skip: process.platform === "win32",
  }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-kiro-local-bin-"));
    try {
      const localBin = path.join(tmp, ".local", "bin");
      fs.mkdirSync(localBin, { recursive: true });
      const kiroPath = path.join(localBin, "kiro-cli");
      fs.writeFileSync(kiroPath, "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
      const calls = [];
      const commandRunner = (command, args) => {
        calls.push([command, ...args]);
        // Minimal GUI PATH: `which kiro-cli` finds nothing.
        if (command === binaryProbe) return { status: 1, stdout: "", stderr: "" };
        if (command === kiroPath && args[0] === "--version") {
          return { status: 0, stdout: "kiro-cli 3.10.0\n", stderr: "" };
        }
        if (command === "/usr/bin/script" && args.includes(kiroPath)) {
          return { status: 0, stdout: kiro371UsageOutput, stderr: "" };
        }
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      };

      const result = await fetchKiroLimits({
        commandRunner,
        now,
        platform: "darwin",
        home: tmp,
        // Only probe the fixture dir so a host install (Homebrew, /usr/local) cannot interfere.
        globalBinDirs: [localBin],
      });

      const { commonGlobalBinDirectories } = require("../src/lib/command-runner");
      assert.ok(
        commonGlobalBinDirectories({ home: tmp, platform: "darwin" }).includes(localBin),
        "production search dirs should include ~/.local/bin",
      );
      assert.equal(result.error, null);
      assert.equal(result.plan_name, "KIRO PRO");
      assert.ok(result.primary_window, "quota window should be populated");
      assert.ok(
        calls.some(([command, ...args]) => command === "/usr/bin/script" && args.includes(kiroPath)),
        "usage should be read through the ~/.local/bin kiro-cli",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("skips a non-executable kiro-cli earlier in the search order (#1245)", {
    skip: process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0 && "root ignores execute bits"),
  }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-kiro-nonexec-"));
    try {
      const staleDir = path.join(tmp, "stale-bin");
      const localBin = path.join(tmp, ".local", "bin");
      fs.mkdirSync(staleDir, { recursive: true });
      fs.mkdirSync(localBin, { recursive: true });
      fs.writeFileSync(path.join(staleDir, "kiro-cli"), "not executable\n", { encoding: "utf8", mode: 0o644 });
      const kiroPath = path.join(localBin, "kiro-cli");
      fs.writeFileSync(kiroPath, "#!/bin/sh\n", { encoding: "utf8", mode: 0o755 });
      const used = [];
      const commandRunner = (command, args) => {
        if (command === binaryProbe) return { status: 1, stdout: "", stderr: "" };
        used.push(command === "/usr/bin/script" ? args.find((a) => String(a).endsWith("kiro-cli")) : command);
        if (command === kiroPath && args[0] === "--version") {
          return { status: 0, stdout: "kiro-cli 3.10.0\n", stderr: "" };
        }
        if (command === "/usr/bin/script" && args.includes(kiroPath)) {
          return { status: 0, stdout: kiro371UsageOutput, stderr: "" };
        }
        throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
      };

      const result = await fetchKiroLimits({
        commandRunner,
        now,
        platform: "darwin",
        home: tmp,
        globalBinDirs: [staleDir, localBin],
      });

      assert.equal(result.error, null);
      assert.ok(used.length > 0);
      assert.ok(used.every((p) => p === kiroPath), `expected only ${kiroPath}, got ${used.join(", ")}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("runCommand completion", () => {
  it("terminates a process group shortly after complete output arrives", async () => {
    const startedAt = Date.now();
    const result = await runCommand(
      null,
      process.execPath,
      [
        "-e",
        "process.stdout.write('usage complete\\n'); setInterval(() => {}, 1000);",
      ],
      {
        timeout: 5_000,
        completeWhen: (stdout) => stdout.includes("usage complete"),
        completionGraceMs: 25,
        killProcessGroup: true,
      },
    );

    assert.match(result.stdout, /usage complete/);
    assert.equal(result.error, undefined);
    assert.ok(
      Date.now() - startedAt < 2_000,
      "complete output should not wait for the hard timeout",
    );
  });
});

describe("normalizeGeminiQuotaResponse", () => {
  it("maps pro, flash, and flash-lite windows", () => {
    const result = normalizeGeminiQuotaResponse({
      email: "me@example.com",
      tier: "standard-tier",
      buckets: [
        { modelId: "gemini-2.5-pro", remainingFraction: 0.4, resetTime: "2026-04-04T10:00:00Z" },
        { modelId: "gemini-2.5-flash", remainingFraction: 0.8, resetTime: "2026-04-04T09:00:00Z" },
        { modelId: "gemini-2.5-flash-lite", remainingFraction: 0.9, resetTime: "2026-04-04T08:00:00Z" },
      ],
    });

    assert.equal(result.account_email, "me@example.com");
    assert.equal(result.account_plan, "Paid");
    assert.equal(result.primary_window.used_percent, 60);
    assert.equal(result.secondary_window.used_percent, 20);
    assert.equal(result.tertiary_window.used_percent, 10);
  });

  it("does not show epoch reset time when Gemini returns resetTime 0", () => {
    const result = normalizeGeminiQuotaResponse({
      buckets: [
        { modelId: "gemini-2.5-pro", remainingFraction: 0, resetTime: "0" },
        { modelId: "gemini-3-pro-preview", remainingFraction: 0, resetTime: "1970-01-01T00:00:00Z" },
      ],
    });

    assert.equal(result.primary_window.used_percent, 100);
    assert.equal(result.primary_window.reset_at, null);
  });
});

describe("normalizePlanLabel", () => {
  it("Title-cases a bare paid tier", () => {
    assert.equal(normalizePlanLabel("max", "Claude"), "Max");
  });

  it("returns null for the free tier", () => {
    assert.equal(normalizePlanLabel("free", "Cursor"), null);
  });

  it("strips a leading brand word and Title-cases the rest", () => {
    assert.equal(normalizePlanLabel("KIRO PROFESSIONAL", "Kiro"), "Professional");
  });

  it("Title-cases a lowercase tier", () => {
    assert.equal(normalizePlanLabel("business", "Codex"), "Business");
  });

  it("normalizes machine-readable separators in provider plan ids", () => {
    assert.equal(normalizePlanLabel("personal_standard", "Qoder"), "Personal Standard");
  });

  it("returns null for a null tier", () => {
    assert.equal(normalizePlanLabel(null, "Codex"), null);
  });

  it("returns null when the tier is just the brand placeholder", () => {
    assert.equal(normalizePlanLabel("Kiro", "Kiro"), null);
  });
});

describe("getUsageLimits plan_label", () => {
  it("populates plan_label for a paid Claude account", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-plan-paid-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "paid-claude-token",
            subscriptionType: "max",
            rateLimitTier: "tier-1",
          },
        }),
      );

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                five_hour: { utilization: 0.4 },
                seven_day: { utilization: 0.12 },
                seven_day_opus: null,
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.claude.configured, true);
      assert.equal(result.claude.error, null);
      assert.equal(result.claude.plan_label, "Max");
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Grok bypasses withPlanLabel on purpose: the shared normalizer Title-Cases
  // ("Supergrok Heavy", "Api Key") and maps "free" to null, but xAI's
  // subscription_tier_display is already the exact product name and Free is a tier users
  // asked to see (#635). Routing grok back through withPlanLabel breaks both.
  it("surfaces Grok's subscription tier verbatim, including Free", async () => {
    async function grokPlanLabel(subscriptionTier) {
      resetUsageLimitsCache();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-plan-grok-"));
      try {
        const grokHome = path.join(tmp, ".grok");
        fs.mkdirSync(grokHome, { recursive: true });
        fs.writeFileSync(
          path.join(grokHome, "auth.json"),
          JSON.stringify({ "https://auth.x.ai::test": { key: "grok-token" } }),
          "utf8",
        );

        const result = await getUsageLimits({
          home: tmp,
          platform: "linux",
          providerTimeoutMs: 1000,
          securityRunner() {
            return { status: 1, stdout: "" };
          },
          commandRunner() {
            return { status: 1, stdout: "" };
          },
          fetchImpl(url) {
            if (typeof url === "string" && url.startsWith("https://cli-chat-proxy.grok.com/v1/billing")) {
              return Promise.resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  config: {
                    currentPeriod: {
                      type: "USAGE_PERIOD_TYPE_WEEKLY",
                      start: "2026-09-08T00:00:00+00:00",
                      end: "2026-09-15T00:00:00+00:00",
                    },
                    creditUsagePercent: 12,
                    onDemandCap: { val: 0 },
                    onDemandUsed: { val: 0 },
                    isUnifiedBillingUser: true,
                  },
                }),
              });
            }
            if (url === "https://cli-chat-proxy.grok.com/v1/settings") {
              return Promise.resolve({ ok: true, status: 200, json: async () => ({
                subscription_tier_display: subscriptionTier,
              }) });
            }
            return pendingUnlessCodexReset(url);
          },
        });

        assert.equal(result.grok.configured, true);
        assert.equal(result.grok.error, null);
        return result.grok.plan_label;
      } finally {
        resetUsageLimitsCache();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }

    assert.equal(await grokPlanLabel("SuperGrok Heavy"), null);
    assert.equal(await grokPlanLabel("API Key"), null);
    assert.equal(await grokPlanLabel("Free"), null);
    assert.equal(await grokPlanLabel("TIER_UNSPECIFIED"), null);

    async function legacyGrokPlanLabel(subscriptionTier) {
      resetUsageLimitsCache();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-plan-grok-legacy-"));
      try {
        const grokHome = path.join(tmp, ".grok");
        fs.mkdirSync(grokHome, { recursive: true });
        fs.writeFileSync(
          path.join(grokHome, "auth.json"),
          JSON.stringify({ "https://auth.x.ai::test": { key: "grok-token" } }),
          "utf8",
        );

        const result = await getUsageLimits({
          home: tmp,
          platform: "linux",
          providerTimeoutMs: 1000,
          securityRunner() {
            return { status: 1, stdout: "" };
          },
          commandRunner() {
            return { status: 1, stdout: "" };
          },
          fetchImpl(url) {
            if (typeof url === "string" && url.startsWith("https://cli-chat-proxy.grok.com/v1/billing")) {
              return Promise.resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  config: {
                    currentPeriod: {
                      type: "USAGE_PERIOD_TYPE_WEEKLY",
                      start: "2026-09-08T00:00:00+00:00",
                      end: "2026-09-15T00:00:00+00:00",
                    },
                    creditUsagePercent: 12,
                    onDemandCap: { val: 0 },
                    onDemandUsed: { val: 0 },
                  },
                }),
              });
            }
            if (url === "https://cli-chat-proxy.grok.com/v1/settings") {
              return Promise.resolve({ ok: true, status: 200, json: async () => ({
                subscription_tier_display: subscriptionTier,
              }) });
            }
            return pendingUnlessCodexReset(url);
          },
        });

        assert.equal(result.grok.configured, true);
        assert.equal(result.grok.error, null);
        return result.grok.plan_label;
      } finally {
        resetUsageLimitsCache();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }

    assert.equal(await legacyGrokPlanLabel("SuperGrok Heavy"), "SuperGrok Heavy");
    assert.equal(await legacyGrokPlanLabel("API Key"), "API Key");
    assert.equal(await legacyGrokPlanLabel("Free"), "Free");
    assert.equal(await legacyGrokPlanLabel("TIER_UNSPECIFIED"), null);
  });

  it("leaves plan_label null for a free Claude account", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-plan-free-"));
    try {
      const claudeDir = path.join(tmp, ".claude");
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "free-claude-token",
            subscriptionType: "free",
          },
        }),
      );

      const result = await getUsageLimits({
        home: tmp,
        platform: "linux",
        providerTimeoutMs: 1000,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner() {
          return { status: 1, stdout: "" };
        },
        fetchImpl(url) {
          if (typeof url === "string" && url === "https://api.anthropic.com/api/oauth/usage") {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                five_hour: { utilization: 0.1 },
                seven_day: { utilization: 0.05 },
                seven_day_opus: null,
              }),
            });
          }
          return pendingUnlessCodexReset(url);
        },
      });

      assert.equal(result.claude.configured, true);
      assert.equal(result.claude.error, null);
      assert.equal(result.claude.plan_label, null);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("getUsageLimits Ark timeout fallback", () => {
  it("does not return an unverified Ark cache after timeout and forwards the requested platform", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-ark-timeout-"));
    try {
      // Install-evidence dir: without ~/.arkcli the provider bails out
      // before any probe, and the timeout path below never runs.
      fs.mkdirSync(path.join(tmp, ".arkcli"), { recursive: true });
      const nowMs = Date.now();
      writeArkCodingPlanLimitsCache({
        configured: true,
        error: null,
        plan_label: "Lite",
        primary_window: {
          used_percent: 42,
          reset_at: new Date(nowMs + 3_600_000).toISOString(),
          unit: "calls",
        },
      }, { home: tmp, nowMs });

      const calls = [];
      const result = await getUsageLimits({
        home: tmp,
        platform: "win32",
        providerTimeoutMs: 20,
        securityRunner() {
          return { status: 1, stdout: "" };
        },
        commandRunner(command, args) {
          calls.push({ command, args });
          if (command === "where" && args?.[0] === "arkcli") {
            return { status: 0, stdout: "C:\\Program Files\\arkcli.exe\n", stderr: "" };
          }
          // The provider spawns the resolved absolute path, never a bare
          // "arkcli" — hang it so the outer provider timeout fires.
          if (/arkcli(\.exe)?$/i.test(command)) return new Promise(() => {});
          return { status: 1, stdout: "", stderr: "" };
        },
        fetchImpl() {
          return new Promise(() => {});
        },
      });

      assert.deepEqual(calls.find(({ command, args }) => command === "where" && args?.[0] === "arkcli")?.args, ["arkcli"]);
      assert.equal(result.codingPlan.configured, true);
      assert.equal(result.codingPlan.stale, undefined);
      assert.match(result.codingPlan.error, /timed out/i);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("getUsageLimits Claude stale fallback", () => {
  const FUTURE_RESET = "2099-01-01T00:00:00.000Z";

  const CLAUDE_TOKEN_EXPIRES_AT_MS = Date.now() + 6 * 60 * 60 * 1000;

  function makeClaudeHome(tmp, { expiresAt = CLAUDE_TOKEN_EXPIRES_AT_MS } = {}) {
    const claudeDir = path.join(tmp, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "claude-token", expiresAt } }),
    );
  }

  function runLimits(tmp, claudeResponder, extraOptions = {}) {
    return getUsageLimits({
      home: tmp,
      platform: "linux",
      providerTimeoutMs: 1000,
      securityRunner() {
        return { status: 1, stdout: "" };
      },
      commandRunner() {
        return { status: 1, stdout: "" };
      },
      fetchImpl(url) {
        if (url === "https://api.anthropic.com/api/oauth/usage") return claudeResponder();
        return pendingUnlessCodexReset(url);
      },
      ...extraOptions,
    });
  }

  function ageClaudeCache(tmp, ageMs) {
    const cachePath = path.join(tmp, ".tokentracker", "tracker", "claude-usage-limits-cache.json");
    const payload = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    payload.claude.cached_at = new Date(Date.now() - ageMs).toISOString();
    fs.writeFileSync(cachePath, JSON.stringify(payload, null, 2));
  }

  it("serves the last successful read when a later fetch is rate limited", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-stale-"));
    try {
      makeClaudeHome(tmp);

      const ok = await runLimits(tmp, () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            five_hour: { utilization: 11, resets_at: FUTURE_RESET },
            seven_day: { utilization: 81, resets_at: FUTURE_RESET },
            seven_day_opus: null,
          }),
        }),
      );
      assert.equal(ok.claude.error, null);
      assert.equal(ok.claude.five_hour.utilization, 11);
      assert.notEqual(ok.claude.stale, true);

      // Age the disk cache past the short fresh-cache TTL, then drop the in-memory cache
      // so the next call actually re-fetches and hits the 429 fallback branch.
      ageClaudeCache(tmp, 11 * 60 * 1000);
      resetUsageLimitsCache();

      const limited = await runLimits(tmp, () =>
        Promise.resolve({
          ok: false,
          status: 429,
          headers: { get: () => null },
        }),
      );
      // Bars stay visible from disk cache instead of flipping to a red error.
      assert.equal(limited.claude.configured, true);
      assert.equal(limited.claude.error, null);
      assert.equal(limited.claude.stale, true);
      assert.equal(limited.claude.five_hour.utilization, 11);
      assert.equal(limited.claude.seven_day.utilization, 81);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses a recent disk cache instead of refetching Claude after process cache reset", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-fresh-cache-"));
    try {
      makeClaudeHome(tmp);

      let claudeCalls = 0;
      const ok = await runLimits(tmp, () => {
        claudeCalls += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            five_hour: { utilization: 22, resets_at: FUTURE_RESET },
            seven_day: { utilization: 44, resets_at: FUTURE_RESET },
            seven_day_opus: null,
          }),
        });
      });
      assert.equal(ok.claude.error, null);
      assert.equal(ok.claude.five_hour.utilization, 22);
      assert.equal(claudeCalls, 1);

      resetUsageLimitsCache();
      const cached = await runLimits(tmp, () => {
        claudeCalls += 1;
        throw new Error("Claude endpoint should not be called while disk cache is fresh");
      });

      assert.equal(claudeCalls, 1);
      assert.equal(cached.claude.configured, true);
      assert.equal(cached.claude.error, null);
      assert.equal(cached.claude.stale, false);
      assert.equal(cached.claude.five_hour.utilization, 22);
      assert.equal(cached.claude.seven_day.utilization, 44);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("forceRefresh punches through the fresh disk cache and hits upstream", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-force-refresh-"));
    try {
      makeClaudeHome(tmp);

      let claudeCalls = 0;
      const first = await runLimits(tmp, () => {
        claudeCalls += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            five_hour: { utilization: 22, resets_at: FUTURE_RESET },
            seven_day: { utilization: 44, resets_at: FUTURE_RESET },
            seven_day_opus: null,
          }),
        });
      });
      assert.equal(first.claude.five_hour.utilization, 22);
      assert.equal(claudeCalls, 1);

      // Simulates the refresh=1 path: in-memory cache cleared + forceRefresh.
      resetUsageLimitsCache();
      const refreshed = await runLimits(
        tmp,
        () => {
          claudeCalls += 1;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              five_hour: { utilization: 33, resets_at: FUTURE_RESET },
              seven_day: { utilization: 55, resets_at: FUTURE_RESET },
              seven_day_opus: null,
            }),
          });
        },
        { forceRefresh: true },
      );

      assert.equal(claudeCalls, 2, "forceRefresh must bypass the fresh disk cache");
      assert.equal(refreshed.claude.error, null);
      assert.notEqual(refreshed.claude.stale, true);
      assert.equal(refreshed.claude.five_hour.utilization, 33);
      assert.equal(refreshed.claude.seven_day.utilization, 55);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("forceRefresh still honors an active 429 cooldown", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-force-cooldown-"));
    try {
      makeClaudeHome(tmp);
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(trackerDir, { recursive: true });
      fs.writeFileSync(
        path.join(trackerDir, "claude-usage-rate-limit.json"),
        JSON.stringify({ retry_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() }),
      );

      let claudeCalls = 0;
      const limited = await runLimits(
        tmp,
        () => {
          claudeCalls += 1;
          throw new Error("Claude endpoint must not be called during an active cooldown");
        },
        { forceRefresh: true },
      );

      assert.equal(claudeCalls, 0, "forceRefresh must never bypass the 429 cooldown");
      assert.equal(limited.claude.configured, true);
      assert.match(limited.claude.error, /rate limited \(429\)/);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("drops a stamped cooldown when the access token rotates", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-cooldown-rotate-"));
    try {
      makeClaudeHome(tmp);

      const first = await runLimits(tmp, () => Promise.resolve({
        ok: false,
        status: 429,
        headers: { get: (h) => (h === "retry-after" ? "600" : null) },
      }));
      assert.match(first.claude.error, /retry in ~10m/);

      const cooldownPath = path.join(tmp, ".tokentracker", "tracker", "claude-usage-rate-limit.json");
      const cooldown = JSON.parse(fs.readFileSync(cooldownPath, "utf8"));
      assert.equal(cooldown.token_expires_at, new Date(CLAUDE_TOKEN_EXPIRES_AT_MS).toISOString());
      assert.equal(JSON.stringify(cooldown).includes("claude-token"), false);

      fs.writeFileSync(
        path.join(tmp, ".claude", ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "claude-token-rotated",
            expiresAt: CLAUDE_TOKEN_EXPIRES_AT_MS + 60 * 60 * 1000,
          },
        }),
      );

      let claudeCalls = 0;
      resetUsageLimitsCache();
      const retried = await runLimits(tmp, () => {
        claudeCalls += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            five_hour: { utilization: 7, resets_at: FUTURE_RESET },
            seven_day: { utilization: 8, resets_at: FUTURE_RESET },
            seven_day_opus: null,
          }),
        });
      });

      assert.equal(claudeCalls, 1, "a new token must be allowed to retry immediately");
      assert.equal(retried.claude.error, null);
      assert.equal(retried.claude.five_hour.utilization, 7);
      assert.equal(fs.existsSync(cooldownPath), false);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps a stamped cooldown while the same token is still armed", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-cooldown-match-"));
    try {
      makeClaudeHome(tmp);
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(trackerDir, { recursive: true });
      fs.writeFileSync(
        path.join(trackerDir, "claude-usage-rate-limit.json"),
        JSON.stringify({
          retry_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          token_expires_at: new Date(CLAUDE_TOKEN_EXPIRES_AT_MS).toISOString(),
        }),
      );

      let claudeCalls = 0;
      const limited = await runLimits(tmp, () => {
        claudeCalls += 1;
        throw new Error("Claude endpoint must not be called during a matching cooldown");
      });

      assert.equal(claudeCalls, 0);
      assert.match(limited.claude.error, /rate limited \(429\)/);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("honors a cooldown file written before token stamping as still active", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-cooldown-legacy-"));
    try {
      makeClaudeHome(tmp);
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(trackerDir, { recursive: true });
      fs.writeFileSync(
        path.join(trackerDir, "claude-usage-rate-limit.json"),
        JSON.stringify({ retry_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() }),
      );

      let claudeCalls = 0;
      const limited = await runLimits(tmp, () => {
        claudeCalls += 1;
        throw new Error("legacy cooldown files without a token stamp must still block");
      });

      assert.equal(claudeCalls, 0);
      assert.match(limited.claude.error, /rate limited \(429\)/);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("leaves a naturally expired cooldown file in place", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-cooldown-elapsed-"));
    try {
      makeClaudeHome(tmp);
      const trackerDir = path.join(tmp, ".tokentracker", "tracker");
      fs.mkdirSync(trackerDir, { recursive: true });
      const cooldownPath = path.join(trackerDir, "claude-usage-rate-limit.json");
      fs.writeFileSync(
        cooldownPath,
        JSON.stringify({
          retry_at: new Date(Date.now() - 1000).toISOString(),
          token_expires_at: new Date(CLAUDE_TOKEN_EXPIRES_AT_MS).toISOString(),
        }),
      );

      let claudeCalls = 0;
      await runLimits(tmp, () => {
        claudeCalls += 1;
        return Promise.resolve({ ok: false, status: 500 });
      });

      assert.equal(claudeCalls, 1, "an elapsed cooldown must not block a retry");
      assert.equal(fs.existsSync(cooldownPath), true, "elapsed cooldown files are left for the next write/clear");
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("surfaces the error when a fetch fails and there is no cached fallback", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-nocache-"));
    try {
      makeClaudeHome(tmp);

      const limited = await runLimits(tmp, () =>
        Promise.resolve({
          ok: false,
          status: 429,
          headers: { get: () => null },
        }),
      );
      assert.equal(limited.claude.configured, true);
      assert.match(limited.claude.error, /rate limited \(429\)/);
      assert.notEqual(limited.claude.stale, true);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("records a cooldown on 429 and stops calling the endpoint until it expires", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-cooldown-"));
    try {
      makeClaudeHome(tmp);

      let claudeCalls = 0;
      const responder = () => {
        claudeCalls += 1;
        return Promise.resolve({
          ok: false,
          status: 429,
          headers: { get: (h) => (h === "retry-after" ? "600" : null) },
        });
      };

      const first = await runLimits(tmp, responder);
      assert.equal(claudeCalls, 1);
      assert.match(first.claude.error, /retry in ~10m/);

      // Cooldown is active — the next call must not touch the endpoint again.
      resetUsageLimitsCache();
      const second = await runLimits(tmp, responder);
      assert.equal(claudeCalls, 1, "endpoint must not be called again during cooldown");
      assert.match(second.claude.error, /retry in ~\d+m/);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("clears the cooldown and resumes once a fetch succeeds", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-recover-"));
    try {
      makeClaudeHome(tmp);

      await runLimits(tmp, () =>
        Promise.resolve({
          ok: false,
          status: 429,
          headers: { get: (h) => (h === "retry-after" ? "600" : null) },
        }),
      );
      const cooldownPath = path.join(tmp, ".tokentracker", "tracker", "claude-usage-rate-limit.json");
      assert.ok(fs.existsSync(cooldownPath), "cooldown file should be written on 429");

      // A test can't wait out a 10m cooldown, so clear it to simulate expiry, then succeed.
      fs.unlinkSync(cooldownPath);
      resetUsageLimitsCache();
      const ok = await runLimits(tmp, () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            five_hour: { utilization: 5, resets_at: FUTURE_RESET },
            seven_day: { utilization: 9, resets_at: FUTURE_RESET },
            seven_day_opus: null,
          }),
        }),
      );
      assert.equal(ok.claude.error, null);
      assert.equal(ok.claude.five_hour.utilization, 5);
      assert.equal(fs.existsSync(cooldownPath), false, "cooldown file should be cleared on success");
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("drops cached windows whose reset has already passed", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-limits-claude-expired-"));
    try {
      makeClaudeHome(tmp);

      const ok = await runLimits(tmp, () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            five_hour: { utilization: 50, resets_at: "2000-01-01T00:00:00.000Z" },
            seven_day: { utilization: 81, resets_at: FUTURE_RESET },
            seven_day_opus: null,
          }),
        }),
      );
      assert.equal(ok.claude.error, null);

      ageClaudeCache(tmp, 11 * 60 * 1000);
      resetUsageLimitsCache();

      const limited = await runLimits(tmp, () =>
        Promise.resolve({
          ok: false,
          status: 429,
          headers: { get: () => null },
        }),
      );
      assert.equal(limited.claude.stale, true);
      // Expired 5h window is dropped; the still-valid 7d window survives.
      assert.equal(limited.claude.five_hour, null);
      assert.equal(limited.claude.seven_day.utilization, 81);
    } finally {
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("cacheExpiresAtMs", () => {
  const fetchedAt = Date.parse("2026-07-06T12:00:00Z");
  const TTL_MS = 2 * 60 * 1000;
  const MIN_TTL_MS = 5 * 1000;

  it("expires at the earliest upcoming reset when it lands inside the TTL", () => {
    const resetMs = fetchedAt + 60 * 1000;
    const data = {
      claude: {
        five_hour: { utilization: 90, resets_at: new Date(resetMs).toISOString() },
        seven_day: { utilization: 10, resets_at: new Date(fetchedAt + 86400 * 1000).toISOString() },
      },
    };
    assert.equal(cacheExpiresAtMs(data, fetchedAt), resetMs);
  });

  it("converts Codex unix-second reset stamps", () => {
    const resetMs = fetchedAt + 90 * 1000;
    const data = { codex: { primary_window: { used_percent: 80, reset_at: resetMs / 1000 } } };
    assert.equal(cacheExpiresAtMs(data, fetchedAt), resetMs);
  });

  it("finds resets nested inside weekly_scoped arrays", () => {
    const resetMs = fetchedAt + 30 * 1000;
    const data = {
      claude: {
        weekly_scoped: [{ label: "Fable", utilization: 8, resets_at: new Date(resetMs).toISOString() }],
      },
    };
    assert.equal(cacheExpiresAtMs(data, fetchedAt), resetMs);
  });

  it("falls back to the full TTL when every reset is beyond it", () => {
    const data = {
      claude: { five_hour: { utilization: 5, resets_at: new Date(fetchedAt + 5 * 3600 * 1000).toISOString() } },
    };
    assert.equal(cacheExpiresAtMs(data, fetchedAt), fetchedAt + TTL_MS);
  });

  it("falls back to the full TTL when there are no reset stamps", () => {
    assert.equal(cacheExpiresAtMs({ claude: { configured: false } }, fetchedAt), fetchedAt + TTL_MS);
  });

  it("ignores resets already in the past", () => {
    const data = {
      claude: { five_hour: { utilization: 5, resets_at: new Date(fetchedAt - 1000).toISOString() } },
    };
    assert.equal(cacheExpiresAtMs(data, fetchedAt), fetchedAt + TTL_MS);
  });

  it("floors an imminent reset to the minimum TTL so polls cannot hammer upstream", () => {
    const data = {
      claude: { five_hour: { utilization: 99, resets_at: new Date(fetchedAt + 1000).toISOString() } },
    };
    assert.equal(cacheExpiresAtMs(data, fetchedAt), fetchedAt + MIN_TTL_MS);
  });
});

describe("OpenCode Go limits cache credential provenance", () => {
  afterEach(() => {
    resetUsageLimitsCache();
  });

  it("persists env provenance and restores it from the stale fallback", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-opencode-cache-"));
    const trackerDir = path.join(tmp, ".tokentracker", "tracker");
    fs.mkdirSync(trackerDir, { recursive: true });
    const baseOptions = {
      home: tmp,
      trackerDir,
      env: { OPENCODE_GO_API_KEY: "env-key-123456" },
      platform: "linux",
      providerTimeoutMs: 1000,
      securityRunner() {
        return { status: 1, stdout: "" };
      },
      commandRunner() {
        return { status: 1, stdout: "" };
      },
    };
    try {
      const live = await getUsageLimits({
        ...baseOptions,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return {};
          },
          async text() {
            return JSON.stringify({
              useBalance: false,
              rollingUsage: { status: "ok", usagePercent: 42, resetInSec: 12345 },
              weeklyUsage: { status: "ok", usagePercent: 18, resetInSec: 678901 },
              monthlyUsage: { status: "ok", usagePercent: 7, resetInSec: 2592000 },
            });
          },
        }),
      });
      assert.equal(live.opencodeGo.credential_source, "env");
      assert.equal(live.opencodeGo.stale, false);

      const cache = JSON.parse(
        fs.readFileSync(
          path.join(trackerDir, "opencode-go-usage-limits-cache.json"),
          "utf8",
        ),
      );
      assert.equal(cache.opencodeGo.credential_source, "env");

      resetUsageLimitsCache();
      const stale = await getUsageLimits({
        ...baseOptions,
        fetchImpl: async () => ({
          ok: false,
          status: 500,
          async json() {
            return {};
          },
          async text() {
            return "upstream unavailable";
          },
        }),
      });
      assert.equal(stale.opencodeGo.stale, true);
      assert.equal(stale.opencodeGo.credential_source, "env");
      assert.equal(stale.opencodeGo.primary_window?.used_percent, 42);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not let an old in-flight fetch repopulate caches after key replacement", async () => {
    resetUsageLimitsCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-opencode-inflight-"));
    const trackerDir = path.join(tmp, ".tokentracker", "tracker");
    fs.mkdirSync(trackerDir, { recursive: true });
    const options = {
      home: tmp,
      trackerDir,
      env: { OPENCODE_GO_API_KEY: "env-key-123456" },
      platform: "linux",
      // No aggregate/provider timeout: the old fetch must stay pending until
      // releaseFirst(), not race a timeout and settle early.
      providerTimeoutMs: 0,
      securityRunner() {
        return { status: 1, stdout: "" };
      },
      commandRunner() {
        return { status: 1, stdout: "" };
      },
    };
    const usageResponse = (percent) => ({
      ok: true,
      status: 200,
      async json() {
        return {};
      },
      async text() {
        return JSON.stringify({
          useBalance: false,
          rollingUsage: { status: "ok", usagePercent: percent, resetInSec: 12345 },
          weeklyUsage: { status: "ok", usagePercent: 18, resetInSec: 678901 },
          monthlyUsage: { status: "ok", usagePercent: 7, resetInSec: 2592000 },
        });
      },
    });
    const opencodeUsageUrl = "https://opencode.ai/zen/go/v1/usage";
    let opencodeFetchCalls = 0;
    let releaseFirst;
    let markFirstStarted;
    const firstStarted = new Promise((resolve) => {
      markFirstStarted = resolve;
    });
    const firstGate = new Promise((resolve) => {
      releaseFirst = () => resolve(usageResponse(42));
    });
    const fetchImpl = (url) => {
      if (url !== opencodeUsageUrl) {
        return Promise.resolve({
          ok: false,
          status: 500,
          async json() {
            return {};
          },
          async text() {
            return "unexpected provider request";
          },
        });
      }
      opencodeFetchCalls += 1;
      if (opencodeFetchCalls === 1) {
        markFirstStarted();
        return firstGate;
      }
      return Promise.resolve(usageResponse(7));
    };
    try {
      const firstPromise = getUsageLimits({ ...options, fetchImpl });
      await firstStarted;
      resetUsageLimitsCache({ invalidateInFlight: true });
      const fresh = await getUsageLimits({ ...options, fetchImpl });
      assert.equal(fresh.opencodeGo.primary_window?.used_percent, 7);
      const firstSettled = await Promise.race([
        firstPromise.then(
          () => true,
          () => true,
        ),
        // Give an early settlement a later turn to be observed, so the
        // false branch cannot win by draining first.
        new Promise((resolve) => setTimeout(() => resolve(false), 0)),
      ]);
      assert.equal(firstSettled, false, "the old fetch must still be pending");

      releaseFirst();
      await firstPromise;

      const after = await getUsageLimits({ ...options, fetchImpl });
      assert.equal(after.opencodeGo.primary_window?.used_percent, 7);
      const disk = JSON.parse(
        fs.readFileSync(
          path.join(trackerDir, "opencode-go-usage-limits-cache.json"),
          "utf8",
        ),
      );
      assert.equal(disk.opencodeGo.primary_window?.used_percent, 7);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("cursorSandDuplicatesGrokPool", () => {
  const { cursorSandDuplicatesGrokPool } = require("../src/lib/usage-limits");

  it("requires the same account, both period bounds, Grok Bot attribution and matching pool usage", () => {
    const reset_at = "2026-12-09T16:32:09.185Z";
    const sand = { used_percent: 54.8, reset_at, limit_window_seconds: 7 * 86400 };
    const grok = {
      billing_period_start: "2026-12-02T16:32:09.185Z",
      primary_window: { used_percent: 54.78, reset_at },
      products: [{ product: "GrokBot", window: { used_percent: 12, reset_at } }],
    };
    const duplicate = (window, pool = grok) =>
      cursorSandDuplicatesGrokPool({ quaternary_window: window }, pool, { sameAccount: true });
    assert.equal(duplicate(sand), true);
    assert.equal(cursorSandDuplicatesGrokPool({ quaternary_window: sand }, grok), false);
    assert.equal(duplicate(sand, { ...grok, products: [] }), false);
    assert.equal(duplicate(sand, { ...grok, stale: true }), false);
    assert.equal(duplicate(sand, { ...grok, billing_period_start: null }), false);
    assert.equal(duplicate({ ...sand, reset_at: "2026-12-16T16:32:09.185Z" }), false);
    assert.equal(duplicate({ ...sand, limit_window_seconds: 86400 }), false);
    assert.equal(duplicate({ ...sand, used_percent: 12 }), false);
    assert.equal(duplicate({ ...sand, used_percent: 55.1 }), false);
  });

  const encodeJwt = (payload) => {
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    return `${b64({ alg: "none" })}.${b64(payload)}.sig`;
  };
  const encodeSandUsageProto = (startMs, endMs, pct) => {
    const encodeVarint = (num) => {
      let value = BigInt(num);
      const bytes = [];
      while (value >= 0x80n) {
        bytes.push(Number((value & 0x7fn) | 0x80n));
        value >>= 7n;
      }
      bytes.push(Number(value));
      return Buffer.from(bytes);
    };
    const encodeProtoTimestamp = (ms) => {
      const sec = encodeVarint(Math.floor(ms / 1000));
      return Buffer.concat([Buffer.from([0x08]), sec]);
    };
    const startMsg = encodeProtoTimestamp(startMs);
    const endMsg = encodeProtoTimestamp(endMs);
    const pctBuf = Buffer.alloc(8);
    pctBuf.writeDoubleLE(pct, 0);
    return Buffer.concat([
      Buffer.from([0x0a, startMsg.length]),
      startMsg,
      Buffer.from([0x12, endMsg.length]),
      endMsg,
      Buffer.from([0x19]),
      pctBuf,
    ]);
  };

  async function readBoth(t, options = {}) {
    resetUsageLimitsCache();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-grok-cursor-pair-"));
    t.after(() => {
      resetUsageLimitsCache();
      fs.rmSync(home, { recursive: true, force: true });
    });
    const trackerDir = path.join(home, ".tokentracker", "tracker");
    const sub = "auth0|user_SHARED";
    const jwt = encodeJwt({ sub, exp: Math.floor(Date.now() / 1000) + 3600 });
    fs.mkdirSync(trackerDir, { recursive: true });
    fs.writeFileSync(path.join(trackerDir, "cursor-session.json"), JSON.stringify({ accessToken: jwt }));
    fs.mkdirSync(path.join(home, ".grok"));
    fs.writeFileSync(path.join(home, ".grok", "auth.json"), JSON.stringify({
      [options.legacy ? "https://auth.x.ai::client" : "cursor::session"]: {
        key: options.opaque ? "opaque" : encodeJwt({ sub: options.sub || sub }),
      },
    }));
    const start = Date.now() - 86400000;
    const end = start + 7 * 86400000;
    const iso = (ms) => new Date(ms).toISOString();
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    const proto = (body) => ({
      ok: true, status: 200, headers: { get: () => "application/proto" }, arrayBuffer: async () => body,
    });
    const plan = { totalPercentUsed: 40, autoPercentUsed: 23, apiPercentUsed: 57 };
    const result = await getUsageLimits({
      home, trackerDir, env: {},
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["cursor", "grok"].includes(id)),
      fetchImpl: async (url) => {
        switch (new URL(url).pathname.split("/").pop()) {
          case "usage-summary": return json({
            billingCycleStart: iso(start + (options.shift || 0)), billingCycleEnd: iso(end),
            membershipType: options.membership || "pro",
            individualUsage: { plan: { ...plan, ...options.plan } },
          });
          case "GetSandAccessStatus": return proto(Buffer.from([0x08, 0x01]));
          case "GetSandUsageStatus": return proto(encodeSandUsageProto(start, end, options.bot ?? 40));
          case "grok-build-xai-token": return json(options.exchange
            ? { outcome: "token", accessToken: "mock-xai" } : { outcome: "use_browser_sign_in" });
          case "billing": return json({
            subscriptionTier: "SuperGrok",
            config: {
              currentPeriod: { start: iso(start), end: iso(end) },
              creditUsagePercent: 40, onDemandCap: 5000, onDemandUsed: 1000,
              productUsage: [{ product: "GrokBot", usagePercent: 12 }, { product: "Cursor", usagePercent: 28 }],
            },
          });
          case "GetCurrentPeriodUsage": return json({
            billingCycleStart: start, billingCycleEnd: end, planUsage: plan,
            spendLimitUsage: { individualLimit: 5000, individualUsed: 1000 },
          });
          case "GetPlanInfo": return json({ isMerged: options.merged ?? true });
          case "GetHardLimit": return json({});
          default: return { ok: false, status: 500 };
        }
      },
    });
    assert.equal(result.grok.error, null);
    assert.deepEqual(result.cursor, { configured: false });
    assert.ok(!("cursor_pool" in result.grok) && !("cache_identity" in result.grok));
    return { ...result, trackerDir };
  }

  it("unifies shared Grok and Cursor limits onto the single Grok card while keeping Cursor disk cache intact", async (t) => {
    const { cursor, grok, trackerDir } = await readBoth(t);
    assert.deepEqual(cursor, { configured: false });
    assert.equal(grok.configured, true);
    assert.equal(grok.connection_source, "browser");
    assert.equal(grok.primary_window.used_percent, 40);
    assert.equal(grok.grok_models_window.used_percent, 23);
    assert.equal(grok.other_models_window.used_percent, 57);
    assert.equal(grok.secondary_window.used_percent, 20);
    assert.equal(grok.grok_bot_window, null);
    const disk = JSON.parse(fs.readFileSync(path.join(trackerDir, "cursor-usage-limits-cache.json"), "utf8"));
    assert.equal(disk.cursor.primary_window.used_percent, 40);
    assert.equal(disk.cursor.secondary_window.used_percent, 23);
    assert.ok(!("shared_windows" in disk.cursor));
  });

  it("retains xAI product shares, suppresses duplicate Sand Grok Bot, and surfaces independent Grok Bot on Grok", async (t) => {
    const { cursor, grok } = await readBoth(t, { exchange: true });
    assert.deepEqual(cursor, { configured: false });
    assert.equal(grok.products.length, 2);
    assert.equal(grok.grok_models_window, null);
    assert.equal(grok.other_models_window, null);
    assert.equal(grok.grok_bot_window, null);
    assert.equal(grok.secondary_window.used_percent, 20);

    // When Grok billing does not include GrokBot in products and Sand reports an independent percentage,
    // carry it on grok.grok_bot_window without emitting a second Cursor card.
    const independentBot = await readBoth(t, { bot: 12 });
    assert.deepEqual(independentBot.cursor, { configured: false });
    assert.equal(independentBot.grok.grok_bot_window?.used_percent, 12);

    // Even when Grok billing DOES report a GrokBot product share, a Sand quota with
    // a different percentage is an independent cap and must not be dropped.
    const independentBotWithProduct = await readBoth(t, { exchange: true, bot: 12 });
    assert.deepEqual(independentBotWithProduct.cursor, { configured: false });
    assert.equal(independentBotWithProduct.grok.products.length, 2);
    assert.equal(independentBotWithProduct.grok.grok_bot_window?.used_percent, 12);

    // When Cursor plan lacks model sub-windows, Grok keeps its own model windows intact.
    const planOnly = await readBoth(t, { plan: { autoPercentUsed: undefined, apiPercentUsed: undefined } });
    assert.deepEqual(planOnly.cursor, { configured: false });
    assert.equal(planOnly.grok.other_models_window.used_percent, 57);
  });

  it("does not cross-pollinate Cursor windows onto Grok when the accounts differ", async (t) => {
    const { cursor, grok } = await readBoth(t, { exchange: true, sub: "auth0|user_OTHER", bot: 12 });
    assert.deepEqual(cursor, { configured: false });
    assert.equal(grok.configured, true);
    assert.equal(grok.primary_window.used_percent, 40);
    assert.equal(grok.grok_bot_window, null);
  });

  it("upgrades stale cached Grok to fresh live Cursor data on the same account", async (t) => {
    resetUsageLimitsCache();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-grok-fresh-upgrade-"));
    t.after(() => {
      resetUsageLimitsCache();
      fs.rmSync(home, { recursive: true, force: true });
    });
    const trackerDir = path.join(home, ".tokentracker", "tracker");
    const sub = "auth0|user_UPGRADE";
    const jwt = encodeJwt({ sub, exp: Math.floor(Date.now() / 1000) + 3600 });
    fs.mkdirSync(trackerDir, { recursive: true });
    fs.writeFileSync(path.join(trackerDir, "cursor-session.json"), JSON.stringify({ accessToken: jwt }));
    fs.mkdirSync(path.join(home, ".grok"));
    fs.writeFileSync(path.join(home, ".grok", "auth.json"), JSON.stringify({
      "cursor::session": { key: jwt },
    }));
    const start = Date.now() - 86_400_000;
    const end = start + 7 * 86_400_000;
    const iso = (ms) => new Date(ms).toISOString();
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    const hiddenProviders = USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["cursor", "grok"].includes(id));

    // Seed Grok disk cache with 20% usage.
    await getUsageLimits({
      home, trackerDir, env: {}, hiddenProviders,
      fetchImpl: async (url) => {
        switch (new URL(url).pathname.split("/").pop()) {
          case "grok-build-xai-token": return json({ outcome: "token", accessToken: "mock-xai" });
          case "billing": return json({
            subscriptionTier: "SuperGrok",
            config: { currentPeriod: { start: iso(start), end: iso(end) }, creditUsagePercent: 20 },
          });
          case "usage-summary": return { ok: false, status: 503 };
          default: return { ok: false, status: 500 };
        }
      },
    });
    resetUsageLimitsCache();

    // Now Grok fails (serves 20% stale cache) while Cursor succeeds live with 65% usage -> live wins.
    const upgraded = await getUsageLimits({
      home, trackerDir, env: {}, hiddenProviders,
      fetchImpl: async (url) => {
        switch (new URL(url).pathname.split("/").pop()) {
          case "grok-build-xai-token": return json({ outcome: "token", accessToken: "mock-xai" });
          case "billing": return { ok: false, status: 503 };
          case "usage-summary": return json({
            billingCycleStart: iso(start), billingCycleEnd: iso(end),
            membershipType: "pro",
            individualUsage: { plan: { totalPercentUsed: 65, autoPercentUsed: 15, apiPercentUsed: 50 } },
          });
          default: return { ok: false, status: 500 };
        }
      },
    });
    assert.deepEqual(upgraded.cursor, { configured: false });
    assert.equal(upgraded.grok.stale, false);
    assert.equal(upgraded.grok.primary_window.used_percent, 65);
    assert.equal(upgraded.grok.grok_models_window.used_percent, 15);
    assert.equal(upgraded.grok.other_models_window.used_percent, 50);
  });

  it("never grafts Cursor's legacy monthly 0% stub onto a merged weekly Grok plan", async (t) => {
    resetUsageLimitsCache();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-grok-no-monthly-graft-"));
    t.after(() => {
      resetUsageLimitsCache();
      fs.rmSync(home, { recursive: true, force: true });
    });
    const trackerDir = path.join(home, ".tokentracker", "tracker");
    const sub = "auth0|user_MERGED_WEEKLY";
    const jwt = encodeJwt({ sub, exp: Math.floor(Date.now() / 1000) + 3600 });
    fs.mkdirSync(trackerDir, { recursive: true });
    fs.writeFileSync(path.join(trackerDir, "cursor-session.json"), JSON.stringify({ accessToken: jwt }));
    fs.mkdirSync(path.join(home, ".grok"));
    fs.writeFileSync(path.join(home, ".grok", "auth.json"), JSON.stringify({
      "cursor::session": { key: jwt },
    }));
    const weekStart = Date.now() - 6 * 86_400_000;
    const weekEnd = weekStart + 7 * 86_400_000;
    const monthStart = Date.now() - 21 * 86_400_000;
    const monthEnd = monthStart + 31 * 86_400_000;
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    const hiddenProviders = USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["cursor", "grok"].includes(id));

    const res = await getUsageLimits({
      home, trackerDir, env: {}, hiddenProviders,
      fetchImpl: async (url) => {
        switch (new URL(url).pathname.split("/").pop()) {
          case "grok-build-xai-token": return { ok: false, status: 429, json: async () => ({}) };
          case "GetCurrentPeriodUsage": return json({
            billingCycleStart: weekStart, billingCycleEnd: weekEnd,
            planUsage: { totalPercentUsed: 44.33, autoPercentUsed: 44.33 },
            spendLimitUsage: { individualLimit: 3000, individualRemaining: 3000, limitType: "user" },
            enabled: true,
          });
          case "GetPlanInfo": return json({
            isMerged: true,
            planInfo: { planName: "Premium", includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY", includedUsageResetsAt: weekEnd },
          });
          case "GetHardLimit": return json({ hardLimit: 30 });
          case "usage-summary": return json({
            billingCycleStart: new Date(monthStart).toISOString(),
            billingCycleEnd: new Date(monthEnd).toISOString(),
            membershipType: "premium",
            individualUsage: { plan: { enabled: true, totalPercentUsed: 0, autoPercentUsed: 0, apiPercentUsed: 0 } },
          });
          default: return { ok: false, status: 500, json: async () => ({}) };
        }
      },
    });
    assert.deepEqual(res.cursor, { configured: false });
    assert.equal(res.grok.plan_label, "Premium");
    assert.equal(res.grok.period_type, "weekly");
    assert.equal(res.grok.primary_window.used_percent, 44.33);
    assert.equal(res.grok.grok_models_window, null);
    assert.equal(res.grok.other_models_window, null);
    assert.equal(res.grok.secondary_window, null);
  });

  it("keeps stale merged weekly Grok cache when Cursor monthly 0% stub shares the month-end reset timestamp", async (t) => {
    resetUsageLimitsCache();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-grok-month-end-reset-"));
    t.after(() => {
      resetUsageLimitsCache();
      fs.rmSync(home, { recursive: true, force: true });
    });
    const trackerDir = path.join(home, ".tokentracker", "tracker");
    const sub = "auth0|user_MONTH_END";
    const jwt = encodeJwt({ sub, exp: Math.floor(Date.now() / 1000) + 3600 });
    fs.mkdirSync(trackerDir, { recursive: true });
    fs.writeFileSync(path.join(trackerDir, "cursor-session.json"), JSON.stringify({ accessToken: jwt }));
    fs.mkdirSync(path.join(home, ".grok"));
    fs.writeFileSync(path.join(home, ".grok", "auth.json"), JSON.stringify({
      "cursor::session": { key: jwt },
    }));
    const sharedReset = Date.now() + 2 * 86_400_000;
    const weekStart = sharedReset - 7 * 86_400_000;
    const monthStart = sharedReset - 31 * 86_400_000;
    const iso = (ms) => new Date(ms).toISOString();
    const json = (body) => ({ ok: true, status: 200, json: async () => body });
    const hiddenProviders = USAGE_LIMITS_PROVIDER_IDS.filter((id) => !["cursor", "grok"].includes(id));

    // Seed stale merged weekly Grok cache (Jan 25 -> Feb 1, 44% used).
    await getUsageLimits({
      home, trackerDir, env: {}, hiddenProviders,
      fetchImpl: async (url) => {
        switch (new URL(url).pathname.split("/").pop()) {
          case "grok-build-xai-token": return json({ outcome: "token", accessToken: "mock-xai" });
          case "billing": return json({
            subscriptionTier: "SuperGrok",
            config: {
              isUnifiedBillingUser: true,
              periodType: "USAGE_PERIOD_TYPE_WEEKLY",
              currentPeriod: { start: iso(weekStart), end: iso(sharedReset) },
              creditUsagePercent: 44,
            },
          });
          case "usage-summary": return { ok: false, status: 503 };
          default: return { ok: false, status: 500 };
        }
      },
    });
    resetUsageLimitsCache();

    // Grok billing temporarily fails (serves 44% stale weekly cache), while Cursor
    // returns a live monthly 0% stub ending on the EXACT same reset timestamp (Jan 1 -> Feb 1).
    const res = await getUsageLimits({
      home, trackerDir, env: {}, hiddenProviders,
      fetchImpl: async (url) => {
        switch (new URL(url).pathname.split("/").pop()) {
          case "grok-build-xai-token": return json({ outcome: "token", accessToken: "mock-xai" });
          case "billing": return { ok: false, status: 503 };
          case "usage-summary": return json({
            billingCycleStart: iso(monthStart),
            billingCycleEnd: iso(sharedReset),
            membershipType: "premium",
            individualUsage: { plan: { enabled: true, totalPercentUsed: 0, autoPercentUsed: 0, apiPercentUsed: 0 } },
          });
          default: return { ok: false, status: 500 };
        }
      },
    });
    assert.deepEqual(res.cursor, { configured: false });
    assert.equal(res.grok.stale, true);
    assert.equal(res.grok.period_type, "weekly");
    assert.equal(res.grok.primary_window.used_percent, 44);
  });

  it("does not read Cursor state DB or Grok auth.json when grok (or cursor) is hidden (#956)", async () => {
    const { resolveCursorPaths } = require("../src/lib/cursor-config");
    const { resolveGrokHome } = require("../src/lib/grok-limits");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-hidden-dedup-"));
    const trackerDir = path.join(tmp, ".tokentracker", "tracker");
    const origExistsSync = fs.existsSync;
    const origReadFileSync = fs.readFileSync;
    try {
      const env = {};
      const platform = "linux";
      const { stateDbPath, cliConfigPath } = resolveCursorPaths({ home: tmp, platform, env });
      const cursorSessionPath = path.join(trackerDir, "cursor-session.json");
      const grokAuthPath = path.join(resolveGrokHome({ home: tmp, env }), "auth.json");
      const sharedSubject = "google-oauth2|user_01HIDDEN_DEDUP";
      const jwt = encodeJwt({ sub: sharedSubject, exp: Math.floor(Date.now() / 1000) + 3600 });

      // Populate local Cursor and Grok files so any unguarded lookup hits them.
      fs.mkdirSync(path.dirname(stateDbPath), { recursive: true });
      fs.writeFileSync(stateDbPath, "not-a-real-db", "utf8");
      fs.mkdirSync(path.dirname(cliConfigPath), { recursive: true });
      fs.writeFileSync(cliConfigPath, JSON.stringify({ authInfo: { authId: sharedSubject } }), "utf8");
      fs.mkdirSync(trackerDir, { recursive: true });
      fs.writeFileSync(cursorSessionPath, JSON.stringify({ accessToken: jwt }), "utf8");
      fs.mkdirSync(path.dirname(grokAuthPath), { recursive: true });
      fs.writeFileSync(
        grokAuthPath,
        JSON.stringify({
          "cursor::session": {
            key: jwt,
            oidc_issuer: "https://cursor.com",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
        "utf8",
      );

      const touched = [];
      const recordPath = (target) => {
        if (typeof target === "string") touched.push(target);
      };
      fs.existsSync = (target) => {
        recordPath(target);
        return origExistsSync(target);
      };
      fs.readFileSync = (...args) => {
        recordPath(args[0]);
        return origReadFileSync(...args);
      };

      const silentRunner = () => ({ status: 1, stdout: "", stderr: "" });
      const pastMs = Date.now() - 2 * 86_400_000;
      const futureMs = Date.now() + 5 * 86_400_000;
      const pastIso = new Date(pastMs).toISOString();
      const futureIso = new Date(futureMs).toISOString();

      // Case 1: cursor hidden, grok visible and succeeds -> must not touch Cursor credential files.
      resetUsageLimitsCache();
      touched.length = 0;
      const cursorHidden = await getUsageLimits({
        home: tmp,
        trackerDir,
        env,
        platform,
        providerTimeoutMs: 2000,
        securityRunner: silentRunner,
        commandRunner: silentRunner,
        hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "grok"),
        fetchImpl: async (url) => {
          const parsed = new URL(String(url));
          if (parsed.origin === "https://api2.cursor.sh" && parsed.pathname === "/auth/grok-build-xai-token") {
            return {
              ok: true,
              status: 200,
              json: async () => ({ outcome: "token", accessToken: jwt, expiresInSeconds: 3600 }),
            };
          }
          if (parsed.origin === "https://cli-chat-proxy.grok.com" && parsed.pathname === "/v1/billing") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                subscriptionTier: "SuperGrok",
                config: {
                  currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: pastIso, end: futureIso },
                  creditUsagePercent: 40,
                },
              }),
            };
          }
          return { ok: false, status: 500, json: async () => ({}) };
        },
      });
      assert.deepEqual(cursorHidden.cursor, { configured: false });
      assert.equal(cursorHidden.grok.error, null);
      assert.equal(cursorHidden.grok.primary_window.used_percent, 40);
      assert.ok(
        !touched.some((p) => p === stateDbPath || p === cliConfigPath || p === cursorSessionPath),
        `hidden cursor must not be touched, saw: ${touched.join(", ")}`,
      );

      // Case 2: grok hidden -> hides the unified Grok provider (skips BOTH Grok and Cursor credential files).
      resetUsageLimitsCache();
      touched.length = 0;
      const grokHidden = await getUsageLimits({
        home: tmp,
        trackerDir,
        env,
        platform,
        providerTimeoutMs: 2000,
        securityRunner: silentRunner,
        commandRunner: silentRunner,
        hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "cursor"),
        fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      });
      assert.deepEqual(grokHidden.grok, { configured: false });
      assert.deepEqual(grokHidden.cursor, { configured: false });
      assert.ok(
        !touched.some(
          (p) => p === stateDbPath || p === cliConfigPath || p === cursorSessionPath || p === grokAuthPath,
        ),
        `hidden grok must not touch Grok or Cursor credential files, saw: ${touched.join(", ")}`,
      );

      // Case 3: both hidden -> neither Cursor credential files nor Grok auth.json touched.
      resetUsageLimitsCache();
      touched.length = 0;
      const bothHidden = await getUsageLimits({
        home: tmp,
        trackerDir,
        env,
        platform,
        providerTimeoutMs: 2000,
        securityRunner: silentRunner,
        commandRunner: silentRunner,
        hiddenProviders: [...USAGE_LIMITS_PROVIDER_IDS],
        fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      });
      assert.deepEqual(bothHidden.cursor, { configured: false });
      assert.deepEqual(bothHidden.grok, { configured: false });
      assert.ok(
        !touched.some(
          (p) => p === stateDbPath || p === cliConfigPath || p === cursorSessionPath || p === grokAuthPath,
        ),
        `hidden cursor/grok files must not be touched, saw: ${touched.join(", ")}`,
      );
    } finally {
      fs.existsSync = origExistsSync;
      fs.readFileSync = origReadFileSync;
      resetUsageLimitsCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
