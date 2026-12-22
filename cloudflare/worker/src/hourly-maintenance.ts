// A single transaction remains small. At four batches per idle tick, 40% of
// the two-minute slots can cover 110k cold rows/day. Limit the daily burst as
// well as each tick so recovering history cannot consume a whole billing cycle.
const batchSize = 96;
const maxBatches = 4;
export const dailyPackLimit = 153_600;
const sliceMs = 2500;
const maxDatabaseMs = 180;

// The WITHOUT ROWID table's update index also contains its five primary-key
// columns. Seek on all six: an entire import can share one updated_at value.
const key = "user_id,device_id,source,model,hour_start";
const position = "updated_at," + key;
const page = `WITH oldest AS MATERIALIZED (
  SELECT ${position} FROM tokentracker_hourly INDEXED BY tokentracker_hourly_updated
  WHERE (${position}) > (
    SELECT ${position} FROM hourly_pack_cursor WHERE id=1
    UNION ALL SELECT '','','','','','' WHERE NOT EXISTS (SELECT 1 FROM hourly_pack_cursor WHERE id=1)
    LIMIT 1
  ) AND updated_at<?1
  ORDER BY ${position} LIMIT 160
)`;
const eligible = `hour_start>='1970' AND hour_start<?1
  AND hour_start IS strftime('%Y-%m-%dT%H:%M:%S',substr(hour_start,1,19))
    ||printf('.%06dZ',CAST(substr(hour_start,21,6) AS INTEGER))`;

// Check work that could have arrived since the scheduler's last read.
const idle = `EXISTS (SELECT 1 FROM hourly_slots LIMIT 1)
  AND NOT EXISTS (SELECT 1 FROM report_dirty_days)
  AND NOT EXISTS (SELECT 1 FROM community_refresh_guard
    WHERE slot=1 AND julianday(started_at)>julianday('now')-10.0/1440)
  AND NOT EXISTS (SELECT 1 FROM report_refresh_claim b
    WHERE b.kind='badges' AND julianday(b.started_at)>julianday('now','-15 minutes')
      AND NOT EXISTS (SELECT 1 FROM report_refresh_claim
        WHERE kind='badges-completed' AND started_at>=b.started_at))
  AND NOT EXISTS (SELECT 1 FROM report_refresh_claim WHERE kind IN (
    'hourly-storage-paused','moderation-requested','badges-requested','total-requested','community-requested'
  ))`;
const blocked = `NOT EXISTS (SELECT 1 FROM oldest WHERE ${eligible})`;

// Evaluate the page AFTER advancing past a blocked range. changes() after
// an INSTEAD OF INSERT view does not report the number of moved records.
// The receipt is also the limit for the immediately following statement.
const receipt = `${page}, sample AS (
    SELECT count(*) AS scanned,count(*) FILTER (WHERE ${eligible}) AS eligible_count,
           min(max(updated_at,hour_start)) FILTER (WHERE ${eligible}) AS oldest_at FROM oldest
  ), bounded AS (
    SELECT *,min(${batchSize},eligible_count,max(0,${dailyPackLimit}-
      coalesce((SELECT packed FROM hourly_maintenance_daily WHERE day=substr(?2,1,10)),0))) AS moving
    FROM sample
  )
  INSERT INTO hourly_maintenance_daily
    (day,checked_at,last_moved_at,ticks,batches,packed,full_batches,
     last_scanned,last_eligible,last_packed,oldest_eligible_at)
  SELECT substr(?2,1,10),?2,CASE WHEN moving>0 THEN ?2 END,?3,1,moving,moving=${batchSize},
         scanned,eligible_count,moving,oldest_at
  FROM bounded WHERE ${idle}
  ON CONFLICT(day) DO UPDATE SET
    checked_at=excluded.checked_at,
    last_moved_at=coalesce(excluded.last_moved_at,hourly_maintenance_daily.last_moved_at),
    ticks=hourly_maintenance_daily.ticks+excluded.ticks,
    batches=hourly_maintenance_daily.batches+1,
    packed=hourly_maintenance_daily.packed+excluded.packed,
    full_batches=hourly_maintenance_daily.full_batches+excluded.full_batches,
    last_scanned=excluded.last_scanned,last_eligible=excluded.last_eligible,
    last_packed=excluded.last_packed,oldest_eligible_at=excluded.oldest_eligible_at
  RETURNING last_scanned,last_eligible,last_packed,packed`;

type PageReceipt = {
  last_scanned: number;
  last_eligible: number;
  last_packed: number;
  packed: number;
};

export async function packIdleHours(db: D1Database, first = true) {
  // Freeze the UTC cutoff for the whole transaction, including at midnight.
  const at = new Date().toISOString();
  const cutoff = new Date(Date.parse(at) - 2 * 86400_000).toISOString().slice(0, 10);
  // Advance only across fully ineligible pages. When a page has 97+ good
  // rows, its remaining keys must stay ahead of the cursor on the next tick.
  // A failed round trip rolls back both the cursor and every move.
  const results = await db.batch<PageReceipt>([
    db.prepare(`${page} DELETE FROM hourly_pack_cursor
      WHERE id=1 AND ${idle} AND ${blocked} AND (SELECT count(*) FROM oldest)<160`).bind(cutoff),
    db.prepare(`${page} INSERT OR REPLACE INTO hourly_pack_cursor(id,${position})
      SELECT 1,${position} FROM oldest WHERE ${idle} AND ${blocked}
      ORDER BY ${position} LIMIT 1 OFFSET 159`).bind(cutoff),
    db.prepare(receipt).bind(cutoff, at, Number(first)),
    db.prepare(`${page} INSERT INTO hourly_pack SELECT ${key} FROM oldest
      WHERE ${idle} AND ${eligible}
      LIMIT coalesce((SELECT last_packed FROM hourly_maintenance_daily
        WHERE day=substr(?2,1,10) AND checked_at=?2),0)`).bind(cutoff, at),
  ]);
  const row = results[2].results[0];
  return {
    moved: row?.last_packed ?? 0,
    // A partial page can still have more than one batch of eligible keys.
    more: !!row && row.packed < dailyPackLimit && !results[0].meta.changes &&
      (row.last_scanned === 160 || row.last_eligible > row.last_packed),
    duration: results.reduce((sum, r) => sum + r.meta.duration, 0),
  };
}

export async function maintainHourlyHistory(db: D1Database, deadline: number) {
  const until = Math.min(deadline, Date.now() + sliceMs);
  let moved = 0, spent = 0;
  for (let i = 0; i < maxBatches && Date.now() + 250 < until; i++) {
    // Yield to interactive requests. Every batch rechecks urgent work and
    // the pause flag. Never retry a transaction with an uncertain outcome.
    if (i) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (Date.now() + 250 >= until) break;
    }
    const batch = await packIdleHours(db, i === 0);
    moved += batch.moved;
    spent += batch.duration;
    if (!batch.more || batch.duration >= 90 || spent >= maxDatabaseMs) break;
  }
  return moved;
}

// Administrative diagnostics only. Return no keys, model names or usage.
// This is the next bounded page, never an assertion about the entire backlog.
export async function maintenanceHealth(db: D1Database) {
  const now = new Date();
  const cutoff = new Date(+now - 2 * 86400_000).toISOString().slice(0, 10);
  const [probe, history, reports] = await db.withSession("first-primary").batch([
    db.prepare(`${page} SELECT count(*) AS scanned,
      count(*) FILTER (WHERE ${eligible}) AS eligible,
      min(max(updated_at,hour_start)) FILTER (WHERE ${eligible}) AS oldest_eligible_at,
      EXISTS(SELECT 1 FROM report_refresh_claim WHERE kind='hourly-storage-paused') AS paused,
      EXISTS(SELECT 1 FROM hourly_slots LIMIT 1) AS active FROM oldest`).bind(cutoff),
    db.prepare(`SELECT day,checked_at,last_moved_at,ticks,batches,packed,full_batches
      FROM hourly_maintenance_daily ORDER BY day DESC LIMIT 7`),
    db.prepare(`SELECT
      (SELECT generated_at FROM community_snapshot WHERE id='total') AS community_at,
      (SELECT started_at FROM report_refresh_claim WHERE kind='badges') AS badges_started_at,
      (SELECT started_at FROM report_refresh_claim WHERE kind='badges-completed') AS badges_completed_at,
      (SELECT kind FROM report_refresh_claim WHERE kind GLOB 'badges-failure-*'
       ORDER BY started_at DESC LIMIT 1) AS badge_failure_kind,
      (SELECT max(started_at) FROM report_refresh_claim WHERE kind GLOB 'badges-failure-*') AS badge_failure_at,
      coalesce((SELECT part+1 FROM report_total_parts ORDER BY part DESC LIMIT 1),0) AS range_high_water,
      (SELECT count(*) FROM (SELECT 1 FROM report_dirty_days LIMIT 257)) AS pending_capped,
      (SELECT min(started_at) FROM report_refresh_claim WHERE kind IN
       ('community-requested','moderation-requested','badges-requested','total-requested')) AS requested_at`),
  ]);
  return {
    version: 1,
    observed_at: now.toISOString(),
    cutoff,
    daily_limit: dailyPackLimit,
    primary_bytes: probe.meta.size_after,
    page: probe.results[0],
    daily: history.results,
    reports: reports.results[0],
  };
}
