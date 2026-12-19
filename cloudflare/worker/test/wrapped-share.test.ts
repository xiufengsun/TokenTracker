import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import auth from "../../migrations/0003_account_auth.sql?raw";
import deletion from "../../migrations/0059_account_deletion.sql?raw";
import shares from "../../migrations/0077_wrapped_shares.sql?raw";
import shareDeletion from "../../migrations/0078_wrapped_share_deletion.sql?raw";
import { parseWrappedSnapshot } from "../../../src/lib/wrapped-share-schema.mjs";
import { issueSession, jsonInput, nonce } from "../src/auth";
import api from "../src/index";

const db = env.DB;
const cfg = { ...env, AUTH_ORIGIN: "https://qa.test", AUTH_SECRET: nonce() };
const url = cfg.AUTH_ORIGIN + "/functions/tokentracker-wrapped-share";
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

beforeAll(async () => {
  for (const sql of [auth, deletion.split("CREATE TRIGGER")[0], shares, shareDeletion]) {
    const statements = sql.replace(/^--.*$/gm, "").split(/;\s*(?=CREATE |$)/);
    for (const stmt of statements) if (stmt.trim()) await db.prepare(stmt).run();
  }
});

async function login() {
  const id = crypto.randomUUID(), email = id + "@example.test";
  const account = { id, email, email_verified: 1, profile: "{}", created_at: new Date().toISOString() };
  await db.prepare("INSERT INTO tt_auth_accounts(id,email,email_verified,created_at) VALUES(?,?,1,?)")
    .bind(id, email, account.created_at).run();
  const session = await issueSession(new Request(cfg.AUTH_ORIGIN), cfg, account);
  return (await session.json<{ accessToken: string }>()).accessToken;
}

async function send(query: string, token?: string, body?: unknown, method = body ? "POST" : "GET") {
  const ctx = createExecutionContext();
  const req = new IncomingRequest(url + query, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await api.fetch!(req, cfg, ctx);
  await waitOnExecutionContext(ctx);
  if (method !== "OPTIONS") expect(response.headers.get("Cache-Control")).toContain("no-store");
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  return response;
}

const snapshot = {
  v: 1, year: 2026, lang: "zh-CN", badge: "token_titan",
  totals: {
    tokens: 720, conversations: 5, sources: 1, models: 2,
    output_tokens: 200, reasoning_output_tokens: 100, cache_hit_ratio: 0.4,
  },
  daily: [720, ...Array(364).fill(0)],
  hourly: Array(24).fill(30),
  flows: [{ source: "codex", model: "gpt-5.3", tokens: 160 }],
  community: { to: "2026-12-17", tools: [{ source: "codex", tokens: 5000, users: 30 }] },
};

async function publish(token: string, value: unknown = snapshot) {
  const response = await send("", token, { action: "publish", snapshot: value });
  expect(response.status).toBe(200);
  const body = await response.json<{ id: string }>();
  expect(body).toEqual({ id: expect.stringMatching(/^[a-f0-9]{32}$/) });
  return body.id;
}

it("publishes by explicit owner action, updates one URL and revokes only the selected year", async () => {
  const owner = await login();
  const other = await login();
  const id = await publish(owner);
  const read = () => send("?id=" + id);
  const status = (token: string) => send("?year=2026", token).then(r => r.json());
  const revoke = { action: "revoke", year: 2026 };
  expect(await (await read()).json()).toEqual({ snapshot });
  expect(await status(owner)).toEqual({ id });
  expect(await status(other)).toEqual({ id: null });
  const changed = { ...snapshot, lang: "fr", hourly: [], community: undefined };
  expect(await publish(owner, changed)).toBe(id);
  const otherId = await publish(other);
  const previous = await publish(owner, { ...snapshot, year: 2024, daily: [...snapshot.daily, 0] });
  expect(otherId).not.toBe(id);
  expect(previous).not.toBe(id);
  expect(await (await read()).json()).toEqual({ snapshot: changed });
  expect(await (await send("", owner, revoke)).json()).toEqual({ ok: true });
  expect((await read()).status).toBe(404);
  expect(await status(owner)).toEqual({ id: null });
  expect(await status(other)).toEqual({ id: otherId });
  expect((await send("?id=" + previous)).status).toBe(200);
  expect(await publish(owner)).not.toBe(id);
  expect((await read()).status).toBe(404);
});

it("authenticates both management methods, refuses ambiguous calls and answers preflight", async () => {
  const owner = await login();
  const preflight = await send("", undefined, undefined, "OPTIONS");
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain("POST");
  const unauthPost = await send("", undefined, { action: "publish", snapshot });
  expect(unauthPost.status).toBe(401);
  expect(unauthPost.headers.get("Access-Control-Allow-Methods")).toContain("POST");
  const missingRead = await send("?id=invalid");
  expect(missingRead.status).toBe(404);
  expect(missingRead.headers.get("Access-Control-Allow-Methods")).toContain("POST");
  for (const token of [undefined, "invalid"]) {
    expect((await send("?year=2026", token)).status).toBe(401);
    expect((await send("", token, { action: "publish", snapshot })).status).toBe(401);
    expect((await send("", token, { action: "revoke", year: 2026 })).status).toBe(401);
  }
  expect((await send("?id=invalid")).status).toBe(404);
  expect((await send("?year=2026&year=2025", owner)).status).toBe(400);
  expect((await send("", owner, undefined, "DELETE")).status).toBe(405);
  expect((await send("", owner, { action: "publish", snapshot, user_id: "other" })).status).toBe(400);
  expect((await send("", owner, { action: "revoke", year: "2026" })).status).toBe(400);
  expect((await send("", owner, { action: "publish", snapshot: "x".repeat(164000) })).status).toBe(413);
});

it("round-trips the largest supported flow chart without relaxing the default auth body limit", async () => {
  const rows = Array.from({ length: 512 }, (_, index) => ({
    source: "a".repeat(64), model: String(index).padEnd(120, "m"), tokens: 1,
  }));
  const value = { ...snapshot, flows: rows };
  const post = new Request(url, { method: "POST", body: JSON.stringify(value) });
  expect(await jsonInput(post)).toBeUndefined();
  const id = await publish(await login(), value);
  expect(await (await send("?id=" + id)).json()).toEqual({ snapshot: value });
});

it("rejects private fields at every level before storage, without replacing a valid share", async () => {
  const owner = await login();
  const id = await publish(owner);
  for (const extra of [
    { handle: "private" }, { html: "<div>private</div>" }, { devices: [] }, { user_id: "other" },
    { totals: { ...snapshot.totals, estimated_cost_usd: 1 } },
    { flows: [{ ...snapshot.flows[0], account: "private" }] },
    { flows: [{ ...snapshot.flows[0], model: "users/me/model" }] },
    { flows: [{ ...snapshot.flows[0], source: "codex@me" }] },
    { community: { ...snapshot.community, rank: 4 } },
    { community: { ...snapshot.community, tools: [{ ...snapshot.community.tools[0], peers: [] }] } },
  ]) {
    const result = await send("", owner, { action: "publish", snapshot: { ...snapshot, ...extra } });
    expect(result.status).toBe(400);
  }
  const raw = await db.prepare("SELECT snapshot FROM tt_wrapped_shares WHERE share_id=?").bind(id).first<string>("snapshot");
  expect(JSON.parse(raw!)).toEqual(snapshot);
});

it("validates calendar lengths, totals, bounded fields and arrays and returns a detached copy", () => {
  const parsed = parseWrappedSnapshot(snapshot);
  expect(parsed).toEqual(snapshot);
  expect(parsed).not.toBe(snapshot);
  for (const value of [null, {}, 1, "x", undefined, []]) expect(parseWrappedSnapshot(value)).toBeNull();
  for (const patch of [
    { year: 2024 }, { year: 2101 }, { year: 2000, daily: snapshot.daily },
    { badge: "constructor" }, { lang: "all" }, { v: 2 }, { flows: Array(513).fill(snapshot.flows[0]) },
    { daily: [] }, { daily: Array(365).fill(1) }, { hourly: Array(24).fill(31) },
    { totals: { ...snapshot.totals, cache_hit_ratio: Infinity } },
    { totals: { ...snapshot.totals, cache_hit_ratio: 1.1 } },
    { totals: { ...snapshot.totals, conversations: 1.5 } },
    { flows: [{ ...snapshot.flows[0], tokens: -1 }] }, { flows: [null] },
    { community: { ...snapshot.community, to: "2026-02-29" } },
    { community: { ...snapshot.community, tools: Array(4).fill(snapshot.community.tools[0]) } },
  ]) expect(parseWrappedSnapshot({ ...snapshot, ...patch })).toBeNull();
  const nullable = { ...snapshot, flows: [{ source: null, model: null, tokens: 1 }] };
  expect(parseWrappedSnapshot(nullable)).toEqual(nullable);
});
