"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  evaluateResetRadarEvents,
  getLocalResetRadar,
  resetRadarMemoryCache,
} = require("../src/lib/reset-radar");

describe("Reset Radar two-stage local verification", () => {
  const baseAnnouncement = {
    id: "claude-devs:1",
    provider: "claude",
    kind: "global_reset",
    scope: "weekly",
    title: "Claude Code Quota Reset",
    summary: "Weekly usage limits are being reset globally.",
    source_id: "claude-devs",
    source_handle: "@ClaudeDevs",
    source_url: "https://x.com/ClaudeDevs/status/1",
    announced_at: "2026-12-28T16:00:00Z",
    effective_at: "2026-12-28T17:00:00Z",
    expires_at: "2026-12-30T17:00:00Z",
  };

  it("holds in announced -> rolling_out -> confirmed and never falsely confirms at effective_at", () => {
    const beforeLimits = {
      claude: {
        configured: true,
        error: null,
        seven_day: { utilization: 82, resets_at: "2027-01-02T00:00:00Z" },
      },
    };

    // Stage 1: before effective_at -> announced
    const r1 = evaluateResetRadarEvents({
      announcements: [baseAnnouncement],
      currentLimits: beforeLimits,
      state: { tracked: {} },
      nowMs: Date.parse("2026-12-28T16:30:00Z"),
    });
    assert.equal(r1.events[0].stage, "announced");
    assert.equal(r1.events[0].verified_at, null);
    assert.equal(r1.events[0].newly_confirmed, false);

    // Stage 2a: effective_at reached, but local quota still 82% -> rolling_out (NOT confirmed!)
    const r2 = evaluateResetRadarEvents({
      announcements: [baseAnnouncement],
      currentLimits: beforeLimits,
      state: r1.state,
      nowMs: Date.parse("2026-12-28T17:05:00Z"),
    });
    assert.equal(r2.events[0].stage, "rolling_out");
    assert.equal(r2.events[0].verified_at, null);
    assert.equal(r2.events[0].verification_reason, "awaiting_local_change");

    // Stage 2b: local quota actually dropped from 82% -> 0% -> confirmed!
    const afterLimits = {
      claude: {
        configured: true,
        error: null,
        seven_day: { utilization: 0, resets_at: "2027-01-04T17:10:00Z" },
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

    // Subsequent poll keeps confirmed without re-firing newly_confirmed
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
      id: "codex-tibo:42",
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

  it("persists local state and degrades cleanly if upstream is unreachable", async () => {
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
      assert.equal(result.healthy_sources, 0);
      assert.equal(result.total_sources, 5);
      assert.equal(result.read_only_credit_guard, true);
      assert.equal(result.local_verification_enabled, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
