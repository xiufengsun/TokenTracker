import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchCloudUsageSummary, fetchCloudUsageDaily, fetchCloudUsageHeatmap, getCommunityModels,
  getUsageHeatmap, getUsageLimits, getUserStatus, getUsageSummary, invalidateAccountResponseCache,
  getLeaderboardProfile, getProfileLikes,
} from "./api";
import { clearLocalApiAuthToken } from "./local-api-auth";
import { expandHeatmapCompact } from "./heatmap-compact";

vi.mock("./insforge-config", () => ({
  getInsforgeRemoteUrl: () => "https://srctyff5.us-east.insforge.app",
  getInsforgeAnonKey: () => "anon-key",
}));
vi.mock("./mock-data", () => ({ isMockEnabled: () => false }));

function jwt(sub = "one", nonce = 1, exp = Date.now() / 1000 + 3600) {
  const encode = (value: any) => btoa(JSON.stringify(value)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${encode({ alg: "HS256" })}.${encode({ sub, exp, nonce })}.signature`;
}
const json = (value: any, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "Content-Type": "application/json" },
});
const compact = {
  format: "compact", from: "2026-09-28", to: "2026-10-04", week_starts_on: "mon",
  active_days: 2, streak_days: 0, max_value: 100,
  model_names: ["gpt-5.4", "claude-opus-5"],
  days: [["2026-09-28", 25, [0, 10, 1, 15]], ["2026-10-01", 100, [1, 100]], ["2026-10-02", 0, []]],
};

beforeEach(() => invalidateAccountResponseCache());
afterEach(() => {
  invalidateAccountResponseCache();
  clearLocalApiAuthToken();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("reads the hosted community overview directly from Cloudflare without an InsForge fallback", async () => {
  vi.stubEnv("VITE_TOKENTRACKER_CLOUDFLARE_COMMUNITY_READS", "1");
  vi.stubGlobal("window", { location: { hostname: "www.tokentracker.cc" } });
  const fetch = vi.fn().mockResolvedValueOnce(json({ top_models: [] })).mockResolvedValueOnce(json({}, 503));
  vi.stubGlobal("fetch", fetch);
  expect(await getCommunityModels()).toEqual({ top_models: [] });
  await expect(getCommunityModels()).rejects.toMatchObject({ status: 503 });
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [url, options] of fetch.mock.calls) {
    expect(new URL(url).href).toBe("https://api.tokentracker.cc/functions/tokentracker-community-models");
    expect(options.headers).toEqual({ Accept: "application/json" });
  }
});

it("propagates profile cancellation to both the official read route and the existing likes endpoint", async () => {
  vi.stubEnv("VITE_TOKENTRACKER_CLOUDFLARE_READS", "1");
  const controller = new AbortController();
  const fetch = vi.fn().mockResolvedValueOnce(json({ user: { user_id: "x" } })).mockResolvedValueOnce(json({ count: 0 }));
  vi.stubGlobal("fetch", fetch);
  await getLeaderboardProfile({ userId: "x", period: "week", signal: controller.signal });
  await getProfileLikes({ userId: "x", signal: controller.signal });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(new URL(fetch.mock.calls[0][0]).origin).toBe("https://api.tokentracker.cc");
  expect(new URL(fetch.mock.calls[1][0]).origin).toBe("https://srctyff5.function2.insforge.app");
  controller.abort();
  for (const [, options] of fetch.mock.calls) {
    expect(options.signal).toBe(controller.signal);
    expect(options.signal.aborted).toBe(true);
  }
});

describe("Cloudflare account reads", () => {
  it("keeps the original bearer and surfaces a Cloudflare failure without an InsForge request", async () => {
    vi.stubEnv("VITE_TOKENTRACKER_CLOUDFLARE_READS", "1");
    const accessToken = jwt();
    const fetch = vi.fn().mockResolvedValueOnce(json({}, 401));
    vi.stubGlobal("fetch", fetch);
    await expect(fetchCloudUsageSummary({ accessToken })).rejects.toMatchObject({ status: 401 });
    expect(fetch.mock.calls.map(([url]) => new URL(url).hostname)).toEqual([
      "api.tokentracker.cc",
    ]);
    expect(fetch.mock.calls[0][1]).toMatchObject({
      credentials: "omit", redirect: "error", headers: { Authorization: "Bearer " + accessToken },
    });
    expect(fetch.mock.calls[0][1].headers).not.toHaveProperty("apikey");
  });
});

describe("account response cache", () => {
  it("separates combined responses from daily-only data and applies the shorter summary TTL", async () => {
    vi.useFakeTimers();
    const calls: URL[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      const url = new URL(input);
      calls.push(url);
      return json({ data: [], ...(url.searchParams.get("include_summary") === "1"
        ? { summary: { totals: { total_tokens: calls.length } } } : {}) });
    }));
    const args = { accessToken: jwt(), from: "2026-10-01", to: "2026-10-02", device: "dev-a" };
    const both = () => fetchCloudUsageDaily({ ...args, includeSummary: true });
    expect(await fetchCloudUsageDaily(args)).not.toHaveProperty("summary");
    const [a, b] = await Promise.all([both(), both()]);
    expect(a).toEqual(b);
    expect(a.summary.totals.total_tokens).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls[1].searchParams.get("device_id")).toBe("dev-a");
    vi.advanceTimersByTime(121_000);
    expect((await both()).summary.totals.total_tokens).toBe(3);
    expect(await fetchCloudUsageDaily(args)).not.toHaveProperty("summary");
    expect(calls).toHaveLength(3);
  });

  it("uses 120s for summary and 300s for chart reads, while invalidation forces a fetch", async () => {
    vi.useFakeTimers();
    let count = 0;
    const fetch = vi.fn(async () => json({ value: ++count }));
    vi.stubGlobal("fetch", fetch);
    const args = { accessToken: jwt(), from: "2026-10-01", to: "2026-10-02" };
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: 1 });
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: 2 });
    vi.advanceTimersByTime(60_000);
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: 1 });
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: 2 });
    vi.advanceTimersByTime(60_000);
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: 3 });
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: 2 });
    invalidateAccountResponseCache();
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: 4 });
    expect(fetch).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(300_000);
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: 5 });
  });

  it("validates rotated tokens before sharing the account cache and never shares users", async () => {
    let count = 0;
    vi.stubGlobal("fetch", vi.fn(async () => json({ value: ++count })));
    const token = jwt();
    const rotated = jwt("one", 2);
    expect(await fetchCloudUsageSummary({ accessToken: token })).toEqual({ value: 1 });
    expect(await fetchCloudUsageSummary({ accessToken: rotated })).toEqual({ value: 2 });
    expect(await fetchCloudUsageSummary({ accessToken: token })).toEqual({ value: 2 });
    expect(await fetchCloudUsageSummary({ accessToken: jwt("two") })).toEqual({ value: 3 });
  });

  it("rejects an unverified JWT with the same sub and evicts old data after 401", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json({ value: 1 }))
      .mockResolvedValueOnce(json({}, 401)).mockResolvedValueOnce(json({ value: 3 }));
    vi.stubGlobal("fetch", fetch);
    const valid = jwt();
    await fetchCloudUsageSummary({ accessToken: valid });
    await expect(fetchCloudUsageSummary({ accessToken: jwt("one", 666) })).rejects.toMatchObject({ status: 401 });
    expect(await fetchCloudUsageSummary({ accessToken: valid })).toEqual({ value: 3 });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("discards the whole account report cache on a membership denial without signing out", async () => {
    const accessToken = jwt();
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({ value: "previous" }))
      .mockResolvedValueOnce(json({ code: "cloud_membership_required" }, 402))
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({ value: "restored" }));
    vi.stubGlobal("fetch", fetch);
    const args = { accessToken };
    await fetchCloudUsageSummary(args);
    await expect(fetchCloudUsageDaily(args)).rejects.toMatchObject({ status: 402 });
    // A still-warm summary or a subsequent service failure must not expose
    // the response that predates the denial. A fresh success can be reused.
    await expect(fetchCloudUsageSummary(args)).rejects.toMatchObject({ status: 503 });
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: "restored" });
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: "restored" });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("does not refill the cache from a read that started before the hosted view received 402", async () => {
    vi.stubGlobal("window", { location: { hostname: "www.tokentracker.cc", origin: "https://www.tokentracker.cc" } });
    let finish!: (r: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(pending)
      .mockResolvedValueOnce(json({}, 402))
      .mockResolvedValueOnce(json({ value: "current" }));
    vi.stubGlobal("fetch", fetch);
    const args = { accessToken: jwt() };
    const before = fetchCloudUsageDaily(args);
    await expect(getUsageSummary(args)).rejects.toMatchObject({ status: 402 });
    finish(json({ value: "previous" }));
    await before;
    expect(await fetchCloudUsageDaily(args)).toEqual({ value: "current" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not fall back to stale data for an expired JWT", async () => {
    vi.useFakeTimers();
    const token = jwt("one", 1, Date.now() / 1000 + 1);
    const fetch = vi.fn(async () => json({ value: 1 }));
    vi.stubGlobal("fetch", fetch);
    await fetchCloudUsageSummary({ accessToken: token });
    vi.advanceTimersByTime(1000);
    await expect(fetchCloudUsageSummary({ accessToken: token })).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("an old in-flight request cannot repopulate an invalidated session", async () => {
    let release!: (value: Response) => void;
    const first = new Promise<Response>((resolve) => { release = resolve; });
    const fetch = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(json({ value: 2 }));
    vi.stubGlobal("fetch", fetch);
    const args = { accessToken: jwt() };
    const old = fetchCloudUsageSummary(args);
    invalidateAccountResponseCache();
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: 2 });
    release(json({ value: 1 }));
    await old;
    expect(await fetchCloudUsageSummary(args)).toEqual({ value: 2 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("compact heatmap browser routes", () => {
  it("both cloud routes request compact and return the complete rendering schema", async () => {
    const fetch = vi.fn(async (_url: string) => json(compact));
    vi.stubGlobal("fetch", fetch);
    const args = { accessToken: jwt(), weeks: 52, to: "2026-10-04", timeZone: "UTC", device: "dev-1" };
    expect(await fetchCloudUsageHeatmap(args)).toEqual(expandHeatmapCompact(compact));
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("format")).toBe("compact");
    invalidateAccountResponseCache();
    vi.stubGlobal("window", { location: { hostname: "www.tokentracker.cc", origin: "https://www.tokentracker.cc" } });
    expect(await getUsageHeatmap(args)).toEqual(expandHeatmapCompact(compact));
    const url = new URL(fetch.mock.calls.at(-1)![0]);
    expect(url.searchParams.get("format")).toBe("compact");
    expect(url.searchParams.get("device_id")).toBe("dev-1");
    const dense = expandHeatmapCompact(compact);
    expect(dense.weeks[0][0]).toEqual({ day: "2026-09-28", total_tokens: 25, billable_total_tokens: 25, level: 1, models: { "gpt-5.4": 10, "claude-opus-5": 15 } });
    expect(dense.weeks[0][1].models).toBeNull();
    expect(dense.weeks[0][4].models).toEqual({});
    expect(dense.weeks[0][3].level).toBe(4);
  });

  it("an older edge's dense heatmap remains compatible", async () => {
    const dense = expandHeatmapCompact(compact);
    vi.stubGlobal("fetch", vi.fn(async () => json(dense)));
    expect(await fetchCloudUsageHeatmap({ accessToken: jwt(), weeks: 52 })).toEqual(dense);
  });
});


describe("local API host boundary", () => {
  it.each(["www.tokentracker.cc", "preview.example.test"])("rejects local-only reads on %s before any network request", async (hostname) => {
    vi.stubGlobal("window", { location: { hostname, origin: `https://${hostname}` } });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(getUsageLimits()).rejects.toMatchObject({ status: 404, code: "LOCAL_API_UNAVAILABLE" });
    await expect(getUserStatus()).rejects.toMatchObject({ status: 404, code: "LOCAL_API_UNAVAILABLE" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps authenticated public account reads on the verified direct cloud origin", async () => {
    vi.stubGlobal("window", { location: { hostname: "www.tokentracker.cc", origin: "https://www.tokentracker.cc" } });
    const fetch = vi.fn(async (_url: string) => json({ totals: { total_tokens: 42 } }));
    vi.stubGlobal("fetch", fetch);
    const token = jwt("cloud-owner");
    expect(await getUsageSummary({ accessToken: token, from: "2026-10-01", to: "2026-10-02" })).toEqual({ totals: { total_tokens: 42 } });
    expect(fetch).toHaveBeenCalledTimes(1);
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.origin).toBe("https://srctyff5.function2.insforge.app");
    expect(url.pathname).toBe("/tokentracker-account-summary");
    expect((fetch.mock.calls[0] as any)[1]?.headers.Authorization).toBe(`Bearer ${token}`);
  });

  it.each(["localhost", "127.0.0.1", "tokentracker.localhost"])("preserves local reads on %s", async (hostname) => {
    vi.stubGlobal("window", { location: { hostname, origin: `http://${hostname}:7680` } });
    const fetch = vi.fn(async (url: string, _init?: RequestInit) => url === "/api/local-auth"
      ? json({ token: "local-test" }) : json({ data: [], totals: { total_tokens: 42 } }));
    vi.stubGlobal("fetch", fetch);
    await getUsageLimits();
    await getUserStatus();
    await getUsageSummary({ accessToken: jwt(), from: "2026-10-01", to: "2026-10-02" });
    const origin = `http://${hostname}:7680`;
    const urls = fetch.mock.calls.map(([input]) => new URL(input, origin));
    expect(urls.map((url) => url.origin)).toEqual(Array(4).fill(origin));
    expect(urls.map((url) => url.pathname)).toEqual([
      "/api/local-auth", "/functions/tokentracker-usage-limits", "/functions/tokentracker-user-status", "/functions/tokentracker-usage-summary",
    ]);
    expect(fetch.mock.calls[1][1]?.headers).toMatchObject({ "x-tokentracker-local-auth": "local-test" });
  });

  it("preserves local reads on a configured runtime localHosts alias", async () => {
    vi.stubGlobal("window", {
      location: { hostname: "tokentracker.local", origin: "http://tokentracker.local" },
      __TOKENTRACKER_RUNTIME_CONFIG__: { localHosts: ["tokentracker.local"] },
    });
    const fetch = vi.fn(async (url: string) => url === "/api/local-auth"
      ? json({ token: "local-test" }) : json({ data: [], totals: { total_tokens: 42 } }));
    vi.stubGlobal("fetch", fetch);
    await getUsageLimits();
    await getUsageSummary({ accessToken: jwt(), from: "2026-10-01", to: "2026-10-02" });
    const urls = fetch.mock.calls.map(([input]) => new URL(input, "http://tokentracker.local"));
    expect(urls.map((url) => url.pathname)).toEqual([
      "/api/local-auth", "/functions/tokentracker-usage-limits", "/functions/tokentracker-usage-summary",
    ]);
  });
});
