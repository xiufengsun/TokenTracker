import {
  canPublishLifetimeReport,
  prepareReportDays,
  ReportBackfillPending,
} from "./report-refresh";
import { rangesPerGroup, reportOwnerGroups } from "./report-ranges";
import { badgeDelay, badgeOverload, BadgePressure } from "./badge-pressure";

const thresholds = ["bronze", "silver", "gold", "diamond"] as const;
const facts = [
  ["token_titan", "tokens", "'{}'"],
  ["big_day", "max_tokens", "json_object('date',best_day)"],
  ["wordsmith", "output_tokens", "'{}'"],
  ["marathoner", "active_days", "'{}'"],
  ["streak", "streak", "json_object('run_start',run_start,'run_end',run_end)"],
  ["weekend_warrior", "weekends", "'{}'"],
  ["momentum", "ratio", "json_object('week',wow_week)"],
  ["polyglot", "models", "json_object('favorite_model',favorite_model)"],
  ["trendsetter", "early_models", "'{}'"],
  ["multitool", "sources", "'{}'"],
  ["podium", "current_rank", "'{}'"],
  ["veteran", "veteran_days", "json_object('first_day',first_day)"],
];
const badgeSql = `WITH usm AS MATERIALIZED (
  SELECT user_id,source,model,day,sum(total_tokens) AS tokens,sum(output_tokens) AS output_tokens
  FROM tokentracker_leaderboard_rollup_daily_v2 INDEXED BY report_rollup_user
  WHERE user_id>?2 AND user_id<=?3 AND day<=date(?1) GROUP BY user_id,source,model,day
), daily AS (
  SELECT user_id,day,sum(tokens) AS tokens,sum(output_tokens) AS output_tokens FROM usm
  GROUP BY user_id,day HAVING sum(tokens)>0
), base AS (
  SELECT user_id,sum(tokens) AS tokens,sum(output_tokens) AS output_tokens,count(*) AS active_days,
    count(*) FILTER(WHERE strftime('%w',day) IN('0','6')) AS weekends,min(day) AS first_day,
    cast(julianday(date(?1))-julianday(min(day)) AS integer) AS veteran_days,max(tokens) AS max_tokens FROM daily GROUP BY user_id
), best AS (
  SELECT user_id,day,row_number() OVER(PARTITION BY user_id ORDER BY tokens DESC,day) AS ord FROM daily
), islands AS (
  SELECT user_id,day,julianday(day)-row_number() OVER(PARTITION BY user_id ORDER BY day) AS grp FROM daily
), streaks AS (
  SELECT user_id,count(*) AS streak,min(day) AS run_start,max(day) AS run_end,
    row_number() OVER(PARTITION BY user_id ORDER BY count(*) DESC,max(day) DESC) AS ord FROM islands GROUP BY user_id,grp
), weeks AS (
  SELECT user_id,date(day,'-6 days','weekday 1') AS wk,sum(tokens) AS tok FROM daily GROUP BY user_id,wk
), prev AS (
  SELECT *,lag(wk) OVER w AS pw,lag(tok) OVER w AS pt FROM weeks WINDOW w AS (PARTITION BY user_id ORDER BY wk)
), growth AS (
  SELECT user_id,wk,tok*1.0/pt AS ratio,row_number() OVER(PARTITION BY user_id ORDER BY tok*1.0/pt DESC,wk) AS ord
    FROM prev WHERE date(wk,'-7 days')=pw AND pt>=10000000
), variety AS (
  SELECT user_id,count(DISTINCT model) AS models,count(DISTINCT source) AS sources FROM usm WHERE tokens>0 GROUP BY user_id
), debut AS MATERIALIZED (
  SELECT json_extract(value,'$[0]') AS model,json_extract(value,'$[1]') AS debut FROM json_each(?4)
), early AS (
  SELECT u.user_id,count(*) AS early_models FROM (SELECT user_id,model,min(day) AS first_day FROM usm GROUP BY user_id,model) u
    JOIN debut d USING(model) WHERE u.first_day<=date(d.debut,'+7 days') GROUP BY u.user_id
), fav AS (
  SELECT user_id,model,row_number() OVER(PARTITION BY user_id ORDER BY sum(tokens) DESC,model) AS ord FROM usm GROUP BY user_id,model
), ranks AS (
  SELECT user_id,min(rank) AS current_rank FROM tokentracker_leaderboard_snapshots WHERE period='total' AND user_id>?2 AND user_id<=?3
    AND to_day=(SELECT max(to_day) FROM tokentracker_leaderboard_snapshots WHERE period='total') GROUP BY user_id
), all_facts AS MATERIALIZED (
  SELECT b.*,bd.day AS best_day,s.streak,s.run_start,s.run_end,g.ratio,g.wk AS wow_week,
    v.models,v.sources,f.model AS favorite_model,e.early_models,r.current_rank FROM base b
  LEFT JOIN best bd ON bd.user_id=b.user_id AND bd.ord=1 LEFT JOIN streaks s ON s.user_id=b.user_id AND s.ord=1
  LEFT JOIN growth g ON g.user_id=b.user_id AND g.ord=1 LEFT JOIN variety v ON v.user_id=b.user_id
  LEFT JOIN fav f ON f.user_id=b.user_id AND f.ord=1 LEFT JOIN early e ON e.user_id=b.user_id LEFT JOIN ranks r ON r.user_id=b.user_id
), measures AS (
  SELECT user_id,c.badge_id,CASE c.badge_id ${facts.map(([id, col]) => "WHEN '" + id + "' THEN " + col).join(" ")} END AS val,
    CASE c.badge_id ${facts.map(([id, , meta]) => "WHEN '" + id + "' THEN " + meta).join(" ")} END AS meta
    FROM all_facts CROSS JOIN tokentracker_badge_catalog c
), earned AS (
  SELECT m.*,c.lower_is_better,CASE
    ${[...thresholds]
      .reverse()
      .map(
        (name, i) =>
          "WHEN (c.lower_is_better AND val<=c." +
          name +
          ") OR (NOT c.lower_is_better AND val>=c." +
          name +
          ") THEN " +
          (4 - i),
      )
      .join(" ")}
    ELSE 0 END AS tier FROM measures m JOIN tokentracker_badge_catalog c USING(badge_id) WHERE val IS NOT NULL
), merged AS MATERIALIZED (
  SELECT e.user_id,e.badge_id,max(coalesce(b.tier,0),e.tier) AS tier,
    CASE WHEN e.lower_is_better THEN min(coalesce(b.metric_value,e.val),e.val) ELSE e.val END AS metric,
    json_patch(coalesce(b.meta,'{}'),e.meta) AS metadata,b.tier AS prior,b.metric_value AS old_metric,b.meta AS old_meta
  FROM earned e LEFT JOIN tokentracker_user_badges b USING(user_id,badge_id)
)
SELECT user_id,badge_id,tier,metric,metadata,prior FROM merged
WHERE prior IS NULL OR prior<>tier OR old_metric IS NOT metric OR metadata IS NOT old_meta
ORDER BY user_id,badge_id`;
const ownsRun = `EXISTS (SELECT 1 FROM report_refresh_claim WHERE kind='badges' AND started_at=?1)
  AND NOT EXISTS (SELECT 1 FROM report_refresh_claim WHERE kind='badges-legacy-authority')`;
const badgeWrite = `INSERT INTO tokentracker_user_badges AS b
  (user_id,badge_id,tier,metric_value,meta,updated_at,${thresholds.map((t) => t + "_at," + t + "_no").join(",")})
  SELECT value->>0,value->>1,value->>2,value->>3,value->>4,?1,
    ${thresholds.map((_, i) => `CASE WHEN value->>${5 + i} IS NOT NULL THEN ?1 END,value->>${5 + i}`).join(",")}
  FROM json_each(?2) WHERE ${ownsRun}
  ON CONFLICT(user_id,badge_id) DO UPDATE SET
    tier=max(b.tier,excluded.tier),metric_value=excluded.metric_value,meta=excluded.meta,updated_at=excluded.updated_at,
    ${thresholds.flatMap((t) => ["at", "no"].map((s) => `${t}_${s}=coalesce(b.${t}_${s},excluded.${t}_${s})`)).join(",")}`;
async function badgeRanges(session: D1DatabaseSession, day: string, pressure: BadgePressure) {
  const models = new Map<
    string,
    { model: string; first_day: string; owners: number }
  >();
  let first = day;
  const bounds: [string, string][] = [];
  for await (const group of reportOwnerGroups(session)) {
    // Owners cannot straddle groups. Count each model's distinct owners
    // across four ranges at once, without summing overlapping populations.
    const page = await pressure.select<{ model: string; first_day: string; owners: number }>(
      session.prepare(
        `SELECT model,min(day) AS first_day,count(DISTINCT user_id) AS owners
      FROM tokentracker_leaderboard_rollup_daily_v2 INDEXED BY report_rollup_user
      WHERE user_id>?1 AND user_id<=?2 AND day<=?3 GROUP BY model`,
      )
      .bind(group[0][0], group[group.length - 1][1], day),
    );
    for (const row of page.results) {
      const known = models.get(row.model);
      if (!known) models.set(row.model, row);
      else {
        known.owners += row.owners;
        if (row.first_day < known.first_day) known.first_day = row.first_day;
      }
      if (row.first_day < first) first = row.first_day;
    }
    bounds.push(...group);
  }
  const cutoff = new Date(Date.parse(first + "T00:00:00Z") + 30 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const debuts = JSON.stringify(
    [...models.values()]
      .filter((m) => m.owners >= 5 && m.first_day >= cutoff)
      .map((m) => [m.model, m.first_day]),
  );
  return { bounds, debuts };
}
type BadgeAttempt = {
  now: string;
  phase: "claim" | "rollups" | "ranges" | "serials" | "measures" | "awards" | "completion";
};

function failureClass(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (badgeOverload(error)) return "overload";
  if (/too many subrequests|too many (?:D1 |API )?(?:requests|queries)|query limit/i.test(message)) return "limit";
  if (/timeout|timed out|connection|network|overloaded/i.test(message)) return "transport";
  if (/ownership changed|refresh interrupted/i.test(message)) return "ownership";
  if (/constraint/i.test(message)) return "constraint";
  if (/D1_ERROR|SQLITE_/i.test(message)) return "database";
  return "other";
}

export async function refreshAchievements(db: D1Database) {
  const attempt: BadgeAttempt = { now: new Date().toISOString(), phase: "claim" };
  try {
    return await computeAchievements(db, attempt);
  } catch (error) {
    if (error instanceof ReportBackfillPending) throw error;
    const kind = "badges-failure-" + attempt.phase + "-" + failureClass(error);
    // Only a fixed category and the attempt time may be persisted. Never
    // replay an ambiguous write, or record a failure after a committed run.
    console.warn("Badge refresh failed", { kind });
    try {
      if (badgeOverload(error)) await badgeDelay(12_000);
      await db.prepare(`INSERT INTO report_refresh_claim(kind,started_at)
        SELECT ?2,?1 WHERE ${ownsRun} AND NOT EXISTS (
          SELECT 1 FROM report_refresh_claim WHERE kind='badges-completed' AND started_at>=?1)
        ON CONFLICT(kind) DO UPDATE SET started_at=excluded.started_at`)
        .bind(attempt.now, kind).run();
    } catch {
      // If D1 itself is unavailable, the original claim still drives recovery.
    }
    throw error;
  }
}

async function computeAchievements(db: D1Database, attempt: BadgeAttempt) {
  const { now } = attempt, day = now.slice(0, 10);
  const claim = await db
    .prepare(
      `INSERT INTO report_refresh_claim(kind,started_at)
    SELECT 'badges',?1 WHERE NOT EXISTS (SELECT 1 FROM report_refresh_claim WHERE kind='badges-legacy-authority')
    ON CONFLICT(kind) DO UPDATE SET started_at=excluded.started_at
    WHERE julianday(started_at)<=julianday(excluded.started_at,'-5 minutes')
      AND (julianday(started_at)<=julianday(excluded.started_at,'-15 minutes')
        OR EXISTS (SELECT 1 FROM report_refresh_claim done WHERE done.kind='badges-completed'
                    AND done.started_at>=report_refresh_claim.started_at))`,
    )
    .bind(now)
    .run();
  if (!claim.meta.changes) {
    if (
      await db
        .prepare(
          "SELECT 1 FROM report_refresh_claim WHERE kind='badges-legacy-authority'",
        )
        .first()
    )
      throw new ReportBackfillPending();
    return 0;
  }
  attempt.phase = "rollups";
  const session = db.withSession("first-primary");
  if (
    !(await canPublishLifetimeReport(session, day)) &&
    !(await prepareReportDays(db))
  )
    throw new ReportBackfillPending();
  const outstanding = await session.prepare(
    "SELECT user_id FROM report_changed_accounts WHERE day<=? LIMIT 1025",
  ).bind(day).all<{ user_id: string }>();
  if (outstanding.results.length > 1024) throw new ReportBackfillPending();
  const pending = new Set(outstanding.results.map((row) => row.user_id));
  attempt.phase = "ranges";
  const pressure = new BadgePressure(async () => Boolean(await db.prepare(
    `SELECT 1 WHERE ${ownsRun} AND NOT EXISTS (
      SELECT 1 FROM report_refresh_claim WHERE kind='badges-completed' AND started_at>=?1)`,
  ).bind(now).first()));
  const { bounds, debuts } = await badgeRanges(session, day, pressure);
  attempt.phase = "serials";
  const maxima = await session
    .prepare(
      `SELECT badge_id,${thresholds
        .map(
          (t) =>
            `coalesce((SELECT max(${t}_no) FROM tokentracker_user_badges b WHERE b.badge_id=c.badge_id AND ${t}_no IS NOT NULL),0) AS ${t}`,
        )
        .join(",")} FROM tokentracker_badge_catalog c`,
    )
    .all<{ badge_id: string } & Record<(typeof thresholds)[number], number>>();
  const counters = new Map(maxima.results.map((row) => [row.badge_id, row]));
  let changes = 0;
  const writes: (string | number | null)[][] = [];
  for (const [index, [lower, upper]] of bounds.entries()) {
    attempt.phase = "measures";
    const page = await pressure.select<{
      user_id: string;
      badge_id: string;
      tier: number;
      metric: number;
      metadata: string;
      prior: number | null;
    }>(session.prepare(badgeSql).bind(now, lower, upper, debuts));
    for (const row of page.results) {
      if (pending.has(row.user_id)) continue;
      const next = counters.get(row.badge_id);
      if (!next) throw new Error("Missing badge thresholds");
      writes.push([
        row.user_id,
        row.badge_id,
        row.tier,
        row.metric,
        row.metadata,
        ...thresholds.map((t, i) =>
          row.tier > i && (row.prior ?? 0) <= i ? ++next[t] : null,
        ),
      ]);
    }
    // Sparse changes used to cost up to one extra D1 call per range. Keep
    // serial assignment in owner order, with at most one group buffered.
    if (writes.length < 180 && (index + 1) % rangesPerGroup && index + 1 < bounds.length) continue;
    attempt.phase = "awards";
    for (let start = 0; start < writes.length; start += 180) {
      const batch = writes.slice(start, start + 180);
      const result = await db
        .prepare(badgeWrite)
        .bind(now, JSON.stringify(batch))
        .run();
      if (result.meta.changes !== batch.length)
        throw new Error("Badge refresh ownership changed");
      changes += result.meta.changes;
      await pressure.yieldAfter(result.meta.duration);
    }
    writes.length = 0;
  }
  attempt.phase = "completion";
  const [completed] = await db.batch([
    db
      .prepare(
        `INSERT INTO report_refresh_claim SELECT 'badges-completed',?1 WHERE ${ownsRun}
      ON CONFLICT(kind) DO UPDATE SET started_at=max(started_at,excluded.started_at)`,
      )
      .bind(now),
    db
      .prepare(
        `DELETE FROM report_refresh_claim WHERE kind='badges-requested' AND started_at<=?1 AND ${ownsRun}`,
      )
      .bind(now),
  ]);
  if (!completed.meta.changes) throw new Error("Badge refresh interrupted");
  console.info("Badge refresh completed", {
    ranges: bounds.length,
    changes,
    deferredOwners: pending.size,
  });
  return changes;
}
