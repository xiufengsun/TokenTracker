import type { BillingEnvironment } from "./billing-membership";
import { deviceUpload, uploadMachine, uploadToken } from "./device-ingest";
import { atomic, DeviceFailure } from "./device-store";

// Keep this list explicit. A new provider or window must opt into the wire format.
const providers = new Set([
  "claude", "codex", "cursor", "gemini", "kimi", "kiro", "grok",
  "copilot", "antigravity", "zcode", "opencodeGo", "commandCode",
  "qoder", "qoderCn", "codingPlan", "agentPlan", "devin", "workbuddy", "workbuddyAi",
]);
const windows = new Set([
  "five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet",
  "primary_window", "secondary_window", "tertiary_window", "quaternary_window",
  "spark_primary_window", "spark_secondary_window", "credit_window",
]);

function invalidLimitSnapshot(): never {
  throw new DeviceFailure(400, "invalid_limits_snapshot");
}

function iso(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) invalidLimitSnapshot();
  // Date.parse normalizes impossible calendar days (February 30, for example).
  const day = value.slice(0, 10);
  if (new Date(day).toISOString().slice(0, 10) !== day) invalidLimitSnapshot();
  return new Date(value).toISOString();
}

function snapshot(body: Record<string, unknown>) {
  if (Object.keys(body).length !== 2 || !Array.isArray(body.windows) ||
      body.windows.length > providers.size * windows.size) invalidLimitSnapshot();
  const captured_at = iso(body.captured_at);
  if (Date.parse(captured_at) > Date.now() + 300_000) invalidLimitSnapshot();
  const seen = new Set<string>();
  const rows = body.windows.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        Object.keys(row).length !== 5) invalidLimitSnapshot();
    const { provider, window, used_percent, reset_at, window_seconds } = row;
    if (!providers.has(provider) || !windows.has(window) ||
        !Number.isFinite(used_percent) || used_percent < 0 || used_percent > 100 ||
        (window_seconds !== null && (!Number.isSafeInteger(window_seconds) || window_seconds <= 0)))
      invalidLimitSnapshot();
    const key = provider + ":" + window;
    if (seen.has(key)) invalidLimitSnapshot();
    seen.add(key);
    // Serialize only validated fields. Never store the request or provider payload.
    return { provider, window, used_percent, reset_at: reset_at === null ? null : iso(reset_at), window_seconds };
  });
  return { captured_at, rows };
}

export async function uploadLimits(
  req: Request,
  db: D1Database,
  environment: BillingEnvironment,
  blocked: Set<string>,
) {
  const { body, hash } = await deviceUpload(req, 65_536);
  return atomic(db, async (tx) => {
    const { user_id: uid, device_id: did } = await uploadToken(tx, hash, environment, blocked);
    const { captured_at, rows } = snapshot(body);
    const { member } = await uploadMachine(tx, uid, did, environment);
    if (!member.can_upload_cloud) throw new DeviceFailure(402, "cloud_membership_required");

    // DeviceWrite rechecks this row in the same batch as the upsert, including
    // the initially empty row. Concurrent writes share one admission window.
    const [last] = await tx.rows<{ captured_at: string; received_at: string }>(
      ["captured_at", "received_at"],
      "SELECT captured_at,received_at FROM tokentracker_device_limits WHERE user_id=? AND environment=? AND device_id=?",
      uid, environment, did,
    );
    const interval = member.sync_interval_seconds * 1000;
    const now = Date.now();
    if (last) {
      const next = Date.parse(last.received_at) + interval;
      const next_allowed_at = new Date(next).toISOString();
      if (captured_at <= last.captured_at) return { ok: true, updated: false, next_allowed_at };
      if (now < next)
        throw new DeviceFailure(429, "cloud_sync_throttled", {
          next_allowed_at,
          retry_after_seconds: Math.ceil((next - now) / 1000),
        });
    }
    // Keep empty snapshots as tombstones so replays cannot restore cleared windows.
    tx.write(
      `INSERT INTO tokentracker_device_limits(user_id,environment,device_id,captured_at,received_at,windows_json)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(user_id,environment,device_id) DO UPDATE SET
         captured_at=excluded.captured_at, received_at=excluded.received_at, windows_json=excluded.windows_json`,
      uid, environment, did, captured_at, new Date(now).toISOString(), JSON.stringify(rows),
    );
    return { ok: true, updated: true, next_allowed_at: new Date(now + interval).toISOString() };
  });
}

export async function accountLimits(db: D1Database, user: string, environment: BillingEnvironment) {
  const { results } = await db.prepare(
    `SELECT l.device_id,d.device_name,l.captured_at,l.windows_json
     FROM tokentracker_device_limits l
     JOIN tokentracker_devices d ON d.user_id=l.user_id AND d.id=l.device_id AND d.revoked_at IS NULL
     JOIN tokentracker_cloud_machine_aliases a ON a.user_id=l.user_id AND a.environment=l.environment
       AND a.kind='device' AND a.alias=l.device_id
     JOIN tokentracker_cloud_machines m ON m.user_id=a.user_id AND m.environment=a.environment
       AND m.id=a.machine_id AND m.status='active'
     WHERE l.user_id=? AND l.environment=? AND l.captured_at>=? AND l.windows_json<>'[]'
       AND EXISTS (SELECT 1 FROM tokentracker_device_tokens t WHERE t.device_id=l.device_id
         AND t.user_id=l.user_id AND t.cloud_environment=l.environment AND t.revoked_at IS NULL)
     ORDER BY l.captured_at DESC,l.device_id`,
  ).bind(user, environment, new Date(Date.now() - 86_400_000).toISOString())
   .all<{ device_id: string; device_name: string; captured_at: string; windows_json: string }>();
  return {
    devices: results.map(({ windows_json, ...device }) => ({ ...device, windows: JSON.parse(windows_json) })),
  };
}
