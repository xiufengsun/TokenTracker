import {
  costGroupJson,
  parseCostGroup,
  rankedCostRows,
  type CloudCostProvenance,
} from "./report-cost-provenance.ts";

export interface UsageRow {
  bucket: string;
  hour_start?: string;
  timestamp?: string;
  source: string;
  model: string;
  pricing_tier: string;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_creation_input_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
  conversations: number;
  total_cost_usd?: number;
  cost_provenance?: CloudCostProvenance;
}

export const quantities = [
  "total_tokens",
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "reasoning_output_tokens",
  "conversations",
] as const;

export const DAY = 86_400_000;

// The sync slot and the pre-split history still use the legacy cluster.
// Namespace a separated device even when its ID is the cluster's own ID.
export const reportClusterKey = `CASE WHEN h.source='cursor' THEN ''
  WHEN h.hour_start >= dm.usage_separate_from THEN 'device:' || h.device_id
  ELSE COALESCE(dm.machine_cluster_id,h.device_id) END`;

export function shiftDay(day: string, days: number) {
  return new Date(Date.parse(day + "T00:00:00Z") + days * DAY)
    .toISOString()
    .slice(0, 10);
}

export type BucketSize = "day" | "month" | "hour" | "hour-of-day" | "all";
export interface Clock {
  day(at: Date): string;
  offsetMinutes(time: number): number;
  fixedOffsetMinutes?: number;
}

export function reportClock(tz: string | null, offset: string | null): Clock {
  let formatter: Intl.DateTimeFormat | undefined;
  if (tz) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        timeZoneName: "longOffset",
      });
    } catch {
      /* The source database falls back to the caller's fixed offset. */
    }
  }
  const numericOffset = Number(offset);
  function offsetMinutes(time: number) {
    if (!formatter)
      return Number.isFinite(numericOffset) ? Math.trunc(numericOffset) : 0;
    const zone = formatter
      .formatToParts(time)
      .find((part) => part.type === "timeZoneName")?.value;
    const match = /^GMT([+-])(\d\d):(\d\d)$/.exec(zone || "");
    return match
      ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]))
      : 0;
  }
  return {
    offsetMinutes,
    fixedOffsetMinutes: !formatter ? offsetMinutes(0)
      : formatter.resolvedOptions().timeZone === "UTC" ? 0 : undefined,
    day: (at) =>
      new Date(+at + offsetMinutes(+at) * 60_000).toISOString().slice(0, 10),
  };
}

// SQLite has no IANA timezone database. Bind UTC offsets for each DST interval so
// the database can group on local dates without sending every hourly row out to JS.
function clockExpression(clock: Clock, start: number, end: number) {
  if (clock.fixedOffsetMinutes !== undefined)
    return { expression: "?", parameters: [clock.fixedOffsetMinutes] };
  const parameters: (number | string)[] = [];
  const steps: string[] = [];
  let previous = clock.offsetMinutes(start);
  for (let utc = start; utc < end; utc += DAY) {
    const last = Math.min(utc + DAY, end);
    const next = clock.offsetMinutes(last);
    if (next === previous) continue;
    let low = utc / 60_000;
    let high = last / 60_000;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (clock.offsetMinutes(mid * 60_000) === previous) low = mid;
      else high = mid;
    }
    steps.push("WHEN hour_start < ? THEN ?");
    parameters.push(
      new Date(high * 60_000).toISOString().replace(".000Z", ".000000Z"),
      previous,
    );
    previous = next;
  }
  parameters.push(previous);
  return {
    expression: steps.length ? "CASE " + steps.join(" ") + " ELSE ? END" : "?",
    parameters,
  };
}

function usageWindow(from: string, to: string, clock: Clock) {
  const start = Date.parse(from + "T00:00:00Z");
  const end = Date.parse(shiftDay(to, 1) + "T00:00:00Z");
  const nextUtcDay = (Math.floor(Date.now() / DAY) + 1) * DAY;
  const broadStart = start - DAY;
  const broadEnd = Math.min(end + DAY, nextUtcDay);
  if (broadStart >= broadEnd) return null;
  const offset = clockExpression(clock, broadStart, broadEnd);
  const offsets = offset.parameters.filter(
    (value) => typeof value === "number",
  );
  const first = Math.max(
    broadStart,
    start - Math.max(...offsets) * 60_000 - 1000,
  );
  const last = Math.min(broadEnd, end - Math.min(...offsets) * 60_000 + 1000);
  if (last <= first) return null;
  const stamp = (value: number) =>
    new Date(value).toISOString().replace(".000Z", ".000000Z");
  return { fromStamp: stamp(first), toStamp: stamp(last), offset };
}
export function deviceTotalsStatement(
  db: D1Database,
  userId: string,
  from: string,
  to: string,
  clock: Clock,
  allowedDevices?: string[],
) {
  if (to < from || allowedDevices?.length === 0) return null;
  const window = usageWindow(from, to, clock);
  if (!window) return null;
  const { fromStamp, toStamp, offset } = window;
  // Filter streams before decoding archived hours. Reuse the same binding
  // in both arms of the UNION, including a user's multi-alias machine.
  const filter = allowedDevices
    ? "h.device_id IN (SELECT value FROM json_each(?4))"
    : undefined;
  return db
    .prepare(
      `SELECT h.device_id,sum(h.total_tokens) AS tokens
    FROM (${ownerHours("h.device_id,h.user_id,h.source,h.hour_start,h.total_tokens", undefined, filter)}) h JOIN tokentracker_devices d ON d.user_id=h.user_id AND d.id=h.device_id
    WHERE h.user_id=?1 AND h.hour_start>=?2 AND h.hour_start<?3 AND d.revoked_at IS NULL
      AND h.source NOT IN ('cursor','trae-cn')
      AND date(datetime(h.hour_start, printf('%d minutes', ${offset.expression}))) BETWEEN ? AND ?
    GROUP BY h.device_id`,
    )
    .bind(
      userId,
      fromStamp,
      toStamp,
      ...(allowedDevices ? [JSON.stringify(allowedDevices)] : []),
      ...offset.parameters,
      from,
      to,
    );
}
const reportDevices = `active AS (SELECT id FROM tokentracker_devices WHERE user_id=?1 AND revoked_at IS NULL),
  selected AS (SELECT id FROM active WHERE id=?4 OR NOT EXISTS (SELECT 1 FROM active WHERE id=?4))`;
// Skip window ranking only when the selected devices cannot overlap.
// Multiple Cursor uploaders still compete across device boundaries.
const deviceProbeLimit = 16;
const hourlyDevices = `hourly_bounds AS MATERIALIZED (
  SELECT (SELECT device_id FROM hourly_sources WHERE user_id=?1 ORDER BY device_id LIMIT 1) AS first_id,
         (SELECT device_id FROM hourly_sources WHERE user_id=?1 ORDER BY device_id DESC LIMIT 1) AS last_id
), history_ids(id) AS (
  SELECT first_id FROM hourly_bounds WHERE first_id<>last_id
  UNION ALL SELECT (SELECT device_id FROM hourly_sources WHERE user_id=?1 AND device_id>prev.id ORDER BY device_id LIMIT 1)
    FROM history_ids prev WHERE prev.id<(SELECT last_id FROM hourly_bounds) LIMIT ${deviceProbeLimit + 1}
), hourly_devices AS MATERIALIZED (
  SELECT CASE
    WHEN first_id IS last_id THEN 0
    WHEN ?5=0 AND EXISTS (SELECT 1 FROM selected s LEFT JOIN tokentracker_device_machine m ON m.device_id=s.id
      GROUP BY coalesce(m.machine_cluster_id,s.id) HAVING count(*)>1) THEN 1
    WHEN EXISTS (SELECT 1 FROM history_ids LIMIT 1 OFFSET ${deviceProbeLimit}) THEN 1
    WHEN EXISTS (SELECT 1 FROM history_ids d WHERE EXISTS (SELECT 1 FROM hourly_sources h
      WHERE h.user_id=?1 AND h.device_id=d.id AND h.source='cursor') LIMIT 1 OFFSET 1) THEN 1
    ELSE 0 END AS needs_ranking FROM hourly_bounds
)`;
const clusterKey = reportClusterKey;
const sessionScope = `FROM tokentracker_account_session_states WHERE user_id=?1 AND source='trae-cn'
  AND bucket_start>=?2 AND bucket_start<?3`;
const reportSources =
  "h.source='cursor' OR (?5=0 AND h.source<>'trae-cn' AND h.device_id IN selected)";

// Apply the device guard and projection inside each arm. A join to a UNION view
// would otherwise decode and materialize all counters even on the skipped arm.
function ownerHours(columns: string, rank?: boolean, filter?: string) {
  const scope = rank === undefined ? "" : "hourly_devices d CROSS JOIN ";
  const join = rank
    ? "LEFT JOIN tokentracker_device_machine dm ON dm.device_id=h.device_id"
    : "";
  const guard = rank === undefined
    ? filter ? `AND (${filter})` : ""
    : `AND d.needs_ranking=${rank ? 1 : 0} AND (${filter ?? reportSources})`;
  const select = (table: string, range: string) =>
    `SELECT ${columns} FROM ${scope}${table} h ${join} WHERE h.user_id=?1 AND ${range} ${guard}`;
  return `${select("tokentracker_hourly", "h.hour_start>=?2 AND h.hour_start<?3")}
    UNION ALL ${select("hourly_points", archiveRange("?2", "?3"))}`;
}

// Clock keys sort like their exact UTC strings. Seek the first and last key
// once per query so a one-day read never walks an owner's entire archive.
export function archiveRange(from: string, to: string) {
  return `h.hour_us>=(SELECT t FROM hourly_clock WHERE stamp>=${from} ORDER BY stamp LIMIT 1)
    AND h.hour_us<=(SELECT t FROM hourly_clock WHERE stamp<${to} ORDER BY stamp DESC LIMIT 1)`;
}
const hourTotals = "h.hour_start,h.source,h.model,h.total_tokens";
// Same calendar as getRowPricing in report-pricing.ts, which trusts this tier
// and doesn't check it again. Weekends are Beijing weekends, off-peak since
// 2026-08-22T16:00Z.
export function pricingTierSql(model: string, time: string) {
  // Match JavaScript String.trim(), including tabs, newlines and Unicode whitespace.
  const HY4_WHITESPACE_SQL = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
  // Split before aggregation, even when a user's local day spans UTC New Year.
  // SKU eligibility is still decided by the pricing matcher, not this partition.
  return `CASE WHEN (lower(${model}) GLOB '*gemini-3.[678]-flash*' OR lower(${model}) GLOB '*gemini-3-[678]-flash*')
    AND julianday(${time}) >= julianday('2027-01-01T00:00:00Z') THEN 'gemini_2027'
    WHEN (lower(trim(${model}, ${HY4_WHITESPACE_SQL})) IN ('hy4','hy4-agent') OR lower(trim(${model}, ${HY4_WHITESPACE_SQL})) GLOB '*/hy4' OR lower(trim(${model}, ${HY4_WHITESPACE_SQL})) GLOB '*/hy4-agent')
    AND julianday(${time}) >= julianday('2027-03-31T16:00:00Z') THEN 'hy4_list'
    WHEN (instr(lower(${model}),'deepseek-v4-flash')>0 OR instr(lower(${model}),'deepseek-v4.1-flash')>0
    OR instr(lower(${model}),'deepseek-flash')>0 OR instr(lower(${model}),'deepseek-v4-pro')>0)
  AND (substr(${time},12,2) NOT IN ('01','02','03','06','07','08','09')
    OR (${time}>='2026-08-22T16' AND strftime('%w',${time},'+8 hours') IN ('0','6')))
  THEN 'off_peak' WHEN (instr(lower(${model}),'gpt-5.6')>0 OR instr(lower(${model}),'gemini-4-carbon')>0 OR instr(lower(${model}),'gemini-4.carbon')>0 OR instr(lower(${model}),'gemini-4-argon')>0 OR instr(lower(${model}),'gemini-4.argon')>0)
    AND julianday(${time}) >= julianday('2026-12-01T00:00:00Z') THEN 'december_2026' ELSE 'peak' END`;
}
// Late rollout: daily UTC rollups written before this change are still "peak".
// Derive the effective tier at read time without rewriting stored usage.
export function reportPricingTierSql(alias = ""): string {
  const p = alias ? alias + "." : "";
  return `CASE WHEN ${p}pricing_tier='peak' AND ${p}day>='2026-12-01'
    AND (instr(lower(${p}model),'gpt-5.6')>0 OR instr(lower(${p}model),'gemini-4-carbon')>0 OR instr(lower(${p}model),'gemini-4.carbon')>0 OR instr(lower(${p}model),'gemini-4-argon')>0 OR instr(lower(${p}model),'gemini-4.argon')>0)
    THEN 'december_2026' ELSE ${p}pricing_tier END`;
}
const pricingTier = pricingTierSql("model", "hour_start");
function rollingQuery(
  db: Pick<D1Database, "prepare">,
  userId: string,
  deviceId: string | null,
  from: string,
  to: string,
  clock: Clock,
  projection: (localDay: string) => string,
  bounds: string[],
  allowedDevice?: string,
) {
  if (to < from) return null;
  const window = usageWindow(from, to, clock);
  if (!window) return null;
  // A scoped machine cannot contribute another device's Cursor hours or
  // account-level session states. Revalidate the authorized ID in this batch.
  const input = allowedDevice !== undefined
    ? `active AS (SELECT id FROM tokentracker_devices WHERE user_id=?1
        AND revoked_at IS NULL AND id=?5 AND (?4 IS NULL OR id=?4)),
       observed AS (${ownerHours(hourTotals + ",h.conversations", undefined,
         "h.device_id IN active AND h.source<>'trae-cn'")})`
    : `${reportDevices}, ${hourlyDevices}, observed AS (
    SELECT h.hour_start,h.source,h.model,max(h.total_tokens) AS total_tokens,
      json_group_array(h.conversations ORDER BY h.total_tokens DESC,h.updated_at DESC,h.device_id)->>0 AS conversations
    FROM (${ownerHours(`${hourTotals},h.conversations,h.updated_at,h.device_id,${clusterKey} AS cluster`, true)}) h
    GROUP BY h.cluster,h.hour_start,h.source,h.model
    UNION ALL ${ownerHours(hourTotals + ",h.conversations", false)}
    UNION ALL SELECT bucket_start,source,model,total_tokens,1 ${sessionScope}
  )`;
  const sql = `WITH RECURSIVE ${input} ${projection(`date(hour_start,printf('%d minutes',${window.offset.expression}))`)}`;
  return db
    .prepare(sql)
    .bind(
      userId,
      window.fromStamp,
      window.toStamp,
      deviceId,
      allowedDevice ?? 0,
      ...window.offset.parameters,
      ...bounds,
    );
}
export function rollingUsageStatement(
  db: Pick<D1Database, "prepare">,
  userId: string,
  deviceId: string | null,
  from: string,
  to: string,
  clock: Clock,
  allowedDevice?: string,
) {
  return rollingQuery(
    db,
    userId,
    deviceId,
    from,
    to,
    clock,
    (
      day,
    ) => `, local AS (SELECT ${day} AS bucket,source,model,${pricingTier} AS pricing_tier,total_tokens,conversations
       FROM observed WHERE EXISTS (SELECT 1 FROM active))
     SELECT bucket,sum(total_tokens) AS total_tokens,sum(conversations) AS conversations
     FROM local WHERE bucket BETWEEN ? AND ? GROUP BY bucket,source,model,pricing_tier ORDER BY bucket,source,model,pricing_tier`,
    [from, to],
    allowedDevice,
  );
}
export function rollingTotalsStatement(
  db: Pick<D1Database, "prepare">,
  userId: string,
  deviceId: string | null,
  from: string,
  to: string,
  clock: Clock,
  weekStart: string,
  allowedDevice?: string,
) {
  return rollingQuery(
    db,
    userId,
    deviceId,
    from,
    to,
    clock,
    // Keep the date conversion in a streaming subquery so the aggregates reuse it.
    (
      day,
    ) => `, local AS (SELECT ${day} AS bucket,total_tokens,conversations FROM observed
       WHERE EXISTS (SELECT 1 FROM active) LIMIT -1 OFFSET 0),
     periods AS (SELECT bucket,total_tokens,conversations,bucket>=? AS in_week FROM local WHERE bucket BETWEEN ? AND ?)
     SELECT count(DISTINCT bucket) AS month_days,total(total_tokens) AS month_tokens,total(conversations) AS month_conversations,
       count(DISTINCT bucket) FILTER(WHERE in_week) AS week_days,total(total_tokens) FILTER(WHERE in_week) AS week_tokens,
       total(conversations) FILTER(WHERE in_week) AS week_conversations,
       total(abs(CAST(total_tokens AS REAL)))+total(abs(CAST(conversations AS REAL))) AS magnitude FROM periods`,
    [weekStart, from, to],
    allowedDevice,
  );
}
export async function heatmapUsage(
  db: Pick<D1Database, "prepare">,
  userId: string,
  deviceId: string | null,
  from: string,
  to: string,
  clock: Clock,
) {
  if (to < from) return [];
  const window = usageWindow(from, to, clock);
  if (!window) return [];
  const sql = `WITH RECURSIVE ${reportDevices}, ${hourlyDevices}, observed AS (
    SELECT h.hour_start,h.source,h.model,max(h.total_tokens) AS tokens
    FROM (${ownerHours(`${hourTotals},${clusterKey} AS cluster`, true)}) h
    GROUP BY h.cluster,h.hour_start,h.source,h.model
    UNION ALL ${ownerHours(hourTotals, false)}
    UNION ALL SELECT bucket_start,source,model,total_tokens ${sessionScope}
  ), local AS (
    SELECT date(hour_start,printf('%d minutes',${window.offset.expression})) AS bucket,source,model,tokens
    FROM observed WHERE EXISTS (SELECT 1 FROM active) LIMIT -1 OFFSET 0
  ) SELECT bucket,model,sum(tokens) AS total_tokens FROM local WHERE bucket BETWEEN ? AND ?
    GROUP BY bucket,source,model ORDER BY bucket,source,model`;
  return (
    await db
      .prepare(sql)
      .bind(
        userId,
        window.fromStamp,
        window.toStamp,
        deviceId,
        0,
        ...window.offset.parameters,
        from,
        to,
      )
      .all<Pick<UsageRow, "bucket" | "model" | "total_tokens">>()
  ).results;
}
export function accountUsageStatement(
  db: Pick<D1Database, "prepare">,
  userId: string,
  deviceId: string | null,
  from: string,
  to: string,
  bucket: BucketSize,
  clock: Clock,
  accountOnly = false,
  withEvidence = true,
  allowedDevices?: string[],
) {
  if (to < from || allowedDevices?.length === 0) return null;
  const window = usageWindow(from, to, clock);
  if (!window) return null;
  const { fromStamp, toStamp, offset } = window;
  const bucketSql = {
    all: "''",
    "hour-of-day": "strftime('%H',local_time)",
    hour: "strftime('%Y-%m-%dT%H:00:00',local_time)",
    month: "substr(local_time,1,7)",
    day: "substr(local_time,1,10)",
  }[bucket];
  const daySql =
    bucket === "hour" ? "date(local_time)" : "substr(local_time,1,10)";
  const fields = quantities.join(", ");
  const averages = quantities.map((c) => "SUM(" + c + ") AS " + c).join(", ");
  const sourceFilter = allowedDevices
    ? "h.device_id IN selected AND h.source<>'trae-cn' AND (?5=0 OR h.source='cursor')"
    : reportSources;
  // The server-authorized singleton has at most one row per hour/source/model,
  // even for Cursor. A client device filter alone never grants this shortcut.
  const single = allowedDevices?.length === 1;
  const ranking = single ? "" : `${hourlyDevices},
    base AS NOT MATERIALIZED (
      ${ownerHours(
        `h.user_id,h.device_id,h.hour_start,h.source,h.model,h.updated_at,${quantities.map((c) => "h." + c)}
        ${withEvidence ? ",h.total_cost_usd,h.cost_coverage" : ""},${clusterKey} AS cluster`,
        true,
        sourceFilter,
      )}
    ), ${
      withEvidence
        ? rankedCostRows()
        : `ranked AS (
      SELECT *,row_number() OVER(PARTITION BY user_id,cluster,hour_start,source,model ORDER BY total_tokens DESC,updated_at DESC,device_id) AS place FROM base
    ), picked AS (SELECT * FROM ranked WHERE place=1)`
    },`;
  const query = `
    WITH RECURSIVE ${
      allowedDevices
        ? `active AS (SELECT id FROM tokentracker_devices
        WHERE user_id=?1 AND revoked_at IS NULL AND id IN (SELECT value FROM json_each(?6))),
      selected AS (SELECT id FROM active WHERE id=?4 OR ?4 IS NULL)`
        : reportDevices
    }, ${ranking}
    observed AS (
      ${single ? "" : `SELECT hour_start,source,model,${fields}${withEvidence ? ",total_cost_usd,cost_coverage,cost_conflict" : ""} FROM picked
      UNION ALL`}
      ${ownerHours(
        `h.hour_start,h.source,h.model,${fields}${withEvidence ? ",h.total_cost_usd,h.cost_coverage,0 AS cost_conflict" : ""}`,
        single ? undefined : false,
        sourceFilter,
      )}
      ${
        allowedDevices
          ? ""
          : `UNION ALL
      SELECT bucket_start,source,model,total_tokens,input_tokens,output_tokens,cached_input_tokens,
             cache_creation_input_tokens,reasoning_output_tokens,1${withEvidence ? ",0,NULL,0" : ""}
      FROM tokentracker_account_session_states WHERE user_id=?1 AND source='trae-cn'
        AND bucket_start>=?2 AND bucket_start<?3`
      }
    ), located AS (
      SELECT *, datetime(hour_start, printf('%d minutes', ${offset.expression})) AS local_time,
        ${pricingTier} AS pricing_tier
      FROM observed WHERE ?5=1 OR EXISTS (SELECT 1 FROM active)
      ${bucket === "hour" ? "" : "LIMIT -1 OFFSET 0"}
    )
    SELECT ${bucketSql} AS bucket,source,model,pricing_tier,${averages}${withEvidence ? "," + costGroupJson() + " AS provenance_json" : ""}
    FROM located WHERE ${daySql} BETWEEN ? AND ?
    GROUP BY bucket,source,model,pricing_tier ORDER BY bucket,source,model,pricing_tier`;
  return db
    .prepare(query)
    .bind(
      userId,
      fromStamp,
      toStamp,
      deviceId,
      Number(accountOnly),
      ...(allowedDevices ? [JSON.stringify(allowedDevices)] : []),
      ...offset.parameters,
      from,
      to,
    );
}
export type UsageRecord = UsageRow & { provenance_json?: string | null };
export function decodeUsage(records: UsageRecord[]) {
  return records.map(({ provenance_json, ...row }) =>
    provenance_json
      ? { ...row, cost_provenance: parseCostGroup(provenance_json) }
      : row,
  );
}

export async function accountUsage(
  ...args: Parameters<typeof accountUsageStatement>
) {
  const query = accountUsageStatement(...args);
  return query ? decodeUsage((await query.all<UsageRecord>()).results) : [];
}
