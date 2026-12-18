import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import hourly from "../../migrations/0002_hourly.sql?raw";
import auth from "../../migrations/0003_account_auth.sql?raw";
import legacy from "../../migrations/0004_legacy_identities.sql?raw";
import devices from "../../migrations/0010_devices.sql?raw";
import billing from "../../migrations/0020_billing.sql?raw";
import reports from "../../migrations/0030_public_reports.sql?raw";
import social from "../../migrations/0031_social_telemetry.sql?raw";
import rollup from "../../migrations/0032_report_rollup.sql?raw";
import moderation from "../../migrations/0034_report_moderation.sql?raw";
import ambiguous from "../../migrations/0041_auth_ambiguous_email.sql?raw";
import deletion from "../../migrations/0059_account_deletion.sql?raw";
import wrappedShares from "../../migrations/0077_wrapped_shares.sql?raw";
import shareDeletion from "../../migrations/0078_wrapped_share_deletion.sql?raw";
import { accountDeletionRoute } from "../src/account-deletion";
import { authError, getAccountId, issueSession, nonce, type Account } from "../src/auth";
import { dispatchAuth } from "../src/auth-router";

const db = env.DB;
const cfg = { DB: db, AUTH_SECRET: nonce(), AUTH_ORIGIN: "https://qa.test" };
const path = "/api/auth/account-deletion?client_type=mobile";
const confirmation = { confirmation: "DELETE" };
const sql = (source: string, ...args: string[]) => db.prepare(source).bind(...args);
const submit = (req: Request) => accountDeletionRoute(req, cfg, confirmation);
const queue = (id: string) => sql("SELECT * FROM tt_account_deletion_requests WHERE user_id=?", id).first();

beforeAll(async () => {
  for (const schema of [hourly, auth, legacy, devices, billing, reports, social, ambiguous]) {
    const rows = schema.replace(/^--.*$/gm, "").split(";").filter((s) => s.trim());
    await db.batch(rows.map((s) => db.prepare(s)));
  }
  for (const schema of [rollup, moderation, deletion, wrappedShares, shareDeletion]) {
    // Keep SQLite trigger bodies intact when applying the real migrations.
    const rows = schema.replace(/^--.*$/gm, "").split(/;\n+(?=CREATE |INSERT |$)/);
    for (const ddl of rows) {
      if (ddl.trim()) await db.prepare(ddl).run();
    }
  }
  await db.prepare("INSERT INTO tokentracker_cloud_policy VALUES('sandbox','preview',NULL,'hosted')").run();
});

async function signIn(account: Account) {
  const response = await issueSession(new Request(cfg.AUTH_ORIGIN + path), cfg, account);
  const { accessToken } = await response.json<{ accessToken: string }>();
  return new Request(cfg.AUTH_ORIGIN + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + accessToken },
    body: JSON.stringify(confirmation),
  });
}

async function owner() {
  const id = crypto.randomUUID();
  const account = {
    id, email: id + "@example.test", email_verified: 1,
    profile: "{}", created_at: new Date().toISOString(),
  };
  await sql("INSERT INTO tt_auth_accounts(id,email,email_verified,created_at) VALUES(?,?,1,?)",
    id, account.email, account.created_at).run();
  const req = await signIn(account);
  return { id, account, req };
}

async function seed(id: string) {
  await db.batch([
    sql("INSERT INTO tt_auth_exchange VALUES(?,'challenge',?,unixepoch()+120)", nonce(), id),
    sql("INSERT INTO tt_auth_reset_tokens VALUES(?,?,unixepoch()+300)", nonce(), id),
    sql("INSERT INTO tokentracker_devices(id,user_id,device_name,created_at) VALUES(?1,?1,'computer','now')", id),
    sql("INSERT INTO tokentracker_device_tokens(id,user_id,device_id,token_hash,created_at,cloud_environment) VALUES(?1,?1,?1,?2,'now','sandbox')", id, nonce()),
    sql("INSERT INTO tokentracker_device_codes(device_code,user_code,status,user_id,expires_at,created_at,cloud_environment) VALUES(?1,?1,'approved',?1,'later','now','sandbox')", id),
    sql("INSERT INTO tokentracker_user_settings(user_id,leaderboard_public,show_github_url,created_at,updated_at) VALUES(?,1,1,'now','now')", id),
    sql("INSERT INTO tokentracker_public_views VALUES(?,?,NULL,'now','now')", id, nonce()),
    sql("INSERT INTO tt_wrapped_shares VALUES(?,2026,lower(hex(randomblob(16))),'{}')", id),
    sql("INSERT INTO tokentracker_leaderboard_snapshots(user_id,period,from_day,to_day,rank,generated_at) VALUES(?,'week','day','day',1,'now')", id),
    sql("INSERT INTO tokentracker_hourly(user_id,device_id,source,hour_start,created_at,updated_at) VALUES(?1,?1,'tool','hour','now','now')", id),
    sql("INSERT INTO tokentracker_cloud_accounts(user_id,environment) VALUES(?,'sandbox')", id),
  ]);
}

async function state(id: string) {
  return sql(`SELECT
    (SELECT count(*) FROM tt_auth_sessions WHERE user_id=?1) AS sessions,
    (SELECT count(*) FROM tt_auth_exchange WHERE user_id=?1) AS exchanges,
    (SELECT count(*) FROM tt_auth_reset_tokens WHERE user_id=?1) AS resets,
    (SELECT count(*) FROM tokentracker_device_tokens WHERE user_id=?1 AND revoked_at IS NULL) AS tokens,
    (SELECT count(*) FROM tokentracker_device_codes WHERE user_id=?1 AND status='approved') AS grants,
    (SELECT count(*) FROM tokentracker_public_views WHERE user_id=?1 AND revoked_at IS NULL) AS links,
    (SELECT count(*) FROM tt_wrapped_shares WHERE user_id=?1) AS annualLinks,
    (SELECT count(*) FROM tokentracker_leaderboard_snapshots WHERE user_id=?1) AS snapshots,
    (SELECT count(*) FROM tokentracker_hourly WHERE user_id=?1) AS usage,
    (SELECT count(*) FROM tokentracker_cloud_accounts WHERE user_id=?1) AS billing,
    leaderboard_public,leaderboard_anonymous,show_github_url
    FROM tokentracker_user_settings WHERE user_id=?1`, id).first();
}

it("requires a mobile bearer, a JSON confirmation and no client-selected target", async () => {
  const { req, id } = await owner();
  const before = vi.fn(async () => null);
  for (const body of [{}, { confirmation: "delete" }, { ...confirmation, user_id: id },
    { ...confirmation, apple_code: "x" }, { ...confirmation, apple_nonce: null, apple_code: "" }]) {
    expect((await accountDeletionRoute(req, cfg, body, before))?.status).toBe(400);
  }
  const post = (suffix: string) =>
    new Request(cfg.AUTH_ORIGIN + suffix, { method: "POST", headers: req.headers });
  expect(await submit(post("/api/auth/logout"))).toBeNull();
  expect((await submit(new Request(req.url)))?.status).toBe(405);
  expect((await submit(post("/api/auth/account-deletion")))?.status).toBe(400);
  expect((await submit(post(path + "&user_id=" + id)))?.status).toBe(400);
  for (const [key, value, status] of [
    ["Content-Type", "text/plain", 400], ["Origin", "https://web.test", 403],
    ["Cookie", "token=fixture", 403], ["Authorization", "Bearer invalid", 401],
  ] as const) {
    const request = post(path);
    request.headers.set(key, value);
    expect((await accountDeletionRoute(request, cfg, confirmation, before))?.status).toBe(status);
  }
  expect(before).not.toHaveBeenCalled();
  expect(await queue(id)).toBeNull();
  expect(await getAccountId(req, cfg)).toBe(id);
});

it("routes mobile intake through shared auth limits and checks Apple linkage on the server", async () => {
  const routed = {
    ...cfg, AUTH_MIGRATION_KEY: nonce(),
    AUTH_LIMIT: { limit: async () => ({ success: true }) },
  };
  const { id, req } = await owner();
  const blocked = { ...routed, AUTH_LIMIT: { limit: async () => ({ success: false }) } };
  expect((await dispatchAuth(req.clone(), blocked))?.status).toBe(429);
  expect(await queue(id)).toBeNull();
  expect((await dispatchAuth(req, routed))?.status).toBe(202);
  const apple = await owner();
  await sql("INSERT INTO tt_auth_providers VALUES('apple',?,?)", nonce(), apple.id).run();
  const refused = await dispatchAuth(apple.req, routed);
  expect(refused?.status).toBe(403);
  expect(await refused?.json()).toMatchObject({ error: "apple_reauthentication_required" });
  expect(await queue(apple.id)).toBeNull();
  expect(await getAccountId(apple.req, cfg)).toBe(apple.id);
});

it("freezes only the caller, preserves history for processing and replays one receipt", async () => {
  const { id, req, account } = await owner();
  const otherSession = await signIn(account);
  const other = await owner();
  await seed(id);
  await seed(other.id);
  const unchanged = await state(other.id);
  const [first, second] = await Promise.all([submit(req), submit(req)]);
  expect(first?.status).toBe(202);
  expect(first?.headers.get("Cache-Control")).toBe("no-store");
  const result = await first!.json<{ request_id: string; requested_at: string; due_at: string }>();
  expect(result).toEqual({ ok: true, status: "pending", request_id: expect.any(String),
    requested_at: expect.any(String), due_at: expect.any(String) });
  expect(Date.parse(result.due_at) - Date.parse(result.requested_at)).toBe(30 * 86400000);
  expect(await second!.json()).toEqual(result);
  expect((await queue(id))?.request_id).toBe(result.request_id);
  expect(await state(id)).toEqual({
    sessions: 0, exchanges: 0, resets: 0, tokens: 0, grants: 0, links: 0, annualLinks: 0, snapshots: 0,
    usage: 1, billing: 1, leaderboard_public: 0, leaderboard_anonymous: 1, show_github_url: 0,
  });
  expect(await getAccountId(req, cfg)).toBeNull();
  expect((await submit(otherSession))?.status).toBe(401);
  expect((await issueSession(req, cfg, account)).status).toBe(401);
  expect(await state(other.id)).toEqual(unchanged);
  expect(await getAccountId(other.req, cfg)).toBe(other.id);
});

it("rejects late device approvals, active tokens and publication after intake", async () => {
  const { id, req } = await owner();
  await seed(id);
  expect((await submit(req))?.status).toBe(202);
  await expect(sql("UPDATE tokentracker_device_codes SET status='approved' WHERE user_id=?", id).run()).rejects.toThrow();
  await expect(sql("UPDATE tokentracker_user_settings SET leaderboard_public=1 WHERE user_id=?", id).run()).rejects.toThrow();
  await expect(sql("INSERT OR REPLACE INTO tokentracker_user_settings(user_id,leaderboard_public,created_at,updated_at) VALUES(?,1,'now','now')", id).run()).rejects.toThrow();
  await expect(sql("UPDATE tokentracker_public_views SET revoked_at=NULL WHERE user_id=?", id).run()).rejects.toThrow();
  await expect(sql("INSERT OR REPLACE INTO tokentracker_public_views VALUES(?,?,NULL,'now','now')", id, nonce()).run()).rejects.toThrow();
  await sql("UPDATE tokentracker_device_tokens SET revoked_at=NULL WHERE user_id=?", id).run();
  await sql("INSERT INTO tokentracker_device_tokens(id,user_id,device_id,token_hash,created_at,cloud_environment) VALUES(?1,?2,?2,?3,'now','sandbox')", nonce(), id, nonce()).run();
  await sql("INSERT INTO tokentracker_leaderboard_snapshots(user_id,period,from_day,to_day,rank,generated_at) VALUES(?,'week','day','day',1,'now')", id).run();
  await sql("INSERT INTO tt_wrapped_shares VALUES(?,2026,lower(hex(randomblob(16))),'{}')", id).run();
  expect(await state(id)).toMatchObject({ grants: 0, tokens: 0, links: 0, annualLinks: 0, snapshots: 0, leaderboard_public: 0 });
});

it("leaves credentials intact on provider rejection and never repeats a completed revocation", async () => {
  const { id, req } = await owner();
  await sql("INSERT INTO tt_auth_providers VALUES('apple',?,?)", nonce(), id).run();
  const body = { ...confirmation, apple_code: nonce(), apple_nonce: nonce() };
  expect((await submit(req))?.status).toBe(403);
  const refuse = async () => authError("Apple authorization required", 403);
  expect((await accountDeletionRoute(req, cfg, body, refuse))?.status).toBe(403);
  expect(await getAccountId(req, cfg)).toBe(id);
  expect(await queue(id)).toBeNull();
  const accept = vi.fn(async () => null);
  expect((await accountDeletionRoute(req, cfg, body, accept))?.status).toBe(202);
  expect((await accountDeletionRoute(req, cfg, body, accept))?.status).toBe(202);
  expect(accept).toHaveBeenCalledExactlyOnceWith(id);
});

it("does not enqueue on a session revoked during provider verification", async () => {
  const { id, req } = await owner();
  const response = await accountDeletionRoute(req, cfg, confirmation, async () => {
    await sql("DELETE FROM tt_auth_sessions WHERE user_id=?", id).run();
    return null;
  });
  expect(response?.status).toBe(401);
  expect(await queue(id)).toBeNull();
});

it("prevents an older identity bridge from starting a deletion or reopening a pending account", async () => {
  const { id, req } = await owner();
  const bridge = {
    ...cfg, LEGACY_AUTH_ENABLED: "1", LEGACY_AUTH_MODE: "parallel",
    LEGACY_AUTH_EXPIRES_AT: String(Math.floor(Date.now() / 1000) + 3600),
    LEGACY_AUTH_ORIGIN: "https://bridge.test", LEGACY_AUTH_ANON_KEY: nonce(),
  };
  const old = new Request(req.url, { method: "POST", headers: req.headers });
  old.headers.set("Authorization", "Bearer synthetic.legacy.fixture");
  const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ user: { id } }));
  try {
    expect(await getAccountId(old, bridge)).toBe(id);
    expect((await accountDeletionRoute(old, bridge, confirmation))?.status).toBe(401);
    expect(await queue(id)).toBeNull();
    expect((await submit(req))?.status).toBe(202);
    expect(await getAccountId(old, bridge)).toBeNull();
  } finally {
    upstream.mockRestore();
  }
});

it("rolls back the entire request if even the last removal fails", async () => {
  const { id, req } = await owner();
  await seed(id);
  const original = await state(id);
  await db.prepare(`CREATE TRIGGER fail_last BEFORE DELETE ON tokentracker_leaderboard_snapshots
    BEGIN SELECT RAISE(ABORT, 'fixture'); END`).run();
  try {
    expect((await submit(req))?.status).toBe(503);
    expect(await queue(id)).toBeNull();
    expect(await getAccountId(req, cfg)).toBe(id);
    expect(await state(id)).toEqual(original);
  } finally {
    await db.prepare("DROP TRIGGER fail_last").run();
  }
});

it("only closes processed cases and discards account references from the final receipt", async () => {
  const { id, req } = await owner();
  await db.batch([
    sql("INSERT INTO tokentracker_cloud_catalog VALUES(?,'USD',100,1,'recurring',1)", id),
    sql(`INSERT INTO tokentracker_cloud_orders(id,user_id,environment,request_id,provider,sku,currency,
      amount_cents,term_months,status,created_at,expires_at,billing_mode)
      VALUES(?1,?1,'sandbox',?1,'fixture',?1,'USD',100,1,'paid','now','later','recurring')`, id),
    sql("INSERT INTO tokentracker_cloud_subscriptions VALUES('fixture','sandbox',?1,?1,?1,'active',0,'now','later')", id),
  ]);
  const result = await (await submit(req))!.json<{ request_id: string }>();
  const close = () => sql(`UPDATE tt_account_deletion_requests SET status='completed',
    completed_at=datetime('now'),confirmation_ref='case-123',user_id=NULL,session_digest=NULL
    WHERE user_id=? AND request_id=? AND status='pending'`, id, result.request_id).run();
  await expect(close()).rejects.toThrow();
  await sql("DELETE FROM tt_auth_accounts WHERE id=?", id).run();
  await expect(close()).rejects.toThrow();
  await sql("DELETE FROM tokentracker_user_settings WHERE user_id=?", id).run();
  await expect(close()).rejects.toThrow();
  await sql("UPDATE tokentracker_cloud_subscriptions SET cancel_at_period_end=1 WHERE user_id=?", id).run();
  expect((await close()).meta.changes).toBe(1);
  expect((await close()).meta.changes).toBe(0);
  expect(await sql("SELECT status FROM tokentracker_cloud_orders WHERE user_id=?", id).first("status")).toBe("paid");
  expect(await queue(id)).toBeNull();
  expect(await sql("SELECT * FROM tt_account_deletion_requests WHERE request_id=?", result.request_id).first())
    .toMatchObject({ status: "completed", user_id: null, session_digest: null, confirmation_ref: "case-123" });
});
