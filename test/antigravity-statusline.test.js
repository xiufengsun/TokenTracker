"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { readAntigravityStatusline, recordAntigravityStatusline } = require("../src/lib/antigravity-statusline");
const { cacheExpiresAtMs, getUsageLimits, resetUsageLimitsCache, USAGE_LIMITS_PROVIDER_IDS } = require("../src/lib/usage-limits");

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
    hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "antigravity"),
    fetchImpl() { throw new Error("limit collection must stay local"); },
  };
  const { antigravity } = await getUsageLimits(opts);
  assert.equal(antigravity.source, "local-statusline");
  assert.deepEqual(antigravity.primary_window, { used_percent: 0, reset_at: null });
  assert.equal(antigravity.secondary_window.used_percent, 10);
  assert.equal(antigravity.tertiary_window.used_percent, 2);
  assert.deepEqual(antigravity.quaternary_window, { used_percent: 25.5, reset_at: reset });
  assert.equal(cacheExpiresAtMs({ antigravity }, Date.parse(reset) - 1000), Date.parse(reset));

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
