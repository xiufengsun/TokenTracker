import { describe, expect, it } from "vitest";
import {
  classifyAnnouncementText,
  collectResetRadarPayload,
  dispatchResetRadar,
  RADAR_SOURCES,
} from "../src/reset-radar";

describe("reset-radar classification & worker endpoint", () => {
  const nowMs = Date.parse("2026-12-28T18:00:00Z");

  it("classifies Codex banked reset credit announcements", () => {
    const event = classifyAnnouncementText({
      id: "codex-tibo:100",
      text: "We are granting a free Codex banked reset credit to all Plus and Pro users right now!",
      createdAt: "2026-12-28T17:30:00Z",
      url: "https://x.com/thsottiaux/status/100",
      providerHint: "codex",
      sourceId: "codex-tibo",
      sourceHandle: "@thsottiaux",
      nowMs,
    });
    expect(event).not.toBeNull();
    expect(event?.provider).toBe("codex");
    expect(event?.kind).toBe("banked_reset_credit");
    expect(event?.scope).toBe("banked_credit");
  });

  it("classifies Claude Code weekly global reset and Antigravity Gemini pool reset", () => {
    const claude = classifyAnnouncementText({
      id: "claude-devs:201",
      text: "We are resetting weekly usage limits for Claude Code accounts after today's outage.",
      createdAt: "2026-12-28T17:45:00Z",
      providerHint: "claude",
      sourceId: "claude-devs",
      sourceHandle: "@ClaudeDevs",
      nowMs,
    });
    expect(claude?.provider).toBe("claude");
    expect(claude?.kind).toBe("global_reset");
    expect(claude?.scope).toBe("weekly");

    const agy = classifyAnnouncementText({
      id: "antigravity-mohan:301",
      text: "Rolling out a Gemini quota reset across Antigravity accounts now.",
      createdAt: "2026-12-28T17:50:00Z",
      providerHint: "antigravity",
      sourceId: "antigravity-mohan",
      sourceHandle: "@_mohansolo",
      nowMs,
    });
    expect(agy?.provider).toBe("antigravity");
    expect(agy?.scope).toBe("gemini_pool");
  });

  it("ignores negated rumors, unrelated chatter, and stale posts older than 72h", () => {
    expect(
      classifyAnnouncementText({
        id: "rumor:1",
        text: "To clarify, we are not resetting Codex weekly limits today.",
        createdAt: "2026-12-28T17:00:00Z",
        providerHint: "codex",
        sourceId: "codex-tibo",
        sourceHandle: "@thsottiaux",
        nowMs,
      }),
    ).toBeNull();

    expect(
      classifyAnnouncementText({
        id: "stale:2",
        text: "Resetting Claude Code 5h quota limits for everyone!",
        createdAt: "2026-12-24T10:00:00Z",
        providerHint: "claude",
        sourceId: "claude-devs",
        sourceHandle: "@ClaudeDevs",
        nowMs,
      }),
    ).toBeNull();
  });

  it("gracefully degrades when some upstream sources fail and serves valid JSON over HTTP", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("thsottiaux")) {
        return Response.json({
          tweets: [
            {
              id: "999",
              text: "Giving everyone a free Codex banked reset credit today!",
              created_at: "2026-12-28T17:40:00Z",
              url: "https://x.com/thsottiaux/status/999",
            },
          ],
        });
      }
      if (url.includes("resetbeacon")) {
        return new Response("upstream down", { status: 502 });
      }
      return Response.json({ tweets: [] });
    };

    const payload = await collectResetRadarPayload({ fetchImpl: fakeFetch, nowMs });
    expect(payload.total_sources).toBe(RADAR_SOURCES.length);
    expect(payload.healthy_sources).toBe(RADAR_SOURCES.length - 1);
    expect(payload.events).toHaveLength(1);
    expect(payload.events[0].provider).toBe("codex");

    const res = await dispatchResetRadar(
      new Request("https://api.tokentracker.cc/functions/tokentracker-reset-radar?refresh=1"),
      {} as Env,
      undefined,
      { fetchImpl: fakeFetch, nowMs },
    );
    expect(res?.status).toBe(200);
    expect(res?.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const parsed = (await res?.json()) as { events: unknown[]; healthy_sources: number };
    expect(parsed.events).toHaveLength(1);
    expect(parsed.healthy_sources).toBe(RADAR_SOURCES.length - 1);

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
});
