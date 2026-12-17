"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { DEFAULT_BASE_URL, CLOUDFLARE_API_URL } = require("../src/lib/runtime-config");
const { USAGE_LIMITS_PROVIDER_IDS, publicUsageLimitsSnapshot } = require("../src/lib/usage-limits");
const { createCloudLimitsPublisher, cloudLimitsSnapshot } = require("../src/lib/cloud-device-limits");

const start = Date.parse("2026-12-12T10:00:00Z");
const iso = ms => new Date(ms).toISOString();
const sample = (ms, percent = 12) => ({
  fetched_at: iso(ms),
  codex: { configured: true, primary_window: { used_percent: percent } },
});

test("only reviewed numeric limits leave the desktop, including Claude, Codex and Qoder reset conventions", () => {
  const reset = start + 3_600_000;
  const privateWindow = { used_percent: 4.5, reset_at: reset / 1000, limit_window_seconds: 18_000,
    label: "private-label", used_credits: 198, organization_id: "private-id", models: ["private"] };
  const data = publicUsageLimitsSnapshot({
    fetched_at: iso(start),
    claude: { configured: true, five_hour: { utilization: 0, resets_at: iso(reset) },
      weekly_scoped: [{ label: "Sonnet", utilization: 80 }, { label: "private-model", utilization: 70 }] },
    codex: { configured: true, plan_type: "private", spark_primary_window: privateWindow,
      unknown_window: privateWindow, account_id: "private-identity" },
    qoder: { configured: true, organization_quota: true, primary_window: privateWindow },
    customCredits: { configured: true, primary_window: privateWindow },
    deepseek: { configured: true, primary_window: privateWindow },
    muse: { configured: true, primary_window: privateWindow },
    rogue: { configured: true, primary_window: privateWindow },
  });
  const { body } = cloudLimitsSnapshot(data, start);
  assert.deepEqual(body, {
    captured_at: iso(start),
    windows: [
      { provider: "claude", window: "five_hour", used_percent: 0, reset_at: iso(reset), window_seconds: 18_000 },
      { provider: "claude", window: "seven_day_sonnet", used_percent: 80, reset_at: null, window_seconds: 604_800 },
      { provider: "codex", window: "spark_primary_window", used_percent: 4.5, reset_at: iso(reset), window_seconds: 18_000 },
      { provider: "qoder", window: "primary_window", used_percent: 4.5, reset_at: null, window_seconds: 18_000 },
    ],
  });
});

test("missing, stale, inferred, expired or failed reads never masquerade as an intentional reset", () => {
  const all = Object.fromEntries(USAGE_LIMITS_PROVIDER_IDS.map(id => [id, { configured: false }]));
  const data = { ...all, fetched_at: iso(start) };
  assert.deepEqual(cloudLimitsSnapshot(data, start).body.windows, []);
  const row = sample(start).codex;
  for (const invalid of [
    { stale: true }, { provenance: { stale: true } }, { error: "offline" },
    { provenance: { confidence: "inferred" } }, { cached_at: iso(start - 610_000) },
    { configured: false, limits_status: "unavailable" },
    ...[null, "12", NaN, -1, 101].map(used_percent => ({ primary_window: { used_percent } })),
    ...[start, start / 1000, "invalid"].map(reset_at => ({ primary_window: { used_percent: 1, reset_at } })),
    { primary_window: { used_percent: 100, observed_at: iso(start - 610_000) } },
  ]) {
    assert.equal(cloudLimitsSnapshot({ ...data, codex: { ...row, ...invalid } }, start), null);
  }
  assert.equal(cloudLimitsSnapshot(sample(start - 610_000), start), null);
  assert.equal(cloudLimitsSnapshot(sample(start + 1), start), null);
  const providers = Object.fromEntries(USAGE_LIMITS_PROVIDER_IDS.map(id => [id, row]));
  // doubao joins the exclusions: its readings come from the Doubao desktop
  // app's own session cookies, and the cloud allowlist deliberately omits it so
  // nothing derived from that cookie store leaves the machine.
  // openkodo stays local-only until the cloud allowlist (device-limits.ts) is
  // extended in the same change: the snapshot boundary is reviewed per
  // provider, and forwarding a provider the worker rejects would drop the whole
  // upload.
  assert.deepEqual(cloudLimitsSnapshot({ ...data, ...providers }, start).body.windows.map(w => w.provider),
    USAGE_LIMITS_PROVIDER_IDS.filter(id => !["deepseek", "doubao", "muse", "openkodo", "customCredits"].includes(id)));
});

test("capture time is the oldest included observation, never the age of a fresh poll over cached windows", () => {
  const data = {
    ...sample(start),
    claude: { configured: true, cached_at: iso(start - 240_000), five_hour: { utilization: 80 } },
    cursor: { configured: true, provenance: { captured_at: iso(start - 120_000) },
      primary_window: { used_percent: 45 }, secondary_window: { used_percent: 22, observed_at: iso(start - 420_000) },
      tertiary_window: { used_percent: 13, observed_at: iso(start - 510_000), reset_at: iso(start - 1000) } },
  };
  const first = cloudLimitsSnapshot(data, start);
  assert.equal(first.body.captured_at, iso(start - 420_000));
  assert.equal(first.body.windows.length, 4);
  assert.equal(cloudLimitsSnapshot(data, start + 200_000).body.captured_at, iso(start - 240_000));
  assert.equal(cloudLimitsSnapshot(data, start + 380_000).body.captured_at, iso(start - 120_000));
});

test("the 15-minute Worker gate admits newer changes even when a cached window previously pinned the batch time", async t => {
  let now = start;
  t.mock.method(Date, "now", () => now);
  const baseUrl = DEFAULT_BASE_URL;
  const publisher = createCloudLimitsPublisher({ getRuntime: () => ({ baseUrl }), enabled: () => true });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ updated: true, next_allowed_at: iso(now + 900_000) });
  });
  const bind = () => publisher.bind("owner", baseUrl, "fixture");
  const poll = async (elapsed, value) => {
    now = start + elapsed;
    publisher.observe({
      ...sample(now, value),
      claude: { configured: true, provenance: { captured_at: iso(start) }, five_hour: { utilization: 32 } },
    }, baseUrl, publisher.generation);
    await nextTurn();
  };
  bind();
  await poll(0, 18);
  await poll(480_000, 66);
  await poll(540_000, 72);
  now = start + 899_999;
  bind();
  assert.equal(sent.length, 1);
  now++;
  bind();
  await nextTurn();
  assert.equal(sent.length, 2);
  assert.ok(sent[1].captured_at > sent[0].captured_at);
  assert.equal(sent[1].captured_at, iso(start + 540_000));
  assert.deepEqual(sent[1].windows, [
    { provider: "codex", window: "primary_window", used_percent: 72, reset_at: null, window_seconds: null },
  ]);
});

test("a later poll can add an older cached provider without losing updated readings or accepting a late earlier poll", async t => {
  const baseUrl = DEFAULT_BASE_URL;
  const publisher = createCloudLimitsPublisher({ getRuntime: () => ({ baseUrl }), enabled: () => true });
  const post = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  t.mock.method(Date, "now", () => start);
  publisher.observe(sample(start - 10_000, 22), baseUrl, publisher.generation);
  publisher.observe({ ...sample(start, 55),
    cursor: { configured: true, cached_at: iso(start - 180_000), primary_window: { used_percent: 90 } },
  }, baseUrl, publisher.generation);
  publisher.observe(sample(start - 3000, 40), baseUrl, publisher.generation);
  publisher.bind("owner", baseUrl, "fixture");
  await nextTurn();
  assert.equal(post.mock.callCount(), 1);
  const body = JSON.parse(post.mock.calls[0].arguments[1].body);
  assert.equal(body.captured_at, iso(start - 180_000));
  assert.deepEqual(body.windows.map(w => w.used_percent), [55, 90]);
});

test("a delayed read cannot cross owner, host, reset time or opt-out boundaries", async t => {
  let now = start, enabled = true, baseUrl = DEFAULT_BASE_URL;
  t.mock.method(Date, "now", () => now);
  const post = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  const publisher = createCloudLimitsPublisher({ getRuntime: () => ({ baseUrl }), enabled: () => enabled });
  const generation = publisher.generation;
  const expires = sample(now);
  expires.codex.primary_window.reset_at = iso(now + 1000);
  publisher.observe(expires, baseUrl, generation);
  now += 2000;
  publisher.bind("a", baseUrl, "device-a");
  publisher.clear("b");
  publisher.bind("b", baseUrl, "device-b");
  publisher.observe(sample(now), baseUrl, generation);
  publisher.observe(sample(start), baseUrl, publisher.generation);
  enabled = false;
  publisher.observe(sample(now), baseUrl, publisher.generation);
  enabled = true;
  baseUrl = "https://other.invalid";
  publisher.observe(sample(now), baseUrl, publisher.generation);
  await nextTurn();
  assert.equal(post.mock.callCount(), 0);
});

test("a device uses its bound data endpoint, honors server cadence, and stops retrying a rejected token", async t => {
  let now = start;
  t.mock.method(Date, "now", () => now);
  const target = DEFAULT_BASE_URL;
  const publisher = createCloudLimitsPublisher({ getRuntime: () => ({ baseUrl: target, anonKey: "fixture" }), enabled: () => true });
  const post = t.mock.method(globalThis, "fetch", async () => {
    if (now === start) return Response.json({ next_allowed_at: iso(start + 900_000) });
    if (now === start + 900_000) return Response.json({}, { status: 429, headers: { "Retry-After": "300" } });
    return Response.json({}, { status: 401 });
  });
  publisher.bind("owner", target, "device-a");
  const poll = async ms => {
    now = start + ms;
    publisher.observe(sample(now), target, publisher.generation);
    await nextTurn();
  };
  await poll(0);
  const [url, init] = post.mock.calls[0].arguments;
  assert.equal(url, CLOUDFLARE_API_URL + "/functions/tokentracker-device-limits");
  assert.equal(init.headers.Authorization, "Bearer device-a");
  assert.equal(init.headers.apikey, undefined);
  assert.equal(init.redirect, "error");
  await poll(899_999);
  assert.equal(post.mock.callCount(), 1);
  await poll(900_000);
  await poll(1_199_999);
  assert.equal(post.mock.callCount(), 2);
  await poll(1_200_000);
  await poll(1_700_000);
  assert.equal(post.mock.callCount(), 3);
});

test("reset banks carry only counts and live expiry instants, and drop credits that expire before upload", () => {
  const soon = start + 60_000, later = start + 86_400_000;
  const data = {
    ...sample(start),
    codex: { configured: true, primary_window: { used_percent: 12 },
      reset_credits: { available_count: 2, total_earned_count: 5, credits: [
        { status: "available", expires_at: iso(later), granted_at: iso(start - 1), reset_type: "codex_rate_limits", id: "private" },
        { status: "available", expires_at: iso(soon) },
      ] } },
    zcode: { configured: true, primary_window: { used_percent: 30 },
      reset_credits: { five_hour: [{ expires_at: iso(later) }, { expires_at: iso(start - 1) }], weekly: [] } },
  };
  const reading = cloudLimitsSnapshot(data, start);
  assert.deepEqual(reading.body.reset_banks, [
    { provider: "codex", group: "any", available_count: 2, expires_at: [iso(soon), iso(later)] },
    { provider: "zcode", group: "five_hour", available_count: 1, expires_at: [iso(later)] },
  ]);
  assert.doesNotMatch(JSON.stringify(reading.body), /private|granted_at|reset_type|total_earned/);

  // Count-only Codex banks keep their count; an expired card lowers it.
  const countOnly = { ...data, zcode: undefined,
    codex: { ...data.codex, reset_credits: { available_count: 1, credits: [] } } };
  assert.deepEqual(cloudLimitsSnapshot(countOnly, start).body.reset_banks,
    [{ provider: "codex", group: "any", available_count: 1, expires_at: [] }]);
  const after = cloudLimitsSnapshot(data, start + 120_000).body.reset_banks;
  assert.deepEqual(after[0], { provider: "codex", group: "any", available_count: 1, expires_at: [iso(later)] });
  const huge = { ...countOnly, codex: { ...data.codex, reset_credits: { available_count: 5000, credits: [] } } };
  assert.equal(cloudLimitsSnapshot(huge, start).body.reset_banks[0].available_count, 1000);
});

test("empty, failed or unreviewed reset credits never add a reset_banks key", () => {
  for (const reset_credits of [null, { available_count: 0, credits: [] }, { error: "offline" },
    { five_hour: [], weekly: [] }]) {
    const data = { ...sample(start), codex: { ...sample(start).codex, reset_credits },
      zcode: { configured: true, primary_window: { used_percent: 1 }, reset_credits } };
    assert.deepEqual(Object.keys(cloudLimitsSnapshot(data, start).body), ["captured_at", "windows"]);
  }
  const qoder = { ...sample(start), qoder: { configured: true, primary_window: { used_percent: 1 },
    reset_credits: { available_count: 3, credits: [] } } };
  assert.equal(cloudLimitsSnapshot(qoder, start).body.reset_banks, undefined);
  const stale = { ...sample(start), codex: { ...sample(start).codex, stale: true,
    reset_credits: { available_count: 3, credits: [] } } };
  assert.equal(cloudLimitsSnapshot(stale, start), null);
});

test("a bank whose provider has no live window stays on the desktop so the Worker never rejects the upload", () => {
  const data = { ...sample(start),
    zcode: { configured: true, primary_window: { used_percent: 5, observed_at: iso(start - 610_000) },
      reset_credits: { five_hour: [{ expires_at: iso(start + 3_600_000) }], weekly: [] } } };
  const { body } = cloudLimitsSnapshot(data, start);
  assert.deepEqual(body.windows.map(w => w.provider), ["codex"]);
  assert.equal(body.reset_banks, undefined);
});
