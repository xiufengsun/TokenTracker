import {
  canPublishLifetimeReport,
  committedReportDays,
  prepareReportDays,
} from "./report-refresh";

// Cache aggregate ranges only. Rollup and exclusion triggers invalidate the
// affected ranges and guard publication against concurrent writes.
const communityParts = [
  "totals",
  "models",
  "providers",
  "daily",
  "bands",
] as const;
type Group = Map<string, bigint[]>;
type Part = (typeof communityParts)[number];
type Groups = Record<Part, Group>;
type Counts = [string, ...(number | string)[]][];
type Entry = {
  lower_owner: string;
  upper_owner: string | null;
  format: number;
  through_day: string;
  payload: string | null;
};
type SliceStats = Record<Part, Counts>;
type CachedSlice = SliceStats & {
  last_active: Counts;
  future: boolean;
};
const communityCacheFormat = 2;
const maxNewSlices = 32;
const refreshBudgetMs = 35_000;

// A developer belongs to exactly one owner range. A histogram of their last
// active day preserves the rolling distinct count even if they were active
// on multiple days. No user IDs are added to the cached payload.
function reuseRange(entry: Entry, today: string, since: string): SliceStats | null {
  if (!entry.payload || entry.through_day > today) return null;
  if (entry.format === 1)
    return entry.through_day === today ? JSON.parse(entry.payload) : null;
  if (entry.format !== communityCacheFormat) return null;
  const stats: CachedSlice = JSON.parse(entry.payload);
  if (entry.through_day === today) return stats;
  // Previously hidden future usage could have entered the report overnight.
  if (stats.future !== false || !Array.isArray(stats.last_active)) return null;
  stats.daily = stats.daily.filter(([day]) => day >= since);
  const active = stats.last_active.reduce(
    (n, [day, count]) => day >= since ? n + BigInt(count) : n, 0n,
  );
  const tokens = stats.daily.reduce((n, [, value]) => n + BigInt(value), 0n);
  stats.totals[0][3] = active.toString();
  stats.totals[0][4] = tokens.toString();
  return stats;
}

function communitySlice(after: ">" | ">=", bounded: boolean) {
  return `WITH boundary AS MATERIALIZED (
    SELECT user_id FROM tokentracker_leaderboard_rollup_daily_v2 INDEXED BY report_rollup_user
    WHERE user_id > ?2 ${bounded ? "AND user_id<=?5" : ""} ORDER BY user_id LIMIT 1 OFFSET ?4
  ), bounds AS (SELECT coalesce((SELECT user_id FROM boundary),
    ${bounded ? "?5" : "(SELECT max(user_id) FROM tokentracker_leaderboard_rollup_daily_v2)"}) AS last_user),
    usage AS MATERIALIZED (
      SELECT r.user_id,trim(r.source) AS source,trim(r.model) AS model,r.day,r.total_tokens AS tokens,
        r.input_tokens,r.output_tokens,r.cached_input_tokens,r.cache_creation_input_tokens,r.reasoning_output_tokens
      FROM tokentracker_leaderboard_rollup_daily_v2 AS r INDEXED BY report_rollup_user
      WHERE r.user_id ${after} ?2 AND r.user_id <= (SELECT last_user FROM bounds) AND trim(r.model)<>'' AND lower(trim(r.model))<>'auto'
        AND r.day<=?1 AND NOT EXISTS(SELECT 1 FROM tokentracker_leaderboard_anomaly_flags f
          WHERE f.user_id=r.user_id AND f.status IN ('auto_excluded','banned'))

    ), totals AS (
      SELECT coalesce(sum(tokens),0) AS tokens,count(DISTINCT user_id) AS developers,
        count(DISTINCT user_id) FILTER(WHERE day>=date(?1,'-29 days')) AS developers_30d,
        coalesce(sum(tokens) FILTER(WHERE day>=date(?1,'-29 days')),0) AS tokens_30d,
        coalesce(sum(input_tokens),0) AS input,coalesce(sum(output_tokens),0) AS output,
        coalesce(sum(cached_input_tokens),0) AS cache_read,coalesce(sum(cache_creation_input_tokens),0) AS cache_write,
        coalesce(sum(reasoning_output_tokens),0) AS reasoning FROM usage

    ), models AS (SELECT model AS name,sum(tokens) AS tokens FROM usage GROUP BY model),
    providers AS (SELECT source AS name,sum(tokens) AS tokens,count(DISTINCT user_id) AS developers FROM usage WHERE source<>'' GROUP BY source),
    daily AS (SELECT day,sum(tokens) AS tokens,count(DISTINCT user_id) AS developers FROM usage WHERE day>=date(?1,'-29 days') GROUP BY day),
    users AS (SELECT user_id,sum(tokens) AS tokens,max(day) AS last_day FROM usage GROUP BY user_id),
    activity AS (SELECT last_day,count(*) AS developers FROM users WHERE last_day>=date(?1,'-29 days') GROUP BY last_day),
    bands AS (SELECT CASE WHEN tokens<1000000 THEN 1 WHEN tokens<10000000 THEN 2 WHEN tokens<100000000 THEN 3 WHEN tokens<1000000000 THEN 4 ELSE 5 END AS pos,
      count(*) AS developers,sum(tokens) AS tokens FROM users GROUP BY pos)
    SELECT (SELECT user_id FROM boundary) AS cursor,
      EXISTS(SELECT 1 FROM tokentracker_leaderboard_rollup_daily_v2 f INDEXED BY report_rollup_user
        WHERE f.user_id ${after} ?2 AND f.user_id<=(SELECT last_user FROM bounds) AND f.day>?1) AS future,
      (SELECT json_group_array(json_array(last_day,developers)) FROM activity) AS last_active,
      (SELECT json_array(json_array('',cast(tokens AS TEXT),developers,developers_30d,cast(tokens_30d AS TEXT),
        cast(input AS TEXT),cast(output AS TEXT),cast(cache_read AS TEXT),cast(cache_write AS TEXT),cast(reasoning AS TEXT))) FROM totals) AS totals,
      (SELECT json_group_array(json_array(name,cast(tokens AS TEXT))) FROM models) AS models,
      (SELECT json_group_array(json_array(name,cast(tokens AS TEXT),developers)) FROM providers) AS providers,
      (SELECT json_group_array(json_array(day,cast(tokens AS TEXT),developers)) FROM daily) AS daily,
      (SELECT json_group_array(json_array(pos,developers,cast(tokens AS TEXT))) FROM bands) AS bands
    WHERE EXISTS(SELECT 1 FROM community_refresh_guard WHERE slot=1 AND token=?3)`;
}
function mergeCommunityRows(group: Group, rows: Counts) {
  for (const [key, ...counts] of rows) {
    const name = String(key),
      previous = group.get(name);
    if (previous)
      counts.forEach((value, i) => {
        previous[i] += BigInt(value);
      });
    else
      group.set(
        name,
        counts.map((value) => BigInt(value)),
      );
  }
}
function communityAccumulator(): Groups {
  return {
    totals: new Map(),
    models: new Map(),
    providers: new Map(),
    daily: new Map(),
    bands: new Map(),
  };
}
function packCommunityGroups(groups: Groups, topOnly = false) {
  function integer(value: bigint) {
    if (BigInt.asIntN(64, value) !== value)
      throw new RangeError("Community total exceeds SQLite integer range");
    return value.toString();
  }
  return Object.fromEntries(
    communityParts.map((part) => [
      part,
      (topOnly && part === "models"
        ? topCommunityModels(groups.models)
        : [...groups[part]]
      ).map(([key, values]) => [key, ...values.map(integer)]),
    ]),
  ) as Record<Part, Counts>;
}
function topCommunityModels(models: Group) {
  const encoder = new TextEncoder();
  return [...models]
    .sort(([a, [left]], [b, [right]]) => {
      if (left !== right) return left > right ? -1 : 1;
      const x = encoder.encode(a),
        y = encoder.encode(b);
      for (let i = 0; i < Math.min(x.length, y.length); i++)
        if (x[i] !== y[i]) return x[i] - y[i];
      return x.length - y.length;
    })
    .slice(0, 15);
}
async function collectCommunityInputs(
  session: D1DatabaseSession,
  today: string,
  token: string,
) {
  const totals = communityAccumulator();
  const offset = 8191;
  const since = new Date(Date.parse(today) - 29 * 86_400_000).toISOString().slice(0, 10);
  const start = Date.now();
  let lower = "",
    slices = 0,
    reused = 0;
  let page: Entry[] = [],
    lastPage = false;
  for (;;) {
    if (!page.length && !lastPage) {
      page = (
        await session
          .prepare(
            `SELECT lower_owner,upper_owner,through_day,format,payload
        FROM community_aggregate_cache WHERE lower_owner>=? ORDER BY lower_owner LIMIT 8`,
          )
          .bind(lower)
          .all<Entry>()
      ).results;
      lastPage = page.length < 8;
    }
    const cached = page.shift();
    if (cached && cached.lower_owner !== lower)
      throw new Error("Community cache range gap");
    let upper = cached?.upper_owner ?? null;
    let stats = cached && reuseRange(cached, today, since);
    // Upgrade a few current v1 ranges opportunistically. A deployment must
    // not invalidate the entire live cache or block a fresh publication.
    if (stats && cached?.format === 1 &&
        slices < maxNewSlices / 2 && Date.now() - start < 12_000) {
      stats = null;
    }
    if (stats) {
      reused++;
    } else {
      // Reuse all completed slices on the next repair tick. Never publish an
      // incomplete aggregate. The caller retains the request and drops the lease.
      if (slices >= maxNewSlices || Date.now() - start >= refreshBudgetMs) return null;
      const range = communityAccumulator();
      const activity: Group = new Map();
      let future = false;
      let cursor = lower;
      let split = false;
      for (;;) {
        const args = [
          today,
          cursor,
          token,
          offset,
          ...(upper === null ? [] : [upper]),
        ];
        const result = await session
          .prepare(communitySlice(cursor === "" ? ">=" : ">", upper !== null))
          .bind(...args)
          .all<Record<Part, string> & { cursor: string | null; future: number; last_active: string }>();
        const row = result.results[0];
        if (!row) return null;
        for (const part of communityParts)
          mergeCommunityRows(range[part], JSON.parse(row[part]));
        mergeCommunityRows(activity, JSON.parse(row.last_active));
        future ||= row.future !== 0;
        slices++;
        if (row.cursor !== null || upper !== null) {
          const wait = Math.max(200, Math.ceil(result.meta.duration * 5));
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
        if (!cached || cached.upper_owner === null) {
          upper = row.cursor;
          break;
        }
        if (row.cursor === null || row.cursor === upper) break;
        if (slices >= maxNewSlices || Date.now() - start >= refreshBudgetMs) {
          // A previously cached range can grow. Split it at an owner boundary
          // so each invocation can commit progress even in a very wide range.
          upper = row.cursor;
          split = true;
          break;
        }
        cursor = row.cursor;
      }
      stats = packCommunityGroups(range);
      const payload = JSON.stringify({
        ...stats, future,
        last_active: [...activity].map(([day, [count]]) => [day, count.toString()]),
      });
      const writeRange = session
        .prepare(
          `INSERT INTO community_aggregate_cache(lower_owner,upper_owner,through_day,format,payload)
        SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM community_refresh_guard WHERE slot=1 AND token=?6)
        ON CONFLICT(lower_owner) DO UPDATE SET upper_owner=excluded.upper_owner,
          through_day=excluded.through_day,format=excluded.format,payload=excluded.payload
        WHERE upper_owner IS ?7`,
        )
        .bind(
          lower,
          upper,
          today,
          communityCacheFormat,
          new TextEncoder().encode(payload).byteLength <= 1024 * 1024
            ? payload
            : null,
          token,
          cached?.upper_owner ?? null,
        );
      if (split) {
        // Insert the remainder only when our guarded prefix was accepted.
        // A conflicting boundary aborts the entire split.
        await session.batch([
          writeRange,
          session.prepare(`INSERT INTO community_aggregate_cache
              (lower_owner,upper_owner,through_day,format,payload)
            SELECT ?1,?2,?3,?4,NULL WHERE EXISTS (
              SELECT 1 FROM community_refresh_guard WHERE slot=1 AND token=?5
            ) AND EXISTS (SELECT 1 FROM community_aggregate_cache
              WHERE lower_owner=?6 AND upper_owner=?1)`)
            .bind(upper, cached!.upper_owner, today, communityCacheFormat, token, lower),
        ]);
        return null;
      }
      const stored = await writeRange.run();
      if (!stored.meta.changes) return null;
    }
    for (const part of communityParts)
      mergeCommunityRows(totals[part], stats[part]);
    if (upper === null)
      return { merged: packCommunityGroups(totals, true), slices, reused };
    lower = upper;
  }
}
export async function refreshCommunity(db: D1Database, now = new Date().toISOString()) {
  const today = now.slice(0, 10),
    token = crypto.randomUUID();
  const session = db.withSession("first-primary");
  const defer = async () => {
    await session
      .prepare(
        `INSERT INTO report_refresh_claim(kind,started_at)
      SELECT 'community-requested',?1 WHERE NOT EXISTS(
        SELECT 1 FROM community_snapshot WHERE id='total' AND generated_at>=?1)
      ON CONFLICT(kind) DO UPDATE SET started_at=max(started_at,excluded.started_at)`,
      )
      .bind(now)
      .run();
    return { upserted: 0 };
  };
  if (
    !(await canPublishLifetimeReport(session, today)) &&
    !(await prepareReportDays(db))
  )
    return defer();
  const claim = await session
    .prepare(
      `INSERT INTO community_refresh_guard VALUES (1,?1,?2)
    ON CONFLICT(slot) DO UPDATE SET token=excluded.token,started_at=excluded.started_at
    WHERE julianday(started_at)<=julianday(excluded.started_at)-10.0/1440`,
    )
    .bind(token, now)
    .run();
  if (!claim.meta.changes) return { upserted: 0 };
  try {
    const inputs = await collectCommunityInputs(session, today, token);
    if (!inputs) return await defer();
    const integers = (n: number) =>
      Array.from(
        { length: n },
        (_, i) => `cast(value->>${i + 1} AS INTEGER)`,
      ).join(",");
    const write = await db
      .prepare(
        `WITH RECURSIVE calendar(day) AS (
      SELECT date(?1,'-29 days') UNION ALL SELECT date(day,'+1 day') FROM calendar WHERE day<?1
    ), totals(tokens,developers,developers_30d,tokens_30d,input,output,cache_read,cache_write,reasoning) AS (
      SELECT ${integers(9)} FROM json_each(?3,'$.totals')
    ), models(name,tokens) AS (SELECT value->>0,${integers(1)} FROM json_each(?3,'$.models')),
    providers(name,tokens,developers) AS (SELECT value->>0,${integers(2)} FROM json_each(?3,'$.providers')),
    daily(day,tokens,developers) AS (SELECT value->>0,${integers(2)} FROM json_each(?3,'$.daily')),
    filled AS (SELECT c.day,coalesce(d.tokens,0) AS tokens,coalesce(d.developers,0) AS developers FROM calendar c LEFT JOIN daily d USING(day)),
    series AS (SELECT *,cast(round(avg(tokens) OVER(ORDER BY day ROWS BETWEEN 6 PRECEDING AND CURRENT ROW)) AS INTEGER) AS avg7 FROM filled),
    growth AS (SELECT sum(tokens) FILTER(WHERE day BETWEEN date(?1,'-7 days') AND date(?1,'-1 day')) AS current_tokens,
      sum(tokens) FILTER(WHERE day BETWEEN date(?1,'-14 days') AND date(?1,'-8 days')) AS prev_tokens,
      avg(developers) FILTER(WHERE day BETWEEN date(?1,'-7 days') AND date(?1,'-1 day')) AS current_users,
      avg(developers) FILTER(WHERE day BETWEEN date(?1,'-14 days') AND date(?1,'-8 days')) AS prev_users FROM filled),
    mix AS (SELECT 1 AS pos,'input' AS key,input AS tokens FROM totals UNION ALL SELECT 2,'cache_read',cache_read FROM totals
      UNION ALL SELECT 3,'cache_write',cache_write FROM totals UNION ALL SELECT 4,'output',output FROM totals UNION ALL SELECT 5,'reasoning',reasoning FROM totals),
    bands(pos,developers,tokens) AS (SELECT cast(value->>0 AS INTEGER),${integers(2)} FROM json_each(?3,'$.bands')),
    platform_state AS MATERIALIZED (SELECT EXISTS(
      SELECT 1 FROM community_platform_build WHERE slot=1 AND compatible=1 AND after_hash IS NULL
    ) AS ready),
    machines AS (SELECT lower(trim(platform)) AS name,row_number() OVER(PARTITION BY machine_hash ORDER BY last_seen_at DESC) AS n
      FROM platform_state CROSS JOIN tokentracker_telemetry_daily INDEXED BY telemetry_day
      WHERE ready=0 AND day>=date(?1,'-29 days') AND trim(platform)<>''),
    platforms AS (
      SELECT platform AS name,sum(machines) AS n FROM platform_state CROSS JOIN community_platform_counts
      WHERE ready=1 AND day>=date(?1,'-29 days') GROUP BY platform
      UNION ALL SELECT name,count(*) AS n FROM machines WHERE machines.n=1 GROUP BY name
    )
    INSERT INTO community_snapshot(id,generated_at,payload)
    SELECT 'total',?2,json_object(
      'top_models',json((SELECT json_group_array(json_object('name',name,'tokens',tokens,'share',coalesce(round(tokens*1000.0/nullif(t.tokens,0))/10,0)) ORDER BY tokens DESC,name) FROM models)),
      'providers',json((SELECT json_group_array(json_object('name',name,'tokens',tokens,'developers',developers,'share',coalesce(round(tokens*1000.0/nullif(t.tokens,0))/10,0)) ORDER BY tokens DESC,name) FROM providers)),
      'daily_growth',json((SELECT json_group_array(json_object('day',day,'tokens',tokens,'tokens_7d_avg',avg7,'active_developers',developers) ORDER BY day) FROM series)),
      'token_mix',json((SELECT json_group_array(json_object('key',key,'tokens',tokens,'share',coalesce(round(tokens*1000.0/nullif((SELECT sum(tokens) FROM mix),0))/10,0)) ORDER BY pos) FROM mix)),
      'user_distribution',json((SELECT json_group_array(json_object('key',CASE pos WHEN 1 THEN 'lt_1m' WHEN 2 THEN '1m_10m' WHEN 3 THEN '10m_100m' WHEN 4 THEN '100m_1b' ELSE '1b_plus' END,
        'developers',developers,'tokens',tokens,'developer_share',coalesce(round(developers*1000.0/nullif(t.developers,0))/10,0),'token_share',coalesce(round(tokens*1000.0/nullif(t.tokens,0))/10,0)) ORDER BY pos) FROM bands)),
      'platforms',json((SELECT json_group_array(json_object('name',name,'machines',n,'share',round(n*1000.0/(SELECT sum(n) FROM platforms))/10) ORDER BY n DESC,name) FROM platforms)),
      'total_tokens',t.tokens,'active_developers_total',t.developers,'active_developers_30d',t.developers_30d,'tokens_30d',t.tokens_30d,
      'token_growth_pct',round((g.current_tokens-g.prev_tokens)*1000.0/nullif(g.prev_tokens,0))/10,
      'developer_growth_pct',round((g.current_users-g.prev_users)*1000.0/nullif(g.prev_users,0))/10,
      'period','total','from','1970-01-01','to',?1,'generated_at',?2
    ) FROM totals t CROSS JOIN growth g WHERE ${committedReportDays("?1")}
      AND EXISTS(SELECT 1 FROM community_refresh_guard WHERE slot=1 AND token=?4)
    ON CONFLICT(id) DO UPDATE SET generated_at=excluded.generated_at,payload=excluded.payload
      WHERE julianday(excluded.generated_at)>=julianday(community_snapshot.generated_at)`,
      )
      .bind(today, now, JSON.stringify(inputs.merged), token)
      .run();
    console.info("community snapshot refresh", {
      slices: inputs.slices,
      reused: inputs.reused,
      upserted: write.meta.changes,
    });
    if (!write.meta.changes) return await defer();
    await session
      .prepare(
        "DELETE FROM report_refresh_claim WHERE kind='community-requested' AND started_at<=?",
      )
      .bind(now)
      .run();
    return { upserted: write.meta.changes };
  } finally {
    await session
      .prepare("DELETE FROM community_refresh_guard WHERE slot=1 AND token=?")
      .bind(token)
      .run();
  }
}
