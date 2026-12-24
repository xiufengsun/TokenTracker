import { hourlySchema, installInvalidation } from "./hourly-schema";
import snapshotOwner from "../../migrations/0083_snapshot_owner.sql?raw";
import resetScope from "../../migrations/0054_live_reset_token_scope.sql?raw";
import historyWindows from "../../migrations/0050_community_history_windows.sql?raw";
import limitsSchema from "../../migrations/0058_device_limits.sql?raw";
import resetBanks from "../../migrations/0076_device_limit_reset_banks.sql?raw";
import { dispatchReports } from "../src/reports";
import costSchema from "../../migrations/0043_usage_cost_coverage.sql?raw";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import hourly from "../../migrations/0002_hourly.sql?raw";
import auth from "../../migrations/0003_account_auth.sql?raw";
import schema from "../../migrations/0010_devices.sql?raw";
import usageSeparation from "../../migrations/0075_device_usage_separation.sql?raw";
import resets from "../../migrations/0011_device_resets.sql?raw";
import rollups from "../../migrations/0032_report_rollup.sql?raw";
import reports from "../../migrations/0030_public_reports.sql?raw";
import guards from "../../migrations/0040_device_reset_snapshot_guards.sql?raw";
import guardsAfterReset from "../../migrations/0055_device_reset_snapshot_guards_after_reset.sql?raw";
import billing from "../../migrations/0020_billing.sql?raw";
import { dispatchDevice, dispatchBillingDevices } from "../src/devices";
import { issueSession } from "../src/auth";

const ctx = {
  ...env,
  DB: env.DB,
  TOKENTRACKER_BILLING_ENVIRONMENT: "sandbox",
  LEADERBOARD_BLOCKED_USER_IDS: "",
  AUTH_SECRET: "an-isolated-worker-test-key-not-for-deployment",
  AUTH_ORIGIN: "https://test.local",
};
const at = "2026-11-22T01:00:00Z";
async function start(uid: string) {
  const user = {
    id: uid,
    email: uid + "@example.test",
    email_verified: 1,
    profile: "{}",
    created_at: at,
  };
  await env.DB.prepare(
    "INSERT INTO tt_auth_accounts(id,email,email_verified,created_at) VALUES(?,?,1,?)",
  )
    .bind(uid, user.email, at)
    .run();
  const response = await issueSession(
    new Request("https://test.local"),
    ctx,
    user,
  );
  return (await response.json<{ accessToken: string }>()).accessToken;
}
async function post(
  route: string,
  body: unknown,
  bearer?: string,
  override?: Partial<typeof ctx>,
) {
  const req = new Request(
    "https://test.local/functions/tokentracker-" + route,
    {
      method: "POST",
      body: JSON.stringify(body),
      headers: bearer ? { Authorization: "Bearer " + bearer } : {},
    },
  );
  const res = await dispatchDevice(req, { ...ctx, ...override });
  if (!res) throw new Error("Missing route " + route);
  return res;
}
function bucket(total: number, conversations = 1) {
  return {
    hour_start: at,
    source: "codex",
    model: "gpt",
    input_tokens: total,
    total_tokens: total,
    conversation_count: conversations,
    user_id: "untrusted-client-id",
    device_id: "untrusted-device",
  };
}
describe("Worker device flow and ingest", () => {
  beforeAll(async () => {
    for (const sql of [hourly, auth, schema, resets, billing, reports, snapshotOwner, limitsSchema, resetBanks, usageSeparation, historyWindows]) {
      for (const statement of sql
        .replace(/^--.*$/gm, "")
        .split(";")
        .filter((s) => s.trim()))
        await env.DB.prepare(statement).run();
    }
    for (const ddl of resetScope.trim().split(/;\s*(?=CREATE |INSERT OR IGNORE INTO device_reset_scope_build|$)/)) {
      if(ddl.trim()) await env.DB.prepare(ddl).run();
    }
    // The migration contains SQLite trigger bodies; keep each BEGIN ... END intact.
    const rollupStatements = rollups
      .trim()
      .split(
        /;\s*(?=CREATE |INSERT OR IGNORE INTO report_dirty_days SELECT DISTINCT substr\(hour_start,1,10\) FROM tokentracker_hourly;|$)/,
      );
    for (const statement of rollupStatements.filter((s) => s.trim()))
      await env.DB.prepare(statement).run();
  for(const ddl of costSchema.replace(/^--.*$/gm,"").split(";").filter(v=>v.trim())) await env.DB.prepare(ddl).run();
    await hourlySchema(env.DB);
    await installInvalidation(env.DB, true);
    for (const trigger of guards
      .slice(guards.indexOf("CREATE TRIGGER"))
      .trim()
      .split(/(?=CREATE TRIGGER)/)) {
      await env.DB.prepare(trigger).run();
    }
    for (const trigger of guardsAfterReset
      .split(/(?=CREATE TRIGGER|DROP TRIGGER)/)
      .map((s) => s.trim())
      .filter((s) => s.startsWith("CREATE TRIGGER") || s.startsWith("DROP TRIGGER"))) {
      await env.DB.prepare(trigger.replace(/;\s*$/, "")).run();
    }
    await env.DB.prepare(
      "INSERT INTO tokentracker_cloud_policy VALUES ('sandbox','active','2020-01-01T00:00:00Z','hosted')",
    ).run();
  });
  it("binds a CLI grant to its signed-in owner, applies quotas, and uploads with the issued token", async () => {
    const owner = await start("owner"),
      other = await start("other");
    const response = await post("device-flow-authorize", {
      client_info: "darwin my-mac",
      machine_id: "persistent-id",
    });
    const pair = await response.json<{
      user_code: string;
      device_code: string;
    }>();
    expect(pair.device_code).toHaveLength(64);
    expect(await (await post("device-flow-poll", pair)).json()).toMatchObject({
      status: "pending",
    });
    expect((await post("device-flow-grant", pair)).status).toBe(401);
    expect(
      await (await post("device-flow-grant", pair, owner)).json(),
    ).toMatchObject({ ok: true, status: "approved" });
    expect((await post("device-flow-grant", pair, other)).status).toBe(409);
    const approved = await (
      await post("device-flow-poll", pair)
    ).json<{
      status: string;
      user_id: string;
      device_token: string;
      device_id: string;
    }>();
    expect(approved).toMatchObject({ status: "approved", user_id: "owner" });
    expect(
      (
        await post(
          "device-rename",
          { device_id: approved.device_id, device_name: "private" },
          other,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await post(
          "device-rename",
          { device_id: approved.device_id, device_name: "my name" },
          owner,
        )
      ).status,
    ).toBe(200);
    const repeated = await (
      await post("device-flow-poll", pair)
    ).json<{ device_token: string; device_id: string }>();
    expect(repeated.device_id).toBe(approved.device_id);
    expect(repeated.device_token).not.toBe(approved.device_token);
    const data = {
      buckets: [bucket(45), bucket(90, 2), bucket(90, 3)],
      upload_id: crypto.randomUUID(),
    };
    expect((await post("ingest", data, approved.device_token)).status).toBe(
      401,
    );
    const first = await (
      await post("ingest", data, repeated.device_token)
    ).json();
    expect(first).toMatchObject({
      ok: true,
      inserted: 1,
      upload_scope: "community",
      membership: { status: "free", machine_limit: 1 },
    });
    const latest = () =>
      env.DB.prepare(
        "SELECT user_id,device_id,total_tokens,conversations FROM tokentracker_hourly",
      ).all();
    expect((await latest()).results).toEqual([
      {
        user_id: "owner",
        device_id: approved.device_id,
        total_tokens: 90,
        conversations: 3,
      },
    ]);
    expect((await post("ingest", data, repeated.device_token)).status).toBe(
      200,
    );
    expect(
      (
        await post(
          "ingest",
          { ...data, buckets: [bucket(60)] },
          repeated.device_token,
        )
      ).status,
    ).toBe(200);
    expect((await latest()).results[0].total_tokens).toBe(60);
    const throttle = await post(
      "ingest",
      { ...data, upload_id: crypto.randomUUID() },
      repeated.device_token,
    );
    expect(throttle.status).toBe(429);
    expect(Number(throttle.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(
      (
        await post(
          "device-token-issue",
          { machine_id: "other-machine", device_name: "another" },
          owner,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await post("ingest", data, repeated.device_token, {
          LEADERBOARD_BLOCKED_USER_IDS: "owner",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await post("ingest", data, repeated.device_token, {
          TOKENTRACKER_BILLING_ENVIRONMENT: "live",
        })
      ).status,
    ).toBe(401);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM device_write_guard",
      ).first("n"),
    ).toBe(0);
  });

  it("restores a packed key before a correction and preserves the original creation time", async () => {
    const owner = await start("archive-owner");
    const issued = await post("device-token-issue", { machine_id: "archive-machine" }, owner);
    const { token } = await issued.json<{ token: string }>();
    const upload_id = crypto.randomUUID();
    const send = (n: number) => post("ingest", { upload_id, buckets: [bucket(n)] }, token);
    expect((await send(42)).status).toBe(200);
    const row = () => env.DB.prepare("SELECT created_at,updated_at,total_tokens FROM hourly_usage WHERE user_id='archive-owner'").all();
    const original = (await row()).results;
    const pack = () => env.DB.prepare("INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE user_id='archive-owner'").run();
    await pack();
    expect((await send(42)).status).toBe(200);
    expect((await row()).results).toEqual(original);
    await pack();
    expect((await send(0)).status).toBe(200);
    expect((await row()).results).toMatchObject([{ created_at: original[0].created_at, total_tokens: 0 }]);
    expect(await env.DB.prepare("SELECT 1 FROM hourly_series WHERE user_id='archive-owner'").first()).toBeNull();
  });

  it("leaves unchanged packed hours archived in a new window but reopens corrections and ties", async () => {
    const owner = await start("churn-owner");
    const issued = await post("device-token-issue", { machine_id: "churn-machine" }, owner);
    const { token } = await issued.json<{ token: string }>();
    let written = 0;
    const DB = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        const results = await env.DB.batch(statements);
        for (const { meta } of results) written += meta.rows_written;
        return results;
      },
    } as D1Database;
    const upload = async (buckets: Record<string, unknown>[]) => {
      // Admit a separate upload window every time.
      await env.DB.prepare(`UPDATE tokentracker_cloud_machines SET last_upload_at='2020-01-01T00:00:00.000000Z',
        upload_window_until=NULL,upload_id=NULL WHERE user_id='churn-owner'`).run();
      written = 0;
      const res = await post("ingest", { upload_id: crypto.randomUUID(), buckets }, token, { DB });
      expect(await res.json()).toMatchObject({ ok: true, inserted: buckets.length });
      return written;
    };
    const pack = () => env.DB.prepare("INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE user_id='churn-owner'").run();
    const hot = () => env.DB.prepare("SELECT count(*) n FROM tokentracker_hourly WHERE user_id='churn-owner' AND device_id<>'peer'").first("n");
    const all = async () => (await env.DB.prepare("SELECT * FROM hourly_usage WHERE user_id='churn-owner' ORDER BY device_id,hour_start").all()).results;
    const rows = Array.from({ length: 50 }, (_, i) => ({
      ...bucket(42 + i), total_cost_usd: 0.5, hour_start: new Date(Date.parse(at) - i * 1_800_000).toISOString(),
    }));
    await upload(rows);
    await pack();
    const before = await all();
    expect(await upload(rows)).toBeLessThanOrEqual(2);
    expect(await hot()).toBe(0);
    expect(await all()).toEqual(before);

    // Every stored value counts, including one that leaves the total unchanged.
    await upload([{ ...rows[0], total_cost_usd: 0.75 }, rows[1], { ...rows[2], input_tokens: 3, total_tokens: 3 }]);
    expect(await hot()).toBe(2);
    expect(await all()).toHaveLength(50);
    expect((await all()).filter((r) => r.total_cost_usd === "0.75" || r.total_tokens === 3)).toHaveLength(2);
    await pack();

    // A second device at the same hour can still lose a tie on updated_at.
    await env.DB.prepare(`INSERT INTO tokentracker_hourly SELECT user_id,'peer',source,model,hour_start,input_tokens,
      cached_input_tokens,cache_creation_input_tokens,output_tokens,reasoning_output_tokens,total_tokens,billable_total_tokens,
      conversations,created_at,updated_at,total_cost_usd,cost_coverage FROM hourly_archive
      WHERE user_id='churn-owner' AND total_tokens=43`).run();
    for (const packed of [false, true]) {
      if (packed) await pack();
      await upload([rows[1], rows[5]]);
      expect(await hot()).toBe(1);
    }
  });

  it("bounds D1 writes on retries without losing corrections or cross-device ties", async () => {
    const owner = await start("replay-owner");
    const issued = await post("device-token-issue", {
      machine_id: "replay-machine", device_name: "replay",
    }, owner);
    const { token, device_id } = await issued.json<{ token: string; device_id: string }>();
    const upload_id = crypto.randomUUID();
    let written = 0;
    const measured = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        const results = await env.DB.batch(statements);
        for (const { meta } of results) written += meta.rows_written;
        return results;
      },
    } as D1Database;
    const upload = async (buckets: Record<string, unknown>[], id: string | null = upload_id) => {
      written = 0;
      const res = await post("ingest", { upload_id: id, buckets }, token, { DB: measured });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, inserted: buckets.length, skipped: 0 });
      return written;
    };
    const rows = Array.from({ length: 200 }, (_, i) => ({
      ...bucket(42 + i), hour_start: new Date(Date.parse(at) - i * 1_800_000).toISOString(),
    }));
    const state = () => env.DB.prepare(
      "SELECT input_tokens,output_tokens,total_tokens,conversations,total_cost_usd,updated_at FROM tokentracker_hourly WHERE device_id=? ORDER BY hour_start DESC LIMIT 1",
    ).bind(device_id).first();

    // The incremental schema also records one affected owner per changed day.
    const writes = await upload(rows);
    const owners = await env.DB.prepare("SELECT count(*) n FROM report_changed_accounts WHERE user_id='replay-owner'").first<number>("n");
    expect(owners).toBeLessThanOrEqual(new Set(rows.map((r) => r.hour_start.slice(0, 10))).size);
    expect(writes - Number(owners)).toBeLessThanOrEqual(rows.length * 5 + 7);
    const first = await state();
    expect(await upload(rows)).toBe(1);
    expect(await state()).toEqual(first);
    expect(await env.DB.prepare("SELECT upload_batch_count FROM tokentracker_cloud_machines WHERE upload_id=?")
      .bind(upload_id).first("upload_batch_count")).toBe(2);

    // Preserve the existing total_tokens index entry for counter-only corrections.
    const split = rows.map((row) => ({ ...row, input_tokens: row.total_tokens - 1, output_tokens: 1 }));
    expect(await upload(split)).toBe(2 * rows.length + 1);
    expect(await state()).toMatchObject({ total_tokens: 42, input_tokens: 41, output_tokens: 1 });
    const mixed = [split[0], rows[1], { ...rows[2], input_tokens: 3, total_tokens: 3 }];
    expect(await upload(mixed)).toBe(1 + 2 + 3);
    expect(await upload(mixed)).toBe(1);

    await upload([{ ...bucket(42, 2), input_tokens: 39, output_tokens: 3, total_cost_usd: 0.75 }]);
    expect(await state()).toMatchObject({
      total_tokens: 42, input_tokens: 39, output_tokens: 3, conversations: 2, total_cost_usd: "0.75",
    });
    await upload([bucket(0)]);
    expect(await state()).toMatchObject({ total_tokens: 0, input_tokens: 0 });

    // Another device can win an equal-total tie on updated_at.
    await env.DB.prepare(`INSERT INTO tokentracker_hourly (user_id,device_id,source,model,hour_start,total_tokens,created_at,updated_at)
      SELECT user_id,'peer',source,model,hour_start,total_tokens,created_at,updated_at
      FROM tokentracker_hourly WHERE device_id=? ORDER BY hour_start DESC LIMIT 1`).bind(device_id).run();
    expect(await upload([bucket(0)])).toBeGreaterThan(1);
    await env.DB.prepare("DELETE FROM tokentracker_hourly WHERE user_id='replay-owner' AND device_id='peer'").run();

    // An identical historical observation from before this window must still be reviewed.
    await env.DB.prepare("UPDATE tokentracker_hourly SET updated_at=? WHERE device_id=?").bind(at, device_id).run();
    expect(await upload([bucket(0)])).toBeGreaterThan(1);
    expect((await state())?.updated_at).not.toBe(at);
    // Some older clients send no upload ID. Do not infer idempotency from two NULLs.
    await env.DB.prepare("UPDATE tokentracker_cloud_machines SET upload_id=NULL WHERE upload_id=?")
      .bind(upload_id).run();
    expect(await upload([bucket(0)], null)).toBeGreaterThan(1);
  });

  it("refreshes snapshot ranks without rewriting the owner lookup index", async () => {
    await env.DB.prepare(`INSERT INTO tokentracker_leaderboard_snapshots
      (period,from_day,to_day,user_id,rank,generated_at)
      VALUES ('week','2026-11-16','2026-11-22','replay-owner',2,?)`).bind(at).run();
    const refresh = await env.DB.prepare(`UPDATE tokentracker_leaderboard_snapshots
      SET generated_at=?,rank=1 WHERE user_id='replay-owner'`).bind("2026-11-22T02:00:00Z").run();
    expect(refresh.meta.changes).toBe(1);
    expect(refresh.meta.rows_written).toBe(2);
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT 1
      FROM tokentracker_leaderboard_snapshots WHERE user_id=? LIMIT 1`).bind("replay-owner").all();
    expect(plan.results.some((row) => String(row.detail).includes("snapshot_owner"))).toBe(true);
  });

  it("atomically handles concurrent admissions and newer/older account session replays", async () => {
    const owner = await start("concurrent");
    const responses = await Promise.all(
      ["machine-a", "machine-b"].map((machine_id) =>
        post(
          "device-token-issue",
          { machine_id, device_name: machine_id },
          owner,
        ),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const { token } = await responses
      .find((r) => r.ok)!
      .json<{ token: string }>();
    const snapshot = {
      source: "trae-cn",
      session_id: "one",
      model: "model-a",
      bucket_start: at,
      snapshot_verified_at: at,
      input_tokens: 90,
      cached_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      output_tokens: 0,
      total_tokens: 90,
    };
    const upload_id = crypto.randomUUID();
    const write = (state: typeof snapshot) =>
      post("ingest", { upload_id, account_session_states: [state] }, token);
    expect((await write(snapshot)).status).toBe(200);
    const changed = {
      ...snapshot,
      model: "model-b",
      input_tokens: 50,
      total_tokens: 50,
      snapshot_verified_at: "2026-11-22T02:00:00Z",
    };
    // Within one payload, the last element can be older than the first.
    expect((await post("ingest",{upload_id,account_session_states:[changed,snapshot]},token)).status).toBe(200);
    expect((await write(snapshot)).status).toBe(200);
    expect(
      (
        await env.DB.prepare(
          "SELECT model,total_tokens FROM tokentracker_account_session_states",
        ).all()
      ).results,
    ).toEqual([{ model: "model-b", total_tokens: 50 }]);
    expect((await write({ ...snapshot, input_tokens: 45 })).status).toBe(400);
    await env.DB.prepare(
      "UPDATE tokentracker_cloud_machines SET status='paused'",
    ).run();
    expect((await write(snapshot)).status).toBe(403);
  });
  it("resets only the owning slot, revokes prior tokens, and protects snapshots during rebuild", async () => {
    const owner = await start("reset-owner"),
      other = await start("reset-other");
    const issue = async (key: string) =>
      (
        await post(
          "device-token-issue",
          { machine_id: "reset-host-1", device_name: "reset" },
          key,
        )
      ).json<{ token: string; device_id: string }>();
    const a = await issue(owner),
      b = await issue(other);
    const upload = { upload_id: crypto.randomUUID(), buckets: [bucket(15)] };
    expect((await post("ingest", upload, a.token)).status).toBe(200);
    expect((await post("ingest", upload, b.token)).status).toBe(200);
    await env.DB.prepare("INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE user_id='reset-owner'").run();
    const writeRank = () =>
      env.DB.prepare(
        `INSERT INTO tokentracker_leaderboard_snapshots(user_id,period,from_day,to_day,rank,generated_at)
      VALUES ('reset-owner','total','2026-01-01','2026-11-22',1,'2026-11-01T00:00:00Z')`,
      ).run();
    await writeRank();
    const operation_id = crypto.randomUUID();
    const reset = { action: "reset", device_id: a.device_id, operation_id };
    const owned = await (await post("device-usage-reset", reset, owner)).json();
    expect(owned).toMatchObject({ ok: true, status: "reset", removed_rows: 1 });
    expect(await env.DB.prepare("SELECT 1 FROM hourly_series WHERE user_id='reset-owner'").first()).toBeNull();
    expect(
      await (await post("device-usage-reset", reset, owner)).json(),
    ).toEqual(owned);
    expect(
      (
        await post(
          "device-usage-reset",
          { ...reset, operation_id: crypto.randomUUID() },
          owner,
        )
      ).status,
    ).toBe(409);
    expect((await post("device-usage-reset", reset, other)).status).toBe(409);
    expect((await post("ingest", upload, a.token)).status).toBe(401);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM tokentracker_hourly WHERE user_id='reset-other'",
      ).first("n"),
    ).toBe(1);
    expect((await writeRank()).meta.changes).toBe(0);
    const freshAt = new Date(Date.now() + 60_000).toISOString();
    const writeFresh = () =>
      env.DB.prepare(
        `INSERT INTO tokentracker_leaderboard_snapshots(user_id,period,from_day,to_day,rank,generated_at)
      VALUES ('reset-owner','week','2026-11-16','2026-11-22',1,?)`,
      )
        .bind(freshAt)
        .run();
    // A cron snapshot after reset_at must land even while status is still 'reset'.
    expect((await writeFresh()).meta.changes).toBe(1);
    const refresh = { action: "refresh", operation_id };
    expect((await post("device-usage-reset", refresh, b.token)).status).toBe(
      404,
    );
    const again = await issue(owner);
    expect((await post("ingest", upload, again.token)).status).toBe(200);
    const done = await (
      await post("device-usage-reset", refresh, again.token)
    ).json();
    expect(done).toMatchObject({
      ok: true,
      status: "complete",
      removed_rows: 1,
    });
    expect(
      await (await post("device-usage-reset", refresh, again.token)).json(),
    ).toEqual(done);
    expect((await writeRank()).meta.changes).toBe(0);
  });

  it("lists, pauses, resumes, and reissues credentials only for the owning account", async () => {
    const uid = "slot-owner",
      account = await start(uid);
    const identify = {
      machine_id: "slot-native-id",
      device_name: "test",
      platform: "mac",
    };
    const first = await (
      await post("device-token-issue", identify, account)
    ).json<{ token: string; machine_id: string; device_id: string }>();
    const manage = (
      id: string,
      action: string,
      body: Record<string, unknown>,
    ) => dispatchBillingDevices(env.DB, id, "sandbox", action, body);
    expect(
      await (
        await manage(uid, "devices", {
          current_machine_id: identify.machine_id,
        })
      ).json(),
    ).toMatchObject({
      machines: [
        { is_current: true, machine_id: first.machine_id, status: "active" },
      ],
      machine_count: 1,
    });
    expect(
      (
        await manage("slot-stranger", "remove-device", {
          machine_id: first.machine_id,
        })
      ).status,
    ).toBe(404);
    const paused = await (
      await manage(uid, "remove-device", { machine_id: first.machine_id })
    ).json();
    expect(paused).toMatchObject({ ok: true, machine_count: 0 });
    expect(
      (await post("ingest", { buckets: [bucket(2)] }, first.token)).status,
    ).toBe(401);
    expect((await post("device-token-issue", identify, account)).status).toBe(
      403,
    );
    expect(
      await (
        await manage(uid, "resume-device", { machine_id: first.machine_id })
      ).json(),
    ).toMatchObject({ ok: true, machine_count: 1 });
    expect(
      await (await post("device-token-issue", identify, account)).json(),
    ).toMatchObject({
      device_id: first.device_id,
      machine_id: first.machine_id,
    });
  });

  it("merges an imported legacy device, preserving larger historical versions and moving its tokens", async () => {
    const uid = "legacy-adoption",
      account = await start(uid);
    const canonical = await (
      await post(
        "device-token-issue",
        {
          machine_id: "stable-machine",
          device_name: "current",
          platform: "cli",
        },
        account,
      )
    ).json<{ device_id: string; token: string }>();
    const legacy = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO tokentracker_devices(id,user_id,device_name,platform,created_at) VALUES(?,?,?,'cli',?)",
    )
      .bind(legacy, uid, "old-host", at)
      .run();
    await env.DB.prepare(
      "INSERT INTO tokentracker_device_tokens(id,user_id,device_id,token_hash,created_at,cloud_environment) VALUES(?,?,?,'oldhash',?,'sandbox')",
    )
      .bind(crypto.randomUUID(), uid, legacy, at)
      .run();
    const datum={version:1,reported_usd:0.25,reported_events:1,missing_events:0,allocated_events:0,origins:["grok_usd"],unreported_tokens:{
      input_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,output_tokens:0,reasoning_output_tokens:0}};
    for (const [device, total] of [[canonical.device_id,41],[legacy,60]] as const) {
      await env.DB.prepare("INSERT INTO tokentracker_hourly(user_id,device_id,hour_start,source,model,total_tokens,created_at,updated_at,total_cost_usd,cost_coverage) VALUES(?,?,?,'grok','grok-4.7',?,?,?,?,?)")
        .bind(uid,device,at.replace('Z','.000000Z'),total,at,at,device===legacy?"0.25":"0",device===legacy?JSON.stringify(datum):null).run();
    }
    await env.DB.prepare("INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE user_id=?").bind(uid).run();
    const issued = await (
      await post(
        "device-token-issue",
        {
          machine_id: "stable-machine",
          device_name: "old-host",
          platform: "cli",
        },
        account,
      )
    ).json();
    expect(issued).toMatchObject({ device_id: canonical.device_id });
    const usage = await env.DB.prepare(
      "SELECT device_id,total_tokens,cost_coverage FROM hourly_usage WHERE user_id=?",
    )
      .bind(uid)
      .all();
    expect(usage.results).toEqual([
      { device_id: canonical.device_id, total_tokens: 60, cost_coverage:JSON.stringify(datum) },
    ]);
    expect(
      await env.DB.prepare(
        "SELECT device_id FROM tokentracker_device_tokens WHERE token_hash='oldhash'",
      ).first("device_id"),
    ).toBe(canonical.device_id);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM tokentracker_cloud_machines WHERE user_id=? AND status='active'",
      )
        .bind(uid)
        .first("n"),
    ).toBe(1);
  });

  it("admits parallel continuation writes exactly up to the device upload cap",async()=>{
    const uid="continuation-burst", owner=await start(uid), upload_id=crypto.randomUUID();
    const issued=await (await post("device-token-issue",{machine_id:"continuation-test"},owner)).json<{token:string}>();
    const upload=(i:number)=>post("ingest",{upload_id,buckets:[{...bucket(2),model:"burst-"+i}]},issued.token);
    expect((await upload(0)).status).toBe(200);
    const results=await Promise.all(Array.from({length:12},(_,i)=>upload(i+1)));
    const accepted=results.filter(r=>r.status===200);
    expect(accepted.length).toBe(9); // One initial batch plus nine continuations on the free product plan.
    expect(results.filter(r=>r.status===429)).toHaveLength(3);
    const row=await env.DB.prepare("SELECT upload_batch_count FROM tokentracker_cloud_machines WHERE user_id=?").bind(uid).first();
    expect(row?.upload_batch_count).toBe(10);
    expect(await env.DB.prepare("SELECT count(*) n FROM tokentracker_hourly WHERE user_id=?").bind(uid).first("n")).toBe(10);
  });

  it("accepts a full 500 bucket batch and rejects the 501st without mutating that account", async () => {
    const uid = "batch-500",
      owner = await start(uid);
    const { token } = await (
      await post("device-token-issue", { machine_id: "batch-machine" }, owner)
    ).json<{ token: string }>();
    const records = Array.from({ length: 500 }, (_, i) => ({
      ...bucket(5),
      model: "Batch-" + i,
    }));
    const upload_id = crypto.randomUUID();
    expect(
      await (
        await post("ingest", { buckets: records, upload_id }, token)
      ).json(),
    ).toMatchObject({ ok: true, inserted: 500 });
    expect(
      (
        await post(
          "ingest",
          { buckets: [...records, bucket(23)], upload_id },
          token,
        )
      ).status,
    ).toBe(400);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM tokentracker_hourly WHERE user_id=?",
      )
        .bind(uid)
        .first("n"),
    ).toBe(500);
  });
  it("allows six-hour catchup only for a full historical window",async()=>{
    const owner=await start("history-catchup");
    const {token}=await (await post("device-token-issue",{machine_id:"history-window"},owner)).json<{token:string}>();
    const upload_id=crypto.randomUUID();
    const history=async(start:number)=>post("ingest",{upload_id,buckets:Array.from({length:500},(_,i)=>({
      ...bucket(5),hour_start:"2025-01-01T02:00:00Z",model:"old-"+(start+i)
    }))},token);
    const first=await history(0);
    expect(await first.json()).toMatchObject({sync_interval_seconds:86400});
    const next=await history(500);
    expect(next.status).toBe(200);
    const {sync_interval_seconds}=await next.json<{sync_interval_seconds:number}>();
    expect(sync_interval_seconds).toBeLessThanOrEqual(21600);
    expect(await env.DB.prepare("SELECT history_window_rows FROM tokentracker_cloud_machines WHERE user_id='history-catchup'").first("history_window_rows")).toBe(1000);
  });

  it("negotiates cost coverage before upload, validates it atomically and acknowledges writes only after commit",async()=>{
    const uid="costs-in-device-flow", owner=await start(uid);
    const pair=await (await post("device-flow-authorize",{machine_id:"cost-fixture"})).json<{user_code:string;device_code:string}>();
    await post("device-flow-grant",pair,owner);
    const {device_token:token}=await (await post("device-flow-poll",pair)).json<{device_token:string}>();
    expect((await post("ingest",{kind:"cost_capabilities"},"invalid")).status).toBe(401);
    expect(await (await post("ingest",{kind:"cost_capabilities"},token)).json()).toEqual({cost_coverage_versions:[1]});
    const unc={input_tokens:0,cached_input_tokens:0,cache_creation_input_tokens:0,output_tokens:0,reasoning_output_tokens:0};
    const proof={version:1,reported_usd:0,reported_events:1,missing_events:0,allocated_events:0,origins:["cursor_csv_cost"],unreported_tokens:unc};
    const row={...bucket(24),source:"cursor",model:"grok-bot-new",total_cost_usd:0,cost_coverage:proof};
    const upload_id=crypto.randomUUID();
    expect((await post("ingest",{hourly:[row],upload_id},token)).status).toBe(400);
    expect((await post("ingest",{cost_coverage_version:2,hourly:[row],upload_id},token)).status).toBe(400);
    const malformed={...row,cost_coverage:{...proof,prompt:"drop"}};
    expect((await post("ingest",{cost_coverage_version:1,hourly:[row,malformed],upload_id},token)).status).toBe(400);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM tokentracker_hourly WHERE user_id=?").bind(uid).first("n")).toBe(0);
    const prev={...row,total_cost_usd:1,cost_coverage:{...proof,reported_usd:1}};
    const data=await (await post("ingest",{hourly:[prev,row],cost_coverage_version:1,upload_id},token)).json();
    expect(data).toMatchObject({ok:true,inserted:1,cost_coverage_version:1});
    const read=()=>env.DB.prepare("SELECT cost_coverage FROM tokentracker_hourly WHERE user_id=?").bind(uid).first<string>("cost_coverage");
    expect(JSON.parse((await read())!)).toEqual(proof);
    const {cost_coverage,...legacy}=row;
    const rewritten=await (await post("ingest",{hourly:[legacy],upload_id},token)).json();
    expect(rewritten).toMatchObject({inserted:1});expect(rewritten).not.toHaveProperty("cost_coverage_version");
    expect(await read()).toBeNull();
  });
  it("returns an identity conflict when distinct machines also share the fallback display suffix", async () => {
    const uid = "suffix-collision";
    const owner = await start(uid);
    await env.DB.prepare(
      "INSERT INTO tokentracker_cloud_accounts (user_id,environment,trial_started_at,trial_ends_at) VALUES (?,'sandbox',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now','+7 days'))",
    )
      .bind(uid)
      .run();
    const args = { device_name: "duplicate", platform: "mac" };
    for (const machine_id of ["abcdefgh-01", "abcdefgh-02"]) {
      expect(
        (await post("device-token-issue", { ...args, machine_id }, owner))
          .status,
      ).toBe(200);
    }
    const rejected = await post(
      "device-token-issue",
      { ...args, machine_id: "abcdefgh-03" },
      owner,
    );
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({
      code: "cloud_device_identity_conflict",
    });
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM tokentracker_devices WHERE user_id=?",
      )
        .bind(uid)
        .first("n"),
    ).toBe(2);
  });

  describe("device quota snapshots", () => {
    const live = { TOKENTRACKER_BILLING_ENVIRONMENT: "live" };
    const time = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
    const row = {
      provider: "claude", window: "five_hour", used_percent: 19.25,
      reset_at: null, window_seconds: 18000,
    };
    const data = () => ({ captured_at: time(-120), windows: [row] });
    const db = env.DB;
    async function trial(uid: string, scope = "sandbox") {
      await db.prepare("INSERT INTO tokentracker_cloud_accounts VALUES(?,?,?,?)")
        .bind(uid, scope, time(-86400), time(86400)).run();
    }
    async function issue(jwt: string, name = "Laptop", override?: Partial<typeof ctx>) {
      const res = await post("device-token-issue", {
        machine_id: "machine-" + name, device_name: name,
      }, jwt, override);
      expect(res.status).toBe(200);
      return res.json<{ token: string; device_id: string; machine_id: string }>();
    }
    async function get(jwt: string, override?: Partial<typeof ctx>) {
      const req = new Request("https://test.local/functions/tokentracker-account-limits", {
        headers: { Authorization: "Bearer " + jwt },
      });
      const res = await dispatchReports(req, { ...ctx, ...override });
      if (!res) throw new Error("Missing account limits route");
      return res;
    }

    it("scopes reports to the signed-in account and billing environment even on a shared device", async () => {
      await db.prepare("INSERT INTO tokentracker_cloud_policy VALUES ('live','active','2020-01-01T00:00:00Z','hosted')").run();
      const owner = await start("limits-owner"), other = await start("limits-other");
      await trial("limits-owner");
      await trial("limits-owner", "live");
      await trial("limits-other");
      const first = await issue(owner), second = await issue(owner, "Laptop", live);
      expect(second.device_id).toBe(first.device_id);
      const payload = data();
      const otherWindow = {
        provider: "codex", window: "spark_secondary_window", used_percent: 100,
        reset_at: "2030-07-14T07:00:00+08:00", window_seconds: null,
      };
      expect((await post("device-limits", payload, first.token, live)).status).toBe(401);
      expect((await post("device-limits", payload, first.token)).status).toBe(200);
      expect((await post("device-limits", { ...payload, windows: [otherWindow] }, second.token, live)).status).toBe(200);
      expect(await (await get(other)).json()).toEqual({ devices: [] });
      const res = await get(owner);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      const expected = { device_id: first.device_id, device_name: "Laptop", ...payload };
      expect(await res.json()).toEqual({ devices: [expected] });
      expect(await (await get(owner, live)).json()).toEqual({ devices: [{
        ...expected, windows: [{ ...otherWindow, reset_at: "2030-07-13T23:00:00.000Z" }],
      }] });
    });

    it("accepts authenticated daily free uploads but keeps unscoped reads and grace-period writes gated", async () => {
      const uid = "limits-auth", jwt = await start(uid);
      const { token } = await issue(jwt);
      const payload = data();
      expect((await post("device-limits", payload)).status).toBe(401);
      expect((await post("device-limits", payload, jwt)).status).toBe(401);
      expect((await get(token)).status).toBe(401);
      expect((await post("device-limits", payload, token)).status).toBe(200);
      expect((await get(jwt)).status).toBe(402);
      await trial(uid);
      const blocked = { LEADERBOARD_BLOCKED_USER_IDS: "other, " + uid };
      expect((await post("device-limits", payload, token, blocked)).status).toBe(403);
      expect((await get(jwt, blocked)).status).toBe(403);
      expect((await post("device-limits", payload, token)).status).toBe(200);
      await db.prepare("UPDATE tokentracker_cloud_accounts SET trial_ends_at=? WHERE user_id=?")
        .bind(time(-3600), uid).run();
      expect((await post("device-limits", payload, token)).status).toBe(402);
      expect((await get(jwt)).status).toBe(200); // Existing read-only grace period.
      await db.prepare("UPDATE tokentracker_cloud_accounts SET trial_started_at=?,trial_ends_at=? WHERE user_id=?")
        .bind(time(-40 * 86400), time(-31 * 86400), uid).run();
      expect(await (await get(jwt)).json()).toMatchObject({ code: "cloud_read_only_expired" });
    });

    it("rejects extra fields, arbitrary identifiers, invalid readings and unbounded payloads", async () => {
      const uid = "limits-validation", jwt = await start(uid);
      await trial(uid);
      const { token } = await issue(jwt);
      const payload = data();
      for (const body of [
        { ...payload, device_id: "spoof" }, { ...payload, access_token: "forbidden" },
        { ...payload, captured_at: time(3600) }, { ...payload, captured_at: "invalid" },
        { ...payload, windows: [row, row] }, { ...payload, windows: null },
        ...[
          { email: "forbidden" }, { provider: "customCredits" }, { provider: "deepseek" },
          { provider: "unknown" }, { window: "unknown" }, { used_percent: "1" },
          { used_percent: -0.1 }, { used_percent: 100.1 }, { used_percent: null },
          { reset_at: "2026-02-30T00:00:00Z" }, { reset_at: 42 }, { reset_at: undefined },
          { window_seconds: 0 }, { window_seconds: 0.5 }, { window_seconds: "3600" },
        ].map((fields) => ({ ...payload, windows: [{ ...row, ...fields }] })),
      ]) {
        const res = await post("device-limits", body, token);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: "invalid_limits_snapshot" });
      }
      expect((await post("device-limits", { text: "x".repeat(65536) }, token)).status).toBe(413);
      expect(await db.prepare("SELECT count(*) AS n FROM tokentracker_device_limits WHERE user_id=?")
        .bind(uid).first("n")).toBe(0);
    });

    it("stores reviewed reset banks beside their windows and clears them with the next upload", async () => {
      const uid = "limits-banks", jwt = await start(uid);
      await trial(uid);
      const { token, device_id } = await issue(jwt);
      const codexRow = { ...row, provider: "codex", window: "primary_window" };
      const zcodeRow = { ...row, provider: "zcode", window: "primary_window" };
      const bank = { provider: "codex", group: "any", available_count: 2, expires_at: [time(3600), time(7200)] };
      const payload = { captured_at: time(-120), windows: [codexRow, zcodeRow], reset_banks: [
        bank, { provider: "zcode", group: "weekly", available_count: 1, expires_at: [] },
      ] };
      for (const reset_banks of [
        [], null, "x", [bank, bank], [{ ...bank, secret: "x" }], [{ ...bank, provider: "claude" }],
        [{ ...bank, group: "five_hour" }], [{ ...bank, available_count: 0 }], [{ ...bank, available_count: 1.5 }],
        [{ ...bank, expires_at: [time(7200), time(3600)] }], [{ ...bank, available_count: 1 }],
        [{ ...bank, expires_at: ["invalid"] }], [{ ...bank, expires_at: null }],
      ]) {
        const res = await post("device-limits", { ...payload, reset_banks }, token);
        expect(res.status).toBe(400);
      }
      // A bank may not arrive without a live window of its own provider.
      expect((await post("device-limits", { ...payload, windows: [codexRow] }, token)).status).toBe(400);
      expect((await post("device-limits", payload, token)).status).toBe(200);
      expect(await (await get(jwt)).json()).toEqual({ devices: [{
        device_id, device_name: "Laptop", ...payload,
        reset_banks: payload.reset_banks.map((b) => ({ ...b, expires_at: b.expires_at.map((t) => new Date(t).toISOString()) })),
      }] });
      await db.prepare("UPDATE tokentracker_device_limits SET received_at=? WHERE user_id=?").bind(time(-1000), uid).run();
      const plain = { captured_at: time(-60), windows: [codexRow] };
      expect((await post("device-limits", plain, token)).status).toBe(200);
      expect(await (await get(jwt)).json()).toEqual({ devices: [{ device_id, device_name: "Laptop", ...plain }] });
    });

    it("serializes independent admissions, ignores stale uploads, and clears without resurrecting old data", async () => {
      const uid = "limits-sync", jwt = await start(uid);
      await trial(uid);
      const { token } = await issue(jwt);
      const payload = data();
      const responses = await Promise.all([1, 2].map(() => post("device-limits", payload, token)));
      const writes = await Promise.all(responses.map((res) => res.json<{ updated: boolean; next_allowed_at: string }>()));
      expect(writes.map((w) => w.updated).sort()).toEqual([false, true]);
      expect(writes[0].next_allowed_at).toBe(writes[1].next_allowed_at);
      const second = { captured_at: time(-60), windows: [{ ...row, used_percent: 90 }] };
      const throttled = await post("device-limits", second, token);
      expect(throttled.status).toBe(429);
      expect(Number(throttled.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await throttled.json()).toMatchObject({ next_allowed_at: writes[0].next_allowed_at });
      expect((await post("ingest", { buckets: [bucket(17)] }, token)).status).toBe(200);
      const advance = () => db.prepare("UPDATE tokentracker_device_limits SET received_at=? WHERE user_id=?")
        .bind(time(-1000), uid).run();
      await advance();
      expect(await (await post("device-limits", second, token)).json()).toMatchObject({ updated: true });
      expect(await (await get(jwt)).json()).toMatchObject({ devices: [second] });
      await advance();
      expect((await post("device-limits", { captured_at: time(-1), windows: [] }, token)).status).toBe(200);
      expect(await (await post("device-limits", payload, token)).json()).toMatchObject({ updated: false });
      expect(await (await get(jwt)).json()).toEqual({ devices: [] });
      expect(await db.prepare("SELECT windows_json FROM tokentracker_device_limits WHERE user_id=?")
        .bind(uid).first("windows_json")).toBe("[]");
    });

    it("sorts current devices, reflects renames and hides old, paused and revoked readings", async () => {
      const uid = "limits-devices", jwt = await start(uid);
      await trial(uid);
      const first = await issue(jwt, "First"), second = await issue(jwt, "Second"), old = await issue(jwt, "Old");
      for (const [device, seconds] of [[first, -500], [second, -60], [old, -86401]] as const) {
        expect((await post("device-limits", { ...data(), captured_at: time(seconds) }, device.token)).status).toBe(200);
      }
      await post("device-rename", { device_id: first.device_id, device_name: "Renamed" }, jwt);
      const names = async () => (await (await get(jwt)).json<{ devices: { device_name: string }[] }>())
        .devices.map((d) => d.device_name);
      expect(await names()).toEqual(["Second", "Renamed"]);
      await db.prepare("UPDATE tokentracker_cloud_machines SET status='paused' WHERE id=?")
        .bind(first.machine_id).run();
      expect((await post("device-limits", data(), first.token)).status).toBe(403);
      expect(await names()).toEqual(["Second"]);
      await db.prepare("UPDATE tokentracker_devices SET revoked_at=? WHERE id=?")
        .bind(time(0), second.device_id).run();
      expect((await post("device-limits", data(), second.token)).status).toBe(403);
      expect(await names()).toEqual([]);
      await db.prepare("UPDATE tokentracker_device_tokens SET revoked_at=? WHERE device_id=?")
        .bind(time(0), second.device_id).run();
      expect((await post("device-limits", data(), second.token)).status).toBe(401);
    });
  });
});
