import { hourlySchema } from "./hourly-schema";
import historyWindows from "../../migrations/0050_community_history_windows.sql?raw";
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import hourly from "../../migrations/0002_hourly.sql?raw";
import auth from "../../migrations/0003_account_auth.sql?raw";
import devices from "../../migrations/0010_devices.sql?raw";
import billing from "../../migrations/0020_billing.sql?raw";
import rollup from "../../migrations/0032_report_rollup.sql?raw";
import cost from "../../migrations/0043_usage_cost_coverage.sql?raw";
import limits from "../../migrations/0058_device_limits.sql?raw";
import resetBanks from "../../migrations/0076_device_limit_reset_banks.sql?raw";
import usageSeparation from "../../migrations/0075_device_usage_separation.sql?raw";
import { issueSession, nonce } from "../src/auth";
import { dispatchBillingDevices } from "../src/devices";
import { digest } from "../src/device-store";
import api from "../src/index";
import { accountReport } from "../src/report-account";
import { shiftDay } from "../src/report-usage";

const db = env.DB;
const cfg = {
  DB: db, AUTH_ORIGIN: "https://qa.test", AUTH_SECRET: nonce(),
  TOKENTRACKER_BILLING_ENVIRONMENT: "sandbox" as const, LEADERBOARD_BLOCKED_USER_IDS: "",
};
const scope = "device_scope=single_if_free";
const day = new Date().toISOString().slice(0, 10);
const at = day + "T00:00:00.000000Z";
const sql = (query: string, ...args: (number | string)[]) => db.prepare(query).bind(...args);

beforeAll(async () => {
  for (const schema of [hourly, auth, devices, billing, rollup, cost, limits, resetBanks, usageSeparation, historyWindows]) {
    const source = schema.replace(/^--.*$/gm, "");
    const parts = schema === rollup ? source.split(/;\n+(?=CREATE |INSERT |$)/) : source.split(";");
    for (const statement of parts.filter((s) => s.trim())) await db.prepare(statement).run();
  }
  await hourlySchema(db);
  for (const environment of ["sandbox", "live"]) {
    await sql("INSERT INTO tokentracker_cloud_policy VALUES(?,'active','2020-01-01T00:00:00Z','hosted')",
      environment).run();
  }
});

async function owner() {
  const id = crypto.randomUUID();
  const user = { id, email: id + "@example.test", email_verified: 1, created_at: at, profile: "{}" };
  await sql("INSERT INTO tt_auth_accounts(id,email,email_verified,created_at) VALUES(?,?,1,?)",
    id, user.email, at).run();
  const session = await issueSession(new Request(cfg.AUTH_ORIGIN), cfg, user);
  return { id, jwt: (await session.json<{ accessToken: string }>()).accessToken };
}

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
async function serve(req: InstanceType<typeof IncomingRequest>, override: Partial<Env>) {
  const ctx = createExecutionContext();
  const response = await api.fetch!(req, { ...env, ...cfg, ...override }, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function read(jwt: string, kind: string, params = scope, override: Partial<Env> = {}) {
  const query = "from=" + day + "&to=" + day + "&day=" + day + "&weeks=1&tz=UTC&" + params;
  const req = new IncomingRequest(cfg.AUTH_ORIGIN + "/functions/tokentracker-account-" + kind + "?" + query,
    { headers: { Authorization: "Bearer " + jwt } });
  return serve(req, override);
}

async function post(token: string, kind: string, body: unknown, override: Partial<Env> = {}) {
  const req = new IncomingRequest(cfg.AUTH_ORIGIN + "/functions/tokentracker-" + kind, {
    method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify(body),
  });
  return serve(req, override);
}

async function machine(jwt: string, name = "Laptop") {
  const response = await post(jwt, "device-token-issue", { machine_id: crypto.randomUUID(), device_name: name });
  expect(response.status).toBe(200);
  return response.json<{ device_id: string; machine_id: string; token: string }>();
}

const snapshot = (seconds = -90) => ({
  captured_at: new Date(Date.now() + seconds * 1000).toISOString(),
  windows: [{ provider: "claude", window: "five_hour", used_percent: 42, reset_at: null, window_seconds: 18000 }],
});

async function trial(id: string, until: number) {
  await sql(`INSERT INTO tokentracker_cloud_accounts VALUES(?,'sandbox',datetime('now','-45 days'),?)
    ON CONFLICT(user_id,environment) DO UPDATE SET trial_ends_at=excluded.trial_ends_at`,
    id, new Date(Date.now() + until * 86400000).toISOString()).run();
}

async function usage(token: string, codex: number, cursor: number) {
  const bucket = (source: string, n: number, daysAgo = 0) => ({
    source, model: "gpt-5", hour_start: shiftDay(day, -daysAgo) + at.slice(10), total_tokens: n, input_tokens: n,
  });
  const result = await post(token, "ingest", {
    buckets: [bucket("codex", codex), bucket("cursor", cursor), bucket("trae-cn", 500),
      bucket("codex", 5, 1), bucket("codex", 4, 10)],
    account_session_states: [{
      source: "trae-cn", session_id: nonce(), model: "gpt-5", bucket_start: at, snapshot_verified_at: at,
      input_tokens: 100, cached_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0,
      reasoning_output_tokens: 0, total_tokens: 100,
    }],
  });
  expect(result.status).toBe(200);
}

async function twoMachines() {
  const { id, jwt } = await owner();
  await trial(id, 3);
  const first = await machine(jwt), second = await machine(jwt, "Desktop");
  await usage(first.token, 17, 3);
  await usage(second.token, 113, 97);
  for (const device of [first, second])
    expect((await post(device.token, "device-limits", snapshot())).status).toBe(200);
  return { id, jwt, first, second };
}

async function body(jwt: string, kind: string, extra = "") {
  const response = await read(jwt, kind, scope + extra);
  expect(response.status, kind).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  return response.json();
}

async function empty(jwt: string, extra = "") {
  expect(await body(jwt, "summary", extra)).toMatchObject({
    totals: { total_tokens: 0 }, rolling: { last_30d: { totals: { billable_total_tokens: 0 } } },
  });
  expect(await body(jwt, "devices", extra)).toMatchObject({ devices: [], account_sources: [] });
  expect(await body(jwt, "limits", extra)).toEqual({ devices: [] });
}

it("allows explicitly scoped free usage, preserving the unscoped Cloud gate", async () => {
  const { jwt } = await owner();
  const { token } = await machine(jwt);
  const ingest = await post(token, "ingest", { buckets: [
    { source: "codex", model: "gpt-5", hour_start: at, total_tokens: 17, input_tokens: 17 },
  ] });
  expect(ingest.status).toBe(200);
  expect((await read(jwt, "summary", "")).status).toBe(402);
  const response = await read(jwt, "summary");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ totals: { total_tokens: 17 } });
});

it("restricts every part of the annual report to the member's authorized machines", async () => {
  const { id, jwt, first, second } = await twoMachines();
  const year = day.slice(0, 4);
  const query = "&year=" + year;
  const extra = (shiftDay(day, -1).startsWith(year) ? 5 : 0) +
    (shiftDay(day, -10).startsWith(year) ? 4 : 0);
  const all = await body(jwt, "wrapped", query) as any;
  expect(all.hourly).toEqual([17 + 113 + 97 + 200 + 2 * extra, ...Array(23).fill(0)]);
  expect(all.devices).toHaveLength(2);
  expect(all.account_sources).toEqual([
    { source: "trae-cn", total_tokens: 200 }, { source: "cursor", total_tokens: 97 },
  ]);
  await trial(id, -31);
  expect((await read(jwt, "wrapped", query)).status).toBe(402);
  expect(await body(jwt, "wrapped", query)).toMatchObject({
    daily: [], sources: [], hourly: Array(24).fill(0), devices: [], account_sources: [],
  });
  await dispatchBillingDevices(db, id, "sandbox", "remove-device", { machine_id: second.machine_id });
  const single = await body(jwt, "wrapped", query) as any;
  expect(single).toMatchObject({
    devices: [{ id: first.device_id, total_tokens: 17 + extra }],
    hourly: [20 + extra, ...Array(23).fill(0)],
    account_sources: [{ source: "cursor", total_tokens: 3 }],
    sources: [
      { source: "codex", totals: { total_tokens: 17 + extra } },
      { source: "cursor", totals: { total_tokens: 3 } },
    ],
  });
  expect(single.daily.at(-1)).toMatchObject({ day, total_tokens: 20 });
});

it("accepts only authorized single-machine snapshots on the daily schedule", async () => {
  const { id, jwt } = await owner();
  const { token, device_id } = await machine(jwt);
  const sample = snapshot();
  const writes = await Promise.all([1, 2].map(async () =>
    (await post(token, "device-limits", sample)).json<{ updated: boolean; next_allowed_at: string }>()));
  expect(writes.map((w) => w.updated).sort()).toEqual([false, true]);
  const stamp = await sql("SELECT received_at FROM tokentracker_device_limits WHERE user_id=?", id).first<string>("received_at");
  expect(Date.parse(writes[0].next_allowed_at) - Date.parse(stamp!)).toBe(86400000);
  expect((await post(token, "device-limits", snapshot(-30))).status).toBe(429);
  expect((await read(jwt, "limits", "")).status).toBe(402);
  expect(await body(jwt, "limits")).toMatchObject({ devices: [{ device_id, ...sample }] });
  await sql("UPDATE tokentracker_devices SET revoked_at='now' WHERE id=?", device_id).run();
  expect((await post(token, "device-limits", snapshot(-20))).status).toBe(403);
  await empty(jwt);
});

it("returns empty usage and quotas with zero or multiple active machines, even with a valid device filter", async () => {
  await empty((await owner()).jwt);
  const { id, jwt, first } = await twoMachines();
  await sql("DELETE FROM tokentracker_cloud_accounts WHERE user_id=?", id).run();
  await empty(jwt);
  await empty(jwt, "&device_id=" + first.device_id);
  for (const kind of ["daily", "monthly", "hourly"])
    expect(await body(jwt, kind)).toMatchObject({ data: [] });
  expect(await body(jwt, "model-breakdown")).toMatchObject({ sources: [] });
  expect(await body(jwt, "heatmap", "&format=compact")).toMatchObject({ days: [], model_names: [] });
  expect((await post(first.token, "device-limits", snapshot(-10))).status).toBe(409);
  expect(await (await dispatchBillingDevices(db, id, "sandbox", "devices", {})).json())
    .toMatchObject({ machine_count: 2, machine_limit: 1, over_machine_limit: true });
});

it("limits every report and both rolling windows to the remaining physical machine after a pause", async () => {
  const { id, jwt, first, second } = await twoMachines();
  await trial(id, -31);
  expect((await read(jwt, "summary", "")).status).toBe(402);
  await empty(jwt);
  const paused = await dispatchBillingDevices(db, id, "sandbox", "remove-device", { machine_id: second.machine_id });
  expect(paused.status).toBe(200);
  expect((await post(second.token, "device-limits", snapshot())).status).toBe(401);
  expect(await body(jwt, "summary")).toMatchObject({
    totals: { total_tokens: 20 },
    rolling: { last_7d: { totals: { billable_total_tokens: 25 } }, last_30d: { totals: { billable_total_tokens: 29 } } },
  });
  for (const kind of ["daily", "monthly", "hourly"])
    expect(await body(jwt, kind)).toMatchObject({ data: [{ total_tokens: 20 }] });
  expect(await body(jwt, "model-breakdown")).toMatchObject({ sources: [
    { source: "codex", totals: { total_tokens: 17 } }, { source: "cursor", totals: { total_tokens: 3 } },
  ] });
  expect(await body(jwt, "heatmap", "&format=compact")).toMatchObject({ active_days: 2, max_value: 20 });
  expect(await body(jwt, "devices")).toMatchObject({
    devices: [{ id: first.device_id, total_tokens: 17 }], account_sources: [{ source: "cursor", total_tokens: 3 }],
  });
  expect(await body(jwt, "limits")).toMatchObject({ devices: [{ device_id: first.device_id }] });
  await empty(jwt, "&device_id=" + second.device_id);
  await sql("UPDATE tokentracker_device_limits SET received_at=datetime('now','-2 days') WHERE user_id=?", id).run();
  expect((await post(first.token, "device-limits", snapshot(-20))).status).toBe(200);
  await dispatchBillingDevices(db, id, "sandbox", "remove-device", { machine_id: first.machine_id });
  await empty(jwt);
});

it("keeps both sides of a rolling window scoped across mixed storage and a subsequent revocation", async () => {
  const { id, jwt, first, second } = await twoMachines();
  await trial(id, -31);
  await dispatchBillingDevices(db, id, "sandbox", "remove-device", { machine_id: second.machine_id });
  const middle = shiftDay(day, -1);
  async function summary(start: string, end: string) {
    const url = cfg.AUTH_ORIGIN + "/functions/tokentracker-account-summary?" +
      new URLSearchParams({ from: start, to: end, tz: "UTC", device_scope: "single_if_free" });
    const res = await serve(new IncomingRequest(url, { headers: { Authorization: "Bearer " + jwt } }), {});
    expect(res.status).toBe(200);
    return res.json();
  }
  const before = await summary(middle, middle);
  expect(before).toMatchObject({
    totals: { total_tokens: 5 },
    rolling: {
      last_7d: { active_days: 2, totals: { billable_total_tokens: 25 } },
      last_30d: { active_days: 3, totals: { billable_total_tokens: 29 } },
    },
  });
  const devices = await body(jwt, "devices");
  await sql(`INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE user_id=?
    AND (hour_start<? OR source='cursor')`, id, at).run();
  expect(await summary(middle, middle)).toEqual(before);
  expect(await body(jwt, "devices")).toEqual(devices);
  expect(await summary(shiftDay(day, -29), day)).toMatchObject({
    totals: { total_tokens: 29 }, rolling: { last_30d: { active_days: 3 } },
  });
  await sql("UPDATE tokentracker_devices SET revoked_at='now' WHERE id=?", first.device_id).run();
  expect(await summary(middle, middle)).toMatchObject({
    totals: { total_tokens: 0 }, rolling: { last_30d: { active_days: 0 } },
  });
});

it("preserves multi-machine subscriber and trial views, including the read-only grace window", async () => {
  const { id, jwt, first } = await twoMachines();
  const current = await body(jwt, "summary");
  // Codex across both computers, Cursor MAX across both uploads and two TRAE account sessions.
  expect(current).toMatchObject({ totals: { total_tokens: 17 + 113 + 97 + 200 } });
  expect(await (await read(jwt, "summary", "")).json()).toEqual(current);
  // An optional single-machine request must not remove an existing read entitlement.
  expect(await (await read(jwt, "summary", scope, { LEADERBOARD_BLOCKED_USER_IDS: undefined })).json()).toEqual(current);
  await trial(id, -1);
  expect(await body(jwt, "summary")).toEqual(current);
  expect((await post(first.token, "device-limits", snapshot(-2))).status).toBe(409);
  await db.batch([
    sql("INSERT INTO tokentracker_cloud_catalog VALUES(?,'USD',100,1,'fixed',1)", id),
    sql(`INSERT INTO tokentracker_cloud_orders(id,user_id,environment,request_id,provider,sku,currency,
      amount_cents,term_months,status,created_at,expires_at,billing_mode)
      VALUES(?1,?1,'sandbox',?1,'fixture',?1,'USD',100,1,'paid','now','later','fixed')`, id),
    sql(`INSERT INTO tokentracker_cloud_payments(id,order_id,user_id,provider,environment,transaction_id,currency,
      amount_cents,starts_at,ends_at,paid_at) VALUES(?1,?1,?1,'fixture','sandbox',?1,'USD',100,
      datetime('now','-1 day'),datetime('now','+29 days'),datetime('now','-1 day'))`, id),
  ]);
  expect(await body(jwt, "summary")).toEqual(current);
  expect((await read(jwt, "summary", "")).status).toBe(200);
});

it("never trusts a client-selected device, account, environment or unsupported membership", async () => {
  const { id, jwt } = await owner(), other = await owner();
  const own = await machine(jwt), foreign = await machine(other.jwt);
  await usage(own.token, 17, 3);
  await usage(foreign.token, 50, 200);
  await post(own.token, "device-limits", snapshot());
  for (const input of ["", "not-an-id", foreign.device_id, own.device_id + "&device_id=" + foreign.device_id])
    await empty(jwt, "&device_id=" + input);
  expect(await body(jwt, "summary", "&device_id=" + own.device_id + "&user_id=" + other.id))
    .toMatchObject({ totals: { total_tokens: 20 } });
  expect((await read(own.token, "summary")).status).toBe(401);
  expect((await read(jwt, "summary", scope, { LEADERBOARD_BLOCKED_USER_IDS: id })).status).toBe(403);
  expect((await read(jwt, "summary", scope, { TOKENTRACKER_BILLING_ENVIRONMENT: undefined })).status).toBe(503);
  expect((await read(jwt, "summary", scope + "&device_scope=all")).status).toBe(402);
  const req = new Request(cfg.AUTH_ORIGIN + "/?from=" + day + "&to=" + day + "&" + scope);
  for (const override of [{ phase: "preview" }, { status: "unknown" }, { machine_limit: 99 }]) {
    const result = await accountReport(req, db, id, "summary", {
      phase: "active", status: "free", machine_limit: 1, can_read_cloud: false, environment: "sandbox", ...override,
    });
    expect(result.status).toBe(402);
  }
});

it("keeps quotas separate by billing environment and excludes ambiguous hourly records", async () => {
  const { id, jwt } = await owner();
  const own = await machine(jwt);
  await usage(own.token, 17, 3);
  await post(own.token, "device-limits", snapshot());
  const live = { TOKENTRACKER_BILLING_ENVIRONMENT: "live" as const };
  expect(await (await read(jwt, "summary", scope, live)).json()).toMatchObject({ totals: { total_tokens: 0 } });
  expect(await (await read(jwt, "limits", scope, live)).json()).toEqual({ devices: [] });
  expect((await post(own.token, "device-limits", snapshot(-5), live)).status).toBe(401);
  const liveId = crypto.randomUUID();
  await db.batch([
    sql("INSERT INTO tokentracker_cloud_machines(id,user_id,environment,created_at) VALUES(?,?,'live',?)", liveId, id, at),
    sql("INSERT INTO tokentracker_cloud_machine_aliases VALUES(?,'live','device',?,?)", id, own.device_id, liveId),
  ]);
  expect(await body(jwt, "summary")).toMatchObject({ totals: { total_tokens: 0 } });
  expect(await body(jwt, "limits")).toMatchObject({ devices: [{ device_id: own.device_id }] });
  expect(await (await read(jwt, "limits", scope, live)).json()).toEqual({ devices: [] });
});

it("does not enroll machines from another environment or recreate missing slots on a quota upload", async () => {
  const { id, jwt } = await owner(), other = crypto.randomUUID();
  const own = await machine(jwt);
  await db.batch([
    sql("INSERT INTO tokentracker_devices(id,user_id,device_name,created_at) VALUES(?,?,'Live only',?)", other, id, at),
    sql("INSERT INTO tokentracker_cloud_machines(id,user_id,environment,created_at) VALUES(?,?,'live',?)", other, id, at),
    sql("INSERT INTO tokentracker_cloud_machine_aliases VALUES(?,'live','device',?,?)", id, other, other),
  ]);
  expect((await post(own.token, "device-limits", snapshot())).status).toBe(200);
  await sql("DELETE FROM tokentracker_cloud_machines WHERE user_id=? AND environment='sandbox'", id).run();
  expect((await post(own.token, "device-limits", snapshot(-1))).status).toBe(403);
  expect(await sql("SELECT count(*) AS n FROM tokentracker_cloud_machines WHERE user_id=? AND environment='sandbox'", id)
    .first("n")).toBe(0);
});

it("keeps multiple aliases in one physical slot and enforces a shared quota cooldown", async () => {
  const { id, jwt } = await owner(), alias = crypto.randomUUID(), token = nonce();
  const first = await machine(jwt);
  await usage(first.token, 17, 3);
  await db.batch([
    sql("INSERT INTO tokentracker_devices(id,user_id,device_name,created_at) VALUES(?,?,'Old name',?)", alias, id, at),
    sql("INSERT INTO tokentracker_cloud_machine_aliases VALUES(?,'sandbox','device',?,?)", id, alias, first.machine_id),
    sql(`INSERT INTO tokentracker_device_tokens(id,user_id,device_id,token_hash,cloud_environment,created_at)
      VALUES(?,?,?,?,'sandbox',?)`, crypto.randomUUID(), id, alias, await digest(token), at),
    sql("INSERT INTO tokentracker_device_machine(device_id,machine_cluster_id) VALUES(?,?),(?,?)", alias, id, first.device_id, id),
    sql(`INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,input_tokens,total_tokens,created_at,updated_at)
      VALUES(?1,?2,'codex','gpt-5',?3,12,12,?3,?3),(?1,?2,'cursor','gpt-5',?3,9,9,?3,?3)`, id, alias, at),
  ]);
  expect(await body(jwt, "summary")).toMatchObject({ totals: { total_tokens: 17 + 9 } });
  expect(await body(jwt, "summary", "&device_id=" + alias)).toMatchObject({ totals: { total_tokens: 12 + 9 } });
  await sql("UPDATE tokentracker_device_machine SET usage_separate_from=? WHERE device_id=?", at, alias).run();
  expect(await body(jwt, "summary")).toMatchObject({ totals: { total_tokens: 17 + 12 + 9 } });
  expect(await body(jwt, "summary", "&device_id=" + alias)).toMatchObject({ totals: { total_tokens: 12 + 9 } });
  expect((await post(first.token, "device-limits", snapshot())).status).toBe(200);
  expect((await post(token, "device-limits", snapshot(-20))).status).toBe(429);
  await sql("UPDATE tokentracker_device_limits SET received_at=datetime('now','-2 days') WHERE user_id=?", id).run();
  expect((await post(token, "device-limits", { ...snapshot(-5), windows: [] })).status).toBe(200);
  expect(await body(jwt, "limits")).toEqual({ devices: [] });
  expect(await body(jwt, "limits", "&device_id=" + first.device_id)).toEqual({ devices: [] });
});
