import { limitedText } from "./limited-body";
import type { BillingEnvironment, Membership } from "./billing-membership";
import {
  atomic,
  DeviceFailure,
  type DeviceWrite,
  digest,
  limited,
  machines,
  membership,
} from "./device-store";

import { uploadCostCoverage } from "./report-cost-provenance";

type Item = Record<string, unknown>;
const tokenColumns = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
] as const;
const bucketCounters = [
  ...tokenColumns,
  "billable_total_tokens",
  "conversations",
] as const;

const DAY_MS = 86_400_000;
const HISTORY_AGE_MS = 7 * DAY_MS;
const HISTORY_RETRY_MS = 6 * 60 * 60 * 1000;
const HISTORY_WINDOW_MIN_ROWS = 1000;
const trackedWindow =
  "history_window_start=last_upload_at AND history_window_batches=upload_batch_count";
function communityDeadline(start: number, historyWindow: boolean) {
  const midnight = (Math.floor(start / DAY_MS) + 1) * DAY_MS;
  return historyWindow
    ? Math.min(midnight, start + HISTORY_RETRY_MS)
    : midnight;
}
const bucketKey = ["source", "model", "hour_start"];
const bucketValues = [...bucketCounters, "total_cost_usd", "cost_coverage"];
const uploadColumns = [...bucketKey, ...bucketValues];
const incoming = (column: string) =>
  `json_extract(j.value,'$[${uploadColumns.indexOf(column)}]')`;
// Only suppress exact replays within the same admitted upload. Preserve
// updated_at for new windows and cross-device ties. Two bounded seeks skip
// the uploading device's entire set of models for this hour.
const peerAtHour = (
  op: "<" | ">",
  [user, device, hour]: [string, string, string] = ["excluded.user_id", "excluded.device_id", "excluded.hour_start"],
) => `EXISTS (
  SELECT 1 FROM tokentracker_hourly AS peer INDEXED BY tokentracker_hourly_user_hour
  WHERE peer.user_id=${user} AND peer.hour_start=${hour}
    AND peer.device_id${op}${device}
  UNION ALL
  SELECT 1 FROM hourly_series d CROSS JOIN hourly_slots a ON a.series=d.id
  WHERE d.user_id=${user} AND d.device_id${op}${device}
    AND a.t=(SELECT t FROM hourly_clock WHERE stamp=${hour}))`;
const uploaded: [string, string, string] = ["?1", "?2", incoming("hour_start")];
const archived = (where = "") => `EXISTS (
  SELECT 1 FROM hourly_series d CROSS JOIN hourly_slots a ON a.series=d.id
  WHERE d.user_id=?1 AND d.device_id=?2 AND d.source=${incoming("source")} AND d.model=${incoming("model")}
    AND a.t=(SELECT t FROM hourly_clock WHERE stamp=${incoming("hour_start")})${where})`;
// An archived hour was already reviewed. Restoring an identical copy only to
// pack it again bills every move, so reopen corrections and possible ties.
const restoreBuckets = `INSERT INTO hourly_restore SELECT ?1,?2,${bucketKey.map(incoming)} FROM jsonb_each(?3) j
  WHERE NOT ${archived(bucketValues.map((c) => ` AND a.${c} IS ${incoming(c)}`).join(""))}
    OR ${peerAtHour("<", uploaded)} OR ${peerAtHour(">", uploaded)}`;
// The production total_tokens index is still present. Including that column
// in SET bills another index write even when only a counter has changed.
const sameTotal = `EXISTS (SELECT 1 FROM tokentracker_hourly h
  WHERE h.user_id=?1 AND h.device_id=?2
    AND ${bucketKey.map((c) => `h.${c}=${incoming(c)}`).join(" AND ")}
    AND h.total_tokens=${incoming("total_tokens")})`;
function hourlyUpsert(matchingTotal: boolean) {
  const update = matchingTotal
    ? bucketValues.filter((c) => c !== "total_tokens")
    : bucketValues;
  const statement = `INSERT INTO tokentracker_hourly AS stored
    (user_id,device_id,${uploadColumns},created_at,updated_at)
    SELECT ?1,?2,${uploadColumns.map(incoming)},?3,?3 FROM jsonb_each(?4) j
    WHERE ${matchingTotal ? sameTotal : `NOT ${sameTotal} AND NOT ${archived()}`}
    ON CONFLICT(user_id,device_id,source,model,hour_start) DO UPDATE SET
    ${[...update, "updated_at"].map((c) => c + "=excluded." + c).join(",")}`;
  if (!matchingTotal) return statement;
  return `${statement}
    WHERE ?5 IS NULL OR stored.updated_at<?5
      OR ${update.map((c) => `stored.${c} IS NOT excluded.${c}`).join(" OR ")}
      OR ${peerAtHour("<")} OR ${peerAtHour(">")}`;
}
const matchingBuckets = hourlyUpsert(true);
const newOrCorrectedBuckets = hourlyUpsert(false);
function timestamp(value: unknown): string {
  const str = String(value ?? "");
  const time = Date.parse(str);
  if (!Number.isFinite(time))
    throw new DeviceFailure(400, "invalid_upload_timestamp");
  // Persist in the migration's fixed-width UTC format, including sub-millisecond precision.
  const micros = str.match(/\.\d{3}(\d{1,3})/)?.[1]?.padEnd(3, "0") || "000";
  return new Date(time).toISOString().replace("Z", micros + "Z");
}
function natural(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new DeviceFailure(400, "invalid_token_count");
  return n;
}
function item(value: unknown): Item {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new DeviceFailure(400, "invalid_usage_row");
  return value as Item;
}
function buckets(input: unknown[], coverageV1: boolean) {
  const rows = new Map<
    string,
    Item & { total_tokens: number; conversations: number }
  >();
  for (const value of input) {
    const b = item(value);
    const hour_start = timestamp(b.hour_start),
      model = b.model || "unknown",
      source = b.source || "unknown";
    if (typeof source !== "string" || typeof model !== "string")
      throw new DeviceFailure(400, "invalid_usage_row");
    const counters = Object.fromEntries(
      tokenColumns.map((k) => [k, natural(b[k] ?? 0)]),
    );
    const cost = Number(b.total_cost_usd ?? 0);
    if (!Number.isFinite(cost) || cost < 0)
      throw new DeviceFailure(400, "invalid_usage_cost");
    let coverage: Record<string, unknown> | null = null;
    if (b.cost_coverage != null) {
      if (!coverageV1)
        throw new DeviceFailure(
          400,
          "Cost coverage v1 acknowledgement required",
        );
      try {
        coverage = uploadCostCoverage(b.cost_coverage, {
          ...b,
          source,
          model,
          total_cost_usd: cost,
        });
      } catch {
        throw new DeviceFailure(400, "Invalid cost coverage");
      }
    }
    const row = {
      hour_start,
      source,
      model,
      ...counters,
      total_tokens: counters.total_tokens,
      billable_total_tokens: natural(b.billable_total_tokens ?? 0),
      conversations: natural(b.conversation_count ?? b.conversations ?? 0),
      total_cost_usd: String(cost),
      cost_coverage: coverage,
    };
    const key = JSON.stringify([hour_start, source, model]);
    const prev = rows.get(key);
    if (
      !prev ||
      row.total_tokens > prev.total_tokens ||
      (row.total_tokens === prev.total_tokens &&
        row.conversations >= prev.conversations)
    )
      rows.set(key, row);
  }
  return Array.from(rows.values());
}
function sessionStates(input: unknown[]) {
  const states = new Map<string, Item>();
  for (const value of input) {
    const b = item(value);
    const source = String(b.source ?? "")
        .trim()
        .toLowerCase(),
      model = String(b.model ?? "").trim();
    const session_id = String(b.session_id ?? "").trim();
    if (
      source !== "trae-cn" ||
      typeof b.model !== "string" ||
      typeof b.session_id !== "string" ||
      !model ||
      model.length > 200 ||
      !session_id ||
      session_id.length > 256
    )
      throw new DeviceFailure(400, "Invalid account session state");
    const counters = Object.fromEntries(
      tokenColumns.map((k) => [k, natural(b[k])]),
    );
    if (
      counters.total_tokens !==
      counters.input_tokens +
        counters.cached_input_tokens +
        counters.cache_creation_input_tokens +
        counters.output_tokens
    ) {
      throw new DeviceFailure(400, "Invalid account session state");
    }
    const verifiedAt = timestamp(b.snapshot_verified_at);
    const bucketStart = timestamp(b.bucket_start);
    const prior = states.get(session_id);
    if (prior && String(prior.snapshot_verified_at) >= verifiedAt) continue;
    states.set(session_id, {
      source,
      model,
      session_id,
      ...counters,
      bucket_start: bucketStart,
      snapshot_verified_at: verifiedAt,
    });
  }
  return Array.from(states.values());
}

export async function deviceUpload(req: Request, maxBytes: number) {
  const match = /^Bearer\s+(\S+)$/i.exec(
    req.headers.get("Authorization") || "",
  );
  if (!match) throw new DeviceFailure(401, "Missing bearer token");
  const text = await limitedText(req, maxBytes);
  if (text === null) throw new DeviceFailure(413, "Upload too large");
  let body: Item;
  try {
    body = item(JSON.parse(text));
  } catch {
    throw new DeviceFailure(400, "Invalid JSON body");
  }
  return { body, hash: await digest(match[1]) };
}

export async function uploadToken(
  tx: DeviceWrite,
  hash: string,
  environment: BillingEnvironment,
  blocked: Set<string>,
) {
  const [token] = await tx.rows<{
    id: string;
    user_id: string;
    device_id: string;
    cloud_environment: string;
  }>(
    ["id", "user_id", "device_id", "cloud_environment"],
    "SELECT * FROM tokentracker_device_tokens WHERE token_hash=? AND revoked_at IS NULL",
    hash,
  );
  if (!token) throw new DeviceFailure(401, "Unauthorized");
  if (token.cloud_environment !== environment)
    throw new DeviceFailure(401, "cloud_environment_mismatch");
  if (blocked.has(token.user_id))
    throw new DeviceFailure(403, "Account blocked");
  return token;
}

export async function uploadMachine(
  tx: DeviceWrite,
  uid: string,
  did: string,
  environment: BillingEnvironment,
  // Quota admission may already have read this user's policy in the same DeviceWrite.
  checkedMembership?: Membership,
) {
  const [group, member] = await Promise.all([
    machines(tx, uid, environment),
    checkedMembership ?? membership(tx, uid, environment),
  ]);
  const device = group.devices.find((d) => d.id === did);
  if (!device) throw new DeviceFailure(403, "cloud_device_revoked");
  const slot = group.slots.find(
    (s) => s.id === group.slotByAlias.get("device:" + did),
  );
  if (!slot || slot.status !== "active")
    throw new DeviceFailure(403, "cloud_machine_paused", {
      membership: member,
    });
  limited(
    member,
    group.slots.filter((s) => s.status === "active").length,
    false,
  );
  return { slot, member };
}

export async function ingest(
  req: Request,
  db: D1Database,
  environment: BillingEnvironment,
  blocked: Set<string>,
) {
  const { body, hash } = await deviceUpload(req, 1_048_576);
  const input = Array.isArray(body.buckets)
    ? body.buckets
    : Array.isArray(body.hourly)
      ? body.hourly
      : [];
  const stateInput = Array.isArray(body.account_session_states)
    ? body.account_session_states
    : [];
  const uploadId =
    typeof body.upload_id === "string" &&
    /^[0-9a-f-]{36}$/i.test(body.upload_id)
      ? body.upload_id
      : null;
  return atomic(db, async (tx) => {
    const token = await uploadToken(tx, hash, environment, blocked);
    const uid = token.user_id,
      did = token.device_id;
    if (body.kind === "cost_capabilities") {
      try {
        // Parsing the column names checks that both storage and aggregation migrations are installed.
        await db.batch([
          db.prepare("SELECT cost_coverage FROM tokentracker_hourly LIMIT 0"),
          db.prepare(
            "SELECT cost_provenance FROM tokentracker_leaderboard_rollup_daily_v2 LIMIT 0",
          ),
        ]);
      } catch {
        throw new DeviceFailure(503, "cloud_cost_coverage_unavailable");
      }
      return { cost_coverage_versions: [1] };
    }
    if (
      body.cost_coverage_version !== undefined &&
      body.cost_coverage_version !== 1
    )
      throw new DeviceFailure(400, "Unsupported cost coverage version");
    if (input.length > 500 || stateInput.length > 500)
      throw new DeviceFailure(400, "Too many usage records (max 500 per type)");
    if (!input.length && !stateInput.length)
      throw new DeviceFailure(400, "No usage buckets provided");
    const rows = buckets(input, body.cost_coverage_version === 1),
      states = sessionStates(stateInput);
    const { slot, member } = await uploadMachine(tx, uid, did, environment);
    // Concurrent continuations share the same admission decision up to the cap. Validate
    // eligibility again inside the D1 write batch and increment the counter atomically.
    const now = Date.now();
    const community = member.phase === "active" && !member.can_upload_cloud;
    const cutoff = timestamp(new Date(now - HISTORY_AGE_MS).toISOString());
    const historyRows =
      community &&
      rows.every((row) => String(row.hour_start) <= cutoff) &&
      states.every((state) => String(state.bucket_start) <= cutoff)
        ? rows.length + states.length
        : null;
    const [stored] = await tx.rows<{
      last_upload_at: string | null;
      continuation: number;
      catchup: number;
      next_catchup: number;
    }>(
      ["last_upload_at", "continuation", "catchup", "next_catchup"],
      `SELECT last_upload_at, COALESCE(julianday(upload_window_until) > julianday('now')
         AND upload_token_id=? AND upload_id IS ? AND upload_batch_count < ?, 0) AS continuation,
         COALESCE(${trackedWindow} AND history_window_rows>=?, 0) AS catchup,
         COALESCE(${trackedWindow} AND history_window_rows+?>=?, 0) AS next_catchup
       FROM tokentracker_cloud_machines WHERE user_id=? AND environment=? AND id=?`,
      token.id,
      uploadId,
      member.can_upload_cloud ? 100 : 10,
      HISTORY_WINDOW_MIN_ROWS,
      historyRows,
      HISTORY_WINDOW_MIN_ROWS,
      uid,
      environment,
      slot.id,
    );
    const utc = timestamp(new Date(now).toISOString());
    const next = (at: number, catchup: boolean) =>
      member.can_upload_cloud
        ? at + member.sync_interval_seconds * 1000
        : communityDeadline(at, catchup);
    const last = stored?.last_upload_at ? Date.parse(stored.last_upload_at) : 0;
    const continuation = Boolean(stored?.continuation);
    const allowedAt = next(last, Boolean(stored?.catchup));
    if (member.phase === "active" && last && allowedAt > now && !continuation)
      throw new DeviceFailure(429, "cloud_sync_throttled", {
        membership: member,
        next_allowed_at: new Date(allowedAt).toISOString(),
        retry_after_seconds: Math.ceil((allowedAt - now) / 1000),
        recovery_url: "https://www.tokentracker.cc/cloud",
      });
    if (rows.length) {
      const payload = JSON.stringify(
        rows.map((row) => uploadColumns.map((column) => row[column])),
      );
      const replaySince = continuation && uploadId ? stored.last_upload_at : null;
      // Reopen just the changed or contested keys. DeviceWrite commits this and
      // both upserts atomically, so the original creation time and replay rules
      // apply. Keys left in the archive are exact copies and need no upsert.
      tx.write(restoreBuckets, uid, did, payload);
      tx.write(matchingBuckets, uid, did, utc, payload, replaySince);
      tx.write(newOrCorrectedBuckets, uid, did, utc, payload);
    }
    if (states.length) {
      const columns = [
        "source",
        "session_id",
        "model",
        "bucket_start",
        "snapshot_verified_at",
        ...tokenColumns,
      ];
      tx.write(
        `INSERT INTO tokentracker_account_session_states(user_id,${columns},updated_at)
        SELECT ?,${columns.map((c) => `json_extract(value,'$.${c}')`)},? FROM json_each(?) WHERE 1
        ON CONFLICT(user_id,source,session_id) DO UPDATE SET
        ${columns.slice(2).map((c) => c + "=excluded." + c)},updated_at=excluded.updated_at
        WHERE excluded.snapshot_verified_at>tokentracker_account_session_states.snapshot_verified_at`,
        uid,
        utc,
        JSON.stringify(states),
      );
    }
    if (continuation)
      tx.write(
        `UPDATE tokentracker_cloud_machines SET last_seen_at=max(coalesce(last_seen_at,''),?),
           history_window_rows=CASE WHEN ${trackedWindow} THEN min(?,history_window_rows+?) END,
           history_window_start=last_upload_at, history_window_batches=upload_batch_count+1,
           upload_batch_count=upload_batch_count+1 WHERE id=?`,
        utc,
        HISTORY_WINDOW_MIN_ROWS,
        historyRows,
        slot.id,
      );
    else
      tx.write(
        `UPDATE tokentracker_cloud_machines SET last_seen_at=?1, last_upload_at=?1, upload_window_until=?2,
           upload_token_id=?3, upload_id=?4, upload_batch_count=1,
           history_window_start=?1, history_window_batches=1, history_window_rows=?5 WHERE id=?6`,
        utc,
        new Date(now + 120_000).toISOString(),
        token.id,
        uploadId,
        historyRows,
        slot.id,
      );
    const catchup =
      community &&
      (continuation
        ? Boolean(stored?.next_catchup)
        : (historyRows ?? 0) >= HISTORY_WINDOW_MIN_ROWS);
    const nextAllowed = next(continuation ? last : now, catchup);
    const intervalSeconds = catchup
      ? Math.max(0, Math.ceil((nextAllowed - now) / 1000))
      : member.sync_interval_seconds;
    return {
      ok: true,
      inserted: rows.length,
      ...(body.cost_coverage_version === 1 ? { cost_coverage_version: 1 } : {}),
      skipped: 0,
      membership: member,
      upload_scope: member.can_upload_cloud ? "cloud" : "community",
      next_allowed_at:
        member.phase === "active" ? new Date(nextAllowed).toISOString() : null,
      sync_interval_seconds: member.phase === "active" ? intervalSeconds : null,
    };
  });
}
