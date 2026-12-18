import { afterEach, expect, it, vi } from "vitest";
import { createWrappedLinks, supportsWrappedLinks } from "./wrapped-links";
import { createWrappedSnapshot, restoreWrappedSnapshot } from "./wrapped-snapshot";
import { readSharedFilm } from "../pages/SharedWrappedPage.jsx";

const site = vi.hoisted(() => ({ api: "https://api.tokentracker.cc" }));
vi.mock("./insforge-config", () => ({
  getInsforgeRemoteUrl: () => site.api,
  getInsforgeAnonKey: () => "",
}));
vi.mock("virtual:wrapped-runtime", () => ({
  annualCatalog: [{ id: "flow_crafter", rules: { en: "Active days" } }],
  renderWrappedHtml: (report, options) => ({ report, options }),
}));

function auth(subject) {
  const encode = value => btoa(JSON.stringify(value)).replace(/=+$/, "");
  return { userId: subject, getAccessToken: async () =>
    [encode({ alg: "HS256" }), encode({ sub: subject }), "fixture"].join(".") };
}

const id = "a".repeat(32);
const report = {
  year: 2024, tz_offset_minutes: 330, handle: "PRIVATE", user_id: "PRIVATE",
  totals: { tokens: 19, sources: 2, models: 2, conversations: 7, output_tokens: 4,
    reasoning_output_tokens: 2, cache_hit_ratio: 0.3, cache_saved_usd: 648, estimated_cost_usd: 123.45 },
  daily: ["2024-02-28","2024-02-29","2024-03-01","2024-04-06"].map((day,i) =>
    ({ day, tokens: [5,6,7,1][i], cost_usd: 123.45 })),
  hourly: [],
  devices: [{ platform: "PRIVATE", tokens: 19 }], account_sources: [{source:"PRIVATE"}],
  flows: [{ source: "codex@PRIVATE", model: "gpt-5.4", tokens: 16 },
    { source: "cursor", model: "/home/PRIVATE/local", tokens: 3 }],
  persona: { id: "flow_crafter", reasons: {en:"PRIVATE"} },
  community: { rank: 17, peers: [{ user_id: "PRIVATE" }], my_tokens: 87, to: "2024-12-31",
    tools: [{ source: "codex", tokens: 1122, users: 8, username: "PRIVATE" }] },
};

afterEach(() => { vi.unstubAllGlobals(); site.api = "https://api.tokentracker.cc"; });

it("shares only the public aggregates and rebuilds the calendar across leap day", async () => {
  const snapshot = createWrappedSnapshot(report, "zh-TW");
  expect(JSON.stringify(snapshot)).not.toMatch(/PRIVATE|_usd|devices|rank|peers|tz_offset|account|user_id|handle/);
  expect(snapshot.flows).toEqual([
    { source: "codex", model: "gpt-5.4", tokens: 16 },
    { source: "cursor", model: null, tokens: 3 },
  ]);
  expect(snapshot.daily).toHaveLength(366);
  const get = vi.fn().mockResolvedValue(Response.json({snapshot}));
  vi.stubGlobal("fetch", get);
  const { report: guest, options } = await readSharedFilm(id);
  expect(options).toEqual({ lang: "zh-TW" });
  expect(guest.scope).toBe("shared");
  expect(guest.totals.active_days).toEqual(4);
  expect(guest.longest_streak).toEqual({ days: 3, from: "2024-02-28", to: "2024-03-01" });
  expect(guest.monthly[1].tokens).toBe(11);
  expect(guest.weekday.reduce((total,d) => total + d.tokens,0)).toBe(19);
  expect(guest.persona.id).toBe("flow_crafter");
  expect(guest.peak_hour).toBeNull();
  expect(get.mock.calls[0][1]).toMatchObject({ credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" });
  expect(get.mock.calls[0][1].headers).toBeUndefined();
  expect(() => restoreWrappedSnapshot({ ...snapshot, handle:"PRIVATE" }, [])).toThrow();
});

it("publishes only after confirmation and revokes only the current year", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({id:null}))
    .mockResolvedValueOnce(Response.json({id})).mockResolvedValueOnce(Response.json({ok:true}));
  vi.stubGlobal("fetch", request);
  const controls = createWrappedLinks(auth("owner"), report, () => "fr");
  expect(request).not.toHaveBeenCalled();
  expect(await controls.status()).toBeNull();
  expect(request.mock.calls[0][0].search).toBe("?year=2024");
  expect(request.mock.calls[0][1].body).toBeUndefined();
  expect(await controls.publish()).toBe("https://www.tokentracker.cc/wrapped/share#" + id);
  const post = request.mock.calls[1][1];
  expect(post.method).toBe("POST");
  expect(post.body).not.toContain("PRIVATE");
  expect(JSON.parse(post.body)).toEqual({ action:"publish", snapshot:createWrappedSnapshot(report,"fr") });
  await controls.revoke();
  expect(JSON.parse(request.mock.calls[2][1].body)).toEqual({ action:"revoke",year:2024 });
});

it("does not upload across accounts or from a private backend", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const links = createWrappedLinks({ ...auth("second"), userId:"first" }, report, () => "en");
  await expect(links.publish()).rejects.toThrow("wrapped_account_changed");
  site.api = "https://private.example";
  expect(supportsWrappedLinks()).toBe(false);
  await expect(links.status()).rejects.toThrow("unsupported_share_host");
  expect(request).not.toHaveBeenCalled();
});

it("treats revoked or malformed links as unavailable without a local or account fallback", async () => {
  const get = vi.fn().mockResolvedValue(new Response(null, {status:404}));
  vi.stubGlobal("fetch", get);
  expect(await readSharedFilm("bad?year=2024")).toBeNull();
  expect(get).not.toHaveBeenCalled();
  expect(await readSharedFilm(id)).toBeNull();
  expect(get).toHaveBeenCalledTimes(1);
});
