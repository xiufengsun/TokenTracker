// Exercise the built entrypoint and the complete migration chain together.
// All data is synthetic and confined to an in-memory SQLite database.
import { readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { readFileSync as read } from "node:fs";
import assert from "node:assert/strict";
import app from "../.cloudflare/output/v1/workers/default/bundle/index.js";
import { verifyReportBatches } from "./report-batches.mjs";
const directory = new URL("../../migrations/", import.meta.url);
function freshDatabase() {
  const fixture = new DatabaseSync(":memory:");
  for (const file of readdirSync(directory).filter((f) => f.endsWith(".sql")).sort())
    fixture.exec(read(new URL(file, directory), "utf8"));
  return fixture;
}
let db = freshDatabase();
assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
class Query {
  constructor(sql) {
    this.q = db.prepare(sql);
    this.args = [];
    this.q.setAllowBareNamedParameters(true);
  }
  bind(...args) {
    this.args = args;
    return this;
  }
  all() {
    let params =
      this.q.sourceSQL.includes("?1") || /\?[2-9]/.test(this.q.sourceSQL)
        ? [
            Object.fromEntries(
              this.args
                .map((a, i) => [String(i + 1), a])
                .filter(([k]) => this.q.sourceSQL.includes("?" + k)),
            ),
          ]
        : this.args;
    try {
      const results = this.q.all(...params);
      return {
        results,
        meta: {
          changes: db.prepare("select changes() n").get().n,
          duration: 0,
        },
      };
    } catch (e) {
      console.log(this.q.sourceSQL.slice(0, 150));
      throw e;
    }
  }
  first(k) {
    const row = this.all().results[0];
    return (k ? row?.[k] : row) ?? null;
  }
  run() {
    return this.all();
  }
}
const env = {
  DB: {
    withSession() {
      return this;
    },
    prepare: (s) => new Query(s),
    batch: (qs) => {
      db.exec("BEGIN");
      try {
        const r = qs.map((q) => q.all());
        db.exec("COMMIT");
        return r;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  },
  LEADERBOARD_BLOCKED_USER_IDS: "",
};
const now = new Date().toISOString(),
  d = now.slice(0, 10);
for (let i = 0; i < 70; i++) {
  db.prepare(
    "insert into tt_auth_accounts(id,email,email_verified,created_at) values(?,?,1,?)",
  ).run("u" + i, "u" + i + "@example.invalid", now);
  db.prepare(
    "insert into tokentracker_devices(id,user_id,device_name,created_at) values(?,?,?,?)",
  ).run("d" + i, "u" + i, "test", now);
  db.prepare(
    "insert into tokentracker_user_settings(user_id,leaderboard_public,leaderboard_anonymous,created_at,updated_at) values(?,?,?,?,?)",
  ).run("u" + i, i !== 2 ? 1 : 0, i === 3 ? 1 : 0, now, now);
  db.prepare(
    "insert into tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,input_tokens,created_at,updated_at) values(?,?,'codex','gpt-5',?,?,?,?,?)",
  ).run("u" + i, "d" + i, d + "T00:00:00.000000Z", i + 1, i + 1, now, now);
}
// Keep both physical formats active through all scheduled handlers.
db.exec("INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE user_id<'u4'");
assert.ok(db.prepare("SELECT 1 FROM hourly_archive LIMIT 1").get());
assert.equal(db.prepare("SELECT count(*) n FROM hourly_usage").get().n, 70);
for (let i = 0; i < 162; i++)
  db.prepare(
    "insert into report_dirty_days(day) values(date('now','-3 years',?))",
  ).run("+" + i + " days");
const tick = (cron) => app.scheduled({ cron, scheduledTime: Date.now() }, env);
const readBoard = async (period = "week") => {
  let res = await app.fetch(
    new Request(
      "https://x/functions/tokentracker-leaderboard?limit=100&offset=0&tools=1&user_id=u1&period=" +
        period,
    ),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("X-TT-Worker-Commit"),
    process.env.TT_RELEASE_COMMIT,
  );
  let body = await res.json();
  console.log(period, body.total_entries, body.me?.total_tokens, body.tools);
  return body;
};
await tick("7,37 * * * *");
let b = await readBoard();
assert.equal(b.total_entries, 69);
assert.equal(b.me.total_tokens, 2);
assert.equal(
  b.entries.some((r) => r.user_id === "u2" || r.user_id === "u3"),
  false,
);
assert.equal(
  db.prepare("select count(*) n from report_dirty_days").get().n,
  162,
);
db.exec(
  "update tokentracker_user_settings set leaderboard_public=0 where user_id='u1'",
);
const withdrawn = await readBoard();
assert.equal(withdrawn.me, null);
assert.equal(withdrawn.total_entries, 68);
assert.equal(withdrawn.tools[0].users, 68);
assert.equal(withdrawn.tools[0].tokens, 2480);

db.exec("delete from report_dirty_days where day<date('now','-2 years')");
await tick("*/2 * * * *");
assert.equal((await readBoard("month")).total_entries, 68);
await tick("23 */6 * * *");
assert.equal((await readBoard("total")).total_entries, 68);
await tick("32 */6 * * *");
assert.ok(
  db.prepare("select count(*) n from tokentracker_user_badges").get().n > 0,
);

await tick("17 * * * *");
assert.equal(
  JSON.parse(db.prepare("SELECT payload from community_snapshot").get().payload)
    .total_tokens,
  2485,
);
await tick("41 * * * *");
await tick("12 4 * * *");
assert.equal(db.prepare("SELECT count(*) n FROM report_dirty_days").get().n, 0);

// Exercise the compiled scheduler. A full-day delete/reinsert can produce the
// right leaderboard while charging thousands of unnecessary writes per tick.
db.exec(`
  CREATE TEMP TABLE rollup_writes (op TEXT, owner TEXT);
  CREATE TEMP TRIGGER record_insert AFTER INSERT ON tokentracker_leaderboard_rollup_daily_v2
    BEGIN INSERT INTO rollup_writes VALUES ('insert',NEW.user_id); END;
  CREATE TEMP TRIGGER record_update AFTER UPDATE ON tokentracker_leaderboard_rollup_daily_v2
    BEGIN INSERT INTO rollup_writes VALUES ('update',NEW.user_id); END;
  CREATE TEMP TRIGGER record_delete AFTER DELETE ON tokentracker_leaderboard_rollup_daily_v2
    BEGIN INSERT INTO rollup_writes VALUES ('delete',OLD.user_id); END;
  UPDATE tokentracker_hourly SET total_tokens=55,input_tokens=55 WHERE user_id='u4';
`);
await tick("*/2 * * * *");
assert.deepEqual(
  db.prepare("SELECT op,owner FROM rollup_writes").all().map((r) => [r.op, r.owner]),
  [["update", "u4"]],
  "One changed owner must not rewrite a day of rollups",
);
assert.equal(
  db.prepare("SELECT total_tokens FROM tokentracker_leaderboard_rollup_daily_v2 WHERE user_id='u4'").get().total_tokens,
  55,
);
db.exec("DELETE FROM rollup_writes; UPDATE tokentracker_hourly SET updated_at='2099-01-01' WHERE user_id='u4'");
await tick("*/2 * * * *");
assert.equal(db.prepare("SELECT count(*) n FROM rollup_writes").get().n, 0);
assert.equal(db.prepare("SELECT count(*) n FROM report_dirty_days").get().n, 0);
// Exercise idle compaction in the built scheduler. No extra timer, no work
// for recently corrected rows, and no change to any logical business data.
db.exec(`
  INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,created_at,updated_at)
    WITH RECURSIVE offsets(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM offsets WHERE i<400)
    SELECT 'u4','d4','codex','cold-fixture',
      strftime('%Y-%m-%dT%H:%M:%S.000000Z','now','start of day','-20 days',printf('+%d minutes',i*30)),
      i,'2020-11-01',CASE WHEN i=0 THEN datetime('now') ELSE '2020-11-02' END FROM offsets;
  INSERT INTO report_refresh_claim VALUES ('hourly-storage-paused',datetime('now'));
`);
const history = () => db.prepare("SELECT * FROM hourly_usage WHERE user_id='u4' AND model='cold-fixture' ORDER BY hour_start").all();
const hot = () => db.prepare("SELECT count(*) n FROM tokentracker_hourly WHERE user_id='u4' AND model='cold-fixture'").get().n;
const initial = history();
await tick("*/2 * * * *");
assert.equal(hot(), 401);
db.exec("DELETE FROM report_refresh_claim WHERE kind='hourly-storage-paused'");
await tick("*/2 * * * *");
assert.equal(hot(), 17);
assert.equal(db.prepare("SELECT sum(packed) n FROM hourly_maintenance_daily").get().n, 384);
await tick("*/2 * * * *");
assert.equal(hot(), 1);
assert.equal(db.prepare("SELECT sum(packed) n FROM hourly_maintenance_daily").get().n, 400);
assert.deepEqual(history(), initial);
assert.equal(db.prepare("SELECT total_tokens FROM tokentracker_hourly WHERE model='cold-fixture'").get().total_tokens, 0);
assert.equal(db.prepare("SELECT count(*) n FROM report_dirty_days").get().n, 0);

// Legacy timestamps sort ahead of valid buckets. A blocked first page must
// still leave a path for future valid uploads without touching legacy values.
db.exec(`
  INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,created_at,updated_at)
    WITH RECURSIVE offsets(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM offsets WHERE i<159)
    SELECT 'u4','d4','codex','legacy-time',
      strftime('%Y-%m-%dT%H:%M:%SZ','now','start of day','-12 days',printf('+%d minutes',i*30)),
      i,'2019-01-01','2019-01-02' FROM offsets;
  INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,total_tokens,created_at,updated_at)
    VALUES ('u4','d4','codex','cold-fixture',strftime('%Y-%m-%dT01:00:00.123456Z','now','-4 days'),1,'2020','2021'),
           ('u4','d4','codex','cold-fixture',strftime('%Y-%m-%dT00:00:00.000000Z','now','-2 days'),2,'2020','2021');
  INSERT INTO report_refresh_claim VALUES ('hourly-storage-paused',datetime('now'));
`);
const blockedPage = history();
await tick("*/2 * * * *");
assert.equal(hot(), 3);
db.exec("DELETE FROM report_refresh_claim WHERE kind='hourly-storage-paused'");
await tick("*/2 * * * *");
assert.equal(hot(), 2);
assert.deepEqual(history(), blockedPage);
assert.equal(db.prepare("SELECT count(*) n FROM tokentracker_hourly WHERE model='legacy-time'").get().n, 160);
assert.equal(db.prepare("SELECT count(*) n FROM report_dirty_days").get().n, 0);
db.close();
db = freshDatabase();
await verifyReportBatches(db, env, app, process.argv.includes("--full-ranges") ? 293 : 5);
db.close();
await import("./community-maintenance.mjs");
console.log("Release smoke tests passed");
