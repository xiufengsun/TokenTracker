import type { BillingEnvironment, Membership } from "./billing-membership";
import { deviceUpload, uploadMachine, uploadToken } from "./device-ingest";
import { atomic, DeviceFailure, type DeviceWrite, limited, membership } from "./device-store";

export function singleMachinePlan(
  member: Pick<Membership, "phase" | "status" | "can_read_cloud"> & { machine_limit?: number | null },
) {
  return member.phase === "active" && member.machine_limit === 1 &&
    member.can_read_cloud === false && (member.status === "free" || member.status === "expired");
}

// Bind the authenticated user and server-selected billing environment first.
export const singleActiveSlot = `(SELECT min(id) FROM tokentracker_cloud_machines
  WHERE user_id=?1 AND environment=?2 AND status='active' HAVING count(*)=1)`;

// A free quota update must never enroll an unpaired device. Resolve the
// existing alias in the token's billing environment and recheck it at commit.
async function freeSlot(tx: DeviceWrite, user: string, device: string, member: Membership) {
  const [machine] = await tx.rows<{ id: string | null; status: string | null; active: number }>(
    ["id", "status", "active"],
    `SELECT m.id,m.status,(SELECT count(*) FROM tokentracker_cloud_machines
       WHERE user_id=? AND environment=? AND status='active') AS active
     FROM tokentracker_devices d
     LEFT JOIN tokentracker_cloud_machine_aliases a ON a.user_id=d.user_id
       AND a.environment=? AND a.kind='device' AND a.alias=d.id
     LEFT JOIN tokentracker_cloud_machines m ON m.user_id=a.user_id
       AND m.environment=a.environment AND m.id=a.machine_id
     WHERE d.user_id=? AND d.id=? AND d.revoked_at IS NULL`,
    user, member.environment, member.environment, user, device,
  );
  if (!machine) throw new DeviceFailure(403, "cloud_device_revoked");
  if (!machine.id || machine.status !== "active") throw new DeviceFailure(403, "cloud_machine_paused");
  limited(member, machine.active, false);
  return machine.id;
}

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

// Reset credits are reviewed per provider: only these groups may carry a count.
const resetGroups: Record<string, Set<string>> = {
  codex: new Set(["any"]),
  zcode: new Set(["five_hour", "weekly"]),
};
const maxBankExpiries = 10;

function banks(value: unknown) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > 3) invalidLimitSnapshot();
  const seen = new Set<string>();
  return value.map((bank) => {
    if (!bank || typeof bank !== "object" || Array.isArray(bank) ||
        Object.keys(bank).length !== 4) invalidLimitSnapshot();
    const { provider, group, available_count, expires_at } = bank;
    if (typeof provider !== "string" || !resetGroups[provider]?.has(group) ||
        !Number.isSafeInteger(available_count) || available_count < 1 || available_count > 1000 ||
        !Array.isArray(expires_at) || expires_at.length > Math.min(available_count, maxBankExpiries))
      invalidLimitSnapshot();
    const key = provider + ":" + group;
    if (seen.has(key)) invalidLimitSnapshot();
    seen.add(key);
    const expiries = expires_at.map(iso);
    if (expiries.some((time, i) => i > 0 && time < expiries[i - 1])) invalidLimitSnapshot();
    return { provider, group, available_count, expires_at: expiries };
  });
}

function snapshot(body: Record<string, unknown>) {
  const keys = Object.keys(body);
  if (!(keys.length === 2 || (keys.length === 3 && "reset_banks" in body)) || !Array.isArray(body.windows) ||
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
  const resetBanks = banks(body.reset_banks);
  // A bank only ever rides along with that provider's live windows.
  if (resetBanks?.some((bank) => !rows.some((row) => row.provider === bank.provider))) invalidLimitSnapshot();
  return { captured_at, rows, resetBanks };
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
    const { captured_at, rows, resetBanks } = snapshot(body);
    const member = await membership(tx, uid, environment);
    const slotId = singleMachinePlan(member) ? await freeSlot(tx, uid, did, member) : null;
    if (!slotId) {
      await uploadMachine(tx, uid, did, environment, member);
      if (!member.can_upload_cloud) throw new DeviceFailure(402, "cloud_membership_required");
    }

    // DeviceWrite rechecks this row in the same batch as the upsert, including
    // the initially empty row. Concurrent writes share one admission window.
    const [last] = await tx.rows<{ captured_at: string; received_at: string }>(
      ["captured_at", "received_at"],
      `SELECT captured_at,received_at FROM tokentracker_device_limits l WHERE user_id=? AND environment=?
       AND ${slotId ? `device_id IN (
         SELECT alias FROM tokentracker_cloud_machine_aliases a WHERE a.user_id=l.user_id
           AND a.environment=l.environment AND a.kind='device' AND a.machine_id=?)
         ORDER BY received_at DESC LIMIT 1` : "device_id=?"}`,
      uid, environment, slotId ?? did,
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
      `INSERT INTO tokentracker_device_limits(user_id,environment,device_id,captured_at,received_at,windows_json,reset_banks_json)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(user_id,environment,device_id) DO UPDATE SET
         captured_at=excluded.captured_at, received_at=excluded.received_at, windows_json=excluded.windows_json,
         reset_banks_json=excluded.reset_banks_json`,
      uid, environment, did, captured_at, new Date(now).toISOString(), JSON.stringify(rows),
      resetBanks ? JSON.stringify(resetBanks) : null,
    );
    return { ok: true, updated: true, next_allowed_at: new Date(now + interval).toISOString() };
  });
}

export async function accountLimits(
  db: D1Database, user: string, environment: BillingEnvironment, singleDeviceFilter?: string[],
) {
  if (singleDeviceFilter && singleDeviceFilter.length > 1) return { devices: [] };
  const { results } = await db.prepare(
    `SELECT l.device_id,d.device_name,l.captured_at,l.windows_json,l.reset_banks_json
     FROM tokentracker_device_limits l
     JOIN tokentracker_devices d ON d.user_id=l.user_id AND d.id=l.device_id AND d.revoked_at IS NULL
     JOIN tokentracker_cloud_machine_aliases a ON a.user_id=l.user_id AND a.environment=l.environment
       AND a.kind='device' AND a.alias=l.device_id
     JOIN tokentracker_cloud_machines m ON m.user_id=a.user_id AND m.environment=a.environment
       AND m.id=a.machine_id AND m.status='active'
     WHERE l.user_id=?1 AND l.environment=?2 AND l.captured_at>=?3
       ${singleDeviceFilter ? `AND m.id=${singleActiveSlot}` : "AND l.windows_json<>'[]'"}
       AND EXISTS (SELECT 1 FROM tokentracker_device_tokens t WHERE t.device_id=l.device_id
         AND t.user_id=l.user_id AND t.cloud_environment=l.environment AND t.revoked_at IS NULL)
     ORDER BY l.captured_at DESC,l.device_id ${singleDeviceFilter ? "LIMIT 1" : ""}`,
  ).bind(user, environment, new Date(Date.now() - 86_400_000).toISOString())
   .all<{ device_id: string; device_name: string; captured_at: string; windows_json: string;
     reset_banks_json: string | null }>();
  // Apply any filter after the newest alias wins: an older ID must not
  // recover a reading cleared by the same physical machine.
  if (singleDeviceFilter && (results[0]?.windows_json === "[]" ||
      (singleDeviceFilter.length && singleDeviceFilter[0] !== results[0]?.device_id)))
    return { devices: [] };
  return {
    // Older clients never see reset_banks unless the device reported some.
    devices: results.map(({ windows_json, reset_banks_json, ...device }) => ({
      ...device, windows: JSON.parse(windows_json),
      ...(reset_banks_json ? { reset_banks: JSON.parse(reset_banks_json) } : {}),
    })),
  };
}
