import { describe, expect, it, vi } from "vitest";
import {
  collectResetRadarPayload,
  decodeXmlEntities,
  derivePublicEventStage,
  dispatchResetRadar,
  normalizeAntigravityResets,
  normalizeResetBeaconAlerts,
  normalizeResetBeaconHistory,
  parseClaudeResetsRss,
  RADAR_SOURCES,
  sanitizeHttpUrl,
} from "../src/reset-radar";

describe("reset-radar multi-source collector (Reset Beacon + Claude Resets + Antigravity Resets)", () => {
  const nowMs = Date.parse("2026-12-28T23:30:00.000Z");

  const sampleAlerts = {
    version: 1,
    items: [
      {
        id: "codex-special-global-2026-12-28:schedule:2137685978311720999:v2",
        eventId: "codex-special-global-2026-12-28",
        postId: "2137685978311720999",
        classificationQuote: "We are shipping a Codex reset by 4pm PST. Enjoy.",
        targetAt: "2026-12-29T00:00:00.000Z",
        state: "official_scheduled",
        title: "A Codex reset is announced",
        sourceUrl: "https://x.com/thsottiaux/status/2137685978311720999",
        sourcePublishedAt: "2026-12-28T23:03:48.000Z",
        withdrawn: false,
      },
      {
        id: "withdrawn-item",
        eventId: "codex-withdrawn",
        postId: "999",
        classificationQuote: "Withdrawn false alarm",
        sourcePublishedAt: "2026-12-28T22:00:00.000Z",
        withdrawn: true,
      },
    ],
  };

  const sampleHistory = {
    items: [
      {
        id: "1992370994028388670",
        date: "2025-11-22",
        kind: "special_global",
        announcedAt: "2025-11-22T23:13:56.000Z",
        scope: "all",
        status: "completed",
        operativeSentence: "We have reset rate limits for all Codex users.",
        evidenceUrl: "/evidence/abc/",
        sources: [{ url: "https://x.com/thsottiaux/status/1992370994028388670" }],
      },
      {
        id: "2136995950824673692",
        date: "2026-12-26",
        kind: "special_global",
        announcedAt: "2026-12-27T01:21:52.000Z",
        scope: "all",
        status: "recorded",
        operativeSentence: "Holiday Codex reset recorded.",
        evidenceUrl: "/evidence/def/",
        sources: [{ url: "https://x.com/thsottiaux/status/2136995950824673692" }],
      },
    ],
  };

  const sampleClaudeRss = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel>
  <title>Claude Code reset announcements</title>
  <item>
    <title>Claude Code limit change — paid plans</title>
    <link>https://x.com/claudeai/status/2135101202266481127</link>
    <pubDate>Mon, 28 Dec 2026 19:52:49 GMT</pubDate>
    <category>Limit change</category>
    <description>Raised usage up to 2x for the holidays on eligible Pro &amp; Max plans.</description>
  </item>
  <item>
    <title>Claude Code banked reset — Pro, Max, Ultra + Team</title>
    <link>https://x.com/ClaudeDevs/status/2135099285721289000</link>
    <pubDate>Mon, 21 Dec 2026 19:45:12 GMT</pubDate>
    <category>Banked reset</category>
    <description>Gave eligible Pro, Max, Ultra and Team accounts a banked reset.</description>
  </item>
</channel></rss>`;

  it("normalizes Reset Beacon alerts and preserves recorded/completed history statuses", () => {
    const events = normalizeResetBeaconAlerts(sampleAlerts, {
      nowMs,
      sourceId: "reset-beacon",
      sourceHandle: "resetbeacon.com",
      sourceUrl: "https://resetbeacon.com",
    });
    expect(events).toHaveLength(1);
    expect(events[0].provider).toBe("codex");
    expect(events[0].source_handle).toBe("@thsottiaux");

    const { entries } = normalizeResetBeaconHistory(sampleHistory, 10);
    expect(entries).toHaveLength(2);
    expect(entries[0].status).toBe("recorded");
    expect(entries[1].status).toBe("completed");
  });

  it("parses Claude Resets RSS into active signals (<=48h) and full history", () => {
    const parsed = parseClaudeResetsRss(sampleClaudeRss, { nowMs });
    expect(parsed.history).toHaveLength(2);
    expect(parsed.history[0].provider).toBe("claude");
    expect(parsed.history[0].kind).toBe("limit_boost");
    expect(parsed.history[0].source_handle).toBe("@claudeai");
    expect(parsed.history[0].summary).toContain("Pro & Max");
    expect(parsed.history[1].kind).toBe("banked_reset_credit");
    expect(parsed.history[1].source_handle).toBe("@ClaudeDevs");
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0].stage).toBe("confirmed");
  });

  const sampleAntigravityResets = {
    count: 2,
    resets: [
      {
        id: "x-2137657618319728735",
        tweetId: "2137657618319728735",
        timestamp: "2026-12-28T21:11:06.000Z",
        type: "regular",
        authorHandle: "@_mohansolo",
        models: ["Gemini", "Neon", "Helium"],
        url: "https://x.com/_mohansolo/status/2137657618319728735",
        quoteText: "Resetting Gemini quota again for all Antigravity users without changing weekly refresh time!",
      },
      {
        id: "x-2129336314948681895",
        tweetId: "2129336314948681895",
        timestamp: "2026-12-05T22:05:13.000Z",
        type: "regular",
        authorHandle: "@_mohansolo",
        models: ["All models"],
        url: "https://x.com/_mohansolo/status/2129336314948681895",
        quoteText: "Resetting quota for everyone!",
      },
    ],
  };

  it("normalizes Antigravity Resets JSON into active signals (<=48h) and full history", () => {
    const parsed = normalizeAntigravityResets(sampleAntigravityResets, { nowMs });
    expect(parsed.history).toHaveLength(2);
    expect(parsed.history[0].provider).toBe("antigravity");
    expect(parsed.history[0].scope).toBe("gemini_pool");
    expect(parsed.history[0].source_handle).toBe("@_mohansolo");
    expect(parsed.history[0].title).toBe("Antigravity Quota Reset (Gemini, Neon, Helium)");
    expect(parsed.history[1].scope).toBe("all");
    expect(parsed.history[1].title).toBe("Antigravity Quota Reset");
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0].id).toBe("antigravity-resets:x-2137657618319728735");
  });

  it("aggregates Reset Beacon, Claude Resets, and Antigravity Resets over HTTP and enforces GET/OPTIONS", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/alerts")) return Response.json(sampleAlerts);
      if (url.endsWith("/api/history")) return Response.json(sampleHistory);
      if (url.endsWith("/rss.xml")) return new Response(sampleClaudeRss, { status: 200 });
      if (url.endsWith("/api/v1/resets")) return Response.json(sampleAntigravityResets);
      return new Response("not found", { status: 404 });
    };

    const payload = await collectResetRadarPayload({ fetchImpl: fakeFetch, nowMs });
    expect(payload.total_sources).toBe(RADAR_SOURCES.length);
    expect(payload.healthy_sources).toBe(3);
    expect(payload.events).toHaveLength(3);
    expect(payload.history).toHaveLength(6);

    const res = await dispatchResetRadar(
      new Request("https://api.tokentracker.cc/functions/tokentracker-reset-radar?refresh=1"),
      {} as Env,
      undefined,
      { fetchImpl: fakeFetch, nowMs },
    );
    expect(res?.status).toBe(200);
    const parsed = (await res?.json()) as { events: unknown[]; history: unknown[]; healthy_sources: number };
    expect(parsed.events).toHaveLength(3);
    expect(parsed.history).toHaveLength(6);
    expect(parsed.healthy_sources).toBe(3);

    const opt = await dispatchResetRadar(
      new Request("https://api.tokentracker.cc/tokentracker-reset-radar", { method: "OPTIONS" }),
      {} as Env,
    );
    expect(opt?.status).toBe(204);

    const post = await dispatchResetRadar(
      new Request("https://api.tokentracker.cc/tokentracker-reset-radar", { method: "POST" }),
      {} as Env,
    );
    expect(post?.status).toBe(405);
  });

  it("never caches when healthy_sources === 0, returns no-store and upstream_ok=false, and cancels non-2xx bodies", async () => {
    const putSpy = vi.fn(async () => undefined);
    const matchSpy = vi.fn(async () => undefined);
    const prevCaches = (globalThis as { caches?: unknown }).caches;
    (globalThis as { caches?: unknown }).caches = {
      default: { match: matchSpy, put: putSpy },
    };

    const waitUntilPromises: Promise<unknown>[] = [];
    const mockCtx = {
      waitUntil(p: Promise<unknown>) {
        waitUntilPromises.push(p);
      },
    } as unknown as ExecutionContext;

    let cancelCount = 0;
    const failingFetch: typeof fetch = async () =>
      ({
        ok: false,
        status: 503,
        body: {
          cancel: async () => {
            cancelCount += 1;
          },
        },
        text: async () => "unavailable",
      }) as unknown as Response;

    try {
      const res = await dispatchResetRadar(
        new Request("https://api.tokentracker.cc/functions/tokentracker-reset-radar"),
        {} as Env,
        mockCtx,
        { fetchImpl: failingFetch, nowMs },
      );
      await Promise.all(waitUntilPromises);

      expect(res?.status).toBe(200);
      expect(res?.headers.get("Cache-Control")).toBe("no-store");
      expect(res?.headers.get("X-Reset-Radar-Cache")).toBe("bypass");
      expect(putSpy).not.toHaveBeenCalled();
      expect(cancelCount).toBe(4);

      const body = (await res?.json()) as {
        healthy_sources: number;
        upstream_ok: boolean;
      };
      expect(body.healthy_sources).toBe(0);
      expect(body.upstream_ok).toBe(false);
    } finally {
      (globalThis as { caches?: unknown }).caches = prevCaches;
    }
  });

  it("sanitizes malicious URLs, tolerates invalid XML codepoints, and isolates single-source parse failures", async () => {
    expect(sanitizeHttpUrl("javascript:alert(1)", "https://resetbeacon.com", null)).toBeNull();
    expect(sanitizeHttpUrl("data:text/html,hi", "https://resetbeacon.com", null)).toBeNull();
    expect(sanitizeHttpUrl("file:///etc/passwd", "https://resetbeacon.com", null)).toBeNull();
    expect(sanitizeHttpUrl("@evil.com/x", "https://resetbeacon.com", null)).toBeNull();
    expect(sanitizeHttpUrl("https://resetbeacon.com@evil.com/x", "https://resetbeacon.com", null)).toBeNull();
    expect(sanitizeHttpUrl("//evil.com/x", "https://resetbeacon.com", null)).toBeNull();
    expect(sanitizeHttpUrl("/\\evil.com/x", "https://resetbeacon.com", null)).toBeNull();
    expect(sanitizeHttpUrl("/evidence/ok/", "https://resetbeacon.com", null)).toBe(
      "https://resetbeacon.com/evidence/ok/",
    );

    expect(decodeXmlEntities("&amp;lt;tag&amp;gt;")).toBe("&lt;tag&gt;");
    expect(decodeXmlEntities("bad &#x99999999; &#999999999999; ok &#x41;")).toBe(
      "bad &#x99999999; &#999999999999; ok A",
    );

    const maliciousHistory = {
      items: [
        {
          id: "mal-1",
          date: "2026-12-28",
          announcedAt: "2026-12-28T20:00:00.000Z",
          status: "completed",
          operativeSentence: "Reset complete.",
          evidenceUrl: "@evil.com/phish",
          sources: [{ url: "javascript:alert(1)" }],
        },
      ],
    };
    const { entries } = normalizeResetBeaconHistory(maliciousHistory, 10);
    expect(entries).toHaveLength(1);
    expect(entries[0].source_url).toBe("https://resetbeacon.com");
    expect(entries[0].evidence_url).toBeNull();

    const collisionAnd50hRss = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel>
  <item>
    <title>Event 1 &#x99999999; &amp;lt;b&amp;gt;</title>
    <link>javascript:alert(1)</link>
    <pubDate>Mon, 28 Dec 2026 21:00:00 GMT</pubDate>
    <description>Active event 1</description>
  </item>
  <item>
    <title>Event 2</title>
    <link>data:text/html,evil</link>
    <pubDate>Mon, 28 Dec 2026 19:00:00 GMT</pubDate>
    <description>Active event 2</description>
  </item>
  <item>
    <title>Expired 50h event</title>
    <link>https://x.com/claudeai/status/50h</link>
    <pubDate>Sat, 26 Dec 2026 21:00:00 GMT</pubDate>
    <description>Older than 48h</description>
  </item>
</channel></rss>`;

    const rssParsed = parseClaudeResetsRss(collisionAnd50hRss, { nowMs });
    expect(rssParsed.history).toHaveLength(3);
    expect(rssParsed.events).toHaveLength(2);
    expect(rssParsed.events[0].id).not.toBe(rssParsed.events[1].id);
    expect(rssParsed.events[0].source_url).toBe("https://claude-resets.com");
    expect(rssParsed.history[0].source_url).toBe("https://claude-resets.com");

    // Isolate a throwing fetch on one source while keeping remaining healthy sources intact.
    const partialFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/alerts") || url.endsWith("/api/history")) {
        throw new Error("boom");
      }
      if (url.endsWith("/rss.xml")) return new Response(collisionAnd50hRss, { status: 200 });
      if (url.endsWith("/api/v1/resets")) return Response.json(sampleAntigravityResets);
      return new Response("not found", { status: 404 });
    };
    const payload = await collectResetRadarPayload({ fetchImpl: partialFetch, nowMs });
    expect(payload.upstream_ok).toBe(true);
    expect(payload.healthy_sources).toBe(2);
    expect(payload.sources.find((s) => s.id === "reset-beacon")?.ok).toBe(false);
    expect(payload.sources.find((s) => s.id === "claude-resets")?.ok).toBe(true);
    expect(payload.sources.find((s) => s.id === "antigravity-resets")?.ok).toBe(true);
  });

  it("derives public event stage from effective_at and upstream_status", () => {
    expect(derivePublicEventStage("2026-12-29T00:00:00Z", "official_scheduled", nowMs)).toBe("announced");
    expect(derivePublicEventStage("2026-12-28T23:00:00Z", "official_scheduled", nowMs)).toBe("rolling_out");
    expect(derivePublicEventStage("2026-12-29T00:00:00Z", "in_progress", nowMs)).toBe("rolling_out");
    expect(derivePublicEventStage("2026-12-29T00:00:00Z", "completed", nowMs)).toBe("confirmed");

    const alerts = normalizeResetBeaconAlerts(
      {
        items: [
          {
            id: "a1",
            eventId: "future-evt",
            postId: "p1",
            classificationQuote: "Scheduled Codex reset soon.",
            targetAt: "2026-12-29T00:00:00.000Z",
            state: "official_scheduled",
            sourcePublishedAt: "2026-12-28T23:00:00.000Z",
          },
          {
            id: "a2",
            eventId: "live-evt",
            postId: "p2",
            classificationQuote: "Codex reset rolling out now.",
            targetAt: "2026-12-28T23:00:00.000Z",
            state: "official_scheduled",
            sourcePublishedAt: "2026-12-28T22:00:00.000Z",
          },
        ],
      },
      {
        nowMs,
        sourceId: "reset-beacon",
        sourceHandle: "resetbeacon.com",
        sourceUrl: "https://resetbeacon.com",
      },
    );
    expect(alerts.find((e) => e.id === "reset-beacon:future-evt")?.stage).toBe("announced");
    expect(alerts.find((e) => e.id === "reset-beacon:live-evt")?.stage).toBe("rolling_out");

    const ag = normalizeAntigravityResets(sampleAntigravityResets, { nowMs });
    expect(ag.events[0].stage).toBe("confirmed");
  });
});
