"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { readAntigravityStatusline, recordAntigravityStatusline } = require("../src/lib/antigravity-statusline");
const { cacheExpiresAtMs, getUsageLimits, resetUsageLimitsCache, USAGE_LIMITS_PROVIDER_IDS } = require("../src/lib/usage-limits");

test("automatic Antigravity quota works with the installed CLI and no status line", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-antigravity-cli-"));
  t.after(() => {
    resetUsageLimitsCache();
    fs.rmSync(home, { recursive: true, force: true });
  });
  resetUsageLimitsCache();
  const cli = process.platform === "win32"
    ? path.join(home, "AppData", "Local", "agy", "bin", "agy.exe")
    : path.join(home, ".local", "bin", "agy");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "", { mode: 0o700 });
  const reset = new Date(Date.now() + 300_000).toISOString();
  const report = {
    status: "SUCCESS",
    response: "private account email and description",
    command: { name: "usage", data: { groups: [
      { buckets: [{ id: "gemini-weekly", remaining_fraction: 0.93, reset_time: reset }] },
      { buckets: [{ id: "3p-5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }] },
    ] } },
  };
  const calls = [];
  const options = {
    home,
    env: {},
    globalBinDirs: [],
    hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "antigravity"),
    commandRunner(command, args, opts) {
      calls.push({ command, args, shell: opts.useShell });
      if (args.includes("--help")) return { status: 0, stderr: "Usage: agy usage [flags]" };
      return { status: 0, stdout: JSON.stringify(report) };
    },
    fetchImpl() { assert.fail("Only the vendor CLI should make quota requests"); },
  };
  const fetched = await getUsageLimits(options);
  assert.deepEqual(calls, [
    { command: cli, args: ["usage", "--help"], shell: false },
    { command: cli, args: ["usage", "--json"], shell: false },
  ]);
  assert.equal(fetched.antigravity.source, "official-cli");
  assert.deepEqual(fetched.antigravity.secondary_window, { used_percent: 0, reset_at: null, limit_window_seconds: 18000 });
  assert.deepEqual(fetched.antigravity.tertiary_window, { used_percent: 7, reset_at: reset, limit_window_seconds: 604800 });
  assert.doesNotMatch(JSON.stringify(fetched.antigravity), /private account/);
  assert.equal(await getUsageLimits(options), fetched);

  const disabled = await getUsageLimits({ ...options, env: { TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA: "1" } });
  assert.equal(disabled.antigravity.limits_status, "disabled");
  const hidden = await getUsageLimits({ ...options, hiddenProviders: USAGE_LIMITS_PROVIDER_IDS });
  assert.deepEqual(hidden.antigravity, { configured: false });
  assert.equal(calls.length, 2);

  resetUsageLimitsCache({ invalidateInFlight: true });
  const unsupportedCalls = [];
  const unsupported = await getUsageLimits({
    ...options,
    forceRefresh: true,
    commandRunner(_command, args) {
      unsupportedCalls.push(args);
      return { status: 0, stdout: "Usage of agy:" };
    },
  });
  assert.equal(unsupported.antigravity.limits_status, "unavailable");
  assert.deepEqual(unsupportedCalls, [["usage", "--help"]]);
});

test("automatic Antigravity quota accepts Windows agy.exe usage help", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-antigravity-cli-winhelp-"));
  t.after(() => {
    resetUsageLimitsCache();
    fs.rmSync(home, { recursive: true, force: true });
  });
  resetUsageLimitsCache();
  const cli = path.join(home, "AppData", "Local", "agy", "bin", "agy.exe");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, "", { mode: 0o700 });
  const reset = new Date(Date.now() + 300_000).toISOString();
  const report = {
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [
      { buckets: [{ id: "gemini-weekly", remaining_fraction: 0.93, reset_time: reset }] },
    ] } },
  };
  const calls = [];
  const options = {
    home,
    env: { LOCALAPPDATA: path.join(home, "AppData", "Local") },
    platform: "win32",
    globalBinDirs: [],
    hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "antigravity"),
    commandRunner(command, args, opts) {
      calls.push({ command, args, shell: opts.useShell });
      if (args.includes("--help")) return { status: 0, stderr: "Usage: agy.exe usage [flags]" };
      return { status: 0, stdout: JSON.stringify(report) };
    },
    fetchImpl() { assert.fail("Only the vendor CLI should make quota requests"); },
  };
  const fetched = await getUsageLimits(options);
  assert.deepEqual(calls, [
    { command: cli, args: ["usage", "--help"], shell: false },
    { command: cli, args: ["usage", "--json"], shell: false },
  ]);
  assert.equal(fetched.antigravity.source, "official-cli");
  assert.deepEqual(fetched.antigravity.tertiary_window, { used_percent: 7, reset_at: reset, limit_window_seconds: 604800 });

  resetUsageLimitsCache({ invalidateInFlight: true });
  const rootHelpCalls = [];
  const rootHelp = await getUsageLimits({
    ...options,
    forceRefresh: true,
    commandRunner(_command, args) {
      rootHelpCalls.push(args);
      return { status: 0, stderr: "Usage: agy.exe [flags]" };
    },
  });
  assert.equal(rootHelp.antigravity.limits_status, "unavailable");
  assert.deepEqual(rootHelpCalls, [["usage", "--help"]]);
});

test("shows only supported official CLI quota fields through the limits aggregate", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-antigravity-statusline-"));
  t.after(() => {
    resetUsageLimitsCache();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const now = Date.now();
  const reset = new Date(now + 300_000).toISOString();
  const input = {
    product: "antigravity",
    conversation_title: "private title",
    email: "secret@example.invalid",
    quota: {
      "3p-weekly": { remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
      "3p-5h": { remaining_fraction: 0.9, reset_time: reset },
      "gemini-weekly": { remaining_fraction: 0.98, reset_time: reset },
      "gemini-5h": { remaining_fraction: 0.745, reset_time: reset },
      unsupported: { remaining_fraction: 0.4 },
    },
  };
  const script = require.resolve("../src/lib/antigravity-statusline");
  const result = spawnSync(process.execPath, [script], {
    input: JSON.stringify(input), encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  const stored = fs.readFileSync(path.join(home, ".tokentracker", "tracker", "antigravity-statusline-quota.json"), "utf8");
  assert.doesNotMatch(stored, /secret@example|private title|unsupported/);

  const opts = {
    home,
    env: {},
    globalBinDirs: [],
    hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "antigravity"),
    fetchImpl() { throw new Error("limit collection must stay local"); },
  };
  const { antigravity } = await getUsageLimits(opts);
  assert.equal(antigravity.source, "local-statusline");
  assert.deepEqual(antigravity.primary_window, { used_percent: 0, reset_at: null, limit_window_seconds: 604800 });
  assert.equal(antigravity.secondary_window.used_percent, 10);
  assert.equal(antigravity.tertiary_window.used_percent, 2);
  assert.deepEqual(antigravity.quaternary_window, { used_percent: 25.5, reset_at: reset, limit_window_seconds: 18000 });
  const freshUntil = Date.parse(antigravity.cached_at) + 120_000;
  assert.equal(cacheExpiresAtMs({ antigravity }, freshUntil - 1_000), freshUntil);
  const beforeReset = Date.parse(reset) - 1000;
  const stale = readAntigravityStatusline({ home, nowMs: beforeReset });
  assert.equal(cacheExpiresAtMs({ antigravity: stale }, beforeReset), Date.parse(reset));

  const disabled = await getUsageLimits({ ...opts, env: { TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA: "1" } });
  assert.equal(disabled.antigravity.limits_status, "disabled");
  const hidden = await getUsageLimits({ ...opts, hiddenProviders: USAGE_LIMITS_PROVIDER_IDS });
  assert.deepEqual(hidden.antigravity, { configured: false });

  recordAntigravityStatusline({ product: "antigravity", quota: {} }, { home, nowMs: now + 10 });
  assert.equal(readAntigravityStatusline({ home, nowMs: now + 180_000 }).stale, true);
  assert.equal(readAntigravityStatusline({ home, nowMs: now + 310_000 }).quaternary_window, null);
  const ageExpiry = Date.parse(antigravity.cached_at) + 30 * 60_000;
  const nearExpiry = readAntigravityStatusline({ home, nowMs: ageExpiry - 1000 });
  assert.equal(cacheExpiresAtMs({ antigravity: nearExpiry }, ageExpiry - 1000), ageExpiry);
  assert.equal(readAntigravityStatusline({ home, nowMs: now + 31 * 60_000 }), null);
});
