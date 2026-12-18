import { afterEach, expect, it, vi } from "vitest";
import { invalidateAccountResponseCache } from "./api";
import { fetchWrappedCloud } from "./wrapped-cloud";

vi.mock("./insforge-config", () => ({
  getInsforgeRemoteUrl: () => "https://account.invalid",
  getInsforgeAnonKey: () => "",
}));
vi.mock("./mock-data", () => ({ isMockEnabled: () => false }));

const encode = value => btoa(JSON.stringify(value)).replace(/=+$/, "");
const bearer = [encode({ alg: "HS256" }), encode({ sub: "signed-in" }), "fixture"].join(".");
const auth = { userId: "signed-in", getAccessToken: async () => bearer };
const args = { year: 2026, tzOffsetMinutes: 480, auth };
const range = { from: "2026-01-01", to: "2026-12-31" };
const report = {
  ...range, year: 2026, daily: [{ day: "2026-04-02", total_tokens: 24 }],
  sources: [{ source: "codex", models: [{ model: "gpt-5.4", totals: { total_tokens: 24 } }] }],
  hourly: Array(24).fill(1),
  devices: [{ platform: "darwin", id: "private", device_name: "private", total_tokens: 22 }],
  account_sources: [{ source: "cursor", total_tokens: 2 }],
};
const board = {
  from: "1970-01-01", to: "2026-12-17", total_entries: 123,
  entries: [{ user_id: "private", display_name: "private", rank: 1, total_tokens: 800 }],
  me: { user_id: "signed-in", avatar_url: "private", rank: 110, total_tokens: "203" },
  tools: [{ source: "codex", tokens: 400, users: 4, unknown: "private" }],
};

function serve(routes) {
  const requests = [];
  vi.stubGlobal("fetch", vi.fn(async (input, init) => {
    const url = new URL(input);
    const slug = url.pathname.replace("/functions/tokentracker-", "");
    requests.push({ slug, url, init });
    const value = routes[slug];
    if (typeof value === "number") return Response.json({}, { status: value });
    return Response.json(value ?? {}, { status: value ? 200 : 500 });
  }));
  return requests;
}

afterEach(() => {
  vi.unstubAllGlobals();
  invalidateAccountResponseCache();
});

it("requests the whole account year and shares only numerical public leaderboard results", async () => {
  const requests = serve({ "account-wrapped": report, leaderboard: board });
  const result = await fetchWrappedCloud(args);
  expect(requests.map(r => r.slug)).toEqual(["account-wrapped", "leaderboard"]);
  expect(requests[0].url.origin).toBe("https://account.invalid");
  expect(Object.fromEntries(requests[0].url.searchParams)).toEqual({ year: "2026", tz_offset_minutes: "480" });
  expect(requests[0].init.headers.Authorization).toBe("Bearer " + bearer);
  expect(requests[1].init.headers.Authorization).toBeUndefined();
  expect(Object.fromEntries(requests[1].url.searchParams)).toMatchObject({
    tools: "1", user_id: auth.userId, period: "total",
  });
  expect(result.hourly).toEqual(report.hourly);
  expect(result.community).toEqual({
    period: "total", from: board.from, to: board.to, total_entries: 123,
    rank: 110, my_tokens: 203, peers: [{ rank: 1, total_tokens: 800 }],
    tools: [{ source: "codex", tokens: 400, users: 4 }],
  });
  expect(JSON.stringify(result)).not.toMatch(/private|signed-in|user_id|avatar|display_name|device_name/);
});

it.each([404, 405, 501])("uses only equivalent cloud reports when the annual endpoint returns %s", async status => {
  const requests = serve({
    "account-wrapped": status,
    "account-daily": { ...range, data: report.daily },
    "account-model-breakdown": { ...range, sources: report.sources },
    "account-devices": { ...range, devices: report.devices, account_sources: report.account_sources },
  });
  const getAccessToken = vi.fn(auth.getAccessToken);
  const value = await fetchWrappedCloud({ ...args, auth: { ...auth, getAccessToken }, includeCommunity: false });
  expect(getAccessToken).toHaveBeenCalledTimes(1);
  expect(requests.map(r => r.slug)).toEqual([
    "account-wrapped", "account-daily", "account-model-breakdown", "account-devices",
  ]);
  for (const { url, init } of requests.slice(1)) {
    expect(Object.fromEntries(url.searchParams)).toEqual({ ...range, tz_offset_minutes: "480" });
    expect(init.headers.Authorization).toBe("Bearer " + bearer);
  }
  expect(value).toEqual({
    ...report, hourly: null, community: null, devices: [{ platform: "darwin", total_tokens: 22 }],
  });
});

it.each([400, 401, 402, 403, 429, 500, 503])("does not change scope on HTTP %s", async status => {
  const requests = serve({ "account-wrapped": status });
  await expect(fetchWrappedCloud(args)).rejects.toMatchObject({ status });
  expect(requests.map(r => r.slug)).toEqual(["account-wrapped"]);
});

it("does not issue any request without an authenticated session", async () => {
  const requests = serve({});
  await expect(fetchWrappedCloud({ ...args, auth: null })).rejects.toMatchObject({ status: 401 });
  expect(requests).toEqual([]);
});

it("rejects mixed accounting windows even if the optional devices service is down", async () => {
  serve({
    "account-wrapped": 404,
    "account-daily": { ...range, data: [] },
    "account-model-breakdown": { ...range, from: "2026-02-01", sources: [] },
    "account-devices": 503,
  });
  await expect(fetchWrappedCloud(args)).rejects.toMatchObject({ code: "aggregate_mismatch" });
});

it("keeps the effective window without inventing missing device, hour or community data", async () => {
  const partial = { ...range, from: "2026-02-01" };
  serve({
    "account-wrapped": 404,
    "account-daily": { ...partial, data: report.daily },
    "account-model-breakdown": { ...partial, sources: report.sources },
    "account-devices": 503, leaderboard: 503, "community-models": 503,
  });
  expect(await fetchWrappedCloud(args)).toMatchObject({
    ...partial, daily: report.daily, hourly: null, devices: [], account_sources: [], community: null,
  });
});

it("recognizes a matching named entry, removes it from peers and discards wrong-period scores", async () => {
  serve({
    "account-wrapped": report,
    leaderboard: {
      ...board, me: null, entries: [
        { rank: 1, user_id: "private", total_tokens: 800, period: "month" },
        { rank: 2, user_id: auth.userId, total_tokens: 600 },
        { rank: 3, user_id: "private", total_tokens: 500 },
      ],
    },
  });
  expect((await fetchWrappedCloud(args)).community).toMatchObject({
    rank: 2, my_tokens: 600, peers: [{ rank: 3, total_tokens: 500 }],
  });
});

it("never infers rank from is_me, matching totals or tool statistics for a different window", async () => {
  serve({
    "account-wrapped": report,
    leaderboard: {
      ...board, tools: undefined, me: { ...board.me, user_id: "someone-else" },
      entries: [{ rank: 1, is_me: true, total_tokens: 24, is_anonymous: true }],
    },
    "community-models": { period: "total", ...range, providers: [{ name: "codex", tokens: 24, developers: 1 }] },
  });
  expect((await fetchWrappedCloud(args)).community).toMatchObject({ rank: null, my_tokens: null, tools: [] });
});

it("can still show cumulative community tools if the leaderboard is unavailable", async () => {
  serve({
    "account-wrapped": report, leaderboard: 503,
    "community-models": {
      period: "total", from: board.from, to: board.to,
      providers: [{ name: "private@example.com", tokens: 50, developers: 3 }, { name: "claude", tokens: 42, developers: 2 }],
    },
  });
  expect((await fetchWrappedCloud(args)).community).toEqual({
    period: "total", from: board.from, to: board.to, rank: null, my_tokens: null, total_entries: null,
    peers: [], tools: [{ source: "claude", tokens: 42, users: 2 }],
  });
});
