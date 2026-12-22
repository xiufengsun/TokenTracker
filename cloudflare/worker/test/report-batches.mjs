// Run through the built scheduled handler on an independent in-memory
// database. The larger rehearsal deliberately retains production pacing.
import assert from "node:assert/strict";

export async function verifyReportBatches(db, env, app, ranges) {
  const owners = ranges * 8;
  db.exec(`WITH RECURSIVE
    slots(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM slots WHERE i<1023),
    owners(j) AS (VALUES(0) UNION ALL SELECT j+1 FROM owners WHERE j+1<${owners})
    INSERT INTO tokentracker_leaderboard_rollup_daily_v2
      (user_id,source,model,day,pricing_tier,total_tokens,input_tokens,output_tokens,
       cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens)
    SELECT printf('u%07d',j),'codex',printf('gpt-5.%d',i%4),date('now',printf('-%d days',i/4)),'peak',
           100000+j,99990+j,10,0,0,0 FROM owners CROSS JOIN slots`);
  // Force a boundary to fall inside an owner's records.
  db.exec(`INSERT INTO tokentracker_leaderboard_rollup_daily_v2
    (user_id,source,model,day,pricing_tier,total_tokens,input_tokens,output_tokens,
     cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens)
    VALUES ('u0000007','codex','boundary',date('now'),'peak',77,77,0,0,0,0)`);
  const value = (sql) => db.prepare(sql).get()?.n;
  const claim = (key) => db.prepare("SELECT started_at AS n FROM report_refresh_claim WHERE kind=?").get(key)?.n;
  let calls = 0, writes = 0, inject = false;
  const measured = {
    ...env.DB,
    prepare(sql) {
      // Counting preparations overestimates batch usage, which is safe here.
      if (++calls > 1000) throw new Error("D1 invocation limit exceeded");
      if (sql.startsWith("INSERT INTO tokentracker_user_badges") && ++writes === 2 && inject)
        throw new Error("Injected interruption after first committed badge batch");
      return env.DB.prepare(sql);
    },
  };
  const tick = async (cron) => {
    calls = writes = 0;
    await app.scheduled({ cron, scheduledTime: Date.now() }, { ...env, DB: measured });
    return calls;
  };
  const totalCalls = await tick("23 */6 * * *");
  assert.equal(value("SELECT count(*) n FROM tokentracker_leaderboard_snapshots WHERE period='total'"), owners);
  assert.equal(value(`SELECT total_tokens n FROM tokentracker_leaderboard_snapshots
    WHERE period='total' AND user_id='u0000007'`), 100007 * 1024 + 77);
  await tick("7,37 * * * *");
  await tick("17,47 * * * *");
  const generated_at = new Date().toISOString();
  db.prepare("INSERT INTO community_snapshot VALUES('total',?,?)")
    .run(generated_at, JSON.stringify({ period: "total", generated_at }));

  inject = true;
  await assert.rejects(tick("32 */6 * * *"), /Injected interruption/);
  inject = false;
  const failed = claim("badges");
  assert.ok(failed);
  assert.equal(claim("badges-failure-awards-other"), failed);
  assert.equal(claim("badges-completed"), undefined);
  db.exec("CREATE TEMP TABLE initial AS SELECT * FROM tokentracker_user_badges");
  assert.equal(value("SELECT count(*) n FROM initial"), 180);

  // A duplicate trigger cannot acknowledge a still-busy request.
  db.prepare("INSERT INTO report_refresh_claim VALUES('badges-requested',?)").run(generated_at);
  await tick("32 */6 * * *");
  assert.equal(claim("badges-requested"), generated_at);
  assert.equal(claim("badges"), failed);
  db.exec(`UPDATE report_refresh_claim SET started_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 minutes')
    WHERE kind='badges'`);
  const slow = claim("badges");
  await tick("*/2 * * * *");
  await tick("32 */6 * * *");
  assert.equal(claim("badges"), slow, "a paced run cannot lose ownership to a second job");
  assert.equal(claim("badges-requested"), generated_at);

  // A terminated task may leave only the claim, with no queued request.
  db.exec(`DELETE FROM report_refresh_claim WHERE kind='badges-requested';
    UPDATE report_refresh_claim SET started_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-31 minutes')
      WHERE kind='badges';
    INSERT INTO report_refresh_claim VALUES ('badges-legacy-authority',datetime('now'))`);
  await tick("*/2 * * * *");
  assert.equal(claim("badges-completed"), undefined);
  db.exec("DELETE FROM report_refresh_claim WHERE kind='badges-legacy-authority'");
  const recoveryCalls = await tick("*/2 * * * *");
  assert.ok(claim("badges-completed"));
  assert.equal(claim("badges"), claim("badges-completed"));
  assert.equal(value("SELECT count(*) n FROM (SELECT * FROM initial EXCEPT SELECT * FROM tokentracker_user_badges)"), 0);
  assert.equal(value("SELECT count(*) n FROM tokentracker_user_badges WHERE badge_id='token_titan'"), owners);
  assert.equal(value("SELECT max(bronze_no) n FROM tokentracker_user_badges WHERE badge_id='token_titan'"), owners);
  db.exec(`UPDATE report_refresh_claim SET started_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-31 minutes')
    WHERE kind='badges'`);
  await tick("32 */6 * * *");
  assert.equal(writes, 0, "unchanged badges and serials must not be rewritten");
  db.exec(`UPDATE report_refresh_claim SET started_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-7 hours')
    WHERE kind IN ('badges','badges-completed')`);
  const stale = claim("badges-completed");
  await tick("*/2 * * * *");
  assert.ok(claim("badges-completed") > stale);
  assert.equal(writes, 0);
  console.log("Report range recovery passed", { ranges, totalCalls, recoveryCalls });
}
