"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  decodeXmlEntities,
  evaluateResetRadarEvents,
  fetchPublicResetRadarFeed,
  getLocalResetRadar,
  parseClaudeResetsRss,
  parseTimeMs,
  resetRadarMemoryCache,
  sanitizeHttpUrl,
} = require("../src/lib/reset-radar");
const { createLocalApiHandler } = require("../src/lib/local-api");

describe("Reset Radar two-stage local verification", () => {
  const baseAnnouncement = {
    id: "reset-beacon:codex-1",
    provider: "codex",
    kind: "global_reset",
    scope: "weekly",
    title: "Codex Quota Reset",
    summary: "Weekly usage limits are being reset globally.",
    source_id: "reset-beacon",
    source_handle: "@thsottiaux",
    source_url: "https://x.com/thsottiaux/status/1",
    announced_at: "2026-12-28T16:00:00Z",
    effective_at: "2026-12-28T17:00:00Z",
    expires_at: "2026-12-30T17:00:00Z",
  };

  it("holds in announced -> rolling_out -> confirmed and never falsely confirms at effective_at", () => {
    const beforeLimits = {
      codex: {
        configured: true,
        error: null,
        secondary_window: { used_percent: 82, reset_at: "2027-01-02T00:00:00Z" },
      },
    };

    const r1 = evaluateResetRadarEvents({
      announcements: [baseAnnouncement],
      currentLimits: beforeLimits,
      state: { tracked: {} },
      nowMs: Date.parse("2026-12-28T16:30:00Z"),
    });
    assert.equal(r1.events[0].stage, "announced");
    assert.equal(r1.events[0].verified_at, null);
    assert.equal(r1.events[0].newly_confirmed, false);

    const r2 = evaluateResetRadarEvents({
      announcements: [baseAnnouncement],
      currentLimits: beforeLimits,
      state: r1.state,
      nowMs: Date.parse("2026-12-28T17:05:00Z"),
    });
    assert.equal(r2.events[0].stage, "rolling_out");
    assert.equal(r2.events[0].verified_at, null);
    assert.equal(r2.events[0].verification_reason, "awaiting_local_change");

    const afterLimits = {
      codex: {
        configured: true,
        error: null,
        secondary_window: { used_percent: 0, reset_at: "2027-01-04T17:10:00Z" },
      },
    };
    const r3 = evaluateResetRadarEvents({
      announcements: [baseAnnouncement],
      currentLimits: afterLimits,
      state: r2.state,
      nowMs: Date.parse("2026-12-28T17:12:00Z"),
    });
    assert.equal(r3.events[0].stage, "confirmed");
    assert.equal(r3.events[0].verification_reason, "quota_recovered");
    assert.equal(r3.events[0].newly_confirmed, true);
    assert.ok(r3.events[0].verified_at);

    const r4 = evaluateResetRadarEvents({
      announcements: [baseAnnouncement],
      currentLimits: afterLimits,
      state: r3.state,
      nowMs: Date.parse("2026-12-28T17:20:00Z"),
    });
    assert.equal(r4.events[0].stage, "confirmed");
    assert.equal(r4.events[0].newly_confirmed, false);
  });

  it("verifies Codex banked reset credit arrival strictly by count/id increase", () => {
    const codexAnnouncement = {
      ...baseAnnouncement,
      id: "reset-beacon:42",
      provider: "codex",
      kind: "banked_reset_credit",
      scope: "banked_credit",
      effective_at: "2026-12-28T17:00:00Z",
    };

    const initial = {
      codex: {
        configured: true,
        error: null,
        reset_credits: { available_count: 1, credits: [{ id: "crd_old", expires_at: "2027-01-01T00:00:00Z" }] },
      },
    };

    const s1 = evaluateResetRadarEvents({
      announcements: [codexAnnouncement],
      currentLimits: initial,
      state: { tracked: {} },
      nowMs: Date.parse("2026-12-28T17:01:00Z"),
    });
    assert.equal(s1.events[0].stage, "rolling_out");

    const arrived = {
      codex: {
        configured: true,
        error: null,
        reset_credits: {
          available_count: 2,
          credits: [
            { id: "crd_old", expires_at: "2027-01-01T00:00:00Z" },
            { id: "crd_new", expires_at: "2027-01-10T00:00:00Z" },
          ],
        },
      },
    };
    const s2 = evaluateResetRadarEvents({
      announcements: [codexAnnouncement],
      currentLimits: arrived,
      state: s1.state,
      nowMs: Date.parse("2026-12-28T17:15:00Z"),
    });
    assert.equal(s2.events[0].stage, "confirmed");
    assert.equal(s2.events[0].verification_reason, "credit_added");
    assert.equal(s2.events[0].newly_confirmed, true);
  });

  it("falls back directly to Reset Beacon APIs when edge endpoint returns 404", async () => {
    resetRadarMemoryCache();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-radar-direct-"));
    try {
      const fetchMock = async (url) => {
        const s = String(url);
        if (s.includes("tokentracker-reset-radar")) {
          return { ok: false, status: 404, json: async () => ({ error: "Not found" }) };
        }
        if (s.endsWith("/api/alerts")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              items: [
                {
                  id: "evt-1",
                  eventId: "codex-live-1",
                  postId: "2137000",
                  classificationQuote: "Shipping a Codex reset by 4pm PST.",
                  targetAt: "2026-12-29T00:00:00.000Z",
                  title: "A Codex reset is announced",
                  sourceUrl: "https://x.com/thsottiaux/status/2137000",
                  sourcePublishedAt: "2026-12-28T23:00:00.000Z",
                  withdrawn: false,
                },
              ],
            }),
          };
        }
        if (s.endsWith("/api/history")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              items: [
                {
                  id: "1999",
                  date: "2026-12-25",
                  announcedAt: "2026-12-25T20:00:00.000Z",
                  status: "recorded",
                  operativeSentence: "Holiday Codex reset is live.",
                  sources: [{ url: "https://x.com/thsottiaux/status/1999" }],
                },
              ],
            }),
          };
        }
        if (s.endsWith("/rss.xml")) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              `<rss><channel><item><title>Claude Code banked reset</title><link>https://x.com/ClaudeDevs/status/2135099</link><pubDate>Mon, 21 Dec 2026 19:45:12 GMT</pubDate><category>Banked reset</category><description>Banked reset granted.</description></item></channel></rss>`,
          };
        }
        if (s.endsWith("/api/v1/resets")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              count: 1,
              resets: [
                {
                  id: "x-2137657618319728735",
                  tweetId: "2137657618319728735",
                  timestamp: "2026-12-28T21:11:06.000Z",
                  type: "regular",
                  authorHandle: "@_mohansolo",
                  models: ["Gemini", "Neon", "Helium"],
                  url: "https://x.com/_mohansolo/status/2137657618319728735",
                  quoteText: "Resetting Gemini quota again for all Antigravity users!",
                },
              ],
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };

      const result = await getLocalResetRadar({
        trackerDir: tmpDir,
        currentLimits: null,
        forceRefresh: true,
        fetchImpl: fetchMock,
        nowMs: Date.parse("2026-12-28T23:30:00Z"),
      });
      assert.equal(result.upstream_ok, true);
      assert.equal(result.source_mode, "direct");
      assert.equal(result.healthy_sources, 3);
      assert.equal(result.total_sources, 3);
      assert.equal(result.events.length, 2);
      assert.equal(result.events[0].provider, "codex");
      assert.equal(result.events[0].stage, "announced");
      assert.equal(result.events[1].provider, "antigravity");
      assert.equal(result.events[1].scope, "gemini_pool");
      assert.equal(result.events[1].source_handle, "@_mohansolo");
      assert.equal(result.history.length, 3);
      assert.equal(result.history[0].provider, "antigravity");
      assert.equal(result.history[1].provider, "codex");
      assert.equal(result.history[1].status, "recorded");
      assert.equal(result.history[2].provider, "claude");
      assert.equal(result.history[2].source_handle, "@ClaudeDevs");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("backs off 404 worker endpoint and serves disk cache immediately on cold restart", async () => {
    resetRadarMemoryCache();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-radar-cache-"));
    try {
      let workerCalls = 0;
      const fetchMock = async (url) => {
        const s = String(url);
        if (s.includes("tokentracker-reset-radar")) {
          workerCalls += 1;
          return { ok: false, status: 404, json: async () => ({ error: "Not found" }) };
        }
        if (s.endsWith("/api/alerts")) {
          return { ok: true, status: 200, json: async () => ({ items: [] }) };
        }
        if (s.endsWith("/api/history")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              items: [
                {
                  id: "2001",
                  date: "2026-12-28",
                  announcedAt: "2026-12-28T20:00:00.000Z",
                  status: "completed",
                  operativeSentence: "Reset complete.",
                  sources: [{ url: "https://x.com/thsottiaux/status/2001" }],
                },
              ],
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };

      const t0 = Date.parse("2026-12-28T23:30:00Z");
      const first = await getLocalResetRadar({
        trackerDir: tmpDir,
        currentLimits: null,
        forceRefresh: true,
        fetchImpl: fetchMock,
        nowMs: t0,
      });
      assert.equal(first.source_mode, "direct");
      assert.equal(workerCalls, 1);

      // Force refresh within backoff window skips the 404 worker completely.
      await getLocalResetRadar({
        trackerDir: tmpDir,
        currentLimits: null,
        forceRefresh: true,
        fetchImpl: fetchMock,
        nowMs: t0 + 10_000,
      });
      assert.equal(workerCalls, 1);

      // Simulate cold process restart: memory cache empty, disk cache returns immediately with 0 network calls.
      resetRadarMemoryCache();
      let networkCallsAfterRestart = 0;
      const fromDisk = await getLocalResetRadar({
        trackerDir: tmpDir,
        currentLimits: null,
        forceRefresh: false,
        fetchImpl: async () => {
          networkCallsAfterRestart += 1;
          throw new Error("should not hit network when disk cache is fresh");
        },
        nowMs: t0 + 60_000,
      });
      assert.equal(networkCallsAfterRestart, 0);
      assert.equal(fromDisk.history.length, 1);
      assert.equal(fromDisk.history[0].id, "codex:2001");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists local state and degrades cleanly if all upstreams are unreachable", async () => {
    resetRadarMemoryCache();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-radar-test-"));
    try {
      const result = await getLocalResetRadar({
        trackerDir: tmpDir,
        currentLimits: null,
        forceRefresh: true,
        fetchImpl: async () => {
          throw new Error("offline");
        },
        nowMs: Date.parse("2026-12-28T18:00:00Z"),
      });
      assert.equal(result.upstream_ok, false);
      assert.equal(result.source_mode, "offline");
      assert.equal(result.healthy_sources, 0);
      assert.equal(result.total_sources, 3);
      assert.deepEqual(result.events, []);
      assert.deepEqual(result.history, []);
      assert.equal(result.read_only_credit_guard, true);
      assert.equal(result.local_verification_enabled, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies Antigravity gemini_pool resets against local Antigravity Gemini windows", () => {
    const announcement = {
      id: "antigravity-resets:x-2137657618319728735",
      provider: "antigravity",
      kind: "global_reset",
      scope: "gemini_pool",
      title: "Antigravity Quota Reset (Gemini, Neon, Helium)",
      summary: "Resetting Gemini quota again for all Antigravity users!",
      source_id: "antigravity-resets",
      source_handle: "@_mohansolo",
      source_url: "https://x.com/_mohansolo/status/2137657618319728735",
      announced_at: "2026-12-28T21:11:06.000Z",
      effective_at: "2026-12-28T21:11:06.000Z",
      expires_at: "2026-12-30T21:11:06.000Z",
    };
    const before = {
      antigravity: {
        configured: true,
        tertiary_window: { used_percent: 82, reset_at: "2027-01-03T00:00:00Z" },
        quaternary_window: { used_percent: 45, reset_at: "2026-12-29T01:00:00Z" },
      },
    };
    const s1 = evaluateResetRadarEvents({
      announcements: [announcement],
      currentLimits: before,
      state: { tracked: {} },
      nowMs: Date.parse("2026-12-28T21:12:00Z"),
    });
    assert.equal(s1.events[0].stage, "rolling_out");
    assert.equal(s1.events[0].local_account_detected, true);

    const after = {
      antigravity: {
        configured: true,
        tertiary_window: { used_percent: 0, reset_at: "2027-01-03T00:00:00Z" },
        quaternary_window: { used_percent: 0, reset_at: "2026-12-29T01:00:00Z" },
      },
    };
    const s2 = evaluateResetRadarEvents({
      announcements: [announcement],
      currentLimits: after,
      state: s1.state,
      nowMs: Date.parse("2026-12-28T21:20:00Z"),
    });
    assert.equal(s2.events[0].stage, "confirmed");
    assert.equal(s2.events[0].verification_reason, "quota_recovered");
    assert.equal(s2.events[0].newly_confirmed, true);
  });

  it("converts Codex Unix-second reset_at to milliseconds so 5h resetAdvanced confirms", () => {
    const codex5hAnnouncement = {
      ...baseAnnouncement,
      id: "reset-beacon:codex-5h-unix",
      scope: "5h",
      effective_at: "2026-12-28T17:00:00Z",
    };

    const tBaselineSec = Math.floor(Date.parse("2026-12-28T20:00:00Z") / 1000);
    const tAdvancedSec = Math.floor(Date.parse("2026-12-28T22:10:00Z") / 1000);
    assert.equal(parseTimeMs(tBaselineSec), tBaselineSec * 1000);
    assert.equal(parseTimeMs(0), null);
    assert.equal(parseTimeMs(-5), null);

    const r1 = evaluateResetRadarEvents({
      announcements: [codex5hAnnouncement],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          primary_window: { used_percent: 4, reset_at: tBaselineSec },
        },
      },
      state: { tracked: {} },
      nowMs: Date.parse("2026-12-28T17:01:00Z"),
    });
    assert.equal(r1.events[0].stage, "rolling_out");
    assert.equal(r1.state.tracked[codex5hAnnouncement.id].baselineWindows["codex.primary"].resetAtMs, tBaselineSec * 1000);

    // Drop is only 4% (<5%), so confirmation relies strictly on Unix-second resetAdvanced.
    const r2 = evaluateResetRadarEvents({
      announcements: [codex5hAnnouncement],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          primary_window: { used_percent: 0, reset_at: tAdvancedSec },
        },
      },
      state: r1.state,
      nowMs: Date.parse("2026-12-28T17:10:00Z"),
    });
    assert.equal(r2.events[0].stage, "confirmed");
    assert.equal(r2.events[0].verification_reason, "quota_recovered");
    assert.equal(r2.events[0].newly_confirmed, true);
  });

  it("isolates non-Codex banked_reset_credit from Codex reset_credits", () => {
    const claudeBanked = {
      ...baseAnnouncement,
      id: "claude-resets:banked-1",
      provider: "claude",
      kind: "banked_reset_credit",
      scope: "banked_credit",
      effective_at: "2026-12-28T17:00:00Z",
    };

    const s1 = evaluateResetRadarEvents({
      announcements: [claudeBanked],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          reset_credits: { available_count: 1, credits: [{ id: "crd_1" }] },
        },
      },
      state: { tracked: {} },
      nowMs: Date.parse("2026-12-28T17:01:00Z"),
    });
    assert.equal(s1.events[0].local_account_detected, false);
    assert.equal(s1.events[0].stage, "rolling_out");
    assert.equal(s1.state.tracked[claudeBanked.id].baselineCreditCount, null);
    assert.deepEqual(s1.state.tracked[claudeBanked.id].baselineCreditIds, []);

    const s2 = evaluateResetRadarEvents({
      announcements: [claudeBanked],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          reset_credits: { available_count: 3, credits: [{ id: "crd_1" }, { id: "crd_2" }, { id: "crd_3" }] },
        },
      },
      state: s1.state,
      nowMs: Date.parse("2026-12-28T17:10:00Z"),
    });
    assert.equal(s2.events[0].local_account_detected, false);
    assert.equal(s2.events[0].stage, "rolling_out");
    assert.equal(s2.events[0].newly_confirmed, false);
  });

  it("does not falsely confirm on natural window rollover and still detects real reset in next cycle", () => {
    const codex5h = {
      ...baseAnnouncement,
      id: "reset-beacon:codex-natural-rollover",
      scope: "5h",
      effective_at: "2026-12-28T17:00:00Z",
    };

    const s1 = evaluateResetRadarEvents({
      announcements: [codex5h],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          primary_window: { used_percent: 80, reset_at: "2026-12-28T18:00:00Z" },
        },
      },
      state: { tracked: {} },
      nowMs: Date.parse("2026-12-28T17:05:00Z"),
    });
    assert.equal(s1.events[0].stage, "rolling_out");

    // At 18:00:30 the 5h window naturally rolled over to 0% with reset_at 23:00:00Z.
    const s2 = evaluateResetRadarEvents({
      announcements: [codex5h],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          primary_window: { used_percent: 0, reset_at: "2026-12-28T23:00:00Z" },
        },
      },
      state: s1.state,
      nowMs: Date.parse("2026-12-28T18:00:30Z"),
    });
    assert.equal(s2.events[0].stage, "rolling_out");
    assert.equal(s2.events[0].newly_confirmed, false);
    assert.equal(
      s2.state.tracked[codex5h.id].baselineWindows["codex.primary"].resetAtMs,
      Date.parse("2026-12-28T23:00:00Z"),
    );

    // Within the new cycle, usage rises to 60% then drops to 0% early at 19:30 -> real official reset!
    const s3 = evaluateResetRadarEvents({
      announcements: [codex5h],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          primary_window: { used_percent: 60, reset_at: "2026-12-28T23:00:00Z" },
        },
      },
      state: s2.state,
      nowMs: Date.parse("2026-12-28T19:00:00Z"),
    });
    assert.equal(s3.events[0].stage, "rolling_out");
    assert.equal(s3.state.tracked[codex5h.id].baselineWindows["codex.primary"].usedPercent, 60);

    const s4 = evaluateResetRadarEvents({
      announcements: [codex5h],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          primary_window: { used_percent: 0, reset_at: "2026-12-29T00:30:00Z" },
        },
      },
      state: s3.state,
      nowMs: Date.parse("2026-12-28T19:30:00Z"),
    });
    assert.equal(s4.events[0].stage, "confirmed");
    assert.equal(s4.events[0].newly_confirmed, true);
  });

  it("raises high-water mark within same cycle to avoid missing drops from low initial baseline", () => {
    const announcement = {
      ...baseAnnouncement,
      id: "reset-beacon:high-water",
      scope: "weekly",
      effective_at: "2026-12-28T17:00:00Z",
    };

    const s1 = evaluateResetRadarEvents({
      announcements: [announcement],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          secondary_window: { used_percent: 2, reset_at: "2027-01-03T00:00:00Z" },
        },
      },
      state: { tracked: {} },
      nowMs: Date.parse("2026-12-28T17:01:00Z"),
    });
    assert.equal(s1.events[0].stage, "rolling_out");

    const s2 = evaluateResetRadarEvents({
      announcements: [announcement],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          secondary_window: { used_percent: 65, reset_at: "2027-01-03T00:00:00Z" },
        },
      },
      state: s1.state,
      nowMs: Date.parse("2026-12-28T18:00:00Z"),
    });
    assert.equal(s2.events[0].stage, "rolling_out");
    assert.equal(s2.state.tracked[announcement.id].baselineWindows["codex.secondary"].usedPercent, 65);

    // Drops from 65% to 0% without reset_at moving -> confirmed only because high-water mark was raised.
    const s3 = evaluateResetRadarEvents({
      announcements: [announcement],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          secondary_window: { used_percent: 0, reset_at: "2027-01-03T00:00:00Z" },
        },
      },
      state: s2.state,
      nowMs: Date.parse("2026-12-28T18:10:00Z"),
    });
    assert.equal(s3.events[0].stage, "confirmed");
    assert.equal(s3.events[0].verification_reason, "quota_recovered");
  });

  it("backfills Codex credit IDs without falsely confirming credit_added", () => {
    const announcement = {
      ...baseAnnouncement,
      id: "reset-beacon:credit-backfill",
      provider: "codex",
      kind: "banked_reset_credit",
      scope: "banked_credit",
      effective_at: "2026-12-28T17:00:00Z",
    };

    const s1 = evaluateResetRadarEvents({
      announcements: [announcement],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          reset_credits: { available_count: 1, credits: [] },
        },
      },
      state: { tracked: {} },
      nowMs: Date.parse("2026-12-28T17:01:00Z"),
    });
    assert.equal(s1.events[0].stage, "rolling_out");

    // Full credit list arrives with same count=1 -> should backfill IDs, NOT confirm.
    const s2 = evaluateResetRadarEvents({
      announcements: [announcement],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          reset_credits: { available_count: 1, credits: [{ id: "crd_existing" }] },
        },
      },
      state: s1.state,
      nowMs: Date.parse("2026-12-28T17:05:00Z"),
    });
    assert.equal(s2.events[0].stage, "rolling_out");
    assert.deepEqual(s2.state.tracked[announcement.id].baselineCreditIds, ["crd_existing"]);

    // Subsequent brand-new credit ID confirms arrival.
    const s3 = evaluateResetRadarEvents({
      announcements: [announcement],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          reset_credits: { available_count: 1, credits: [{ id: "crd_brand_new" }] },
        },
      },
      state: s2.state,
      nowMs: Date.parse("2026-12-28T17:10:00Z"),
    });
    assert.equal(s3.events[0].stage, "confirmed");
    assert.equal(s3.events[0].verification_reason, "credit_added");
  });

  it("never mutates input state objects in evaluateResetRadarEvents", () => {
    const frozenWin = Object.freeze({ usedPercent: 10, resetAtMs: Date.parse("2027-01-02T00:00:00Z") });
    const frozenRecord = Object.freeze({
      firstSeenAt: "2026-12-28T16:00:00.000Z",
      baselineWindows: Object.freeze({ "codex.secondary": frozenWin }),
      baselineCreditCount: null,
      baselineCreditIds: Object.freeze([]),
      confirmedAt: null,
      verificationReason: null,
    });
    const frozenState = Object.freeze({
      tracked: Object.freeze({ [baseAnnouncement.id]: frozenRecord }),
    });

    const out = evaluateResetRadarEvents({
      announcements: [baseAnnouncement],
      currentLimits: {
        codex: {
          configured: true,
          error: null,
          secondary_window: { used_percent: 0, reset_at: "2027-01-05T00:00:00Z" },
        },
      },
      state: frozenState,
      nowMs: Date.parse("2026-12-28T17:10:00Z"),
    });
    assert.equal(out.events[0].stage, "confirmed");
    assert.equal(frozenRecord.confirmedAt, null);
    assert.equal(frozenWin.usedPercent, 10);
  });

  it("sanitizes malicious URLs (userinfo, protocol-relative, javascript/data/file) locally and on worker payloads", async () => {
    assert.equal(sanitizeHttpUrl("javascript:alert(1)", "https://resetbeacon.com", null), null);
    assert.equal(sanitizeHttpUrl("data:text/html,<script>1</script>", "https://resetbeacon.com", null), null);
    assert.equal(sanitizeHttpUrl("file:///etc/passwd", "https://resetbeacon.com", null), null);
    assert.equal(sanitizeHttpUrl("@evil.com/phish", "https://resetbeacon.com", null), null);
    assert.equal(sanitizeHttpUrl("https://resetbeacon.com@evil.com/phish", "https://resetbeacon.com", null), null);
    assert.equal(sanitizeHttpUrl("//evil.com/phish", "https://resetbeacon.com", null), null);
    assert.equal(sanitizeHttpUrl("/\\evil.com/phish", "https://resetbeacon.com", null), null);
    assert.equal(
      sanitizeHttpUrl("/evidence/abc/", "https://resetbeacon.com", null),
      "https://resetbeacon.com/evidence/abc/",
    );
    assert.equal(
      sanitizeHttpUrl("https://x.com/thsottiaux/status/1", "https://resetbeacon.com", null),
      "https://x.com/thsottiaux/status/1",
    );

    resetRadarMemoryCache();
    const res = await fetchPublicResetRadarFeed({
      radarUrl: "https://api.tokentracker.cc/functions/tokentracker-reset-radar",
      forceRefresh: true,
      nowMs: Date.parse("2026-12-28T23:30:00Z"),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          healthy_sources: 1,
          total_sources: 1,
          upstream_ok: true,
          sources: [{ id: "reset-beacon", provider: "codex", ok: true, url: "javascript:alert(1)" }],
          events: [
            {
              id: "reset-beacon:xss-1",
              provider: "codex",
              kind: "global_reset",
              scope: "all",
              title: "Reset",
              summary: "Reset",
              source_url: "javascript:alert(1)",
              announced_at: "2026-12-28T23:00:00Z",
              effective_at: "2026-12-28T23:00:00Z",
              expires_at: "2026-12-30T23:00:00Z",
            },
          ],
          history: [
            {
              id: "codex:bad-ev",
              provider: "codex",
              source_url: "https://resetbeacon.com@evil.com/x",
              evidence_url: "@evil.com/phish",
            },
          ],
        }),
      }),
    });
    assert.equal(res.sources[0].url, "https://resetbeacon.com");
    assert.equal(res.events[0].source_url, "https://resetbeacon.com");
    assert.equal(res.history[0].source_url, "https://resetbeacon.com");
    assert.equal(res.history[0].evidence_url, null);
  });

  it("handles out-of-range XML codepoints safely, avoids double unescaping, and uses 48h TTL with collision-safe Claude IDs", () => {
    assert.equal(decodeXmlEntities("&amp;lt;script&amp;gt;"), "&lt;script&gt;");
    assert.equal(decodeXmlEntities("bad &#x99999999; and &#9999999999999; ok &#x41; &#66;"), "bad &#x99999999; and &#9999999999999; ok A B");

    const nowMs = Date.parse("2026-12-28T23:30:00Z");
    const rss = `<rss><channel>
      <item>
        <title>Reset A &#x99999999; &amp;lt;b&amp;gt;</title>
        <link>javascript:alert(1)</link>
        <pubDate>Mon, 28 Dec 2026 20:00:00 GMT</pubDate>
        <description>Fresh event A</description>
      </item>
      <item>
        <title>Reset B</title>
        <link>javascript:alert(2)</link>
        <pubDate>Mon, 28 Dec 2026 18:00:00 GMT</pubDate>
        <description>Fresh event B with same fallback URL</description>
      </item>
      <item>
        <title>Reset 50h old</title>
        <link>https://x.com/claudeai/status/50hours</link>
        <pubDate>Sat, 26 Dec 2026 21:00:00 GMT</pubDate>
        <description>Older than 48h should be history only</description>
      </item>
    </channel></rss>`;

    const parsed = parseClaudeResetsRss(rss, { nowMs });
    assert.equal(parsed.history.length, 3);
    assert.equal(parsed.events.length, 2);
    assert.notEqual(parsed.events[0].id, parsed.events[1].id);
    assert.notEqual(parsed.history[0].id, parsed.history[1].id);
    assert.equal(parsed.events[0].source_url, "https://claude-resets.com");
    assert.equal(parsed.history[0].source_url, "https://claude-resets.com");
  });

  it("falls back to direct public feeds when worker returns healthy_sources=0 and cancels non-2xx bodies", async () => {
    resetRadarMemoryCache();
    let cancelled = 0;
    const fetchMock = async (url) => {
      const s = String(url);
      if (s.includes("tokentracker-reset-radar")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            healthy_sources: 0,
            total_sources: 3,
            upstream_ok: false,
            sources: [],
            events: [],
            history: [],
          }),
        };
      }
      if (s.endsWith("/api/alerts")) {
        return {
          ok: false,
          status: 503,
          body: {
            cancel: async () => {
              cancelled += 1;
            },
          },
        };
      }
      if (s.endsWith("/api/history")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              {
                id: "9001",
                date: "2026-12-28",
                announcedAt: "2026-12-28T20:00:00Z",
                status: "completed",
                operativeSentence: "Recovered via direct fallback.",
                sources: [{ url: "https://x.com/thsottiaux/status/9001" }],
              },
            ],
          }),
        };
      }
      return {
        ok: false,
        status: 502,
        body: {
          cancel: async () => {
            cancelled += 1;
          },
        },
      };
    };

    const result = await fetchPublicResetRadarFeed({
      forceRefresh: true,
      fetchImpl: fetchMock,
      nowMs: Date.parse("2026-12-28T23:30:00Z"),
    });
    assert.equal(result.source_mode, "direct");
    assert.equal(result.healthy_sources, 1);
    assert.equal(result.history[0].id, "codex:9001");
    assert.equal(cancelled, 3);
  });

  it("prevents stale SWR fetch from overwriting newer forceRefresh result and deduplicates concurrent forceRefresh", async () => {
    resetRadarMemoryCache();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-radar-swr-"));
    try {
      const radarUrl = "https://api.tokentracker.cc/functions/tokentracker-reset-radar";
      const t0 = Date.parse("2026-12-28T20:00:00Z");
      fs.writeFileSync(
        path.join(tmpDir, "reset-radar-cache.json"),
        JSON.stringify({
          cacheVersion: 3,
          url: radarUrl,
          savedAtMs: t0 - 600_000,
          expiresAtMs: t0 - 1_000,
          data: {
            schema_version: 1,
            fetched_at: new Date(t0 - 600_000).toISOString(),
            refresh_interval_seconds: 300,
            healthy_sources: 1,
            total_sources: 3,
            sources: [{ id: "reset-beacon", provider: "codex", ok: true, url: "https://resetbeacon.com" }],
            events: [],
            history: [{ id: "codex:stale", provider: "codex", source_url: "https://resetbeacon.com", evidence_url: null }],
            upstream_ok: true,
            upstream_error: null,
            source_mode: "worker",
          },
        }),
      );

      let releaseSlowBg;
      const slowBgGate = new Promise((resolve) => {
        releaseSlowBg = resolve;
      });
      let forceCalls = 0;

      const fetchMock = async (url) => {
        const s = String(url);
        if (s.includes("refresh=1")) {
          forceCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return {
            ok: true,
            status: 200,
            json: async () => ({
              healthy_sources: 1,
              total_sources: 3,
              upstream_ok: true,
              sources: [{ id: "reset-beacon", provider: "codex", ok: true, url: "https://resetbeacon.com" }],
              events: [],
              history: [{ id: "codex:fresh-force", provider: "codex", source_url: "https://resetbeacon.com" }],
            }),
          };
        }
        await slowBgGate;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            healthy_sources: 1,
            total_sources: 3,
            upstream_ok: true,
            sources: [{ id: "reset-beacon", provider: "codex", ok: true, url: "https://resetbeacon.com" }],
            events: [],
            history: [{ id: "codex:slow-old", provider: "codex", source_url: "https://resetbeacon.com" }],
          }),
        };
      };

      // Trigger stale-while-revalidate background fetch (seq=1).
      const staleResp = await fetchPublicResetRadarFeed({
        radarUrl,
        trackerDir: tmpDir,
        forceRefresh: false,
        fetchImpl: fetchMock,
        nowMs: t0,
      });
      assert.equal(staleResp.stale, true);

      // Concurrent forceRefresh calls must deduplicate into one request (seq=2).
      const [f1, f2] = await Promise.all([
        fetchPublicResetRadarFeed({ radarUrl, trackerDir: tmpDir, forceRefresh: true, fetchImpl: fetchMock, nowMs: t0 + 10 }),
        fetchPublicResetRadarFeed({ radarUrl, trackerDir: tmpDir, forceRefresh: true, fetchImpl: fetchMock, nowMs: t0 + 10 }),
      ]);
      assert.equal(forceCalls, 1);
      assert.equal(f1.history[0].id, "codex:fresh-force");
      assert.equal(f2.history[0].id, "codex:fresh-force");

      // Now let slow seq=1 finish; it must NOT overwrite seq=2 cache.
      releaseSlowBg();
      await new Promise((r) => setTimeout(r, 20));

      const afterSlow = await fetchPublicResetRadarFeed({
        radarUrl,
        trackerDir: tmpDir,
        forceRefresh: false,
        fetchImpl: async () => {
          throw new Error("should read warm memory cache");
        },
        nowMs: t0 + 5_000,
      });
      assert.equal(afterSlow.history[0].id, "codex:fresh-force");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates disk cache URL/structure, cleans dirty radar state, and skips disk write when tracked is unchanged", async () => {
    resetRadarMemoryCache();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-radar-disk-"));
    try {
      const statePath = path.join(tmpDir, "reset-radar-state.json");
      const cachePath = path.join(tmpDir, "reset-radar-cache.json");
      const radarUrl = "https://api.tokentracker.cc/functions/tokentracker-reset-radar";
      const nowMs = Date.parse("2026-12-28T23:30:00Z");

      // Write disk cache with empty url -> must be rejected by strict URL check.
      fs.writeFileSync(
        cachePath,
        JSON.stringify({
          cacheVersion: 3,
          url: "",
          expiresAtMs: nowMs + 60_000,
          data: { upstream_ok: true, healthy_sources: 1, sources: [], events: [], history: [] },
        }),
      );

      // Write dirty state with record missing firstSeenAt.
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          tracked: {
            dirty_entry: { baselineWindows: {} },
            valid_entry: { firstSeenAt: "2026-12-28T20:00:00.000Z", baselineWindows: {} },
          },
        }),
      );

      let networkHits = 0;
      const fetchMock = async () => {
        networkHits += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            healthy_sources: 1,
            total_sources: 3,
            upstream_ok: true,
            sources: [{ id: "reset-beacon", provider: "codex", ok: true, url: "https://resetbeacon.com" }],
            events: [],
            history: [],
          }),
        };
      };

      await getLocalResetRadar({
        trackerDir: tmpDir,
        radarUrl,
        forceRefresh: false,
        fetchImpl: fetchMock,
        nowMs,
      });
      assert.equal(networkHits, 1);

      const cleaned = JSON.parse(fs.readFileSync(statePath, "utf8"));
      assert.equal("dirty_entry" in cleaned.tracked, false);
      assert.equal("valid_entry" in cleaned.tracked, true);

      // Second call with unchanged tracked must NOT rewrite reset-radar-state.json.
      const prevUpdatedAt = cleaned.updatedAt;
      await getLocalResetRadar({
        trackerDir: tmpDir,
        radarUrl,
        forceRefresh: false,
        fetchImpl: fetchMock,
        nowMs: nowMs + 10_000,
      });
      const afterSecond = JSON.parse(fs.readFileSync(statePath, "utf8"));
      assert.equal(afterSecond.updatedAt, prevUpdatedAt);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces GET/HEAD only on local-api /functions/tokentracker-reset-radar", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-radar-api-"));
    try {
      const queuePath = path.join(tmpDir, "queue.jsonl");
      fs.writeFileSync(queuePath, "");
      const handler = createLocalApiHandler({ queuePath });
      const url = new URL("http://localhost/functions/tokentracker-reset-radar");
      const headers = {};
      let status = 0;
      const chunks = [];
      const res = {
        setHeader(k, v) {
          headers[k.toLowerCase()] = v;
        },
        writeHead(s, h) {
          status = s;
          Object.assign(headers, h || {});
        },
        end(body) {
          if (body) chunks.push(body);
        },
      };
      const handled = await handler(
        { method: "POST", url: url.pathname, headers: { host: "localhost" } },
        res,
        url,
      );
      assert.equal(handled, true);
      assert.equal(status, 405);
      assert.equal(headers.allow, "GET, HEAD");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
