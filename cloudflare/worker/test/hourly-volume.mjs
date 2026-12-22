// Opt-in, synthetic load rehearsal. Uses only in-memory SQLite. Simulate
// the two-minute scheduler clock and database pressure independently.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: [import.meta.dirname + "/../src/hourly-maintenance.ts"],
  platform: "node", format: "esm", target: "node22", bundle: true, write: false,
  banner: { js: `
    let at;
    export function setTime(t) { at = t; }
    class Date extends globalThis.Date {
      constructor(...args) { super(...(args.length ? args : [at])); }
      static now() { return at; }
    }
    const setTimeout = f => f();
  ` },
});
const { maintainHourlyHistory, dailyPackLimit, setTime } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);
const db = new DatabaseSync(":memory:");
const migrations = new URL("../../migrations/", import.meta.url);
for (const file of readdirSync(migrations).filter(f => f.endsWith(".sql")).sort())
  db.exec(readFileSync(new URL(file, migrations), "utf8"));
const first = sql => db.prepare(sql).get();
const sqlCache = new Map();
let attempts = 0;
const fixture = {
  prepare(sql) {
    if (!sqlCache.has(sql)) sqlCache.set(sql, db.prepare(sql));
    const stmt = sqlCache.get(sql);
    return { bind(...args) {
      const params = Object.fromEntries(args.map((v, i) => [String(i + 1), v]));
      return () => ({
        results: stmt.all(params),
        meta: { changes: first("SELECT changes() AS n").n, duration: 1 },
      });
    } };
  },
  batch(queries) {
    attempts++;
    db.exec("BEGIN");
    try {
      const result = queries.map(q => q());
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
};

function digest(expected) {
  const hash = createHash("sha256");
  const query = db.prepare("SELECT * FROM hourly_usage ORDER BY user_id,device_id,source,model,hour_start");
  let n = 0;
  for (const row of query.iterate()) {
    if (!n) assert.equal(Object.keys(row).length, 17);
    hash.update(JSON.stringify(row) + "\n");
    n++;
  }
  assert.equal(n, expected);
  return hash.digest("hex");
}

db.exec(`INSERT INTO tokentracker_hourly(user_id,device_id,source,model,hour_start,created_at,updated_at)
  VALUES ('seed','a','test','m','2026-01-01T00:00:00.000000Z','legacy','2026-01-01');
  INSERT INTO hourly_pack SELECT * FROM hourly_pack;`);
const seed = db.prepare(`INSERT INTO tokentracker_hourly
  WITH RECURSIVE offsets(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM offsets WHERE i+1<?)
  SELECT printf('owner-%05d',i/96),'machine','grok',printf('m-%d',i%4),
         printf('2026-01-%02dT%02d:00:00.000001Z',?,i/4%24),
         i,2,3,4,5,i+14,CASE WHEN i%7>0 THEN i+13 END,1,
         CASE WHEN i%13=0 THEN 'legacy' ELSE '2026-01-01T00:00:00.123456Z' END,
         printf('2026-01-%02dT23:59:59.999999Z',?),
         '0.00013000',CASE WHEN i%2<>0 THEN '{"version":1}' END FROM offsets`);
const peak = 110169;
seed.run(peak, 1, 1);
seed.run(dailyPackLimit + 97, 2, 2);
db.exec("DELETE FROM report_dirty_days");
const count = 1 + peak + dailyPackLimit + 97;
const before = digest(count);
const totals = [];
for (const [day, slots, expected] of [[4, 288, peak], [5, 720, dailyPackLimit], [6, 1, 97]]) {
  let moved = 0, busy = 0;
  for (let tick = 0; tick < (day === 6 ? 1 : 720); tick++) {
    const idle = day !== 4 || tick % 5 < 2;
    const at = Date.UTC(2026, 0, day, 0, tick * 2);
    setTime(at);
    if (!idle) db.exec("INSERT INTO report_dirty_days VALUES ('2026-01-01')");
    attempts = 0;
    const n = await maintainHourlyHistory(fixture, at + 45_000);
    assert.ok(attempts <= 4 && n <= 384);
    if (!idle) {
      assert.equal(n, 0);
      busy++;
      db.exec("DELETE FROM report_dirty_days");
    }
    moved += n;
  }
  const receipt = first("SELECT ticks,packed FROM hourly_maintenance_daily ORDER BY day DESC LIMIT 1");
  assert.equal(moved, expected);
  assert.equal(receipt.packed, expected);
  assert.equal(receipt.ticks, slots);
  assert.equal(first("SELECT 1 FROM report_dirty_days LIMIT 1"), undefined);
  totals.push({ idle: slots, busy, moved });
}
assert.equal(first("SELECT 1 FROM tokentracker_hourly LIMIT 1"), undefined);
assert.equal(digest(count), before);
assert.equal(first("PRAGMA foreign_key_check"), undefined);
db.close();
console.log(JSON.stringify({ count, fields: 17, digest: before, totals }));
