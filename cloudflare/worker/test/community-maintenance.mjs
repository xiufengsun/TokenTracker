// A small, complete SQLite catalog with as many separate cache ranges as the
// live deployment. Skip only the inter-query waits in this local test.
import { build } from "esbuild";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const source = await build({
  entryPoints: [resolve(import.meta.dirname, "../src/report-community.ts")],
  bundle: true, platform: "node", format: "esm", write: false, target: "node22",
  banner: { js: "const setTimeout = (resume) => resume();" },
});
const { refreshCommunity } = await import(
  "data:text/javascript;base64," + Buffer.from(source.outputFiles[0].contents).toString("base64")
);
const db = new DatabaseSync(":memory:");
const migrations = new URL("../../migrations/", import.meta.url);
for (const file of readdirSync(migrations).filter(f => f.endsWith(".sql")).sort())
  db.exec(readFileSync(new URL(file, migrations), "utf8"));
const rollup = "tokentracker_leaderboard_rollup_daily_v2";
const value = sql => db.prepare(sql).get();
const snapshot = () => JSON.parse(value("SELECT payload FROM community_snapshot WHERE id='total'").payload);
let slices = 0, beforePublish;
function statement(sql, args = []) {
  const prepared = db.prepare(sql);
  prepared.setAllowBareNamedParameters(true);
  const parameters = sql.includes("?1")
    ? [Object.fromEntries(args.map((v, i) => [String(i + 1), v]))]
    : args;
  function execute() {
    if (sql.includes("WITH boundary AS MATERIALIZED")) slices++;
    if (beforePublish && sql.includes("INSERT INTO community_snapshot")) beforePublish();
    const results = prepared.all(...parameters);
    return { results, meta: { changes: value("SELECT changes() AS n").n, duration: 0 } };
  }
  return {
    bind: (...bindings) => statement(sql, bindings),
    run: execute, all: execute,
    first: () => execute().results[0] ?? null,
  };
}
const fixture = {
  withSession: () => fixture,
  prepare: sql => statement(sql),
  batch(queries) {
    db.exec("BEGIN");
    try {
      const result = queries.map(q => q.run());
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
};
const owner = i => "u" + String(i).padStart(4, "0");
const add = db.prepare(`INSERT INTO ${rollup}
  (day,user_id,source,model,pricing_tier,total_tokens,input_tokens,output_tokens,
   cached_input_tokens,cache_creation_input_tokens,reasoning_output_tokens)
  VALUES (?,?,'codex',?,'peak',?,?,0,0,0,0)`);
const cache = db.prepare("INSERT INTO community_aggregate_cache VALUES (?,?,'2026-01-01',1,NULL)");
for (let i = 0; i < 293; i++) {
  add.run("2026-01-01", owner(i), "m", 10, 10);
  if (i % 2) add.run("2026-01-30", owner(i), "m", 11, 11);
  if (i % 3 === 0) add.run("2026-01-29", owner(i), "m", 12, 12);
  cache.run(i === 0 ? "" : owner(i - 1), i === 292 ? null : owner(i));
}
add.run("2026-02-01", owner(3), "future", 51, 51);
const old = '{"period":"total","generated_at":"2026-01-29T01:00:00.000Z","total_tokens":7}';
db.prepare("INSERT INTO community_snapshot VALUES ('total',?,?)").run(JSON.parse(old).generated_at, old);
const attempts = [];
async function refresh(day, minute) {
  slices = 0;
  const result = await refreshCommunity(fixture, `${day}T01:${String(minute).padStart(2, "0")}:00.000Z`);
  assert.ok(slices <= 32);
  assert.equal(value("SELECT 1 FROM community_refresh_guard LIMIT 1"), undefined);
  attempts.push(slices);
  return result.upserted;
}
for (let minute = 0; minute < 20; minute++) {
  if (await refresh("2026-01-30", minute)) break;
  assert.equal(snapshot().total_tokens, 7);
  assert.ok(value("SELECT 1 FROM report_refresh_claim WHERE kind='community-requested'"));
}
assert.equal(attempts.reduce((a, b) => a + b), 293);
assert.ok(attempts.length >= 10);
assert.equal(value("SELECT 1 FROM report_refresh_claim WHERE kind='community-requested'"), undefined);
const initial = snapshot();
assert.equal(initial.active_developers_total, 293);
assert.equal(initial.active_developers_30d, 293);
assert.equal(initial.total_tokens, initial.tokens_30d);
assert.equal(await refresh("2026-01-31", 0), 1);
assert.equal(slices, 1, "only the range containing future data must be rescanned");
const rolled = snapshot();
const expected = value(`SELECT sum(total_tokens) AS tokens, count(DISTINCT user_id) AS developers
  FROM ${rollup} WHERE day BETWEEN '2026-01-02' AND '2026-01-31'`);
assert.equal(rolled.tokens_30d, expected.tokens);
assert.equal(rolled.active_developers_30d, expected.developers);
assert.equal(rolled.total_tokens, initial.total_tokens);
assert.equal(rolled.daily_growth.length, 30);
assert.equal(rolled.daily_growth[0].day, "2026-01-02");
assert.equal(await refresh("2026-02-01", 0), 1);
assert.equal(slices, 1);
assert.equal(snapshot().total_tokens, initial.total_tokens + 51);
assert.equal(await refresh("2026-02-02", 0), 1);
assert.equal(slices, 0);
const previous = snapshot();
beforePublish = () => add.run("2026-01-08", owner(40), "late", 73, 73);
assert.equal(await refresh("2026-02-02", 1), 0);
assert.deepEqual(snapshot(), previous, "keep the last complete snapshot on concurrent upload");
beforePublish = undefined;
assert.equal(await refresh("2026-02-02", 2), 1);
assert.equal(slices, 1);
assert.equal(snapshot().total_tokens, previous.total_tokens + 73);
assert.equal(snapshot().tokens_30d, previous.tokens_30d + 73);
const cached = snapshot();
// Force a cold recomputation and compare every field except the publication time.
db.exec("DELETE FROM community_aggregate_cache");
assert.equal(await refresh("2026-02-02", 3), 1);
const rebuilt = snapshot();
assert.deepEqual({ ...cached, generated_at: rebuilt.generated_at }, rebuilt);

// Put a wide range at the very end of the slice budget. A partial write
// must not create a gap or count the user at the split boundary twice.
db.exec("DELETE FROM community_aggregate_cache");
for (let i = 293; i < 8503; i++) add.run("2026-02-02", owner(i), "wide", 1, 1);
for (let i = 0; i < 31; i++) cache.run(i ? owner(i - 1) : "", owner(i));
cache.run(owner(30), owner(8500));
cache.run(owner(8500), null);
assert.equal(await refresh("2026-02-02", 4), 0);
assert.equal(slices, 32);
assert.deepEqual(snapshot(), rebuilt);
const split = value(`SELECT p.upper_owner AS pivot,q.upper_owner AS last,q.payload
  FROM community_aggregate_cache p JOIN community_aggregate_cache q ON q.lower_owner=p.upper_owner
  WHERE p.lower_owner='u0030'`);
assert.ok(split.pivot > owner(30) && split.pivot < owner(8500));
assert.equal(split.last, owner(8500));
assert.equal(split.payload, null);
add.run("2026-02-02", split.pivot, "boundary", 13, 13);
assert.equal(await refresh("2026-02-02", 5), 1);
const complete = snapshot();
assert.equal(complete.total_tokens, rebuilt.total_tokens + (8503 - 293) + 13);
assert.equal(complete.active_developers_total, 8503);
db.exec("DELETE FROM community_aggregate_cache");
assert.equal(await refresh("2026-02-02", 6), 1);
assert.deepEqual({ ...complete, generated_at: snapshot().generated_at }, snapshot());

// v1 entries can be used today, but cannot be carried over a new UTC day.
db.exec(`UPDATE community_aggregate_cache SET format=1,
  payload=json_remove(payload,'$.last_active','$.future')`);
assert.equal(await refresh("2026-02-02", 7), 1);
assert.deepEqual({ ...complete, generated_at: snapshot().generated_at }, snapshot());
assert.equal(value("SELECT 1 FROM community_aggregate_cache WHERE format=1 LIMIT 1"), undefined);
db.exec(`UPDATE community_aggregate_cache SET format=1,
  payload=json_remove(payload,'$.last_active','$.future')`);
assert.equal(await refresh("2026-02-03", 0), 1);
assert.ok(slices > 0);
assert.equal(snapshot().total_tokens, complete.total_tokens);
db.close();
console.log("Community maintenance passed", { ranges: 293, attempts });
