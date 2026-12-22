import generation from "../../migrations/0071_profile_generation.sql?raw";
import incremental from "../../migrations/0080_incremental_reports.sql?raw";
import deletion from "../../migrations/0059_account_deletion.sql?raw";
import storage from "../../migrations/0085_hourly_storage.sql?raw";
import invalidation from "../../migrations/0086_hourly_invalidation.sql?raw";
import cursor from "../../migrations/0087_hourly_pack_cursor.sql?raw";
import maintenance from "../../migrations/0088_hourly_maintenance.sql?raw";

export async function hourlySchema(db: D1Database, reports = false) {
  await install(db, storage);
  await install(db, cursor);
  await install(db, maintenance);
  if (reports) await installInvalidation(db);
}

export async function installInvalidation(db: D1Database, deviceFixture = false) {
  if (deviceFixture) {
    await install(db, generation + incremental.split("-- Aggregate cache")[0]);
  }
  await db.prepare(deletion.split(";")[0]).run();
  await install(db, invalidation);
}

async function install(db: D1Database, ddl: string) {
  for (const sql of ddl.replace(/^--.*$/gm, "").split(/;\s*(?=CREATE |DROP |$)/)) {
    if (sql.trim()) await db.prepare(sql).run();
  }
}
