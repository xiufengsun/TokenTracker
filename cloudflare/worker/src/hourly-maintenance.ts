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
  ) AND updated_at<date('now','-2 days')
  ORDER BY ${position} LIMIT 160
)`;
const eligible = `hour_start>='1970' AND hour_start<date('now','-2 days')
  AND hour_start IS strftime('%Y-%m-%dT%H:%M:%S',substr(hour_start,1,19))
    ||printf('.%06dZ',CAST(substr(hour_start,21,6) AS INTEGER))`;

// Check work that could have arrived since the scheduler's last read.
const idle = `EXISTS (SELECT 1 FROM hourly_slots LIMIT 1)
  AND NOT EXISTS (SELECT 1 FROM report_dirty_days)
  AND NOT EXISTS (SELECT 1 FROM report_refresh_claim WHERE kind IN (
    'hourly-storage-paused','moderation-requested','badges-requested','total-requested','community-requested'
  ))`;
const blocked = `NOT EXISTS (SELECT 1 FROM oldest WHERE ${eligible})`;

export async function packIdleHours(db: D1Database) {
  // Advance only across fully ineligible pages. When a page has 97+ good
  // rows, its remaining keys must stay ahead of the cursor on the next tick.
  // A failed round trip rolls back both the cursor and every move.
  await db.batch([
    db.prepare(`${page} DELETE FROM hourly_pack_cursor
      WHERE id=1 AND ${idle} AND ${blocked} AND (SELECT count(*) FROM oldest)<160`),
    db.prepare(`${page} INSERT OR REPLACE INTO hourly_pack_cursor(id,${position})
      SELECT 1,${position} FROM oldest WHERE ${idle} AND ${blocked}
      ORDER BY ${position} LIMIT 1 OFFSET 159`),
    db.prepare(`${page} INSERT INTO hourly_pack SELECT ${key} FROM oldest
      WHERE ${idle} AND ${eligible} LIMIT 96`),
  ]);
}
