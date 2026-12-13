const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { getUsageLimits, resetUsageLimitsCache, USAGE_LIMITS_PROVIDER_IDS } = require("./helpers/usage-limits");

test("switching Codex accounts does not reuse the previous account's memory or disk limits", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-codex-account-"));
  t.after(() => {
    resetUsageLimitsCache();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const dir = path.join(home, ".codex");
  fs.mkdirSync(dir);
  async function poll(account, offline = false) {
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({
      tokens: { access_token: "fixture", account_id: account },
    }));
    const result = await getUsageLimits({
      home, env: {}, platform: "linux",
      hiddenProviders: USAGE_LIMITS_PROVIDER_IDS.filter((id) => id !== "codex"),
      async fetchImpl(url) {
        if (offline || !url.endsWith("/wham/usage")) return { status: 500 };
        const primary_window = { used_percent: account === "account-a" ? 90 : 4,
          limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 7200 };
        return { status: 200, json: async () => ({ rate_limit: { primary_window } }) };
      },
    });
    return result.codex;
  }
  const a = await poll("account-a");
  assert.equal(a.primary_window.used_percent, 90);
  const b = await poll("account-b");
  assert.equal(b.primary_window.used_percent, 4);
  assert.notEqual(a.account_key, b.account_key);
  assert.doesNotMatch(JSON.stringify(b), /account-b|fixture/);

  resetUsageLimitsCache();
  const stale = await poll("account-b", true);
  assert.equal(stale.stale, true);
  assert.equal(stale.account_key, b.account_key);
  resetUsageLimitsCache();
  const failed = await poll("account-a", true);
  assert.equal(failed.primary_window, undefined);
  assert.match(failed.error, /500/);
});
