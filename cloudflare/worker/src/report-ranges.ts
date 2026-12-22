// Each boundary includes the whole last owner. Seek the next four on the
// covering index in one D1 call. The expensive report queries still run on
// individual ranges, with a yield between them.
export const rangesPerGroup = 4;

export async function* reportOwnerGroups(db: Pick<D1Database, "prepare">) {
  let lower = "";
  for (;;) {
    const { results } = await db.prepare(
      `WITH RECURSIVE edges(pos,boundary) AS (
        VALUES(0,?1)
        UNION ALL
        SELECT pos+1,coalesce(
          (SELECT user_id FROM tokentracker_leaderboard_rollup_daily_v2 INDEXED BY report_rollup_user
           WHERE user_id>edges.boundary ORDER BY user_id LIMIT 1 OFFSET 8191),
          (SELECT max(user_id) FROM tokentracker_leaderboard_rollup_daily_v2 INDEXED BY report_rollup_user
           WHERE user_id>edges.boundary))
        FROM edges WHERE pos<${rangesPerGroup} AND boundary IS NOT NULL
      ) SELECT boundary FROM edges WHERE pos>0 AND boundary IS NOT NULL ORDER BY pos`,
    ).bind(lower).all<{ boundary: string }>();
    if (!results.length) return;
    const ranges: [string, string][] = [];
    for (const { boundary } of results) {
      if (boundary === lower) throw new Error("Report range did not advance");
      ranges.push([lower, boundary]);
      lower = boundary;
    }
    yield ranges;
    if (ranges.length < rangesPerGroup) return;
  }
}
