const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  normalizeGrokBillingResponse,
  normalizeGrokCursorUsageResponse,
  normalizeGrokPeriodType,
  inferGrokPeriodTypeFromDates,
  sumProductUsagePercent,
  deriveGrokPlanLabel,
  fetchGrokBilling,
  exchangeGrokCursorTokenForXai,
  fetchGrokCursorBilling,
  fetchGrokLimits,
  resetGrokExchangeCache,
  loadGrokAuthEntry,
  readGrokAccessToken,
  isGrokInstalled,
  isGrokAccessTokenExpired,
  resolveGrokOidcClientId,
  refreshGrokTokens,
  persistGrokRefreshedAuth,
  resolveGrokAccessToken,
  DEFAULT_CURSOR_RPC_BASE_URL,
  DEFAULT_TOKEN_ENDPOINT,
  ACCESS_TOKEN_EXPIRY_SKEW_MS,
} = require("../src/lib/grok-limits");

describe("normalizeGrokPeriodType", () => {
  it("maps USAGE_PERIOD_TYPE_* enums for daily/weekly/monthly only", () => {
    assert.equal(normalizeGrokPeriodType("USAGE_PERIOD_TYPE_WEEKLY"), "weekly");
    assert.equal(normalizeGrokPeriodType("USAGE_PERIOD_TYPE_MONTHLY"), "monthly");
    assert.equal(normalizeGrokPeriodType("USAGE_PERIOD_TYPE_DAILY"), "daily");
    assert.equal(normalizeGrokPeriodType("weekly"), "weekly");
    // Hourly is not a recognized end-to-end period — do not emit it.
    assert.equal(normalizeGrokPeriodType("USAGE_PERIOD_TYPE_HOURLY"), null);
    assert.equal(normalizeGrokPeriodType("hourly"), null);
    assert.equal(normalizeGrokPeriodType(""), null);
    assert.equal(normalizeGrokPeriodType(null), null);
  });
});

describe("inferGrokPeriodTypeFromDates", () => {
  it("classifies daily / weekly / monthly windows and leaves gaps null", () => {
    assert.equal(
      inferGrokPeriodTypeFromDates("2026-07-13T00:00:00Z", "2026-07-14T00:00:00Z"),
      "daily",
    );
    assert.equal(
      inferGrokPeriodTypeFromDates("2026-07-13T00:00:00Z", "2026-07-20T00:00:00Z"),
      "weekly",
    );
    assert.equal(
      inferGrokPeriodTypeFromDates("2026-07-01T00:00:00Z", "2026-08-01T00:00:00Z"),
      "monthly",
    );
    // Sub-day and odd mid lengths must not be mislabeled as weekly.
    assert.equal(
      inferGrokPeriodTypeFromDates("2026-07-13T00:00:00Z", "2026-07-13T02:00:00Z"),
      null,
    );
    assert.equal(
      inferGrokPeriodTypeFromDates("2026-07-01T00:00:00Z", "2026-07-13T00:00:00Z"),
      null,
    );
  });
});

describe("sumProductUsagePercent", () => {
  it("sums shared-pool product attribution percentages", () => {
    assert.equal(
      sumProductUsagePercent([
        { product: "GrokBuild", usagePercent: 17 },
        { product: "GrokChat", usagePercent: 1 },
      ]),
      18,
    );
    assert.equal(sumProductUsagePercent([{ product: "GrokBuild", usagePercent: 42 }]), 42);
    assert.equal(sumProductUsagePercent([]), null);
    assert.equal(sumProductUsagePercent(null), null);
  });
});

describe("normalizeGrokBillingResponse", () => {
  it("maps unified format=credits weekly pool", () => {
    const result = normalizeGrokBillingResponse({
      config: {
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          start: "2026-07-13T09:23:37.846092+00:00",
          end: "2026-07-20T09:23:37.846092+00:00",
        },
        creditUsagePercent: 18.0,
        onDemandCap: { val: 0 },
        onDemandUsed: { val: 0 },
        productUsage: [
          { product: "GrokBuild", usagePercent: 17.0 },
          { product: "GrokChat", usagePercent: 1.0 },
        ],
        isUnifiedBillingUser: true,
        billingPeriodStart: "2026-07-13T09:23:37.846092+00:00",
        billingPeriodEnd: "2026-07-20T09:23:37.846092+00:00",
      },
    });

    assert.equal(result.period_type, "weekly");
    assert.equal(result.credit_usage_percent, 18);
    // Overall pool percent (not GrokBuild-only attribution) is the quota bar.
    assert.deepEqual(result.primary_window, {
      used_percent: 18,
      reset_at: "2026-07-20T09:23:37.846Z",
    });
    assert.equal(result.secondary_window, null);
    assert.equal(result.billing_period_start, "2026-07-13T09:23:37.846Z");
  });

  it("maps legacy monthly credits and billing period reset", () => {
    const result = normalizeGrokBillingResponse({
      config: {
        monthlyLimit: { val: 150_000 },
        used: { val: 4_625 },
        onDemandCap: { val: 0 },
        onDemandUsed: { val: 0 },
        billingPeriodStart: "2026-06-01T00:00:00+00:00",
        billingPeriodEnd: "2026-07-01T00:00:00+00:00",
      },
    });

    assert.equal(result.period_type, "monthly");
    assert.equal(result.monthly_credits_limit, 150_000);
    assert.equal(result.monthly_credits_used, 4_625);
    assert.deepEqual(result.primary_window, {
      used_percent: (4_625 / 150_000) * 100,
      reset_at: "2026-07-01T00:00:00.000Z",
    });
    assert.equal(result.secondary_window, null);
  });

  it("adds on-demand window when cap is positive", () => {
    const result = normalizeGrokBillingResponse({
      config: {
        monthlyLimit: { val: 100 },
        used: { val: 10 },
        onDemandCap: { val: 50 },
        onDemandUsed: { val: 25 },
        billingPeriodEnd: "2026-07-01T00:00:00Z",
      },
    });

    assert.deepEqual(result.secondary_window, {
      used_percent: 50,
      reset_at: "2026-07-01T00:00:00.000Z",
    });
  });

  it("sums all productUsage entries when creditUsagePercent is missing", () => {
    const result = normalizeGrokBillingResponse({
      config: {
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          start: "2026-07-13T00:00:00Z",
          end: "2026-07-20T00:00:00Z",
        },
        productUsage: [
          { product: "GrokBuild", usagePercent: 17 },
          { product: "GrokChat", usagePercent: 1 },
        ],
        billingPeriodEnd: "2026-07-20T00:00:00Z",
      },
    });

    assert.equal(result.period_type, "weekly");
    // Shared pool: 17 + 1 = 18, not GrokBuild-only 17.
    assert.equal(result.primary_window.used_percent, 18);
    assert.equal(result.credit_usage_percent, 18);
  });

  it("falls back to a single productUsage entry when only one is present", () => {
    const result = normalizeGrokBillingResponse({
      config: {
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          start: "2026-07-13T00:00:00Z",
          end: "2026-07-20T00:00:00Z",
        },
        productUsage: [{ product: "GrokBuild", usagePercent: 42 }],
        billingPeriodEnd: "2026-07-20T00:00:00Z",
      },
    });

    assert.equal(result.period_type, "weekly");
    assert.equal(result.primary_window.used_percent, 42);
    assert.equal(result.credit_usage_percent, 42);
  });

  it("infers daily / weekly / monthly from period length when type is omitted", () => {
    assert.equal(
      normalizeGrokBillingResponse({
        config: {
          creditUsagePercent: 5,
          billingPeriodStart: "2026-07-13T00:00:00Z",
          billingPeriodEnd: "2026-07-14T00:00:00Z",
        },
      }).period_type,
      "daily",
    );
    assert.equal(
      normalizeGrokBillingResponse({
        config: {
          creditUsagePercent: 5,
          billingPeriodStart: "2026-07-13T00:00:00Z",
          billingPeriodEnd: "2026-07-20T00:00:00Z",
        },
      }).period_type,
      "weekly",
    );
    assert.equal(
      normalizeGrokBillingResponse({
        config: {
          creditUsagePercent: 5,
          billingPeriodStart: "2026-07-01T00:00:00Z",
          billingPeriodEnd: "2026-08-01T00:00:00Z",
        },
      }).period_type,
      "monthly",
    );
  });

  it("does not emit hourly as a recognized period_type", () => {
    const result = normalizeGrokBillingResponse({
      config: {
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_HOURLY",
          start: "2026-07-13T00:00:00Z",
          end: "2026-07-13T01:00:00Z",
        },
        creditUsagePercent: 10,
      },
    });
    // Type ignored; sub-day length also does not infer weekly/daily.
    assert.equal(result.period_type, null);
    assert.equal(result.primary_window.used_percent, 10);
  });
});

describe("fetchGrokLimits", () => {
  it("returns configured false when auth is missing", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-limits-missing-"));
    try {
      assert.equal(isGrokInstalled({ home: tmp }), false);
      assert.deepEqual(await fetchGrokLimits({ home: tmp }), { configured: false });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fetches format=credits billing via cli-chat-proxy with stored token", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-limits-fetch-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::test": { key: "test-token" },
        }),
        "utf8",
      );

      assert.equal(readGrokAccessToken({ home: tmp, env: { GROK_HOME: grokHome } }), "test-token");

      const urls = [];
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        fetchImpl: async (url, options) => {
          urls.push(url);
          assert.equal(options.headers.Authorization, "Bearer test-token");
          if (String(url).endsWith("/v1/settings")) {
            return { ok: true, status: 200, async json() {
              return { subscription_tier_display: "SuperGrok Heavy" };
            } };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                config: {
                  currentPeriod: {
                    type: "USAGE_PERIOD_TYPE_WEEKLY",
                    start: "2026-07-13T09:23:37.846092+00:00",
                    end: "2026-07-20T09:23:37.846092+00:00",
                  },
                  creditUsagePercent: 25,
                  onDemandCap: { val: 0 },
                  billingPeriodEnd: "2026-07-20T09:23:37.846092+00:00",
                },
              };
            },
          };
        },
      });

      assert.equal(urls[0], "https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      assert.equal(urls[1], "https://cli-chat-proxy.grok.com/v1/settings");
      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.equal(result.plan_label, "SuperGrok Heavy");
      assert.equal(result.period_type, "weekly");
      assert.equal(result.primary_window.used_percent, 25);
      assert.equal(result.primary_window.reset_at, "2026-07-20T09:23:37.846Z");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps the quota when the settings lookup fails", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-settings-fail-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(path.join(grokHome, "auth.json"), JSON.stringify({
        "https://auth.x.ai::test": { key: "test-token" },
      }));
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        fetchImpl: async (url) => {
          if (String(url).endsWith("/v1/settings")) throw new Error("settings unavailable");
          return { ok: true, status: 200, async json() {
            return { config: {
              creditUsagePercent: 25,
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-09-30T00:00:00Z" },
            } };
          } };
        },
      });
      assert.equal(result.error, null);
      assert.equal(result.plan_label, null);
      assert.equal(result.primary_window.used_percent, 25);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to legacy billing when format=credits returns an unrecognized shape", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-limits-shape-fallback-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::test": { key: "test-token" },
        }),
        "utf8",
      );

      const urls = [];
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        fetchImpl: async (url) => {
          if (String(url).endsWith("/v1/settings")) return { ok: false, status: 503 };
          urls.push(url);
          if (String(url).includes("format=credits")) {
            return {
              ok: true,
              status: 200,
              async json() {
                return { config: { futureBillingField: true } };
              },
            };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                config: {
                  monthlyLimit: { val: 1000 },
                  used: { val: 250 },
                  billingPeriodStart: "2026-07-01T00:00:00Z",
                  billingPeriodEnd: "2026-08-01T00:00:00Z",
                },
              };
            },
          };
        },
      });

      assert.deepEqual(urls, [
        "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
        "https://cli-chat-proxy.grok.com/v1/billing",
      ]);
      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.equal(result.period_type, "monthly");
      assert.equal(result.primary_window.used_percent, 25);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not replace malformed unified billing with a legacy monthly pool", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-limits-malformed-period-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({ "https://auth.x.ai::test": { key: "test-token" } }),
        "utf8",
      );

      const urls = [];
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        fetchImpl: async (url) => {
          urls.push(String(url));
          if (String(url).endsWith("/v1/settings")) return { ok: false, status: 503 };
          return {
            ok: true,
            status: 200,
            async json() {
              if (String(url).includes("format=credits")) {
                return {
                  config: {
                    currentPeriod: {
                      type: "USAGE_PERIOD_TYPE_WEEKLY",
                      start: "2026-07-22T00:00:00Z",
                      end: "2026-07-29T00:00:00Z",
                    },
                    creditUsagePercent: "40%",
                  },
                };
              }
              return {
                config: {
                  monthlyLimit: { val: 1000 },
                  used: { val: 10 },
                  billingPeriodStart: "2026-07-01T00:00:00Z",
                  billingPeriodEnd: "2026-08-01T00:00:00Z",
                },
              };
            },
          };
        },
      });

      assert.equal(result.configured, true);
      assert.equal(result.error, "Could not parse Grok billing: no quota windows in response");
      assert.deepEqual(urls, ["https://cli-chat-proxy.grok.com/v1/billing?format=credits"]);
      assert.equal(result.primary_window, undefined);
      assert.equal(result.period_type, undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to legacy /v1/billing when format=credits fails", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-limits-fallback-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::test": { key: "test-token" },
        }),
        "utf8",
      );

      const urls = [];
      let canceledBodies = 0;
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        fetchImpl: async (url) => {
          urls.push(url);
          if (String(url).includes("format=credits")) {
            return {
              ok: false,
              status: 500,
              body: {
                async cancel() {
                  canceledBodies += 1;
                },
              },
              async json() { return {}; },
            };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                config: {
                  monthlyLimit: { val: 1000 },
                  used: { val: 250 },
                  onDemandCap: { val: 0 },
                  billingPeriodStart: "2026-07-01T00:00:00Z",
                  billingPeriodEnd: "2026-08-01T00:00:00Z",
                },
              };
            },
          };
        },
      });

      assert.deepEqual(urls, [
        "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
        "https://cli-chat-proxy.grok.com/v1/billing",
        "https://cli-chat-proxy.grok.com/v1/settings",
      ]);
      assert.equal(result.configured, true);
      assert.equal(result.period_type, "monthly");
      assert.equal(result.primary_window.used_percent, 25);
      assert.equal(canceledBodies, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cancels an auth-error response body before surfacing reauthentication", async () => {
    let canceledBodies = 0;

    await assert.rejects(
      fetchGrokBilling("test-token", {
        timeoutMs: 100,
        fetchImpl: async () => ({
          ok: false,
          status: 401,
          body: {
            async cancel() {
              canceledBodies += 1;
            },
          },
        }),
      }),
      /grok login/i,
    );
    assert.equal(canceledBodies, 1);
  });

  it("falls back to legacy /v1/billing after a format=credits network error", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-limits-network-fallback-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::test": { key: "test-token" },
        }),
        "utf8",
      );

      const urls = [];
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        fetchImpl: async (url) => {
          urls.push(url);
          if (String(url).includes("format=credits")) {
            throw new TypeError("fetch failed");
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                config: {
                  monthlyLimit: { val: 1000 },
                  used: { val: 250 },
                  onDemandCap: { val: 0 },
                  billingPeriodStart: "2026-07-01T00:00:00Z",
                  billingPeriodEnd: "2026-08-01T00:00:00Z",
                },
              };
            },
          };
        },
      });

      assert.deepEqual(urls, [
        "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
        "https://cli-chat-proxy.grok.com/v1/billing",
        "https://cli-chat-proxy.grok.com/v1/settings",
      ]);
      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.equal(result.period_type, "monthly");
      assert.equal(result.primary_window.used_percent, 25);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("does not start a late fallback after the shared request deadline", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-limits-timeout-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::test": { key: "test-token" },
        }),
        "utf8",
      );

      const urls = [];
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        timeoutMs: 30,
        fetchImpl: async (url, options) => {
          urls.push(url);
          await new Promise((_, reject) => {
            options.signal.addEventListener("abort", () => reject(options.signal.reason), {
              once: true,
            });
          });
        },
      });

      assert.deepEqual(urls, [
        "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
      ]);
      assert.equal(result.configured, true);
      assert.match(result.error, /timed out/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refreshes an expired access token before billing", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-limits-refresh-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      const authPath = path.join(grokHome, "auth.json");
      const scope = "https://auth.x.ai::client-abc";
      fs.writeFileSync(
        authPath,
        JSON.stringify({
          [scope]: {
            key: "stale-access",
            refresh_token: "rt-abc",
            expires_at: "2020-01-01T00:00:00.000Z",
            oidc_client_id: "client-abc",
            oidc_issuer: "https://auth.x.ai",
          },
        }),
        "utf8",
      );

      const urls = [];
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        nowMs: Date.parse("2026-07-28T12:00:00.000Z"),
        fetchImpl: async (url, options) => {
          urls.push(String(url));
          if (String(url).includes("/oauth2/token")) {
            assert.equal(options.method, "POST");
            assert.match(options.headers["Content-Type"], /application\/x-www-form-urlencoded/);
            const body = new URLSearchParams(options.body);
            assert.equal(body.get("grant_type"), "refresh_token");
            assert.equal(body.get("refresh_token"), "rt-abc");
            assert.equal(body.get("client_id"), "client-abc");
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  access_token: "fresh-access",
                  refresh_token: "rt-new",
                  expires_in: 3600,
                };
              },
            };
          }
          assert.equal(options.headers.Authorization, "Bearer fresh-access");
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                config: {
                  currentPeriod: {
                    type: "USAGE_PERIOD_TYPE_WEEKLY",
                    start: "2026-07-22T00:00:00Z",
                    end: "2026-07-29T00:00:00Z",
                  },
                  creditUsagePercent: 41,
                },
              };
            },
          };
        },
      });

      assert.equal(urls[0], DEFAULT_TOKEN_ENDPOINT);
      assert.equal(urls[1], "https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.equal(result.primary_window.used_percent, 41);

      const persisted = JSON.parse(fs.readFileSync(authPath, "utf8"));
      assert.equal(persisted[scope].key, "fresh-access");
      assert.equal(persisted[scope].refresh_token, "rt-new");
      assert.ok(persisted[scope].expires_at);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("retries billing once after 401 by forcing OIDC refresh", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-limits-401-refresh-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::client-abc": {
            key: "still-present-but-revoked",
            refresh_token: "rt-abc",
            // Far future so preflight does not refresh first.
            expires_at: "2099-01-01T00:00:00.000Z",
            oidc_client_id: "client-abc",
            oidc_issuer: "https://auth.x.ai",
          },
        }),
        "utf8",
      );

      let billingHits = 0;
      let refreshHits = 0;
      // Recorded rather than asserted inside fetchImpl: fetchGrokPlanLabel
      // swallows errors, so an in-callback assert could never fail the test.
      let settingsAuthorization = null;
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        fetchImpl: async (url, options) => {
          if (String(url).includes("/oauth2/token")) {
            refreshHits += 1;
            return {
              ok: true,
              status: 200,
              async json() {
                return { access_token: "after-refresh", expires_in: 3600 };
              },
            };
          }
          if (String(url).endsWith("/v1/settings")) {
            settingsAuthorization = options.headers.Authorization;
            return {
              ok: true,
              status: 200,
              async json() {
                return { subscription_tier_display: "SuperGrok" };
              },
            };
          }
          billingHits += 1;
          if (billingHits === 1) {
            assert.equal(options.headers.Authorization, "Bearer still-present-but-revoked");
            return {
              ok: false,
              status: 401,
              body: { async cancel() {} },
            };
          }
          assert.equal(options.headers.Authorization, "Bearer after-refresh");
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                config: {
                  creditUsagePercent: 12,
                  billingPeriodStart: "2026-07-22T00:00:00Z",
                  billingPeriodEnd: "2026-07-29T00:00:00Z",
                },
              };
            },
          };
        },
      });

      assert.equal(refreshHits, 1);
      assert.equal(billingHits, 2);
      assert.equal(settingsAuthorization, "Bearer after-refresh");
      assert.equal(result.plan_label, "SuperGrok");
      assert.equal(result.error, null);
      assert.equal(result.primary_window.used_percent, 12);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("surfaces reauth error when refresh_token is rejected", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-limits-reauth-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::client-abc": {
            key: "stale-access",
            refresh_token: "rt-dead",
            expires_at: "2020-01-01T00:00:00.000Z",
            oidc_client_id: "client-abc",
          },
        }),
        "utf8",
      );

      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        nowMs: Date.parse("2026-07-28T12:00:00.000Z"),
        fetchImpl: async (url) => {
          assert.match(String(url), /oauth2\/token/);
          return {
            ok: false,
            status: 400,
            async json() {
              return { error: "invalid_grant" };
            },
          };
        },
      });

      assert.equal(result.configured, true);
      assert.match(result.error, /Grok session expired/i);
      assert.doesNotMatch(result.error, /Not logged in/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("isGrokAccessTokenExpired", () => {
  it("applies skew and ignores missing/invalid expiry", () => {
    const now = Date.parse("2026-07-28T12:00:00.000Z");
    assert.equal(isGrokAccessTokenExpired(null, now), false);
    assert.equal(isGrokAccessTokenExpired("not-a-date", now), false);
    assert.equal(isGrokAccessTokenExpired("2026-07-28T12:02:00.000Z", now), false);
    assert.equal(isGrokAccessTokenExpired("2026-07-28T12:00:30.000Z", now), true);
    assert.equal(isGrokAccessTokenExpired("2026-07-28T11:00:00.000Z", now), true);
    assert.equal(ACCESS_TOKEN_EXPIRY_SKEW_MS, 60_000);
  });
});

describe("refreshGrokTokens", () => {
  it("posts form-encoded refresh to the xAI token endpoint", async () => {
    let observedUrl = null;
    let observedBody = null;
    const result = await refreshGrokTokens({
      refreshToken: "rt-abc",
      clientId: "client-abc",
      fetchImpl: async (url, opts) => {
        observedUrl = url;
        observedBody = new URLSearchParams(opts.body);
        assert.equal(opts.redirect, "error");
        return {
          ok: true,
          status: 200,
          async json() {
            return { access_token: "new-access", refresh_token: "new-rt", expires_in: 120 };
          },
        };
      },
    });
    assert.equal(observedUrl, DEFAULT_TOKEN_ENDPOINT);
    assert.equal(observedBody.get("grant_type"), "refresh_token");
    assert.equal(observedBody.get("client_id"), "client-abc");
    assert.equal(result.access_token, "new-access");
    assert.equal(result.refresh_token, "new-rt");
    assert.ok(result.expires_at);
  });

  it("throws GROK_REAUTH_REQUIRED on invalid_grant", async () => {
    await assert.rejects(
      refreshGrokTokens({
        refreshToken: "rt-abc",
        clientId: "client-abc",
        fetchImpl: async () => ({
          ok: false,
          status: 400,
          async json() {
            return { error: "invalid_grant" };
          },
        }),
      }),
      (err) => err && err.code === "GROK_REAUTH_REQUIRED",
    );
  });
});

describe("persistGrokRefreshedAuth", () => {
  it("atomically updates the scoped auth entry", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-auth-persist-"));
    try {
      const authPath = path.join(tmp, "auth.json");
      const scope = "https://auth.x.ai::client-abc";
      const authFile = {
        [scope]: {
          key: "old",
          refresh_token: "rt-old",
          email: "user@example.com",
        },
      };
      fs.writeFileSync(authPath, JSON.stringify(authFile), "utf8");
      const persisted = await persistGrokRefreshedAuth(
        authPath,
        authFile,
        scope,
        authFile[scope],
        {
          access_token: "new",
          refresh_token: "rt-new",
          expires_at: "2026-07-28T18:00:00.000Z",
        },
      );
      assert.equal(persisted.entry.key, "new");
      const disk = JSON.parse(fs.readFileSync(authPath, "utf8"));
      assert.equal(disk[scope].key, "new");
      assert.equal(disk[scope].refresh_token, "rt-new");
      assert.equal(disk[scope].email, "user@example.com");
      assert.equal(disk[scope].expires_at, "2026-07-28T18:00:00.000Z");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("resolveGrokAccessToken", () => {
  it("does not refresh a still-valid access token", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-resolve-fresh-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::client-abc": {
            key: "fresh",
            refresh_token: "rt-abc",
            expires_at: "2099-01-01T00:00:00.000Z",
            oidc_client_id: "client-abc",
          },
        }),
        "utf8",
      );
      let fetchCalls = 0;
      const resolved = await resolveGrokAccessToken({
        home: tmp,
        env: { GROK_HOME: grokHome },
        fetchImpl: async () => {
          fetchCalls += 1;
          throw new Error("should not fetch");
        },
      });
      assert.equal(resolved.accessToken, "fresh");
      assert.equal(resolved.refreshed, false);
      assert.equal(fetchCalls, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("grok refresh hardening", () => {
  it("treats a zero-usage unified period (creditUsagePercent omitted) as 0%", () => {
    // Real payload shape from a zero-usage week: unified billing drops
    // creditUsagePercent and productUsage entirely.
    const result = normalizeGrokBillingResponse({
      config: {
        currentPeriod: {
          type: "USAGE_PERIOD_TYPE_WEEKLY",
          start: "2026-07-22T00:00:00+00:00",
          end: "2026-07-29T00:00:00+00:00",
        },
        onDemandCap: { val: 0 },
        onDemandUsed: { val: 0 },
        isUnifiedBillingUser: true,
        billingPeriodStart: "2026-07-22T00:00:00+00:00",
        billingPeriodEnd: "2026-07-29T00:00:00+00:00",
      },
    });

    assert.equal(result.period_type, "weekly");
    assert.equal(result.credit_usage_percent, 0);
    assert.deepEqual(result.primary_window, {
      used_percent: 0,
      reset_at: "2026-07-29T00:00:00.000Z",
    });
  });

  it("still rejects a present-but-malformed creditUsagePercent", () => {
    assert.throws(
      () =>
        normalizeGrokBillingResponse({
          config: {
            currentPeriod: {
              type: "USAGE_PERIOD_TYPE_WEEKLY",
              start: "2026-07-22T00:00:00+00:00",
              end: "2026-07-29T00:00:00+00:00",
            },
            creditUsagePercent: "40%",
          },
        }),
      /no quota windows/i,
    );
  });

  it("aborts a stalled token endpoint with GROK_REFRESH_TIMEOUT", async () => {
    await assert.rejects(
      refreshGrokTokens({
        refreshToken: "refresh-1",
        clientId: "client-1",
        timeoutMs: 30,
        fetchImpl: (url, options) =>
          new Promise((_, reject) => {
            options.signal.addEventListener("abort", () => reject(options.signal.reason), {
              once: true,
            });
          }),
      }),
      (err) => {
        assert.equal(err.code, "GROK_REFRESH_TIMEOUT");
        assert.match(err.message, /timed out/i);
        return true;
      },
    );
  });

  it("keeps the timeout armed through the response body read", async () => {
    await assert.rejects(
      refreshGrokTokens({
        refreshToken: "refresh-1",
        clientId: "client-1",
        timeoutMs: 30,
        fetchImpl: async (url, options) => ({
          ok: true,
          status: 200,
          json: () =>
            new Promise((_, reject) => {
              options.signal.addEventListener("abort", () => reject(options.signal.reason), {
                once: true,
              });
            }),
        }),
      }),
      (err) => err.code === "GROK_REFRESH_TIMEOUT",
    );
  });

  it("prefers a keyed auth entry over an earlier refresh-token-only entry", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-entry-order-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "https://auth.x.ai::refresh-only": {
            refresh_token: "r1",
            oidc_client_id: "refresh-only-client",
          },
          "https://auth.x.ai::keyed": { key: "usable-token" },
        }),
        "utf8",
      );

      const env = { GROK_HOME: grokHome };
      const loaded = require("../src/lib/grok-limits").loadGrokAuthEntry({ home: tmp, env });
      assert.equal(loaded.entry.key, "usable-token");
      assert.equal(readGrokAccessToken({ home: tmp, env }), "usable-token");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores refresh-token-only entries with no resolvable client id", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-entry-noclient-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        // No oidc_client_id and no "::" suffix to recover it from.
        JSON.stringify({ "plain-scope": { refresh_token: "r1" } }),
        "utf8",
      );

      const loaded = require("../src/lib/grok-limits").loadGrokAuthEntry({
        home: tmp,
        env: { GROK_HOME: grokHome },
      });
      assert.equal(loaded, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("drops a stale expires_at when the refresh response has no lifetime", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-persist-stale-"));
    try {
      const authPath = path.join(tmp, "auth.json");
      const scopeKey = "https://auth.x.ai::client-1";
      const entry = {
        key: "old-token",
        refresh_token: "r1",
        expires_at: "2026-07-19T20:44:02.792386Z",
        oidc_client_id: "client-1",
      };
      const authFile = { [scopeKey]: entry };
      fs.writeFileSync(authPath, JSON.stringify(authFile), { mode: 0o600 });

      await persistGrokRefreshedAuth(authPath, authFile, scopeKey, entry, {
        access_token: "new-token",
        refresh_token: "r2",
        expires_at: null,
      });

      const onDisk = JSON.parse(fs.readFileSync(authPath, "utf8"));
      assert.equal(onDisk[scopeKey].key, "new-token");
      // Keeping the old timestamp would force a refresh on every poll.
      assert.equal("expires_at" in onDisk[scopeKey], false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cleans up the tmp file when the atomic rename fails", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-persist-cleanup-"));
    try {
      // rename() onto a non-empty directory fails on POSIX.
      const authPath = path.join(tmp, "auth.json");
      fs.mkdirSync(path.join(authPath, "block"), { recursive: true });

      const scopeKey = "https://auth.x.ai::client-1";
      const entry = { key: "old", refresh_token: "r1" };
      await assert.rejects(
        persistGrokRefreshedAuth(authPath, { [scopeKey]: entry }, scopeKey, entry, {
          access_token: "new-token",
        }),
      );

      // No auth.json.tmp.* file with fresh tokens may remain.
      const leftovers = fs.readdirSync(tmp).filter((name) => name.includes(".tmp."));
      assert.deepEqual(leftovers, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("deriveGrokPlanLabel", () => {
  // A live Free account's billing payload reads exactly {"subscriptionTier":"Free"},
  // so the field is a display string rather than an enum. Fold separators away
  // anyway: the paid literals are unverified and could arrive as SUPER_GROK_HEAVY.
  it("maps xAI tiers to their own product names regardless of casing", () => {
    assert.equal(deriveGrokPlanLabel("SuperGrok Heavy"), "SuperGrok Heavy");
    assert.equal(deriveGrokPlanLabel("SUPER_GROK_HEAVY"), "SuperGrok Heavy");
    assert.equal(deriveGrokPlanLabel("superGrokHeavy"), "SuperGrok Heavy");
    assert.equal(deriveGrokPlanLabel("SuperGrok Lite"), "SuperGrok Lite");
    assert.equal(deriveGrokPlanLabel("SuperGrok Plus"), "SuperGrok Plus");
    assert.equal(deriveGrokPlanLabel("SuperGrok"), "SuperGrok");
    assert.equal(deriveGrokPlanLabel("X Premium+"), "X Premium+");
    assert.equal(deriveGrokPlanLabel("PremiumPlus"), "X Premium+");
    assert.equal(deriveGrokPlanLabel("API Key"), "API Key");
    assert.equal(deriveGrokPlanLabel("Free"), "Free");
  });

  it("returns null for unknown, empty and missing tiers", () => {
    // Matching is exact: a prefix match would render an unseen
    // "SuperGrok Business" as plain "SuperGrok", which is a confidently wrong
    // plan on the card. Null lets the panel fall back to "Grok Build".
    assert.equal(deriveGrokPlanLabel("SuperGrok Business"), null);
    assert.equal(deriveGrokPlanLabel("TIER_UNSPECIFIED"), null);
    assert.equal(deriveGrokPlanLabel(""), null);
    assert.equal(deriveGrokPlanLabel(null), null);
    assert.equal(deriveGrokPlanLabel(undefined), null);
  });

  it("reads subscriptionTier from the response root, not from config", () => {
    const base = {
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
    };

    assert.equal(
      normalizeGrokBillingResponse({ ...base, subscriptionTier: "SuperGrok Heavy" }).plan_label,
      "SuperGrok Heavy",
    );
    // Nested under config is the wrong place and must not be picked up.
    assert.equal(
      normalizeGrokBillingResponse({ config: { ...base.config, subscriptionTier: "SuperGrok Heavy" } }).plan_label,
      null,
    );
    assert.equal(normalizeGrokBillingResponse(base).plan_label, null);
  });

  it("maps Grok Build 2.0 unified plan names including Pro+", () => {
    assert.equal(deriveGrokPlanLabel("Premium"), "Premium");
    assert.equal(deriveGrokPlanLabel("Super"), "Super");
    assert.equal(deriveGrokPlanLabel("Pro"), "Pro");
    assert.equal(deriveGrokPlanLabel("Pro+"), "Pro+");
    assert.equal(deriveGrokPlanLabel("Ultra"), "Ultra");
    assert.equal(deriveGrokPlanLabel("Teams"), "Teams");
    assert.equal(deriveGrokPlanLabel("Enterprise"), "Enterprise");
  });
});

describe("exchangeGrokCursorTokenForXai", () => {
  it("does not route a Grok session through unrelated Cursor environment settings", async () => {
    let observedUrl;
    await exchangeGrokCursorTokenForXai("cursor-jwt", {
      env: { CURSOR_API_BASE_URL: "https://proxy.invalid", CURSOR_BACKEND_URL: "https://proxy.invalid" },
      fetchImpl: async (url) => {
        observedUrl = url;
        return { ok: false, status: 500 };
      },
    });
    assert.equal(observedUrl, "https://api2.cursor.sh/auth/grok-build-xai-token");
  });

  it("exchanges a cursor::session token via GET /auth/grok-build-xai-token with expected headers", async () => {
    let observedUrl = null;
    let observedOptions = null;
    const result = await exchangeGrokCursorTokenForXai("cursor-jwt-123", {
      env: { TOKENTRACKER_GROK_CURSOR_API_BASE_URL: "https://cursor-proxy.example/" },
      fetchImpl: async (url, options) => {
        observedUrl = String(url);
        observedOptions = options;
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              outcome: "token",
              accessToken: "  xai-short-lived-jwt  ",
              expiresInSeconds: 21600,
            };
          },
        };
      },
    });

    assert.equal(observedUrl, "https://cursor-proxy.example/auth/grok-build-xai-token");
    assert.equal(observedOptions.method, "GET");
    assert.equal(observedOptions.redirect, "error");
    assert.equal(observedOptions.headers.Authorization, "Bearer cursor-jwt-123");
    assert.equal(observedOptions.headers.Accept, "application/json");
    assert.equal(observedOptions.headers["x-cursor-client-type"], "cli");
    assert.ok(observedOptions.signal);
    assert.deepEqual(result, {
      ok: true,
      accessToken: "xai-short-lived-jwt",
      expiresInSeconds: 21600,
    });
  });

  it("cancels body and throws GROK_REAUTH_REQUIRED on 401, 403, or auth error envelopes", async () => {
    for (const status of [401, 403]) {
      let canceled = 0;
      await assert.rejects(
        exchangeGrokCursorTokenForXai("revoked-token", {
          fetchImpl: async () => ({
            ok: false,
            status,
            body: {
              async cancel() {
                canceled += 1;
              },
            },
          }),
        }),
        (err) => err && err.code === "GROK_REAUTH_REQUIRED",
      );
      assert.equal(canceled, 1);
    }

    for (const code of ["unauthenticated", "permission_denied"]) {
      await assert.rejects(
        exchangeGrokCursorTokenForXai("revoked-token", {
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            async json() {
              return { code, message: "Session revoked" };
            },
          }),
        }),
        (err) => err && err.code === "GROK_REAUTH_REQUIRED",
      );
    }
  });

  it("returns { ok: false } cleanly on non-ok statuses, non-token outcomes, non-JSON, and network errors", async () => {
    for (const status of [404, 500, 503]) {
      let canceled = 0;
      const res = await exchangeGrokCursorTokenForXai("cursor-jwt", {
        fetchImpl: async () => ({
          ok: false,
          status,
          body: {
            async cancel() {
              canceled += 1;
            },
          },
        }),
      });
      assert.deepEqual(res, { ok: false });
      assert.equal(canceled, 1);
    }

    for (const payload of [
      { outcome: "refusal" },
      { outcome: "use_browser_sign_in" },
      { outcome: "retry_later" },
      { outcome: "token", accessToken: "   " },
      null,
    ]) {
      const res = await exchangeGrokCursorTokenForXai("cursor-jwt", {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return payload;
          },
        }),
      });
      assert.deepEqual(res, { ok: false });
    }

    const htmlRes = await exchangeGrokCursorTokenForXai("cursor-jwt", {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          JSON.parse("<!DOCTYPE html><html></html>");
        },
      }),
    });
    assert.deepEqual(htmlRes, { ok: false });

    const netRes = await exchangeGrokCursorTokenForXai("cursor-jwt", {
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    assert.deepEqual(netRes, { ok: false });
  });

  it("rethrows GROK_BILLING_TIMEOUT when exchange stalls past timeoutMs", async () => {
    await assert.rejects(
      exchangeGrokCursorTokenForXai("cursor-jwt", {
        timeoutMs: 25,
        fetchImpl: (_url, options) =>
          new Promise((_, reject) => {
            options.signal.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          }),
      }),
      (err) => err && err.code === "GROK_BILLING_TIMEOUT",
    );
  });
});

describe("Grok Build 2.0 cursor::session billing and legacy compatibility", () => {
  const CURSOR_DASHBOARD = `${DEFAULT_CURSOR_RPC_BASE_URL}/aiserver.v1.DashboardService`;
  const CURSOR_XAI_EXCHANGE = `${DEFAULT_CURSOR_RPC_BASE_URL}/auth/grok-build-xai-token`;

  function encodeJwt(payload) {
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    return `${b64({ alg: "none" })}.${b64(payload)}.sig`;
  }

  function isCursorOauthTokenUrl(rawUrl) {
    const parsed = new URL(rawUrl);
    return parsed.origin === "https://cursor.com" && parsed.pathname === "/oauth2/token";
  }

  function isGrokBillingOrigin(rawUrl) {
    return new URL(rawUrl).origin === "https://cli-chat-proxy.grok.com";
  }

  function isGrokBillingEndpoint(rawUrl) {
    const parsed = new URL(rawUrl);
    return parsed.origin === "https://cli-chat-proxy.grok.com" && parsed.pathname === "/v1/billing";
  }

  it("normalizes Grok 2.0 weekly usage and uses includedUsageResetsAt over monthly billingCycleEnd", () => {
    const result = normalizeGrokCursorUsageResponse({
      currentUsage: {
        billingCycleStart: "1796229129185",
        billingCycleEnd: "1796833929185",
        planUsage: {
          remainingBonus: false,
          autoPercentUsed: 54.78,
          totalPercentUsed: 54.78,
        },
        spendLimitUsage: { limitType: "user" },
        enabled: true,
      },
      planInfo: {
        planInfo: {
          planName: "Premium",
          billingCycleEnd: "1797579157772",
          includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
          includedUsageResetsAt: "1796833929185",
        },
        isMerged: true,
      },
      hardLimit: { hardLimit: 2147483647 },
    });

    assert.equal(result.plan_label, "Premium");
    assert.equal(result.period_type, "weekly");
    assert.equal(result.credit_usage_percent, 54.78);
    assert.equal(result.billing_period_start, "2026-12-02T16:32:09.185Z");
    assert.deepEqual(result.primary_window, {
      used_percent: 54.78,
      reset_at: "2026-12-09T16:32:09.185Z",
    });
    assert.equal(result.secondary_window, null);
    assert.deepEqual(result.products, []);
  });

  it("falls back to includedSpend/limit and maps fixed on-demand caps", () => {
    const result = normalizeGrokCursorUsageResponse({
      currentUsage: {
        billingCycleStart: "1796229129185",
        billingCycleEnd: "1796833929185",
        planUsage: { limit: 2000 },
        spendLimitUsage: { limitType: "user", individualUsed: 1250 },
        enabled: true,
      },
      planInfo: {
        planInfo: {
          planName: "Pro+",
          billingCycleEnd: "1797579157772",
          includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
          includedUsageResetsAt: "1796833929185",
        },
      },
      hardLimit: { hardLimit: 50, noUsageBasedAllowed: false },
    });

    assert.equal(result.plan_label, "Pro+");
    assert.equal(result.primary_window.used_percent, 0);
    assert.equal(result.on_demand_cap, 5000);
    assert.equal(result.on_demand_used, 1250);
    assert.deepEqual(result.secondary_window, {
      used_percent: 25,
      reset_at: "2026-12-18T07:32:37.772Z",
    });
  });

  it("ignores personal hardLimit for team spend limits without an individualLimit", () => {
    const result = normalizeGrokCursorUsageResponse({
      currentUsage: {
        billingCycleStart: "1796229129185",
        billingCycleEnd: "1796833929185",
        planUsage: { totalPercentUsed: 15 },
        spendLimitUsage: { limitType: "team", individualUsed: 100 },
        enabled: true,
      },
      hardLimit: { hardLimit: 50 },
    });

    assert.equal(result.primary_window.used_percent, 15);
    assert.equal(result.period_type, "weekly");
    assert.equal(result.secondary_window, null);
  });

  it("treats proto3-omitted zero usage on an enabled period as 0% and rejects malformed values", () => {
    const zero = normalizeGrokCursorUsageResponse({
      currentUsage: {
        billingCycleStart: "1796229129185",
        billingCycleEnd: "1796833929185",
        planUsage: { remainingBonus: false },
        enabled: true,
      },
    });
    assert.equal(zero.primary_window.used_percent, 0);

    assert.throws(
      () =>
        normalizeGrokCursorUsageResponse({
          currentUsage: {
            billingCycleStart: "1796229129185",
            billingCycleEnd: "1796833929185",
            planUsage: { totalPercentUsed: "55%" },
            enabled: true,
          },
        }),
      /no quota windows/i,
    );
  });

  it("never derives an OIDC client_id from cursor:: scopes or cursor.com issuers", () => {
    assert.equal(
      resolveGrokOidcClientId({ oidc_issuer: "https://cursor.com", refresh_token: "rt" }, "cursor::session"),
      null,
    );
    assert.equal(resolveGrokOidcClientId({}, "cursor::api_key"), null);
    assert.equal(resolveGrokOidcClientId({}, "cursor::xai_api_key"), null);
    assert.equal(resolveGrokOidcClientId({ oidc_issuer: "https://authentication.cursor.sh" }, "a::b"), null);
  });

  it("exchanges cursor::session for an xAI token to fetch product breakdown and preserves cursor::session cache_identity without mutating auth.json", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-v2-exchange-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      const authPath = path.join(grokHome, "auth.json");
      const cursorToken = encodeJwt({ sub: "google-oauth2|user_01CURSOR" });
      const mintedXaiToken = encodeJwt({ sub: "xai-sub-different-from-cursor" });
      const initialAuthRaw = JSON.stringify({
        "cursor::session": {
          key: cursorToken,
          refresh_token: "cursor-rt",
          oidc_issuer: "https://cursor.com",
          expires_at: "2099-01-01T00:00:00Z",
        },
      });
      fs.writeFileSync(authPath, initialAuthRaw, "utf8");

      const seenUrls = [];
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        nowMs: Date.parse("2026-12-09T03:00:00Z"),
        fetchImpl: async (url, options) => {
          const href = String(url);
          seenUrls.push(href);
          if (href === CURSOR_XAI_EXCHANGE) {
            assert.equal(options.method, "GET");
            assert.equal(options.redirect, "error");
            assert.equal(options.headers.Authorization, `Bearer ${cursorToken}`);
            assert.equal(options.headers.Accept, "application/json");
            assert.equal(options.headers["x-cursor-client-type"], "cli");
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  outcome: "token",
                  accessToken: mintedXaiToken,
                  expiresInSeconds: 21600,
                };
              },
            };
          }
          if (href === "https://cli-chat-proxy.grok.com/v1/billing?format=credits") {
            assert.equal(options.headers.Authorization, `Bearer ${mintedXaiToken}`);
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  config: {
                    currentPeriod: {
                      type: "USAGE_PERIOD_TYPE_WEEKLY",
                      start: "2026-12-02T16:32:09.185Z",
                      end: "2026-12-09T16:32:09.185Z",
                    },
                    creditUsagePercent: 54.78,
                    onDemandCap: { val: 0 },
                    onDemandUsed: { val: 0 },
                    productUsage: [
                      { product: "GrokBot", usagePercent: 21.5 },
                      { product: "GrokChat", usagePercent: 12.28 },
                      { product: "GrokVoice", usagePercent: 4.0 },
                      { product: "Cursor", usagePercent: 10.0 },
                      { product: "GrokBuild", usagePercent: 5.0 },
                      { product: "GrokImagine", usagePercent: 2.0 },
                    ],
                  },
                };
              },
            };
          }
          if (href === "https://cli-chat-proxy.grok.com/v1/settings") {
            assert.equal(options.headers.Authorization, `Bearer ${mintedXaiToken}`);
            return {
              ok: true,
              status: 200,
              async json() {
                return { subscription_tier_display: "SuperGrok" };
              },
            };
          }
          throw new Error(`unexpected URL: ${href}`);
        },
      });

      assert.deepEqual(seenUrls, [
        CURSOR_XAI_EXCHANGE,
        "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
        "https://cli-chat-proxy.grok.com/v1/settings",
      ]);
      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.equal(result.plan_label, "SuperGrok");
      assert.equal(result.period_type, "weekly");
      assert.equal(result.primary_window.used_percent, 54.78);
      assert.equal(result.primary_window.reset_at, "2026-12-09T16:32:09.185Z");
      assert.deepEqual(
        result.products.map((p) => [p.product, p.label, p.window.used_percent]),
        [
          ["GrokBot", "Grok Bot", 21.5],
          ["GrokChat", "Chat", 12.28],
          ["GrokVoice", "Voice", 4],
          ["Cursor", "Cursor", 10],
          ["GrokBuild", "Grok Build", 5],
          ["GrokImagine", "Imagine", 2],
        ],
      );
      // Critical: cache_identity stays aligned with cursor::session JWT sub, not the minted xAI JWT sub.
      assert.equal(result.cache_identity, "google-oauth2|user_01CURSOR");
      // Minted xAI token must never be persisted to auth.json.
      assert.equal(fs.readFileSync(authPath, "utf8"), initialAuthRaw);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to Cursor DashboardService RPCs when exchange returns non-token outcome alongside legacy auth.x.ai", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-v2-cursor-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      const cursorToken = encodeJwt({ sub: "google-oauth2|user_01TEST" });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "cursor::session": {
            key: cursorToken,
            refresh_token: "cursor-rt",
            oidc_issuer: "https://cursor.com",
            expires_at: "2099-01-01T00:00:00Z",
          },
          "https://auth.x.ai::client-abc": {
            key: "legacy-xai-token",
            refresh_token: "xai-rt",
            oidc_issuer: "https://auth.x.ai",
            oidc_client_id: "client-abc",
            expires_at: "2020-01-01T00:00:00Z",
          },
        }),
        "utf8",
      );

      const seenUrls = [];
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        nowMs: Date.parse("2026-12-09T03:00:00Z"),
        fetchImpl: async (url, options) => {
          const href = String(url);
          seenUrls.push(href);
          assert.equal(options.headers.Authorization, `Bearer ${cursorToken}`);
          if (href === CURSOR_XAI_EXCHANGE) {
            assert.equal(options.method, "GET");
            assert.equal(options.redirect, "error");
            return {
              ok: true,
              status: 200,
              async json() {
                return { outcome: "use_browser_sign_in" };
              },
            };
          }
          assert.equal(options.headers["Connect-Protocol-Version"], "1");
          assert.equal(options.method, "POST");
          if (href === `${CURSOR_DASHBOARD}/GetCurrentPeriodUsage`) {
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  billingCycleStart: "1796229129185",
                  billingCycleEnd: "1796833929185",
                  planUsage: { totalPercentUsed: 54.78 },
                  spendLimitUsage: { limitType: "user" },
                  enabled: true,
                };
              },
            };
          }
          if (href === `${CURSOR_DASHBOARD}/GetPlanInfo`) {
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  planInfo: {
                    planName: "Premium",
                    includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
                    includedUsageResetsAt: "1796833929185",
                  },
                };
              },
            };
          }
          if (href === `${CURSOR_DASHBOARD}/GetHardLimit`) {
            return { ok: true, status: 200, async json() { return { hardLimit: 2147483647 }; } };
          }
          throw new Error(`unexpected URL: ${href}`);
        },
      });

      assert.equal(result.configured, true);
      assert.equal(result.error, null);
      assert.equal(result.plan_label, "Premium");
      assert.equal(result.period_type, "weekly");
      assert.equal(result.primary_window.used_percent, 54.78);
      assert.equal(result.primary_window.reset_at, "2026-12-09T16:32:09.185Z");
      assert.deepEqual(result.products, []);
      assert.equal(result.cache_identity, "google-oauth2|user_01TEST");
      assert.ok(seenUrls.includes(CURSOR_XAI_EXCHANGE));
      assert.ok(!seenUrls.some(isCursorOauthTokenUrl));
      assert.ok(!seenUrls.some(isGrokBillingOrigin));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to Cursor DashboardService when exchange returns 404/500 or cli-chat-proxy billing fails", async () => {
    const cursorToken = encodeJwt({ sub: "google-oauth2|user_01FALLBACK" });
    const scenarios = [
      { name: "exchange 404", exchangeStatus: 404 },
      { name: "exchange 500", exchangeStatus: 500 },
      { name: "cli-chat-proxy 500", exchangeStatus: 200, billingStatus: 500 },
      { name: "cli-chat-proxy 401", exchangeStatus: 200, billingStatus: 401 },
      { name: "cli-chat-proxy network error", exchangeStatus: 200, billingNetworkError: true },
    ];

    for (const scenario of scenarios) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-v2-fallback-"));
      try {
        const grokHome = path.join(tmp, ".grok");
        fs.mkdirSync(grokHome, { recursive: true });
        fs.writeFileSync(
          path.join(grokHome, "auth.json"),
          JSON.stringify({
            "cursor::session": {
              key: cursorToken,
              oidc_issuer: "https://cursor.com",
              expires_at: "2099-01-01T00:00:00Z",
            },
          }),
          "utf8",
        );

        let canceledExchangeBody = 0;
        const result = await fetchGrokLimits({
          home: tmp,
          env: { GROK_HOME: grokHome },
          fetchImpl: async (url) => {
            const href = String(url);
            if (href === CURSOR_XAI_EXCHANGE) {
              if (scenario.exchangeStatus !== 200) {
                return {
                  ok: false,
                  status: scenario.exchangeStatus,
                  body: {
                    async cancel() {
                      canceledExchangeBody += 1;
                    },
                  },
                };
              }
              return {
                ok: true,
                status: 200,
                async json() {
                  return { outcome: "token", accessToken: "minted-xai-jwt", expiresInSeconds: 21600 };
                },
              };
            }
            if (isGrokBillingEndpoint(href)) {
              if (scenario.billingNetworkError) throw new TypeError("proxy down");
              return {
                ok: false,
                status: scenario.billingStatus,
                body: { async cancel() {} },
              };
            }
            if (href === `${CURSOR_DASHBOARD}/GetCurrentPeriodUsage`) {
              return {
                ok: true,
                status: 200,
                async json() {
                  return {
                    billingCycleStart: "1796229129185",
                    billingCycleEnd: "1796833929185",
                    planUsage: { totalPercentUsed: 47.5 },
                    enabled: true,
                  };
                },
              };
            }
            if (href === `${CURSOR_DASHBOARD}/GetPlanInfo`) {
              return {
                ok: true,
                status: 200,
                async json() {
                  return {
                    planInfo: {
                      planName: "Pro",
                      includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
                      includedUsageResetsAt: "1796833929185",
                    },
                  };
                },
              };
            }
            if (href === `${CURSOR_DASHBOARD}/GetHardLimit`) {
              return { ok: true, status: 200, async json() { return { hardLimit: 2147483647 }; } };
            }
            throw new Error(`unexpected URL (${scenario.name}): ${href}`);
          },
        });

        assert.equal(result.error, null, scenario.name);
        assert.equal(result.plan_label, "Pro", scenario.name);
        assert.equal(result.period_type, "weekly", scenario.name);
        assert.equal(result.primary_window.used_percent, 47.5, scenario.name);
        assert.equal(result.cache_identity, "google-oauth2|user_01FALLBACK", scenario.name);
        if (scenario.exchangeStatus !== 200) {
          assert.equal(canceledExchangeBody, 1, scenario.name);
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("keeps Grok 2.0 quota when GetPlanInfo and GetHardLimit fail", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-v2-partial-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "cursor::session": {
            key: "cursor-session-token",
            oidc_issuer: "https://cursor.com",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
        "utf8",
      );

      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        fetchImpl: async (url) => {
          if (String(url) === `${CURSOR_DASHBOARD}/GetCurrentPeriodUsage`) {
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  billingCycleStart: "1796229129185",
                  billingCycleEnd: "1796833929185",
                  planUsage: { totalPercentUsed: 33 },
                  enabled: true,
                };
              },
            };
          }
          return { ok: false, status: 503, body: { async cancel() {} } };
        },
      });

      assert.equal(result.error, null);
      assert.equal(result.plan_label, null);
      assert.equal(result.period_type, "weekly");
      assert.equal(result.primary_window.used_percent, 33);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("surfaces reauth without calling GetCurrentPeriodUsage or oauth2/token when /auth/grok-build-xai-token returns 401 or 403", async () => {
    for (const status of [401, 403]) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-v2-401-"));
      try {
        const grokHome = path.join(tmp, ".grok");
        fs.mkdirSync(grokHome, { recursive: true });
        const cursorToken = encodeJwt({ sub: "google-oauth2|user_01REVOKED" });
        fs.writeFileSync(
          path.join(grokHome, "auth.json"),
          JSON.stringify({
            "cursor::session": {
              key: cursorToken,
              refresh_token: "cursor-rt",
              oidc_issuer: "https://cursor.com",
              expires_at: "2099-01-01T00:00:00Z",
            },
          }),
          "utf8",
        );

        const urls = [];
        const result = await fetchGrokLimits({
          home: tmp,
          env: { GROK_HOME: grokHome },
          fetchImpl: async (url) => {
            urls.push(String(url));
            return { ok: false, status, body: { async cancel() {} } };
          },
        });

        assert.equal(result.configured, true);
        assert.equal(result.auth_error, true);
        assert.equal(result.cache_identity, "google-oauth2|user_01REVOKED");
        assert.match(result.error, /Grok session expired/i);
        assert.deepEqual(urls, [CURSOR_XAI_EXCHANGE]);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("falls back directly to legacy auth.x.ai without calling GetCurrentPeriodUsage when /auth/grok-build-xai-token returns 401 or 403", async () => {
    for (const status of [401, 403]) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-v2-exchange-401-fallback-"));
      try {
        const grokHome = path.join(tmp, ".grok");
        fs.mkdirSync(grokHome, { recursive: true });
        fs.writeFileSync(
          path.join(grokHome, "auth.json"),
          JSON.stringify({
            "cursor::session": {
              key: "revoked-cursor-token",
              refresh_token: "cursor-rt",
              oidc_issuer: "https://cursor.com",
              expires_at: "2099-01-01T00:00:00Z",
            },
            "https://auth.x.ai::client-abc": {
              key: "valid-xai-token",
              refresh_token: "xai-rt",
              oidc_issuer: "https://auth.x.ai",
              oidc_client_id: "client-abc",
              expires_at: "2099-01-01T00:00:00Z",
            },
          }),
          "utf8",
        );

        const urls = [];
        const result = await fetchGrokLimits({
          home: tmp,
          env: { GROK_HOME: grokHome },
          fetchImpl: async (url, options) => {
            const href = String(url);
            urls.push(href);
            if (href === CURSOR_XAI_EXCHANGE) {
              return { ok: false, status, body: { async cancel() {} } };
            }
            if (isGrokBillingEndpoint(href)) {
              assert.equal(options.headers.Authorization, "Bearer valid-xai-token");
              return {
                ok: true,
                status: 200,
                async json() {
                  return {
                    subscriptionTier: "SuperGrok",
                    config: {
                      currentPeriod: {
                        type: "USAGE_PERIOD_TYPE_WEEKLY",
                        start: "2026-12-02T00:00:00Z",
                        end: "2026-12-09T00:00:00Z",
                      },
                      creditUsagePercent: 21,
                    },
                  };
                },
              };
            }
            throw new Error(`unexpected URL: ${href}`);
          },
        });

        assert.equal(result.error, null);
        assert.equal(result.plan_label, "SuperGrok");
        assert.equal(result.primary_window.used_percent, 21);
        assert.ok(
          !urls.some(
            (u) => new URL(u).pathname === "/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          ),
        );
        assert.ok(!urls.some(isCursorOauthTokenUrl));
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("falls back to legacy auth.x.ai when DashboardService fallback returns 401", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-v2-401-fallback-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "cursor::session": {
            key: "revoked-cursor-token",
            refresh_token: "cursor-rt",
            oidc_issuer: "https://cursor.com",
            expires_at: "2099-01-01T00:00:00Z",
          },
          "https://auth.x.ai::client-abc": {
            key: "valid-xai-token",
            refresh_token: "xai-rt",
            oidc_issuer: "https://auth.x.ai",
            oidc_client_id: "client-abc",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
        "utf8",
      );

      const urls = [];
      const result = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        fetchImpl: async (url, options) => {
          const href = String(url);
          urls.push(href);
          if (href === CURSOR_XAI_EXCHANGE) {
            return { ok: false, status: 404, body: { async cancel() {} } };
          }
          if (href.startsWith(CURSOR_DASHBOARD)) {
            return { ok: false, status: 401, body: { async cancel() {} } };
          }
          if (isGrokBillingEndpoint(href)) {
            assert.equal(options.headers.Authorization, "Bearer valid-xai-token");
            return {
              ok: true,
              status: 200,
              async json() {
                return {
                  subscriptionTier: "SuperGrok",
                  config: {
                    currentPeriod: {
                      type: "USAGE_PERIOD_TYPE_WEEKLY",
                      start: "2026-12-02T00:00:00Z",
                      end: "2026-12-09T00:00:00Z",
                    },
                    creditUsagePercent: 21,
                  },
                };
              },
            };
          }
          throw new Error(`unexpected URL: ${href}`);
        },
      });

      assert.equal(result.error, null);
      assert.equal(result.plan_label, "SuperGrok");
      assert.equal(result.primary_window.used_percent, 21);
      assert.ok(!urls.some(isCursorOauthTokenUrl));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("shares one overall timeout deadline across exchange, xAI billing, and DashboardService fallback", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-v2-deadline-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "cursor::session": {
            key: encodeJwt({ sub: "google-oauth2|user_01TIMEOUT" }),
            oidc_issuer: "https://cursor.com",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
        "utf8",
      );

      // Case 1: cli-chat-proxy hangs past shared timeout -> times out without calling DashboardService.
      const urls1 = [];
      const res1 = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        timeoutMs: 40,
        fetchImpl: async (url, options) => {
          const href = String(url);
          urls1.push(href);
          if (href === CURSOR_XAI_EXCHANGE) {
            return {
              ok: true,
              status: 200,
              async json() {
                return { outcome: "token", accessToken: "minted-xai", expiresInSeconds: 21600 };
              },
            };
          }
          return new Promise((_, reject) => {
            options.signal.addEventListener("abort", () => reject(options.signal.reason), {
              once: true,
            });
          });
        },
      });

      assert.equal(res1.configured, true);
      assert.match(res1.error, /timed out/i);
      assert.equal(res1.cache_identity, "google-oauth2|user_01TIMEOUT");
      assert.deepEqual(urls1, [
        CURSOR_XAI_EXCHANGE,
        "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
      ]);

      // Case 2: exchange hangs past shared timeout -> times out without calling cli-chat-proxy or DashboardService.
      const urls2 = [];
      const res2 = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        timeoutMs: 30,
        fetchImpl: async (url, options) => {
          urls2.push(String(url));
          return new Promise((_, reject) => {
            options.signal.addEventListener("abort", () => reject(options.signal.reason), {
              once: true,
            });
          });
        },
      });

      assert.equal(res2.configured, true);
      assert.match(res2.error, /timed out/i);
      assert.deepEqual(urls2, [CURSOR_XAI_EXCHANGE]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prefers legacy auth.x.ai directly when cursor::session is already expired", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-v2-expired-fallback-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({
          "cursor::session": {
            key: "expired-cursor-token",
            oidc_issuer: "https://cursor.com",
            expires_at: "2026-01-01T00:00:00Z",
          },
          "https://auth.x.ai::client-abc": {
            key: "valid-xai-token",
            oidc_issuer: "https://auth.x.ai",
            expires_at: "2099-01-01T00:00:00Z",
          },
        }),
        "utf8",
      );

      const loaded = loadGrokAuthEntry({
        home: tmp,
        env: { GROK_HOME: grokHome },
        nowMs: Date.parse("2026-12-09T00:00:00Z"),
      });
      assert.equal(loaded.scopeKey, "https://auth.x.ai::client-abc");
      assert.equal(loaded.kind, "xai_oidc");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ignores cursor::api_key and cursor::xai_api_key entries", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-cursor-apikey-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      const authPath = path.join(grokHome, "auth.json");

      // Only API key entries → unconfigured, no broken refresh
      fs.writeFileSync(
        authPath,
        JSON.stringify({
          "cursor::api_key": { key: "key_123" },
          "cursor::xai_api_key": { key: "xai-key-123" },
        }),
        "utf8",
      );
      assert.equal(loadGrokAuthEntry({ home: tmp, env: { GROK_HOME: grokHome } }), null);
      assert.deepEqual(
        await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome } }),
        { configured: false },
      );

      // Alongside legacy xAI OIDC → selects legacy xAI OIDC
      fs.writeFileSync(
        authPath,
        JSON.stringify({
          "cursor::api_key": { key: "key_123" },
          "https://auth.x.ai::client-abc": { key: "xai-token" },
        }),
        "utf8",
      );
      const loaded = loadGrokAuthEntry({ home: tmp, env: { GROK_HOME: grokHome } });
      assert.equal(loaded.scopeKey, "https://auth.x.ai::client-abc");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("wraps non-JSON 200 HTML responses in refreshGrokTokens and fetchGrokCursorBilling", async () => {
    await assert.rejects(
      refreshGrokTokens({
        refreshToken: "rt-1",
        clientId: "client-1",
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            JSON.parse("<!DOCTYPE html><html></html>");
          },
        }),
      }),
      (err) => {
        assert.equal(err.code, "REFRESH_INVALID_RESPONSE");
        assert.match(err.message, /expected JSON/i);
        assert.doesNotMatch(err.message, /DOCTYPE/);
        return true;
      },
    );

    await assert.rejects(
      fetchGrokCursorBilling("tok", {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            JSON.parse("<!DOCTYPE html><html></html>");
          },
        }),
      }),
      /expected JSON/i,
    );
  });

  it("degrades gracefully when GetPlanInfo or GetHardLimit hangs past the remaining budget", async () => {
    let abortedSiblings = 0;
    const payload = await fetchGrokCursorBilling("tok", {
      timeoutMs: 40,
      fetchImpl: (url, options) => {
        if (String(url).endsWith("/GetCurrentPeriodUsage")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            async json() {
              return {
                billingCycleStart: "1796229129185",
                billingCycleEnd: "1796833929185",
                planUsage: { totalPercentUsed: 54.78 },
                enabled: true,
              };
            },
          });
        }
        return new Promise((_, reject) => {
          options.signal.addEventListener(
            "abort",
            () => {
              abortedSiblings += 1;
              reject(options.signal.reason || new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

    assert.equal(payload.currentUsage.planUsage.totalPercentUsed, 54.78);
    assert.equal(payload.planInfo, null);
    assert.equal(payload.hardLimit, null);
    assert.equal(abortedSiblings, 2);
  });

  it("passes redirect: 'error' on fetchGrokBilling requests", async () => {
    const seenRedirects = [];
    const body = await fetchGrokBilling("bearer-token", {
      fetchImpl: async (url, options) => {
        seenRedirects.push([String(url), options.redirect]);
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              config: {
                currentPeriod: {
                  type: "USAGE_PERIOD_TYPE_WEEKLY",
                  start: "2026-12-02T00:00:00Z",
                  end: "2026-12-09T00:00:00Z",
                },
                creditUsagePercent: 10,
              },
            };
          },
        };
      },
    });
    assert.equal(body.config.creditUsagePercent, 10);
    assert.deepEqual(seenRedirects, [
      ["https://cli-chat-proxy.grok.com/v1/billing?format=credits", "error"],
    ]);
  });

  it("sanitizes newlines and caps overly long ConnectRPC error messages in fetchGrokCursorBilling", async () => {
    const longMessage = `  line one\n\tline two\r\n${"x".repeat(300)}  `;
    await assert.rejects(
      fetchGrokCursorBilling("tok", {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return { code: "internal", message: longMessage };
          },
        }),
      }),
      (err) => {
        const prefix = "Grok GetCurrentPeriodUsage failed: ";
        assert.ok(err.message.startsWith(prefix));
        const detail = err.message.slice(prefix.length);
        assert.doesNotMatch(detail, /[\r\n\t]/);
        assert.ok(detail.startsWith("line one line two xxx"));
        assert.ok(detail.length <= 160);
        return true;
      },
    );

    await assert.rejects(
      fetchGrokCursorBilling("tok", {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          async json() {
            return { code: "internal", message: "  \n\t  " };
          },
        }),
      }),
      (err) => err.message === "Grok GetCurrentPeriodUsage failed",
    );
  });

  it("returns null for out-of-range epoch ms timestamps instead of throwing RangeError", () => {
    const outOfRange = normalizeGrokCursorUsageResponse({
      currentUsage: {
        billingCycleStart: "9223372036854775807",
        billingCycleEnd: 8640000000000001,
        planUsage: { totalPercentUsed: 42 },
        enabled: true,
      },
      planInfo: {
        planInfo: {
          planName: "Premium",
          includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
          includedUsageResetsAt: "9223372036854775807",
          billingCycleEnd: 8640000000000001,
        },
      },
    });
    assert.equal(outOfRange.billing_period_start, null);
    assert.deepEqual(outOfRange.primary_window, { used_percent: 42, reset_at: null });

    const fallbackReset = normalizeGrokCursorUsageResponse({
      currentUsage: {
        billingCycleStart: "1796229129185",
        billingCycleEnd: "1796833929185",
        planUsage: { totalPercentUsed: 15 },
        enabled: true,
      },
      planInfo: {
        planInfo: {
          planName: "Pro",
          includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
          includedUsageResetsAt: "9223372036854775807",
        },
      },
    });
    assert.equal(fallbackReset.primary_window.reset_at, "2026-12-09T16:32:09.185Z");
  });

  it("rejects nonzero includedSpend when limit is omitted instead of reporting 0%", () => {
    assert.throws(
      () =>
        normalizeGrokCursorUsageResponse({
          currentUsage: {
            billingCycleStart: "1796229129185",
            billingCycleEnd: "1796833929185",
            planUsage: { includedSpend: 500 },
            enabled: true,
          },
        }),
      /no quota windows/i,
    );
  });

  it("preserves completed GetPlanInfo when GetHardLimit hangs past sibling timeout (and vice versa)", async () => {
    let abortedHardLimit = 0;
    const preservedPlanInfo = await fetchGrokCursorBilling("tok", {
      timeoutMs: 40,
      fetchImpl: (url, options) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname.endsWith("/GetCurrentPeriodUsage")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            async json() {
              return {
                billingCycleStart: "1796229129185",
                billingCycleEnd: "1796833929185",
                planUsage: { totalPercentUsed: 54.78 },
                enabled: true,
              };
            },
          });
        }
        if (pathname.endsWith("/GetPlanInfo")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            async json() {
              return {
                planInfo: {
                  planName: "Premium",
                  includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
                  includedUsageResetsAt: "1796833929185",
                },
              };
            },
          });
        }
        return new Promise((_, reject) => {
          options.signal.addEventListener(
            "abort",
            () => {
              abortedHardLimit += 1;
              reject(options.signal.reason || new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

    assert.equal(preservedPlanInfo.currentUsage.planUsage.totalPercentUsed, 54.78);
    assert.equal(preservedPlanInfo.planInfo?.planInfo?.planName, "Premium");
    assert.equal(preservedPlanInfo.hardLimit, null);
    assert.equal(abortedHardLimit, 1);

    let abortedPlanInfo = 0;
    const preservedHardLimit = await fetchGrokCursorBilling("tok", {
      timeoutMs: 40,
      fetchImpl: (url, options) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname.endsWith("/GetCurrentPeriodUsage")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            async json() {
              return {
                billingCycleStart: "1796229129185",
                billingCycleEnd: "1796833929185",
                planUsage: { totalPercentUsed: 20 },
                enabled: true,
              };
            },
          });
        }
        if (pathname.endsWith("/GetHardLimit")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            async json() {
              return { hardLimit: 50, noUsageBasedAllowed: false };
            },
          });
        }
        return new Promise((_, reject) => {
          options.signal.addEventListener(
            "abort",
            () => {
              abortedPlanInfo += 1;
              reject(options.signal.reason || new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

    assert.equal(preservedHardLimit.currentUsage.planUsage.totalPercentUsed, 20);
    assert.equal(preservedHardLimit.planInfo, null);
    assert.equal(preservedHardLimit.hardLimit?.hardLimit, 50);
    assert.equal(abortedPlanInfo, 1);
  });

  it("shares the remaining Cursor deadline across legacy fallback refresh and billing", async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-v2-legacy-deadline-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      const authPath = path.join(grokHome, "auth.json");
      const cursorToken = encodeJwt({ sub: "google-oauth2|user_01CURSOR_REVOKED" });
      const legacyToken = encodeJwt({ sub: "xai-user-legacy-B" });
      const initialAuth = JSON.stringify({
        "cursor::session": {
          key: cursorToken,
          refresh_token: "cursor-rt",
          oidc_issuer: "https://cursor.com",
          expires_at: "2099-01-01T00:00:00Z",
        },
        "https://auth.x.ai::client-abc": {
          key: legacyToken,
          refresh_token: "xai-rt",
          oidc_issuer: "https://auth.x.ai",
          oidc_client_id: "client-abc",
          expires_at: "2020-01-01T00:00:00Z",
        },
      });
      fs.writeFileSync(authPath, initialAuth, "utf8");

      // Case 1: Slow legacy OAuth refresh aborts within the remaining Cursor deadline
      // instead of resetting to 8s/15s, and attaches legacy B's cache_identity (never Cursor A).
      let refreshAborted = false;
      // Advance the fixture clock at each completed network hop instead of
      // depending on 20 ms timers actually firing in 20 ms on busy runners.
      // Keep real AbortSignals, and assert the exact shared budget for each.
      let now = Date.now();
      const timers = [];
      const schedule = globalThis.setTimeout;
      t.mock.method(Date, "now", () => now);
      t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
        timers.push(delay);
        return schedule(callback, delay, ...args);
      });
      const res1 = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        timeoutMs: 70,
        nowMs: Date.parse("2026-12-09T03:00:00Z"),
        fetchImpl: async (url, options) => {
          const href = String(url);
          if (href === CURSOR_XAI_EXCHANGE) {
            now += 20;
            return { ok: false, status: 401, body: { async cancel() {} } };
          }
          if (href === DEFAULT_TOKEN_ENDPOINT) {
            return new Promise((_, reject) => {
              options.signal.addEventListener(
                "abort",
                () => {
                  refreshAborted = true;
                  reject(options.signal.reason || new Error("aborted"));
                },
                { once: true },
              );
            });
          }
          throw new Error(`unexpected URL: ${href}`);
        },
      });


      assert.equal(refreshAborted, true);
      assert.equal(timers.at(-1), 50);
      assert.equal(res1.configured, true);
      assert.match(res1.error, /timed out/i);
      assert.equal(res1.cache_identity, "xai-user-legacy-B");
      assert.equal(fs.readFileSync(authPath, "utf8"), initialAuth);

      // Case 2: Legacy refresh completes near the deadline and subsequent billing
      // inherits only the remaining budget instead of resetting to 15s.
      let billingAborted = false;
      timers.length = 0;
      const res2 = await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome },
        timeoutMs: 80,
        nowMs: Date.parse("2026-12-09T03:00:00Z"),
        fetchImpl: async (url, options) => {
          const href = String(url);
          if (href === CURSOR_XAI_EXCHANGE) {
            now += 20;
            return { ok: false, status: 401, body: { async cancel() {} } };
          }
          if (href === DEFAULT_TOKEN_ENDPOINT) {
            now += 20;
            return {
              ok: true,
              status: 200,
              async json() {
                return { access_token: legacyToken, expires_in: 3600 };
              },
            };
          }
          if (isGrokBillingEndpoint(href)) {
            return new Promise((_, reject) => {
              options.signal.addEventListener(
                "abort",
                () => {
                  billingAborted = true;
                  reject(options.signal.reason || new Error("aborted"));
                },
                { once: true },
              );
            });
          }
          throw new Error(`unexpected URL: ${href}`);
        },
      });


      assert.equal(billingAborted, true);
      assert.equal(timers.at(-1), 40);
      t.mock.restoreAll();
      assert.equal(res2.configured, true);
      assert.match(res2.error, /timed out/i);
      assert.equal(res2.cache_identity, "xai-user-legacy-B");

      // Case 3: resolveGrokAccessToken forwards timeoutMs directly to refreshGrokTokens.
      fs.writeFileSync(authPath, initialAuth, "utf8");
      await assert.rejects(
        resolveGrokAccessToken({
          home: tmp,
          env: { GROK_HOME: grokHome },
          kind: "xai_oidc",
          nowMs: Date.parse("2026-12-09T03:00:00Z"),
          timeoutMs: 25,
          fetchImpl: (_url, options) =>
            new Promise((_, reject) => {
              options.signal.addEventListener("abort", () => reject(options.signal.reason), {
                once: true,
              });
            }),
        }),
        (err) => err && err.code === "GROK_REFRESH_TIMEOUT",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("caches the minted xAI exchange token in memory to avoid 429s and self-heals on 401", async () => {
    resetGrokExchangeCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-exchange-cache-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      const nowMs = Date.parse("2026-12-22T12:00:00Z");
      const cursorJwt = encodeJwt({ sub: "user_exchange_cache", exp: Math.floor(nowMs / 1000) + 3600 });
      const authPath = path.join(grokHome, "auth.json");
      const initialAuth = JSON.stringify({
        "cursor::session": { key: cursorJwt, oidc_issuer: "https://cursor.com" },
      });
      fs.writeFileSync(authPath, initialAuth, "utf8");

      let exchangeCalls = 0;
      let billingCalls = 0;
      let rejectFirstToken = false;
      const mockFetch = async (url, init = {}) => {
        const href = String(url);
        if (href === CURSOR_XAI_EXCHANGE) {
          exchangeCalls += 1;
          return {
            ok: true,
            status: 200,
            async json() {
              return { outcome: "token", accessToken: `minted-xai-${exchangeCalls}`, expiresInSeconds: 21600 };
            },
          };
        }
        if (isGrokBillingEndpoint(href)) {
          billingCalls += 1;
          const authHeader = init.headers?.Authorization || init.headers?.authorization || "";
          if (rejectFirstToken && authHeader === "Bearer minted-xai-1") {
            return { ok: false, status: 401, body: { async cancel() {} } };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                config: {
                  currentPeriod: {
                    type: "USAGE_PERIOD_TYPE_WEEKLY",
                    start: "2026-12-16T00:00:00Z",
                    end: "2026-12-23T00:00:00Z",
                  },
                  creditUsagePercent: 44,
                  productUsage: [{ product: "GrokBuild", usagePercent: 26 }, { product: "GrokBot", usagePercent: 18 }],
                },
              };
            },
          };
        }
        return { ok: false, status: 500, body: { async cancel() {} } };
      };

      const first = await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs, useExchangeCache: true });
      const second = await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs: nowMs + 60_000, useExchangeCache: true });
      assert.equal(first.primary_window.used_percent, 44);
      assert.equal(second.primary_window.used_percent, 44);
      assert.equal(exchangeCalls, 1, "second poll must reuse the in-memory minted xAI token");
      assert.equal(billingCalls, 2);
      assert.equal(fs.readFileSync(authPath, "utf8"), initialAuth, "cache must never write to auth.json");

      // Early revocation of minted-xai-1 evicts cache and re-exchanges once.
      rejectFirstToken = true;
      const third = await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs: nowMs + 120_000, useExchangeCache: true });
      assert.equal(third.primary_window.used_percent, 44);
      assert.equal(exchangeCalls, 2, "401 on cached minted token must trigger one fresh exchange");
      assert.equal(billingCalls, 4);
    } finally {
      resetGrokExchangeCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("caps exchange cache TTL by skew and minted JWT exp, partitions by rpcRoot/token, and evicts LRU", async () => {
    resetGrokExchangeCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-exchange-expiry-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      const nowMs = Date.parse("2026-12-22T12:00:00Z");
      const authPath = path.join(grokHome, "auth.json");
      const writeCursorToken = (sub) => {
        const jwt = encodeJwt({ sub, exp: Math.floor(nowMs / 1000) + 7200 });
        fs.writeFileSync(
          authPath,
          JSON.stringify({ "cursor::session": { key: jwt, oidc_issuer: "https://cursor.com" } }),
          "utf8",
        );
      };

      let exchangeCalls = 0;
      const exchangeHosts = [];
      const mockFetch = async (url) => {
        const href = String(url);
        if (href.endsWith("/auth/grok-build-xai-token")) {
          exchangeCalls += 1;
          exchangeHosts.push(new URL(href).origin);
          // Server reports 3600s, but minted JWT exp is only 300s out from call 1;
          // subsequent exchanges mint a longer-lived JWT so cached entries stay live.
          const expOffset = exchangeCalls === 1 ? 300 : 3600;
          const mintedJwt = encodeJwt({ sub: `xai-${exchangeCalls}`, exp: Math.floor(nowMs / 1000) + expOffset });
          return {
            ok: true,
            status: 200,
            async json() {
              return { outcome: "token", accessToken: mintedJwt, expiresInSeconds: 3600 };
            },
          };
        }
        if (isGrokBillingEndpoint(href)) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                config: {
                  currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-12-16T00:00:00Z", end: "2026-12-23T00:00:00Z" },
                  creditUsagePercent: 12,
                },
              };
            },
          };
        }
        return { ok: false, status: 500, body: { async cancel() {} } };
      };

      writeCursorToken("acct-1");
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs, useExchangeCache: true });
      // Within JWT exp - skew (300s - 60s = 240s): cache hit.
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs: nowMs + 180_000, useExchangeCache: true });
      assert.equal(exchangeCalls, 1);
      // At JWT exp - skew (240s): expired, must re-exchange (now caches a live 3600s token on default root).
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs: nowMs + 240_000, useExchangeCache: true });
      assert.equal(exchangeCalls, 2);

      // Different rpcRoot via TOKENTRACKER_GROK_CURSOR_API_BASE_URL must not share the live default-root entry.
      await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome, TOKENTRACKER_GROK_CURSOR_API_BASE_URL: "https://alt.cursor.sh" },
        fetchImpl: mockFetch,
        nowMs: nowMs + 250_000,
        useExchangeCache: true,
      });
      assert.equal(exchangeCalls, 3);
      assert.equal(exchangeHosts.at(-1), "https://alt.cursor.sh");
      // Both roots reuse their own cached tokens independently.
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs: nowMs + 260_000, useExchangeCache: true });
      await fetchGrokLimits({
        home: tmp,
        env: { GROK_HOME: grokHome, TOKENTRACKER_GROK_CURSOR_API_BASE_URL: "https://alt.cursor.sh" },
        fetchImpl: mockFetch,
        nowMs: nowMs + 260_000,
        useExchangeCache: true,
      });
      assert.equal(exchangeCalls, 3, "both rpc roots must hit their independent cache entries");

      // Fill cache past MAX_EXCHANGE_CACHE_ENTRIES (8): default-root acct-1 must be evicted as oldest.
      for (let i = 2; i <= 9; i += 1) {
        writeCursorToken(`acct-${i}`);
        await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs: nowMs + 260_000, useExchangeCache: true });
      }
      assert.equal(exchangeCalls, 11);
      writeCursorToken("acct-1");
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs: nowMs + 260_000, useExchangeCache: true });
      assert.equal(exchangeCalls, 12, "oldest entry should have been evicted once cache exceeded max size");
    } finally {
      resetGrokExchangeCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("guards in-flight resets by generation, reuses newer overlapping tokens, and evicts rejected retry tokens", async () => {
    const { resetUsageLimitsCache } = require("../src/lib/usage-limits");
    resetGrokExchangeCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-exchange-concurrency-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      const nowMs = Date.parse("2026-12-22T12:00:00Z");
      const cursorJwt = encodeJwt({ sub: "user_conc", exp: Math.floor(nowMs / 1000) + 3600 });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({ "cursor::session": { key: cursorJwt, oidc_issuer: "https://cursor.com" } }),
        "utf8",
      );

      // 1) In-flight exchange during invalidateInFlight reset must not repopulate cache.
      let releaseFirstExchange;
      let exchangeCalls = 0;
      const genFetch = async (url) => {
        const href = String(url);
        if (href === CURSOR_XAI_EXCHANGE) {
          exchangeCalls += 1;
          const n = exchangeCalls;
          if (n === 1) await new Promise((resolve) => { releaseFirstExchange = resolve; });
          return { ok: true, status: 200, async json() { return { outcome: "token", accessToken: `gen-tok-${n}`, expiresInSeconds: 3600 }; } };
        }
        if (isGrokBillingEndpoint(href)) {
          return {
            ok: true,
            status: 200,
            async json() {
              return { config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-12-16T00:00:00Z", end: "2026-12-23T00:00:00Z" }, creditUsagePercent: 10 } };
            },
          };
        }
        return { ok: false, status: 500, body: { async cancel() {} } };
      };
      const firstInFlight = fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: genFetch, nowMs, useExchangeCache: true });
      // Wait a microtask so exchange #1 is in flight, then invalidate before it resolves.
      await new Promise((resolve) => setImmediate(resolve));
      resetUsageLimitsCache({ invalidateInFlight: true });
      releaseFirstExchange();
      await firstInFlight;
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: genFetch, nowMs: nowMs + 5000, useExchangeCache: true });
      assert.equal(exchangeCalls, 2, "stale in-flight exchange must not repopulate cache after invalidateInFlight reset");

      // 2) Overlapping poll that already rotated cache to token B must be preserved and reused when poll 1's token A gets 401.
      resetGrokExchangeCache();
      let overlapExchanges = 0;
      let releasePoll1Billing;
      const seenAuthByBilling = [];
      const overlapFetch = async (url, init = {}) => {
        const href = String(url);
        if (href === CURSOR_XAI_EXCHANGE) {
          overlapExchanges += 1;
          const tok = overlapExchanges === 1 ? "token-A" : "token-B";
          return { ok: true, status: 200, async json() { return { outcome: "token", accessToken: tok, expiresInSeconds: 3600 }; } };
        }
        if (isGrokBillingEndpoint(href)) {
          const auth = init.headers?.Authorization || init.headers?.authorization || "";
          seenAuthByBilling.push(auth);
          if (auth === "Bearer token-A" && seenAuthByBilling.length === 2) {
            await new Promise((resolve) => { releasePoll1Billing = resolve; });
            return { ok: false, status: 401, body: { async cancel() {} } };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return { config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-12-16T00:00:00Z", end: "2026-12-23T00:00:00Z" }, creditUsagePercent: 20 } };
            },
          };
        }
        return { ok: false, status: 500, body: { async cancel() {} } };
      };
      // Prime token-A in cache.
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: overlapFetch, nowMs, useExchangeCache: true });
      // Start poll 1 using cached token-A (pauses before returning 401).
      const poll1 = fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: overlapFetch, nowMs: nowMs + 1000, useExchangeCache: true });
      await new Promise((resolve) => setImmediate(resolve));
      // Reset and let poll 2 mint and cache token-B.
      resetGrokExchangeCache();
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: overlapFetch, nowMs: nowMs + 2000, useExchangeCache: true });
      assert.equal(overlapExchanges, 2);
      // Release poll 1's 401 on token-A -> must NOT evict token-B and must reuse token-B without a 3rd exchange.
      releasePoll1Billing();
      const poll1Res = await poll1;
      assert.equal(poll1Res.primary_window.used_percent, 20);
      assert.equal(overlapExchanges, 2, "poll 1 must reuse newer cached token-B instead of re-exchanging");
      // Follow-up poll still hits cached token-B.
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: overlapFetch, nowMs: nowMs + 3000, useExchangeCache: true });
      assert.equal(overlapExchanges, 2, "token-B must stay cached");

      // 3) Retry billing 401 evicts rejected retry token B, whereas 500 keeps it cached.
      resetGrokExchangeCache();
      let evictExchanges = 0;
      let billingAttempt = 0;
      const evictFetch = async (url, init = {}) => {
        const href = String(url);
        if (href === CURSOR_XAI_EXCHANGE) {
          evictExchanges += 1;
          return { ok: true, status: 200, async json() { return { outcome: "token", accessToken: `tok-${evictExchanges}`, expiresInSeconds: 3600 }; } };
        }
        if (isGrokBillingEndpoint(href)) {
          billingAttempt += 1;
          const auth = init.headers?.Authorization || init.headers?.authorization || "";
          if (auth === "Bearer tok-1" && billingAttempt >= 2) return { ok: false, status: 401, body: { async cancel() {} } };
          if (auth === "Bearer tok-2") return { ok: false, status: 401, body: { async cancel() {} } };
          if (auth === "Bearer tok-3" && billingAttempt === 4) return { ok: false, status: 500, body: { async cancel() {} } };
          return {
            ok: true,
            status: 200,
            async json() {
              return { config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-12-16T00:00:00Z", end: "2026-12-23T00:00:00Z" }, creditUsagePercent: 30 } };
            },
          };
        }
        if (href.includes("GetCurrentPeriodUsage")) {
          return { ok: true, status: 200, async json() { return { billingCycleStart: String(nowMs), billingCycleEnd: String(nowMs + 7 * 86400_000), planUsage: { totalPercentUsed: 30 }, enabled: true }; } };
        }
        return { ok: false, status: 500, body: { async cancel() {} } };
      };
      // Prime tok-1 (billingAttempt=1 -> 200).
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: evictFetch, nowMs, useExchangeCache: true });
      // Poll 2: cached tok-1 -> 401 -> re-exchange tok-2 -> billing 401 (must evict tok-2!) -> fallback DashboardService.
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: evictFetch, nowMs: nowMs + 1000, useExchangeCache: true });
      assert.equal(evictExchanges, 2);
      // Poll 3: because tok-2 was evicted on retry 401, must immediately exchange tok-3 (not replay tok-2); tok-3 gets 500 -> stays cached.
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: evictFetch, nowMs: nowMs + 2000, useExchangeCache: true });
      assert.equal(evictExchanges, 3);
      // Poll 4: tok-3 stayed cached after 500 -> no 4th exchange!
      const poll4 = await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: evictFetch, nowMs: nowMs + 3000, useExchangeCache: true });
      assert.equal(poll4.primary_window.used_percent, 30);
      assert.equal(evictExchanges, 3, "non-auth 500 must keep tok-3 cached");
    } finally {
      resetGrokExchangeCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails fast on retry exchange 401 and keeps exchange cache across ordinary usage-limits refresh", async () => {
    const { resetUsageLimitsCache } = require("../src/lib/usage-limits");
    resetGrokExchangeCache();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tt-grok-exchange-reauth-"));
    try {
      const grokHome = path.join(tmp, ".grok");
      fs.mkdirSync(grokHome, { recursive: true });
      const nowMs = Date.parse("2026-12-22T12:00:00Z");
      const cursorJwt = encodeJwt({ sub: "user_reauth_cache", exp: Math.floor(nowMs / 1000) + 3600 });
      fs.writeFileSync(
        path.join(grokHome, "auth.json"),
        JSON.stringify({ "cursor::session": { key: cursorJwt, oidc_issuer: "https://cursor.com" } }),
        "utf8",
      );

      let exchangeCalls = 0;
      let dashboardCalls = 0;
      let revokeAll = false;
      const mockFetch = async (url) => {
        const href = String(url);
        if (href === CURSOR_XAI_EXCHANGE) {
          exchangeCalls += 1;
          if (revokeAll) return { ok: false, status: 401, body: { async cancel() {} } };
          return {
            ok: true,
            status: 200,
            async json() {
              return { outcome: "token", accessToken: `minted-${exchangeCalls}`, expiresInSeconds: 21600 };
            },
          };
        }
        if (isGrokBillingEndpoint(href)) {
          if (revokeAll) return { ok: false, status: 401, body: { async cancel() {} } };
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                config: {
                  currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-12-16T00:00:00Z", end: "2026-12-23T00:00:00Z" },
                  creditUsagePercent: 25,
                },
              };
            },
          };
        }
        if (href.includes("DashboardService")) {
          dashboardCalls += 1;
          return { ok: false, status: 401, body: { async cancel() {} } };
        }
        return { ok: false, status: 500, body: { async cancel() {} } };
      };

      // Prime cache, then verify ordinary resetUsageLimitsCache() keeps the minted token.
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs, useExchangeCache: true });
      resetUsageLimitsCache();
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs: nowMs + 10_000, useExchangeCache: true });
      assert.equal(exchangeCalls, 1, "ordinary refresh reset must keep valid minted xAI token");

      // invalidateInFlight: true (credential reset) must clear the minted token.
      resetUsageLimitsCache({ invalidateInFlight: true });
      await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs: nowMs + 20_000, useExchangeCache: true });
      assert.equal(exchangeCalls, 2, "invalidateInFlight reset must clear minted xAI token");

      // Cached token 401 -> retry exchange also 401 -> fail fast with auth_error, no DashboardService fallback.
      revokeAll = true;
      const reauth = await fetchGrokLimits({ home: tmp, env: { GROK_HOME: grokHome }, fetchImpl: mockFetch, nowMs: nowMs + 30_000, useExchangeCache: true });
      assert.equal(reauth.auth_error, true);
      assert.equal(exchangeCalls, 3);
      assert.equal(dashboardCalls, 0, "retry exchange 401 must not waste a DashboardService fallback call");
    } finally {
      resetGrokExchangeCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
