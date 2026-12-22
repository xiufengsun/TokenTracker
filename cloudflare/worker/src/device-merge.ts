import { DeviceFailure, DeviceWrite, type Device } from "./device-store";

export async function mergeLegacyUsage(
  tx: DeviceWrite,
  uid: string,
  canonical: Device,
  legacy: Device,
  now: string,
) {
  const tables = await tx.rows<{ name: string }>(
    ["name"],
    `SELECT name FROM sqlite_schema WHERE name IN
    ('tokentracker_usage_archive_manifest','tokentracker_usage_archive_generations','device_revoked_build') ORDER BY name`,
  );
  if (tables.some((t) => t.name !== "device_revoked_build"))
    throw new DeviceFailure(503, "cloud_device_merge_archive_unsupported");
  const indexed =
    tables.length > 0 &&
    (
      await tx.rows<{ ready: number }>(
        ["ready"],
        "SELECT next_id IS NULL AS ready FROM device_revoked_build WHERE slot=1",
      )
    )[0]?.ready === 1;
  const usage =
    "input_tokens cached_input_tokens cache_creation_input_tokens output_tokens reasoning_output_tokens total_tokens billable_total_tokens conversations created_at updated_at total_cost_usd cost_coverage".split(
      " ",
    );
  // Restore only overlapping destination keys before comparing the totals.
  tx.write(
    `INSERT INTO hourly_restore SELECT user_id,?,source,model,hour_start
      FROM hourly_usage WHERE user_id=? AND device_id=?`,
    canonical.id,
    uid,
    legacy.id,
  );
  tx.write(
    `INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,${usage})
    SELECT user_id,?,source,model,hour_start,${usage} FROM hourly_usage WHERE user_id=? AND device_id=?
    ON CONFLICT(user_id,device_id,source,model,hour_start) DO UPDATE SET ${usage.map((c) => c + "=excluded." + c)}
    WHERE excluded.total_tokens > tokentracker_hourly.total_tokens OR
      (excluded.total_tokens=tokentracker_hourly.total_tokens AND excluded.updated_at>tokentracker_hourly.updated_at)`,
    canonical.id,
    uid,
    legacy.id,
  );
  tx.write(
    "DELETE FROM tokentracker_hourly WHERE user_id=? AND device_id=?",
    uid,
    legacy.id,
  );
  tx.write(
    "DELETE FROM hourly_slots WHERE series IN (SELECT id FROM hourly_series WHERE user_id=? AND device_id=?)",
    uid,
    legacy.id,
  );
  if (indexed) {
    tx.write(
      `UPDATE tokentracker_device_tokens INDEXED BY tokentracker_device_tokens_active
        SET device_id=? WHERE user_id=? AND device_id=? AND revoked_at IS NULL`,
      canonical.id,
      uid,
      legacy.id,
    );
    tx.write(
      `WITH refs AS MATERIALIZED (SELECT token_id FROM device_revoked_refs WHERE device_id=?3)
        UPDATE tokentracker_device_tokens SET device_id=?1 WHERE user_id=?2 AND device_id=?3
          AND revoked_at IS NOT NULL AND id IN (SELECT token_id FROM refs)`,
      canonical.id,
      uid,
      legacy.id,
    );
  } else {
    tx.write(
      "UPDATE tokentracker_device_tokens SET device_id=? WHERE user_id=? AND device_id=?",
      canonical.id,
      uid,
      legacy.id,
    );
  }
  tx.write(
    "DELETE FROM tokentracker_device_machine WHERE device_id=?",
    legacy.id,
  );
  tx.write(
    "UPDATE tokentracker_devices SET revoked_at=? WHERE user_id=? AND id=?",
    now,
    uid,
    legacy.id,
  );
}
