"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, beforeEach, afterEach } = require("node:test");

const {
  OPENKODO_API_BASE_URL,
  OPENKODO_API_KEY_ENV,
  OPENKODO_PROVIDER_ID,
  deriveOpenkodoPlanLabel,
  fetchOpenkodoLimits,
  normalizeOpenkodoUsage,
  readOpenkodoApiKey,
  readOpenkodoBaseUrl,
  resolveOpenkodoConfigCandidates,
  resolveOpenkodoConfigPath,
  resolveOpenkodoOrigin,
} = require("../src/lib/openkodo-limits");

const NOW = Date.parse("2026-06-15T12:00:00Z");

let sandbox;
let previousKey;

function iso(ms) {
  return new Date(ms).toISOString();
}

function usagePayload(overrides = {}) {
  return {
    plan: "Pro",
    plan_code: "pro",
    period_end: "2026-07-01T00:00:00Z",
    credits_included_micros: 12_000_000,
    credits_remaining_micros: 9_500_000,
    credits_per_5h_micros: 1_500_000,
    cost_5h_micros: 400_000,
    oldest_5h: iso(NOW - 3_600_000),
    credits_per_week_micros: 6_000_000,
    cost_7d_micros: 2_400_000,
    oldest_7d: iso(NOW - 86_400_000),
    usage: {
      requests: 42,
      input_tokens: 1200,
      output_tokens: 300,
      cached_tokens: 80,
      cost_micros: 2_800_000,
      cache_hit_pct: 12.5,
    },
    ...overrides,
  };
}

function stubFetch({ status = 200, payload = usagePayload(), json = null } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      async json() {
        if (json) return json();
        return payload;
      },
    };
  };
  impl.calls = calls;
  return impl;
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "tt-openkodo-"));
  previousKey = process.env[OPENKODO_API_KEY_ENV];
  delete process.env[OPENKODO_API_KEY_ENV];
});

afterEach(() => {
  if (previousKey === undefined) delete process.env[OPENKODO_API_KEY_ENV];
  else process.env[OPENKODO_API_KEY_ENV] = previousKey;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function paths() {
  return {
    home: path.join(sandbox, "home"),
    trackerDir: path.join(sandbox, "tracker"),
  };
}

function writeCliConfig(config, { home, platform = "linux", env = {} } = {}) {
  const configPath = resolveOpenkodoConfigPath({ home, platform, env });
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config));
  return configPath;
}

test("normalizes dollar caps into a 5h window, a weekly window and the plan month", () => {
  const result = normalizeOpenkodoUsage(usagePayload(), { nowMs: NOW });

  const primary = result.primary_window;
  assert.equal(primary.used_credits, 0.4);
  assert.equal(primary.limit_credits, 1.5);
  assert.equal(primary.remaining_credits, 1.1);
  assert.equal(primary.unit, "usd");
  assert.ok(Math.abs(primary.used_percent - (400_000 / 1_500_000) * 100) < 1e-9);
  // A rolling window only knows when its oldest unit ages out.
  assert.equal(primary.reset_at, iso(NOW - 3_600_000 + 5 * 3_600_000));

  const secondary = result.secondary_window;
  assert.equal(secondary.used_credits, 2.4);
  assert.equal(secondary.limit_credits, 6);
  assert.equal(secondary.remaining_credits, 3.6);
  assert.ok(Math.abs(secondary.used_percent - 40) < 1e-9);
  assert.equal(secondary.reset_at, iso(NOW - 86_400_000 + 7 * 86_400_000));

  const tertiary = result.tertiary_window;
  // 12 included minus 9.5 left is 2.5 spent, against the 12 included cap.
  assert.equal(tertiary.used_credits, 2.5);
  assert.equal(tertiary.limit_credits, 12);
  assert.equal(tertiary.remaining_credits, 9.5);
  assert.ok(Math.abs(tertiary.used_percent - (2.5 / 12) * 100) < 1e-9);
  assert.equal(tertiary.reset_at, "2026-07-01T00:00:00.000Z");

  assert.deepEqual(result.usage, {
    requests: 42,
    input_tokens: 1200,
    output_tokens: 300,
    cached_tokens: 80,
    cost_micros: 2_800_000,
    cache_hit_pct: 12.5,
  });
});

test("survives payload variants the CLI ships", () => {
  // Numbers arrive as strings over some proxies; a missing plan string still
  // labels the row from plan_code.
  const fromStrings = normalizeOpenkodoUsage(usagePayload({
    credits_per_5h_micros: "1500000",
    cost_5h_micros: "750000",
    plan: "",
    plan_code: "team-pro",
  }), { nowMs: NOW });
  assert.equal(fromStrings.primary_window.used_credits, 0.75);
  assert.equal(fromStrings.primary_window.limit_credits, 1.5);
  assert.equal(deriveOpenkodoPlanLabel("", "team-pro"), "Team Pro");
  assert.equal(deriveOpenkodoPlanLabel("Pro", "pro"), "Pro");

  // A window with no cap has nothing to draw and is dropped, not zero-filled.
  const missingCaps = normalizeOpenkodoUsage(usagePayload({
    credits_per_5h_micros: null,
    credits_per_week_micros: 0,
  }), { nowMs: NOW });
  assert.equal(missingCaps.primary_window, null);
  assert.equal(missingCaps.secondary_window, null);
  assert.ok(missingCaps.tertiary_window);

  // Rollover can leave more credits than the plan includes; that is not
  // negative usage, so the month window bottoms out at 0%.
  const rolledOver = normalizeOpenkodoUsage(usagePayload({
    credits_remaining_micros: 20_000_000,
  }), { nowMs: NOW });
  assert.equal(rolledOver.tertiary_window.used_credits, 0);
  assert.equal(rolledOver.tertiary_window.used_percent, 0);

  // An already-expired oldest timestamp frees nothing.
  const expired = normalizeOpenkodoUsage(usagePayload({
    oldest_5h: iso(NOW - 10 * 3_600_000),
  }), { nowMs: NOW });
  assert.equal(expired.primary_window.reset_at, null);
});

test("refuses a response with no quota fields instead of reporting 0%", () => {
  assert.throws(
    () => normalizeOpenkodoUsage({ plan: "Pro" }, { nowMs: NOW }),
    /missing quota fields/,
  );
  assert.throws(() => normalizeOpenkodoUsage(null, { nowMs: NOW }), /not an object/);
});

test("resolves credentials env > saved key > CLI config without leaking the secret", () => {
  const { home, trackerDir } = paths();
  writeCliConfig({ api_key: "cli-key-abc", base_url: "https://cli.example.test" }, { home });

  assert.equal(readOpenkodoApiKey({ home, trackerDir, env: {}, platform: "linux" }), "cli-key-abc");
  assert.equal(readOpenkodoApiKey({
    home,
    trackerDir,
    env: { OPENKODO_BASE_URL: "https://env.example.test" },
    platform: "linux",
  }), "cli-key-abc");

  const storedPath = path.join(trackerDir, "openkodo-api-key.json");
  fs.mkdirSync(trackerDir, { recursive: true });
  fs.writeFileSync(storedPath, JSON.stringify({ apiKey: "stored-key-def" }));
  assert.equal(readOpenkodoApiKey({ home, trackerDir, env: {}, platform: "linux" }), "stored-key-def");
  // A self-hosted origin in the CLI config still applies to a panel-saved key.
  assert.equal(
    readOpenkodoBaseUrl({ home, trackerDir, env: {}, platform: "linux" }),
    "https://cli.example.test",
  );

  assert.equal(readOpenkodoApiKey({
    home,
    trackerDir,
    env: { [OPENKODO_API_KEY_ENV]: "env-key-ghi" },
    platform: "linux",
  }), "env-key-ghi");
});

test("fails closed on a plaintext non-loopback origin", () => {
  assert.equal(resolveOpenkodoOrigin("https://api.openkodo.ai"), "https://api.openkodo.ai");
  assert.equal(resolveOpenkodoOrigin("https://api.openkodo.ai/"), "https://api.openkodo.ai");
  assert.equal(resolveOpenkodoOrigin("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.equal(resolveOpenkodoOrigin("http://localhost:8787"), "http://localhost:8787");
  assert.throws(
    () => resolveOpenkodoOrigin("http://api.openkodo.ai"),
    /must use https/,
  );
});

test("reads the usage endpoint with a Bearer key and returns dollar windows", async () => {
  const { home, trackerDir } = paths();
  const fetchImpl = stubFetch();

  const result = await fetchOpenkodoLimits({
    home,
    trackerDir,
    env: {
      [OPENKODO_API_KEY_ENV]: "env-key-ghi",
      OPENKODO_BASE_URL: "https://sandbox.example.test",
    },
    platform: "linux",
    fetchImpl,
    nowMs: NOW,
  });

  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, "https://sandbox.example.test/api/plugin/usage");
  assert.equal(fetchImpl.calls[0].init.headers.Authorization, "Bearer env-key-ghi");
  assert.equal(result.configured, true);
  assert.equal(result.error, null);
  assert.equal(result.credential_source, "env");
  assert.equal(result.plan_label, "Pro");
  assert.equal(result.plan_code, "pro");
  assert.equal(result.stale, false);
  assert.equal(result.cached_at, iso(NOW));
  assert.equal(result.primary_window.used_percent, (400_000 / 1_500_000) * 100);
  assert.equal(result.tertiary_window.reset_at, "2026-07-01T00:00:00.000Z");
});

test("reports not configured without touching the network", async () => {
  const { home, trackerDir } = paths();
  const fetchImpl = stubFetch();

  const result = await fetchOpenkodoLimits({
    home,
    trackerDir,
    env: {},
    platform: "linux",
    fetchImpl,
    nowMs: NOW,
  });

  assert.equal(fetchImpl.calls.length, 0);
  assert.deepEqual(result, { configured: false });
});

test("maps a rejected key to a reauth signal and keeps 429 distinct", async () => {
  const { home, trackerDir } = paths();
  const base = {
    home,
    trackerDir,
    env: { [OPENKODO_API_KEY_ENV]: "env-key-ghi" },
    platform: "linux",
    nowMs: NOW,
  };

  await assert.rejects(
    () => fetchOpenkodoLimits({ ...base, fetchImpl: stubFetch({ status: 401 }) }),
    (error) => {
      assert.equal(error.code, "AUTH_EXPIRED");
      assert.match(error.message, /ok auth login/);
      assert.equal(error.credential_source, "env");
      return true;
    },
  );

  await assert.rejects(
    () => fetchOpenkodoLimits({ ...base, fetchImpl: stubFetch({ status: 429 }) }),
    (error) => {
      assert.equal(error.code, "RATE_LIMITED");
      assert.match(error.message, /rate limited/);
      assert.equal(error.credential_source, "env");
      return true;
    },
  );

  await assert.rejects(
    () => fetchOpenkodoLimits({
      ...base,
      fetchImpl: stubFetch({ status: 200, payload: { plan: "Pro" } }),
    }),
    (error) => {
      assert.match(error.message, /missing quota fields/);
      assert.equal(error.credential_source, "env");
      return true;
    },
  );
});

test("keeps a configured row with no bars when every cap is unusable", async () => {
  const { home, trackerDir } = paths();
  const result = await fetchOpenkodoLimits({
    home,
    trackerDir,
    env: { [OPENKODO_API_KEY_ENV]: "env-key-ghi" },
    platform: "linux",
    nowMs: NOW,
    fetchImpl: stubFetch({
      payload: usagePayload({
        credits_per_5h_micros: 0,
        credits_per_week_micros: 0,
        credits_included_micros: 0,
      }),
    }),
  });

  assert.equal(result.configured, true);
  assert.equal(result.error, null);
  assert.equal(result.primary_window, null);
  assert.equal(result.secondary_window, null);
  assert.equal(result.tertiary_window, null);
  assert.equal(result.plan_label, "Pro");
});

test("resolves the CLI config path per platform", () => {
  const home = path.join(sandbox, "home");
  assert.equal(OPENKODO_API_BASE_URL, "https://api.openkodo.dev");
  assert.equal(
    resolveOpenkodoConfigPath({ home, platform: "win32", env: { APPDATA: "C:\\Users\\me\\AppData\\Roaming" } }),
    path.join("C:\\Users\\me\\AppData\\Roaming", "openkodo", "config.json"),
  );
  assert.equal(
    resolveOpenkodoConfigPath({ home, platform: "darwin", env: {} }),
    path.join(home, "Library", "Application Support", "openkodo", "config.json"),
  );
  assert.equal(
    resolveOpenkodoConfigPath({ home, platform: "linux", env: { XDG_CONFIG_HOME: "/tmp/xdg" } }),
    path.join("/tmp/xdg", "openkodo", "config.json"),
  );
  assert.equal(
    resolveOpenkodoConfigPath({ home, platform: "linux", env: {} }),
    path.join(home, ".config", "openkodo", "config.json"),
  );

  // Portable / older installs keep a dot-directory; both config and auth file
  // names are probed in every candidate directory.
  const candidates = resolveOpenkodoConfigCandidates({ home, platform: "linux", env: {} });
  assert.ok(candidates.includes(path.join(home, ".openkodo", "config.json")));
  assert.ok(candidates.includes(path.join(home, ".openkodo", "auth.json")));
  assert.ok(candidates.includes(path.join(home, ".ok", "config.json")));

  assert.equal(OPENKODO_PROVIDER_ID, "openkodo");
});

test("picks up a key from a portable ~/.openkodo/auth.json login", () => {
  const { home, trackerDir } = paths();
  const authPath = path.join(home, ".openkodo", "auth.json");
  fs.mkdirSync(path.dirname(authPath), { recursive: true });
  fs.writeFileSync(authPath, JSON.stringify({ apiKey: "portable-key-xyz" }));
  assert.equal(readOpenkodoApiKey({ home, trackerDir, env: {}, platform: "linux" }), "portable-key-xyz");
});
