import {
  costGroupJson,
  rankedCostRows,
  relevantCostSql,
  COST_TOKEN_FIELDS,
} from "./report-cost-provenance";
import { publicRowCost as computeRowCost } from "./report-public-pricing";
import {
  archiveRange,
  pricingTierSql,
  reportClusterKey,
  shiftDay,
} from "./report-usage";
import {
  publishBoardTotals,
  snapshotBounds,
  publicBlocklist,
  publicMembers,
} from "./report-public";
import type { PublicEnv } from "./report-public";
import type { UsageRow } from "./report-usage";
import { reportOwnerGroups } from "./report-ranges";

const tokenFields = [
  "total_tokens",
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_creation_input_tokens",
  "reasoning_output_tokens",
] as const;
const sumFields = tokenFields.map((c) => "sum(" + c + ") AS " + c).join(",");
const reportTable = "tokentracker_leaderboard_rollup_daily_v2";

export class ReportBackfillPending extends Error {
  constructor() {
    super("Historical rollup backfill in progress");
  }
}
export function committedReportDays(through: string) {
  return (
    "NOT EXISTS (SELECT 1 FROM report_dirty_days d WHERE d.day<=" +
    through +
    " AND NOT EXISTS (SELECT 1 FROM tokentracker_leaderboard_rollup_daily_v2 r WHERE r.day=d.day))"
  );
}
export async function canPublishLifetimeReport(
  db: Pick<D1Database, "prepare">,
  through: string,
) {
  return Boolean(
    await db
      .prepare("SELECT 1 WHERE " + committedReportDays("?1"))
      .bind(through)
      .first(),
  );
}
// Limit each transaction to changed owners. For busy days, stage chunks and
// only publish after every owner has been verified against new uploads.
const rollupValues = [...tokenFields, "cost_provenance"];
const rollupColumns =
  "user_id,source,model,day,pricing_tier," + rollupValues.join(",");
const eligibleHourly =
  "(h.source='cursor' OR (h.source NOT IN ('cursor','trae-cn') AND d.id IS NOT NULL AND d.revoked_at IS NULL))";
export function rollupInsertSql(
  fromExpr: string,
  toExpr: string,
  userExpr?: string,
  daySetExpr?: string,
) {
  return (
    `INSERT INTO ${reportTable} (${rollupColumns}) ` +
    rollupSelect(fromExpr, toExpr, userExpr, daySetExpr)
  );
}
function rollupSelect(
  fromExpr: string,
  toExpr: string,
  userExpr?: string,
  daySetExpr?: string,
  evidenceOnly = false,
  userSetExpr?: string,
) {
  const inScope = (
    alias: string,
    time: string,
  ) => `${alias}.${time}>=${fromExpr} AND ${alias}.${time}<${toExpr}
    ${userExpr ? " AND " + alias + ".user_id=" + userExpr : ""}
    ${userSetExpr ? " AND " + alias + ".user_id IN (" + userSetExpr + ")" : ""}
    ${daySetExpr ? " AND substr(" + alias + "." + time + ",1,10) IN (" + daySetExpr + ")" : ""}`;
  const observations = (archive: boolean) => `SELECT h.user_id,h.device_id,h.hour_start,h.source,h.model,
        ${tokenFields.map((c) => "h." + c)},h.conversations,h.updated_at,h.total_cost_usd,h.cost_coverage,
        ${reportClusterKey} AS cluster
      FROM ${archive ? "hourly_points" : "tokentracker_hourly"} h
      LEFT JOIN tokentracker_devices d ON d.id=h.device_id AND d.user_id=h.user_id
      LEFT JOIN tokentracker_device_machine dm ON dm.device_id=h.device_id WHERE ${inScope("h", "hour_start")}
      ${archive ? "AND " + archiveRange(fromExpr, toExpr) : ""}
      ${evidenceOnly ? "AND (h.source='grok' OR (h.source='cursor' AND lower(h.model) GLOB 'grok-bot-*'))" : ""}
      AND ${eligibleHourly}`;
  return `WITH base AS NOT MATERIALIZED (
      ${observations(false)} UNION ALL ${observations(true)}
    ), ${rankedCostRows()}, rows AS (
      SELECT user_id,source,model,hour_start,${tokenFields.join(",")},total_cost_usd,cost_coverage,cost_conflict FROM picked
      UNION ALL SELECT user_id,source,model,bucket_start,${tokenFields.join(",")},0,NULL,0 FROM tokentracker_account_session_states s
        WHERE ${evidenceOnly ? "0 AND" : ""} s.source='trae-cn' AND ${inScope("s", "bucket_start")}
    ), timed AS (
      SELECT *,substr(hour_start,1,10) AS day, ${pricingTierSql("model", "hour_start")} AS tier FROM rows
    ) SELECT user_id,source,model,day,tier,${sumFields},${costGroupJson()} AS proof FROM timed GROUP BY user_id,source,model,day,tier`;
}
const rollupUpdates = rollupValues
  .map((column) => `${column}=excluded.${column}`)
  .join(",");
const rollupChanged = rollupValues
  .map((column) => `${reportTable}.${column} IS NOT excluded.${column}`)
  .join(" OR ");
const maxChangedOwners = 16;
const changedOwners = `SELECT user_id FROM report_changed_accounts WHERE day=?3
  AND NOT EXISTS (SELECT 1 FROM report_day_repair WHERE day=?3)
  AND NOT EXISTS (SELECT 1 FROM report_changed_accounts WHERE day=?3 LIMIT 1 OFFSET ${maxChangedOwners})`;
function dailyRollupQueries(owners?: string) {
  const restrict = (column: string) =>
    owners ? ` AND ${column} IN (${owners})` : "";
  const existing = (archive: boolean) => `SELECT h.user_id,h.source,h.model,${pricingTierSql("h.model", "h.hour_start")}
    FROM ${archive ? "hourly_points" : "tokentracker_hourly"} h
    LEFT JOIN tokentracker_devices d ON d.id=h.device_id AND d.user_id=h.user_id
    WHERE h.hour_start>=?1 AND h.hour_start<?2 AND ${eligibleHourly}${restrict("h.user_id")}
      ${archive ? "AND " + archiveRange("?1", "?2") : ""}`;
  return {
    update: `INSERT INTO ${reportTable} (${rollupColumns})
  WITH rebuilt AS (${rollupSelect("?1", "?2", undefined, undefined, false, owners)}) SELECT * FROM rebuilt WHERE true
  ON CONFLICT(day,user_id,source,model,pricing_tier) DO UPDATE SET ${rollupUpdates}
  WHERE ${rollupChanged}`,
    remove: `DELETE FROM ${reportTable} WHERE day=?3${restrict("user_id")} AND (user_id,source,model,pricing_tier) NOT IN (
  ${existing(false)} UNION ALL ${existing(true)}
  UNION ALL
  SELECT s.user_id,s.source,s.model,${pricingTierSql("s.model", "s.bucket_start")}
  FROM tokentracker_account_session_states s WHERE s.source='trae-cn' AND s.bucket_start>=?1 AND s.bucket_start<?2${restrict("s.user_id")})`,
  };
}
const wholeDay = dailyRollupQueries();
const changedAccounts = dailyRollupQueries(changedOwners);
const smallOwner = `SELECT a.user_id FROM report_changed_accounts a
  WHERE a.day=?3
    AND NOT EXISTS (SELECT 1 FROM report_day_repair WHERE day=?3)
    AND NOT EXISTS (SELECT 1 FROM report_changed_accounts WHERE day=?3 LIMIT 1 OFFSET 1)
    AND NOT EXISTS (SELECT 1 FROM tokentracker_hourly INDEXED BY tokentracker_hourly_user_hour
      WHERE user_id=a.user_id AND hour_start>=?1 AND hour_start<?2
      UNION ALL SELECT 1 FROM hourly_points h WHERE h.user_id=a.user_id AND ${archiveRange("?1", "?2")}
      LIMIT 1 OFFSET 256)
    AND NOT EXISTS (SELECT 1 FROM tokentracker_account_session_states
      WHERE user_id=a.user_id AND source='trae-cn' AND bucket_start>=?1 AND bucket_start<?2 LIMIT 1 OFFSET 64)`;
const smallDay = dailyRollupQueries(smallOwner);
export async function repairSmallDays(db: D1Database, current: boolean) {
  const candidates = await db
    .prepare(
      `SELECT a.day,count(*) AS owners
    FROM report_changed_accounts a WHERE
      ${
        current
          ? `a.day >= coalesce(
        (SELECT min(day) FROM report_dirty_days WHERE day>=min(date('now','start of month'),date('now','weekday 0','-6 days'))),
        ''
      ) AND`
          : ""
      }
      NOT EXISTS(SELECT 1 FROM report_day_repair r WHERE r.day=a.day)
    GROUP BY a.day ORDER BY a.day ${current ? "DESC" : "ASC"} LIMIT 8`,
    )
    .all<{ day: string; owners: number }>();
  if (current && candidates.results.some((r) => r.owners > 1)) return 0;
  return repairSmallDaySet(
    db,
    candidates.results.filter((r) => r.owners === 1),
  );
}
async function repairSmallDaySet(
  db: D1Database,
  candidates: { day: string }[],
) {
  const dates = candidates.slice(0, 6);
  if (!dates.length) return 0;
  const statements = dates.flatMap(({ day }) => {
    const args = [
      day + "T00:00:00.000000Z",
      shiftDay(day, 1) + "T00:00:00.000000Z",
      day,
    ];
    return [
      db.prepare(smallDay.update).bind(...args),
      db.prepare(smallDay.remove).bind(...args),
      db
        .prepare(
          `DELETE FROM report_dirty_days WHERE day=?3 AND EXISTS (${smallOwner}) RETURNING day`,
        )
        .bind(...args),
    ];
  });
  const result = await db.batch(statements);
  return result.reduce(
    (n, r, i) => n + (i % 3 === 2 ? r.results.length : 0),
    0,
  );
}
export function rebuildReportDayStatements(
  db: D1Database,
  day: string,
  tracked = false,
) {
  const from = day + "T00:00:00.000000Z";
  const to = shiftDay(day, 1) + "T00:00:00.000000Z";
  const queries = tracked ? changedAccounts : wholeDay;
  return [
    db
      .prepare(queries.update)
      .bind(...(tracked ? [from, to, day] : [from, to])),
    db.prepare(queries.remove).bind(from, to, day),
    tracked
      ? db
          .prepare(
            `DELETE FROM report_dirty_days WHERE day=?3 AND EXISTS (${changedOwners})`,
          )
          .bind(null, null, day)
      : db.prepare("DELETE FROM report_dirty_days WHERE day=?").bind(day),
  ];
}
async function rebuildDirtyDay(db: D1Database, day: string) {
  try {
    await db.batch(rebuildReportDayStatements(db, day));
  } catch (error) {
    if (
      !(await db
        .prepare("SELECT 1 FROM report_dirty_days WHERE day=?")
        .bind(day)
        .first())
    )
      return;
    if (
      !/(?:timeout|time limit|timed out|execution time|too many|overload|out of memory|SQLITE_INTERRUPT)/i.test(
        String(error),
      )
    )
      throw error;
    console.warn(
      "Report rollup delta hit a D1 limit; rebuilding one queued day",
    );
    await db.batch([
      db.prepare(`DELETE FROM ${reportTable} WHERE day=?`).bind(day),
      db
        .prepare(rollupInsertSql("?1", "?2"))
        .bind(
          day + "T00:00:00.000000Z",
          shiftDay(day, 1) + "T00:00:00.000000Z",
        ),
      db.prepare("DELETE FROM report_dirty_days WHERE day=?").bind(day),
    ]);
  }
}
const chunkUsers = `SELECT user_id FROM report_day_accounts WHERE day=?3 AND verified=0
  AND user_id IN (SELECT value FROM json_each(?4))`;
const nextOwnerList = `SELECT json_group_array(user_id) AS pending FROM (SELECT user_id FROM report_day_accounts WHERE day=?1 AND verified=0 ORDER BY rowid LIMIT 48)`;
const rebuildSelected = rollupSelect(
  "?1",
  "?2",
  undefined,
  undefined,
  false,
  chunkUsers,
);
const stageAll = `INSERT INTO report_day_stage (${rollupColumns}) ${rebuildSelected}`;
const stageChanged = `INSERT INTO report_day_stage (${rollupColumns})
  WITH rebuilt(${rollupColumns}) AS MATERIALIZED (${rebuildSelected}),
  changed AS (
    SELECT r.user_id FROM rebuilt r LEFT JOIN ${reportTable} p USING(day,user_id,source,model,pricing_tier)
    GROUP BY r.user_id HAVING max(p.user_id IS NULL OR ${rollupValues.map((column) => `p.${column} IS NOT r.${column}`).join(" OR ")})
      OR count(*)<>(SELECT count(*) FROM ${reportTable} old WHERE old.day=?3 AND old.user_id=r.user_id)
  ) SELECT * FROM rebuilt WHERE user_id IN changed`;
const verifyIdentical = `UPDATE report_day_accounts AS a SET verified=1
  WHERE a.day=?3 AND a.verified=0 AND a.user_id IN (SELECT value FROM json_each(?4))
    AND NOT EXISTS (SELECT 1 FROM report_day_stage s WHERE s.day=a.day AND s.user_id=a.user_id)
    AND (EXISTS (SELECT 1 FROM tokentracker_hourly h LEFT JOIN tokentracker_devices d ON d.id=h.device_id AND d.user_id=h.user_id
        WHERE h.user_id=a.user_id AND h.hour_start>=?1 AND h.hour_start<?2 AND ${eligibleHourly}
        UNION ALL SELECT 1 FROM hourly_points h LEFT JOIN tokentracker_devices d ON d.id=h.device_id AND d.user_id=h.user_id
        WHERE h.user_id=a.user_id AND ${archiveRange("?1", "?2")} AND ${eligibleHourly})
      OR EXISTS (SELECT 1 FROM tokentracker_account_session_states s WHERE s.user_id=a.user_id
        AND s.source='trae-cn' AND s.bucket_start>=?1 AND s.bucket_start<?2))`;
const canPublish = `EXISTS (SELECT 1 FROM report_day_repair WHERE day=?1 AND initialized=1)
  AND NOT EXISTS (SELECT 1 FROM report_day_accounts WHERE day=?1 AND verified=0)`;
async function repairChunk(db: D1Database, day: string) {
  const from = day + "T00:00:00.000000Z",
    to = shiftDay(day, 1) + "T00:00:00.000000Z";
  const state = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM report_day_repair WHERE day=?1) AS staging,
    EXISTS (SELECT 1 FROM ${reportTable} WHERE day=?1) AS has_baseline, (${nextOwnerList}) AS pending,
    (SELECT count(*) FROM (SELECT 1 FROM report_changed_accounts WHERE day=?1 LIMIT 17)) AS owners`,
    )
    .bind(day)
    .first<{
      staging: number;
      has_baseline: number;
      pending: string;
      owners: number;
    }>();
  if (
    state &&
    !state.staging &&
    state.owners > 0 &&
    state.owners <= maxChangedOwners
  ) {
    if (
      (await db.batch(rebuildReportDayStatements(db, day, true)))[2].meta
        .changes
    )
      return true;
    return !(await db
      .prepare("SELECT 1 FROM report_dirty_days WHERE day=?")
      .bind(day)
      .first());
  }
  if (!state?.staging) {
    if (
      !(await db
        .prepare(
          `SELECT 1 WHERE
      EXISTS (SELECT 1 FROM hourly_usage WHERE hour_start>=?1 AND hour_start<?2 LIMIT 1 OFFSET 512)
      OR EXISTS (SELECT 1 FROM tokentracker_account_session_states WHERE source='trae-cn' AND bucket_start>=?1 AND bucket_start<?2 LIMIT 1 OFFSET 512)
      OR EXISTS (SELECT 1 FROM ${reportTable} WHERE day=?3 LIMIT 1 OFFSET 512)`,
        )
        .bind(from, to, day)
        .first())
    ) {
      await rebuildDirtyDay(db, day);
      return true;
    }
    await db.batch([
      db
        .prepare(
          "INSERT INTO report_day_repair(day) SELECT day FROM report_dirty_days WHERE day=? ON CONFLICT DO NOTHING",
        )
        .bind(day),
      db
        .prepare(
          `INSERT INTO report_day_accounts(day,user_id)
        SELECT ?3,user_id FROM (
          SELECT user_id FROM hourly_usage WHERE hour_start>=?1 AND hour_start<?2
          UNION SELECT user_id FROM tokentracker_account_session_states WHERE source='trae-cn' AND bucket_start>=?1 AND bucket_start<?2
        ) WHERE (SELECT initialized FROM report_day_repair WHERE day=?3)=0 ON CONFLICT DO NOTHING`,
        )
        .bind(from, to, day),
      db
        .prepare(
          "UPDATE report_day_repair SET initialized=1 WHERE day=? AND initialized=0",
        )
        .bind(day),
    ]);
  }
  const owners = state?.staging
    ? state.pending
    : await db.prepare(nextOwnerList).bind(day).first("pending");
  if (owners && owners !== "[]")
    await db.batch([
      db
        .prepare(
          `DELETE FROM report_day_stage WHERE day=?3 AND user_id IN (${chunkUsers})`,
        )
        .bind(null, null, day, owners),
      db
        .prepare(state?.has_baseline ? stageChanged : stageAll)
        .bind(from, to, day, owners),
      ...(state?.has_baseline
        ? [db.prepare(verifyIdentical).bind(from, to, day, owners)]
        : []),
      db
        .prepare(
          `DELETE FROM report_day_accounts WHERE day=? AND verified=0 AND user_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(day, owners),
    ]);
  if (
    await db
      .prepare(
        "SELECT 1 FROM report_day_accounts WHERE day=? AND verified=0 LIMIT 1",
      )
      .bind(day)
      .first()
  )
    return false;
  await db.batch([
    db
      .prepare(
        `INSERT INTO ${reportTable} (${rollupColumns})
      SELECT ${rollupColumns} FROM report_day_stage WHERE day=?1 AND ${canPublish}
      ON CONFLICT(day,user_id,source,model,pricing_tier) DO UPDATE SET ${rollupUpdates} WHERE ${rollupChanged}`,
      )
      .bind(day),
    db
      .prepare(
        `DELETE FROM ${reportTable} AS r WHERE day=?1 AND ${canPublish}
      AND NOT EXISTS (SELECT 1 FROM report_day_accounts a WHERE a.day=r.day AND a.user_id=r.user_id AND a.verified=1)
      AND NOT EXISTS (SELECT 1 FROM report_day_stage s WHERE s.day=r.day AND s.user_id=r.user_id
        AND s.source=r.source AND s.model=r.model AND s.pricing_tier=r.pricing_tier)`,
      )
      .bind(day),
    db
      .prepare(`DELETE FROM report_dirty_days WHERE day=?1 AND ${canPublish}`)
      .bind(day),
  ]);
  return !(await db
    .prepare("SELECT 1 FROM report_dirty_days WHERE day=?")
    .bind(day)
    .first());
}
export async function prepareReportDays(
  db: D1Database,
  maxDays = 1,
  range?: { from: string; to: string; smallBatch?: boolean },
  priority: "oldest" | "current" | "tracked" = "oldest",
): Promise<boolean> {
  const limit = maxDays + 1;
  const oldest = "SELECT day FROM report_dirty_days ORDER BY day LIMIT ?1";
  let query;
  if (range) {
    query = db
      .prepare(
        "SELECT day FROM report_dirty_days WHERE day BETWEEN ? AND ? ORDER BY day DESC LIMIT ?",
      )
      .bind(
        range.from,
        range.to,
        range.smallBatch ? Math.max(6, limit) : limit,
      );
  } else if (priority === "oldest") {
    query = db.prepare(oldest).bind(limit);
  } else {
    const preferred =
      priority === "tracked"
        ? `(SELECT a.day FROM report_changed_accounts a WHERE NOT EXISTS
           (SELECT 1 FROM report_day_repair r WHERE r.day=a.day) ORDER BY a.day LIMIT 1)`
        : `coalesce(
           (SELECT max(day) FROM report_dirty_days WHERE day BETWEEN
             date('now','weekday 0','-6 days') AND date('now','weekday 0')),
           (SELECT max(day) FROM report_dirty_days WHERE day BETWEEN
             date('now','start of month') AND date('now','start of month','+1 month','-1 day')))`;
    query = db
      .prepare(
        `WITH earliest AS (${oldest}), candidates AS (
      SELECT day,1 AS sequence FROM earliest UNION ALL SELECT ${preferred},0
    ) SELECT day FROM candidates WHERE day IS NOT NULL GROUP BY day ORDER BY min(sequence),day LIMIT ?1`,
      )
      .bind(limit);
  }
  let queue = (await query.all<{ day: string }>()).results;
  if (
    range?.smallBatch &&
    queue.length > maxDays &&
    (await repairSmallDaySet(db, queue))
  ) {
    queue = (await query.all<{ day: string }>()).results;
  }
  for (const { day } of queue.slice(0, maxDays)) {
    if (!(await repairChunk(db, day))) return false;
  }
  return queue.length <= maxDays;
}
// A restored PostgreSQL rollup predates the optional evidence column. Compare its
// original token basis with the raw observations before populating metadata. An
// unavailable history must never erase a closed-day token aggregate.
async function populateHistoricalCosts(
  db: D1Database,
  from: string,
  to: string,
) {
  const missing = `FROM ${reportTable} WHERE day BETWEEN ? AND ? AND cost_provenance IS NULL AND ${relevantCostSql}`;
  const pending = (
    await db
      .prepare("SELECT DISTINCT day " + missing + " ORDER BY day LIMIT 33")
      .bind(from, to)
      .all<{ day: string }>()
  ).results;
  for (const { day } of pending.slice(0, 32)) {
    const matching = COST_TOKEN_FIELDS.map((c) => `r.${c}=g.${c}`).join(
      " AND ",
    );
    await db
      .prepare(
        `WITH pending_owners AS MATERIALIZED (
        SELECT DISTINCT user_id FROM ${reportTable} WHERE day=?3 AND cost_provenance IS NULL AND ${relevantCostSql}
      ), grouped AS MATERIALIZED (${rollupSelect("?1", "?2", undefined, undefined, true, "SELECT user_id FROM pending_owners")})
      UPDATE ${reportTable} AS r SET cost_provenance=g.proof FROM grouped g
      WHERE r.day=?3 AND r.cost_provenance IS NULL AND r.day=g.day AND r.user_id=g.user_id AND r.source=g.source
        AND r.model=g.model AND r.pricing_tier=g.tier AND ${matching}`,
      )
      .bind(
        day + "T00:00:00.000000Z",
        shiftDay(day, 1) + "T00:00:00.000000Z",
        day,
      )
      .run();
  }
  if (
    pending.length &&
    (await db
      .prepare("SELECT 1 " + missing + " LIMIT 1")
      .bind(from, to)
      .first())
  ) {
    throw new Error("Historical cost basis unavailable");
  }
}
export type RankPeriod = "week" | "month" | "total";
// Preserve fixed columns for older clients. Public tool slugs come from the
// supported tool catalog below.
const groups: Record<string, string[]> = {
  gpt_tokens: ["codex"],
  claude_tokens: ["claude", "pi-anthropic"],
  gemini_tokens: ["gemini"],
  cursor_tokens: ["cursor"],
  opencode_tokens: ["opencode"],
  openclaw_tokens: ["openclaw"],
  hermes_tokens: ["hermes"],
  kiro_tokens: ["kiro"],
  copilot_tokens: ["copilot", "pi-github-copilot", "pi-copilot"],
  kimi_tokens: ["kimi"],
};
const allSources = Object.values(groups).flat();
// Only supported tools may be published on the public tool board. Keep this
// in sync with SUPPORTED_TOOL_SOURCES in dashboard/src/lib/leaderboard-columns.js
// (AGENT_LOGOS with dots -> pi-dots, kilocode -> kilo-code, plus qoder-cn,
// ollama and mlx). Local custom sources stay in other_tokens and must never
// leak their names through tool_tokens.
export const PUBLIC_TOOL_SOURCES = [
  "acode",
  "antigravity",
  "anythingllm",
  "claude",
  "claude-science",
  "cline",
  "codebuddy",
  "codex",
  "command-code",
  "copilot",
  "craft",
  "cursor",
  "deepai",
  "devin",
  "droid",
  "dsh",
  "dumate",
  "every-code",
  "free-pi",
  "gemini",
  "goose",
  "grok",
  "hermes",
  "kilo-cli",
  "kilo-code",
  "kimi",
  "kiro",
  "lmstudio",
  "mimo",
  "minimax-code",
  "mlx",
  "muse",
  "ollama",
  "omo",
  "omp",
  "openclaw",
  "opencode",
  "opensquilla",
  "pi",
  "pi-dots",
  "prime-agent",
  "qoder",
  "qoder-cn",
  "reasonix",
  "roocode",
  "trae",
  "trae-cn",
  "unsloth",
  "workbuddy",
  "workbuddy-ai",
  "zcode",
  "zed",
];
const sqlList = (s: string[]) => s.map((v) => "'" + v + "'").join(",");
function calcRates(source: string, model: string, pricing_tier: string) {
  const row = {
    bucket: "",
    source,
    model,
    pricing_tier,
    conversations: 0,
    total_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
  } satisfies UsageRow;
  return {
    source,
    model,
    pricing_tier,
    ...Object.fromEntries(
      [
        ["input", "input_tokens"],
        ["output", "output_tokens"],
        ["cached", "cached_input_tokens"],
        ["creation", "cache_creation_input_tokens"],
        ["reasoning", "reasoning_output_tokens"],
      ].map(([dest, key]) => [
        dest,
        computeRowCost({ ...row, [key]: 1_000_000 }),
      ]),
    ),
  };
}

async function updateReportRates(
  db: D1Database,
  from: string,
  to: string,
  owners?: { lower: string; upper: string; first: boolean },
) {
  const dims = (
    await db
      .prepare(
        owners
          ? `SELECT DISTINCT r.source,r.model,r.pricing_tier FROM ${reportTable} r INDEXED BY report_rollup_user
          LEFT JOIN report_model_rates p USING(source,model,pricing_tier) WHERE r.day BETWEEN ? AND ?
          AND r.user_id ${owners.first ? ">=" : ">"} ? AND r.user_id<=? AND p.model IS NULL`
          : "SELECT DISTINCT source,model,pricing_tier FROM " +
              reportTable +
              " WHERE day BETWEEN ? AND ? EXCEPT SELECT source,model,pricing_tier FROM report_model_rates",
      )
      .bind(from, to, ...(owners ? [owners.lower, owners.upper] : []))
      .all<{ source: string; model: string; pricing_tier: string }>()
  ).results;
  for (let i = 0; i < dims.length; i += 100) {
    const rates = dims
      .slice(i, i + 100)
      .map((d) => calcRates(d.source, d.model, d.pricing_tier));
    await db
      .prepare(
        `INSERT INTO report_model_rates SELECT json_extract(value,'$.source'),json_extract(value,'$.model'),
      json_extract(value,'$.pricing_tier'),json_extract(value,'$.input'),json_extract(value,'$.output'),
      json_extract(value,'$.cached'),json_extract(value,'$.creation'),json_extract(value,'$.reasoning') FROM json_each(?)
      WHERE true ON CONFLICT(source,model,pricing_tier) DO NOTHING`,
      )
      .bind(JSON.stringify(rates))
      .run();
  }
}
// A changed rollup invalidates partial totals in D1. Only a live build can
// delay maintenance. A rejected or abandoned build must not block the queue.
export async function buildingTotal(db: D1Database) {
  return !!(await db
    .prepare(
      `SELECT 1 FROM report_refresh_claim
    WHERE kind='total' AND julianday(started_at)>julianday('now')-15.0/1440
    AND EXISTS (SELECT 1 FROM report_refresh_claim WHERE kind='total-build')`,
    )
    .first());
}

export async function refreshRanking(
  env: PublicEnv,
  period: RankPeriod,
  force = false,
) {
  const token = period === "total" ? crypto.randomUUID() : null;
  try {
    return await publishRanking(env, period, force, token);
  } catch (error) {
    // A statement failure rolls back its own batch, not a lease acquired
    // earlier. A late response may even follow a successful publication.
    // Check ownership in the cleanup itself. Never replay the publication,
    // clear a pending request, or release a newer attempt's lease.
    if (token) {
      try {
        await releaseTotalBuild(env.DB, token).run();
      } catch {
        console.warn("Lifetime build cleanup deferred to lease expiry");
      }
    }
    throw error;
  }
}

function releaseTotalBuild(db: D1Database, token: string) {
  return db.prepare(
    "DELETE FROM report_refresh_claim WHERE kind='total-build' AND started_at=?",
  ).bind(token);
}

async function publishRanking(
  env: PublicEnv,
  period: RankPeriod,
  force: boolean,
  token: string | null,
) {
  const db = env.DB,
    blocked = publicBlocklist(env);
  if (!blocked) throw new Error("Leaderboard configuration unavailable");
  if (!force && (await buildingTotal(db)))
    return { upserted: 0, skipped: true };
  const started = new Date().toISOString();
  const { from_day: from, to_day: to } =
    period === "total"
      ? { from_day: "1970-01-01", to_day: started.slice(0, 10) }
      : await snapshotBounds(db, period);
  const claim = await db
    .prepare(
      `INSERT INTO report_refresh_claim VALUES (?,?) ON CONFLICT(kind) DO UPDATE SET
      started_at=excluded.started_at WHERE julianday(started_at)<=julianday(excluded.started_at)-?/86400.0`,
    )
    .bind(period, started, force ? 0 : 30)
    .run();
  if (!claim.meta.changes) return { upserted: 0, skipped: true };
  if (period === "total") {
    await db
      .prepare(
        `INSERT INTO report_refresh_claim VALUES ('total-requested',?)
      ON CONFLICT(kind) DO UPDATE SET started_at=max(started_at,excluded.started_at)`,
      )
      .bind(started)
      .run();
  }
  const through = to < started.slice(0, 10) ? to : started.slice(0, 10);
  const caughtUp = await prepareReportDays(db, period === "total" ? 4 : 3, {
    from,
    to: through,
    smallBatch: period !== "total",
  });
  // During a replay, older closed days can use an already committed rollup.
  // Never move past a missing day or an unprocessed day since the last month snapshot.
  const ready =
    caughtUp ||
    (period === "total" && (await canPublishLifetimeReport(db, through))) ||
    (period === "month" &&
      !!(await db
        .prepare(
          `SELECT 1 WHERE NOT EXISTS (
      SELECT 1 FROM report_dirty_days d WHERE d.day BETWEEN ?1 AND ?2 AND (
        d.day>=coalesce((SELECT substr(generated_at,1,10) FROM tokentracker_leaderboard_snapshots
          WHERE period='month' AND from_day=?1 LIMIT 1), ?1)
        OR NOT EXISTS(SELECT 1 FROM ${reportTable} r WHERE r.day=d.day)
      )
    )`,
        )
        .bind(from, through)
        .first()));
  if (!ready) return { upserted: 0, skipped: true, caught_up: false };
  await populateHistoricalCosts(db, from, through);
  const columns = Object.keys(groups);
  const counts = Object.entries(groups).map(
    ([col, sources]) =>
      `coalesce(sum(u.tokens) FILTER(WHERE u.tool IN (${sqlList(sources)})),0) AS ${col}`,
  );
  const baseSource =
    "lower(trim(substr(r.source,1,instr(r.source || '@','@')-1)))";
  const rateNames = ["input", "cached", "creation", "output", "reasoning"];
  const uncoveredCost = COST_TOKEN_FIELDS.map(
    (col, i) =>
      `(r.${col}-coalesce(json_extract(r.cost_provenance,'$.covered_tokens.${col}'),0))*p.${rateNames[i]}`,
  ).join("+");
  const costSql = `CASE WHEN json_extract(r.cost_provenance,'$.ambiguous')=1 THEN json_extract('conflicting cost observations','$')
    WHEN r.source='grok' AND (instr(lower(r.model),'build-free')>0 OR instr(lower(r.model),'free-tier')>0 OR lower(r.model) GLOB '*-free') THEN 0
    ELSE coalesce(json_extract(r.cost_provenance,'$.reported_usd'),0)+(${uncoveredCost})/1000000.0 END`;
  const claimIsCurrent =
    "(SELECT started_at FROM report_refresh_claim WHERE kind=?1)=?4";
  // The lifetime ranking spans all days. Publish only parts owned by this run.
  const cas = token
    ? claimIsCurrent +
      " AND " +
      committedReportDays("?3") +
      " AND (SELECT started_at FROM report_refresh_claim WHERE kind='total-build')=?5"
    : claimIsCurrent;
  const values = [
    ...columns,
    "other_tokens",
    "tool_tokens",
    "total_tokens",
    "cost",
  ];
  const blockedJson = JSON.stringify([...blocked]);
  // pi routes fold into the Pi family (the same prefix rule outcomes uses),
  // Prime Agent backends fold into Prime Agent, and pi-dots is a standalone
  // product that must stay separate. Fixed-column totals above still use the
  // raw tool names, so routed pricing buckets remain compatible.
  const publicTool = `CASE
          WHEN tool='pi-dots' THEN 'pi-dots'
          WHEN tool GLOB 'pi-*' THEN 'pi'
          WHEN tool GLOB 'prime-agent-*' THEN 'prime-agent'
          WHEN tool IN (${sqlList(PUBLIC_TOOL_SOURCES)}) THEN tool
        END`;
  const aggregate = (ownerFilter: string) => `WITH usage_by_tool AS (
        SELECT user_id,CASE ${baseSource}
          WHEN 'kilocode' THEN 'kilo-code' WHEN 'deepseek' THEN 'dsh'
          WHEN 'kimi-code' THEN 'kimi' ELSE ${baseSource} END AS tool,
          sum(r.total_tokens) AS tokens,sum(${costSql}) AS tool_cost
        FROM ${reportTable} r ${ownerFilter ? "INDEXED BY report_rollup_user" : ""} JOIN report_model_rates p USING(source,model,pricing_tier)
        WHERE r.day BETWEEN ?2 AND ?3 AND r.day<=substr(?4,1,10) AND ${claimIsCurrent} ${ownerFilter} AND r.user_id NOT IN(SELECT value FROM json_each(?5))
          AND NOT EXISTS(SELECT 1 FROM tokentracker_leaderboard_anomaly_flags f WHERE f.user_id=r.user_id AND f.status='auto_excluded')
        GROUP BY user_id,tool
      ), public_usage AS (
        SELECT user_id,${publicTool} AS tool,tokens FROM usage_by_tool
      ), tool_tokens_by_user AS (
        SELECT user_id,json_group_object(tool,tokens) AS tool_tokens FROM (
          SELECT user_id,tool,sum(tokens) AS tokens FROM public_usage
          WHERE tool IS NOT NULL GROUP BY user_id,tool
        ) WHERE tokens>0 GROUP BY user_id
      ) SELECT u.user_id,${counts.join(",")},coalesce(sum(u.tokens) FILTER(WHERE u.tool NOT IN (${sqlList(allSources)})),0) AS other_tokens,
          t.tool_tokens AS tool_tokens,
          sum(u.tokens) AS total_tokens,round(sum(u.tool_cost),2) AS cost
        FROM usage_by_tool u LEFT JOIN tool_tokens_by_user t ON t.user_id=u.user_id
        GROUP BY u.user_id`;
  if (token) {
    const acquired = await db
      .prepare(
        `INSERT INTO report_refresh_claim SELECT 'total-build',?3
      WHERE (SELECT started_at FROM report_refresh_claim WHERE kind=?1)=?2
      ON CONFLICT(kind) DO UPDATE SET started_at=excluded.started_at`,
      )
      .bind(period, started, token)
      .run();
    if (!acquired.meta.changes) return { upserted: 0, skipped: true };
    let part = 0, wait = 0;
    for await (const group of reportOwnerGroups(db)) {
      await updateReportRates(db, from, through, {
        lower: group[0][0],
        upper: group[group.length - 1][1],
        first: part === 0,
      });
      for (const [lower, upper] of group) {
        if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
        const range = `AND r.user_id ${part === 0 ? ">=" : ">"} ?6 AND r.user_id<=?7`;
        const staged = await db
          .prepare(
            `INSERT INTO report_total_parts(part,build,payload)
        SELECT ?9,?8,(SELECT json_group_array(json_array(user_id,${values.join(",")})) FROM (${aggregate(range)}))
        WHERE (SELECT started_at FROM report_refresh_claim WHERE kind='total-build')=?8
        ON CONFLICT(part) DO UPDATE SET build=excluded.build,payload=excluded.payload`,
          )
          .bind(period, from, to, started, blockedJson, lower, upper, token, part)
          .run();
        if (!staged.meta.changes)
          return { upserted: 0, skipped: true, caught_up: false };
        wait = Math.max(200, Math.ceil(staged.meta.duration * 5));
        part++;
      }
    }
  } else {
    await updateReportRates(db, from, through);
  }
  const ranked = token
    ? `SELECT j.value->>0 AS user_id,${values.map((c, i) => "j.value->>" + (i + 1) + " AS " + c).join(",")}
       FROM report_total_parts s,json_each(s.payload) j WHERE s.build=?5 AND ${cas}`
    : aggregate("");
  const rs = await db.batch([
    db
      .prepare(
        `INSERT INTO tokentracker_leaderboard_snapshots(period,from_day,to_day,generated_at,user_id,rank,
      ${columns.join(",")},other_tokens,tool_tokens,total_tokens,estimated_cost_usd,is_public,display_name,avatar_url,github_url)
      WITH ranked AS (${ranked}) SELECT ?1,?2,?3,?4,r.user_id,row_number() OVER(ORDER BY total_tokens DESC,r.user_id),
        ${columns.join(",")},other_tokens,tool_tokens,total_tokens,cost,p.user_id IS NOT NULL,
        p.display_name,p.avatar_url,p.github_url
        FROM ranked r LEFT JOIN (${publicMembers}) p ON p.user_id=r.user_id WHERE true
        ON CONFLICT(period,from_day,to_day,user_id) DO UPDATE SET
          ${["rank", ...columns, "other_tokens", "tool_tokens", "total_tokens", "estimated_cost_usd", "is_public", "display_name", "avatar_url", "github_url", "generated_at"].map((c) => c + "=excluded." + c).join(",")}`,
      )
      .bind(period, from, to, started, token ?? blockedJson),
    db
      .prepare(
        "DELETE FROM tokentracker_leaderboard_snapshots WHERE period=?1 AND from_day=?2 AND to_day=?3 AND generated_at<>?4 AND " +
          cas,
      )
      .bind(period, from, to, started, ...(token ? [token] : [])),
    ...(token
      ? [
          db
            .prepare(
              "DELETE FROM report_refresh_claim WHERE kind='total-requested' AND started_at<=?4 AND " +
                cas,
            )
            .bind(period, from, to, started, token),
          db
            .prepare(
              "DELETE FROM report_refresh_claim WHERE kind='total-build' AND " +
                cas,
            )
            .bind(period, from, to, started, token),
          // A late upload can introduce a missing day during staging. The
          // publication guard then rejects this build. Release only our own
          // marker so repair can run next tick, leaving the request pending.
          releaseTotalBuild(db, token),
        ]
      : []),
  ]);
  if (token && !rs[3].meta.changes)
    return { upserted: 0, skipped: true, caught_up: false };
  // Counts are optional. A consent change or snapshot write invalidates the
  // cache in the same transaction, and the read path can compute a fresh result.
  try {
    await publishBoardTotals(db, period, from, to, started, blocked);
  } catch {
    console.warn("Tool summary deferred", { period });
  }
  return { upserted: rs[0].meta.changes };
}
