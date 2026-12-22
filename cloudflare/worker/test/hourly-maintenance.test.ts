import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import hourly from "../../migrations/0002_hourly.sql?raw";
import { packIdleHours } from "../src/hourly-maintenance";
import { hourlySchema } from "./hourly-schema";

const db = env.DB;
const cursor = () => db.prepare("SELECT model FROM hourly_pack_cursor WHERE id=1").first("model");
const remaining = () => db.prepare(
  "SELECT count(*) AS n FROM tokentracker_hourly WHERE model LIKE 'valid-%'",
).first("n");

beforeAll(async () => {
  for (const sql of hourly.replace(/^--.*$/gm, "").split(";")) {
    if (sql.trim()) await db.prepare(sql).run();
  }
  await db.prepare("ALTER TABLE tokentracker_hourly ADD COLUMN cost_coverage TEXT").run();
  await db.prepare("CREATE TABLE report_refresh_claim(kind TEXT PRIMARY KEY, started_at TEXT NOT NULL)").run();
  await db.prepare("CREATE TABLE report_dirty_days(day TEXT PRIMARY KEY)").run();
  await hourlySchema(db);
});

it("advances through tied legacy pages without skipping the valid middle or exposing a cursor", async () => {
  // A full invalid prefix and suffix share one update time with 101 good keys.
  await db.prepare(`INSERT INTO tokentracker_hourly
      (user_id,device_id,source,model,hour_start,total_tokens,created_at,updated_at)
    WITH RECURSIVE offsets(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM offsets WHERE i<580)
    SELECT 'owner','machine','test',
      CASE WHEN i<320 THEN printf('a-%03d',i) WHEN i<421 THEN printf('valid-%03d',i)
        ELSE printf('z-%03d',i) END,
      CASE WHEN i BETWEEN 320 AND 420 THEN '2000-01-01T00:00:00.000001Z' ELSE '2000-01-01T00:00:00Z' END,
      i,'legacy','2000-01-02' FROM offsets`).run();
  await packIdleHours(db);
  expect(await remaining()).toBe(101);
  expect(await cursor()).toBeNull(); // No archive has been started.
  await db.prepare(`INSERT INTO tokentracker_hourly
      (user_id,device_id,source,model,hour_start,created_at,updated_at)
    VALUES ('owner','machine','test','seed','2000-01-01T00:00:00.000000Z','legacy','2000-01-01')`).run();
  await db.prepare("INSERT INTO hourly_pack SELECT * FROM hourly_pack WHERE model='seed'").run();
  const history = async () => (await db.prepare("SELECT * FROM hourly_usage ORDER BY model").all()).results;
  const before = await history();
  for (const kind of ["hourly-storage-paused", "community-requested", "badges-requested",
                      "moderation-requested", "total-requested"]) {
    await db.prepare("INSERT INTO report_refresh_claim VALUES (?,datetime('now'))").bind(kind).run();
    await packIdleHours(db);
    expect(await cursor()).toBeNull();
    await db.prepare("DELETE FROM report_refresh_claim WHERE kind=?").bind(kind).run();
  }
  await db.prepare("INSERT INTO report_dirty_days VALUES ('2000-01-01')").run();
  await packIdleHours(db);
  expect(await cursor()).toBeNull();
  await db.prepare("DELETE FROM report_dirty_days").run();
  await packIdleHours(db);
  expect(await cursor()).toBe("a-159");
  expect(await remaining()).toBe(101);

  // Trip the existing 17-field verifier on the first valid page.
  await db.prepare(`CREATE TRIGGER corrupt_slot AFTER INSERT ON hourly_slots BEGIN
    UPDATE hourly_slots SET total_cost_usd='corrupt' WHERE series=NEW.series AND t=NEW.t;
  END`).run();
  await expect(packIdleHours(db)).rejects.toThrow(/round trip failed/i);
  expect(await cursor()).toBe("a-159");
  expect(await history()).toEqual(before);
  await db.prepare("DROP TRIGGER corrupt_slot").run();
  await packIdleHours(db);
  expect(await cursor()).toBe("a-319");
  expect(await remaining()).toBe(5);
  await packIdleHours(db);
  expect(await remaining()).toBe(0);
  expect(await history()).toEqual(before);
  await db.prepare("DELETE FROM tokentracker_hourly WHERE model='a-319'").run();
  expect(await cursor()).toBeNull();
});
